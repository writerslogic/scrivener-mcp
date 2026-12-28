/**
 * Writing-personalization MCP handlers.
 * Tools for setting author preferences (which shape AI writing output) and
 * recording feedback that surfaces honest insights. Requires an open project.
 */

import { compact } from '../core/response-formatter.js';
import { COMPLEXITIES, LENGTHS, TONES } from '../services/personalization/types.js';
import type { WritingPreferencesInput } from '../services/personalization/types.js';
import type { HandlerContext, HandlerResult, ToolDefinition } from './types.js';
import {
	getOptionalArrayArg,
	getOptionalBooleanArg,
	getOptionalNumberArg,
	getOptionalStringArg,
	getPersonalization,
	getStringArg,
} from './types.js';

export const setWritingPreferencesHandler: ToolDefinition = {
	name: 'set_writing_preferences',
	title: 'Set Writing Preferences',
	description:
		"Save the author's preferences for AI writing (tone, complexity, length, point of view, " +
		'style guides, custom instructions). They are added to the prompts of enhance_content, ' +
		'generate_content, generate_marketing_materials and intelligent compile_documents from ' +
		'the next call on, and stay in the project until changed. Only the fields you pass are ' +
		'updated. Use this when the writer states a lasting preference; for a single rewrite ' +
		'use the options of enhance_content, and for feedback on one result use ' +
		'collect_feedback. Rejected if the preferences together exceed 16000 characters. No ' +
		'document is changed. Requires an open project.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			enabled: {
				type: 'boolean',
				description:
					'Master switch. When false, preferences are kept but not applied to AI output.',
			},
			tone: {
				type: 'string',
				enum: [...TONES],
				description:
					'Desired tone: "neutral" (no steer), "formal", "casual", or "creative".',
			},
			complexity: {
				type: 'string',
				enum: [...COMPLEXITIES],
				description: 'Language complexity: "balanced" (no steer), "simple", or "advanced".',
			},
			length: {
				type: 'string',
				enum: [...LENGTHS],
				description: 'Verbosity: "balanced" (no steer), "concise", or "comprehensive".',
			},
			pointOfView: {
				type: 'string',
				description:
					'Narrative point of view to maintain, e.g. "third-person limited". Free text; ' +
					'pass an empty string to clear.',
			},
			styleGuides: {
				type: 'array',
				items: { type: 'string' },
				description:
					'Style guides to honour, e.g. ["Chicago"]. Replaces the existing list; pass [] to clear.',
			},
			customInstructions: {
				type: 'string',
				description:
					'Free-form instruction appended verbatim to the AI directive. Pass an empty string to clear.',
			},
		},
		required: [],
	},
	handler: async (args, context: HandlerContext): Promise<HandlerResult> => {
		const input: WritingPreferencesInput = {};
		const enabled = getOptionalBooleanArg(args, 'enabled');
		if (enabled !== undefined) input.enabled = enabled;
		const tone = getOptionalStringArg(args, 'tone');
		if (tone !== undefined) input.tone = tone as WritingPreferencesInput['tone'];
		const complexity = getOptionalStringArg(args, 'complexity');
		if (complexity !== undefined)
			input.complexity = complexity as WritingPreferencesInput['complexity'];
		const length = getOptionalStringArg(args, 'length');
		if (length !== undefined) input.length = length as WritingPreferencesInput['length'];
		const pointOfView = getOptionalStringArg(args, 'pointOfView');
		if (pointOfView !== undefined) input.pointOfView = pointOfView;
		const styleGuides = getOptionalArrayArg<string>(args, 'styleGuides');
		if (styleGuides !== undefined) input.styleGuides = styleGuides;
		const customInstructions = getOptionalStringArg(args, 'customInstructions');
		if (customInstructions !== undefined) input.customInstructions = customInstructions;

		const preferences = await getPersonalization(context).setPreferences(input);

		return {
			content: [{ type: 'text', text: `Writing preferences saved\n${compact(preferences)}` }],
		};
	},
};

export const getWritingPreferencesHandler: ToolDefinition = {
	name: 'get_writing_preferences',
	title: 'Get Writing Preferences',
	description:
		'Return the saved writing preferences with a summary of recorded feedback: count, ' +
		'average rating and acceptance rate per operation, and suggested adjustments. Use this ' +
		'to see what is steering AI output before a rewrite, or whether feedback points to a ' +
		'change. Returns defaults if nothing has been saved. Suggestions are never applied ' +
		'automatically: change preferences with set_writing_preferences, and add feedback with ' +
		'collect_feedback. Read-only. Requires an open project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {},
		required: [],
	},
	outputSchema: {
		type: 'object',
		properties: {
			preferences: {
				type: 'object',
				description: 'The active author writing-preference profile.',
				properties: {
					enabled: {
						type: 'boolean',
						description: 'When false, preferences are not applied to AI output.',
					},
					tone: {
						type: 'string',
						description: 'Desired tone: "neutral", "formal", "casual", or "creative".',
					},
					complexity: {
						type: 'string',
						description: 'Language complexity: "balanced", "simple", or "advanced".',
					},
					length: {
						type: 'string',
						description: 'Verbosity: "balanced", "concise", or "comprehensive".',
					},
					pointOfView: {
						type: 'string',
						description: 'Narrative point of view, when set.',
					},
					styleGuides: {
						type: 'array',
						items: { type: 'string' },
						description: 'Style guides to honour, e.g. ["Chicago"].',
					},
					customInstructions: {
						type: 'string',
						description:
							'Free-form instruction appended to the AI directive, when set.',
					},
					updatedAt: {
						type: 'string',
						description: 'ISO timestamp of the last preference update, when known.',
					},
				},
				required: ['enabled', 'tone', 'complexity', 'length', 'styleGuides'],
			},
			insights: {
				type: 'object',
				description: 'Aggregated feedback view plus non-binding suggestions.',
				properties: {
					totalFeedback: {
						type: 'number',
						description: 'Number of feedback events recorded.',
					},
					overallAverageRating: {
						type: ['number', 'null'],
						description: 'Mean of all provided ratings, or null when none were rated.',
					},
					byOperation: {
						type: 'array',
						description: 'Per-operation feedback aggregates.',
						items: {
							type: 'object',
							properties: {
								operation: {
									type: 'string',
									description: 'The operation the aggregate is for.',
								},
								count: {
									type: 'number',
									description: 'Number of feedback events for this operation.',
								},
								averageRating: {
									type: ['number', 'null'],
									description:
										'Mean rating for this operation, or null when none rated.',
								},
								acceptanceRate: {
									type: ['number', 'null'],
									description:
										'Fraction of events accepted, or null when none recorded acceptance.',
								},
							},
							required: ['operation', 'count', 'averageRating', 'acceptanceRate'],
						},
					},
					suggestions: {
						type: 'array',
						items: { type: 'string' },
						description:
							'Human-readable, non-binding suggestions derived from feedback.',
					},
				},
				required: ['totalFeedback', 'overallAverageRating', 'byOperation', 'suggestions'],
			},
		},
		required: ['preferences', 'insights'],
	},
	handler: async (_args, context: HandlerContext): Promise<HandlerResult> => {
		const personalization = getPersonalization(context);
		const preferences = await personalization.getPreferences();
		const insights = await personalization.getInsights();

		return {
			content: [
				{
					type: 'text',
					text: compact({ preferences, insights }),
				},
			],
			structuredContent: { preferences, insights } as unknown as Record<string, unknown>,
		};
	},
};

export const collectFeedbackHandler: ToolDefinition = {
	name: 'collect_feedback',
	title: 'Collect Feedback',
	description:
		"Record the writer's reaction to one AI result, so that get_writing_preferences can " +
		'summarize it and suggest adjustments. Use this after the writer accepts, rejects or ' +
		'comments on output; use set_writing_preferences instead when they state a preference ' +
		'directly. Only operation is required, but include a rating, accepted or comment, ' +
		'because an entry without them says nothing. Each call adds a new entry that no tool ' +
		'can edit or remove. It is stored in the project and does not change preferences by ' +
		'itself. Requires an open project.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			operation: {
				type: 'string',
				description:
					'Exact name of the tool being rated, e.g. "enhance_content". Feedback is ' +
					'grouped by this text, so spell it the same way each time.',
			},
			rating: {
				type: 'number',
				minimum: 1,
				maximum: 5,
				description:
					'Whole number from 1 (poor) to 5 (excellent); other values are rejected. ' +
					'Averaged per operation.',
			},
			accepted: {
				type: 'boolean',
				description:
					'true if the writer kept the output, false if they discarded it. Omit if ' +
					'unknown; used for the acceptance rate.',
			},
			comment: {
				type: 'string',
				description:
					'What the writer said about the result, in free text. Stored with the entry ' +
					'but not analyzed.',
			},
		},
		required: ['operation'],
	},
	handler: async (args, context: HandlerContext): Promise<HandlerResult> => {
		const operation = getStringArg(args, 'operation');
		const rating = getOptionalNumberArg(args, 'rating');
		const accepted = getOptionalBooleanArg(args, 'accepted');
		const comment = getOptionalStringArg(args, 'comment');

		const record = await getPersonalization(context).recordFeedback({
			operation,
			rating,
			accepted,
			comment,
		});

		return {
			content: [{ type: 'text', text: `Feedback recorded\n${compact(record)}` }],
		};
	},
};

export const personalizationHandlers: ToolDefinition[] = [
	setWritingPreferencesHandler,
	getWritingPreferencesHandler,
	collectFeedbackHandler,
];
