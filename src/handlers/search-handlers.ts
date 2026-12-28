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
import { requireExistingDocument } from './document-handlers.js';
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
		'Search saved document text for a literal word or phrase, or a regular expression, ' +
		'across the whole active binder, including Research and documents excluded from ' +
		'compile. Returns matching documents with short excerpts (at most 10 per document); ' +
		'results are not ranked by relevance. Set field to "title" to find documents by title, ' +
		'or scope to "trash" to search trashed text. Use find_mentions for each occurrence of a ' +
		'name in context, semantic_search for "passages about X", or search_passages for ranked ' +
		'quotations. An invalid regular expression is an error. Read-only. Requires an open ' +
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
					'Text to find. It is matched as one literal phrase, not split into ' +
					'keywords, unless regex is true.',
			},
			field: {
				type: 'string',
				enum: ['content', 'title'],
				description:
					'"content" (default) searches document text. "title" matches part of the ' +
					'title in any letter case, returns at most 20 documents, and ignores ' +
					'caseSensitive, regex and searchIn.',
			},
			scope: {
				type: 'string',
				enum: ['active', 'trash'],
				description:
					'"active" (default) searches the live binder. "trash" searches the text of ' +
					'trashed documents and ignores field and searchIn.',
			},
			caseSensitive: {
				type: 'boolean',
				description:
					'Match letter case exactly. Default false. Ignored when field is "title".',
			},
			regex: {
				type: 'boolean',
				description:
					'Treat query as a JavaScript regular expression. Default false. Applies to ' +
					'document text only, not to titles or metadata.',
			},
			searchIn: {
				type: 'array',
				items: { type: 'string' },
				description:
					'Also search metadata, matched literally. Including "synopsis" or "notes" ' +
					'adds titles, synopses, notes and keywords together; other values have no ' +
					'effect.',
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
		'List the documents in the project Trash with their ids, titles, types and binder ' +
		'paths. Use this to get the id for restore_document or to confirm a delete_document ' +
		'call. Trashed folders are not listed, but the documents inside them are; get a ' +
		'folder\'s id from get_structure with includeTrash. Use search with scope "trash" to ' +
		'look inside trashed text. Read-only. Requires an open project.',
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
		'Move a document or folder out of the Trash and back into the binder; this reverses ' +
		'delete_document. The original location is not remembered: the item goes to the end of ' +
		'targetFolderId or, if that is omitted, of the Draft folder. Fails if the item is not ' +
		'in the Trash or the target folder is. Refused when the project was opened readOnly, or ' +
		'while Scrivener may have it open unless force is true. Use list_trash to find the id, ' +
		'dryRun to validate first and get the expectedRevision to pass when applying, and ' +
		'move_document to place the item exactly afterwards.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			documentId: {
				...SHARED_DEFS.docId,
				description:
					'UUID of the trashed item, from list_trash or the earlier delete_document ' +
					'call.',
			},
			targetFolderId: {
				...SHARED_DEFS.folderId,
				description:
					'UUID of the folder to restore into. Omit for the Draft folder, or the top ' +
					'level of the binder if the project has none.',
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
		"Return a document's comments and footnotes as [id, text] pairs: the linked ones shown " +
		"in Scrivener's inspector, and inline annotations and footnotes written in the text. " +
		'Use this to review editorial notes without the prose; use read_document for the text ' +
		'itself. Both groups are returned by default; set includeComments or includeFootnotes ' +
		'to false to leave one empty. The words a comment is attached to and its author are not ' +
		'returned. Covers one document per call, as last saved. Read-only. Requires an open ' +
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
			documentId: SHARED_DEFS.docId,
			includeComments: {
				type: 'boolean',
				description:
					'Return linked comments and inline annotations. Default true; false leaves ' +
					'comments empty.',
			},
			includeFootnotes: {
				type: 'boolean',
				description:
					'Return linked and inline footnotes. Default true; false leaves footnotes ' +
					'empty.',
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
					'Linked comments and inline annotations as [key, value] pairs, where key ' +
					'identifies the comment and value is its text.',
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
		const includeComments = getOptionalBooleanArg(args, 'includeComments') ?? true;
		const includeFootnotes = getOptionalBooleanArg(args, 'includeFootnotes') ?? true;
		await requireExistingDocument(project, documentId);
		// Keys are `<marker>_<id>`, with the marker names RTFHandler assigns.
		const entries = [...(await project.getDocumentAnnotations(documentId))];
		const formattedAnnotations = {
			comments: includeComments
				? entries.filter(([k]) => /^(?:annot|comm|inl)_/.test(k))
				: [],
			footnotes: includeFootnotes ? entries.filter(([k]) => k.startsWith('fn_')) : [],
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
		'Find where a name or term occurs in saved document text, returning each hit with its ' +
		'surrounding context and document. Matching ignores letter case and finds parts of ' +
		'words, so "Ann" also matches "Anna". contextLength sets the characters shown on each ' +
		'side of a hit (default 100, at most 1000). The search stops at 50 hits without saying ' +
		'whether more exist. Titles, synopses and notes are not searched, and unreadable ' +
		'documents are skipped. Use get_entity_references for complete whole-word counts of ' +
		'characters and locations saved with remember, search when a list of matching documents ' +
		'is enough, or semantic_search for meaning. Read-only. Requires an open project.',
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
					'Name or term to find, e.g. "Elena". One literal string; search again for ' +
					'each alias or spelling.',
			},
			contextLength: {
				type: 'number',
				description:
					'Characters of context on each side of a match. Default 100; values above ' +
					'1000 are reduced to 1000.',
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
