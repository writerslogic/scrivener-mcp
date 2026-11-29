import { validateInput } from '../utils/common.js';
import type { HandlerResult, ToolDefinition } from './types.js';
import {
	getOptionalBooleanArg,
	getOptionalNumberArg,
	getOptionalArrayArg,
	getOptionalStringArg,
	getStringArg,
	requireProject,
} from './types.js';

import { compact } from '../core/response-formatter.js';
import { SHARED_DEFS } from './shared-schemas.js';
import {
	documentDetailsSchema,
	moveDocumentSchema,
	searchContentSchema,
} from './validation-schemas.js';

export const searchContentHandler: ToolDefinition = {
	name: 'search',
	title: 'Search Documents',
	description:
		'Search the open project and return matching documents with literal excerpts. By ' +
		'default performs literal full-text search across the active binder, including research and excluded drafts; set field to ' +
		'"title" for a fast case-insensitive title lookup, or scope to "trash" to search only trashed ' +
		'documents. For meaning-based "find passages about X" queries use semantic_search; to find ' +
		'every occurrence of a specific name or term use find_mentions. Requires an open project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			query: SHARED_DEFS.query,
			field: {
				type: 'string',
				enum: ['content', 'title'],
				description:
					'"content" (default) searches document body text; "title" matches document titles ' +
					'only (fast, case-insensitive substring).',
			},
			scope: {
				type: 'string',
				enum: ['active', 'trash'],
				description:
					'"active" (default) searches the live binder; "trash" searches only trashed documents.',
			},
			caseSensitive: {
				type: 'boolean',
				description: 'Match case exactly. Default false. Applies to content search.',
			},
			regex: {
				type: 'boolean',
				description:
					'Treat the query as a regular expression. Default false. Content search only.',
			},
			searchIn: {
				type: 'array',
				items: { type: 'string' },
				description:
					'Additional metadata fields to include in content search, e.g. "synopsis", "notes".',
			},
		},
		required: ['query'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			results: {
				type: 'array',
				description:
					'Matching documents. Field set varies by search mode: content/semantic ' +
					'searches return id/title/snippet/score; title search returns id/title/type/path; ' +
					'trash search returns documentId/title/matches.',
				items: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'Document id.' },
						documentId: {
							type: 'string',
							description: 'Document id (trash-scope results).',
						},
						title: { type: 'string', description: 'Document title.' },
						type: {
							type: 'string',
							description: 'Binder item type (title-field results).',
						},
						path: {
							type: 'string',
							description: 'Binder path (title-field results).',
						},
						snippet: {
							type: 'string',
							description: 'Relevance snippet (content/semantic results).',
						},
						score: {
							type: ['number', 'null'],
							description: 'Relevance score, or null when unranked.',
						},
						matches: {
							type: 'array',
							description: 'Matched excerpts (trash-scope results).',
							items: { type: 'string' },
						},
					},
				},
			},
		},
		required: ['results'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		validateInput(args, searchContentSchema);

		const query = getStringArg(args, 'query');
		const caseSensitive = getOptionalBooleanArg(args, 'caseSensitive') || false;
		const regex = getOptionalBooleanArg(args, 'regex') || false;
		const includeTrash = getOptionalBooleanArg(args, 'includeTrash') || false;
		const searchIn = getOptionalArrayArg<string>(args, 'searchIn');
		const field = getOptionalStringArg(args, 'field') || 'content';
		const scope = getOptionalStringArg(args, 'scope') || 'active';

		// Trash scope: search only trashed documents.
		if (scope === 'trash') {
			const trashResults = await project.searchTrash(query, { caseSensitive, regex });
			return {
				content: [
					{
						type: 'text',
						text: `Found ${trashResults.length} matches in trash\n${compact(trashResults)}`,
					},
				],
				structuredContent: { results: trashResults },
			};
		}

		// Title field: fast case-insensitive title lookup.
		if (field === 'title') {
			const documents = await project.getAllDocuments();
			const patternLower = query.toLowerCase();
			const matches = documents
				.filter((doc) => doc.title?.toLowerCase().includes(patternLower))
				.slice(0, 20)
				.map((doc) => ({ id: doc.id, title: doc.title, type: doc.type, path: doc.path }));
			return {
				content: [
					{
						type: 'text',
						text: `Found ${matches.length} document(s) with title matching "${query}"\n${JSON.stringify(matches, null, 2)}`,
					},
				],
				structuredContent: { results: matches },
			};
		}

		const found = await project.searchContent(query, {
			caseSensitive,
			regex,
			includeTrash,
			searchMetadata: searchIn?.includes('synopsis') || searchIn?.includes('notes'),
		});
		const results = found.map((match) => ({
			id: match.documentId,
			title: match.title,
			snippet: match.matches.join('\n'),
			score: null,
		}));
		return {
			content: [{ type: 'text', text: JSON.stringify({ results, searchType: 'keyword' }) }],
			structuredContent: { results, searchType: 'keyword' },
		};
	},
};

export const listTrashHandler: ToolDefinition = {
	name: 'list_trash',
	title: 'List Trash',
	description:
		'List all documents currently in the project trash, with their ids and titles. Use this to ' +
		'see what can be brought back with restore_document, or to confirm a delete_document call. ' +
		'Requires an open project. Takes no parameters.',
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
			items: {
				type: 'array',
				description: 'Documents currently in the project trash, in binder order.',
				items: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'Document id.' },
						title: { type: 'string', description: 'Document title.' },
						type: {
							type: 'string',
							description: 'Binder item type (Text, Folder, or Other).',
						},
						path: { type: 'string', description: 'Binder path of the item.' },
						wordCount: { type: 'number', description: 'Word count, when known.' },
					},
				},
			},
		},
		required: ['items'],
	},
	handler: async (_args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const trashItems = await project.getTrashDocuments();

		return {
			content: [
				{
					type: 'text',
					text: `${trashItems.length} items in trash\n${compact(trashItems)}`,
				},
			],
			structuredContent: { items: trashItems },
		};
	},
};

export const recoverDocumentHandler: ToolDefinition = {
	name: 'restore_document',
	title: 'Restore Document From Trash',
	description:
		'Restore a trashed document back into the binder, optionally into a specific target folder ' +
		'(otherwise it returns to a default location). Use list_trash to find the document id first. ' +
		'This is the inverse of delete_document. Requires an open project and a valid document id.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			documentId: SHARED_DEFS.docId,
			targetFolderId: {
				...SHARED_DEFS.folderId,
				description:
					'Optional id of the folder to restore into. Omit to restore to a default location.',
			},
			force: SHARED_DEFS.force,
			dryRun: SHARED_DEFS.dryRun,
			expectedRevision: SHARED_DEFS.binderRevision,
		},
		required: ['documentId'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		validateInput(args, moveDocumentSchema);

		const documentId = getStringArg(args, 'documentId');
		const targetFolderId = getOptionalStringArg(args, 'targetFolderId');
		const result = await project.recoverFromTrash(documentId, targetFolderId, {
			force: getOptionalBooleanArg(args, 'force') ?? false,
			dryRun: getOptionalBooleanArg(args, 'dryRun'),
			expectedRevision: getOptionalStringArg(args, 'expectedRevision'),
		});

		return {
			content: [
				{
					type: 'text',
					text: result?.dryRun
						? `Validated restore preview: ${JSON.stringify(result)}`
						: 'Document recovered from trash',
				},
			],
		};
	},
};

export const getAnnotationsHandler: ToolDefinition = {
	name: 'read_annotations',
	title: 'Read Document Annotations',
	description:
		'Return the inline comments and footnotes attached to a document, grouped by type. Use this ' +
		'to review editorial notes and references without reading the full body; use read_document ' +
		'for the prose itself. Requires an open project and a valid document id.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			documentId: SHARED_DEFS.docId,
			includeComments: {
				type: 'boolean',
				description: 'Include inline comments. Default true.',
			},
			includeFootnotes: {
				type: 'boolean',
				description: 'Include footnotes. Default true.',
			},
		},
		required: ['documentId'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			comments: {
				type: 'array',
				description:
					'Inline comments as [key, value] pairs, where key identifies the comment ' +
					'and value is its text.',
				items: {
					type: 'array',
					items: { type: 'string' },
				},
			},
			footnotes: {
				type: 'array',
				description:
					'Footnotes as [key, value] pairs, where key identifies the footnote ' +
					'and value is its text.',
				items: {
					type: 'array',
					items: { type: 'string' },
				},
			},
		},
		required: ['comments', 'footnotes'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		validateInput(args, documentDetailsSchema);

		const documentId = getStringArg(args, 'documentId');
		const annotations = await project.getDocumentAnnotations(documentId);
		const formattedAnnotations = {
			comments: Array.from(annotations.entries()).filter(([k]) => k.startsWith('comment')),
			footnotes: Array.from(annotations.entries()).filter(([k]) => k.startsWith('footnote')),
		};

		return {
			content: [
				{
					type: 'text',
					text: `Found ${formattedAnnotations.comments?.length || 0} comments and ${formattedAnnotations.footnotes?.length || 0} footnotes\n${compact(formattedAnnotations)}`,
				},
			],
			structuredContent: formattedAnnotations,
		};
	},
};

// Advanced search handlers
export const findMentionsHandler: ToolDefinition = {
	name: 'find_mentions',
	title: 'Find Entity Mentions',
	description:
		'Find every occurrence of a specific name or term (a character, place, or keyword) across all ' +
		'documents, returning each hit with surrounding context and its document. Use this for exact ' +
		'"where does X appear" lookups; use search for relevance-ranked results or semantic_search for ' +
		'meaning-based matches. Returns up to 50 mentions. Requires an open project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			entity: {
				type: 'string',
				description:
					'The exact name or term to locate, e.g. a character name like "Elena".',
			},
			contextLength: {
				type: 'number',
				description:
					'Number of characters of surrounding context to include on each side of a match. ' +
					'Default 100, at most 1000.',
			},
		},
		required: ['entity'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			mentions: {
				type: 'array',
				description: 'Occurrences of the entity, up to 50, each with surrounding context.',
				items: {
					type: 'object',
					properties: {
						id: {
							type: 'string',
							description: 'Id of the document containing the match.',
						},
						title: { type: 'string', description: 'Title of the document.' },
						snippet: {
							type: 'string',
							description:
								'The match with up to contextLength characters of context on each side.',
						},
						score: {
							type: 'null',
							description: 'Always null; mentions are unranked.',
						},
					},
					required: ['id', 'title', 'snippet'],
				},
			},
		},
		required: ['mentions'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const entity = getStringArg(args, 'entity');
		const requestedContext = getOptionalNumberArg(args, 'contextLength') ?? 100;
		const contextLength = Math.min(Math.max(Math.trunc(requestedContext) || 0, 0), 1000);

		try {
			// The binder listing carries no text; read each Text document's saved content.
			const documents = (await project.getAllDocuments()).filter(
				(doc) => doc.type === 'Text'
			);
			const mentions: Array<{
				documentId: string;
				title: string;
				context: string;
				position: number;
			}> = [];

			const entityLower = entity.toLowerCase();
			const maxResults = 50;

			for (const doc of documents) {
				if (mentions.length >= maxResults) break;

				let content: string;
				try {
					content = await project.readDocument(doc.id);
				} catch {
					continue;
				}
				const title = doc.title || 'Untitled';
				const contentLower = content.toLowerCase();

				let position = 0;
				while ((position = contentLower.indexOf(entityLower, position)) !== -1) {
					const contextStart = Math.max(0, position - contextLength);
					const contextEnd = Math.min(
						content.length,
						position + entity.length + contextLength
					);
					const contextSnippet = content.slice(contextStart, contextEnd);

					mentions.push({
						documentId: doc.id,
						title,
						context: contextSnippet,
						position,
					});

					if (mentions.length >= maxResults) break;

					position += entity.length;
				}
			}

			const trimmedMentions = mentions.map((m) => ({
				id: m.documentId,
				title: m.title,
				snippet: m.context,
				score: null,
			}));

			return {
				content: [
					{
						type: 'text',
						text: `Found ${trimmedMentions.length} mentions of "${entity}"\n${compact({
							results: trimmedMentions,
						})}`,
					},
				],
				structuredContent: { mentions: trimmedMentions },
			};
		} catch (error) {
			return {
				content: [
					{
						type: 'text',
						text: `Mention search failed: ${(error as Error).message}`,
					},
				],
				structuredContent: { mentions: [] },
			};
		}
	},
};

export const searchHandlers = [
	searchContentHandler,
	listTrashHandler,
	recoverDocumentHandler,
	getAnnotationsHandler,
	findMentionsHandler,
];
