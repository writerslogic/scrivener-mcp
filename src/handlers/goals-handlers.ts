/**
 * Writing goal MCP handlers.
 * Tools for setting word-count goals and tracking progress against the open project.
 */

import { compact } from '../core/response-formatter.js';
import { createError, ErrorCode } from '../core/errors.js';
import { currentPeriod, localDate, type GoalPeriod } from '../services/writing-history.js';
import type { WritingGoalRecord } from './database/database-service.js';
import type { HandlerContext, HandlerResult, ToolDefinition } from './types.js';
import { getNumberArg, getOptionalStringArg, getStringArg, requireProject } from './types.js';

const GOAL_TYPES = ['daily', 'weekly', 'project'] as const;
const GOAL_STATUSES = ['active', 'completed', 'missed'] as const;
type GoalType = (typeof GOAL_TYPES)[number];

/** Progress view of a goal, derived from its target and achieved word count. */
export interface GoalProgress {
	id: string;
	type: string;
	targetWords: number;
	targetDate: string | null;
	status: (typeof GOAL_STATUSES)[number];
	achievedWords: number;
	progressPercent: number;
	wordsRemaining: number;
	onTrack: boolean;
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function isPeriodic(type: string): type is GoalPeriod {
	return type === 'daily' || type === 'weekly';
}

/** When a goal's deadline passes: at the end of that local day if it names only a date. */
function deadline(targetDate: string): number {
	const [, year, month, day] = /^(\d{4})-(\d\d)-(\d\d)$/.exec(targetDate) ?? [];
	return day
		? new Date(Number(year), Number(month) - 1, Number(day) + 1).getTime()
		: Date.parse(targetDate);
}

/**
 * Compute progress for a single goal. Pure and deterministic so callers (and tests)
 * can reason about the math without a database.
 *
 * - `project` goals measure against the live project word count; `daily`/`weekly`
 *   goals measure against `actualWords`, the words written in the current local day or week.
 * - `progressPercent` is clamped to 0-100; `wordsRemaining` never goes negative.
 * - `onTrack` compares achieved words with the share of the target proportional to elapsed
 *   time: within the current day or week for `daily`/`weekly` goals, which start over each
 *   period, and from creation to the target date for `project` goals. A project goal with no
 *   date is on track only once it is met.
 * - `status` is `completed` while the target is met, `missed` once a `project` goal's deadline
 *   passes without it, and `active` otherwise.
 */
export function computeGoalProgress(
	goal: WritingGoalRecord,
	currentProjectWords: number,
	now: number = Date.now()
): GoalProgress {
	const achievedWords = goal.type === 'project' ? currentProjectWords : goal.actualWords;
	const target = goal.targetWords;

	const progressPercent =
		target > 0 ? clamp(Math.round((achievedWords / target) * 100), 0, 100) : 0;
	const wordsRemaining = Math.max(0, target - achievedWords);

	const end = goal.type === 'project' && goal.targetDate ? deadline(goal.targetDate) : NaN;
	let status: GoalProgress['status'] = 'active';
	if (target > 0 && wordsRemaining === 0) status = 'completed';
	else if (now >= end) status = 'missed';

	let onTrack: boolean;
	if (target <= 0) {
		onTrack = false;
	} else if (wordsRemaining === 0) {
		onTrack = true;
	} else if (isPeriodic(goal.type) || goal.targetDate) {
		const period = isPeriodic(goal.type) && currentPeriod(goal.type, new Date(now));
		const start = period ? period.start.getTime() : Date.parse(goal.createdAt);
		const finish = period ? period.end.getTime() : end;
		if (!Number.isFinite(start) || !Number.isFinite(finish) || finish <= start) {
			onTrack = false;
		} else {
			const elapsedFraction = clamp((now - start) / (finish - start), 0, 1);
			onTrack = achievedWords >= target * elapsedFraction;
		}
	} else {
		onTrack = false;
	}

	return {
		id: goal.id,
		type: goal.type,
		targetWords: target,
		targetDate: goal.targetDate,
		status,
		achievedWords,
		progressPercent,
		wordsRemaining,
		onTrack,
	};
}

function databaseUnavailable(): HandlerResult {
	return {
		content: [
			{
				type: 'text',
				text:
					'Writing goals require the project database, which is not available. ' +
					'Open a project so its database initializes, then retry.',
			},
		],
		isError: true,
	};
}

function assertGoalType(value: string): GoalType {
	if (!(GOAL_TYPES as readonly string[]).includes(value)) {
		throw createError(
			ErrorCode.INVALID_INPUT,
			{ type: value, allowed: GOAL_TYPES },
			`Unknown goal type "${value}". Use one of: ${GOAL_TYPES.join(', ')}.`
		);
	}
	return value as GoalType;
}

function assertTargetWords(value: number): number {
	if (!Number.isInteger(value) || value <= 0) {
		throw createError(
			ErrorCode.INVALID_INPUT,
			{ targetWords: value },
			'targetWords must be a positive whole number of words (e.g. 1000).'
		);
	}
	return value;
}

function assertTargetDate(value: string | undefined): string | null {
	if (value === undefined) return null;
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) {
		throw createError(
			ErrorCode.INVALID_INPUT,
			{ targetDate: value },
			'targetDate must be an ISO date such as "2026-12-31".'
		);
	}
	return value;
}

/** Net draft words so far today and this week; a period of net deletions counts as 0. */
async function wordsWrittenThisPeriod(
	project: ReturnType<typeof requireProject>,
	now: Date
): Promise<{ daily: number; weekly: number; warning?: string }> {
	const today = localDate(now);
	const monday = localDate(currentPeriod('weekly', now).start);
	const { days, warning } = await project.getDraftWordsByDay(monday, today);
	const week = [...days.values()].reduce((sum, words) => sum + words, 0);
	return { daily: Math.max(0, days.get(today) ?? 0), weekly: Math.max(0, week), warning };
}

export const setWritingGoalHandler: ToolDefinition = {
	name: 'set_writing_goal',
	title: 'Set Writing Goal',
	description:
		'Create or replace the active word-count goal for one cadence: daily, weekly or the ' +
		'whole project. Each cadence has one active goal, so setting it again overwrites the ' +
		'target, and omitting targetDate clears an earlier deadline. Use this when the writer ' +
		'commits to a target ("an 80k novel by December"); use get_writing_goals to check ' +
		'progress. Project goals are measured against the current word count; daily and weekly ' +
		'goals against the words written in the Draft folder that day or week, starting over ' +
		'each period. This does not change the targets set in Scrivener. Requires an open ' +
		'project with its database.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			type: {
				type: 'string',
				enum: [...GOAL_TYPES],
				description:
					'"project" tracks the project\'s current word count toward a final length. ' +
					'"daily" and "weekly" track draft words written since midnight or since ' +
					'Monday, in local time, and start over each period.',
			},
			targetWords: {
				type: 'number',
				minimum: 1,
				description:
					'Target word count: a positive whole number, e.g. 80000 for a novel or 1000 ' +
					'for a daily goal.',
			},
			targetDate: {
				type: 'string',
				description:
					'Deadline as an ISO date, e.g. "2026-12-31"; an unreadable date is ' +
					'rejected. Sets the pace of a project goal; daily and weekly goals store it ' +
					'but are paced within their own period. Omitting it leaves the goal ' +
					'open-ended.',
			},
		},
		required: ['type', 'targetWords'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		if (!context.databaseService) {
			return databaseUnavailable();
		}

		const type = assertGoalType(getStringArg(args, 'type'));
		const targetWords = assertTargetWords(getNumberArg(args, 'targetWords'));
		const targetDate = assertTargetDate(getOptionalStringArg(args, 'targetDate'));

		const goal = await context.databaseService.setWritingGoal({
			type,
			targetWords,
			targetDate,
		});

		return {
			content: [
				{
					type: 'text',
					text: `Goal saved\n${compact(goal)}`,
				},
			],
		};
	},
};

export const getWritingGoalsHandler: ToolDefinition = {
	name: 'get_writing_goals',
	title: 'Get Writing Goals',
	description:
		'List saved writing goals with progress: percent complete, words remaining and whether ' +
		'each is on pace. Use this when the writer asks how close they are to a goal; use ' +
		'set_writing_goal to change one, or get_manuscript_briefing for the draft target set in ' +
		'Scrivener. Project goals use the word count of the whole active binder, Research ' +
		'included, and are paced to their deadline; without one they are on track only once ' +
		'met. Daily and weekly goals use net words written in the Draft folder since midnight ' +
		"or Monday, local time: Scrivener's own writing history as last saved, plus edits made " +
		'through this server. Deleting text lowers them, never below 0. A goal is completed ' +
		'while its target is met, so daily and weekly goals become active again each period; a ' +
		'project goal is missed once its deadline passes. Pass status to list only one kind. ' +
		'Read-only. Requires an open project with its database.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			status: {
				type: 'string',
				enum: [...GOAL_STATUSES],
				description:
					'Return only goals with this status, worked out from current progress. Omit ' +
					'it for every goal.',
			},
		},
		required: [],
	},
	outputSchema: {
		type: 'object',
		properties: {
			goals: {
				type: 'array',
				description: 'Goals with computed progress; empty when none match the filter.',
				items: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'Goal identifier.' },
						type: {
							type: 'string',
							description: 'Goal cadence: "daily", "weekly", or "project".',
						},
						targetWords: {
							type: 'number',
							description: 'Target word count for the goal.',
						},
						targetDate: {
							type: ['string', 'null'],
							description: 'ISO deadline, or null for an open-ended goal.',
						},
						status: {
							type: 'string',
							enum: [...GOAL_STATUSES],
							description:
								'"completed" while the target is met, "missed" when a project ' +
								'deadline has passed without it, otherwise "active".',
						},
						achievedWords: {
							type: 'number',
							description:
								'Words counted toward the goal (live project words for ' +
								'"project" goals, net draft words written today or this week ' +
								'otherwise).',
						},
						progressPercent: {
							type: 'number',
							description: 'Percent complete, clamped to 0-100.',
						},
						wordsRemaining: {
							type: 'number',
							description: 'Words left to reach the target, never negative.',
						},
						onTrack: {
							type: 'boolean',
							description:
								'Whether achieved words keep pace with the time elapsed: in the ' +
								'current day or week, or up to the target date of a "project" goal.',
						},
					},
					required: [
						'id',
						'type',
						'targetWords',
						'targetDate',
						'status',
						'achievedWords',
						'progressPercent',
						'wordsRemaining',
						'onTrack',
					],
				},
			},
			projectWords: {
				type: 'number',
				description: 'Current total word count of the open project.',
			},
			warnings: {
				type: 'array',
				items: { type: 'string' },
				description:
					"Present when Scrivener's writing history could not be read, so daily and " +
					'weekly progress is incomplete.',
			},
		},
		required: ['goals', 'projectWords'],
	},
	handler: async (args, context: HandlerContext): Promise<HandlerResult> => {
		if (!context.databaseService) {
			return databaseUnavailable();
		}

		const project = requireProject(context);
		const status = getOptionalStringArg(args, 'status');

		const currentWords = await project.getTotalWordCount();
		const goals = await context.databaseService.getWritingGoals();
		const now = new Date();
		const written = goals.some(({ type }) => isPeriodic(type))
			? await wordsWrittenThisPeriod(project, now)
			: undefined;
		const progress = goals
			.map((goal) =>
				computeGoalProgress(
					written && isPeriodic(goal.type)
						? { ...goal, actualWords: written[goal.type] }
						: goal,
					currentWords,
					now.getTime()
				)
			)
			.filter((goal) => status === undefined || goal.status === status);
		const warnings = written?.warning ? [written.warning] : undefined;

		return {
			content: [
				{
					type: 'text',
					text: [
						`${progress.length} goal(s), project at ${currentWords} words`,
						compact(progress),
						...(warnings ?? []),
					].join('\n'),
				},
			],
			structuredContent: {
				goals: progress,
				projectWords: currentWords,
				...(warnings && { warnings }),
			},
		};
	},
};

export const goalsHandlers = [setWritingGoalHandler, getWritingGoalsHandler];
