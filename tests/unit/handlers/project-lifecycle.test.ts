import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManager } from '../../../src/memory-manager.js';
import {
	openProjectHandler,
	closeProjectHandler,
} from '../../../src/handlers/project-handlers/lifecycle.js';
import type { HandlerContext } from '../../../src/handlers/types.js';
import { AppError, ErrorCode, safeWriteFile } from '../../../src/utils/common.js';
import { formatError } from '../../../src/core/response-formatter.js';
import { CachedSQLiteManager } from '../../../src/handlers/database/keydb-cache.js';

jest.mock('../../../src/utils/common.js', () => {
	const actual = jest.requireActual('../../../src/utils/common.js');
	return { ...actual, safeWriteFile: jest.fn(actual.safeWriteFile) };
});

jest.mock('../../../src/scrivener-project.js', () => {
	const fs = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');
	const path = jest.requireActual<typeof import('node:path')>('node:path');
	const { SQLiteManager } = jest.requireActual<
		typeof import('../../../src/handlers/database/sqlite-manager.js')
	>('../../../src/handlers/database/sqlite-manager.js');
	const { MigrationManager } = jest.requireActual<
		typeof import('../../../src/handlers/database/migrations.js')
	>('../../../src/handlers/database/migrations.js');
	const state = {
		projects: [] as ProjectResource[],
		failLoad: new Map<string, Error>(),
		failMetadata: new Map<string, Error>(),
		failClose: new Map<string, Error>(),
		loadWarnings: new Map<string, unknown[]>(),
	};
	class Project {
		closed = false;
		private readonly sqlite: InstanceType<typeof SQLiteManager>;
		memoryAtClose?: { customContext: Record<string, unknown> };
		readonly database = {
			closed: false,
			failure: undefined as Error | undefined,
			isInitialized: () => !this.database.closed,
			getSQLite: () => {
				if (this.database.failure) throw this.database.failure;
				if (this.database.closed)
					throw new Error('Memory accessed a closed project database');
				return this.sqlite;
			},
			getNeo4j: () => null,
		};
		private readonly timer = setInterval(() => undefined, 60000);
		constructor(readonly projectPath: string) {
			this.sqlite = new SQLiteManager(path.join(projectPath, '.test-database.sqlite'));
			this.timer.unref();
			state.projects.push(this);
		}
		async loadProject(): Promise<void> {
			if (state.failLoad.has(this.projectPath)) throw state.failLoad.get(this.projectPath);
			await this.sqlite.initialize();
			await new MigrationManager(this.sqlite, null).migrate();
		}
		getDatabaseService() {
			return this.database;
		}
		getLoadWarnings() {
			return state.loadWarnings.get(this.projectPath) ?? [];
		}
		async getProjectMetadata() {
			if (state.failMetadata.has(this.projectPath))
				throw state.failMetadata.get(this.projectPath);
			return { title: path.basename(this.projectPath) };
		}
		async close(): Promise<void> {
			clearInterval(this.timer);
			try {
				this.memoryAtClose = JSON.parse(
					await fs.readFile(
						path.join(this.projectPath, '.ai-memory', 'project-memory.json'),
						'utf8'
					)
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
			this.database.closed = true;
			await this.sqlite.close();
			this.closed = true;
			if (state.failClose.has(this.projectPath)) throw state.failClose.get(this.projectPath);
		}
	}
	return { ScrivenerProject: Project, __state: state };
});

jest.mock('../../../src/handlers/database/database-service.js', () => ({
	DatabaseService: class {
		constructor() {
			throw new Error('A second project database must not be opened');
		}
	},
}));

interface ProjectResource {
	projectPath: string;
	closed: boolean;
	database: { closed: boolean; failure?: Error };
	memoryAtClose?: { customContext: Record<string, unknown> };
	close(): Promise<void>;
}

describe('project scope resource lifecycle', () => {
	const state = jest.requireMock('../../../src/scrivener-project.js').__state as {
		projects: ProjectResource[];
		failLoad: Map<string, Error>;
		failMetadata: Map<string, Error>;
		failClose: Map<string, Error>;
		loadWarnings: Map<string, unknown[]>;
	};
	let root: string;
	let context: HandlerContext;
	const memoryFile = (projectPath: string) =>
		join(projectPath, '.ai-memory', 'project-memory.json');

	beforeEach(async () => {
		jest.spyOn(CachedSQLiteManager.prototype, 'initialize').mockResolvedValue(undefined);
		jest.mocked(safeWriteFile).mockImplementation(
			jest.requireActual<typeof import('../../../src/utils/common.js')>(
				'../../../src/utils/common.js'
			).safeWriteFile
		);
		root = await mkdtemp(join(tmpdir(), 'scrivener-project-lifecycle-'));
		context = {
			project: null,
			memoryManager: null,
			contentAnalyzer: {} as HandlerContext['contentAnalyzer'],
		};
	});

	afterEach(async () => {
		for (const project of state.projects) project.database.failure = undefined;
		await context.memoryManager?.stopAutoSave();
		for (const project of state.projects)
			if (!project.closed) await project.close().catch(() => undefined);
		state.projects.length = 0;
		state.failLoad.clear();
		state.failMetadata.clear();
		state.failClose.clear();
		state.loadWarnings.clear();
		jest.restoreAllMocks();
		await rm(root, { recursive: true, force: true });
	});

	async function sample(name: string): Promise<string> {
		const projectPath = join(root, `${name}.scriv`);
		await mkdir(projectPath);
		await writeFile(
			join(projectPath, `${name}.scrivx`),
			'<ScrivenerProject><Binder/></ScrivenerProject>'
		);
		return projectPath;
	}

	it('persists the retiring scope before its shared database closes and keeps the next project isolated', async () => {
		const first = await sample('First');
		const second = await sample('Second');
		await openProjectHandler.handler({ path: first }, context);
		context.memoryManager!.setCustomContext('scope', 'first-only');
		const retired = state.projects[0];
		await openProjectHandler.handler({ path: second }, context);
		expect(retired.closed).toBe(true);
		expect(retired.memoryAtClose?.customContext.scope).toBe('first-only');
		expect(JSON.parse(await readFile(memoryFile(first), 'utf8')).customContext.scope).toBe(
			'first-only'
		);
		expect(context.memoryManager!.getCustomContext('scope')).toBeUndefined();
		expect(context.databaseService).toBe(state.projects[1].database);
		context.memoryManager!.setCustomContext('scope', 'second-only');
		await closeProjectHandler.handler({}, context);
		expect(state.projects[1].memoryAtClose?.customContext.scope).toBe('second-only');
		expect(context.project).toBeNull();
		expect(context.memoryManager).toBeNull();
		expect(context.databaseService).toBeUndefined();
		expect(context.personalization?.isAvailable).toBe(false);
	});

	it('retains unsaved memory and the active database when retirement fails, allowing an explicit retry', async () => {
		const first = await sample('Retry');
		await openProjectHandler.handler({ path: first }, context);
		context.memoryManager!.setCustomContext('pending', 'must-persist');
		const project = state.projects[0];
		jest.mocked(safeWriteFile).mockRejectedValueOnce(
			new Error('Synthetic primary storage failure')
		);
		await expect(closeProjectHandler.handler({}, context)).rejects.toThrow(
			'current project remains available'
		);
		expect(context.project).not.toBeNull();
		expect(project.database.closed).toBe(false);
		await closeProjectHandler.handler({}, context);
		expect(JSON.parse(await readFile(memoryFile(first), 'utf8')).customContext.pending).toBe(
			'must-persist'
		);
	});

	it('permits retirement after durable primary persistence even if a secondary mirror fails', async () => {
		const first = await sample('MirrorFailure');
		await openProjectHandler.handler({ path: first }, context);
		context.memoryManager!.setCustomContext('pending', 'persisted');
		state.projects[0].database.failure = new Error('Synthetic secondary failure');
		await closeProjectHandler.handler({}, context);
		expect(JSON.parse(await readFile(memoryFile(first), 'utf8')).customContext.pending).toBe(
			'persisted'
		);
		expect(state.projects[0].database.closed).toBe(true);
		expect(context.project).toBeNull();
	});

	it('releases a failed load and preserves its primary cause alongside cleanup failure details', async () => {
		const candidate = await sample('BrokenLoad');
		const primary = new Error('Synthetic load failure');
		const cleanup = new Error('Synthetic close failure');
		state.failLoad.set(candidate, primary);
		state.failClose.set(candidate, cleanup);
		await expect(
			openProjectHandler.handler({ path: candidate }, context)
		).rejects.toMatchObject({
			code: ErrorCode.INITIALIZATION_ERROR,
			cause: primary,
			details: { cleanupFailures: [{ resource: 'project', cause: cleanup }] },
		});
		expect(state.projects[0].closed).toBe(true);
		expect(context.project).toBeNull();
		expect(context.databaseService).toBeUndefined();
		state.failClose.delete(candidate);
		await expect(closeProjectHandler.handler({}, context)).resolves.toBeDefined();
	});

	it('keeps the path hint only for a missing project file', async () => {
		const candidate = await sample('MissingFile');
		state.failLoad.set(
			candidate,
			Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
		);
		const failure = await openProjectHandler.handler({ path: candidate }, context).then(
			() => undefined,
			(error: unknown) => error
		);
		expect(failure).toMatchObject({ code: ErrorCode.PROJECT_NOT_FOUND });
		expect(formatError(failure, 'open_project')).toBe(
			'open_project: Could not open Scrivener project at "[path]". Expected to find "[path]". Pass the .scriv project folder or its .scrivx file.'
		);
	});

	it('reports the cause of a load failure that is not a missing file', async () => {
		const candidate = await sample('BrokenArtifact');
		const primary = new AppError(
			'Project artifact Files/Data/doc/synopsis.txt is 9000 bytes; the limit is 5000 bytes',
			ErrorCode.DOCUMENT_TOO_LARGE
		);
		state.failLoad.set(candidate, primary);
		const failure = await openProjectHandler.handler({ path: candidate }, context).then(
			() => undefined,
			(error: unknown) => error
		);
		expect(failure).toMatchObject({ code: ErrorCode.DOCUMENT_TOO_LARGE, cause: primary });
		expect(formatError(failure, 'open_project')).toBe(
			'open_project: Could not open Scrivener project (load failed): Project artifact Files/Data/doc/synopsis.txt is 9000 bytes; the limit is 5000 bytes'
		);
		expect(context.project).toBeNull();
	});

	it('lists synopsis and notes files that were too large to read', async () => {
		const candidate = await sample('SkippedSynopsis');
		state.loadWarnings.set(candidate, [
			{ documentId: 'DOC-1', kind: 'synopsis', size: 9, maxBytes: 5 },
			{ documentId: 'DOC-2', kind: 'notes', size: 70, maxBytes: 60 },
		]);
		const result = await openProjectHandler.handler({ path: candidate }, context);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain(
			'Warning: 2 synopsis/notes file(s) are too large to read and are shown as empty:\n' +
				'- synopsis of document DOC-1 (9 bytes; the limit is 5 bytes)\n' +
				'- notes of document DOC-2 (70 bytes; the limit is 60 bytes)'
		);
		expect(context.project).not.toBeNull();
	});

	it('names documents whose notes could not be decoded', async () => {
		const candidate = await sample('UnreadableNotes');
		state.loadWarnings.set(candidate, [
			{ documentId: 'DOC-1', title: 'Tea', kind: 'notes', reason: 'Unsupported RTF' },
		]);
		const result = await openProjectHandler.handler({ path: candidate }, context);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain(
			'Warning: 1 notes file(s) could not be decoded and are shown as empty:\n' +
				'- notes of "Tea" (DOC-1): Unsupported RTF'
		);
		expect(text).not.toContain('too large');
	});

	it('closes a candidate whose memory initialization fails without publishing its partial scope', async () => {
		const candidate = await sample('BrokenMemory');
		const primary = new Error('Synthetic memory initialization failure');
		jest.spyOn(MemoryManager.prototype, 'initialize').mockRejectedValueOnce(primary);
		await expect(
			openProjectHandler.handler({ path: candidate }, context)
		).rejects.toMatchObject({ code: ErrorCode.INITIALIZATION_ERROR, cause: primary });
		expect(state.projects[0].closed).toBe(true);
		expect(context.project).toBeNull();
		expect(context.memoryManager).toBeNull();
	});

	it('retains an unpublished candidate until failed memory persistence can be retried', async () => {
		const candidate = await sample('RetryCandidate');
		state.failMetadata.set(candidate, new Error('Synthetic metadata failure'));
		jest.spyOn(MemoryManager.prototype, 'stopAutoSave').mockRejectedValueOnce(
			new Error('Synthetic persistence failure')
		);
		await expect(openProjectHandler.handler({ path: candidate }, context)).rejects.toThrow(
			'Resource cleanup also failed'
		);
		expect(context.project).toBeNull();
		expect(state.projects[0].database.closed).toBe(false);
		await closeProjectHandler.handler({}, context);
		expect(state.projects[0].memoryAtClose).toBeDefined();
		expect(state.projects[0].closed).toBe(true);
	});

	it('stops initialized memory and retires its database if later metadata loading fails', async () => {
		const candidate = await sample('BrokenMetadata');
		state.failMetadata.set(candidate, new Error('Synthetic metadata failure'));
		await expect(
			openProjectHandler.handler({ path: candidate }, context)
		).rejects.toMatchObject({ code: ErrorCode.INITIALIZATION_ERROR });
		expect(state.projects[0].closed).toBe(true);
		expect(state.projects[0].memoryAtClose).toBeDefined();
		expect(context.project).toBeNull();
	});
});
