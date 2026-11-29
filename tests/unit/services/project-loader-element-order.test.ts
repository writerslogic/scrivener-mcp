import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { parseStringPromise } from 'xml2js';
import { ProjectLoader } from '../../../src/services/project-loader.js';
import { RTFHandler } from '../../../src/services/parsers/rtf-handler.js';
import { createDocument } from '../../../src/utils/document-operations.js';
import { readElementOrder, restoreElementOrder } from '../../../src/utils/xml-order.js';

const draftId = '11111111-1111-4111-8111-111111111111';
const oneId = '22222222-2222-4222-8222-222222222222';
const twoId = '44444444-4444-4444-8444-444444444444';
// Unknown elements interleaved with known ones, as a newer Scrivener or a plug-in may write.
const source = `<?xml version="1.0" encoding="UTF-8"?>
<ScrivenerProject Identifier="project-id" Version="2.0">
    <Binder>
        <BinderItem UUID="${draftId}" Type="DraftFolder">
            <Title>Draft 🖋️</Title>
            <Children>
                <BinderItem UUID="${oneId}" Type="Text">
                    <Title>One</Title>
                </BinderItem>
                <Marker Kind="vendor"/>
                <BinderItem UUID="${twoId}" Type="Text">
                    <Title>Two</Title>
                </BinderItem>
            </Children>
        </BinderItem>
    </Binder>
    <Vendor>
        <Entry Key="a">one</Entry>
        <Note>between</Note>
        <Entry Key="b">two</Entry>
        <Note>after</Note>
    </Vendor>
</ScrivenerProject>`;

/** Every element's name and identifying attribute, in document order. */
const elements = (xml: string) =>
	[...xml.matchAll(/<([A-Za-z][\w.-]*)(?:\s(?:UUID|Key|Kind)="([^"]*)")?/g)].map(
		([, name, key]) => (key ? `${name}:${key}` : name)
	);
const parse = (xml: string) => parseStringPromise(xml, { explicitArray: false });

describe('ProjectLoader sibling order', () => {
	let tempRoot: string;
	let projectPath: string;
	let scrivxPath: string;
	let loader: ProjectLoader;

	beforeEach(async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'scrivener-order-'));
		projectPath = path.join(tempRoot, 'Order.scriv');
		scrivxPath = path.join(projectPath, 'Order.scrivx');
		await fs.mkdir(projectPath);
		await fs.writeFile(scrivxPath, source);
		loader = new ProjectLoader(projectPath);
	});

	afterEach(async () => {
		await loader.close();
		expect(path.basename(tempRoot)).toMatch(/^scrivener-order-/);
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	it('keeps interleaved siblings in place through repeated unchanged saves', async () => {
		await loader.loadProject();
		await loader.saveProject();
		await loader.saveProject();
		const saved = await fs.readFile(scrivxPath, 'utf8');
		expect(elements(saved)).toEqual(elements(source));
		expect(await parse(saved)).toEqual(await parse(source));
	});

	it('keeps binder changes made through the object model while restoring the interleaving', async () => {
		const structure = await loader.loadProject();
		const rtf = new RTFHandler();
		const context = {
			projectStructure: structure,
			projectPath,
			commitCreation: (
				candidate: typeof structure,
				documents: readonly { documentId: string; content: string }[]
			) =>
				loader.saveProjectWithDocuments(
					candidate,
					documents.map(({ documentId, content }) => ({
						documentId,
						raw: rtf.convertToRTF(content),
					}))
				),
		};
		const added = await createDocument({ title: 'Three', parentId: draftId }, context);
		const draft = structure.ScrivenerProject!.Binder!.BinderItem as unknown as {
			Children: { BinderItem: { UUID: string }[] };
		};
		const children = draft.Children.BinderItem;
		children.unshift(...children.splice(children.findIndex((item) => item.UUID === twoId), 1));
		await loader.saveProject(structure);

		const saved = await fs.readFile(scrivxPath, 'utf8');
		// Two now comes first among the binder items; the marker keeps its slot between items.
		expect(elements(saved).filter((name) => /^(BinderItem|Marker)/.test(name))).toEqual([
			`BinderItem:${draftId}`,
			`BinderItem:${twoId}`,
			'Marker:vendor',
			`BinderItem:${oneId}`,
			`BinderItem:${added.id}`,
		]);
		expect(elements(saved).slice(-5)).toEqual(['Vendor', 'Entry:a', 'Note', 'Entry:b', 'Note']);
	});
});

describe('restoreElementOrder', () => {
	it('leaves a document without interleaving untouched', () => {
		const xml = '<a><b/><b/><c>text</c></a>';
		expect(readElementOrder(xml)).toBeUndefined();
		expect(restoreElementOrder(xml, readElementOrder(xml))).toBe(xml);
	});

	it('does not move elements separated by text', () => {
		const original = '<p><b>1</b>and<i>2</i>or<b>3</b></p>';
		const rebuilt = '<p><b>1</b>and<b>3</b>or<i>2</i></p>';
		expect(restoreElementOrder(rebuilt, readElementOrder(original))).toBe(rebuilt);
	});
});
