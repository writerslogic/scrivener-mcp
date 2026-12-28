import { compact } from '../../core/response-formatter.js';
import type { ContinuityCheck } from '../../services/editorial/continuity-service.js';
import { continuityFindingSchema, storyFactSchema } from '../story-handlers.js';
import type { HandlerResult, ToolDefinition } from '../types.js';
import { getOptionalStringArg, requireProject } from '../types.js';

export const checkConsistencyHandler: ToolDefinition = {
	name: 'check_consistency',
	title: 'Check Project Consistency',
	description:
		'Find contradictions in the manuscript by comparing explicit statements in the saved ' +
		'text with curated story facts, in binder order. This is the default continuity check: ' +
		'use check_plot_consistency only to run it as a background job, and ' +
		'check_continuity_local for a timeline and character-knowledge trace. Runs locally. ' +
		'Findings are saved to the project for continuity_findings to review, but no manuscript ' +
		'text is changed. Each one quotes its sources with document ids and revisions. Omit all ' +
		'parameters to check everything. Coverage depends on curated facts, so add them with ' +
		'story_bible first. Inferred candidates are labeled as inferred; flashbacks and ' +
		'intentional variations are respected.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			checkTypes: {
				type: 'array',
				items: {
					type: 'string',
					enum: ['characters', 'timeline', 'locations', 'plotThreads', 'all'],
				},
				description:
					'Continuity dimensions to inspect; defaults to all supported checks. plotThreads is retained for compatibility but is unavailable and returns an error. Categories without quoted curated facts do not produce speculative contradictions.',
			},
			documentIds: {
				type: 'array',
				items: { type: 'string' },
				description:
					'Limit the check to these manuscript document ids. Binder order and project ' +
					'facts still apply. Omit to check the whole manuscript.',
			},
			seriesId: {
				type: 'string',
				description:
					'Also compare against the facts of this series, which the project must ' +
					'already have joined with manage_series.',
			},
		},
	},
	outputSchema: {
		type: 'object',
		properties: {
			issues: {
				type: 'array',
				description: 'Unresolved findings in binder order, tied to quoted evidence.',
				items: continuityFindingSchema,
			},
			counts: {
				type: 'object',
				description: 'Unresolved finding counts by severity.',
				properties: {
					total: { type: 'number', description: 'Total unresolved findings.' },
					errors: { type: 'number', description: 'Confirmed canon conflicts.' },
					warnings: {
						type: 'number',
						description: 'Candidate mismatches requiring author review.',
					},
					info: { type: 'number', description: 'Informational findings.' },
				},
				required: ['total', 'errors', 'warnings', 'info'],
			},
			checkTypes: {
				type: 'array',
				description: 'Continuity dimensions inspected.',
				items: { type: 'string' },
			},
			candidates: {
				type: 'array',
				description: 'Inferred and uncertain explicit statements; not confirmed canon.',
				items: storyFactSchema,
			},
			analyzedDocuments: {
				type: 'number',
				description: 'Number of documents in the selected manuscript scope.',
			},
			analyzedAt: { type: 'string', description: 'Analysis timestamp.' },
			coverage: {
				type: 'string',
				description: 'Exact local analysis coverage and inference limitations.',
			},
		},
		required: [
			'issues',
			'counts',
			'checkTypes',
			'candidates',
			'analyzedDocuments',
			'analyzedAt',
			'coverage',
		],
	},
	handler: async (args, context, options): Promise<HandlerResult> => {
		options?.signal?.throwIfAborted();
		const { continuity } = requireProject(context).getEditorialServices();
		if (args.checkTypes !== undefined && !Array.isArray(args.checkTypes))
			throw new Error('checkTypes must be an array');
		if (args.documentIds !== undefined && !Array.isArray(args.documentIds))
			throw new Error('documentIds must be an array');
		const report = await continuity.analyze({
			signal: options?.signal,
			checkTypes: args.checkTypes as ContinuityCheck[] | undefined,
			documentIds: args.documentIds as string[] | undefined,
			seriesId: getOptionalStringArg(args, 'seriesId'),
		});
		return {
			content: [
				{
					type: 'text',
					text: `${report.counts.total} unresolved continuity finding(s). ${report.coverage}\n${compact(report)}`,
				},
			],
			structuredContent: { ...report },
		};
	},
};
