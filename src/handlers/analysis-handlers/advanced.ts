import { payloadResult } from '../../core/response-formatter.js';
import {
	AICollaboration,
	COLLABORATION_MODES,
	COLLABORATION_ROLES,
	collaborationRoles,
} from '../../services/agents/ai-collaboration.js';
import { analysisEnvelope } from '../../services/editorial/analysis-envelope.js';
import type { HandlerResult, ToolDefinition } from '../types.js';
import { getOptionalNumberArg, getStringArg, requireProject } from '../types.js';
import {
	ANALYSIS_ENVELOPE_SCHEMA,
	RESULT_REFERENCE_SCHEMA,
	SHARED_DEFS,
} from '../shared-schemas.js';

const rolesSchema = {
	type: 'array',
	items: { type: 'string', enum: [...COLLABORATION_ROLES] },
	maxItems: COLLABORATION_ROLES.length,
	uniqueItems: true,
};

export const multiAgentAnalysisHandler: ToolDefinition = {
	name: 'multi_agent_analysis',
	title: 'Multi-Perspective Critique',
	description:
		'Critique saved document text from selected perspectives in one provider response. ' +
		'Collaborative mode compares perspectives; workshop proposes revision exercises; review ' +
		'prioritizes strengths and weaknesses. Reports exact coverage of at most 12000 UTF-16 ' +
		'characters, missing feedback and source revisions; rejects changes during analysis. ' +
		'Large results are retrieved with read_result.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: true,
	},
	inputSchema: {
		type: 'object',
		additionalProperties: false,
		properties: {
			documentId: { ...SHARED_DEFS.docId, minLength: 1, maxLength: 128, pattern: '\\S' },
			agents: {
				oneOf: [{ const: ['all'] }, { ...rolesSchema, minItems: 1 }],
				description: 'Selected perspectives, or all by itself. Defaults to all five.',
			},
			collaborationMode: {
				type: 'string',
				enum: [...COLLABORATION_MODES],
				description:
					'Collaborative compares perspectives, workshop proposes exercises, and review prioritizes feedback. Defaults to collaborative.',
			},
		},
		required: ['documentId'],
	},
	outputSchema: {
		type: 'object',
		oneOf: [
			{
				type: 'object',
				additionalProperties: false,
				properties: {
					method: {
						const: 'single-provider-perspectives',
						description:
							'One provider response supplies all requested perspectives; no independent agent runs are performed.',
					},
					agents: {
						...rolesSchema,
						minItems: 1,
						description: 'Requested perspectives in their normalized request order.',
					},
					collaborationMode: {
						enum: [...COLLABORATION_MODES],
						description: 'Critique workflow used to frame the provider instructions.',
					},
					perspectives: {
						type: 'array',
						description:
							'Usable feedback entries returned for requested roles; missing roles are listed in availability.',
						items: {
							type: 'object',
							additionalProperties: false,
							properties: {
								role: {
									enum: [...COLLABORATION_ROLES],
									description:
										'Requested critique perspective associated with this feedback.',
								},
								feedback: {
									type: 'string',
									minLength: 1,
									description: 'Provider critique from the named perspective.',
								},
							},
							required: ['role', 'feedback'],
						},
					},
					synthesis: {
						type: ['string', 'null'],
						description:
							'Provider synthesis across perspectives, or null when absent or invalid.',
					},
					consensus: {
						type: ['string', 'null'],
						description:
							'Provider account of shared revision priorities, or null when absent or invalid.',
					},
					availability: {
						type: 'object',
						description:
							'Completeness of validated critique fields and coverage of requested roles.',
						additionalProperties: false,
						properties: {
							status: {
								enum: ['available', 'partial', 'unavailable'],
								description:
									'Available when all requested feedback and summary fields are usable; partial when some are missing; unavailable when none are usable.',
							},
							unavailableFields: {
								type: 'array',
								description:
									'Fields with no usable provider value; perspectives is unavailable only when no feedback entries survive validation.',
								items: { enum: ['perspectives', 'synthesis', 'consensus'] },
								uniqueItems: true,
							},
							unavailableRoles: {
								...rolesSchema,
								description:
									'Requested roles for which no usable feedback was returned.',
							},
							partialFields: {
								type: 'array',
								description:
									'Contains perspectives when some feedback is usable but roles are missing or invalid entries were discarded.',
								items: { const: 'perspectives' },
								maxItems: 1,
							},
							reason: {
								enum: ['no_text', 'invalid_response'],
								description:
									'Present when critique is unavailable because the source is blank or the provider returned no usable fields.',
							},
						},
						required: [
							'status',
							'unavailableFields',
							'unavailableRoles',
							'partialFields',
						],
					},
					coverage: {
						type: 'object',
						description:
							'Exact decoded source range supplied for critique and digest of the complete source text.',
						additionalProperties: false,
						properties: {
							start: {
								const: 0,
								description: 'Inclusive UTF-16 start offset of the excerpt.',
							},
							end: {
								type: 'integer',
								minimum: 0,
								maximum: 12000,
								description:
									'Exclusive UTF-16 end offset of the excerpt; zero for blank source text.',
							},
							sourceCharacters: {
								type: 'integer',
								minimum: 0,
								maximum: 5000000,
								description:
									'UTF-16 length of the complete decoded saved document text.',
							},
							sourceRevision: {
								type: 'string',
								pattern: '^[a-f0-9]{64}$',
								description:
									'SHA-256 of complete decoded text; envelope revisions hash saved RTF bytes.',
							},
							truncated: {
								type: 'boolean',
								description:
									'Whether the complete source extends beyond the supplied excerpt.',
							},
						},
						required: [
							'start',
							'end',
							'sourceCharacters',
							'sourceRevision',
							'truncated',
						],
					},
					envelope: ANALYSIS_ENVELOPE_SCHEMA,
				},
				required: [
					'method',
					'agents',
					'collaborationMode',
					'perspectives',
					'synthesis',
					'consensus',
					'availability',
					'coverage',
					'envelope',
				],
			},
			RESULT_REFERENCE_SCHEMA,
		],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		if (
			Object.keys(args).some(
				(key) => !['documentId', 'agents', 'collaborationMode'].includes(key)
			)
		)
			throw new Error('Unsupported critique argument');
		const documentId = getStringArg(args, 'documentId');
		if (!documentId.trim() || documentId.length > 128)
			throw new Error('documentId must contain 1–128 characters and non-whitespace text');
		const agents = collaborationRoles(args.agents);
		const collaborationMode = COLLABORATION_MODES.find(
			(mode) =>
				mode ===
				(args.collaborationMode === undefined ? 'collaborative' : args.collaborationMode)
		);
		if (!collaborationMode) throw new Error('Unsupported collaboration mode');

		try {
			const { source } = project.getEditorialServices();
			const saved = await source.read(documentId);
			const result = await new AICollaboration().collaborateOnDocument(
				{ content: saved.text },
				{ enabledAgents: agents, mode: collaborationMode }
			);
			if ((await source.read(documentId)).revision !== saved.revision)
				throw new Error('Saved source changed during critique');
			const envelope = analysisEnvelope(
				source.projectId,
				'document',
				[saved],
				{},
				'provider',
				{
					operation: 'multi_agent_analysis',
					agents,
					collaborationMode,
				}
			);
			envelope.policy.revisionChecked = true;
			return payloadResult({ ...result, envelope }, 'critique');
		} catch {
			return {
				isError: true,
				content: [
					{
						type: 'text',
						text: 'Critique unavailable or its saved source changed. Retry with the current source and an available provider.',
					},
				],
			};
		}
	},
};

export const semanticSearchHandler: ToolDefinition = {
	name: 'semantic_search',
	title: 'Semantic Search',
	description:
		'Find passages by meaning rather than exact words, with similarity scores and ' +
		'surrounding text. Runs locally without an API key, using the configured embedding ' +
		'model or a limited built-in vocabulary of story concepts; each response says which. ' +
		'Write query as a description, not keywords. Use this for "find passages about X"; use ' +
		'search for exact words, find_mentions for a specific name, or search_passages to ' +
		'combine keyword and meaning ranking or limit the documents searched. The best ' +
		'maxResults passages are chosen first and those below threshold are then dropped, so ' +
		'fewer or none may be returned: lower threshold to widen. Read-only. Requires an open ' +
		'project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			query: {
				...SHARED_DEFS.query,
				description:
					'Natural-language description of what to find, e.g. "a character hides the ' +
					'truth from a friend".',
			},
			maxResults: {
				...SHARED_DEFS.maxResults,
				description: 'Maximum number of passages to return. Default 10.',
			},
			threshold: {
				...SHARED_DEFS.threshold,
				description:
					'Minimum cosine similarity from 0 to 1, independent of reranker logits; ' +
					'other values are rejected. Default 0.3. Raise for stricter matches, lower ' +
					'for broader recall.',
			},
		},
		required: ['query'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			results: {
				type: 'array',
				description: 'Passages ordered by relevance, with cosine similarity scores.',
				items: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'Document id.' },
						title: { type: 'string', description: 'Document title.' },
						snippet: {
							type: 'string',
							description: 'Source context surrounding the matched passage.',
						},
						score: {
							type: ['number', 'null'],
							description: 'Similarity score, or null when unavailable.',
						},
					},
				},
			},
			searchType: {
				type: 'string',
				description: "Search mode used; always 'semantic' for this tool.",
			},
		},
		required: ['results'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const query = getStringArg(args, 'query');
		const maxResults = getOptionalNumberArg(args, 'maxResults') ?? 10;
		const threshold = getOptionalNumberArg(args, 'threshold') ?? 0.3;
		if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
			throw new Error('threshold must be from zero through one');
		const matches = await project
			.getEditorialServices()
			.search.search(query, { limit: maxResults, mode: 'semantic' });
		const results = matches.results
			.filter((match) => match.semanticScore >= threshold)
			.map((match) => ({
				...match,
				score: match.semanticScore,
				id: match.documentId,
				snippet: match.context,
			}));
		const result = { ...matches, results, searchType: 'semantic' };
		return {
			content: [{ type: 'text', text: JSON.stringify(result) }],
			structuredContent: result,
		};
	},
};
