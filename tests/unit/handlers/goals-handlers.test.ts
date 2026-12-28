/**
 * Goal handler tests. The progress math and input validation are pure/deterministic
 * here — the database is mocked, so sqlite itself is never exercised.
 */

import {
	computeGoalProgress,
	getWritingGoalsHandler,
	setWritingGoalHandler,
	type GoalProgress,
} from '../../../src/handlers/goals-handlers.js';
import type { WritingGoalRecord } from '../../../src/handlers/database/database-service.js';
import type { HandlerContext } from '../../../src/handlers/types.js';

function goal(overrides: Partial<WritingGoalRecord> = {}): WritingGoalRecord {
	return {
		id: 'g1',
		type: 'project',
		targetWords: 1000,
		targetDate: null,
		actualWords: 0,
		status: 'active',
		createdAt: '2026-01-01T00:00:00.000Z',
		completedAt: null,
		...overrides,
	};
}

function ctx(overrides: Partial<HandlerContext> = {}): HandlerContext {
	return overrides as HandlerContext;
}

describe('computeGoalProgress', () => {
	it('measures a project goal against the live project word count', () => {
		const p = computeGoalProgress(goal({ type: 'project', targetWords: 1000 }), 500);
		expect(p.achievedWords).toBe(500);
		expect(p.progressPercent).toBe(50);
		expect(p.wordsRemaining).toBe(500);
	});

	it('measures daily/weekly goals against the goal actualWords, ignoring project total', () => {
		const p = computeGoalProgress(
			goal({ type: 'daily', targetWords: 200, actualWords: 50 }),
			99999
		);
		expect(p.achievedWords).toBe(50);
		expect(p.progressPercent).toBe(25);
		expect(p.wordsRemaining).toBe(150);
	});

	it('clamps progress to 100 and floors words remaining at 0 when over target', () => {
		const p = computeGoalProgress(goal({ type: 'project', targetWords: 1000 }), 1500);
		expect(p.progressPercent).toBe(100);
		expect(p.wordsRemaining).toBe(0);
		expect(p.onTrack).toBe(true);
	});

	it('returns 0% and not on track for a zero target', () => {
		const p = computeGoalProgress(goal({ targetWords: 0 }), 0);
		expect(p.progressPercent).toBe(0);
		expect(p.onTrack).toBe(false);
	});

	it('treats an open-ended unmet goal as not on track', () => {
		const p = computeGoalProgress(goal({ targetWords: 1000, targetDate: null }), 100);
		expect(p.onTrack).toBe(false);
	});

	it('is on track when achieved words meet the elapsed share of the target', () => {
		const g = goal({
			type: 'project',
			targetWords: 1000,
			createdAt: '2026-01-01T00:00:00.000Z',
			targetDate: '2026-01-11T00:00:00.000Z',
		});
		// Halfway through the window: 500 words is exactly on pace.
		const now = Date.parse('2026-01-06T00:00:00.000Z');
		expect(computeGoalProgress(g, 500, now).onTrack).toBe(true);
		expect(computeGoalProgress(g, 400, now).onTrack).toBe(false);
	});
});

describe('goal status', () => {
	const status = (overrides: Partial<WritingGoalRecord>, words: number, now = new Date()) =>
		computeGoalProgress(goal(overrides), words, now.getTime()).status;

	it('misses a deadline only when its last day is over, local time', () => {
		const dated = { targetDate: '2026-12-31' };
		expect(status(dated, 999, new Date(2026, 11, 31, 23, 59, 59))).toBe('active');
		expect(status(dated, 999, new Date(2027, 0, 1))).toBe('missed');
		expect(status(dated, 1000, new Date(2027, 0, 1))).toBe('completed');
		const timed = { targetDate: '2026-12-31T12:00:00.000Z' };
		expect(status(timed, 999, new Date('2026-12-31T11:59:59.999Z'))).toBe('active');
		expect(status(timed, 999, new Date('2026-12-31T12:00:00.000Z'))).toBe('missed');
	});

	it('never misses recurring or open-ended goals', () => {
		expect(status({ type: 'daily', targetDate: '2000-01-01' }, 0)).toBe('active');
		expect(status({ type: 'daily', actualWords: 1000 }, 0)).toBe('completed');
		expect(status({ targetDate: null }, 0)).toBe('active');
	});
});

describe('computeGoalProgress for recurring goals', () => {
	// Wednesday noon: half of the day and 2.5 of the 7 days of the week have passed.
	const now = new Date(2026, 11, 30, 12).getTime();
	const onTrack = (type: string, actualWords: number, targetDate: string | null = null) =>
		computeGoalProgress(goal({ type, targetWords: 700, actualWords, targetDate }), 0, now)
			.onTrack;

	it('paces them within the current day or week', () => {
		expect(onTrack('daily', 350)).toBe(true);
		expect(onTrack('daily', 349)).toBe(false);
		expect(onTrack('weekly', 250)).toBe(true);
		expect(onTrack('weekly', 249)).toBe(false);
	});

	it('ignores the deadline, which says nothing about a single period', () => {
		expect(onTrack('daily', 349, '2036-01-01')).toBe(false);
		expect(onTrack('daily', 350, '2026-12-01')).toBe(true);
	});
});

describe('set_writing_goal', () => {
	it('degrades with an actionable error when the database is unavailable', async () => {
		const result = await setWritingGoalHandler.handler(
			{ type: 'daily', targetWords: 500 },
			ctx()
		);
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toMatch(/project database/i);
	});

	it('rejects an unknown goal type', async () => {
		const databaseService = { setWritingGoal: jest.fn() };
		await expect(
			setWritingGoalHandler.handler(
				{ type: 'monthly', targetWords: 500 },
				ctx({ databaseService: databaseService as never })
			)
		).rejects.toThrow(/goal type/i);
		expect(databaseService.setWritingGoal).not.toHaveBeenCalled();
	});

	it('rejects a non-positive or fractional target', async () => {
		const databaseService = { setWritingGoal: jest.fn() };
		const context = ctx({ databaseService: databaseService as never });
		await expect(
			setWritingGoalHandler.handler({ type: 'daily', targetWords: 0 }, context)
		).rejects.toThrow(/positive whole number/i);
		await expect(
			setWritingGoalHandler.handler({ type: 'daily', targetWords: 12.5 }, context)
		).rejects.toThrow(/positive whole number/i);
	});

	it('rejects an unparseable target date', async () => {
		const databaseService = { setWritingGoal: jest.fn() };
		await expect(
			setWritingGoalHandler.handler(
				{ type: 'project', targetWords: 80000, targetDate: 'someday' },
				ctx({ databaseService: databaseService as never })
			)
		).rejects.toThrow(/ISO date/i);
	});

	it('persists a valid goal and returns the stored record', async () => {
		const saved = goal({ type: 'project', targetWords: 80000, targetDate: '2026-12-31' });
		const setWritingGoal = jest.fn().mockResolvedValue(saved);
		const result = await setWritingGoalHandler.handler(
			{ type: 'project', targetWords: 80000, targetDate: '2026-12-31' },
			ctx({ databaseService: { setWritingGoal } as never })
		);
		expect(setWritingGoal).toHaveBeenCalledWith({
			type: 'project',
			targetWords: 80000,
			targetDate: '2026-12-31',
		});
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toContain('Goal saved');
		expect(result.content[0].text).toContain('80000');
	});
});

describe('get_writing_goals', () => {
	it('degrades with an actionable error when the database is unavailable', async () => {
		const result = await getWritingGoalsHandler.handler({}, ctx());
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toMatch(/project database/i);
	});

	it('lists goals with computed progress against the current project word count', async () => {
		const getWritingGoals = jest
			.fn()
			.mockResolvedValue([goal({ type: 'project', targetWords: 1000 })]);
		const project = { getTotalWordCount: jest.fn().mockResolvedValue(250) };
		const result = await getWritingGoalsHandler.handler(
			{},
			ctx({
				databaseService: { getWritingGoals } as never,
				project: project as never,
			})
		);
		expect(getWritingGoals).toHaveBeenCalledWith();
		const json = result.content[0].text!.split('\n')[1];
		const parsed = JSON.parse(json) as GoalProgress[];
		expect(parsed).toHaveLength(1);
		expect(parsed[0].achievedWords).toBe(250);
		expect(parsed[0].progressPercent).toBe(25);
		expect(parsed[0].wordsRemaining).toBe(750);
	});

	it('filters by the status worked out from current progress', async () => {
		const goals = [
			goal({ id: 'met', targetWords: 100 }),
			goal({ id: 'late', targetWords: 900, targetDate: '2000-01-01' }),
			goal({ id: 'open', targetWords: 900 }),
		];
		const context = ctx({
			databaseService: { getWritingGoals: async () => goals } as never,
			project: { getTotalWordCount: async () => 500 } as never,
		});
		const ids = async (args: Record<string, unknown>) => {
			const { structuredContent } = await getWritingGoalsHandler.handler(args, context);
			return (structuredContent as { goals: { id: string }[] }).goals.map(({ id }) => id);
		};
		expect(await ids({})).toEqual(['met', 'late', 'open']);
		expect(await ids({ status: 'completed' })).toEqual(['met']);
		expect(await ids({ status: 'missed' })).toEqual(['late']);
		expect(await ids({ status: 'active' })).toEqual(['open']);
	});
});
