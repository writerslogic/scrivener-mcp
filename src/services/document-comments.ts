import { parseStringPromise } from 'xml2js';
import { createError, ErrorCode } from '../core/errors.js';

/** A comment or footnote that Scrivener keeps beside the document and links from its text. */
export interface LinkedComment {
	id: string;
	kind: 'comment' | 'footnote';
	text: string;
}

/**
 * Parses `Files/Data/<UUID>/content.comments`: one `<Comment ID="…">` per comment, with
 * `Footnote="Yes"` on footnotes and the body as an RTF document in CDATA.
 */
export async function parseLinkedComments(
	xml: string,
	rtfToText: (rtf: string) => string
): Promise<LinkedComment[]> {
	const parsed = (await parseStringPromise(xml)) as { Comments?: unknown } | null;
	if (parsed?.Comments === undefined)
		throw createError(
			ErrorCode.DOCUMENT_INVALID,
			undefined,
			'content.comments has no Comments element'
		);
	const comments = parsed.Comments as string | { Comment?: unknown[] };
	const entries = typeof comments === 'string' ? [] : (comments.Comment ?? []);
	return entries.flatMap((entry, index): LinkedComment[] => {
		// xml2js gives an element without attributes as its bare text.
		const comment = (typeof entry === 'string' ? { _: entry } : entry) as {
			_?: string;
			$?: { ID?: string; Footnote?: string };
		};
		const body = comment._ ?? '';
		const text = (/^\s*\{\\rtf/.test(body) ? rtfToText(body.trimStart()) : body).trim();
		if (!text) return [];
		return [
			{
				id: comment.$?.ID ?? String(index + 1),
				kind: comment.$?.Footnote?.toLowerCase() === 'yes' ? 'footnote' : 'comment',
				text,
			},
		];
	});
}
