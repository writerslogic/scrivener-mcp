#!/usr/bin/env node
// Runs one review_changes request against a Scrivener project and prints JSON.
// Usage: node review.js --project <path.scriv> < request.json
// The app drives this instead of reading editorial.sqlite, so validation, revision checks and
// native-app guards stay in the review handler.
import { reviewChangesHandler } from '../handlers/review-handlers.js';
import type { HandlerContext } from '../handlers/types.js';
import { ContentAnalyzer } from '../analysis/base-analyzer.js';
import { ScrivenerProject } from '../scrivener-project.js';
import { resolveScrivenerProjectPath } from '../utils/scrivener-utils.js';

const MAX_REQUEST_BYTES = 1024 * 1024;
const READ_ONLY_ACTIONS = new Set(['inbox', 'list', 'get', 'preview']);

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

function projectArgument(argv: string[]): string {
	const index = argv.indexOf('--project');
	const value = index >= 0 ? argv[index + 1] : undefined;
	if (!value) throw new Error('--project <path> is required');
	return value;
}

async function run(): Promise<unknown> {
	const rawPath = projectArgument(process.argv.slice(2));
	const request = JSON.parse(await readStdin()) as Record<string, unknown>;
	if (typeof request !== 'object' || request === null || Array.isArray(request))
		throw new Error('Request must be a JSON object');
	const { projectPath, scrivxPath } = await resolveScrivenerProjectPath(rawPath);
	const project = new ScrivenerProject(projectPath, {
		scrivxPath,
		readOnly: READ_ONLY_ACTIONS.has(String(request.action)),
	});
	try {
		// Binder only: loadProject() would index, start background services and write scrivener.db
		// and context files into the manuscript, none of which review needs.
		await project.loadStructure();
		const context: HandlerContext = {
			project,
			memoryManager: null,
			contentAnalyzer: new ContentAnalyzer(),
		};
		const response = await reviewChangesHandler.handler(request, context);
		if (response.isError)
			throw new Error(response.content.map((part) => part.text ?? '').join('\n'));
		return response.structuredContent?.result ?? response.structuredContent ?? {};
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
