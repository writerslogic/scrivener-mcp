import { CompilationService } from '../services/compilation-service.js';
import type { RTFContent } from '../services/parsers/rtf-handler.js';
import { getAccurateWordCount } from '../utils/text-metrics.js';
import {
	AICompilationService,
	MAX_COMPILATION_AI_SOURCE,
} from '../services/compilation/ai-compiler.js';
import { analysisDigest, analysisEnvelope } from '../services/editorial/analysis-envelope.js';
import type { ExportOptions } from '../types/index.js';
import type { SourceDocument } from '../services/editorial/types.js';
import { validateInput } from '../utils/common.js';
import { compact, formatPayload, payloadResult } from '../core/response-formatter.js';
import { getLogger } from '../core/logger.js';
import type { HandlerResult, ToolDefinition } from './types.js';
import {
	getOptionalObjectArg,
	getOptionalStringArg,
	getPersonalization,
	getStringArg,
	requireProject,
} from './types.js';
import {
	ANALYSIS_ENVELOPE_SCHEMA,
	RESULT_REFERENCE_SCHEMA,
	SHARED_DEFS,
} from './shared-schemas.js';
import { compileSchema, exportSchema } from './validation-schemas.js';

const logger = getLogger('compilation-handlers');

const documentScopeSchema = {
	type: 'array',
	items: { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' },
	minItems: 1,
	maxItems: 5000,
	uniqueItems: true,
};

function documentScope(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (
		!Array.isArray(value) ||
		!value.length ||
		value.length > 5000 ||
		[...value].some((id) => typeof id !== 'string' || !id.trim() || id.length > 128) ||
		new Set(value).size !== value.length
	)
		throw new Error('Document scope requires 1–5000 unique document IDs of 1–128 characters');
	return [...value];
}

const compilationAnalysisSchema = {
	type: 'object',
	additionalProperties: false,
	properties: {
		envelope: ANALYSIS_ENVELOPE_SCHEMA,
		metadata: {
			type: 'object',
			description: 'Compilation format, applied transformations, warnings and timing.',
			additionalProperties: false,
			properties: {
				format: { type: 'string', description: 'Requested compilation format.' },
				wordCount: {
					type: 'integer',
					minimum: 0,
					description: 'Word count of the compiled text.',
				},
				optimizations: {
					type: 'array',
					items: { type: 'string' },
					description: 'Transformations successfully applied to the compiled text.',
				},
				warnings: {
					type: 'array',
					items: { type: 'string' },
					description: 'Unavailable transformations or other compilation limitations.',
				},
				targetAudience: {
					type: 'string',
					description: 'Audience requested for this compilation.',
				},
				compiledAt: {
					type: 'string',
					description: 'ISO 8601 timestamp when compilation completed.',
				},
				processingTime: {
					type: 'number',
					minimum: 0,
					description: 'Elapsed compilation time in milliseconds.',
				},
			},
			required: [
				'format',
				'wordCount',
				'optimizations',
				'warnings',
				'targetAudience',
				'compiledAt',
			],
		},
		quality: {
			type: 'object',
			description:
				'Provider assessment of the bounded compiled excerpt, with explicit unavailable fields.',
			additionalProperties: false,
			properties: {
				score: {
					type: ['number', 'null'],
					minimum: 0,
					maximum: 1,
					description:
						'Provider opinion for the covered excerpt; not a calibrated manuscript-quality measurement.',
				},
				suggestions: {
					type: ['array', 'null'],
					items: { type: 'string' },
					description: 'Validated provider suggestions; null when unavailable.',
				},
				issues: {
					type: ['array', 'null'],
					items: { type: 'string' },
					description: 'Validated provider concerns; null when unavailable.',
				},
				availability: {
					enum: ['available', 'partial', 'unavailable'],
					description:
						'Whether all, some or none of the requested assessment fields were usable.',
				},
				unavailableFields: {
					type: 'array',
					description:
						'Assessment fields for which no usable provider value was returned.',
					items: { enum: ['score', 'suggestions', 'issues'] },
					uniqueItems: true,
				},
				partialFields: {
					type: 'array',
					description:
						'List fields that retained valid entries after rejecting malformed entries.',
					items: { enum: ['suggestions', 'issues'] },
					uniqueItems: true,
				},
				reason: {
					enum: ['provider_failed', 'invalid_response', 'no_text'],
					description:
						'Cause of unavailable or incomplete assessment data, when present.',
				},
				coverage: {
					type: 'object',
					description:
						'Exact compiled-text revision and UTF-16 excerpt bounds used for assessment.',
					additionalProperties: false,
					properties: {
						start: {
							const: 0,
							description: 'Inclusive UTF-16 start offset of the assessed excerpt.',
						},
						end: {
							type: 'integer',
							minimum: 0,
							maximum: 4000,
							description: 'Exclusive UTF-16 end offset of the assessed excerpt.',
						},
						sourceCharacters: {
							type: 'integer',
							minimum: 0,
							description: 'UTF-16 length of the complete compiled text.',
						},
						sourceRevision: {
							type: 'string',
							description:
								'SHA-256 of the complete compiled plain text assessed, including any provider revisions.',
							pattern: '^[a-f0-9]{64}$',
						},
						truncated: {
							type: 'boolean',
							description:
								'Whether the assessed excerpt omits a suffix of the compiled text.',
						},
					},
					required: ['start', 'end', 'sourceCharacters', 'sourceRevision', 'truncated'],
				},
			},
			required: [
				'score',
				'suggestions',
				'issues',
				'availability',
				'unavailableFields',
				'partialFields',
				'coverage',
			],
		},
	},
	required: ['metadata', 'quality', 'envelope'],
};

function formatCompileResult(
	text: string,
	sectionCount: number,
	format: string,
	analysis?: Record<string, unknown>
): HandlerResult {
	const charCount = text.length;
	const wordCount = getAccurateWordCount(text);
	const ai = analysis ? JSON.parse(formatPayload(analysis, 'compiled-analysis')) : undefined;
	const analysisContent = ai ? [{ type: 'text', text: compact({ ai }) }] : [];

	if (charCount <= 4000) {
		return {
			content: [{ type: 'text', text }, ...analysisContent],
			structuredContent: {
				...(ai ? { ai } : {}),
				format,
				text,
				wordCount,
				charCount,
				sections: sectionCount,
			},
		};
	}

	const spooled = formatPayload({ compiledText: text }, 'compiled');
	const ref = JSON.parse(spooled);
	return {
		content: [
			{
				type: 'text',
				text: JSON.stringify({
					wordCount,
					charCount,
					sections: sectionCount,
					resultId: ref._ref,
					hint: ref._hint,
				}),
			},
			...analysisContent,
		],
		structuredContent: {
			...(ai ? { ai } : {}),
			format,
			resultId: ref._ref,
			hint: ref._hint,
			wordCount,
			charCount,
			sections: sectionCount,
		},
	};
}

export const compileDocumentsHandler: ToolDefinition = {
	name: 'compile_documents',
	title: 'Compile Documents',
	description:
		"Join the project's documents into one text and return it. format is text (default), " +
		'markdown or html. "standard" mode joins text documents in binder order with separator ' +
		'between them, taking the whole active binder, Research included, unless you set a ' +
		'scope. "structured" compiles the Draft folder with the binder hierarchy as headings, ' +
		'leaving out documents excluded from compile unless includeExcluded is true; ' +
		'sceneSeparator, includeTitles and compileFormatId shape only this mode. "intelligent" ' +
		'has the AI provider adapt the text to targetOptimization. Set the scope with ' +
		'rootFolderId or an ordered documentIds list, not both; structured mode accepts only ' +
		'rootFolderId. An empty scope is an error. Intelligent mode rewrites sources up to ' +
		'12000 UTF-16 characters, and otherwise returns the original with warnings; its quality ' +
		'assessment covers at most 4000 characters, and it fails if a source changes meanwhile. ' +
		'Long results include a resultId for read_result. Nothing is written to disk: use ' +
		'export_project for a DOCX, EPUB or PDF file, or generate_marketing_materials for a ' +
		'synopsis or query letter. Requires an open project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: true,
	},
	inputSchema: {
		type: 'object',
		properties: {
			mode: {
				type: 'string',
				enum: ['standard', 'structured', 'intelligent'],
				description:
					'"standard" (default) joins documents in order; "structured" compiles the Draft/' +
					'Manuscript folder (like Scrivener) with the binder hierarchy as headings and a ' +
					'scene separator between documents, honoring each document\'s "Include in Compile" ' +
					'flag — deterministic, no AI; "intelligent" applies AI optimization toward ' +
					'targetOptimization.',
			},
			format: {
				type: 'string',
				enum: ['text', 'markdown', 'html'],
				description: 'Output format of the compiled manuscript. Default "text".',
			},
			rootFolderId: {
				...SHARED_DEFS.folderId,
				description:
					'Compile only the documents under this binder folder. Cannot be combined ' +
					'with documentIds. When omitted, structured mode uses the Draft folder and ' +
					'the other modes use every active text document.',
			},
			documentIds: {
				...documentScopeSchema,
				description:
					'Compile exactly these text documents, in this order. Cannot be combined ' +
					'with rootFolderId, and not accepted in structured mode.',
			},
			targetOptimization: {
				type: 'string',
				enum: [
					'agent',
					'submission',
					'pitch_packet',
					'synopsis',
					'query_letter',
					'general',
				],
				description:
					'For mode "intelligent": what to optimize the compiled output for. Default "general".',
			},
			includeSynopsis: {
				type: 'boolean',
				description:
					"Include each document's synopsis in the output. Default false. Ignored by " +
					'structured mode.',
			},
			includeNotes: {
				type: 'boolean',
				description:
					"Include each document's notes in the output. Default false. Ignored by " +
					'structured mode.',
			},
			separator: {
				type: 'string',
				description:
					'Text inserted between documents in the standard-mode fallback. Default "\\n\\n---\\n\\n".',
			},
			sceneSeparator: {
				type: 'string',
				description:
					'For mode "structured": text placed between consecutive sibling documents ' +
					'(e.g. "#" or "* * *"). Default empty (a blank line).',
			},
			includeTitles: {
				type: 'boolean',
				description:
					'For mode "structured": emit each document title as a heading. Default true.',
			},
			includeExcluded: {
				type: 'boolean',
				description:
					'For mode "structured": include documents whose "Include in Compile" flag is off. ' +
					'Default false (excluded documents are omitted, matching Scrivener).',
			},
			compileFormatId: {
				type: 'string',
				description:
					'For mode "structured": id of a compile format from get_compile_settings. When given, ' +
					"sections whose resolved Section Type maps to one of that format's recognized standard " +
					"layouts (title visibility, chapter auto-numbering, page breaks) use that layout's " +
					'behavior instead of includeTitles/sceneSeparator. Custom or unrecognized layouts fall ' +
					'back to the generic behavior — this is best-effort, not full Scrivener compile fidelity.',
			},
		},
	},
	outputSchema: {
		type: 'object',
		properties: {
			ai: {
				description:
					'Compilation analysis with saved-source provenance, or a read_result reference to that analysis.',
				oneOf: [compilationAnalysisSchema, RESULT_REFERENCE_SCHEMA],
			},
			format: {
				type: 'string',
				description: 'Format the manuscript was compiled to (text, markdown, or html).',
			},
			text: {
				type: 'string',
				description:
					'The compiled manuscript text. Present for small results; large results spool to a file instead.',
			},
			resultId: {
				type: 'string',
				description:
					'Opaque large-result identifier for read_result; no filesystem access is needed.',
			},
			hint: {
				type: 'string',
				description: 'How to retrieve the complete result and its retention limit.',
			},
			wordCount: {
				type: 'number',
				description: 'Word count of the compiled manuscript.',
			},
			charCount: {
				type: 'number',
				description: 'Character count of the compiled manuscript.',
			},
			sections: {
				type: 'number',
				description: 'Number of documents compiled into the manuscript.',
			},
		},
		required: ['format', 'wordCount', 'charCount', 'sections'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		validateInput(args, compileSchema);

		const mode = getOptionalStringArg(args, 'mode') || 'standard';
		const format =
			(getOptionalStringArg(args, 'format') as 'text' | 'markdown' | 'html') || 'text';
		const includeSynopsis = (args.includeSynopsis as boolean) || false;
		const includeNotes = (args.includeNotes as boolean) || false;
		const explicitIds = documentScope(args.documentIds);
		if (!['standard', 'structured', 'intelligent'].includes(mode))
			throw new Error('Unsupported compilation mode');
		if (!['text', 'markdown', 'html'].includes(format))
			throw new Error('Unsupported compilation format');

		// Resolve the set of documents to compile.
		const toEntry = (doc: {
			id: string;
			title?: string;
			synopsis?: string;
			notes?: string;
		}) => ({
			id: doc.id,
			title: doc.title || '',
			synopsis: doc.synopsis,
			notes: doc.notes,
		});
		const rootFolderId = getOptionalStringArg(args, 'rootFolderId');
		if (rootFolderId && explicitIds?.length)
			throw new Error('Choose documentIds or rootFolderId, not both');
		const readScope = async () => {
			if (explicitIds) {
				const byId = new Map((await project.getAllDocuments()).map((d) => [d.id, d]));
				if (explicitIds.some((id) => byId.get(id)?.type !== 'Text'))
					throw new Error(
						'Compilation scope contains duplicate, missing or non-text document IDs'
					);
				return explicitIds.map((id) => toEntry(byId.get(id)!));
			} else if (rootFolderId) {
				return (await project.getDocumentsUnderFolder(rootFolderId))
					.filter((doc) => doc.type === 'Text')
					.map(toEntry);
			} else {
				return (await project.getAllDocuments())
					.filter((doc) => doc.type === 'Text')
					.map(toEntry);
			}
		};
		const documentsToCompile = await readScope();

		// A filter that matches nothing is an error, not an empty success: an empty
		// manuscript previously masked bugs where the documents were never found.
		if (documentsToCompile.length === 0) {
			const scope = explicitIds?.length
				? `document ids ${explicitIds.join(', ')}`
				: rootFolderId
					? `folder ${rootFolderId}`
					: 'this project';
			throw new Error(
				`No documents to compile for ${scope}. Check the id(s) with get_structure, or confirm the folder contains text documents.`
			);
		}

		// Structured mode: deterministic, binder-hierarchy-aware compile with no AI.
		if (mode === 'structured') {
			if (explicitIds?.length)
				throw new Error(
					'Structured compilation supports rootFolderId or the manuscript; use standard mode for explicit documentIds'
				);
			const { text, documentCount } = await project.compileStructured({
				rootFolderId,
				outputFormat: format,
				sceneSeparator: getOptionalStringArg(args, 'sceneSeparator') ?? '',
				includeTitles: (args.includeTitles as boolean) ?? true,
				includeExcluded: (args.includeExcluded as boolean) ?? false,
				compileFormatId: getOptionalStringArg(args, 'compileFormatId'),
			});
			return formatCompileResult(text, documentCount, format);
		}

		const source = mode === 'intelligent' ? project.getEditorialServices().source : undefined;
		const sourceRevisions: Array<{ documentId: string; revision: string }> = [];
		const hydrated: Array<{ id: string; content: RTFContent; title: string }> = [];
		for (const document of documentsToCompile) {
			const saved = source
				? await project.readDocumentFormattedVersion(document.id)
				: undefined;
			const content = saved?.content ?? (await project.readDocumentFormatted(document.id));
			if (saved) sourceRevisions.push({ documentId: document.id, revision: saved.revision });
			hydrated.push({
				...document,
				content: {
					...content,
					metadata: {
						...content.metadata,
						synopsis: document.synopsis,
						notes: document.notes,
					},
				},
			});
		}
		// Intelligent mode: AI-optimized compilation toward a target.
		if (mode === 'intelligent') {
			const targetOptimization =
				getOptionalStringArg(args, 'targetOptimization') || 'general';
			const targetMap: Record<string, string | undefined> = {
				agent: 'agent-query',
				query_letter: 'agent-query',
				submission: 'submission',
				pitch_packet: 'pitch-packet',
				synopsis: 'synopsis',
				general: undefined,
			};
			const target = targetMap[targetOptimization];
			if (!Object.prototype.hasOwnProperty.call(targetMap, targetOptimization))
				throw new Error('Unsupported compilation target');
			try {
				const aiCompiler = new AICompilationService();
				await aiCompiler.initialize();
				const preferenceDirective = await getPersonalization(context).buildDirective();

				const compiled = await aiCompiler.compileWithAI(hydrated, {
					outputFormat: format,
					includeSynopsis,
					includeNotes,
					target: target as
						| 'agent-query'
						| 'submission'
						| 'beta-readers'
						| 'publication'
						| 'pitch-packet'
						| 'synopsis',
					enhanceContent: true,
					optimizeForTarget: !!target,
					preferenceDirective,
				});

				const text =
					typeof compiled.content === 'string'
						? compiled.content
						: JSON.stringify(compiled.content);
				for (const saved of sourceRevisions)
					if ((await source!.read(saved.documentId)).revision !== saved.revision)
						throw new Error('Saved source changed during intelligent compilation');
				if (analysisDigest(documentsToCompile) !== analysisDigest(await readScope()))
					throw new Error('Saved binder metadata changed during intelligent compilation');
				const envelope = analysisEnvelope(
					source!.projectId,
					'manuscript',
					sourceRevisions,
					{},
					'provider',
					{
						operation: 'compile_documents',
						format,
						targetOptimization,
						includeSynopsis,
						includeNotes,
						metadata: documentsToCompile,
					}
				);
				envelope.policy.revisionChecked = true;
				return formatCompileResult(text, documentsToCompile.length, format, {
					metadata: compiled.metadata,
					quality: compiled.quality,
					envelope,
				});
			} catch {
				logger.error('Intelligent compilation failed or its saved source changed');
				return {
					isError: true,
					content: [
						{
							type: 'text',
							text: 'Intelligent compilation failed or its saved source changed. Retry with the current source or use standard mode.',
						},
					],
				};
			}
		}

		const compiled = await new CompilationService().compileDocuments(hydrated, {
			outputFormat: format,
			separator: getOptionalStringArg(args, 'separator') ?? '\n\n---\n\n',
			includeSynopsis,
			includeNotes,
		});
		return formatCompileResult(
			typeof compiled === 'string' ? compiled : JSON.stringify(compiled),
			hydrated.length,
			format
		);
	},
};

export const exportProjectHandler: ToolDefinition = {
	name: 'export_project',
	title: 'Export Project To File',
	description:
		'Export the whole project to a publishing or interchange format. Markdown, HTML and ' +
		'JSON cover the full active binder (including Research and drafts excluded from ' +
		'compile) and are returned inline; DOCX (agent or editor submission), EPUB (e-readers) ' +
		'and PDF (print or review) are written to a file, replacing an existing export at that ' +
		'path, and the path is returned. Use export_manuscript for a preset submission, ' +
		'beta-reader or ebook layout with a preflight check, or compile_documents for the text ' +
		'in the response. Requires an open project.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: true,
	},
	inputSchema: {
		type: 'object',
		properties: {
			format: {
				type: 'string',
				enum: ['markdown', 'html', 'json', 'docx', 'epub', 'pdf'],
				description:
					'Target file format. Text formats (markdown, html, json) return their content ' +
					'inline; binary formats (docx, epub, pdf) are written to a file and return its path.',
			},
			outputPath: {
				type: 'string',
				description:
					'Absolute or working-directory-relative output path. Existing ordinary exports are replaced. Omit to use ' +
					'.scrivener-mcp/exports inside the project, named after its title. ' +
					'Required in effect only if you want a specific location for docx/epub/pdf.',
			},
			options: {
				type: 'object',
				description:
					'Export options. Binary exports require allowWarnings: true to acknowledge reported unsupported constructs.',
				properties: {
					allowWarnings: { type: 'boolean', default: false },
					language: {
						type: 'string',
						maxLength: 255,
						description:
							'Unicode BCP47 publication language; defaults to und (undetermined).',
					},
					documentLanguages: {
						type: 'object',
						maxProperties: 10000,
						additionalProperties: { type: 'string', maxLength: 255 },
						description: 'Document UUID to language overrides.',
					},
					includeAnnotations: { type: 'boolean', default: false },
				},
			},
		},
		required: ['format'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			format: {
				type: 'string',
				description:
					'Format the project was exported to (markdown, html, json, docx, epub, or pdf).',
			},
			content: {
				type: 'string',
				description: 'The exported document content (text formats only).',
			},
			path: {
				type: 'string',
				description: 'Path of the written file (binary formats: docx, epub, pdf).',
			},
			bytes: {
				type: 'number',
				description: 'Size of the written file in bytes (binary formats only).',
			},
			metadata: {
				type: 'object',
				description:
					'Export metadata: exportDate, format, and documentCount (number of documents exported).',
			},
		},
		required: ['format', 'metadata'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		validateInput(args, exportSchema);

		// Export project
		const format = getStringArg(args, 'format');
		const outputPath = getOptionalStringArg(args, 'outputPath');
		const options = getOptionalObjectArg(args, 'options') as Partial<ExportOptions> | undefined;

		const result = (await project.exportProject(
			format,
			outputPath,
			options as Partial<ExportOptions> | undefined
		)) as {
			format: string;
			content?: string;
			path?: string;
			bytes?: number;
			metadata: Record<string, unknown>;
		};

		return {
			content: [
				{
					type: 'text',
					text: compact(result),
				},
			],
			structuredContent: {
				format: result.format,
				...(result.content !== undefined ? { content: result.content } : {}),
				...(result.path !== undefined ? { path: result.path } : {}),
				...(result.bytes !== undefined ? { bytes: result.bytes } : {}),
				metadata: result.metadata,
			},
		};
	},
};

export const getStatisticsHandler: ToolDefinition = {
	name: 'get_statistics',
	title: 'Get Project Statistics',
	description:
		'Return totals for the whole binder: words, characters, documents and folders, average ' +
		'length, longest and shortest documents, and counts by type, status and label, plus ' +
		'title and author. Research is included and trashed items are only counted separately, ' +
		'so use get_manuscript_briefing for progress on the manuscript itself. Use ' +
		'read_document with a limit for the word count of one document, or get_document_info ' +
		'for its metadata. Reads every document, so it can take longer on a large project. ' +
		'Read-only. Requires an open project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {},
	},
	outputSchema: {
		type: 'object',
		properties: {
			totalDocuments: {
				type: 'number',
				description: 'Total number of items in the project.',
			},
			totalFolders: { type: 'number', description: 'Number of folder items.' },
			totalWords: { type: 'number', description: 'Total word count across all documents.' },
			totalCharacters: {
				type: 'number',
				description: 'Total character count across all documents.',
			},
			draftDocuments: { type: 'number', description: 'Number of documents in the Draft.' },
			researchDocuments: {
				type: 'number',
				description: 'Number of documents in Research.',
			},
			trashedDocuments: { type: 'number', description: 'Number of trashed documents.' },
			metadata: { type: 'object', description: 'Project metadata.' },
			documentsByType: {
				type: 'object',
				description: 'Count of documents keyed by type.',
			},
			documentsByStatus: {
				type: 'object',
				description: 'Count of documents keyed by status.',
			},
			documentsByLabel: {
				type: 'object',
				description: 'Count of documents keyed by label.',
			},
			averageDocumentLength: {
				type: 'number',
				description: 'Average word count per text document.',
			},
			longestDocument: {
				type: ['object', 'null'],
				description: 'The longest document, or null if none.',
			},
			shortestDocument: {
				type: ['object', 'null'],
				description: 'The shortest document, or null if none.',
			},
			recentlyModified: {
				type: 'array',
				description: 'Recently modified documents.',
			},
			title: { type: 'string', description: 'Project title (defaults to "Untitled").' },
			author: { type: 'string', description: 'Project author, if set.' },
			lastModified: {
				type: 'string',
				description: 'ISO timestamp of when these statistics were generated.',
			},
		},
		required: [
			'totalDocuments',
			'totalFolders',
			'totalWords',
			'totalCharacters',
			'draftDocuments',
			'researchDocuments',
			'trashedDocuments',
			'metadata',
			'documentsByType',
			'documentsByStatus',
			'documentsByLabel',
			'averageDocumentLength',
			'recentlyModified',
			'title',
			'lastModified',
		],
	},
	handler: async (_args, context): Promise<HandlerResult> => {
		const project = requireProject(context);

		const metadata = await project.getProjectMetadata();
		const stats = await project.getStatistics();

		const fullStats = {
			...stats,
			title: metadata.title || 'Untitled',
			author: metadata.author,
			lastModified: new Date().toISOString(),
		};

		return {
			content: [
				{
					type: 'text',
					text: compact(fullStats),
				},
			],
			structuredContent: { ...fullStats },
		};
	},
};

export const generateMarketingMaterialsHandler: ToolDefinition = {
	name: 'generate_marketing_materials',
	title: 'Generate Marketing Materials',
	description:
		'Draft the materialType you choose (synopsis, query letter, pitch packet, elevator ' +
		'pitch or book blurb) from the manuscript and return the text, written for ' +
		'targetAudience if given. Reads the Draft folder, or only documentIds. The complete ' +
		'source, including separators, must fit 12000 UTF-16 characters: empty or larger scopes ' +
		'fail before anything is generated, so for a full novel pass a few key chapters or an ' +
		'outline document. length is short (about 500 words), medium (about 1000, the default) ' +
		'or long (about 2000). Needs an AI provider, which receives that text. Each call ' +
		'produces a new version and saves nothing. Rejected if a source changes during ' +
		'generation. Large results use read_result. Use compile_documents for the manuscript ' +
		'text itself, or generate_content for other prose. Requires an open project.',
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
			materialType: {
				type: 'string',
				enum: ['synopsis', 'query_letter', 'pitch_packet', 'elevator_pitch', 'book_blurb'],
				description: 'Which marketing artifact to generate.',
			},
			length: {
				type: 'string',
				enum: ['short', 'medium', 'long'],
				description:
					'Target length: short (about 500 words), medium (about 1000, the default) ' +
					'or long (about 2000).',
			},
			targetAudience: {
				type: 'string',
				maxLength: 2000,
				description:
					'Intended readers or market, e.g. "YA fantasy readers" or "literary ' +
					'agents". Omit for a general audience.',
			},
			documentIds: {
				...documentScopeSchema,
				description:
					'Text documents to use as the source, in this order. Omit for the whole ' +
					'Draft folder; set it when the draft exceeds the 12000-character limit.',
			},
		},
		required: ['materialType'],
	},
	outputSchema: {
		type: 'object',
		oneOf: [
			{
				type: 'object',
				additionalProperties: false,
				properties: {
					content: {
						type: 'string',
						description: 'Generated marketing text for the requested artifact.',
					},
					materialType: {
						description:
							'Marketing artifact generated from the selected saved documents.',
						enum: [
							'synopsis',
							'query_letter',
							'pitch_packet',
							'elevator_pitch',
							'book_blurb',
						],
					},
					processingTime: {
						type: 'number',
						minimum: 0,
						description: 'Elapsed marketing generation time in milliseconds.',
					},
					coverage: {
						type: 'object',
						description:
							'Extent of the complete saved manuscript selection used for generation.',
						additionalProperties: false,
						properties: {
							sourceCharacters: {
								type: 'integer',
								description:
									'UTF-16 source length, including separators between selected documents.',
								minimum: 1,
								maximum: MAX_COMPILATION_AI_SOURCE,
							},
							truncated: {
								const: false,
								description:
									'Always false: oversized source selections fail before provider generation.',
							},
						},
						required: ['sourceCharacters', 'truncated'],
					},
					envelope: ANALYSIS_ENVELOPE_SCHEMA,
				},
				required: ['content', 'materialType', 'processingTime', 'coverage', 'envelope'],
			},
			RESULT_REFERENCE_SCHEMA,
		],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const materialType = getStringArg(args, 'materialType');
		const lengthStr = args.length ?? 'medium';
		if (
			!['synopsis', 'query_letter', 'pitch_packet', 'elevator_pitch', 'book_blurb'].includes(
				materialType
			)
		)
			throw new Error('Unsupported marketing material type');
		if (typeof lengthStr !== 'string' || !['short', 'medium', 'long'].includes(lengthStr))
			throw new Error('Marketing length must be short, medium or long');
		const length = lengthStr === 'short' ? 500 : lengthStr === 'long' ? 2000 : 1000;
		const targetAudience = args.targetAudience;
		if (
			targetAudience !== undefined &&
			(typeof targetAudience !== 'string' || targetAudience.length > 2000)
		)
			throw new Error('Target audience must contain at most 2000 characters');
		if (
			Object.keys(args).some(
				(key) => !['materialType', 'length', 'targetAudience', 'documentIds'].includes(key)
			)
		)
			throw new Error('Unsupported marketing argument');
		const ids = documentScope(args.documentIds);
		const source = project.getEditorialServices().source;
		const saved: SourceDocument[] = [];
		if (ids) {
			for (const id of ids) saved.push(await source.read(id));
		} else saved.push(...(await source.list()));
		let sourceCharacters = 0;
		for (const document of saved) {
			sourceCharacters += (sourceCharacters ? 2 : 0) + document.text.length;
			if (sourceCharacters > MAX_COMPILATION_AI_SOURCE)
				throw new Error(
					'Marketing source exceeds 12000 UTF-16 characters; select a smaller documentIds scope'
				);
		}
		if (!saved.some((document) => document.text.trim()))
			throw new Error('Marketing generation requires nonempty saved text');

		try {
			const aiCompiler = new AICompilationService();
			await aiCompiler.initialize();
			const preferenceDirective = await getPersonalization(context).buildDirective();
			const result = await aiCompiler.generateMarketingMaterials(
				saved.map((document) => ({
					id: document.documentId,
					title: document.title,
					content: document.text,
				})),
				{
					materialType,
					length,
					targetAudience,
					preferenceDirective,
				}
			);
			const revisions = (documents: SourceDocument[]) =>
				documents.map(({ documentId, revision }) => ({ documentId, revision }));
			if (ids) {
				for (const document of saved)
					if ((await source.read(document.documentId)).revision !== document.revision)
						throw new Error('Saved source changed during marketing generation');
			} else if (
				analysisDigest(revisions(saved)) !== analysisDigest(revisions(await source.list()))
			)
				throw new Error('Saved manuscript changed during marketing generation');
			const envelope = analysisEnvelope(
				source.projectId,
				'manuscript',
				saved,
				{},
				'provider',
				{
					operation: 'generate_marketing_materials',
					materialType,
					length,
					targetAudience,
				}
			);
			envelope.policy.revisionChecked = true;
			return payloadResult(
				{
					content: result.content,
					processingTime: result.processingTime,
					materialType,
					coverage: { sourceCharacters: result.sourceCharacters, truncated: false },
					envelope,
				},
				'marketing'
			);
		} catch {
			logger.error('Marketing generation failed or its saved source changed');
			return {
				isError: true,
				content: [
					{
						type: 'text',
						text: 'Marketing generation failed or its saved source changed. Retry with the current source and an available provider.',
					},
				],
			};
		}
	},
};

export const buildVectorStoreHandler: ToolDefinition = {
	name: 'build_vector_store',
	description: 'Refresh the active project local passage search index',
	inputSchema: {
		type: 'object',
		properties: {},
	},
	handler: async (_args, context): Promise<HandlerResult> => {
		const project = requireProject(context);

		try {
			const indexed = await project.getEditorialServices().search.refresh();

			return {
				content: [
					{
						type: 'text',
						text: compact({
							vectorIndexed: true,
							documentsIndexed: indexed.documents,
							passagesIndexed: indexed.passages,
							status: 'indexed',
						}),
					},
				],
			};
		} catch (error) {
			logger.error('Vector store build failed', { error: (error as Error).message });
			return {
				content: [
					{
						type: 'text',
						text: 'Search index refresh failed; details are in the server logs.',
					},
				],
			};
		}
	},
};

export const compilationHandlers = [
	compileDocumentsHandler,
	exportProjectHandler,
	getStatisticsHandler,
	generateMarketingMaterialsHandler,
	buildVectorStoreHandler,
];
