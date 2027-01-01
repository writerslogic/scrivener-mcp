import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { PersistentStore } from '../../../src/services/editorial/persistent-store.js';
import { ProjectSource } from '../../../src/services/editorial/project-source.js';
import {
	manuscriptDocuments,
	registerProject,
} from '../../../src/services/editorial/project-registry.js';
import { RTFHandler } from '../../../src/services/parsers/rtf-handler.js';
import { SeriesBible } from '../../../src/services/editorial/series-bible.js';
import { ContinuityService } from '../../../src/services/editorial/continuity-service.js';
import { sourcePassage } from '../../../src/services/editorial/provenance.js';
import type { ScrivenerDocument } from '../../../src/types/index.js';

const FIRST = '10000000-0000-4000-8000-000000000001';
const SECOND = '10000000-0000-4000-8000-000000000002';
const RESEARCH = '10000000-0000-4000-8000-000000000003';
const EXCLUDED = '10000000-0000-4000-8000-000000000004';
let root: string;
const stores = new Set<PersistentStore>();
function openStore(file: string): PersistentStore {
	const store = new PersistentStore(file);
	stores.add(store);
	return store;
}
function closeStore(store: PersistentStore): void {
	store.close();
	stores.delete(store);
}
function document(
	id: string,
	text: string,
	options: Partial<ScrivenerDocument> = {}
): ScrivenerDocument {
	return { id, title: text, type: 'Text', path: `Manuscript/${text}`, ...options };
}
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'scrivener-project-source-'));
});
afterEach(async () => {
	for (const store of stores) store.close();
	stores.clear();
	await rm(root, { recursive: true, force: true });
});

it('retains a stable canonical project identity across independently opened database handles and restart', async () => {
	const file = join(root, '.scrivener-mcp', 'editorial.sqlite');
	const firstStore = openStore(file);
	const first = new ProjectSource(
		join(root, '.'),
		firstStore,
		async () => [],
		async () => ''
	);
	const secondStore = openStore(file);
	const second = new ProjectSource(
		root,
		secondStore,
		async () => [],
		async () => ''
	);
	expect(second.projectId).toBe(first.projectId);
	expect(first.projectPath).toBe(realpathSync(resolve(root)));
	const identity = first.projectId;
	closeStore(firstStore);
	closeStore(secondStore);
	const restarted = new ProjectSource(
		root,
		openStore(file),
		async () => [],
		async () => ''
	);
	expect(restarted.projectId).toBe(identity);
	expect(restarted.projectId).toMatch(/^[0-9a-f-]{36}$/i);
});

it.each(['', null, 7, {}, 'not-a-uuid'])(
	'rejects malformed persisted identity without replacing its history: %j',
	(value) => {
		const store = openStore(join(root, '.scrivener-mcp', 'editorial.sqlite'));
		store.put('identity', 'project', value);
		expect(
			() =>
				new ProjectSource(
					root,
					store,
					async () => [],
					async () => ''
				)
		).toThrow('identity is invalid');
		expect(store.get('identity', 'project')).toEqual(value);
	}
);

it('binds source revisions to exact raw RTF and refreshes text without stale content caching', async () => {
	const parser = new RTFHandler();
	const originals = new Map([
		[FIRST, parser.convertToRTF('Café — 星 🌙')],
		[SECOND, parser.convertToRTF('Second scene')],
	]);
	const selected = [
		document(FIRST, 'The harbor', {
			metadata: { storyTime: 'morning', label: 'old' },
			customMetadata: { storyTime: '2040-05-01' },
			sectionTypeId: 'scene',
		}),
		document(SECOND, 'Return'),
	];
	const source = new ProjectSource(
		root,
		openStore(join(root, 'state.sqlite')),
		async () => selected,
		async (id) => originals.get(id)!
	);
	const first = await source.read(FIRST);
	expect(first.text).toBe('Café — 星 🌙');
	expect(first.revision).toBe(
		createHash('sha256').update(originals.get(FIRST)!, 'utf8').digest('hex')
	);
	expect(first.metadata).toMatchObject({
		storyTime: '2040-05-01',
		label: 'old',
		sectionTypeId: 'scene',
	});
	originals.set(FIRST, originals.get(FIRST)!.replace('\\rtf1', '\\rtf1\\viewkind4'));
	const formattingOnly = await source.read(FIRST);
	expect(formattingOnly.text).toBe(first.text);
	expect(formattingOnly.revision).not.toBe(first.revision);
	originals.set(FIRST, parser.convertToRTF('Café — a changed scene 🌙'));
	const changed = await source.read(FIRST);
	expect(changed.text).toBe('Café — a changed scene 🌙');
	expect(changed.revision).not.toBe(formattingOnly.revision);
	const list = await source.list();
	expect(list.map((item) => [item.documentId, item.order])).toEqual([
		[FIRST, 0],
		[SECOND, 1],
	]);
	expect(list[0].revision).toBe(changed.revision);
});

it('reuses parsing only after checking fresh raw content and returns fresh binder metadata', async () => {
	let raw = new RTFHandler().convertToRTF('An unchanged scene.');
	const documents = [document(FIRST, 'Original title')];
	const parse = jest.spyOn(RTFHandler.prototype, 'parseRTF');
	try {
		const source = new ProjectSource(
			root,
			openStore(join(root, 'cache.sqlite')),
			async () => documents,
			async () => raw
		);
		expect((await source.read(FIRST)).text).toBe('An unchanged scene.');
		documents[0] = { ...documents[0], title: 'Revised title' };
		expect((await source.read(FIRST)).title).toBe('Revised title');
		expect(parse).toHaveBeenCalledTimes(1);
		raw = new RTFHandler().convertToRTF('A changed scene.');
		expect((await source.read(FIRST)).text).toBe('A changed scene.');
		expect(parse).toHaveBeenCalledTimes(2);
	} finally {
		parse.mockRestore();
	}
});

it('keeps research and excluded draft text out of manuscript analysis while allowing explicit active-project provenance reads', async () => {
	const chapter = document('10000000-0000-4000-8000-000000000010', 'Chapter One', {
		type: 'Folder',
		children: [
			document(FIRST, 'Scene One'),
			document(EXCLUDED, 'Rough draft', { includeInCompile: false }),
		],
	});
	const draft = document('10000000-0000-4000-8000-000000000011', 'Manuscript', {
		type: 'Folder',
		children: [chapter],
	});
	(draft as { type: string }).type = 'DraftFolder';
	const research = document(RESEARCH, 'Research notes');
	const tree = [draft, research];
	const active = [draft, chapter, ...chapter.children!, research];
	const source = new ProjectSource(
		root,
		openStore(join(root, 'scope.sqlite')),
		async () => manuscriptDocuments(tree),
		async (id) =>
			new RTFHandler().convertToRTF(
				id === RESEARCH ? 'Confirmed world-rule reference' : 'Manuscript prose'
			),
		async () => active
	);
	expect((await source.list()).map((item) => item.documentId)).toEqual([FIRST]);
	expect((await source.list({ scope: 'all' })).map((item) => item.documentId)).toEqual([
		FIRST,
		EXCLUDED,
		RESEARCH,
	]);
	const reference = await source.read(RESEARCH);
	expect(reference.text).toBe('Confirmed world-rule reference');
	expect(reference.documentId).toBe(RESEARCH);
	expect(reference.order).toBe(Number.MAX_SAFE_INTEGER);
	expect((await source.read(EXCLUDED)).documentId).toBe(EXCLUDED);
	await expect(source.read('10000000-0000-4000-8000-000000000099')).rejects.toThrow(
		/selected project scope/
	);
});

it.each([1, 2, 3])(
	'checks a requested two-document source budget before reading %i documents',
	async (count) => {
		let reads = 0;
		const source = new ProjectSource(
			root,
			openStore(join(root, 'budget.sqlite')),
			async () =>
				Array.from({ length: count }, (_, index) => document(`scene-${index}`, 'Scene')),
			async () => {
				reads++;
				return '';
			}
		);
		if (count > 2) {
			await expect(source.list({ maxDocuments: 2 })).rejects.toThrow('document budget');
			expect(reads).toBe(0);
		} else expect(await source.list({ maxDocuments: 2 })).toHaveLength(count);
	}
);

it('reads a selected batch from one fresh binder snapshot and rereads current saved bytes', async () => {
	let binder = [document(FIRST, 'First'), document(SECOND, 'Second')];
	let raw = '{\\rtf1\\ansi Original}';
	const list = jest.fn(async () => binder);
	const read = jest.fn(async () => raw);
	const source = new ProjectSource(
		root,
		openStore(join(root, 'batch.sqlite')),
		list,
		read,
		async () => [...binder, document(RESEARCH, 'Research')]
	);
	const initial = await source.readMany([SECOND, FIRST]);
	expect(initial.map((doc) => doc.order)).toEqual([1, 0]);
	expect(list).toHaveBeenCalledTimes(1);
	expect(read).toHaveBeenCalledTimes(2);
	raw = '{\\rtf1\\ansi Revised}';
	binder = [document(FIRST, 'Renamed')];
	const [revised] = await source.readMany([FIRST]);
	expect(revised.text).toBe('Revised');
	expect(revised.title).toBe('Renamed');
	expect(revised.revision).not.toBe(initial[1].revision);
	await expect(source.readMany([FIRST, SECOND])).rejects.toThrow('selected project scope');
	await expect(source.readMany([RESEARCH])).rejects.toThrow('selected project scope');
	expect(read).toHaveBeenCalledTimes(3);
	expect((await source.readMany([RESEARCH], { scope: 'all' }))[0].documentId).toBe(RESEARCH);
});

it.each([1, 2, 3])(
	'bounds a batch at two documents and two decoded characters: %i',
	async (count) => {
		const docs = [FIRST, SECOND, RESEARCH].map((id) => document(id, 'Scene'));
		const read = jest.fn(async () => '{\\rtf1\\ansi x}');
		const source = new ProjectSource(
			root,
			openStore(join(root, 'batch-budget.sqlite')),
			async () => docs,
			read
		);
		const ids = docs.slice(0, count).map((doc) => doc.id);
		if (count > 2) {
			await expect(source.readMany(ids, { maxDocuments: 2 })).rejects.toThrow(
				'document budget'
			);
			expect(read).not.toHaveBeenCalled();
			await expect(source.readMany(ids, { maxCharacters: 2 })).rejects.toThrow(
				'character analysis budget'
			);
		} else
			expect(await source.readMany(ids, { maxDocuments: 2, maxCharacters: 2 })).toHaveLength(
				count
			);
		await expect(source.readMany([FIRST, FIRST])).rejects.toThrow(
			'Invalid source document selection'
		);
	}
);

it.each([2, 3, 4])(
	'checks a requested three-character source budget against %i decoded characters',
	async (count) => {
		const raw = new RTFHandler().convertToRTF('x'.repeat(count));
		const source = new ProjectSource(
			root,
			openStore(join(root, 'budget.sqlite')),
			async () => [document(FIRST, 'Scene')],
			async () => raw
		);
		if (count > 3)
			await expect(source.list({ maxCharacters: 3 })).rejects.toThrow(
				'character analysis budget'
			);
		else expect((await source.list({ maxCharacters: 3 }))[0].text).toHaveLength(count);
	}
);

it.each([9999, 10000, 10001])(
	'enforces the manuscript document budget at %i documents',
	async (count) => {
		const documents = Array.from({ length: count }, (_, index) =>
			document(`10000000-0000-4000-8000-${String(index).padStart(12, '0')}`, `Scene ${index}`)
		);
		let materialized = 0;
		const source = new ProjectSource(
			root,
			openStore(join(root, 'budget.sqlite')),
			async () => documents,
			async () => {
				materialized++;
				return '';
			}
		);
		if (count <= 10000) {
			const result = await source.list();
			expect(result).toHaveLength(count);
			expect(result[result.length - 1].order).toBe(count - 1);
			expect(result.every((item) => item.text === '')).toBe(true);
		} else {
			await expect(source.list()).rejects.toThrow(/10000 documents/);
			await expect(source.read(documents[0].id)).rejects.toThrow(/10000 documents/);
			expect(materialized).toBe(0);
		}
	}
);

it('rejects repeated binder document identities even when UUID letter casing differs', async () => {
	const upper = 'ABCDEF12-ABCD-4ABC-8ABC-ABCDEF123456';
	let materialized = 0;
	const source = new ProjectSource(
		root,
		openStore(join(root, 'duplicates.sqlite')),
		async () => [document(upper, 'Original'), document(upper.toLowerCase(), 'Duplicate')],
		async () => {
			materialized++;
			return '';
		}
	);
	await expect(source.list()).rejects.toThrow(/duplicate document identities/);
	await expect(source.read(upper)).rejects.toThrow(/duplicate document identities/);
	expect(materialized).toBe(0);
});

it('refuses to register a copied identity while the original project exists and preserves the original registration', async () => {
	const originalPath = join(root, 'Original.scriv');
	const copiedPath = join(root, 'Copy.scriv');
	await mkdir(originalPath);
	await mkdir(copiedPath);
	const registry = openStore(join(root, 'registry.sqlite'));
	const originalStore = openStore(join(originalPath, 'state.sqlite'));
	const original = new ProjectSource(
		originalPath,
		originalStore,
		async () => [],
		async () => ''
	);
	registerProject(registry, original);
	const copiedStore = openStore(join(copiedPath, 'state.sqlite'));
	copiedStore.put('identity', 'project', original.projectId);
	const copied = new ProjectSource(
		copiedPath,
		copiedStore,
		async () => [],
		async () => ''
	);
	expect(() => registerProject(registry, copied)).toThrow(
		/copied project shares an editorial identity/
	);
	expect(registry.get('registered-projects', original.projectId)).toMatchObject({
		projectPath: original.projectPath,
	});
	closeStore(originalStore);
	await rm(originalPath, { recursive: true });
	registerProject(registry, copied);
	expect(registry.get('registered-projects', original.projectId)).toMatchObject({
		projectPath: copied.projectPath,
	});
});

it('accepts another process registering the same location, and refuses a different one', async () => {
	const projectPath = join(root, 'Shared.scriv');
	await mkdir(projectPath);
	const projectStore = openStore(join(projectPath, 'state.sqlite'));
	const source = new ProjectSource(
		projectPath,
		projectStore,
		async () => [],
		async () => ''
	);
	const registerAfter = (name: string, otherPath: string): PersistentStore => {
		const registry = openStore(join(root, name));
		const transaction = registry.transaction.bind(registry);
		jest.spyOn(registry, 'transaction').mockImplementationOnce((operation) => {
			registry.put('registered-projects', source.projectId, {
				projectId: source.projectId,
				projectPath: otherPath,
			});
			return transaction(operation);
		});
		return registry;
	};
	const same = registerAfter('same.sqlite', source.projectPath);
	registerProject(same, source);
	expect(same.get('registered-projects', source.projectId)).toMatchObject({
		projectPath: source.projectPath,
	});
	const moved = registerAfter('moved.sqlite', join(root, 'Elsewhere.scriv'));
	expect(() => registerProject(moved, source)).toThrow(/changed concurrently/);
});

it('rechecks removed binder documents as unavailable provenance and stale continuity evidence without aborting', async () => {
	const store = openStore(join(root, 'removed-source.sqlite'));
	const parser = new RTFHandler();
	const saved = new Map([
		[FIRST, parser.convertToRTF('Mara has blue eyes.')],
		[SECOND, parser.convertToRTF('Mara has green eyes.')],
	]);
	let documents = [document(FIRST, 'Earlier scene'), document(SECOND, 'Later scene')];
	const source = new ProjectSource(
		root,
		store,
		async () => documents,
		async (id) => saved.get(id)!
	);
	const bible = new SeriesBible(source, store);
	const continuity = new ContinuityService(source, store, bible);
	const quoted = await source.read(FIRST);
	const scope = { kind: 'project' as const, id: source.projectId };
	await bible.curate({
		scope,
		kind: 'character',
		subject: 'Mara',
		predicate: 'eye-color',
		value: 'blue',
		confidence: 'confirmed',
		sources: [sourcePassage(quoted, 0, quoted.text.length)],
	});
	const finding = (await continuity.analyze()).issues[0];
	expect(finding).toBeDefined();
	documents = documents.filter((entry) => entry.id !== FIRST);
	const checkedBible = await bible.recheck(scope);
	expect(checkedBible.unavailable).toBe(1);
	expect(checkedBible.facts[0]).toMatchObject({
		stale: true,
		sourceStates: [{ state: 'unavailable' }],
	});
	const checkedFinding = await continuity.recheck(finding.id);
	expect(checkedFinding[0].stale).toBe(true);
});
