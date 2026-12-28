import { continuityFindingSchema } from './story-handlers.js';
import { requireProject } from './types.js';
/**
 * Async handler definitions for job queue operations
 */

import {
	MAX_ANALYSIS_CONTENT_LENGTH,
	MAX_ANALYSIS_DOCUMENTS,
	JobType,
	type AnalyzeProjectJob,
} from '../services/queue/job-queue.js';
import { compact, formatPayload, payloadResult } from '../core/response-formatter.js';
import * as asyncHandlers from './async-handlers.js';
import {
	ANALYSIS_ENVELOPE_SCHEMA,
	RESULT_REFERENCE_SCHEMA,
	SHARED_DEFS,
} from './shared-schemas.js';
import { MAX_SUGGESTION_PROMPT } from '../services/ai/writing-suggestions.js';
import {
	MAX_STYLE_SAMPLES,
	MAX_STYLE_SAMPLE_LENGTH,
	MAX_STYLE_CONTEXT,
	STYLE_FIELDS,
	STYLE_SCALARS,
	STYLE_LISTS,
} from '../services/ai/writing-style.js';
import type { ToolDefinition } from './types.js';

const prioritySchema = {
	type: 'integer' as const,
	minimum: 0,
	maximum: 2097151,
	description:
		'Default 0 runs before prioritized jobs; lower positive numbers run sooner. Nonzero priorities require Redis or KeyDB.',
};

const analysisContentSchema = { ...SHARED_DEFS.content, maxLength: MAX_ANALYSIS_CONTENT_LENGTH };
const analysisDocumentIdSchema = { ...SHARED_DEFS.docId, minLength: 1, maxLength: 255 };
const jobTypeSchema = {
	type: 'string' as const,
	description:
		'Job type that matches the call that started it: analyze_document for ' +
		'queue_document_analysis, analyze_project for queue_project_analysis, ' +
		'generate_suggestions for suggest_improvements, check_consistency for ' +
		'check_plot_consistency.',
	enum: Object.values(JobType),
};
const styleFieldDescriptions = {
	voice: 'Narrative voice observed in the analyzed excerpts; null when unavailable.',
	tone: 'Emotional tone observed in the analyzed excerpts; null when unavailable.',
	sentenceStructure:
		'Sentence construction and variety in the analyzed excerpts; null when unavailable.',
	vocabularyComplexity: 'Vocabulary complexity in the analyzed excerpts; null when unavailable.',
	pacing: 'Perceived narrative pace of the analyzed excerpts; null when unavailable.',
	strengths: 'Provider-identified stylistic strengths; null when unavailable.',
	improvements: 'Provider-proposed stylistic improvements; null when unavailable.',
};

const styleResultSchema = {
	type: 'object',
	additionalProperties: false,
	properties: {
		analysis: {
			type: 'object',
			description:
				'Validated provider observations for the portions of the samples actually analyzed.',
			additionalProperties: false,
			properties: {
				...Object.fromEntries(
					STYLE_SCALARS.map((field) => [
						field,
						{ type: ['string', 'null'], description: styleFieldDescriptions[field] },
					])
				),
				...Object.fromEntries(
					STYLE_LISTS.map((field) => [
						field,
						{
							type: ['array', 'null'],
							items: { type: 'string' },
							description: styleFieldDescriptions[field],
						},
					])
				),
			},
			required: STYLE_FIELDS,
		},
		availability: {
			type: 'object',
			description:
				'Completeness of the validated style profile; unavailable fields remain null.',
			additionalProperties: false,
			properties: {
				status: {
					enum: ['available', 'partial', 'unavailable'],
					description:
						'Available when every field is valid; partial when some fields or list entries are missing; unavailable when no field is usable.',
				},
				unavailableFields: {
					type: 'array',
					description:
						'Fields whose provider values were missing or invalid and are returned as null.',
					items: { enum: STYLE_FIELDS },
					uniqueItems: true,
				},
				partialFields: {
					type: 'array',
					description:
						'List fields retaining valid entries after invalid entries were removed.',
					items: { enum: [...STYLE_LISTS] },
					uniqueItems: true,
				},
			},
			required: ['status', 'unavailableFields', 'partialFields'],
		},
		coverage: {
			type: 'object',
			description:
				'Exact supplied-text ranges included within the shared provider context limit.',
			additionalProperties: false,
			properties: {
				truncated: {
					type: 'boolean',
					description:
						'Whether any supplied sample was only partially included or omitted.',
				},
				samples: {
					type: 'array',
					description:
						'Coverage and complete-text revisions for every sample, in input order.',
					minItems: 1,
					maxItems: MAX_STYLE_SAMPLES,
					items: {
						type: 'object',
						additionalProperties: false,
						properties: {
							sampleId: {
								type: 'string',
								description:
									'Positional supplied-text identity, sample-1 through sample-64; not a saved binder ID.',
							},
							revision: {
								type: 'string',
								pattern: '^[a-f0-9]{64}$',
								description:
									'SHA-256 of the complete supplied sample encoded as UTF-8.',
							},
							start: {
								const: 0,
								description:
									'Inclusive UTF-16 offset where this sample excerpt starts.',
							},
							end: {
								type: 'integer',
								minimum: 0,
								maximum: MAX_STYLE_CONTEXT,
								description:
									'Exclusive UTF-16 end offset; zero when the sample did not fit in the context.',
							},
							sourceCharacters: {
								type: 'integer',
								minimum: 1,
								maximum: MAX_STYLE_SAMPLE_LENGTH,
								description: 'UTF-16 length of the complete supplied sample.',
							},
							truncated: {
								type: 'boolean',
								description:
									'Whether this sample extends beyond its included excerpt.',
							},
						},
						required: [
							'sampleId',
							'revision',
							'start',
							'end',
							'sourceCharacters',
							'truncated',
						],
					},
				},
			},
			required: ['truncated', 'samples'],
		},
		envelope: ANALYSIS_ENVELOPE_SCHEMA,
	},
	required: ['analysis', 'availability', 'coverage', 'envelope'],
};

export const asyncHandlerDefinitions: ToolDefinition[] = [
	{
		name: 'queue_document_analysis',
		title: 'Queue Document Analysis',
		description:
			'Start a background local analysis of text you supply and return a jobId ' +
			'immediately. Use this for long text or when you do not want to wait; use ' +
			'analyze_document for a saved document, or queue_project_analysis for several texts ' +
			'at once. The saved document is not read, so pass its text in content; documentId ' +
			'only labels the result. Poll get_job_status with jobType "analyze_document" for ' +
			'the result, and stop the job with cancel_job. Prose analysis always runs and ' +
			'options selects the rest: readability (on by default), named entities, which need ' +
			'a local Narrative Lens NER model, and sentiment, which uses a local word list. ' +
			'Sections that could not run are marked unavailable. Each call starts a new job.',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		inputSchema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				documentId: {
					...analysisDocumentIdSchema,
					description:
						'Identifier that labels the result, normally the Scrivener document ' +
						'UUID. The document itself is not read.',
				},
				content: {
					...analysisContentSchema,
					description:
						'Plain text to analyze, up to 5,000,000 characters. Get it from ' +
						'read_document.',
				},
				options: {
					type: 'object',
					additionalProperties: false,
					description:
						'Optional result sections and scheduling priority; base prose analysis always runs.',
					properties: {
						includeReadability: {
							type: 'boolean',
							default: true,
							description: 'Include readability scoring. Default true.',
						},
						includeEntities: {
							type: 'boolean',
							default: false,
							description:
								'Include native named-entity extraction or an explicit unavailable result when the native build or model is unavailable. Default false.',
						},
						includeSentiment: {
							type: 'boolean',
							default: false,
							description:
								'Include local lexicon sentiment scores; these are heuristic signals, not model probabilities. Default false.',
						},
						priority: prioritySchema,
					},
				},
			},
			required: ['documentId', 'content'],
		},
		outputSchema: {
			type: 'object',
			properties: {
				jobId: {
					type: 'string',
					description: 'Identifier of the queued job; poll it with get_job_status.',
				},
			},
			required: ['jobId'],
		},
		handler: async (args) => {
			const result = await asyncHandlers.queueDocumentAnalysis(
				args as {
					documentId: string;
					content: string;
					options?: {
						includeReadability?: boolean;
						includeEntities?: boolean;
						includeSentiment?: boolean;
						priority?: number;
					};
				}
			);
			return {
				content: [
					{
						type: 'text',
						text: compact(result),
					},
				],
				structuredContent: result,
			};
		},
	},
	{
		name: 'queue_project_analysis',
		title: 'Queue Project Analysis',
		description:
			'Start a background local analysis of 1–5000 texts you supply and return a jobId ' +
			'immediately. Use this for a whole manuscript or many documents; use ' +
			'queue_document_analysis for one text, or manuscript_style_report_local to compare ' +
			'saved chapters without passing their text. Saved documents are not read, so ' +
			"include each one's text; projectId is only a label for the batch. Texts run one at " +
			'a time unless options sets parallel, which allows up to 5 at once. Input order is ' +
			'kept, and every document gets its own source revision. Poll get_job_status with ' +
			'jobType "analyze_project" for progress and the result, and stop the job with ' +
			'cancel_job. Each call starts a new job.',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		inputSchema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				projectId: {
					type: 'string',
					minLength: 1,
					maxLength: 255,
					description:
						'Label for this batch, chosen by you. It selects nothing: supplied text ' +
						'is not read from or checked against saved documents, and the result ' +
						'identifies the queue project separately.',
				},
				documents: {
					type: 'array',
					minItems: 1,
					maxItems: MAX_ANALYSIS_DOCUMENTS,
					items: {
						type: 'object',
						additionalProperties: false,
						properties: {
							id: analysisDocumentIdSchema,
							content: analysisContentSchema,
						},
						required: ['id', 'content'],
					},
					description:
						'The texts to analyze, 1–5000, each with an id and its plain-text ' +
						'content.',
				},
				options: {
					type: 'object',
					additionalProperties: false,
					description: 'Optional batch execution settings.',
					properties: {
						parallel: {
							type: 'boolean',
							description:
								'Process documents concurrently rather than sequentially. Default false.',
						},
						batchSize: {
							type: 'integer',
							minimum: 1,
							maximum: 5,
							description:
								'Maximum concurrent documents when parallel is true. Default 5. Sequential execution uses one document at a time.',
						},
						priority: prioritySchema,
					},
				},
			},
			required: ['projectId', 'documents'],
		},
		outputSchema: {
			type: 'object',
			properties: {
				jobId: {
					type: 'string',
					description: 'Identifier of the queued batch job; poll it with get_job_status.',
				},
			},
			required: ['jobId'],
		},
		handler: async (args) => {
			const result = await asyncHandlers.queueProjectAnalysis(
				args as {
					projectId: string;
					documents: AnalyzeProjectJob['documents'];
					options?: {
						parallel?: boolean;
						batchSize?: number;
						priority?: number;
					};
				}
			);
			return {
				content: [
					{
						type: 'text',
						text: compact(result),
					},
				],
				structuredContent: result,
			};
		},
	},
	{
		name: 'suggest_improvements',
		title: 'Suggest Improvements',
		description:
			'Get AI ideas for revision, next steps or alternatives, from a prompt alone or ' +
			'about one saved document. Use this for "how could this be better?"; use ' +
			'enhance_content when you want the rewritten text, analyze_document for a ' +
			'structured critique, or check_consistency for contradictions. documentId alone ' +
			'sends no text: with useContext, up to the first 16000 UTF-16 characters of the ' +
			'saved document are sent to the AI provider, and its revision is checked before and ' +
			'after. Returns suggestion text with context coverage and provenance; no document ' +
			'is changed. With async, poll get_job_status with jobType "generate_suggestions"; ' +
			'failed jobs are not retried. Large results use read_result.',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: true,
		},
		inputSchema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				prompt: {
					type: 'string',
					minLength: 1,
					maxLength: MAX_SUGGESTION_PROMPT,
					description:
						'What you want ideas about, e.g. "tighten the opening paragraph". ' +
						'Without useContext, include any text the provider needs to see.',
				},
				documentId: {
					...analysisDocumentIdSchema,
					description:
						'UUID of the saved document to read when useContext is true, from ' +
						'get_structure. On its own it sends no text.',
				},
				useContext: {
					type: 'boolean',
					description:
						'Use the saved document identified by documentId, which is required when true. Default false; no manuscript context is sent when false.',
					default: false,
				},
				async: {
					type: 'boolean',
					description:
						'Run as a background job and return a job id instead of waiting. Default false.',
				},
			},
			required: ['prompt'],
			allOf: [
				{
					if: { properties: { useContext: { const: true } }, required: ['useContext'] },
					then: { required: ['documentId'] },
				},
			],
		},
		outputSchema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				suggestions: {
					type: 'string',
					description:
						'Provider-generated writing suggestions for the requested prompt and admitted context.',
				},
				envelope: ANALYSIS_ENVELOPE_SCHEMA,
				context: {
					description:
						'Whether saved manuscript context was used and the exact excerpt sent to the provider.',
					oneOf: [
						{
							type: 'object',
							additionalProperties: false,
							properties: {
								mode: {
									const: 'none',
									description: 'No saved manuscript context was read or sent.',
								},
							},
							required: ['mode'],
						},
						{
							type: 'object',
							additionalProperties: false,
							properties: {
								mode: {
									const: 'saved-document',
									description:
										'Context came from the saved document revision identified in the envelope.',
								},
								start: {
									const: 0,
									description:
										'Inclusive UTF-16 start offset of the saved excerpt.',
								},
								end: {
									type: 'integer',
									minimum: 0,
									maximum: 16000,
									description:
										'Exclusive UTF-16 end offset of the saved excerpt sent to the provider.',
								},
								sourceCharacters: {
									type: 'integer',
									minimum: 0,
									description:
										'UTF-16 length of the complete saved document text.',
								},
								truncated: {
									type: 'boolean',
									description:
										'Whether the saved document extends beyond the provided excerpt.',
								},
							},
							required: ['mode', 'start', 'end', 'sourceCharacters', 'truncated'],
						},
					],
				},
				jobId: {
					type: 'string',
					description:
						'Identifier of the queued suggestion job; poll with get_job_status.',
				},
				message: {
					type: 'string',
					description: 'Status message confirming that suggestion generation was queued.',
				},
				...RESULT_REFERENCE_SCHEMA.properties,
			},
			oneOf: [
				{ required: ['suggestions', 'envelope', 'context'] },
				{ required: ['jobId', 'message'] },
				{ required: RESULT_REFERENCE_SCHEMA.required },
			],
		},
		handler: async (args, _context, options) => {
			const result = await asyncHandlers.generateSuggestions(
				args as {
					prompt: string;
					documentId?: string;
					useContext?: boolean;
					async?: boolean;
				},
				options
			);
			return payloadResult(result, 'writing-suggestions');
		},
	},
	{
		name: 'analyze_writing_style',
		title: 'Analyze Writing Style',
		description:
			'Describe the style of prose samples you supply: voice, tone, sentence structure, ' +
			'vocabulary, pacing, strengths and improvements. Use this to characterize an ' +
			"author's voice from excerpts; use analyze_document to critique a saved document, " +
			'manuscript_style_report_local to compare chapters, or check_consistency for ' +
			'contradictions. Samples go to the configured provider or client sampling, at most ' +
			'8000 UTF-16 characters in total including separators, so choose short ' +
			'representative passages. Reports exactly how much was analyzed, and fields the ' +
			'provider could not supply are null. Nothing is changed. Large results use ' +
			'read_result.',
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
				samples: {
					type: 'array',
					minItems: 1,
					maxItems: MAX_STYLE_SAMPLES,
					items: { type: 'string', minLength: 1, maxLength: MAX_STYLE_SAMPLE_LENGTH },
					description:
						'One to 64 passages of prose from the same author or voice. Put the ' +
						'most representative first, because text beyond the total limit is not ' +
						'sent.',
				},
			},
			required: ['samples'],
		},
		outputSchema: {
			type: 'object',
			oneOf: [styleResultSchema, RESULT_REFERENCE_SCHEMA],
		},
		handler: async (args) => {
			const result = await asyncHandlers.analyzeWritingStyle(
				args as {
					samples: string[];
				}
			);
			return payloadResult(result, 'writing-style');
		},
	},
	{
		name: 'check_plot_consistency',
		title: 'Check Plot Consistency',
		description:
			'Run the same local continuity check as check_consistency on an explicit list of ' +
			'saved documents, optionally in the background. Prefer check_consistency, which ' +
			'needs no list and also accepts checkTypes and seriesId; use this one for async: ' +
			'true on a long manuscript. Findings quote their evidence, are saved for ' +
			'continuity_findings, and mark what is inferred; no manuscript text is changed. ' +
			'Unknown or duplicate ids are errors. With async, poll get_job_status with jobType ' +
			'"check_consistency" for the same report. Requires an open project.',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		inputSchema: {
			type: 'object',
			properties: {
				documents: {
					type: 'array',
					minItems: 1,
					maxItems: 5000,
					items: {
						type: 'object',
						properties: {
							id: { type: 'string', minLength: 1, maxLength: 128 },
							content: { type: 'string', maxLength: 10000000 },
						},
						required: ['id'],
					},
					description:
						'Saved manuscript documents to check, 1–5000, each as an object with an ' +
						'id. Normally omit content: if given it must equal the saved text ' +
						'exactly, or the call fails.',
				},
				async: {
					type: 'boolean',
					description:
						'Run as a background job and return a job id instead of waiting. Default false.',
				},
			},
			required: ['documents'],
		},
		outputSchema: {
			type: 'object',
			properties: {
				issues: {
					type: 'array',
					description:
						'Canonical continuity findings with quoted evidence and saved revisions.',
					items: continuityFindingSchema,
				},
				coverage: {
					type: 'string',
					description: 'Actual local analysis coverage and limitations.',
				},
				jobId: {
					type: 'string',
					description: 'Identifier of the queued job (present when run asynchronously).',
				},
				message: {
					type: 'string',
					description: 'Human-readable status message.',
				},
			},
		},
		handler: async (args, context, options) => {
			const result = await asyncHandlers.checkPlotConsistency(
				args as {
					documents: Array<{ id: string; content?: string }>;
					async?: boolean;
				},
				requireProject(context).getEditorialServices(),
				options
			);
			return {
				content: [
					{
						type: 'text',
						text: compact(result),
					},
				],
				structuredContent: result as Record<string, unknown>,
			};
		},
	},
	{
		name: 'get_job_status',
		title: 'Get Job Status',
		description:
			'Return the state, progress and, once finished, the result of a background job ' +
			'started by queue_document_analysis, queue_project_analysis, or an async call to ' +
			'suggest_improvements or check_plot_consistency. Pass the jobId with the jobType of ' +
			'the call that started it; two differ from the tool name: suggest_improvements uses ' +
			'"generate_suggestions" and check_plot_consistency uses "check_consistency". Poll ' +
			'until the state is completed, failed, cancelled or interrupted. An unknown id ' +
			'returns the state not_found rather than an error. A large result comes back as a ' +
			'_ref for read_result, and results can expire after an hour, so read them promptly. ' +
			'Use cancel_job to stop a job, or get_queue_stats for counts across jobs. Read-only.',
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		inputSchema: {
			type: 'object',
			properties: {
				jobType: jobTypeSchema,
				jobId: {
					type: 'string',
					description: 'The jobId returned by the call that started the job.',
				},
			},
			required: ['jobType', 'jobId'],
		},
		outputSchema: {
			type: 'object',
			properties: {
				cancellation: {
					type: 'string',
					enum: ['requested', 'stopped', 'result-discarded'],
					description:
						'Requested retains capacity until the underlying operation stops; result-discarded means the noninterruptible work settled after cancellation.',
				},
				state: {
					type: 'string',
					description:
						'Current job state: active, completed, failed, cancelled, interrupted or not_found. A Redis/KeyDB queue also reports waiting or delayed before a job starts.',
				},
				progress: {
					type: 'number',
					description: 'Completion progress of the job.',
				},
				result: {
					description:
						'Completed result, or an opaque _ref for large results. Retrieve _ref with read_result, follow nextOffset, concatenate text, then JSON.parse. Embedded results expire after one hour or earlier at the 100-result/64 MiB capacity limit. Spool references also expire on restart.',
				},
				error: {
					type: 'string',
					description: 'Failure reason when the job failed or was not found.',
				},
			},
			required: ['state', 'progress'],
		},
		handler: async (args) => {
			const status = await asyncHandlers.getJobStatus(
				args as {
					jobType: JobType;
					jobId: string;
				}
			);
			const result = {
				...status,
				...(status.result !== undefined
					? { result: JSON.parse(formatPayload(status.result, 'job-result')) }
					: {}),
			};
			return {
				content: [
					{
						type: 'text',
						text: compact(result),
					},
				],
				structuredContent: result as Record<string, unknown>,
			};
		},
	},
	{
		name: 'cancel_job',
		title: 'Cancel Job',
		description:
			'Request cancellation of a background job, given its jobId and the jobType of the ' +
			'call that started it ("generate_suggestions" for suggest_improvements, ' +
			'"check_consistency" for check_plot_consistency). A job that has not started will ' +
			'not run; one already running finishes internally and its result is discarded. With ' +
			'a Redis/KeyDB queue only waiting or delayed jobs can be cancelled; an active one ' +
			'returns an error. Unknown or foreign jobs return an error. Cancellation is not ' +
			'immediate and cannot be undone: poll get_job_status until cancellation reads ' +
			'stopped or result-discarded. Check get_job_status first if you may still want the ' +
			'result.',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		inputSchema: {
			type: 'object',
			properties: {
				jobType: jobTypeSchema,
				jobId: {
					type: 'string',
					description: 'The jobId returned by the call that started the job.',
				},
			},
			required: ['jobType', 'jobId'],
		},
		handler: async (args) => {
			const result = await asyncHandlers.cancelJob(
				args as {
					jobType: JobType;
					jobId: string;
				}
			);
			return {
				content: [
					{
						type: 'text',
						text: compact(result),
					},
				],
			};
		},
	},
	{
		name: 'get_queue_stats',
		title: 'Inspect Project Queues',
		description:
			"Count the project's waiting, active, completed, failed and delayed background " +
			'jobs, with backend connection details. Use this to diagnose a stalled or ' +
			'disconnected queue; use get_job_status for one job. Reports excluded legacy queues ' +
			'and migration guidance without processing or modifying jobs.',
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		inputSchema: {
			type: 'object',
			properties: {
				jobType: {
					type: 'string',
					description: 'Optional job type to inspect; omit to report all project queues.',
				},
			},
			required: [],
		},
		outputSchema: {
			type: 'object',
			properties: {
				queues: {
					type: 'array',
					description: 'Selected project queue counts.',
					items: { type: 'object' },
				},
				connection: {
					type: 'object',
					description: 'Backend, project scope, and legacy-queue migration notice.',
					properties: {
						type: { type: 'string', description: 'Selected queue backend.' },
						isConnected: {
							type: 'boolean',
							description: 'Whether the selected backend is connected.',
						},
						scopeId: {
							type: 'string',
							description:
								'Opaque identity binding queues to this project and location.',
						},
						legacyQueues: {
							type: 'string',
							enum: ['excluded'],
							description: 'Unscoped legacy queues remain excluded from execution.',
						},
						migrationNotice: {
							type: 'string',
							description: 'Guidance for deliberately requeuing legacy work.',
						},
					},
					required: ['type', 'isConnected', 'legacyQueues', 'migrationNotice'],
				},
			},
			required: ['queues', 'connection'],
		},
		handler: async (args) => {
			const result = await asyncHandlers.getQueueStats(args);
			return {
				structuredContent: result,
				content: [
					{
						type: 'text',
						text: compact(result),
					},
				],
			};
		},
	},
];
