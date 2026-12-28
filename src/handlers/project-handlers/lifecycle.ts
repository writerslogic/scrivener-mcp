import * as path from 'path';
import { MemoryManager } from '../../memory-manager.js';
import { ScrivenerProject } from '../../scrivener-project.js';
import { validateInput, createError, AppError, ErrorCode } from '../../utils/common.js';
import { compact } from '../../core/response-formatter.js';
import { resolveScrivenerProjectPath } from '../../utils/scrivener-utils.js';
import { PersonalizationService } from '../../services/personalization/personalization-service.js';
import type { ArtifactLoadWarning } from '../../services/document-tree.js';
import type { HandlerContext, HandlerResult, ToolDefinition } from '../types.js';
import { requireProject, getStringArg } from '../types.js';

/** Only a missing project file earns the "check your path" hint. */
function isNotFound(error: unknown): boolean {
	if (error instanceof AppError)
		return [
			ErrorCode.NOT_FOUND,
			ErrorCode.FILE_NOT_FOUND,
			ErrorCode.PROJECT_NOT_FOUND,
		].includes(error.code);
	return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function describeLoadWarnings(warnings: readonly ArtifactLoadWarning[]): string {
	const oversized: string[] = [];
	const unreadable: string[] = [];
	for (const warning of warnings) {
		if ('reason' in warning)
			unreadable.push(
				`- ${warning.kind} of "${warning.title}" (${warning.documentId}): ${warning.reason}`
			);
		else
			oversized.push(
				`- ${warning.kind} of document ${warning.documentId} (${warning.size} bytes; the limit is ${warning.maxBytes} bytes)`
			);
	}
	const section = (lines: string[], problem: string): string =>
		lines.length
			? `\n\nWarning: ${lines.length} ${problem} and are shown as empty:\n${lines.join('\n')}`
			: '';
	return (
		section(oversized, 'synopsis/notes file(s) are too large to read') +
		section(unreadable, 'notes file(s) could not be decoded')
	);
}

const lifecycleOperations = new WeakMap<HandlerContext, Promise<void>>();
const pendingCleanup = new WeakMap<
	HandlerContext,
	Set<{ project: ScrivenerProject; memory?: MemoryManager }>
>();

export async function cleanupPendingProjects(context: HandlerContext): Promise<void> {
	const pending = pendingCleanup.get(context);
	if (!pending) return;
	const failures: unknown[] = [];
	for (const owned of pending) {
		try {
			await owned.memory?.stopAutoSave();
			owned.memory = undefined;
			await owned.project.close();
			pending.delete(owned);
		} catch (error) {
			failures.push(error);
		}
	}
	if (!pending.size) pendingCleanup.delete(context);
	if (failures.length)
		throw new AggregateError(
			failures,
			'Pending project resources could not close; retry close_project'
		);
}

function withProjectLifecycle<T>(context: HandlerContext, operation: () => Promise<T>): Promise<T> {
	const pending = (lifecycleOperations.get(context) ?? Promise.resolve()).then(operation);
	const settled = pending.then(
		() => undefined,
		() => undefined
	);
	lifecycleOperations.set(context, settled);
	void settled.then(() => {
		if (lifecycleOperations.get(context) === settled) lifecycleOperations.delete(context);
	});
	return pending;
}

function clearProjectContext(context: HandlerContext): void {
	context.project = null;
	context.memoryManager = null;
	context.databaseService = undefined;
	context.personalization = new PersonalizationService(null);
}

async function retireProject(context: HandlerContext): Promise<void> {
	await cleanupPendingProjects(context);
	if (context.memoryManager) {
		try {
			await context.memoryManager.stopAutoSave();
		} catch (error) {
			throw new Error(
				'Could not save project memory; the current project remains available so closing can be retried',
				{ cause: error }
			);
		}
	}
	await context.project?.close();
	clearProjectContext(context);
}

export const openProjectHandler: ToolDefinition = {
	name: 'open_project',
	title: 'Open Scrivener Project',
	description:
		'Open a Scrivener project and make it the active one for this session; call this before ' +
		'any document, structure, search or analysis tool. Returns the project title, author ' +
		'and metadata. A missing path is reported before anything changes, but otherwise the ' +
		'project already open is closed first, so if the new one fails to load, none is open. ' +
		'Use detect_open_project or discover_projects first when you do not know the path, and ' +
		'refresh_project to reload the project already open.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: true,
	},
	inputSchema: {
		type: 'object',
		properties: {
			path: {
				type: 'string',
				description:
					'Path to the .scriv folder (e.g. "~/Documents/My Novel.scriv") or to the ' +
					'.scrivx file inside it. Absolute or ~-relative.',
			},
			readOnly: {
				type: 'boolean',
				description:
					'Set true to open for reading only: every tool that would change the ' +
					'project is then refused, even with force. Default false.',
			},
		},
		required: ['path'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		return withProjectLifecycle(context, async () => {
			validateInput(args, {
				path: {
					type: 'string',
					required: true,
					minLength: 1,
				},
				readOnly: { type: 'boolean' },
			});

			const rawPath = getStringArg(args, 'path');
			const readOnly = args.readOnly === true;
			const { projectPath, scrivxPath } = await resolveScrivenerProjectPath(rawPath);

			await retireProject(context);

			const project = new ScrivenerProject(projectPath, {
				hhmSystem: context.hhmSystem,
				scrivxPath,
				readOnly,
			});
			let memoryManager: MemoryManager | undefined;
			let memoryInitialized = false;
			let phase: 'load' | 'memory' | 'metadata' = 'load';
			try {
				await project.loadProject();
				phase = 'memory';
				const database = project.getDatabaseService();
				memoryManager = new MemoryManager(projectPath, database);
				await memoryManager.initialize();
				memoryInitialized = true;
				phase = 'metadata';
				const metadata = await project.getProjectMetadata();
				const warnings = describeLoadWarnings(project.getLoadWarnings());
				const result: HandlerResult = {
					content: [
						{
							type: 'text',
							text: `Project opened: ${metadata.title || path.basename(projectPath)}\n\n${compact(metadata)}${warnings}`,
						},
					],
				};
				const personalization = new PersonalizationService(database);
				context.project = project;
				context.memoryManager = memoryManager;
				context.databaseService = database;
				context.personalization = personalization;
				return result;
			} catch (error) {
				const cleanupFailures: Array<{ resource: 'memory' | 'project'; cause: unknown }> =
					[];
				if (memoryInitialized && memoryManager) {
					try {
						await memoryManager.stopAutoSave();
					} catch (cause) {
						cleanupFailures.push({ resource: 'memory', cause });
					}
				}
				if (!cleanupFailures.length) {
					try {
						await project.close();
					} catch (cause) {
						cleanupFailures.push({ resource: 'project', cause });
					}
				}
				if (cleanupFailures.length) {
					const pending = pendingCleanup.get(context) ?? new Set();
					pending.add({
						project,
						memory: cleanupFailures.some((failure) => failure.resource === 'memory')
							? memoryManager
							: undefined,
					});
					pendingCleanup.set(context, pending);
				}
				const expectedScrivxPath = path.join(
					projectPath,
					`${path.basename(projectPath, path.extname(projectPath))}.scrivx`
				);
				let code = ErrorCode.INITIALIZATION_ERROR;
				let message = `Could not initialize project ${phase} at "${projectPath}". The project was not opened.`;
				if (phase === 'load' && isNotFound(error)) {
					code = ErrorCode.PROJECT_NOT_FOUND;
					message = `Could not open Scrivener project at "${projectPath}". Expected to find "${expectedScrivxPath}". Pass the .scriv project folder or its .scrivx file.`;
				} else if (phase === 'load') {
					// Anything else (bad XML, an unreadable file) is not a path mistake: show the cause.
					if (error instanceof AppError) code = error.code;
					message = `Could not open Scrivener project (load failed): ${error instanceof Error ? error.message : String(error)}`;
				}
				const failure = createError(
					code,
					{ path: projectPath, expectedScrivxPath, phase, cause: error, cleanupFailures },
					message +
						(cleanupFailures.length
							? ' Resource cleanup also failed; error details retain the original cause.'
							: '')
				);
				failure.cause = error;
				throw failure;
			}
		});
	},
};

export const refreshProjectHandler: ToolDefinition = {
	name: 'refresh_project',
	title: 'Reload Project From Disk',
	description:
		'Reload the open project from disk, dropping cached content and rereading the binder. ' +
		'Use this when the Scrivener app or another process has changed the project while it is ' +
		'open here, so that later reads reflect the latest saved state. Manuscript files are ' +
		'not changed. Use open_project instead to switch to another project. Requires an open ' +
		'project.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: true,
	},
	inputSchema: {
		type: 'object',
		properties: {},
	},
	handler: async (_args, context): Promise<HandlerResult> => {
		return withProjectLifecycle(context, async () => {
			const project = requireProject(context);
			await project.refreshProject();

			return {
				content: [
					{
						type: 'text',
						text: 'Project refreshed successfully',
					},
				],
			};
		});
	},
};

export const closeProjectHandler: ToolDefinition = {
	name: 'close_project',
	title: 'Close Project',
	description:
		'Close the open project: save pending project memory, release its files and clear the ' +
		'session. If that save fails, the project stays open so you can retry. Use this when ' +
		'work is finished or its files must be released; to switch projects, call open_project, ' +
		'which closes the current one itself. Project tools then fail until open_project is ' +
		'called again. Requires an open project.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {},
	},
	handler: async (_args, context): Promise<HandlerResult> => {
		return withProjectLifecycle(context, async () => {
			if (!pendingCleanup.has(context)) requireProject(context);
			await retireProject(context);

			return {
				content: [
					{
						type: 'text',
						text: 'Project closed successfully',
					},
				],
			};
		});
	},
};
