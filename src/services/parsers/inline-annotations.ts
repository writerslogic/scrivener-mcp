const OPENER = /\{\\Scrv_(?:(annot)(?:\s*\\color=\{[^{}]*\})?\s*\\text|(fn)(?:\s*\\text)?)=/g;

/**
 * The inline annotations and footnotes in a document's decoded text. Scrivener writes both as
 * escaped, visible text, `{\Scrv_annot \color={…} \text=…\end_Scrv_annot}` and
 * `{\Scrv_fn=…\end_Scrv_fn}`, often with font changes in between, so they can only be matched
 * after the RTF is decoded. They have no ids: keys number them in document order.
 */
export function findInlineAnnotations(text: string): Map<string, string> {
	const found = new Map<string, string>();
	const counts = { annot: 0, fn: 0 };
	// Kinds with no closing marker left, so unclosed openers do not rescan the document each time.
	const unclosed = new Set<string>();
	const opener = new RegExp(OPENER);
	for (let match = opener.exec(text); match; match = opener.exec(text)) {
		const kind = match[1] ? 'annot' : 'fn';
		if (unclosed.has(kind)) continue;
		const closer = `\\end_Scrv_${kind}}`;
		const end = text.indexOf(closer, opener.lastIndex);
		if (end === -1) {
			unclosed.add(kind);
			continue;
		}
		const body = text.slice(opener.lastIndex, end).trim();
		if (body) found.set(`${kind}_inline${++counts[kind]}`, body);
		opener.lastIndex = end + closer.length;
	}
	return found;
}
