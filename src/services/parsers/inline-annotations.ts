import type { RTFContent } from './rtf-handler.js';

const OPENER = /\{\\Scrv_(?:(annot)(?:\s*\\color=\{[^{}]*\})?\s*\\text|(fn)(?:\s*\\text)?)=/g;

interface InlineNote {
	kind: 'annot' | 'fn';
	start: number;
	end: number;
	body: string;
}

function scanInlineNotes(text: string): InlineNote[] {
	const notes: InlineNote[] = [];
	// Kinds with no closing marker left, so unclosed openers do not rescan the document each time.
	const unclosed = new Set<string>();
	const opener = new RegExp(OPENER);
	for (let match = opener.exec(text); match; match = opener.exec(text)) {
		const kind = match[1] ? 'annot' : 'fn';
		if (unclosed.has(kind)) continue;
		const closer = `\\end_Scrv_${kind}}`;
		const bodyEnd = text.indexOf(closer, opener.lastIndex);
		if (bodyEnd === -1) {
			unclosed.add(kind);
			continue;
		}
		const body = text.slice(opener.lastIndex, bodyEnd).trim();
		const end = bodyEnd + closer.length;
		notes.push({ kind, start: match.index, end, body });
		opener.lastIndex = end;
	}
	return notes;
}

function numberNotes(notes: InlineNote[]): Map<string, string> {
	const counts = { annot: 0, fn: 0 };
	return new Map(
		notes
			.filter(({ body }) => body)
			.map(({ kind, body }) => [`${kind}_inline${++counts[kind]}`, body])
	);
}

/**
 * The inline annotations and footnotes in a document's decoded text. Scrivener writes both as
 * escaped, visible text, `{\Scrv_annot \color={…} \text=…\end_Scrv_annot}` and
 * `{\Scrv_fn=…\end_Scrv_fn}`, often with font changes in between, so they can only be matched
 * after the RTF is decoded. They have no ids: keys number them in document order.
 */
export function findInlineAnnotations(text: string): Map<string, string> {
	return numberNotes(scanInlineNotes(text));
}

type Span = [start: number, end: number];

/** The text to remove, with the space or line break that the note alone made necessary. */
function noteSpans(text: string, notes: InlineNote[]): Span[] {
	const touching: Span[] = [];
	for (const { start, end } of notes) {
		const last = touching[touching.length - 1];
		if (last && last[1] === start) last[1] = end;
		else touching.push([start, end]);
	}
	return touching.map(([start, end]) => {
		const lineStart = start === 0 || text[start - 1] === '\n';
		const lineEnd = end === text.length || text[end] === '\n';
		const spaceBefore = text[start - 1] === ' ';
		if (lineStart && lineEnd) return [start, Math.min(end + 1, text.length)];
		if (text[end] === ' ' && (lineStart || spaceBefore)) return [start, end + 1];
		if (spaceBefore && (lineEnd || /[.,;:!?)]/.test(text[end]))) return [start - 1, end];
		return [start, end];
	});
}

/** The parts of consecutive `pieces` that lie outside `cuts`, which are in order. */
function removeSpans(pieces: string[], cuts: Span[]): string[] {
	let next = 0;
	let pieceStart = 0;
	return pieces.map((piece) => {
		const pieceEnd = pieceStart + piece.length;
		let kept = '';
		let from = pieceStart;
		while (next < cuts.length && cuts[next][0] < pieceEnd) {
			const [start, end] = cuts[next];
			if (start > from) kept += piece.slice(from - pieceStart, start - pieceStart);
			from = Math.max(from, Math.min(end, pieceEnd));
			if (end > pieceEnd) break;
			next++;
		}
		kept += piece.slice(from - pieceStart);
		pieceStart = pieceEnd;
		return kept;
	});
}

/**
 * Splits compiled output's prose from its inline annotations and footnotes. Only for output:
 * edits, review offsets and snapshots rely on the text exactly as Scrivener saved it.
 */
export function separateInlineNotes<T extends Pick<RTFContent, 'plainText' | 'formattedText'>>(
	content: T
): { content: T; notes: Map<string, string> } {
	const found = scanInlineNotes(content.plainText);
	if (found.length === 0) return { content, notes: new Map() };
	const cuts = noteSpans(content.plainText, found);
	const [plainText] = removeSpans([content.plainText], cuts);
	const runs = content.formattedText.map((run) => run.text);
	const formattedText =
		runs.join('') === content.plainText
			? removeSpans(runs, cuts)
					.map((text, index) => ({ ...content.formattedText[index], text }))
					.filter((run) => run.text)
			: [{ text: plainText }];
	return { content: { ...content, plainText, formattedText }, notes: numberNotes(found) };
}

/** Labelled paragraphs that carry a document's footnotes, and on request its annotations. */
export function labelNotes(notes: Map<string, string>, includeAnnotations = false): string[] {
	return [...notes].flatMap(([key, text]) => {
		if (key.startsWith('fn_')) return [`Note: ${text}`];
		return includeAnnotations ? [`Editorial annotation: ${text}`] : [];
	});
}

/** A document's text for output: its prose, then its notes as labelled paragraphs. */
export function proseWithNotes(text: string, includeAnnotations = false): string {
	const { content, notes } = separateInlineNotes({ plainText: text, formattedText: [] });
	return [content.plainText, ...labelNotes(notes, includeAnnotations)].join('\n\n');
}
