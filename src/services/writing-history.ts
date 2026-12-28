import * as path from 'node:path';
import { parseStringPromise } from 'xml2js';
import { createError, ErrorCode } from '../core/errors.js';
import { readProjectTextFile } from '../utils/scrivener-utils.js';

/** One entry per writing day, so even decades of history stay far below this. */
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;

export type GoalPeriod = 'daily' | 'weekly';

/** The calendar date in the local time zone, as Scrivener writes it in its history. */
export function localDate(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The local day, or the local week starting on Monday, that contains `now`. `end` is exclusive. */
export function currentPeriod(period: GoalPeriod, now: Date): { start: Date; end: Date } {
	const [year, month, day] = [now.getFullYear(), now.getMonth(), now.getDate()];
	const first = period === 'weekly' ? day - ((now.getDay() + 6) % 7) : day;
	// Built from date parts, so days that are 23 or 25 hours long keep midnight boundaries.
	return {
		start: new Date(year, month, first),
		end: new Date(year, month, first + (period === 'weekly' ? 7 : 1)),
	};
}

/**
 * Parses Scrivener's `<WritingHistory><Day dwc="…" owc="…">YYYY-MM-DD</Day>…` into the net draft
 * words of each day. `dwc` counts edits in the Draft folder and can be negative; `owc`, the same
 * for the rest of the binder, is ignored because deleting research notes would cancel out prose.
 */
export async function parseWritingHistory(xml: string): Promise<Map<string, number>> {
	const invalid = (reason: string) =>
		createError(ErrorCode.DOCUMENT_INVALID, undefined, `Files/writing.history ${reason}`);
	const parsed = (await parseStringPromise(xml)) as { WritingHistory?: unknown } | null;
	if (parsed?.WritingHistory === undefined) throw invalid('has no WritingHistory element');
	const history = parsed.WritingHistory as string | { Day?: unknown[] };
	const words = new Map<string, number>();
	for (const entry of typeof history === 'string' ? [] : (history.Day ?? [])) {
		const day = entry as { _?: string; $?: { dwc?: string } };
		const date = day._?.trim() ?? '';
		const count = day.$?.dwc ?? '0';
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^-?\d{1,9}$/.test(count))
			throw invalid('contains a day this version cannot read');
		words.set(date, (words.get(date) ?? 0) + Number(count));
	}
	return words;
}

/** Net draft words per day as Scrivener last saved them; empty when it has logged none. */
export async function readWritingHistory(projectPath: string): Promise<Map<string, number>> {
	const xml = await readProjectTextFile(
		projectPath,
		path.join(projectPath, 'Files', 'writing.history'),
		{ maxBytes: MAX_HISTORY_BYTES, optional: true }
	);
	return xml === undefined ? new Map() : parseWritingHistory(xml);
}
