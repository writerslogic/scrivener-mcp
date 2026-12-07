/**
 * Integration tests: an oversized synopsis/notes file must not make the whole
 * project unopenable, and every accepted synopsis/notes write must be readable
 * on reopen.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ScrivenerProject } from '../../src/scrivener-project.js';
import { ErrorCode } from '../../src/utils/common.js';
import { SCRIVENER_LIMITS } from '../../src/utils/scrivener-utils.js';

const FIXTURE = path.join(process.cwd(), 'tests', 'sample-project.scriv');
const CHAPTER2_ID = '0BFBFA71-F1E9-401C-8A78-97B10BC12399';
const TITLE_PAGE_ID = '684ADA52-4D45-48D2-B03D-5ECB784963EE';
const MAX_SYNOPSIS = SCRIVENER_LIMITS.MAX_SYNOPSIS_BYTES;
const MAX_NOTES = SCRIVENER_LIMITS.MAX_NOTES_BYTES;

describe('ScrivenerProject — oversized synopsis and notes files', () => {
	let workDir: string;
	let projectPath: string;
	const opened: ScrivenerProject[] = [];

	const artifactPath = (documentId: string, file: 'synopsis.txt' | 'notes.rtf') =>
		path.join(projectPath, 'Files', 'Data', documentId, file);

	async function open(): Promise<ScrivenerProject> {
		const project = new ScrivenerProject(projectPath);
		opened.push(project);
		await project.loadProject();
		return project;
	}

	beforeEach(async () => {
		workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scrivener-oversized-'));
		projectPath = path.join(workDir, 'sample-project.scriv');
		await fs.cp(FIXTURE, projectPath, { recursive: true });
	});

	afterEach(async () => {
		try {
			for (const project of opened.splice(0)) await project.close();
		} finally {
			await fs.rm(workDir, { recursive: true, force: true });
		}
	});

	it('loads a multi-byte synopsis larger than 5,000 bytes in full', async () => {
		// 2,000 em dashes: 2,000 characters but 6,000 UTF-8 bytes.
		const synopsis = '—'.repeat(2000);
		await fs.writeFile(artifactPath(CHAPTER2_ID, 'synopsis.txt'), synopsis, 'utf8');

		const project = await open();

		expect((await project.getDocumentInfo(CHAPTER2_ID)).document?.synopsis).toBe(synopsis);
		expect(project.getLoadWarnings()).toEqual([]);
	}, 30000);

	it('opens the project when one synopsis exceeds the read cap, showing it as empty with a warning', async () => {
		const synopsisPath = artifactPath(CHAPTER2_ID, 'synopsis.txt');
		await fs.writeFile(synopsisPath, 'a'.repeat(MAX_SYNOPSIS + 1), 'utf8');

		const project = await open();

		expect((await project.getDocumentInfo(CHAPTER2_ID)).document?.synopsis).toBeUndefined();
		expect((await project.getDocumentInfo(TITLE_PAGE_ID)).document?.synopsis).toBe(
			'Title page to the manuscript.'
		);
		expect(project.getLoadWarnings()).toEqual([
			{
				documentId: CHAPTER2_ID,
				kind: 'synopsis',
				size: MAX_SYNOPSIS + 1,
				maxBytes: MAX_SYNOPSIS,
			},
		]);

		// Fixing the file clears the warning on the next read.
		await fs.writeFile(synopsisPath, 'Shorter synopsis.', 'utf8');
		await project.refreshProject();
		expect(project.getLoadWarnings()).toEqual([]);
		expect((await project.getDocumentInfo(CHAPTER2_ID)).document?.synopsis).toBe(
			'Shorter synopsis.'
		);
	}, 30000);

	it('reopens after update_document writes the largest accepted synopsis and notes', async () => {
		// 10,000 characters is the write limit; as em dashes that is 30,000 UTF-8
		// bytes, which the old 5,000-byte read cap made unopenable.
		const text = '—'.repeat(10_000);
		const first = await open();
		await first.updateDocumentMetadata(
			CHAPTER2_ID,
			{ synopsis: text, notes: text },
			{ force: true }
		);
		await first.close();
		opened.splice(opened.indexOf(first), 1);

		const reopened = await open();

		const { document } = await reopened.getDocumentInfo(CHAPTER2_ID);
		expect(document?.synopsis).toBe(text);
		expect(document?.notes).toBe(text);
		expect(reopened.getLoadWarnings()).toEqual([]);
	}, 30000);

	it('rejects synopsis and notes writes over the write limit, leaving disk unchanged', async () => {
		const project = await open();
		const synopsisPath = artifactPath(TITLE_PAGE_ID, 'synopsis.txt');
		const before = await fs.readFile(synopsisPath, 'utf8');

		for (const [field, label] of [
			['synopsis', 'Synopsis too long'],
			['notes', 'Notes too long'],
		] as const) {
			await expect(
				project.updateDocumentMetadata(
					TITLE_PAGE_ID,
					{ [field]: 'a'.repeat(10_001) },
					{ force: true }
				)
			).rejects.toMatchObject({
				code: ErrorCode.INVALID_INPUT,
				message: expect.stringContaining(label),
			});
		}

		expect(await fs.readFile(synopsisPath, 'utf8')).toBe(before);
	}, 30000);

	it('rejects a notes update whose saved RTF would exceed the read cap', async () => {
		// An embedded picture keeps the saved notes just under the cap. Editing the
		// text splices into those bytes, so a longer note would push the file over it.
		const notesPath = artifactPath(CHAPTER2_ID, 'notes.rtf');
		const saved = `{\\rtf1\\ansi {\\*\\shppict{\\pict\\pngblip ${'0'.repeat(MAX_NOTES - 200)}}}Old note.}`;
		await fs.writeFile(notesPath, saved, 'utf8');
		const project = await open();
		expect((await project.getDocumentInfo(CHAPTER2_ID)).document?.notes).toBe('Old note.');

		await expect(
			project.updateDocumentMetadata(
				CHAPTER2_ID,
				{ notes: `Old note. ${'More text. '.repeat(30)}` },
				{ force: true }
			)
		).rejects.toMatchObject({
			code: ErrorCode.INVALID_INPUT,
			message: expect.stringContaining('Notes too long once saved as RTF'),
		});
		expect(await fs.readFile(notesPath, 'utf8')).toBe(saved);
	}, 30000);
});
