import { createError, ErrorCode } from '../../core/errors.js';
import { compact } from '../../core/response-formatter.js';
import { SHARED_DEFS } from '../shared-schemas.js';
import type { DocumentInfo } from '../../types/index.js';
import type { HandlerResult, ToolDefinition } from '../types.js';
import {
	requireProject,
	getOptionalNumberArg,
	getOptionalStringArg,
	getOptionalBooleanArg,
} from '../types.js';

export const getStructureHandler: ToolDefinition = {
	name: 'get_structure',
	title: 'Get Project Structure',
	description:
		"Return the open project's binder in tree order, with id, title, type, depth and word " +
		'count for each item. Use it to learn the manuscript layout, see how long each scene is, ' +
		'and get the document ids that other tools require. Use search with field "title" to ' +
		'find one item by name, get_document_info for one known document, or get_statistics for ' +
		'totals only. The default is a compact flat array. For a large binder, pass maxDepth 0 ' +
		'or 1 first, then folderId to open one folder. Trashed items are left out unless ' +
		'includeTrash is true. Words are counted from the saved text of Text documents; folders ' +
		'and unreadable documents show 0, and the sum can differ slightly from get_statistics, ' +
		'which splits words differently. Read-only. Requires an open project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			maxDepth: {
				type: 'number',
				minimum: 0,
				description:
					'Deepest level to return, as a whole number from 0: 0 gives top-level items ' +
					'only, 1 adds their direct children. Where items are left out, hasChildren ' +
					'stays true. Omit to return the full hierarchy.',
			},
			folderId: {
				...SHARED_DEFS.folderId,
				description:
					'Return only this folder and its contents, with the folder itself at depth 0. ' +
					'UUID from an earlier get_structure call; an unknown id is an error. Omit for ' +
					'the whole binder.',
			},
			includeTrash: SHARED_DEFS.includeTrash,
			summaryOnly: {
				type: 'boolean',
				description:
					'When true, return only project-level counts (documents, words) plus title ' +
					'and author, and ignore the other options. Default false.',
			},
			flat: {
				type: 'boolean',
				description:
					'When true (default), return a compact flat array of [id, title, type, depth, ' +
					'wordCount, hasChildren] tuples. When false, return the nested tree object.',
			},
		},
	},
	outputSchema: {
		type: 'object',
		properties: {
			documents: {
				type: 'array',
				description:
					'Flat list of binder items in tree order (present unless summaryOnly).',
				items: {
					type: 'object',
					properties: {
						id: {
							type: 'string',
							description: 'Document/folder UUID for read_document etc.',
						},
						title: {
							type: 'string',
							description: 'Item title as shown in the binder.',
						},
						type: {
							type: 'string',
							description: 'Item type, e.g. "Text" or "Folder".',
						},
						depth: {
							type: 'number',
							description: 'Nesting depth, 0 for top-level items.',
						},
						wordCount: {
							type: 'number',
							description:
								'Words in the saved text of a Text document; 0 for other types and ' +
								'unreadable text.',
						},
						hasChildren: {
							type: 'boolean',
							description:
								'Whether the item contains nested items, listed or cut off by ' +
								'maxDepth.',
						},
					},
				},
			},
			summary: {
				type: 'object',
				description:
					'Project-level counts plus title and author (present when summaryOnly).',
			},
			structure: {
				type: 'object',
				description: 'Nested binder tree (present when flat is false).',
			},
		},
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);

		if (args.summaryOnly) {
			const stats = await project.getStatistics();
			const metadata = await project.getProjectMetadata();
			const summary = {
				...stats,
				title: metadata.title,
				author: metadata.author,
			};
			return {
				content: [
					{
						type: 'text',
						text: compact(summary),
					},
				],
				structuredContent: { summary },
			};
		}

		const maxDepth = getOptionalNumberArg(args, 'maxDepth');
		if (maxDepth !== undefined && (!Number.isInteger(maxDepth) || maxDepth < 0))
			throw createError(
				ErrorCode.INVALID_INPUT,
				{ maxDepth },
				'maxDepth must be a whole number of 0 or more; 0 returns top-level items only.'
			);
		const structure = await project.getProjectStructureLimited({
			maxDepth,
			folderId: getOptionalStringArg(args, 'folderId'),
			includeTrash: getOptionalBooleanArg(args, 'includeTrash') || false,
		});

		// Default to flat format for token efficiency
		const flat = getOptionalBooleanArg(args, 'flat') ?? true;

		if (flat) {
			// Flatten into compact tuples: [id, title, type, depth, wordCount, hasChildren]
			type FlatRow = [string, string, string, number, number, boolean];
			const rows: FlatRow[] = [];

			const flatten = (node: DocumentInfo, depth: number): void => {
				const hasChildren = node.hasChildren ?? !!node.children?.length;
				rows.push([
					node.id,
					node.title,
					node.type,
					depth,
					node.wordCount ?? 0,
					hasChildren,
				]);
				if (node.children) {
					for (const child of node.children) {
						flatten(child, depth + 1);
					}
				}
			};

			// Flatten every top-level binder item (root is a synthetic wrapper over them).
			for (const node of structure.root?.children ?? []) {
				flatten(node, 0);
			}

			const documents = rows.map(([id, title, type, depth, wordCount, hasChildren]) => ({
				id,
				title,
				type,
				depth,
				wordCount,
				hasChildren,
			}));
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify(rows),
					},
				],
				structuredContent: { documents },
			};
		}

		return {
			content: [
				{
					type: 'text',
					text: compact(structure),
				},
			],
			structuredContent: { structure: structure as unknown as Record<string, unknown> },
		};
	},
};
