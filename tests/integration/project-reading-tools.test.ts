/**
 * get_structure, read_annotations and the writing goals, run through their handlers against a
 * project on disk that stores counts, notes and history the way Scrivener 3 does.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	compileDocumentsHandler,
	exportProjectHandler,
} from '../../src/handlers/compilation-handlers.js';
import {
	getWritingGoalsHandler,
	setWritingGoalHandler,
} from '../../src/handlers/goals-handlers.js';
import { getStructureHandler } from '../../src/handlers/project-handlers/structure.js';
import { getAnnotationsHandler } from '../../src/handlers/search-handlers.js';
import type { HandlerContext, ToolDefinition } from '../../src/handlers/types.js';
import { ScrivenerProject } from '../../src/scrivener-project.js';

const id = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;
const [DRAFT, PART, ONE, TWO, RESEARCH, NOTES] = [1, 2, 3, 4, 5, 6].map(id);

const item = (uuid: string, type: string, title: string, children = '') =>
	`<BinderItem UUID="${uuid}" Type="${type}"><Title>${title}</Title>${children && `<Children>${children}</Children>`}</BinderItem>`;
const BINDER = `<?xml version="1.0" encoding="UTF-8"?><ScrivenerProject Version="2.0"><Binder>${item(
	DRAFT,
	'DraftFolder',
	'Draft',
	item(PART, 'Folder', 'Part One', item(ONE, 'Text', 'One') + item(TWO, 'Text', 'Two'))
)}${item(RESEARCH, 'ResearchFolder', 'Research', item(NOTES, 'Text', 'Notes'))}</Binder></ScrivenerProject>`;

const LINKED = '20000000-0000-4000-8000-000000000001';
const LINKED_NOTE = '20000000-0000-4000-8000-000000000002';
const comment = (uuid: string, attributes: string, text: string) =>
	`<Comment ID="${uuid}" Author="A" ${attributes}Color="0.99 0.81 0.81"><![CDATA[{\\rtf1\\ansi\\ansicpg1252\\cocoartf2513
{\\fonttbl\\f0\\fswiss\\fcharset0 Helvetica;}
\\pard\\pardirnatural\\partightenfactor0

\\f0\\fs24 \\cf0 ${text}}]]></Comment>`;

describe('project reading tools', () => {
	let root: string;
	let project: ScrivenerProject;
	let context: HandlerContext;

	const file = (...parts: string[]) => path.join(root, 'Files', ...parts);
	const writeText = async (uuid: string, body: string) => {
		await fs.mkdir(file('Data', uuid), { recursive: true });
		await fs.writeFile(file('Data', uuid, 'content.rtf'), `{\\rtf1\\ansi ${body}}`);
	};
	const call = async <T>(tool: ToolDefinition, args: Record<string, unknown> = {}) =>
		(await tool.handler(args, context)).structuredContent as T;

	beforeEach(async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'scrivener-reading-tools-'));
		root = path.join(parent, 'Book.scriv');
		await writeText(ONE, 'one two three');
		await writeText(TWO, 'four five');
		await writeText(NOTES, 'research');
		await fs.writeFile(path.join(root, 'Book.scrivx'), BINDER);
		project = new ScrivenerProject(root);
		await project.loadProject();
		context = {
			project,
			databaseService: (project as unknown as { databaseService: unknown }).databaseService,
		} as unknown as HandlerContext;
	}, 30000);

	afterEach(async () => {
		await project.close();
		await fs.rm(path.dirname(root), { recursive: true, force: true, maxRetries: 5 });
	});

	describe('get_structure', () => {
		type Row = { id: string; depth: number; wordCount: number; hasChildren: boolean };
		const rows = async (args?: Record<string, unknown>) =>
			(await call<{ documents: Row[] }>(getStructureHandler, args)).documents.map((row) => [
				row.id,
				row.depth,
				row.wordCount,
				row.hasChildren,
			]);

		it('counts the words of each document, including edits made since the project opened', async () => {
			expect(await rows()).toEqual([
				[DRAFT, 0, 0, true],
				[PART, 1, 0, true],
				[ONE, 2, 3, false],
				[TWO, 2, 2, false],
				[RESEARCH, 0, 0, true],
				[NOTES, 1, 1, false],
			]);
			await writeText(ONE, 'one two three four');
			await fs.rm(file('Data', TWO, 'content.rtf'));
			const reads = jest.spyOn(project, 'readDocument');
			expect((await rows()).map((row) => row[2])).toEqual([0, 0, 4, 0, 0, 1]);
			expect(reads.mock.calls).toEqual([[ONE]]);
			reads.mockClear();
			await rows();
			expect(reads).not.toHaveBeenCalled();
		});

		it('limits depth and still marks folders whose contents were left out', async () => {
			expect(await rows({ maxDepth: 0 })).toEqual([
				[DRAFT, 0, 0, true],
				[RESEARCH, 0, 0, true],
			]);
			expect((await rows({ maxDepth: 1 })).map(([uuid]) => uuid)).toEqual([
				DRAFT,
				PART,
				RESEARCH,
				NOTES,
			]);
			const reads = jest.spyOn(project, 'readDocument');
			const nested = await call<{ structure: { draft: Record<string, unknown> } }>(
				getStructureHandler,
				{ maxDepth: 0, flat: false }
			);
			expect(nested.structure.draft).toMatchObject({ id: DRAFT, hasChildren: true });
			expect(nested.structure.draft.children).toBeUndefined();
			expect(reads).not.toHaveBeenCalled();
			await expect(rows({ maxDepth: -1 })).rejects.toThrow(/whole number/);
		});

		it('returns one folder and its contents', async () => {
			expect(await rows({ folderId: PART })).toEqual([
				[PART, 0, 0, true],
				[ONE, 1, 3, false],
				[TWO, 1, 2, false],
			]);
			const nested = await call<{ structure: { root: { children: unknown[] } } }>(
				getStructureHandler,
				{ folderId: PART, flat: false }
			);
			expect(nested.structure.root.children).toEqual([
				expect.objectContaining({
					id: PART,
					children: [expect.anything(), expect.anything()],
				}),
			]);
			await expect(rows({ folderId: id(9) })).rejects.toThrow(/No binder item/);
		});
	});

	describe('read_annotations', () => {
		type Notes = { comments: [string, string][]; footnotes: [string, string][] };

		it('returns linked and inline comments and footnotes', async () => {
			await writeText(
				ONE,
				`Text {\\field{\\*\\fldinst{HYPERLINK "scrivcmt://${LINKED}"}}{\\fldrslt here}} and
\\f1\\fs24 \\{\\\\Scrv_annot \\\\color=\\{\\\\R=1.000000\\\\G=0.000000\\\\B=0.000000\\} \\\\text=
\\f0\\fs26 Mara\\'92s lamp
\\f1\\fs24 \\\\end_Scrv_annot\\}
\\f0\\fs26 more\\{\\\\Scrv_fn=}{\\f0\\fs20 Tide tables, 1901.\\\\end_Scrv_fn\\}`
			);
			await fs.writeFile(
				file('Data', ONE, 'content.comments'),
				`<?xml version="1.0" encoding="UTF-8"?>\n<Comments>${comment(LINKED, '', "The clock\\'92s wrong here")}${comment(LINKED_NOTE, 'Footnote="Yes" Number="1" ', 'Harbor log, p. 7.')}</Comments>`
			);
			expect(await call<Notes>(getAnnotationsHandler, { documentId: ONE })).toEqual({
				comments: [
					['annot_inline1', 'Mara’s lamp'],
					[`comm_${LINKED}`, 'The clock’s wrong here'],
				],
				footnotes: [
					['fn_inline1', 'Tide tables, 1901.'],
					[`fn_${LINKED_NOTE}`, 'Harbor log, p. 7.'],
				],
			});
			expect(await call<Notes>(getAnnotationsHandler, { documentId: TWO })).toEqual({
				comments: [],
				footnotes: [],
			});
		});

		it('rejects an unknown document instead of reporting that it has no notes', async () => {
			await expect(call(getAnnotationsHandler, { documentId: id(9) })).rejects.toThrow(
				/not found in the open project/
			);
		});

		it('reports a damaged comments file instead of an empty result', async () => {
			await fs.writeFile(file('Data', ONE, 'content.comments'), '<Comments><Comment ID="1">');
			await expect(call(getAnnotationsHandler, { documentId: ONE })).rejects.toThrow();
		});
	});

	describe('writing goals', () => {
		type Goals = {
			goals: { type: string; achievedWords: number; progressPercent: number }[];
			warnings?: string[];
		};
		const achieved = async () => {
			const { goals, warnings } = await call<Goals>(getWritingGoalsHandler);
			return {
				...Object.fromEntries(goals.map((goal) => [goal.type, goal.achievedWords])),
				...(warnings && { warnings: warnings.length }),
			};
		};
		// The Swedish locale formats local dates as YYYY-MM-DD.
		const daysAgo = (days: number) => {
			const date = new Date();
			return new Date(
				date.getFullYear(),
				date.getMonth(),
				date.getDate() - days,
				12
			).toLocaleDateString('sv-SE');
		};
		const write = async (uuid: string, text: string) =>
			project.writeDocument(uuid, text, {
				force: true,
				allowFormattingLoss: true,
				expectedRevision: (await project.readDocumentVersion(uuid)).revision,
			});

		beforeEach(async () => {
			await call(setWritingGoalHandler, { type: 'daily', targetWords: 50 });
			await call(setWritingGoalHandler, { type: 'weekly', targetWords: 500 });
		});

		it("adds Scrivener's history for the period to edits made through the server", async () => {
			expect(await achieved()).toEqual({ daily: 0, weekly: 0 });
			await fs.writeFile(
				file('writing.history'),
				`<WritingHistory><Day dwc="900" owc="0">${daysAgo(7)}</Day><Day dwc="30" owc="-400">${daysAgo(0)}</Day></WritingHistory>`
			);
			expect(await achieved()).toEqual({ daily: 30, weekly: 30 });

			await write(ONE, 'one two three four five');
			expect(await achieved()).toEqual({ daily: 32, weekly: 32 });
			await write(NOTES, 'research outside the draft does not count');
			expect(await achieved()).toEqual({ daily: 32, weekly: 32 });
			await project.createDocument('Three', 'six more words', PART, 'Text', { force: true });
			expect(await achieved()).toEqual({ daily: 35, weekly: 35 });
			await write(ONE, 'one');
			expect(await achieved()).toEqual({ daily: 31, weekly: 31 });
			// The same change made again is new writing, not a replay of the first one.
			await write(ONE, 'one two three four five');
			expect(await achieved()).toEqual({ daily: 35, weekly: 35 });
		});

		it('never reports negative progress', async () => {
			await write(ONE, 'one');
			expect(await achieved()).toEqual({ daily: 0, weekly: 0 });
		});

		it('says so when the history cannot be read, and still counts its own edits', async () => {
			await fs.writeFile(file('writing.history'), '<WritingHistory><Day');
			await write(ONE, 'one two three four');
			expect(await achieved()).toEqual({ daily: 1, weekly: 1, warnings: 1 });
		});
	});

	describe('compiled output', () => {
		const marked =
			'She waited.\\{\\\\Scrv_fn=Tide tables, 1901.\\\\end_Scrv_fn\\} \\{\\\\Scrv_annot \\\\color=\\{\\\\R=1.0\\\\G=0.0\\\\B=0.0\\} \\\\text=Too slow?\\\\end_Scrv_annot\\} Then left.';
		const prose = 'She waited. Then left.\n\nNote: Tide tables, 1901.';
		beforeEach(() => writeText(ONE, marked));

		it.each([{ mode: 'standard' }, { mode: 'structured' }])(
			'prints prose and footnotes without Scrivener markers or annotations: %j',
			async (args) => {
				for (const format of ['text', 'markdown', 'html']) {
					const { text } = await call<{ text: string }>(compileDocumentsHandler, {
						...args,
						format,
					});
					expect(text).toContain('She waited. Then left.');
					expect(text).toContain('Note: Tide tables, 1901.');
					expect(text).not.toMatch(/Scrv_|Too slow/);
				}
			}
		);

		it('exports annotations only when asked for them', async () => {
			const exported = async (options?: object) =>
				(
					await call<{ content: string }>(exportProjectHandler, {
						format: 'markdown',
						options,
					})
				).content;
			expect(await exported()).toContain(`\n${prose}\n`);
			expect(await exported()).not.toContain('Too slow');
			expect(await exported({ includeAnnotations: true })).toContain(
				`\n${prose}\n\nEditorial annotation: Too slow?\n`
			);
		});

		it('leaves the saved text as Scrivener wrote it', async () => {
			expect(await project.readDocument(ONE)).toContain('{\\Scrv_fn=Tide tables, 1901.');
		});
	});
});
