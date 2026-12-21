import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { warmPackageDirectory } from '../services/memory/hhm/native-loader.cjs';

/** One file of a pinned model, checked by size and SHA-256 after download. */
export interface ModelFile {
	path: string;
	size: number;
	sha256: string;
}

export type ModelKind = 'embedder' | 'reranker' | 'parser';

export interface CatalogModel {
	id: string;
	kind: ModelKind;
	title: string;
	repository: string;
	revision: string;
	license: string;
	files: readonly ModelFile[];
	/** Parser language, a BCP 47 tag. */
	language?: string;
}

/**
 * Models the setup command can download. Each is pinned to a repository revision and checked by
 * SHA-256. The embedder uses mean pooling, as Warm does; the parsers serve non-English scenes only.
 */
export const MODEL_CATALOG: readonly CatalogModel[] = [
	{
		id: 'embedder-minilm',
		kind: 'embedder',
		title: 'Search by meaning (all-MiniLM-L6-v2, 23 MB)',
		repository: 'Xenova/all-MiniLM-L6-v2',
		revision: '751bff37182d3f1213fa05d7196b954e230abad9',
		license: 'Apache-2.0',
		files: [
			{
				path: 'config.json',
				size: 650,
				sha256: '7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7',
			},
			{
				path: 'special_tokens_map.json',
				size: 125,
				sha256: 'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3',
			},
			{
				path: 'tokenizer.json',
				size: 711661,
				sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
			},
			{
				path: 'tokenizer_config.json',
				size: 366,
				sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
			},
			{
				path: 'onnx/model_quantized.onnx',
				size: 22972370,
				sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
			},
		],
	},
	{
		id: 'reranker-minilm',
		kind: 'reranker',
		title: 'Better search ranking (ms-marco-MiniLM-L-6-v2, 23 MB)',
		repository: 'Xenova/ms-marco-MiniLM-L-6-v2',
		revision: 'a09144355adeed5f58c8ed011d209bf8ee5a1fec',
		license: 'Apache-2.0',
		files: [
			{
				path: 'config.json',
				size: 824,
				sha256: 'd827779a72d27ae68cf878a6fc2e954542663fe21ca515d9f4783fc96be2d37e',
			},
			{
				path: 'special_tokens_map.json',
				size: 125,
				sha256: 'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3',
			},
			{
				path: 'tokenizer.json',
				size: 711396,
				sha256: 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66',
			},
			{
				path: 'tokenizer_config.json',
				size: 1242,
				sha256: '0b29c7bfc889e53b36d9dd3e686dd4300f6525110eaa98c76a5dafceb2029f53',
			},
			{
				path: 'onnx/model_quantized.onnx',
				size: 23143499,
				sha256: 'e9d8ebf845c413e981c175bfe49a3bfa9b3dcce2a3ba54875ee5df5a58639fbe',
			},
		],
	},
	...(
		[
			[
				'de',
				'German',
				42079671,
				'cdd03b99174d7e0e575df1eb65cc192df416918427627884da2e7341fc391aee',
			],
			[
				'es',
				'Spanish',
				71678679,
				'61a8c0c20ed795aad4345775b451aa2fc742894389a35d1d6e4359ca4c7944f1',
			],
			[
				'fr',
				'French',
				44474785,
				'37e479f75a5660cdfe9b197e2de2c5997752eafbba85a7ab4ee9f0056d2ddac9',
			],
			[
				'it',
				'Italian',
				30583605,
				'2b50ce907b432baefc3c1fec6c85b350a6a2bf025bb4df32999477dbd8429c7c',
			],
			[
				'pt',
				'Portuguese',
				77576703,
				'ad3adf9d9e3992876805029a41afcd0e391a8f3a2821afb880f15d65f08f585c',
			],
		] as const
	).map(([language, name, size, sha256]): CatalogModel => ({
		id: `parser-${language}`,
		kind: 'parser',
		title: `${name} grammar for manuscript analysis (${Math.round(size / 1e6)} MB)`,
		repository: 'Writerslogic/narrative-graph-ud',
		revision: 'f9b69da8635ed8941b65f3822234ab7e1aa613bf',
		license: 'CC-BY-SA-4.0',
		language,
		files: [{ path: `${language}.ngud`, size, sha256 }],
	})),
];

export interface EmbedderSetting {
	id: string;
	path: string;
	modelId: string;
	revision: string;
	dtype: string;
}
export interface RerankerSetting {
	id: string;
	path: string;
	dtype: string;
}
export interface ParserSetting {
	id: string;
	path: string;
	language: string;
}

/** `models.json` in the data directory. Environment variables override each entry. */
export interface ModelSettings {
	schemaVersion: 1;
	embedder?: EmbedderSetting;
	reranker?: RerankerSetting;
	parser?: ParserSetting;
}

const SETTINGS_BYTES = 64 * 1024;
const QUANTIZED_DTYPE = 'q8';

export function dataDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return env.SCRIVENER_DATA_DIR || join(homedir(), '.scrivener-mcp');
}

export function modelSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(dataDirectory(env), 'models.json');
}

function modelDirectory(model: CatalogModel, env: NodeJS.ProcessEnv): string {
	return join(dataDirectory(env), 'models', model.id, model.revision);
}

function catalogModel(id: string): CatalogModel {
	const model = MODEL_CATALOG.find((item) => item.id === id);
	if (!model)
		throw new Error(
			`Unknown model "${id}". Choose from: ${MODEL_CATALOG.map((item) => item.id).join(', ')}`
		);
	return model;
}

function parseSettings(text: string): ModelSettings {
	const value = JSON.parse(text) as Partial<ModelSettings>;
	if (!value || typeof value !== 'object' || value.schemaVersion !== 1)
		throw new Error('models.json must have schemaVersion 1');
	const settings: ModelSettings = { schemaVersion: 1 };
	const string = (item: unknown): item is string => typeof item === 'string' && item.length > 0;
	const e = value.embedder;
	if (
		e &&
		string(e.id) &&
		string(e.path) &&
		string(e.modelId) &&
		string(e.revision) &&
		string(e.dtype)
	)
		settings.embedder = {
			id: e.id,
			path: e.path,
			modelId: e.modelId,
			revision: e.revision,
			dtype: e.dtype,
		};
	const r = value.reranker;
	if (r && string(r.id) && string(r.path) && string(r.dtype))
		settings.reranker = { id: r.id, path: r.path, dtype: r.dtype };
	const p = value.parser;
	if (p && string(p.id) && string(p.path) && string(p.language))
		settings.parser = { id: p.id, path: p.path, language: p.language };
	return settings;
}

/**
 * Reads the model settings. A missing file means no models; an unreadable or invalid one is an
 * error, so a damaged file is not silently treated as "no models".
 */
export function readModelSettings(env: NodeJS.ProcessEnv = process.env): ModelSettings {
	const path = modelSettingsPath(env);
	if (!existsSync(path)) return { schemaVersion: 1 };
	const text = readFileSync(path, 'utf8');
	if (Buffer.byteLength(text) > SETTINGS_BYTES) throw new Error('models.json is too large');
	return parseSettings(text);
}

async function writeModelSettings(settings: ModelSettings, env: NodeJS.ProcessEnv): Promise<void> {
	const path = modelSettingsPath(env);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${randomUUID()}.tmp`;
	await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
	await rename(temporary, path);
}

/**
 * True when `@huggingface/transformers`, which Warm needs to run the embedder and reranker, can
 * be found from Warm's own folder, where Warm resolves it.
 */
/** The installed Narrative Lens parser, if its file is still present. */
export function installedParserPath(): string | undefined {
	const path = readModelSettings().parser?.path;
	return path && existsSync(path) ? path : undefined;
}

export function transformersRuntimeInstalled(): boolean {
	let warm: string;
	try {
		warm = warmPackageDirectory();
	} catch {
		return false;
	}
	for (let directory = warm; ; directory = dirname(directory)) {
		if (
			existsSync(
				join(directory, 'node_modules', '@huggingface', 'transformers', 'package.json')
			)
		)
			return true;
		if (dirname(directory) === directory) return false;
	}
}

export interface ModelStatus {
	id: string;
	kind: ModelKind;
	title: string;
	license: string;
	language?: string;
	bytes: number;
	installed: boolean;
	active: boolean;
}

async function installedOnDisk(model: CatalogModel, env: NodeJS.ProcessEnv): Promise<boolean> {
	const directory = modelDirectory(model, env);
	for (const file of model.files) {
		const info = await stat(join(directory, file.path)).catch(() => undefined);
		if (!info?.isFile() || info.size !== file.size) return false;
	}
	return true;
}

function activeId(settings: ModelSettings, kind: ModelKind): string | undefined {
	return settings[kind]?.id;
}

export async function listModels(env: NodeJS.ProcessEnv = process.env): Promise<{
	settingsPath: string;
	runtimeInstalled: boolean;
	models: ModelStatus[];
}> {
	const settings = readModelSettings(env);
	return {
		settingsPath: modelSettingsPath(env),
		runtimeInstalled: transformersRuntimeInstalled(),
		models: await Promise.all(
			MODEL_CATALOG.map(async (model) => ({
				id: model.id,
				kind: model.kind,
				title: model.title,
				license: model.license,
				...(model.language ? { language: model.language } : {}),
				bytes: model.files.reduce((sum, file) => sum + file.size, 0),
				installed: await installedOnDisk(model, env),
				active: activeId(settings, model.kind) === model.id,
			}))
		),
	};
}

export type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

async function download(
	url: string,
	file: ModelFile,
	target: string,
	fetcher: Fetch,
	signal: AbortSignal | undefined,
	onBytes: (bytes: number) => void
): Promise<void> {
	const response = await fetcher(url, { signal });
	if (!response.ok || !response.body)
		throw new Error(`Download failed with HTTP ${response.status}: ${file.path}`);
	const partial = `${target}.${randomUUID()}.partial`;
	const hash = createHash('sha256');
	let size = 0;
	const check = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			size += chunk.byteLength;
			if (size > file.size)
				return callback(new Error(`Download is larger than expected: ${file.path}`));
			hash.update(chunk);
			onBytes(chunk.byteLength);
			callback(null, chunk);
		},
	});
	try {
		// pipeline destroys every stream on failure or abort, so no write outlives the partial file.
		await pipeline(
			Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
			check,
			createWriteStream(partial, { mode: 0o644 }),
			signal ? { signal } : {}
		);
		if (size !== file.size) throw new Error(`Download is incomplete: ${file.path}`);
		if (hash.digest('hex') !== file.sha256) throw new Error(`Checksum mismatch: ${file.path}`);
		await rename(partial, target);
	} catch (error) {
		await rm(partial, { force: true });
		throw error;
	}
}

/**
 * Downloads a catalog model, checks every file, and makes it the active model of its kind. A
 * failed or cancelled download leaves the previous settings and files as they were.
 */
export async function installModel(
	id: string,
	options: {
		env?: NodeJS.ProcessEnv;
		fetch?: Fetch;
		signal?: AbortSignal;
		onProgress?: (done: number, total: number) => void;
	} = {}
): Promise<ModelStatus> {
	const env = options.env ?? process.env;
	const model = catalogModel(id);
	const directory = modelDirectory(model, env);
	const total = model.files.reduce((sum, file) => sum + file.size, 0);
	let done = 0;
	if (!(await installedOnDisk(model, env))) {
		for (const file of model.files) {
			const target = join(directory, file.path);
			await mkdir(dirname(target), { recursive: true, mode: 0o700 });
			await download(
				`https://huggingface.co/${model.repository}/resolve/${model.revision}/${file.path}`,
				file,
				target,
				options.fetch ?? fetch,
				options.signal,
				(bytes) => options.onProgress?.((done += bytes), total)
			);
		}
	}
	const settings = readModelSettings(env);
	if (model.kind === 'embedder')
		settings.embedder = {
			id: model.id,
			path: directory,
			modelId: model.repository,
			revision: model.revision,
			dtype: QUANTIZED_DTYPE,
		};
	else if (model.kind === 'reranker')
		settings.reranker = { id: model.id, path: directory, dtype: QUANTIZED_DTYPE };
	else
		settings.parser = {
			id: model.id,
			path: join(directory, model.files[0].path),
			language: model.language!,
		};
	await writeModelSettings(settings, env);
	return (await listModels(env)).models.find((item) => item.id === id)!;
}

/** Deletes a model's files and, when it is the active model of its kind, its setting. */
export async function removeModel(
	id: string,
	env: NodeJS.ProcessEnv = process.env
): Promise<ModelStatus> {
	const model = catalogModel(id);
	const settings = readModelSettings(env);
	if (activeId(settings, model.kind) === model.id) {
		delete settings[model.kind];
		await writeModelSettings(settings, env);
	}
	await rm(join(dataDirectory(env), 'models', model.id), { recursive: true, force: true });
	return (await listModels(env)).models.find((item) => item.id === id)!;
}
