import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { HolographicMemorySystem } from '../../../src/services/memory/hhm/holographic-memory-system.js';

const root = process.cwd();
const FIXTURE = join(root, 'tests', 'fixtures', 'warm-0.7.0-store');
const embeddingSpace = { model: 'fixture-concepts', revision: '1', dimensions: 4 };
const directories: string[] = [];
const engines: HolographicMemorySystem[] = [];

// Native results come from Node's own realm, which Jest's sandbox does not share, so the store is
// exercised from a plain child process as the server would run it.
const PROBE = `
let text = ''; for await (const chunk of process.stdin) text += chunk;
const input = JSON.parse(text);
const { HolographicMemorySystem } = await import(input.module);
const open = () => new HolographicMemorySystem({
	storagePath: input.store, dimensions: 4, embeddingSpace: input.space, engine: 'native',
});
const round = (value) => (typeof value === 'number' ? Number(value.toFixed(5)) : value);
const view = (hits) => hits.map((hit) =>
	Object.fromEntries(Object.entries(hit).map(([key, value]) => [key, round(value)])));
if (input.create) {
	const engine = open();
	await engine.memorizeDocuments(input.create);
	await engine.destroy();
}
const engine = open();
const result = {
	engine: engine.getStats().engine,
	documents: (await engine.listDocuments()).map(({ id, version, chunkCount, metadata }) =>
		({ id, version, chunkCount, metadata })),
	lexical: view(await engine.searchDocuments('harbor lantern', { k: 4 })),
	scoped: view(await engine.searchDocuments('boats', {
		k: 3, documentIds: ['p-harbor', 'p-ending', 'p-market'],
		filter: { projectId: 'fixture', indexVersion: 1 },
	})),
	semantic: view(await engine.searchDocuments('compass', { k: 3, embedding: [0, 0, 1, 0] })),
	memory: (await engine.queryText('harbor lantern', 2)).map((hit) => hit.id),
};
await engine.destroy();
process.stdout.write(JSON.stringify(result));
`;

async function probe(store: string, create?: object[]): Promise<Record<string, unknown>> {
	const loader = pathToFileURL(createRequire(join(root, 'package.json')).resolve('tsx')).href;
	const env = { ...process.env };
	delete env.WARM_ENCRYPTION;
	const child = promisify(execFile)(
		process.execPath,
		['--import', loader, '--input-type=module', '-e', PROBE],
		{ cwd: root, env, timeout: 60_000, maxBuffer: 1024 * 1024 }
	);
	child.child.stdin?.end(
		JSON.stringify({
			module: pathToFileURL(
				join(root, 'src', 'services', 'memory', 'hhm', 'holographic-memory-system.ts')
			).href,
			store,
			space: embeddingSpace,
			create,
		})
	);
	return JSON.parse((await child).stdout) as Record<string, unknown>;
}

async function directory(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), 'scrivener-warm-store-'));
	directories.push(path);
	return path;
}

afterEach(async () => {
	await Promise.all(engines.splice(0).map((engine) => engine.destroy()));
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
	);
});

it('reads a store saved by Warm 0.7.0 with the same documents and rankings', async () => {
	const store = join(await directory(), 'store');
	await cp(join(FIXTURE, 'store'), store, { recursive: true });
	const { version: _savedBy, ...saved } = JSON.parse(
		await readFile(join(FIXTURE, 'expected.json'), 'utf8')
	);
	const { engine, ...actual } = await probe(store);
	expect(engine).toMatch(/^Rust Native 0\.7\./);
	expect(actual).toEqual(saved);
}, 90_000);

it('creates new stores as plaintext without a key file', async () => {
	const store = await directory();
	const result = await probe(store, [
		{ id: 'p-harbor', text: 'The lantern swung over the harbor.', embeddings: [[1, 0, 0, 0]] },
	]);
	expect((result.documents as Array<{ id: string }>).map((document) => document.id)).toEqual([
		'p-harbor',
	]);
	const manifest = JSON.parse(await readFile(join(store, 'store.json'), 'utf8'));
	expect(manifest.encrypted).toBe(false);
	expect(await readdir(store)).not.toContain('master.key');
}, 90_000);

it('releases the native store lock when its last wrapper is destroyed', async () => {
	const store = await directory();
	const wrapper = () => {
		const engine = new HolographicMemorySystem({
			storagePath: store,
			dimensions: 4,
			embeddingSpace,
			engine: 'native',
		});
		engines.push(engine);
		return engine;
	};
	const first = wrapper();
	const second = wrapper();
	await first.memorizeDocuments([{ id: 'scene', text: 'The harbor was dark.' }]);
	const { WarmMemorySystem } = await import('warm-memory');
	const open = () =>
		new WarmMemorySystem(4, store, {
			embeddingModel: embeddingSpace.model,
			embeddingRevision: embeddingSpace.revision,
			embeddingDimensions: embeddingSpace.dimensions,
		});
	await first.destroy();
	expect(open).toThrow(/already open by another engine/);
	await second.destroy();
	const raw = open();
	expect(await raw.listDocuments(undefined, 10)).toHaveLength(1);
	raw.close();
});
