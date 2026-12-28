import { z } from 'zod';
import { REVIEW_CATEGORIES } from '../services/editorial/review-service.js';
import type { ToolDefinition } from './types.js';
import { requireProject } from './types.js';

const uuid = z.string().uuid();
const input = z
	.object({
		action: z.enum([
			'inbox',
			'propose',
			'list',
			'get',
			'preview',
			'reject',
			'apply',
			'batch',
			'undo',
			'recover',
		]),
		limit: z.number().int().min(1).max(100).optional(),
		proposalsAfter: z.string().min(1).max(160).optional(),
		applicationsAfter: z.string().min(1).max(160).optional(),
		batchesAfter: z.string().min(1).max(160).optional(),
		creationsAfter: z.string().min(1).max(160).optional(),
		documentId: uuid.optional(),
		proposalId: uuid.optional(),
		proposalIds: z.array(uuid).min(1).max(100).optional(),
		editIds: z.array(uuid).min(1).max(1000).optional(),
		expectedRevision: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		edits: z
			.array(
				z
					.object({
						start: z.number().int().min(0),
						end: z.number().int().min(0),
						text: z.string().max(10 * 1024 * 1024),
					})
					.strict()
			)
			.min(1)
			.max(1000)
			.optional(),
		category: z.enum(REVIEW_CATEGORIES).optional(),
		rationale: z.string().min(1).max(2000).optional(),
		alternativeGroup: z.string().min(1).max(200).optional(),
		status: z.enum(['pending', 'reviewed', 'all']).optional(),
		query: z.string().max(200).optional(),
		after: z.string().min(1).max(160).optional(),
		title: z.string().max(200).optional(),
		idempotencyKey: z.string().min(1).max(200).optional(),
		operationId: uuid.optional(),
		allowFormattingLoss: z.boolean().optional(),
		force: z.boolean().optional(),
	})
	.strict();

export const reviewChangesHandler: ToolDefinition = {
	name: 'review_changes',
	title: 'Review Proposed Manuscript Changes',
	description:
		'Propose edits to a document for the writer to approve, then apply, reject or undo ' +
		'them. Use this instead of write_document when a change should be reviewed first. Start ' +
		'with propose, then call preview and apply or reject with the returned proposalId. ' +
		'Proposals persist between sessions and are bound to the saved revision, so stale ones ' +
		'are refused. Propose and preview never change the manuscript; apply and batch save ' +
		'native snapshots first, undo works only while the document still matches the applied ' +
		'revision, and recover finishes interrupted applications. Formatting loss requires ' +
		'explicit acknowledgment.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			action: {
				type: 'string',
				enum: [
					'inbox',
					'propose',
					'list',
					'get',
					'preview',
					'reject',
					'apply',
					'batch',
					'undo',
					'recover',
				],
				description: 'Review operation. Propose and preview never modify the manuscript.',
			},
			limit: {
				type: 'integer',
				minimum: 1,
				maximum: 100,
				description:
					'History page size, default20; list returns proposal summaries. Use get for full proposal details.',
			},
			proposalsAfter: {
				type: 'string',
				minLength: 1,
				maxLength: 160,
				description: 'Proposal cursor from result.pagination.proposals.',
			},
			applicationsAfter: {
				type: 'string',
				minLength: 1,
				maxLength: 160,
				description: 'Application cursor from result.pagination.applications.',
			},
			batchesAfter: {
				type: 'string',
				minLength: 1,
				maxLength: 160,
				description: 'Batch cursor from result.pagination.batches.',
			},
			creationsAfter: {
				type: 'string',
				minLength: 1,
				maxLength: 160,
				description: 'Creation operation cursor from result.pagination.creations.',
			},
			documentId: { type: 'string', description: 'Source document UUID for a proposal.' },
			proposalId: {
				type: 'string',
				description: 'Persistent proposal UUID for preview, reject or apply.',
			},
			proposalIds: {
				type: 'array',
				items: { type: 'string' },
				description: 'Proposal UUIDs for a recoverable batch application (up to 100).',
			},
			editIds: {
				type: 'array',
				items: { type: 'string' },
				description: 'Selected proposal edit UUIDs; omitted means all pending edits.',
			},
			expectedRevision: {
				type: 'string',
				description:
					'SHA-256 saved document revision; stale proposals and writes are rejected.',
			},
			edits: {
				type: 'array',
				description:
					'Non-overlapping replacements using UTF-16 offsets in the source text.',
				items: {
					type: 'object',
					properties: {
						start: { type: 'integer', description: 'Inclusive source text offset.' },
						end: { type: 'integer', description: 'Exclusive source text offset.' },
						text: { type: 'string', description: 'Replacement text, empty to delete.' },
					},
					required: ['start', 'end', 'text'],
				},
			},
			category: {
				type: 'string',
				enum: [...REVIEW_CATEGORIES],
				description: 'Issue category for a proposal or inbox filter.',
			},
			rationale: {
				type: 'string',
				maxLength: 2000,
				description: 'Why this proposed change helps the manuscript.',
			},
			alternativeGroup: {
				type: 'string',
				maxLength: 200,
				description:
					'Shared issue label linking alternative proposals; alternatives remain independent and revision guarded.',
			},
			status: {
				type: 'string',
				enum: ['pending', 'reviewed', 'all'],
				description: 'Inbox decision filter, default pending.',
			},
			query: {
				type: 'string',
				maxLength: 200,
				description: 'Inbox search across labels and rationale.',
			},
			after: {
				type: 'string',
				maxLength: 160,
				description: 'Inbox cursor from nextCursor; reset after changing filters.',
			},
			title: { type: 'string', description: 'Optional human-readable proposal label.' },
			idempotencyKey: {
				type: 'string',
				description:
					'Stable caller key to avoid creating duplicate proposals after a retry.',
			},
			operationId: {
				type: 'string',
				description: 'Application UUID to undo or to identify a retried application.',
			},
			allowFormattingLoss: {
				type: 'boolean',
				description:
					'Explicitly acknowledge formatting risks disclosed by preview before applying.',
			},
			force: {
				type: 'boolean',
				description:
					'Explicitly override native-app open/ambiguous detection only; never overrides revisions or server-instance conflicts.',
			},
		},
		required: ['action'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			result: {
				type: 'object',
				description:
					'Persistent proposal, before/after preview, guarded application, batch, recovery or undo result. List actions return proposals; recover returns applications.',
			},
		},
		required: ['result'],
	},
	handler: async (args, context) => {
		const request = input.parse(args);
		const review = requireProject(context).getEditorialServices().review;
		const required = (value: string | undefined, name: string): string => {
			if (!value) throw new Error(`${name} is required for ${request.action}`);
			return value;
		};
		let result: object;
		switch (request.action) {
			case 'inbox':
				result = review.inbox(request);
				break;
			case 'list':
				{
					const history = review.history(request);
					const creations = review.creationHistory({
						after: request.creationsAfter,
						limit: request.limit,
					});
					result = {
						...history,
						creationOperations: creations.items,
						pagination: { ...history.pagination, creations: creations.nextCursor },
					};
				}
				break;
			case 'get':
				result = review.get(required(request.proposalId, 'proposalId'));
				break;
			case 'propose':
				if (!request.edits) throw new Error('edits are required for a proposal');
				result = await review.propose({
					documentId: required(request.documentId, 'documentId'),
					expectedRevision: request.expectedRevision,
					edits: request.edits,
					title: request.title,
					category: request.category,
					rationale: request.rationale,
					alternativeGroup: request.alternativeGroup,
					idempotencyKey: request.idempotencyKey,
				});
				break;
			case 'preview':
				result = await review.preview(
					required(request.proposalId, 'proposalId'),
					request.editIds
				);
				break;
			case 'reject':
				result = await review.reject(
					required(request.proposalId, 'proposalId'),
					request.editIds
				);
				break;
			case 'apply':
				result = await review.apply(required(request.proposalId, 'proposalId'), {
					editIds: request.editIds,
					allowFormattingLoss: request.allowFormattingLoss,
					force: request.force,
					operationId: request.operationId,
				});
				break;
			case 'batch':
				if (!request.proposalIds) throw new Error('proposalIds are required for a batch');
				result = await review.applyBatch(request.proposalIds, {
					allowFormattingLoss: request.allowFormattingLoss,
					force: request.force,
					operationId: request.operationId,
				});
				break;
			case 'undo':
				result = await review.undo(required(request.operationId, 'operationId'), {
					force: request.force,
				});
				break;
			case 'recover':
				{
					const applications = await review.recover();
					const creations = review.creationHistory({
						after: request.creationsAfter,
						limit: request.limit,
					});
					result = {
						applications,
						creationOperations: creations.items,
						pagination: { creations: creations.nextCursor },
					};
				}
				break;
		}
		return {
			content: [{ type: 'text', text: JSON.stringify(result) }],
			structuredContent: { result },
		};
	},
};
