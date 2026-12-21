import { mkdtemp, mkdir, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	MODEL_CATALOG,
	installModel,
	listModels,
	readModelSettings,
	removeModel,
	transformersRuntimeInstalled,
} from '../../../src/setup/models.js';
import { loadWarmModels } from '../../../src/services/memory/warm-models.js';

const embedder = MODEL_CATALOG.find((model) => model.id === 'embedder-minilm')!;

describe('model setup', () => {
	let root: string;
	let env: NodeJS.ProcessEnv;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'scrivener-models-'));
		env = { SCRIVENER_DATA_DIR: root };
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	/** Files of the right size count as downloaded, so install only records the setting. */
	async function placeFiles(id: string): Promise<void> {
		const model = MODEL_CATALOG.find((item) => item.id === id)!;
		for (const file of model.files) {
			const path = join(root, 'models', model.id, model.revision, file.path);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, '');
			await truncate(path, file.size);
		}
	}

	it('refuses a download whose bytes do not match and leaves no settings or partial files', async () => {
		const fetch = async () => new Response('not the model');
		await expect(installModel('embedder-minilm', { env, fetch })).rejects.toThrow(
			/incomplete|Checksum/
		);
		expect(existsSync(join(root, 'models.json'))).toBe(false);
		const folder = join(root, 'models', embedder.id, embedder.revision);
		expect(
			(await readdir(folder, { recursive: true })).filter((name) => name.endsWith('.partial'))
		).toEqual([]);
		await expect(
			installModel('embedder-minilm', {
				env,
				fetch: async () => new Response('x'.repeat(10_000)),
			})
		).rejects.toThrow(/larger than expected/);
	});

	it('stops a download in progress without leaving a partial file', async () => {
		const stop = new AbortController();
		const fetch = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.enqueue(new Uint8Array(4096));
						stop.abort();
					},
				})
			);
		await expect(
			installModel('embedder-minilm', { env, fetch, signal: stop.signal })
		).rejects.toThrow(/abort/i);
		const folder = join(root, 'models', embedder.id, embedder.revision);
		expect(
			(await readdir(folder, { recursive: true })).filter((name) => name.endsWith('.partial'))
		).toEqual([]);
		expect(existsSync(join(root, 'models.json'))).toBe(false);
	});

	it('records installed models as active, keeps one parser, and removes them', async () => {
		await placeFiles('embedder-minilm');
		await placeFiles('parser-de');
		await placeFiles('parser-fr');
		const fetch = async () => {
			throw new Error('nothing should be downloaded');
		};
		await installModel('embedder-minilm', { env, fetch });
		await installModel('parser-de', { env, fetch });
		await installModel('parser-fr', { env, fetch });
		const settings = readModelSettings(env);
		expect(settings.embedder).toMatchObject({
			modelId: 'Xenova/all-MiniLM-L6-v2',
			revision: embedder.revision,
			dtype: 'q8',
		});
		expect(settings.parser).toMatchObject({ id: 'parser-fr', language: 'fr' });
		const listed = await listModels(env);
		expect(listed.models.filter((model) => model.installed).map((model) => model.id)).toEqual([
			'embedder-minilm',
			'parser-de',
			'parser-fr',
		]);
		expect(listed.models.filter((model) => model.active).map((model) => model.id)).toEqual([
			'embedder-minilm',
			'parser-fr',
		]);
		await removeModel('parser-de', env);
		expect(readModelSettings(env).parser?.id).toBe('parser-fr');
		await removeModel('parser-fr', env);
		expect(readModelSettings(env).parser).toBeUndefined();
		expect(existsSync(join(root, 'models', 'parser-fr'))).toBe(false);
		await expect(installModel('nope', { env })).rejects.toThrow(/Unknown model/);
	});

	it('rejects a damaged settings file instead of treating it as no models', async () => {
		await writeFile(join(root, 'models.json'), '{"schemaVersion":2}');
		expect(() => readModelSettings(env)).toThrow(/schemaVersion 1/);
	});

	it('falls back to lexical search when installed models cannot run', async () => {
		expect(transformersRuntimeInstalled()).toBe(false);
		await placeFiles('embedder-minilm');
		await installModel('embedder-minilm', { env, fetch: async () => new Response('') });
		const saved = process.env.SCRIVENER_DATA_DIR;
		process.env.SCRIVENER_DATA_DIR = root;
		try {
			await expect(loadWarmModels()).resolves.toBeUndefined();
		} finally {
			if (saved === undefined) delete process.env.SCRIVENER_DATA_DIR;
			else process.env.SCRIVENER_DATA_DIR = saved;
		}
	});
});
