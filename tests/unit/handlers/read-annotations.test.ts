import { getAnnotationsHandler } from '../../../src/handlers/search-handlers.js';
import { CompilationService } from '../../../src/services/compilation-service.js';
import type { HandlerContext } from '../../../src/handlers/types.js';

const RTF =
	'{\\rtf1\\ansi Text {\\Scrv_comm\\id1}note one{\\Scrv_comm_end} more ' +
	'{\\Scrv_fn\\id2}foot two{\\Scrv_fn_end} end {\\Scrv_annot\\id3}aside three{\\Scrv_annot_end}}';

async function read(args: Record<string, unknown> = {}) {
	const annotations = new CompilationService().extractAnnotations(RTF);
	const context = {
		project: {
			getDocumentInfo: async () => ({ document: { id: 'doc-1' } }),
			getDocumentAnnotations: async () => annotations,
		},
	} as unknown as HandlerContext;
	const result = await getAnnotationsHandler.handler({ documentId: 'doc-1', ...args }, context);
	const { comments, footnotes } = result.structuredContent as {
		comments: [string, string][];
		footnotes: [string, string][];
	};
	const texts = (pairs: [string, string][]) => pairs.map(([, text]) => text).sort();
	return { comments: texts(comments), footnotes: texts(footnotes) };
}

describe('read_annotations', () => {
	it('returns the comments and footnotes the RTF extractor finds', async () => {
		expect(await read()).toEqual({
			comments: ['aside three', 'note one'],
			footnotes: ['foot two'],
		});
	});

	it('omits a group when its include flag is false', async () => {
		expect((await read({ includeComments: false })).comments).toEqual([]);
		expect((await read({ includeComments: false })).footnotes).toEqual(['foot two']);
		expect((await read({ includeFootnotes: false })).footnotes).toEqual([]);
	});
});
