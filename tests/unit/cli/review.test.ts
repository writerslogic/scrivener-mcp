import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(__dirname, '../../..');
const tsx = pathToFileURL(createRequire(__filename).resolve('tsx')).href;
const DOC = '95A0E87E-0497-4ADA-8A51-8855420732BC';

let directory: string;
let project: string;

function review(request: object, target = project, tool?: string) {
	const run = spawnSync(
		process.execPath,
		[
			'--import',
			tsx,
			join(root, 'src/cli/review.ts'),
			'--project',
			target,
			...(tool ? ['--tool', tool] : []),
		],
		{
			input: JSON.stringify(request),
			encoding: 'utf8',
			timeout: 120_000,
			env: {
				PATH: process.env.PATH,
				HOME: directory,
				SCRIVENER_DATA_DIR: join(directory, 'state'),
				SCRIVENER_LOCAL_ONLY: 'true',
				SCRIVENER_DISABLE_KEY_DISCOVERY: '1',
			},
		}
	);
	const line = run.stdout.trim().split('\n').pop() ?? '';
	return { status: run.status, body: JSON.parse(line) as { ok: boolean; result?: any; error?: string } };
}

beforeAll(() => {
	directory = mkdtempSync(join(tmpdir(), 'review-cli-'));
	project = join(directory, 'p.scriv');
	cpSync(join(root, 'tests/sample-project.scriv'), project, { recursive: true });
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test('propose, apply and undo round-trip a scene through the CLI', () => {
	const file = join(project, 'Files/Data', DOC, 'content.rtf');
	const original = readFileSync(file);

	const proposal = review({
		action: 'propose',
		documentId: DOC,
		title: 'Greeting',
		edits: [{ start: 0, end: 0, text: 'HELLO ' }],
	});
	expect(proposal.body.ok).toBe(true);
	const proposalId = proposal.body.result.id as string;

	const inbox = review({ action: 'inbox' });
	expect(inbox.body.result.items.map((item: { id: string }) => item.id)).toContain(proposalId);

	const preview = review({ action: 'preview', proposalId });
	expect(preview.body.result.after.startsWith('HELLO ')).toBe(true);
	expect(readFileSync(file).equals(original)).toBe(true);

	// force: the open-project check cannot inspect a copy in a temp directory
	const applied = review({ action: 'apply', proposalId, force: true });
	expect(applied.body.result.state).toBe('committed');
	expect(readFileSync(file).equals(original)).toBe(false);

	const snapshots = review({ documentId: DOC }, project, 'list_snapshots');
	const titles = snapshots.body.result.documents.flatMap(
		(entry: { snapshots: Array<{ title: string }> }) => entry.snapshots.map((item) => item.title)
	);
	expect(titles).toContain('Before reviewed edit');

	const undone = review({ action: 'undo', operationId: applied.body.result.id, force: true });
	expect(undone.body.ok).toBe(true);
	expect(readFileSync(file).equals(original)).toBe(true);
}, 600_000);

test('dispatches allowlisted tools and rejects others', () => {
	const series = review({ action: 'list' }, project, 'manage_series');
	const scope = { kind: 'project', id: series.body.result.projectId };
	const bible = review({ action: 'list', scope }, project, 'story_bible');
	expect(bible.body.ok).toBe(true);
	const analysis = review({ action: 'capabilities' }, project, 'analyze_manuscript_local');
	expect(analysis.body.ok).toBe(true);

	for (const tool of ['open_project', 'toString', '__proto__']) {
		const refused = review({ action: 'list' }, project, tool);
		expect(refused.status).toBe(1);
		expect(refused.body.error).toMatch(/Unsupported tool/);
	}
}, 600_000);

test('reports a refusal as ok:false with a nonzero exit', () => {
	const result = review({ action: 'inbox' }, join(directory, 'missing.scriv'));
	expect(result.status).toBe(1);
	expect(result.body.ok).toBe(false);
	expect(result.body.error).toBeTruthy();
}, 300_000);
