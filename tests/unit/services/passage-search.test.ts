import { semanticSearchHandler } from '../../../src/handlers/analysis-handlers/advanced.js';
import type { HandlerContext } from '../../../src/handlers/types.js';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WarmModels } from '../../../src/services/memory/warm-models.js';
import { PassageSearch } from '../../../src/services/editorial/passage-search.js';
import { PersistentStore } from '../../../src/services/editorial/persistent-store.js';
import { ProjectSource } from '../../../src/services/editorial/project-source.js';
import { RTFHandler } from '../../../src/services/parsers/rtf-handler.js';
import { HolographicMemorySystem } from '../../../src/services/memory/hhm/holographic-memory-system.js';
import type { ManuscriptSource, SourceDocument } from '../../../src/services/editorial/types.js';

interface RelevanceFixture {
	documents: Array<{ id: string; title: string; text: string }>;
	queries: Array<{ query: string; relevantDocumentId: string }>;
}

interface SyncCatalog {
	applied: string[];
	pending: string[];
}

describe('local passage retrieval', () => {
	let dir: string;
	let store: PersistentStore;
	let search: PassageSearch;
	let engine: HolographicMemorySystem;
	let engines: Set<HolographicMemorySystem>;
	let documents: SourceDocument[];
	let source: ManuscriptSource;
	let fixture: RelevanceFixture;
	let expectedCloseError: Error | undefined;

	function newEngine(): HolographicMemorySystem {
		const hms = new HolographicMemorySystem({
			engine: 'fallback',
			dimensions: 30,
			embeddingSpace: { model: 'scrivener-story-concepts', revision: '1', dimensions: 30 },
		});
		engines.add(hms);
		return hms;
	}

	function openSearch(hms = newEngine()): void {
		store = new PersistentStore(join(dir, 'editorial.sqlite'));
		engine = hms;
		search = new PassageSearch(source, store, engine);
	}

	function reviseDocument(index: number, text: string): void {
		documents[index] = {
			...documents[index],
			text,
			revision: createHash('sha256').update(text).digest('hex'),
		};
	}

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'scrivener-passages-'));
		engines = new Set();
		expectedCloseError = undefined;
		fixture = JSON.parse(
			await readFile(join(__dirname, '../../fixtures/passage-relevance.json'), 'utf8')
		) as RelevanceFixture;
		documents = fixture.documents.map((doc, order) => ({
			projectId: 'fixture-project',
			documentId: doc.id,
			title: doc.title,
			text: doc.text,
			revision: createHash('sha256').update(doc.text).digest('hex'),
			path: `Draft/${doc.title}`,
			order,
			metadata: {},
		}));
		source = {
			projectId: 'fixture-project',
			projectPath: dir,
			list: async () => documents,
			read: async (id) => {
				const doc = documents.find((item) => item.documentId === id);
				if (!doc) throw new Error('Missing fixture document');
				return doc;
			},
		};
		openSearch();
	});

	async function modelSearch(rerank?: WarmModels['rerank'], dimensions = 2): Promise<WarmModels> {
		await search.close();
		store.close();
		const space = {
			model: 'fixture-local-model',
			revision: '1',
			dimensions,
			normalization: 'l2' as const,
			metric: 'cosine' as const,
		};
		engine = new HolographicMemorySystem({
			engine: 'fallback',
			dimensions: 30,
			embeddingSpace: space,
		});
		engines.add(engine);
		const models: WarmModels = {
			fingerprint: 'a'.repeat(64),
			embedder: {
				space,
				encodeDocuments: async (texts) =>
					texts.map((text) => [
						...(text.includes('orchid') ? [1, 0] : [0.8, 0.6]),
						...new Array<number>(dimensions - 2).fill(0),
					]),
				encodeQuery: async () => [1, ...new Array<number>(dimensions - 1).fill(0)],
			},
			rerank,
			close: jest.fn(async () => undefined),
		};
		store = new PersistentStore(join(dir, 'editorial.sqlite'));
		search = new PassageSearch(source, store, engine, models);
		return models;
	}

	it('retrieves model semantics outside the concept vocabulary with exact source scope', async () => {
		documents.splice(2);
		reviseDocument(0, 'An orchid bloomed beneath the window.');
		reviseDocument(1, 'A steam locomotive crossed the viaduct.');
		const models = await modelSearch();
		const result = await search.search('botanical specimen', { mode: 'semantic' });
		expect(result.results[0]).toMatchObject({
			documentId: documents[0].documentId,
			quote: documents[0].text,
			revision: documents[0].revision,
			semanticScore: 1,
			matchedConcepts: [],
		});
		expect(result.method).toContain('local model embeddings');
		const scoped = await search.search('botanical specimen', {
			mode: 'semantic',
			documentIds: [documents[1].documentId],
		});
		expect(scoped.results.map((hit) => hit.documentId)).toEqual([documents[1].documentId]);
		await search.close();
		expect(models.close).not.toHaveBeenCalled();
	});

	it('reranks verified candidates and preserves keyword ordering and component scores', async () => {
		documents.splice(2);
		reviseDocument(0, 'An orchid bloomed beneath the window.');
		reviseDocument(1, 'A steam locomotive crossed the viaduct.');
		const rerank = jest.fn(async (_query: string, texts: string[]) =>
			texts.map((text) => (text.includes('locomotive') ? 4 : -2))
		);
		await modelSearch(rerank);
		const result = await search.search('botanical specimen', { mode: 'semantic' });
		expect(result.results.map((hit) => hit.documentId)).toEqual([
			documents[1].documentId,
			documents[0].documentId,
		]);
		expect(result.results[1]).toMatchObject({ score: -2, semanticScore: 1 });
		expect((await search.search('orchid', { mode: 'keyword' })).results[0].documentId).toBe(
			documents[0].documentId
		);
		expect(rerank).toHaveBeenCalledTimes(1);
	});

	it.each([{ scores: [] }, { scores: [NaN] }, { scores: [Infinity] }])(
		'rejects invalid reranker outputs %j',
		async ({ scores }) => {
			documents.splice(1);
			await modelSearch(async () => scores);
			await expect(search.search('botanical specimen', { mode: 'semantic' })).rejects.toThrow(
				'one finite score'
			);
		}
	);

	it('keeps failed embedding batches pending and retries without partial documents', async () => {
		documents.splice(2);
		const models = await modelSearch();
		jest.spyOn(engine, 'getStats').mockReturnValue({
			...engine.getStats(),
			persistentDocuments: true,
		});
		jest.spyOn(models.embedder!, 'encodeDocuments').mockResolvedValueOnce([
			[1, 0],
			[NaN, 0],
		]);
		await expect(search.refresh()).rejects.toThrow();
		expect(await engine.listDocuments()).toEqual([]);
		expect(
			store.get<SyncCatalog>('passage-hms:fixture-project:' + models.fingerprint, 'v2')
				?.pending
		).toHaveLength(2);
		await search.refresh();
		expect(await engine.listDocuments()).toHaveLength(2);
	});

	it('repairs lost native documents and removes orphaned owned passages on reopening', async () => {
		jest.spyOn(engine, 'getStats').mockReturnValue({
			...engine.getStats(),
			persistentDocuments: true,
		});
		await search.refresh();
		const original = (await engine.searchDocuments('plan'))[0];
		await engine.deleteDocument(original.documentId);
		await engine.memorizeDocuments([
			{
				id: 'f'.repeat(64),
				text: 'obsolete',
				metadata: {
					projectId: source.projectId,
					indexVersion: 2,
					passageId: 'f'.repeat(64),
				},
			},
		]);
		const retained = engine;
		await search.close();
		store.close();
		openSearch(retained);
		await search.refresh();
		expect((await engine.searchDocuments('plan'))[0].documentId).toBe(original.documentId);
		expect(await engine.searchDocuments('obsolete')).toEqual([]);
		expect(await engine.listDocuments()).toHaveLength(documents.length);
	});

	it('retries failed native index maintenance after a completed document update', async () => {
		await search.refresh();
		reviseDocument(0, 'An orchid bloomed.');
		const maintain = jest
			.spyOn(engine, 'maintainDocumentIndex')
			.mockRejectedValueOnce(new Error('index unavailable'));
		await expect(search.refresh()).rejects.toThrow('index unavailable');
		await search.refresh();
		expect(maintain).toHaveBeenCalledTimes(2);
		expect((await search.search('orchid', { mode: 'keyword' })).results[0].quote).toBe(
			documents[0].text
		);
	});

	it.each([0.799, 0.8, 0.801])(
		'applies public semantic threshold %d to cosine, independently of reranker logits',
		async (threshold) => {
			documents.splice(2);
			reviseDocument(0, 'An orchid bloomed.');
			reviseDocument(1, 'A locomotive crossed the viaduct.');
			await modelSearch(async (_query, texts) =>
				texts.map((text) => (text.includes('locomotive') ? -1 : -2))
			);
			const context = {
				project: { getEditorialServices: () => ({ search }) },
			} as unknown as HandlerContext;
			const response = await semanticSearchHandler.handler(
				{ query: 'botanical specimen', threshold },
				context
			);
			const results = response.structuredContent!.results as Array<{
				score: number;
				id: string;
			}>;
			expect(results).toHaveLength(threshold > 0.8 ? 1 : 2);
			expect(results.every((result) => result.score >= threshold)).toBe(true);
			if (threshold <= 0.8) expect(results[0].id).toBe(documents[1].documentId);
		}
	);

	it.each([255, 256, 257])(
		'indexes %d high-dimensional passages within the native vector allocation limit',
		async (count) => {
			const template = documents[0];
			documents = Array.from({ length: count }, (_, index) => ({
				...template,
				documentId: 'scene-' + index,
				order: index,
			}));
			await modelSearch(undefined, 4096);
			await search.refresh();
			expect(await engine.listDocuments(undefined, 1000)).toHaveLength(count);
		}
	);

	it('retains absolute cosine relevance when every indexed passage matches the concept', async () => {
		documents.splice(2);
		reviseDocument(0, 'Her hands shook.');
		reviseDocument(1, 'The prisoner was locked in a cell. Her hands shook.');
		const result = await search.search('fear', { mode: 'semantic' });
		expect(result.results).toHaveLength(2);
		for (const hit of result.results) {
			expect(hit.score).toBeCloseTo(hit.semanticScore, 12);
			expect(hit.score).toBeGreaterThan(0.3);
		}
	});

	it('reindexes changed canonical text even when the raw source revision is unchanged', async () => {
		reviseDocument(0, 'Alpha amber.');
		await search.refresh();
		const revision = documents[0].revision;
		documents[0] = { ...documents[0], text: 'Bravo berry.' };
		expect((await search.refresh()).changedDocuments).toBe(1);
		const result = await search.search('bravo', { mode: 'keyword' });
		expect(result.results[0]).toMatchObject({ documentId: documents[0].documentId, revision });
		expect(result.results[0].quote).toBe('Bravo berry.');
		expect((await search.search('alpha', { mode: 'keyword' })).results).toHaveLength(0);
	});

	afterEach(async () => {
		jest.restoreAllMocks();
		try {
			await search.close().catch((error: unknown) => {
				if (error !== expectedCloseError) throw error;
			});
		} finally {
			try {
				await Promise.all([...engines].map((hms) => hms.destroy()));
			} finally {
				store.close();
				await rm(dir, { recursive: true, force: true });
			}
		}
	});

	it('ranks zero-keyword-overlap relevance cases using only the declared local concept space', async () => {
		for (const entry of fixture.queries) {
			const result = await search.search(entry.query, { mode: 'semantic', limit: 3 });
			expect(result.results[0]?.documentId).toBe(entry.relevantDocumentId);
			expect(result.results[0]?.keywordScore).toBe(0);
			expect(result.results[0]?.semanticScore).toBeGreaterThan(0.4);
			expect(result.results[0]?.matchedConcepts.length).toBeGreaterThan(0);
		}
		const unknown = await search.search('nonrepresentational epistemology', {
			mode: 'semantic',
		});
		expect(unknown.results).toEqual([]);
		expect(unknown.limitations).toContain('bounded English');
		expect(unknown.method).toContain('Warm document');
		expect(store.get('passage-hms:fixture-project', 'v2')).toBeUndefined();
	});

	it('keeps Unicode passages, context, lines and revisions through incremental changes and fresh fallback restart', async () => {
		reviseDocument(
			0,
			`Prelude 🌙\n\n${'A quiet threshold. '.repeat(90)}\n\nHer closest friend sold their plan to the enemy.`
		);
		const first = await search.search('betrayal', { mode: 'semantic', contextChars: 80 });
		const hit = first.results[0];
		expect(hit.documentId).toBe(documents[0].documentId);
		expect(documents[0].text.slice(hit.start, hit.end)).toBe(hit.quote);
		expect(documents[0].text.slice(hit.contextStart, hit.contextEnd)).toBe(hit.context);
		expect(hit.line).toBe(documents[0].text.slice(0, hit.start).split('\n').length);
		await search.close();
		store.close();
		openSearch();
		expect((await search.refresh()).changedDocuments).toBe(0);
		expect((await search.search('betrayal', { mode: 'semantic' })).results[0].revision).toBe(
			documents[0].revision
		);
		reviseDocument(0, 'The baker arranged fresh loaves.');
		const changed = await search.search('betrayal', { mode: 'semantic' });
		expect(changed.index.changedDocuments).toBe(1);
		expect(changed.results).toEqual([]);
		documents.splice(1, 1);
		reviseDocument(3, ' \n ');
		const summary = await search.refresh();
		expect(summary.removedDocuments).toBe(1);
		expect(summary.documents).toBe(documents.length - 1);
	});

	it('enforces result and scope bounds while synchronizing all current documents independently of search scope', async () => {
		for (const limit of [0, 51])
			await expect(search.search('bread', { limit })).rejects.toThrow('1 to 50');
		await expect(
			search.search('bread', { documentIds: Array(10001).fill(documents[0].documentId) })
		).rejects.toThrow('scope');
		for (const limit of [1, 50]) {
			const result = await search.search('betrayal', {
				mode: 'semantic',
				limit,
				documentIds: [documents[4].documentId],
			});
			expect(result.results).toEqual([]);
		}
		expect(
			(
				await search.search('storm', {
					mode: 'semantic',
					documentIds: [documents[5].documentId],
				})
			).results[0].documentId
		).toBe(documents[5].documentId);
		expect((await search.search('storm', { documentIds: [] })).results).toEqual([]);
		expect(
			(await search.search('plan', { documentIds: ['unrelated-project-document'] })).results
		).toEqual([]);
	});

	it('reads each matched source once and never splits UTF16 characters at passage or context boundaries', async () => {
		reviseDocument(
			0,
			`${'x'.repeat(1399)}😀\n${'Rain swept over the harbor 🌙.\n'.repeat(200)}`
		);
		let reads = 0;
		const read = source.read;
		source.read = async (id) => {
			reads++;
			return read(id);
		};
		const result = await search.search('storm', {
			mode: 'semantic',
			limit: 4,
			contextChars: 1,
			documentIds: [documents[0].documentId],
		});
		expect(result.results).toHaveLength(4);
		expect(reads).toBe(1);
		for (const hit of result.results) {
			expect(hit.revision).toBe(documents[0].revision);
			expect(hit.quote).toBe(documents[0].text.slice(hit.start, hit.end));
			expect(hit.context).toBe(documents[0].text.slice(hit.contextStart, hit.contextEnd));
			expect(hit.line).toBe(documents[0].text.slice(0, hit.start).split('\n').length);
			for (const value of [hit.quote, hit.context]) {
				expect(value).not.toMatch(/^[\uDC00-\uDFFF]/u);
				expect(value).not.toMatch(/[\uD800-\uDBFF]$/u);
			}
		}
	});

	it('uses HMS BM25 frequency ranking and omits a source changed during final context retrieval', async () => {
		reviseDocument(0, 'lantern lantern lantern lantern harbor');
		reviseDocument(1, 'lantern bread bread bread harbor');
		const options = {
			mode: 'keyword' as const,
			documentIds: documents.slice(0, 2).map((doc) => doc.documentId),
		};
		const result = await search.search('lantern harbor', options);
		expect(result.results.map((hit) => hit.documentId)).toEqual(options.documentIds);
		expect(result.results[0].keywordScore).toBeGreaterThan(result.results[1].keywordScore);
		const read = source.read;
		source.read = async (id) => {
			if (id === documents[0].documentId) reviseDocument(0, 'A newly saved scene.');
			return read(id);
		};
		expect(
			(await search.search('lantern harbor', options)).results.map((hit) => hit.documentId)
		).toEqual([documents[1].documentId]);
	});

	it('verifies fifty returned documents using one additional binder enumeration', async () => {
		await search.close();
		const binder = Array.from({ length: 1000 }, (_, index) => ({
			id: `scene-${index}`,
			type: 'Text' as const,
			title: `Scene ${index}`,
			path: `Draft/Scene ${index}`,
		}));
		const list = jest.fn(async () => binder);
		const read = jest.fn(async () => '{\\rtf1\\ansi A familiar orchid blooms.}');
		source = new ProjectSource(dir, store, list, read);
		search = new PassageSearch(source, store, engine);
		await search.search('orchid', { mode: 'keyword', limit: 50 });
		list.mockClear();
		read.mockClear();
		const result = await search.search('orchid', { mode: 'keyword', limit: 50 });
		expect(result.results).toHaveLength(50);
		expect(list).toHaveBeenCalledTimes(2);
		expect(read).toHaveBeenCalledTimes(1050);
		expect(result.results.every((hit) => hit.quote === 'A familiar orchid blooms.')).toBe(true);
	});

	it('reparses only edited documents once indexed, even after the text cache evicts the manuscript', async () => {
		await search.close();
		const binder = Array.from({ length: 200 }, (_, index) => ({
			id: `scene-${index}`,
			type: 'Text' as const,
			title: `Scene ${index}`,
			path: `Draft/Scene ${index}`,
		}));
		const saved = new Map(binder.map(({ id }) => [id, `{\\rtf1\\ansi ${id} keeps a lantern.}`]));
		source = new ProjectSource(dir, store, async () => binder, async (id) => saved.get(id)!);
		search = new PassageSearch(source, store, engine);
		const parse = jest.spyOn(RTFHandler.prototype, 'parseRTF');
		// A manuscript larger than the source's text cache leaves nothing cached between searches.
		const evict = () => (Reflect.get(source, 'textCache') as Map<string, unknown>).clear();
		await search.search('lantern', { mode: 'keyword' });
		expect(parse).toHaveBeenCalledTimes(200);
		parse.mockClear();
		evict();
		await search.search('lantern', { mode: 'keyword', limit: 1 });
		expect(parse).toHaveBeenCalledTimes(1);
		parse.mockClear();
		evict();
		// Same length, so only the saved bytes reveal the edit.
		saved.set('scene-7', '{\\rtf1\\ansi scene-7 keeps a lanterm.}');
		const edited = await search.search('lanterm', { mode: 'keyword' });
		expect(edited.results.map((hit) => hit.documentId)).toEqual(['scene-7']);
		expect(parse).toHaveBeenCalledTimes(1);
	});

	it('revalidates source revisions and current labels through batch retrieval', async () => {
		reviseDocument(0, 'lantern lantern harbor');
		reviseDocument(1, 'lantern harbor');
		const ids = documents.slice(0, 2).map((doc) => doc.documentId);
		const single = jest.spyOn(source, 'read');
		const batch = jest.fn(async (requested: readonly string[]) => {
			reviseDocument(0, 'A newly saved scene.');
			documents[1] = { ...documents[1], title: 'Renamed', path: 'Draft/Renamed' };
			return requested.map((id) => documents.find((doc) => doc.documentId === id)!);
		});
		source.readMany = batch;
		const result = await search.search('lantern harbor', { mode: 'keyword', documentIds: ids });
		expect(batch).toHaveBeenCalledTimes(1);
		expect(single).not.toHaveBeenCalled();
		expect(result.results).toHaveLength(1);
		expect(result.results[0]).toMatchObject({
			documentId: ids[1],
			title: 'Renamed',
			path: 'Draft/Renamed',
		});
	});

	it('rejects a document moved out of the draft while search is running', async () => {
		await search.close();
		let binder = [
			{ id: 'scene-1', type: 'Text' as const, title: 'Scene', path: 'Draft/Scene' },
		];
		const research = [...binder];
		source = new ProjectSource(
			dir,
			store,
			async () => binder,
			async () => '{\\rtf1\\ansi Orchid}',
			async () => research
		);
		search = new PassageSearch(source, store, engine);
		const retrieve = engine.searchDocuments.bind(engine);
		jest.spyOn(engine, 'searchDocuments').mockImplementationOnce(async (...args) => {
			const hits = await retrieve(...args);
			binder = [];
			return hits;
		});
		await expect(search.search('Orchid', { mode: 'keyword' })).rejects.toThrow(
			'selected project scope'
		);
	});

	it('keeps the same real index current when another indexer replaces or deletes a saved document', async () => {
		const other = new PassageSearch(source, store, newEngine());
		try {
			await search.search('plan', {
				mode: 'keyword',
				documentIds: [documents[0].documentId],
			});
			const before = await engine.searchDocuments('harbor', {
				lexicalWeight: 1,
				semanticWeight: 0,
			});
			await search.search('plan', { mode: 'keyword' });
			expect(
				(await engine.searchDocuments('harbor', { lexicalWeight: 1, semanticWeight: 0 }))[0]
					.documentId
			).toBe(before[0].documentId);
			reviseDocument(0, 'Her closest friend betrayed the captain and concealed the compass.');
			await other.refresh();
			const changed = await search.search('compass', { mode: 'keyword' });
			expect(changed.index.changedDocuments).toBe(0);
			expect(changed.results[0].revision).toBe(documents[0].revision);
			expect(
				await engine.searchDocuments('plan', { lexicalWeight: 1, semanticWeight: 0 })
			).toEqual([]);
			documents.splice(0, 1);
			await other.refresh();
			expect((await search.search('compass', { mode: 'keyword' })).results).toEqual([]);
			expect(
				await engine.searchDocuments('compass', { lexicalWeight: 1, semanticWeight: 0 })
			).toEqual([]);
			expect(
				(await engine.searchDocuments('harbor', { lexicalWeight: 1, semanticWeight: 0 }))[0]
					.documentId
			).toBe(before[0].documentId);
		} finally {
			await other.close();
		}
	});

	it.each(['insert', 'flush'] as const)(
		'replays durable pending IDs after an interrupted %s without retaining superseded native documents',
		async (fault) => {
			const retained = engine;
			jest.spyOn(engine, 'getStats').mockReturnValue({
				...engine.getStats(),
				persistentDocuments: true,
			});
			const interruption = new Error(`Interrupted ${fault}`);
			if (fault === 'insert') {
				const memorize = engine.memorizeDocuments.bind(engine);
				jest.spyOn(engine, 'memorizeDocuments').mockImplementationOnce(async (inputs) => {
					await memorize(inputs);
					throw interruption;
				});
			} else {
				const flush = engine.flush.bind(engine);
				jest.spyOn(engine, 'flush').mockImplementationOnce(async () => {
					await flush();
					throw interruption;
				});
			}
			await expect(search.refresh()).rejects.toBe(interruption);
			const inserted = await engine.searchDocuments('plan', {
				lexicalWeight: 1,
				semanticWeight: 0,
			});
			expect(inserted).toHaveLength(1);
			expect(store.get<SyncCatalog>('passage-hms:fixture-project', 'v2')?.pending).toContain(
				inserted[0].documentId
			);
			expect(store.get<SyncCatalog>('passage-hms:fixture-project', 'v2')?.applied).toEqual(
				[]
			);
			await search.close();
			store.close();
			openSearch(retained);
			reviseDocument(0, 'The captain studied a brass compass.');
			expect((await search.search('compass', { mode: 'keyword' })).results[0].revision).toBe(
				documents[0].revision
			);
			expect(
				await engine.searchDocuments('plan', { lexicalWeight: 1, semanticWeight: 0 })
			).toEqual([]);
			expect(store.get<SyncCatalog>('passage-hms:fixture-project', 'v2')?.pending).toEqual(
				[]
			);
			expect(
				store.get<SyncCatalog>('passage-hms:fixture-project', 'v2')?.applied
			).toHaveLength(documents.length);
			expect((await search.refresh()).changedDocuments).toBe(0);
		}
	);

	it.each(['project', 'version', 'chunk-boundary'] as const)(
		'rejects actual index corruption of %s provenance',
		async (field) => {
			await search.refresh();
			const original = (
				await engine.searchDocuments('plan', { lexicalWeight: 1, semanticWeight: 0 })
			)[0];
			await engine.memorizeDocuments([
				{
					id: original.documentId,
					text: original.text!,
					sourceUri: original.sourceUri,
					version: field === 'version' ? 'wrong-revision' : original.version,
					metadata:
						field === 'project'
							? { ...original.metadata, projectId: 'unrelated-project' }
							: original.metadata,
					chunkWords: field === 'chunk-boundary' ? 1 : 4096,
					overlapWords: 0,
					storeText: true,
				},
			]);
			await expect(search.search('plan', { mode: 'keyword' })).rejects.toThrow(
				'inconsistent source provenance'
			);
		}
	);

	it('refuses unknown index documents on the full-project fast path while explicit scopes exclude unrelated IDs', async () => {
		await search.refresh();
		await engine.memorizeDocuments([
			{
				id: 'unrelated-document',
				text: 'A secret plan.',
				version: 'other-revision',
				metadata: { projectId: 'unrelated-project', indexVersion: 2 },
				storeText: true,
			},
		]);
		await expect(search.search('plan', { mode: 'keyword' })).rejects.toThrow(
			'inconsistent source provenance'
		);
		const scoped = await search.search('plan', {
			mode: 'keyword',
			documentIds: [documents[0].documentId],
		});
		expect(scoped.results.map((hit) => hit.documentId)).toEqual([documents[0].documentId]);
	});

	it('reports an in-flight source refresh failure during close and leaves external index ownership with its caller', async () => {
		await search.refresh();
		expectedCloseError = new Error('Synthetic source refresh failure');
		let reject!: (error: Error) => void;
		source.list = () =>
			new Promise<SourceDocument[]>((_resolve, fail) => {
				reject = fail;
			});
		const refresh = search.refresh().catch((error: unknown) => error);
		await Promise.resolve();
		const closing = search.close();
		reject(expectedCloseError);
		expect(await refresh).toBe(expectedCloseError);
		await expect(closing).rejects.toBe(expectedCloseError);
		expect(
			(await engine.searchDocuments('plan', { lexicalWeight: 1, semanticWeight: 0 }))[0].text
		).toContain('plan');
	});
});
