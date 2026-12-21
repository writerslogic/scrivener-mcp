#!/usr/bin/env node
// Runs one allowlisted tool request against a Scrivener project and prints JSON.
// Usage: node review.js --project <path.scriv> [--tool <name>] < request.json
// --tool defaults to review_changes. The app drives this instead of reading editorial.sqlite, so
// validation, revision checks and native-app guards stay in the tool handlers.
import { reviewChangesHandler } from '../handlers/review-handlers.js';
import { manuscriptAnalysisHandlers } from '../handlers/manuscript-analysis-handlers.js';
import { manageSeriesHandler, storyBibleHandler } from '../handlers/story-handlers.js';
import {
	compareSnapshotHandler,
	createSnapshotHandler,
	listSnapshotsHandler,
	readSnapshotHandler,
} from '../handlers/project-handlers/snapshots.js';
import type { HandlerContext, ToolDefinition } from '../handlers/types.js';
import { ContentAnalyzer } from '../analysis/base-analyzer.js';
import { ScrivenerProject } from '../scrivener-project.js';
import { resolveScrivenerProjectPath } from '../utils/scrivener-utils.js';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

const analysisHandler = manuscriptAnalysisHandlers.find(
	(tool) => tool.name === 'analyze_manuscript_local'
)!;

// readOnly lists the actions that never write manuscript files; editorial.sqlite is separate.
const TOOLS: Record<string, { handler: ToolDefinition; readOnly: (action: string) => boolean }> = {
	review_changes: {
		handler: reviewChangesHandler,
		readOnly: (action) => ['inbox', 'list', 'get', 'preview'].includes(action),
	},
	analyze_manuscript_local: { handler: analysisHandler, readOnly: () => true },
	story_bible: { handler: storyBibleHandler, readOnly: () => true },
	manage_series: { handler: manageSeriesHandler, readOnly: () => true },
	list_snapshots: { handler: listSnapshotsHandler, readOnly: () => true },
	read_snapshot: { handler: readSnapshotHandler, readOnly: () => true },
	compare_snapshot: { handler: compareSnapshotHandler, readOnly: () => true },
	create_snapshot: { handler: createSnapshotHandler, readOnly: () => false },
};

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > MAX_REQUEST_BYTES) throw new Error('Request is too large');
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString('utf8');
}

function option(argv: string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	if (index < 0) return undefined;
	const value = argv[index + 1];
	if (!value) throw new Error(`${name} needs a value`);
	return value;
}

async function call(
	tool: ToolDefinition,
	request: Record<string, unknown>,
	context: HandlerContext
): Promise<Record<string, unknown>> {
	const response = await tool.handler(request, context);
	if (response.isError)
		throw new Error(response.content.map((part) => part.text ?? '').join('\n'));
	return (response.structuredContent ?? {}) as Record<string, unknown>;
}

// A report too large for one page is cached only in this process, so read the remaining pages
// here and return the whole report.
async function wholeReport(
	tool: ToolDefinition,
	first: Record<string, unknown>,
	context: HandlerContext
): Promise<unknown> {
	let page = first;
	let data = '';
	for (;;) {
		data += String(page.data);
		const next = (page.pagination as { nextCursor?: string | null } | undefined)?.nextCursor;
		if (!next) break;
		const response = await call(
			tool,
			{
				action: 'read_report',
				reportId: page.reportId,
				pageCursor: next,
				pageByteLimit: MAX_PAGE_BYTES,
			},
			context
		);
		page = response.result as Record<string, unknown>;
	}
	return { ...(JSON.parse(data) as object), reportId: first.reportId };
}

async function run(): Promise<unknown> {
	const argv = process.argv.slice(2);
	const rawPath = option(argv, '--project');
	if (!rawPath) throw new Error('--project <path> is required');
	const toolName = option(argv, '--tool') ?? 'review_changes';
	const entry = Object.prototype.hasOwnProperty.call(TOOLS, toolName)
		? TOOLS[toolName]
		: undefined;
	if (!entry) throw new Error(`Unsupported tool: ${toolName}`);
	const request = JSON.parse(await readStdin()) as Record<string, unknown>;
	if (typeof request !== 'object' || request === null || Array.isArray(request))
		throw new Error('Request must be a JSON object');
	if (toolName === 'analyze_manuscript_local' && request.pageByteLimit === undefined)
		request.pageByteLimit = MAX_PAGE_BYTES;
	const { projectPath, scrivxPath } = await resolveScrivenerProjectPath(rawPath);
	const project = new ScrivenerProject(projectPath, {
		scrivxPath,
		readOnly: entry.readOnly(String(request.action ?? '')),
	});
	try {
		// Binder only: loadProject() would index, start background services and write scrivener.db
		// and context files into the manuscript, none of which these tools need.
		await project.loadStructure();
		const context: HandlerContext = {
			project,
			memoryManager: null,
			contentAnalyzer: new ContentAnalyzer(),
		};
		const response = await call(entry.handler, request, context);
		const result = (response.result ?? response) as Record<string, unknown>;
		if (result.encoding === 'json-fragment')
			return await wholeReport(entry.handler, result, context);
		return result;
	} finally {
		await project.close();
	}
}

try {
	const result = await run();
	process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
	process.exitCode = 1;
}
