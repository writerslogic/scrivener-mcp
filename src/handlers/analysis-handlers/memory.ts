import { payloadResult } from '../../core/response-formatter.js';
import {
	MEMORY_INPUT_SCHEMA,
	MEMORY_TYPES,
	memoryType,
} from '../../services/memory/project-memory-contract.js';
import { RESULT_REFERENCE_SCHEMA } from '../shared-schemas.js';
import {
	requireMemoryManager,
	requireProject,
	type HandlerResult,
	type ToolDefinition,
} from '../types.js';

const revision = {
	type: 'string',
	pattern: '^[a-f0-9]{64}$',
	description: 'Canonical SHA-256 of the decoded memory snapshot, including document contexts.',
};

export const updateMemoryHandler: ToolDefinition = {
	name: 'remember',
	title: 'Remember Project Facts',
	description:
		'Save a character, world-building element, plot thread, style-guide patch or custom ' +
		"context to the project's memory. Use this for profiles and working notes; use " +
		'story_bible for facts backed by quotations, or add_relationship for links between ' +
		'entities. A new record requires a name; include an existing id from recall to update ' +
		'one, and an unknown id fails. Fields you omit stay absent. Identical creations return ' +
		'the same id. styleGuide and all merge supplied fields by key. Characters and ' +
		'world-building entries of type "location" also feed get_entity_references. Limits: 64 ' +
		'KiB of JSON per request, depth 32, and 16 MiB of project memory. Returns only after a ' +
		'durable write. No manuscript text is changed. Requires an open project.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: MEMORY_INPUT_SCHEMA,
	outputSchema: {
		type: 'object',
		additionalProperties: false,
		properties: {
			memoryType: {
				enum: [...MEMORY_TYPES],
				description: 'Category written; all records a patch to customContext.',
			},
			id: {
				type: ['string', 'null'],
				description:
					'Created or updated record identifier; null for styleGuide and customContext patches.',
			},
			revision,
			persisted: {
				const: true,
				description: 'Confirms the resulting memory snapshot is durably saved.',
			},
			projectId: {
				type: 'string',
				description: 'Stable identity of the open project owning this memory.',
			},
		},
		required: ['memoryType', 'id', 'revision', 'persisted', 'projectId'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const memory = requireMemoryManager(context);
		const projectId = project.getEditorialServices().source.projectId;
		const result = { ...(await memory.remember(args)), projectId };
		return {
			content: [{ type: 'text', text: JSON.stringify(result) }],
			structuredContent: result,
		};
	},
};

export const getMemoryHandler: ToolDefinition = {
	name: 'recall',
	title: 'Recall Project Facts',
	description:
		'Read the project facts saved with remember, with a snapshot revision. Use this before ' +
		'writing about a character or place, and to get the ids that remember and ' +
		'generate_content need; use story_bible to list facts backed by quotations. characters, ' +
		'worldBuilding and plotThreads return record arrays, styleGuide returns the supplied ' +
		'preferences, and all adds customContext and documentContexts keyed by document ID. A ' +
		'missing field means it was never recorded. Read-only. Requires an open project; large ' +
		'results use read_result.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		additionalProperties: false,
		properties: {
			memoryType: {
				enum: [...MEMORY_TYPES],
				description:
					'Category to read. Defaults to all, the complete memory; name one category ' +
					'to keep the response small.',
			},
		},
	},
	outputSchema: {
		type: 'object',
		oneOf: [
			{
				type: 'object',
				additionalProperties: false,
				properties: {
					memoryType: {
						enum: [...MEMORY_TYPES],
						description: 'Selected memory category, or all for the complete snapshot.',
					},
					memory: {
						description:
							'Selected stored records or the complete project-memory JSON snapshot; legacy and custom fields are retained.',
					},
					revision,
					projectId: {
						type: 'string',
						description: 'Stable identity of the open project owning this memory.',
					},
				},
				required: ['memoryType', 'memory', 'revision', 'projectId'],
			},
			RESULT_REFERENCE_SCHEMA,
		],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		if (Object.keys(args).some((key) => key !== 'memoryType'))
			throw new Error('Unsupported recall argument');
		const type = memoryType(args.memoryType);
		const project = requireProject(context);
		const manager = requireMemoryManager(context);
		const snapshot = manager.getMemorySnapshot();
		const memory =
			type === 'all'
				? { ...snapshot, documentContexts: Object.fromEntries(snapshot.documentContexts) }
				: snapshot[type];
		return payloadResult(
			{
				memoryType: type,
				memory,
				revision: manager.memoryRevision(snapshot),
				projectId: project.getEditorialServices().source.projectId,
			},
			'memory'
		);
	},
};
