import {
	currentPeriod,
	localDate,
	parseWritingHistory,
} from '../../../src/services/writing-history.js';

const history = (days: string) =>
	`<?xml version="1.0" encoding="UTF-8"?>\n<WritingHistory>${days}</WritingHistory>`;

describe('parseWritingHistory', () => {
	it('reads net draft words per day and ignores the rest of the binder', async () => {
		const days = await parseWritingHistory(
			history(
				'<Day dwc="210" dcc="1200" owc="-1500" occ="-9000">2026-08-06</Day>' +
					'<Day dwc="-40" dcc="-200" dtwc="5000" owc="10" occ="50" dtcc="30000">2026-08-07</Day>'
			)
		);
		expect([...days]).toEqual([
			['2026-08-06', 210],
			['2026-08-07', -40],
		]);
	});

	it('reads a single day and an empty history', async () => {
		expect([...(await parseWritingHistory(history('<Day dwc="5">2026-08-06</Day>')))]).toEqual([
			['2026-08-06', 5],
		]);
		expect((await parseWritingHistory('<WritingHistory/>')).size).toBe(0);
	});

	it.each([
		['another document', '<Other/>'],
		['an unreadable date', history('<Day dwc="5">yesterday</Day>')],
		['an unreadable count', history('<Day dwc="many">2026-08-06</Day>')],
		['truncated XML', '<WritingHistory><Day dwc="5">2026-08'],
	])('rejects %s instead of reporting zero words', async (_name, xml) => {
		await expect(parseWritingHistory(xml)).rejects.toThrow();
	});
});

describe('currentPeriod', () => {
	const span = (period: 'daily' | 'weekly', now: Date) => {
		const { start, end } = currentPeriod(period, now);
		return [localDate(start), localDate(end)];
	};

	it.each([
		['Sunday ends the week', new Date(2026, 11, 27, 23, 59), ['2026-12-21', '2026-12-28']],
		['Monday starts one', new Date(2026, 11, 28, 0, 0), ['2026-12-28', '2027-01-04']],
		['a week spans months', new Date(2026, 2, 1, 12), ['2026-02-23', '2026-03-02']],
	])('%s', (_name, now, expected) => {
		expect(span('weekly', now)).toEqual(expected);
	});

	it('covers exactly the local calendar day', () => {
		expect(span('daily', new Date(2026, 11, 31, 23, 59))).toEqual(['2026-12-31', '2027-01-01']);
	});
});
