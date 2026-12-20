import { Builder, parseStringPromise } from 'xml2js';
import { buildBinderXml, parseBinderXml } from '../../../src/utils/binder-xml.js';
import { encodeNewBinderAttributes, exposeXmlAttributes } from '../../../src/utils/scrivener-xml.js';
import { readElementOrder } from '../../../src/utils/xml-order.js';

const reference = (xml: string) =>
	parseStringPromise(xml, { explicitArray: false, mergeAttrs: false });

// Same values and the same key order, which the xml2js builder follows when saving.
async function expectSameAsXml2js(xml: string): Promise<void> {
	const expected = await reference(xml);
	const actual = parseBinderXml(xml);
	expect(actual).toEqual(expected);
	expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

const BINDER = `<?xml version="1.0" encoding="UTF-8"?>
<ScrivenerProject Template="No" Version="2.0" Identifier="A" Creator="SCRMAC-3.3">
    <Binder>
        <BinderItem UUID="11111111-1111-4111-8111-111111111111" Type="DraftFolder" Created="2026-01-01 10:00:00 +0000">
            <Title>Draft</Title>
            <MetaData>
                <IncludeInCompile>Yes</IncludeInCompile>
                <CustomMetaData>
                    <MetaDataItem><FieldID>pov</FieldID><Value>Mara</Value></MetaDataItem>
                    <MetaDataItem><FieldID>place</FieldID><Value></Value></MetaDataItem>
                </CustomMetaData>
            </MetaData>
            <Children>
                <BinderItem UUID="22222222-2222-4222-8222-222222222222" Type="Text"><Title>One &amp; &lt;two&gt; &#x1F319;</Title></BinderItem>
                <BinderItem UUID="33333333-3333-4333-8333-333333333333" Type="Text"><Title>   </Title><Synopsis/></BinderItem>
            </Children>
        </BinderItem>
    </Binder>
    <LabelSettings><Title>Label</Title><Labels><Label ID="-1">No Label</Label><Label ID="1" Color="0.5 0.5 0.5">Red</Label></Labels></LabelSettings>
    <Collections><Collection ID="1"><Title>Search</Title><SearchSettings><![CDATA[  <raw> ]]></SearchSettings></Collection></Collections>
    <Mixed>before<Child/>after</Mixed>
    <Interleaved><A>1</A><B>2</B><A>3</A></Interleaved>
</ScrivenerProject>
`;

it.each([
	['a Scrivener binder', BINDER],
	['a byte-order mark', `\ufeff${BINDER}`],
	['an empty root', '<Root/>'],
	['a whitespace-only root', '<Root>  \n </Root>'],
	['whitespace-only CDATA', '<Root><A><![CDATA[   ]]></A></Root>'],
	['attributes with text', '<Root><A k="v">text</A></Root>'],
	['an attribute-only element', '<Root><A k="v"/></Root>'],
	['a duplicated attribute', '<Root a="1" a="2"/>'],
	[
		'comments and processing instructions',
		'<?xml version="1.0"?><!-- c --><Root><?pi x?><A>1</A><!-- d --></Root>',
	],
])('parses %s like xml2js', async (_label, xml) => {
	await expectSameAsXml2js(xml);
});

it('returns null for blank input, as xml2js does', async () => {
	expect(parseBinderXml('  \n')).toBe(await reference('  \n'));
});

it.each(['<Root><A></Root>', '<Root>', 'not xml'])(
	'rejects malformed XML %j as xml2js does',
	async (xml) => {
		await expect(reference(xml)).rejects.toThrow();
		expect(() => parseBinderXml(xml)).toThrow();
	}
);

/** The writer this one replaced: a JSON copy with new binder items encoded, then xml2js's Builder. */
function previousWriter(structure: Record<string, unknown>): string {
	const clean = JSON.parse(JSON.stringify(structure));
	delete clean._loadTime;
	delete clean._modified;
	encodeNewBinderAttributes(clean);
	return new Builder({
		xmldec: { version: '1.0', encoding: 'UTF-8' },
		renderOpts: { pretty: true, indent: '    ' },
	}).buildObject(clean.ScrivenerProject ? { ScrivenerProject: clean.ScrivenerProject } : clean);
}

function expectSameAsPreviousWriter(structure: Record<string, unknown>): void {
	const before = JSON.stringify(structure);
	expect(buildBinderXml(structure).xml).toBe(previousWriter(structure));
	expect(JSON.stringify(structure)).toBe(before);
}

describe('buildBinderXml', () => {
	it('writes a parsed binder as the previous writer did', () => {
		const structure = parseBinderXml(BINDER)!;
		exposeXmlAttributes(structure);
		structure._loadTime = 1;
		expectSameAsPreviousWriter(structure);
	});

	it.each<[string, Record<string, unknown>]>([
		[
			'a new binder item without an attribute map',
			{
				ScrivenerProject: {
					$: { Version: '2.0' },
					Binder: {
						BinderItem: [
							{ $: { UUID: 'a', Type: 'Text' }, Title: 'Kept' },
							{ UUID: 'b', Type: 'Text', Created: '2026', Title: 'New' },
						],
					},
				},
			},
		],
		[
			'every escaped character in text and attributes',
			{ ScrivenerProject: { A: { $: { k: `&<>"'\t\n\r` }, _: `&<>"'\t\n\r` }, B: '\r' } },
		],
		[
			'empty text beside attributes and children',
			{ ScrivenerProject: { A: { _: '', $: { k: 'v' } }, B: { _: '', C: 'c', D: '' } } },
		],
		[
			'values JSON would convert or drop',
			{
				ScrivenerProject: {
					Date: new Date(Date.UTC(2026, 0, 2)),
					Number: 4.5,
					Infinite: Infinity,
					Flag: false,
					Empty: null,
					Missing: undefined,
					Method: () => 'x',
					List: ['one', undefined, null, 2, '', { $: { n: 1, skip: null } }],
					Nothing: [],
					Bare: {},
				},
			},
		],
		['text from CDATA with markup', parseBinderXml('<ScrivenerProject><A><![CDATA[ <b>&]]></A></ScrivenerProject>')!],
		['mixed content', parseBinderXml('<ScrivenerProject><P>a<B>1</B>b<I>2</I>c</P></ScrivenerProject>')!],
		['a different root', { Root: { A: '1' }, _modified: true }],
		['several roots', { A: '1', B: { C: '2' } }],
		['nested arrays', { ScrivenerProject: { A: [[{ B: '1' }, { C: { D: 'x' } }]] } }],
	])('writes %s as the previous writer did', (_label, structure) => {
		expectSameAsPreviousWriter(structure);
	});

	it.each<[string, Record<string, unknown>]>([
		['a control character in text', { ScrivenerProject: { A: 'a\u0001b' } }],
		['a noncharacter in an attribute', { ScrivenerProject: { A: { $: { k: '\uFFFE' } } } }],
		['a lone surrogate', { ScrivenerProject: { A: '\uD800' } }],
		['an invalid element name', { ScrivenerProject: { 'a b': '1' } }],
		['an element name starting with a digit', { ScrivenerProject: { '1a': '1' } }],
	])('rejects %s as the previous writer did', (_label, structure) => {
		expect(() => previousWriter(structure)).toThrow();
		expect(() => buildBinderXml(structure)).toThrow();
	});

	it('rejects a structure that loops back into itself', () => {
		const item: Record<string, unknown> = { Title: 'Loop' };
		item.Children = { BinderItem: item };
		expect(() => buildBinderXml({ ScrivenerProject: { Binder: { BinderItem: item } } })).toThrow(
			/loops back/
		);
	});

	it('restores interleaved siblings and returns the order of what it wrote', () => {
		const xml = '<ScrivenerProject><V><E K="a">1</E><N>x</N><E K="b">2</E></V></ScrivenerProject>';
		const structure = parseBinderXml(xml)!;
		const written = buildBinderXml(structure, readElementOrder(xml));
		expect(written.xml).toBe(
			[
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<ScrivenerProject>',
				'    <V>',
				'        <E K="a">1</E>',
				'        <N>x</N>',
				'        <E K="b">2</E>',
				'    </V>',
				'</ScrivenerProject>',
			].join('\n')
		);
		expect(written.order).toEqual(readElementOrder(written.xml));
		expect(buildBinderXml(structure).xml).toContain('<E K="b">2</E>\n        <N>x</N>');
	});

	it('does not move elements separated by text', () => {
		const original = '<ScrivenerProject><P><B>1</B><I>2</I><B>3</B></P></ScrivenerProject>';
		const structure = { ScrivenerProject: { P: { B: ['1', '3'], _: 'and', I: '2' } } };
		expect(buildBinderXml(structure, readElementOrder(original)).xml).toBe(
			buildBinderXml(structure).xml
		);
	});
});

describe('buildBinderXml on generated binders', () => {
	let seed = 1;
	const random = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed % n;
	};
	const NAMES = ['A', 'B', 'BinderItem', 'Title'];
	const TEXTS = ['', 'x', ' ', 'a&amp;b&lt;c&gt;"d\'', 'two\nlines', '\u2014 em', '&#xD;'];
	function element(depth: number): string {
		const name = NAMES[random(NAMES.length)];
		const attributes = [
			random(3) === 0 ? ` UUID="u${random(6)}"` : '',
			random(4) === 0 ? ` ID="${random(5)}"` : '',
			random(4) === 0 ? ' k="v&amp;&quot;&#x9;"' : '',
		].join('');
		if (depth > 3 || random(3) === 0) {
			if (random(3) === 0) return `<${name}${attributes}/>`;
			const text = TEXTS[random(TEXTS.length)];
			return random(5) === 0
				? `<${name}${attributes}><![CDATA[${text}]]></${name}>`
				: `<${name}${attributes}>${text}</${name}>`;
		}
		let body = '';
		for (let count = 1 + random(6); count > 0; count--) {
			if (random(6) === 0) body += random(2) ? 'mixed' : '  ';
			body += element(depth + 1);
		}
		return `<${name}${attributes}>${body}</${name}>`;
	}
	function edit(value: unknown): void {
		if (Array.isArray(value)) {
			value.forEach(edit);
			if (random(4) === 0) value.push({ UUID: `n${random(9)}`, Type: 'Text', Title: 'new' });
			else if (random(4) === 0 && value.length > 1) value.reverse();
			return;
		}
		if (value === null || typeof value !== 'object') return;
		const record = value as Record<string, unknown>;
		for (const key of Object.keys(record)) {
			if (key === '$') continue;
			if (random(15) === 0) delete record[key];
			else edit(record[key]);
		}
	}

	it('writes what the previous writer wrote, and reports the order it wrote', () => {
		for (let run = 0; run < 300; run++) {
			const xml = `<ScrivenerProject>${element(0)}${element(0)}${element(1)}</ScrivenerProject>`;
			const structure = parseBinderXml(xml)!;
			exposeXmlAttributes(structure);
			if (run % 2) edit(structure);
			const written = buildBinderXml(structure);
			expect(written.xml).toBe(previousWriter(structure));
			expect(written.order).toEqual(readElementOrder(written.xml));
			const restored = buildBinderXml(structure, readElementOrder(xml));
			expect(restored.order).toEqual(readElementOrder(restored.xml));
		}
	});
});
