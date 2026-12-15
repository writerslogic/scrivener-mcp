/** Issue #332: byte-escaped text in a non-Western font must not block opening a project. */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ScrivenerProject } from '../../src/scrivener-project.js';

const FIXTURE = path.join(process.cwd(), 'tests', 'sample-project.scriv');
const DOCUMENT_ID = '0BFBFA71-F1E9-401C-8A78-97B10BC12399';
const rtf = (charset: number, body: string) =>
	`{\\rtf1\\ansi\\ansicpg1252{\\fonttbl\\f0\\fnil\\fcharset${charset} Font;}\\f0 ${body}}`;

describe('ScrivenerProject with byte-escaped RTF', () => {
	let workDir: string;
	let projectPath: string;
	let project: ScrivenerProject | undefined;
	const file = (name: string) => path.join(projectPath, 'Files', 'Data', DOCUMENT_ID, name);

	async function open(): Promise<ScrivenerProject> {
		project = new ScrivenerProject(projectPath);
		await project.loadProject();
		return project;
	}

	beforeEach(async () => {
		workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scrivener-codepage-'));
		projectPath = path.join(workDir, 'sample-project.scriv');
		await fs.cp(FIXTURE, projectPath, { recursive: true });
	});

	afterEach(async () => {
		try {
			await project?.close();
		} finally {
			project = undefined;
			await fs.rm(workDir, { recursive: true, force: true });
		}
	});

	it('opens and reads GB2312 notes and Mac Roman text', async () => {
		await fs.writeFile(file('notes.rtf'), rtf(134, "\\'b2\\'e8"));
		await fs.writeFile(file('content.rtf'), rtf(77, "caf\\'8e"));

		const opened = await open();

		expect((await opened.getDocumentInfo(DOCUMENT_ID)).document?.notes).toBe('茶');
		expect(await opened.readDocument(DOCUMENT_ID)).toBe('café');
		expect(opened.getLoadWarnings()).toEqual([]);
	}, 30000);

	it('opens with a warning naming undecodable notes and refuses to overwrite them', async () => {
		const unreadable = rtf(130, "\\'b0\\'a1");
		await fs.writeFile(file('notes.rtf'), unreadable);
		await fs.writeFile(file('content.rtf'), unreadable);

		const opened = await open();

		const { document } = await opened.getDocumentInfo(DOCUMENT_ID);
		expect(document?.notes).toBeUndefined();
		expect(opened.getLoadWarnings()).toEqual([
			{
				documentId: DOCUMENT_ID,
				title: document?.title,
				kind: 'notes',
				reason: expect.stringContaining('font character set 130'),
			},
		]);
		await expect(
			opened.updateDocumentMetadata(DOCUMENT_ID, { notes: 'New' }, { force: true })
		).rejects.toThrow('Unsupported RTF byte encoding');
		expect(await fs.readFile(file('notes.rtf'), 'utf8')).toBe(unreadable);

		await fs.writeFile(file('notes.rtf'), rtf(134, "\\'b2\\'e8"));
		await opened.refreshProject();
		expect(opened.getLoadWarnings()).toEqual([]);
		expect((await opened.getDocumentInfo(DOCUMENT_ID)).document?.notes).toBe('茶');
	}, 30000);
});
