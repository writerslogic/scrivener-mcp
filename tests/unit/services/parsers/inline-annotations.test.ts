import {
	findInlineAnnotations,
	proseWithNotes,
	separateInlineNotes,
} from '../../../../src/services/parsers/inline-annotations.js';

const annotation = (text: string) =>
	`{\\Scrv_annot \\color={\\R=1.000000\\G=0.000000\\B=0.000000} \\text=${text}\\end_Scrv_annot}`;
const footnote = (text: string) => `{\\Scrv_fn=${text}\\end_Scrv_fn}`;

describe('findInlineAnnotations', () => {
	it('numbers annotations and footnotes separately, in document order', () => {
		const text = `One${annotation(' check\nthis ')} two${footnote('Tide tables, 1901.')} three${annotation('again')}.`;
		expect([...findInlineAnnotations(text)]).toEqual([
			['annot_inline1', 'check\nthis'],
			['fn_inline1', 'Tide tables, 1901.'],
			['annot_inline2', 'again'],
		]);
	});

	it('skips blank notes and unclosed markers without losing the notes around them', () => {
		const text = `${footnote(' ')}${footnote('kept')} {\\Scrv_annot \\text=never closed ${footnote('also kept')}`;
		expect([...findInlineAnnotations(text).values()]).toEqual(['kept', 'also kept']);
	});

	it('stays linear when many markers are never closed', () => {
		const text = '{\\Scrv_fn=x'.repeat(200_000);
		const start = performance.now();
		expect(findInlineAnnotations(text).size).toBe(0);
		expect(performance.now() - start).toBeLessThan(2000);
	});
});

describe('separateInlineNotes', () => {
	const split = (text: string) =>
		separateInlineNotes({ plainText: text, formattedText: [{ text }] }).content.plainText;

	it.each([
		[`The tide${footnote('n')} rose.`, 'The tide rose.'],
		[`The tide ${annotation('n')} rose.`, 'The tide rose.'],
		[`The tide ${annotation('n')}${footnote('n')} rose.`, 'The tide rose.'],
		[`The tide rose ${annotation('n')}.`, 'The tide rose.'],
		[`The tide rose. ${annotation('n')}\nIt fell.`, 'The tide rose.\nIt fell.'],
		[`${annotation('n')} The tide rose.`, 'The tide rose.'],
		[`One.\n${annotation('n')}\nTwo.`, 'One.\nTwo.'],
		[annotation('n'), ''],
		['No notes here.', 'No notes here.'],
		[`Unclosed {\\Scrv_fn=n`, `Unclosed {\\Scrv_fn=n`],
	])('leaves no trace of the notes in %j', (text, prose) => {
		expect(split(text)).toBe(prose);
	});

	it('cuts a note that crosses style changes and keeps the styles around it', () => {
		const runs = [
			{ text: 'She ' },
			{ text: 'ran', style: { italic: true } },
			{ text: ' {\\Scrv_annot \\text=too ' },
			{ text: 'fast', style: { bold: true } },
			{ text: '?\\end_Scrv_annot} ' },
			{ text: 'home', style: { bold: true } },
			{ text: `.${footnote('Now a museum.')}` },
		];
		const { content, notes } = separateInlineNotes({
			plainText: runs.map((run) => run.text).join(''),
			formattedText: runs,
		});
		expect(content.plainText).toBe('She ran home.');
		expect(content.formattedText).toEqual([
			{ text: 'She ' },
			{ text: 'ran', style: { italic: true } },
			{ text: ' ' },
			{ text: 'home', style: { bold: true } },
			{ text: '.' },
		]);
		expect([...notes.values()]).toEqual(['too fast?', 'Now a museum.']);
	});

	it('stays linear with many notes and many runs', () => {
		const runs = Array.from({ length: 60_000 }, () => ({ text: `a${footnote('b')}` }));
		const start = performance.now();
		const { content } = separateInlineNotes({
			plainText: runs.map((run) => run.text).join(''),
			formattedText: runs,
		});
		expect(content.formattedText).toHaveLength(60_000);
		expect(performance.now() - start).toBeLessThan(2000);
	});
});

it('prints footnotes after the prose, and annotations only on request', () => {
	const text = `The tide rose.${footnote('Tide tables, 1901.')}${annotation('check')}`;
	expect(proseWithNotes(text)).toBe('The tide rose.\n\nNote: Tide tables, 1901.');
	expect(proseWithNotes(text, true)).toBe(
		'The tide rose.\n\nNote: Tide tables, 1901.\n\nEditorial annotation: check'
	);
});
