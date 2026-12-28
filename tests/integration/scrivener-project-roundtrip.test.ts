/**
 * Integration tests for ScrivenerProject — round-trip read/write on the real fixture.
 * These guard against regressions in the XML parser and document manager that
 * would only surface by corrupting actual manuscripts in production.
 */

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ScrivenerProject } from '../../src/scrivener-project.js';

const FIXTURE = path.join(process.cwd(), 'tests', 'sample-project.scriv');
const CHAPTER1_ID = '95A0E87E-0497-4ADA-8A51-8855420732BC';
const CHAPTER2_ID = '0BFBFA71-F1E9-401C-8A78-97B10BC12399';
// Has synopsis.txt and notes.rtf on disk but no MetaData.Synopsis/Notes in the
// .scrivx — the layout every real Scrivener 3 project uses.
const TITLE_PAGE_ID = '684ADA52-4D45-48D2-B03D-5ECB784963EE';

describe('ScrivenerProject — fixture round-trip', () => {
	let project: ScrivenerProject;
	let workDir: string;

	beforeAll(async () => {
		// Operate on a disposable copy so the write-path tests below never touch
		// the checked-in fixture (writeDocument() also updates a checksum file
		// that a content.rtf-only backup/restore would miss).
		workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scrivener-roundtrip-'));
		const projectCopy = path.join(workDir, 'sample-project.scriv');
		await fs.cp(FIXTURE, projectCopy, { recursive: true });

		project = new ScrivenerProject(projectCopy);
		await project.loadProject();
	}, 30000);

	afterAll(async () => {
		try {
			if (project) await project.close();
		} finally {
			if (workDir) await fs.rm(workDir, { recursive: true, force: true });
		}
	});

	it('loads the project and returns metadata', async () => {
		const meta = await project.getProjectMetadata();
		expect(meta).toBeDefined();
		expect(typeof meta).toBe('object');
	});

	it('returns a binder structure with a root node', async () => {
		const structure = await project.getStructure();
		expect(structure).toBeDefined();
		expect(structure.root).toBeDefined();
	});

	it('reads Chapter-01 content without throwing', async () => {
		const doc = await project.getDocument(CHAPTER1_ID);
		expect(doc).not.toBeNull();
		expect(typeof doc.content).toBe('string');
	});

	it('reads Chapter-02 content without throwing', async () => {
		const doc = await project.getDocument(CHAPTER2_ID);
		expect(doc).not.toBeNull();
		expect(typeof doc.content).toBe('string');
	});

	it('round-trips plain text through write → read', async () => {
		const testContent = 'Round-trip test: Café — naïve résumé.\nSecond paragraph.';
		const before = await project.readDocumentVersion(CHAPTER1_ID);
		await project.writeDocument(CHAPTER1_ID, testContent, {
			force: true,
			expectedRevision: before.revision,
		});
		const doc = await project.getDocument(CHAPTER1_ID);
		expect(doc.content).toBe(testContent);
		const after = await project.readDocumentVersion(CHAPTER1_ID);
		expect(after.revision).not.toBe(before.revision);
		const snapshots = (await project.listSnapshots(CHAPTER1_ID)).flatMap(
			(group) => group.snapshots
		);
		const snapshot = snapshots.find((entry) => entry.title === 'Before reviewed edit');
		expect(snapshot).toBeDefined();
		expect((await project.readSnapshot(CHAPTER1_ID, snapshot!.snapshotId)).text).toBe(
			before.text
		);
	});

	it('throws for an unknown document ID', async () => {
		await expect(project.getDocument('00000000-0000-0000-0000-000000000000')).rejects.toThrow();
	});

	it('keeps the document ancestry after load, refresh, and binder edits', async () => {
		const rootId = '4A1D6B18-0952-42EB-A487-D17915DD3BA1';
		const expected = (title: string) => [
			{ id: rootId, title, type: 'DraftFolder' },
			{ id: CHAPTER1_ID, title: 'Chapter-01', type: 'Text' },
		];
		expect((await project.getDocumentInfo(CHAPTER1_ID)).path).toEqual(expected('Manuscript'));
		await project.refreshProject();
		expect((await project.getDocumentInfo(CHAPTER1_ID)).path).toEqual(expected('Manuscript'));
		await project.renameDocument(rootId, 'Renamed manuscript', { force: true });
		expect((await project.getDocumentInfo(CHAPTER1_ID)).path).toEqual(
			expected('Renamed manuscript')
		);
	});

	it('reports whether a document is active or in the trash', async () => {
		expect((await project.getDocumentInfo(CHAPTER2_ID)).location).toBe('active');
		await project.deleteDocument(CHAPTER2_ID, { force: true });
		expect((await project.getDocumentInfo(CHAPTER2_ID)).location).toBe('trash');
		await project.recoverFromTrash(CHAPTER2_ID, undefined, { force: true });
		expect((await project.getDocumentInfo(CHAPTER2_ID)).location).toBe('active');
	});

	it('counts characters as well as words in the project statistics', async () => {
		const stats = await project.getStatistics();
		expect(stats.totalWords).toBeGreaterThan(0);
		expect(stats.totalCharacters).toBeGreaterThan(stats.totalWords);
	});

	describe('synopsis and notes', () => {
		it('reads synopsis.txt and notes.rtf from disk, not the .scrivx MetaData block', async () => {
			const info = await project.getDocumentInfo(TITLE_PAGE_ID);

			expect(info.document?.synopsis).toBe('Title page to the manuscript.');
			expect(info.document?.notes).toContain('This is the title page of the manuscript.');
			expect(info.document?.notes).toContain('Section Type');
			expect(info.metadata.synopsis).toBe('Title page to the manuscript.');
		});

		it('degrades to undefined when synopsis.txt/notes.rtf are absent, without throwing', async () => {
			const info = await project.getDocumentInfo(CHAPTER1_ID);

			expect(info.document?.synopsis).toBeUndefined();
			expect(info.document?.notes).toBeUndefined();
			expect(info.metadata.synopsis).toBeUndefined();
			expect(info.metadata.notes).toBeUndefined();
		});

		it('round-trips a synopsis/notes update through update_document to disk and back', async () => {
			await project.updateDocumentMetadata(
				CHAPTER2_ID,
				{
					synopsis: 'Updated synopsis for chapter two.',
					notes: 'Updated notes for chapter two.',
				},
				{ force: true }
			);

			// The in-session index must reflect the update immediately, not just
			// after a reload (see documentIndexer.patchDocumentMetadata).
			const info = await project.getDocumentInfo(CHAPTER2_ID);
			expect(info.document?.synopsis).toBe('Updated synopsis for chapter two.');
			expect(info.document?.notes).toBe('Updated notes for chapter two.');

			// And it must actually be on disk where Scrivener's own UI reads it.
			const synopsisPath = path.join(
				workDir,
				'sample-project.scriv',
				'Files',
				'Data',
				CHAPTER2_ID,
				'synopsis.txt'
			);
			const onDisk = await fs.readFile(synopsisPath, 'utf-8');
			expect(onDisk).toBe('Updated synopsis for chapter two.');
		});
	});
});
