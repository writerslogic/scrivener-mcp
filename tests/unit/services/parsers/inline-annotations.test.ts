import { findInlineAnnotations } from '../../../../src/services/parsers/inline-annotations.js';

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
