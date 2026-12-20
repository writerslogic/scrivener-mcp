import { readRtfControl, rtfGroupEnd } from './rtf-validation.js';

export const RTF_TEXT_CONTROLS: ReadonlyMap<string, string> = new Map([
	['\\ldblquote', '“'],
	['\\rdblquote', '”'],
	['\\lquote', '‘'],
	['\\rquote', '’'],
	['\\endash', '–'],
	['\\emdash', '—'],
	['\\bullet', '•'],
	['\\tab', '\t'],
	['\\line', '\u2028'],
	['\\par', '\n'],
	['\\page', '\f'],
	['\\~', '\u00a0'],
	['\\_', '\u2011'],
	['\\-', '\u00ad'],
]);

interface RtfToken {
	type: 'text' | 'control' | 'group-start' | 'group-end';
	value: string;
	start: number;
	end: number;
}

interface TextState {
	uc: number;
	codepage: number;
	font?: number;
	inTable?: boolean;
	inInfo?: boolean;
	selectedMetadata?: boolean;
}

const DESTINATIONS = new Set([
	'fonttbl',
	'colortbl',
	'stylesheet',
	'listtable',
	'listoverridetable',
	'listtext',
	'pntext',
	'info',
	'pict',
]);
/** `\fcharsetN` values and the code page each one means. */
const CHARSET_CODEPAGES: ReadonlyMap<number, number> = new Map([
	[0, 1252],
	[77, 10000],
	[128, 932],
	[129, 949],
	[134, 936],
	[136, 950],
	[161, 1253],
	[162, 1254],
	[163, 1258],
	[177, 1255],
	[178, 1256],
	[186, 1257],
	[204, 1251],
	[222, 874],
	[238, 1250],
]);

interface ByteEncoding {
	label: string;
	/** Present for double-byte encodings: whether a byte starts a two-byte character. */
	isLead?: (byte: number) => boolean;
	/** High bytes that are complete characters in a double-byte encoding. */
	isSingle?: (byte: number) => boolean;
}

const isWideLead = (byte: number): boolean => byte >= 0x81 && byte <= 0xfe;
const ENCODINGS: ReadonlyMap<number, ByteEncoding> = new Map<number, ByteEncoding>([
	[874, { label: 'windows-874' }],
	[
		932,
		{
			label: 'shift_jis',
			isLead: (byte) => (byte >= 0x81 && byte <= 0x9f) || (byte >= 0xe0 && byte <= 0xfc),
			// Half-width katakana.
			isSingle: (byte) => byte >= 0xa1 && byte <= 0xdf,
		},
	],
	[936, { label: 'gbk', isLead: isWideLead }],
	[949, { label: 'euc-kr', isLead: isWideLead }],
	// Windows code page 950; the decoder's wider range adds Hong Kong characters it lacks.
	[950, { label: 'big5', isLead: (byte) => byte >= 0xa1 && byte <= 0xf9 }],
	[1250, { label: 'windows-1250' }],
	[1251, { label: 'windows-1251' }],
	[1252, { label: 'windows-1252' }],
	[1253, { label: 'windows-1253' }],
	[1254, { label: 'windows-1254' }],
	[1255, { label: 'windows-1255' }],
	[1256, { label: 'windows-1256' }],
	[1257, { label: 'windows-1257' }],
	[1258, { label: 'windows-1258' }],
	[10000, { label: 'macintosh' }],
]);
const decoders = new Map<string, TextDecoder>();

export function assertRtfText(text: string): void {
	if (/[\uD800-\uDFFF]/u.test(text))
		throw new Error(
			'RTF text contains an unpaired Unicode surrogate; repair the text before writing'
		);
}

/** Decode the bytes of one character; negative code pages are unmapped font character sets. */
function decodeCharacter(bytes: readonly number[], codepage: number): string {
	if (codepage === -2)
		throw new Error('Unsupported RTF Symbol font encoding; save as Unicode RTF');
	if (bytes[0] < 128) return String.fromCharCode(bytes[0]);
	const encoding = ENCODINGS.get(codepage);
	if (!encoding)
		throw new Error(
			`Unsupported RTF byte encoding ${codepage < 0 ? `for font character set ${-codepage}` : codepage}; save the document as Unicode RTF before reading or editing`
		);
	let decoder = decoders.get(encoding.label);
	if (!decoder) {
		decoder = new TextDecoder(encoding.label, { fatal: true });
		decoders.set(encoding.label, decoder);
	}
	const complete = !encoding.isLead || bytes.length === 2 || encoding.isSingle?.(bytes[0]);
	let value: string | undefined;
	try {
		if (complete) value = decoder.decode(Uint8Array.from(bytes));
	} catch {
		value = undefined;
	}
	// Even in fatal mode, Node passes some unmapped double-byte input through as control,
	// private-use or split characters instead of throwing.
	if (
		value === undefined ||
		(encoding.isLead && ([...value].length !== 1 || /[\u0080-\u009f\ue000-\uf8ff]/.test(value)))
	)
		throw new Error(
			`Unsupported RTF byte sequence ${bytes.map((byte) => byte.toString(16).padStart(2, '0')).join(' ')} in ${encoding.label} text; save the document as Unicode RTF before reading or editing`
		);
	return value;
}

/**
 * The second byte of a double-byte character. Writers emit it as another `\'xx` escape or, when
 * it is printable ASCII, as the (possibly escaped) character itself.
 */
function readTrailByte(raw: string, start: number): { byte: number; end: number } | undefined {
	let at = start;
	while (raw[at] === '\r' || raw[at] === '\n') at++;
	if (raw[at] === '\\') {
		const control = readRtfControl(raw, at);
		if (!control) return undefined;
		if (raw[at + 1] === "'")
			return { byte: Number.parseInt(raw.slice(at + 2, at + 4), 16), end: control.end };
		return /[\\{}]/.test(raw[at + 1])
			? { byte: raw.charCodeAt(at + 1), end: control.end }
			: undefined;
	}
	// Unescaped trail bytes 0x40-0x7E; `\` was handled above and `{` `}` must be escaped.
	return /[@A-Z[\]^_`a-z|~]/.test(raw[at] ?? '')
		? { byte: raw.charCodeAt(at), end: at + 1 }
		: undefined;
}

/** One decoded UTF-16 stream for reads, styles and raw edit offsets; no whitespace normalization. */
export function* rtfTextTokens(raw: string, metadataField?: string): Generator<RtfToken> {
	let state: TextState = { uc: 1, codepage: 1252 };
	const stack: TextState[] = [];
	const fonts = new Map<number, { codepage?: number; charset?: number }>();
	let defaultFont: number | undefined;
	const fontCodepage = (): number => {
		const font = fonts.get(state.font ?? defaultFont ?? -1);
		if (!font) return state.codepage;
		if (font.codepage !== undefined) return font.codepage;
		// The "default" character set means the document code page by specification, but Cocoa
		// reads it as Windows-1252; only decode it when both agree.
		if (font.charset === undefined || font.charset === 1)
			return state.codepage === 1252 ? 1252 : -1;
		return CHARSET_CODEPAGES.get(font.charset) ?? -font.charset;
	};
	const isDocument = /^[\s\uFEFF]*\{\\rtf1\b/.test(raw);
	for (let i = raw[0] === '\uFEFF' ? 1 : 0; i < raw.length;) {
		const start = i;
		const ch = raw[i];
		if (ch === '{') {
			const control = readRtfControl(raw, i + 1);
			if (
				raw.startsWith('{\\*', i) ||
				raw.startsWith('{\\Scrv_', i) ||
				(DESTINATIONS.has(control?.word ?? '') &&
					!(metadataField && control?.word === 'info'))
			) {
				const end = rtfGroupEnd(raw, i);
				if (end === undefined) throw new Error('Invalid RTF destination group');
				if (control?.word === 'fonttbl') {
					let font: number | undefined;
					for (let at = control.end; at < end;) {
						if (raw[at] !== '\\') {
							at++;
							continue;
						}
						const entry = readRtfControl(raw, at);
						if (!entry) throw new Error('Invalid RTF font table');
						if (entry.word === 'f') {
							font = entry.parameter;
							if (font !== undefined) fonts.set(font, {});
						} else if (font !== undefined && entry.word === 'cpg') {
							if (entry.parameter === undefined || entry.parameter < 1)
								throw new Error('Invalid RTF font code page');
							fonts.set(font, { ...fonts.get(font), codepage: entry.parameter });
						} else if (font !== undefined && entry.word === 'fcharset') {
							if (
								entry.parameter === undefined ||
								entry.parameter < 0 ||
								entry.parameter > 255
							)
								throw new Error('Invalid RTF font character set');
							fonts.set(font, { ...fonts.get(font), charset: entry.parameter });
						}
						at = entry.end;
					}
				}
				i = end;
				continue;
			}
			stack.push({ ...state });
			if (control?.word === 'info') state.inInfo = true;
			if (metadataField && state.inInfo && control?.word === metadataField)
				state.selectedMetadata = true;
			i++;
			if (!metadataField || state.selectedMetadata)
				yield { type: 'group-start', value: ch, start, end: i };
			continue;
		}
		if (ch === '}') {
			const selected = state.selectedMetadata;
			state = stack.pop() ?? { uc: 1, codepage: 1252 };
			i++;
			if (!metadataField || selected) yield { type: 'group-end', value: ch, start, end: i };
			if (metadataField && selected && !state.selectedMetadata) return;
			continue;
		}
		if (ch === '\r' || ch === '\n') {
			i++;
			continue;
		}
		if (ch !== '\\') {
			if (isDocument && stack.length === 0 && /[ \t]/.test(ch)) {
				i++;
				continue;
			}
			if (ch.charCodeAt(0) > 127)
				throw new Error(
					'Unsupported unescaped non-ASCII RTF text; save as Unicode RTF with escaped characters before reading or editing'
				);
			if (fontCodepage() === -2)
				throw new Error('Unsupported RTF Symbol font encoding; save as Unicode RTF');
			i++;
			if (!metadataField || state.selectedMetadata)
				yield { type: 'text', value: ch, start, end: i };
			continue;
		}
		const control = readRtfControl(raw, i);
		if (!control) throw new Error('Invalid RTF control sequence');
		i = control.end;
		const { word, parameter } = control;
		if (
			word === 'sect' ||
			word === 'nestcell' ||
			word === 'nestrow' ||
			(word === 'itap' && (parameter ?? 0) > 1)
		)
			throw new Error(
				'Unsupported RTF section break or nested table; use separate documents or simple paragraphs before reading or editing'
			);
		if (word === 'intbl') state.inTable = parameter !== 0;
		else if (word === 'pard') state.inTable = false;
		if (word === 'upr')
			throw new Error(
				'Unsupported RTF alternate Unicode destination; save as Unicode-only RTF before reading or editing'
			);
		if (word === 'uc') {
			if (parameter === undefined || parameter < 0 || parameter > 32767)
				throw new Error('Invalid RTF Unicode fallback length');
			state.uc = parameter;
		} else if (word === 'ansicpg') {
			if (parameter === undefined || parameter < 1) throw new Error('Invalid RTF code page');
			state.codepage = parameter;
		} else if (word === 'mac' || word === 'pc' || word === 'pca') {
			state.codepage = word === 'mac' ? 10000 : word === 'pc' ? 437 : 850;
		} else if (word === 'ansi') state.codepage = 1252;
		else if (word === 'deff') defaultFont = parameter;
		else if (word === 'f') state.font = parameter;
		else if (word === 'plain') state.font = defaultFont;
		if (word === 'u') {
			if (parameter === undefined || parameter < -32768 || parameter > 65535)
				throw new Error('Invalid RTF Unicode code unit');
			for (let skipped = 0; skipped < state.uc && i < raw.length;) {
				if (raw[i] === '{' || raw[i] === '}') break;
				if (raw[i] === '\r' || raw[i] === '\n') {
					i++;
					continue;
				}
				if (raw[i] === '\\') {
					const fallback = readRtfControl(raw, i);
					if (!fallback) throw new Error('Invalid RTF Unicode fallback');
					i = fallback.end;
				} else i++;
				skipped++;
			}
			if (!metadataField || state.selectedMetadata)
				yield {
					type: 'text',
					value: String.fromCharCode(parameter < 0 ? parameter + 65536 : parameter),
					start,
					end: i,
				};
		} else if (word === 'cell' && state.inTable) {
			if (!metadataField || state.selectedMetadata)
				yield { type: 'text', value: '\n', start, end: i };
		} else if (raw[start + 1] === "'") {
			const codepage = fontCodepage();
			const bytes = [Number.parseInt(raw.slice(start + 2, start + 4), 16)];
			if (ENCODINGS.get(codepage)?.isLead?.(bytes[0])) {
				const trail = readTrailByte(raw, i);
				if (trail) {
					bytes.push(trail.byte);
					i = trail.end;
				}
			}
			if (!metadataField || state.selectedMetadata)
				yield { type: 'text', value: decodeCharacter(bytes, codepage), start, end: i };
		} else if (!word && /[\\{}]/.test(raw[start + 1])) {
			if (!metadataField || state.selectedMetadata)
				yield { type: 'text', value: raw[start + 1], start, end: i };
		} else if (!word && /[\r\n]/.test(raw[start + 1])) {
			if (raw[start + 1] === '\r' && raw[i] === '\n') i++;
			if (!metadataField || state.selectedMetadata)
				yield { type: 'text', value: '\n', start, end: i };
		} else {
			const value = RTF_TEXT_CONTROLS.get(word ? `\\${word}` : raw.slice(start, i));
			if (!metadataField || state.selectedMetadata) {
				if (value !== undefined) yield { type: 'text', value, start, end: i };
				else yield { type: 'control', value: raw.slice(start, i), start, end: i };
			}
		}
	}
}
