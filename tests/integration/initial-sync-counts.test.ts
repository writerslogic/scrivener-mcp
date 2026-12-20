import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from '../../src/handlers/database/database-sync.js';
import type { DatabaseService } from '../../src/handlers/database/index.js';
import { CachedSQLiteManager } from '../../src/handlers/database/keydb-cache.js';
import { SQLiteManager } from '../../src/handlers/database/sqlite-manager.js';
import { ProjectContextBridge } from '../../src/services/project-context-bridge.js';
import type { ScrivenerDocument } from '../../src/types/index.js';
import { getDocumentPath } from '../../src/utils/scrivener-utils.js';

const IDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];

describe('initial sync word counts', () => {
	let root: string;
	let sqlite: SQLiteManager;
	let bridge: ProjectContextBridge;
	const reads: string[] = [];
	const docs: ScrivenerDocument[] = IDS.map((id, i) => ({
		id,
		title: `Scene ${i + 1}`,
		type: 'Text',
		path: `Draft/Scene ${i + 1}`,
	}));

	const write = async (id: string, text: string) => {
		const file = getDocumentPath(root, id);
		await mkdir(join(file, '..'), { recursive: true });
		await writeFile(file, text);
	};
	const counts = () =>
		sqlite.query('SELECT id, word_count, character_count FROM documents ORDER BY id');

	beforeEach(async () => {
		jest.spyOn(CachedSQLiteManager.prototype, 'initialize').mockResolvedValue(undefined);
		root = await mkdtemp(join(tmpdir(), 'scrivener-sync-counts-'));
		sqlite = new SQLiteManager(join(root, 'database.sqlite'));
		await sqlite.initialize();
		const sync = new DatabaseSync(
			() => sqlite,
			() => null
		);
		const database = {
			readContentStats: () => sync.readContentStats(),
			syncDocumentsData: (rows: Parameters<DatabaseSync['syncDocumentsData']>[0]) =>
				sync.syncDocumentsData(rows),
		} as unknown as DatabaseService;
		reads.length = 0;
		bridge = new ProjectContextBridge(
			root,
			database,
			() => undefined,
			() => undefined,
			async () => docs,
			async (id) => {
				reads.push(id);
				return readFile(getDocumentPath(root, id), 'utf8');
			},
			async () => ({ document: null, path: [], metadata: {}, location: 'unknown' as const }),
			() => false
		);
		await write(IDS[0], 'one two three');
		await write(IDS[1], 'four five');
	});

	afterEach(async () => {
		await sqlite.close();
		await rm(root, { recursive: true, force: true });
		jest.restoreAllMocks();
	});

	it('reads only content files that changed since the last sync', async () => {
		await bridge.performInitialSync(docs);
		expect(reads.sort()).toEqual([...IDS].sort());
		expect(counts()).toEqual([
			{ id: IDS[0], word_count: 3, character_count: 13 },
			{ id: IDS[1], word_count: 2, character_count: 9 },
		]);

		reads.length = 0;
		await bridge.performInitialSync(docs);
		expect(reads).toEqual([]);
		expect(counts()).toEqual([
			{ id: IDS[0], word_count: 3, character_count: 13 },
			{ id: IDS[1], word_count: 2, character_count: 9 },
		]);

		await write(IDS[0], 'one two three six');
		await rm(getDocumentPath(root, IDS[1]));
		reads.length = 0;
		await bridge.performInitialSync(docs);
		// The changed file is read again; the missing one is tried and counts as empty.
		expect(reads.sort()).toEqual([...IDS].sort());
		expect(counts()).toEqual([
			{ id: IDS[0], word_count: 4, character_count: 17 },
			{ id: IDS[1], word_count: 0, character_count: 0 },
		]);
		expect(
			sqlite.query('SELECT document_id FROM document_content_stats ORDER BY document_id')
		).toEqual([{ document_id: IDS[0] }]);
	});
});
