import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { constants } from 'node:buffer';
import {
	MutationCoordinator,
	binderByteLimit,
	documentRevision,
	type MutationRecord,
} from '../../../src/services/editorial/mutation-coordinator.js';
import { PersistentStore } from '../../../src/services/editorial/persistent-store.js';
import { mutationRetentionLimits } from '../../../src/services/editorial/mutation-retention.js';

const SOURCE =
	'<?xml version="1.0" encoding="UTF-8"?><ScrivenerProject><Binder><BinderItem UUID="11111111-1111-4111-8111-111111111111" Type="Text"><Title>Original</Title></BinderItem></Binder></ScrivenerProject>';
let root: string;
let file: string;
let store: PersistentStore;

function coordinator(limit?: number): MutationCoordinator {
	return new MutationCoordinator(root, store, false, mutationRetentionLimits(), limit);
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(tmpdir(), 'scrivener-binder-journal-'));
	file = path.join(root, `${path.basename(root)}.scrivx`);
	await fs.writeFile(file, SOURCE);
	store = new PersistentStore(path.join(root, '.scrivener-mcp', 'editorial.sqlite'));
});

afterEach(async () => {
	store.close();
	await fs.rm(root, { recursive: true, force: true });
});

it('journals binder edits by revision only and still recovers an interrupted one', async () => {
	const mutations = coordinator();
	try {
		const after = SOURCE.replace('Original', 'Edited');
		const record = await mutations.commitProjectFile(file, after, {
			expectedRevision: documentRevision(SOURCE),
		});
		const stored = store.get<MutationRecord>('mutations', record.id)!;
		expect(stored).toMatchObject({
			rawOmitted: true,
			beforeRaw: '',
			afterRaw: '',
			beforeRevision: documentRevision(SOURCE),
			afterRevision: documentRevision(after),
			state: 'committed',
		});
		expect(JSON.stringify(stored)).not.toContain('Edited');

		const interrupted = {
			...stored,
			id: randomUUID(),
			beforeRevision: documentRevision(after),
			afterRevision: documentRevision(SOURCE),
			state: 'prepared' as const,
			completedAt: undefined,
		};
		store.put('mutations', interrupted.id, interrupted);
		store.put('mutation-pending', interrupted.id, { id: interrupted.id });
		await fs.writeFile(file, SOURCE);
		const [recovered] = await mutations.recover();
		expect(recovered).toMatchObject({ id: interrupted.id, state: 'committed' });
	} finally {
		await mutations.close();
	}
});

it.each([
	[
		'on a document record',
		{ targetKind: 'document', documentId: '11111111-1111-4111-8111-111111111111' },
	],
	['with inline content', { afterRaw: SOURCE }],
	['with a malformed revision', { afterRevision: 'abc' }],
	['with a non-true flag', { rawOmitted: false }],
])('rejects a revision-only record %s', async (_label, change) => {
	const mutations = coordinator();
	try {
		const record = await mutations.commitProjectFile(
			file,
			SOURCE.replace('Original', 'Edited'),
			{ expectedRevision: documentRevision(SOURCE) }
		);
		store.put('mutations', record.id, { ...record, ...change });
		expect(() => mutations.get(record.id)).toThrow(/Malformed/);
	} finally {
		await mutations.close();
	}
});

describe('binder size limit', () => {
	const size = Buffer.byteLength(SOURCE);

	it.each([
		[size + 1, true],
		[size, true],
		[size - 1, false],
	])('reads a binder of %i bytes against the limit: %s', async (limit, readable) => {
		const mutations = coordinator(limit);
		try {
			const read = mutations.readProjectFile(file);
			if (readable) await expect(read).resolves.toMatchObject({ exists: true });
			else
				await expect(read).rejects.toThrow(
					new RegExp(
						`is .* \\(${size} bytes\\); the limit is .* \\(${limit} bytes\\)\\. Set SCRIVENER_MAX_BINDER_BYTES`
					)
				);
		} finally {
			await mutations.close();
		}
	});

	it('refuses to save a binder above the limit without changing it', async () => {
		const mutations = coordinator(size + 8);
		try {
			const larger = SOURCE.replace('Original', 'Original title that is longer');
			await expect(
				mutations.commitProjectFile(file, larger, {
					expectedRevision: documentRevision(SOURCE),
				})
			).rejects.toThrow(/the limit is/);
			expect(await fs.readFile(file, 'utf8')).toBe(SOURCE);
		} finally {
			await mutations.close();
		}
	});

	it('keeps document reads at their own limit', async () => {
		const mutations = coordinator(1);
		try {
			await expect(
				mutations.readRaw('11111111-1111-4111-8111-111111111111')
			).resolves.toMatchObject({
				exists: false,
			});
		} finally {
			await mutations.close();
		}
	});

	it.each([
		[undefined, 128 * 1024 * 1024],
		['', 128 * 1024 * 1024],
		['1', 1],
		[String(constants.MAX_STRING_LENGTH), constants.MAX_STRING_LENGTH],
	])('reads SCRIVENER_MAX_BINDER_BYTES=%j', (value, expected) => {
		expect(binderByteLimit({ SCRIVENER_MAX_BINDER_BYTES: value })).toBe(expected);
	});

	it.each(['0', '-1', '1.5', 'big', String(constants.MAX_STRING_LENGTH + 1)])(
		'rejects SCRIVENER_MAX_BINDER_BYTES=%j',
		(value) => {
			expect(() => binderByteLimit({ SCRIVENER_MAX_BINDER_BYTES: value })).toThrow(
				/SCRIVENER_MAX_BINDER_BYTES/
			);
		}
	);
});
