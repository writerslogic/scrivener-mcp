import {
	validateInput,
	isValidUUID,
	truncate,
	measureExecution,
	createError,
	ErrorCode,
	handleError,
} from '../utils/common.js';
import { compact } from '../core/response-formatter.js';
import type { HandlerResult, ToolDefinition } from './types.js';
import {
	getOptionalBooleanArg,
	getOptionalNumberArg,
	getOptionalStringArg,
	getStringArg,
	requireProject,
} from './types.js';
import { SHARED_DEFS } from './shared-schemas.js';
import {
	documentContentSchema,
	documentIdSchema,
	documentMoveSchema,
} from './validation-schemas.js';

function assertValidDocumentId(documentId: string): void {
	if (!isValidUUID(documentId)) {
		throw createError(
			ErrorCode.INVALID_INPUT,
			{ documentId },
			`Invalid document ID format: "${documentId}". Use get_structure to find a valid Scrivener UUID.`
		);
	}
}

export async function requireExistingDocument(
	project: ReturnType<typeof requireProject>,
	documentId: string
) {
	const info = await project.getDocumentInfo(documentId);
	if (!info.document) {
		throw createError(
			ErrorCode.DOCUMENT_NOT_FOUND,
			{ documentId },
			`Document "${documentId}" was not found in the open project. Use get_structure to choose a valid document ID.`
		);
	}
	return info;
}

export const getDocumentInfoHandler: ToolDefinition = {
	name: 'get_document_info',
	title: 'Get Document Info',
	description:
		"Return one document's metadata without its text: title, type, synopsis, notes, label, " +
		'status, keywords, custom metadata, whether it is included in compile, its binder path, ' +
		'and whether it is active or in the trash. documentId comes from get_structure or ' +
		'search, and trashed items work too. Use this to inspect a document before changing or ' +
		'moving it; use read_document for the text, or get_structure for the whole binder. ' +
		'Read-only. Requires an open project.',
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
		},
		required: ['documentId'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			document: {
				type: 'object',
				description: 'The document metadata (body text excluded).',
				properties: {
					id: { type: 'string', description: 'Scrivener UUID of the document.' },
					title: { type: 'string', description: 'Document title.' },
					type: {
						type: 'string',
						description: 'Item type: "Text", "Folder", or "Other".',
					},
					path: { type: 'string', description: 'Binder path of the document.' },
					synopsis: {
						type: 'string',
						description: 'Synopsis / index-card text, if set.',
					},
					notes: { type: 'string', description: 'Inspector notes, if set.' },
					label: { type: 'string', description: 'Label name, if set.' },
					status: { type: 'string', description: 'Status name, if set.' },
					includeInCompile: {
						type: 'boolean',
						description: 'Whether the document is included in compile.',
					},
					keywords: {
						type: 'array',
						description: 'Keywords assigned to the document.',
						items: { type: 'string' },
					},
					customMetadata: {
						type: 'object',
						description: 'Map of custom metadata field names to string values.',
					},
				},
				required: ['id', 'title', 'type', 'path'],
			},
			path: {
				type: 'array',
				description: 'Ancestor chain from the binder root to the document.',
				items: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'UUID of the ancestor binder item.' },
						title: { type: 'string', description: 'Title of the ancestor item.' },
						type: { type: 'string', description: 'Type of the ancestor item.' },
					},
				},
			},
			metadata: {
				type: 'object',
				description:
					'Derived metadata map (synopsis, notes, keywords, status, label) as strings.',
			},
			location: {
				type: 'string',
				description: 'Where the document lives: "active", "trash", or "unknown".',
			},
		},
		required: ['document', 'path', 'metadata', 'location'],
	},
	handler: async (args, _context): Promise<HandlerResult> => {
		try {
			const project = requireProject(_context);
			const documentId = getStringArg(args, 'documentId');
			assertValidDocumentId(documentId);
			const info = await measureExecution(() => requireExistingDocument(project, documentId));

			return {
				content: [
					{
						type: 'text',
						text: compact(info.result),
					},
				],
				structuredContent: {
					document: info.result.document,
					path: info.result.path,
					metadata: info.result.metadata,
					location: info.result.location,
				},
			};
		} catch (error) {
			const appError = handleError(error, 'getDocumentInfo');
			throw appError;
		}
	},
};

function readWordPage(text: string, offset: number, limit: number | undefined) {
	let totalWords = 0;
	let sourceStart = offset === 0 ? 0 : text.length;
	let sourceEnd = text.length;
	for (const word of text.matchAll(/\S+/gu)) {
		if (totalWords === offset && offset > 0) sourceStart = word.index;
		if (limit !== undefined && totalWords - offset === limit) sourceEnd = word.index;
		totalWords++;
	}
	const wordCount = Math.min(limit ?? totalWords, Math.max(0, totalWords - offset));
	return {
		text: text.slice(sourceStart, sourceEnd),
		wordCount,
		pagination: {
			offset,
			limit: limit ?? null,
			totalWords,
			nextOffset: offset + wordCount < totalWords ? offset + wordCount : null,
			sourceStart,
			sourceEnd,
		},
	};
}

export const readDocumentHandler: ToolDefinition = {
	name: 'read_document',
	title: 'Read Document',
	description:
		"Return a document's saved text and the revision that identifies that version. offset " +
		'and limit page through plain text by word, up to 10000 words per page; pages preserve ' +
		'source whitespace. Continue with pagination.nextOffset, and check that every page ' +
		'reports the same revision (pagination.sourceStart/sourceEnd are UTF-16 offsets). ' +
		'format "formatted" returns supported style runs, not native layout or images, and ' +
		'cannot be paged. Pass the revision to write_document as expectedRevision to avoid ' +
		'overwriting newer work. Unsaved edits in Scrivener are not visible. Use ' +
		'get_document_info when you only need metadata, or search/semantic_search to find text ' +
		'across documents. Read-only. Requires an open project.',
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
			format: {
				type: 'string',
				enum: ['plain', 'formatted'],
				description:
					'"plain" (default) returns unstyled text and supports offset/limit paging. ' +
					'"formatted" returns supported style runs; offset and limit are rejected.',
			},
			offset: {
				type: 'integer',
				minimum: 0,
				maximum: Number.MAX_SAFE_INTEGER,
				description:
					'Zero-based word index to start reading from. Default 0. Plain format only.',
			},
			limit: {
				type: 'integer',
				minimum: 1,
				maximum: 10000,
				description:
					'Maximum words per page, 1–10000. Omit to read to the end; set it for long ' +
					'documents to keep the response small.',
			},
		},
		required: ['documentId'],
	},
	handler: async (args, _context): Promise<HandlerResult> => {
		try {
			const project = requireProject(_context);
			const documentId = getStringArg(args, 'documentId');
			const format = getOptionalStringArg(args, 'format') || 'plain';
			const offset = args.offset === undefined ? 0 : getOptionalNumberArg(args, 'offset');
			const limit = getOptionalNumberArg(args, 'limit');
			if (offset === undefined || !Number.isSafeInteger(offset) || offset < 0)
				throw createError(
					ErrorCode.INVALID_INPUT,
					undefined,
					'offset must be a nonnegative safe integer word index.'
				);
			if (
				args.limit !== undefined &&
				(limit === undefined || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
			)
				throw createError(
					ErrorCode.INVALID_INPUT,
					undefined,
					'limit must be an integer from 1 to 10000 words; omit it to read to the end.'
				);
			const paged = args.offset !== undefined || args.limit !== undefined;
			if (format === 'formatted' && paged)
				throw createError(
					ErrorCode.INVALID_INPUT,
					undefined,
					'offset and limit require plain format.'
				);
			assertValidDocumentId(documentId);
			await requireExistingDocument(project, documentId);

			if (format === 'formatted') {
				const formatted = await project.readDocumentFormatted(documentId);
				return {
					content: [{ type: 'text', text: compact(formatted) }],
				};
			}

			const result = await measureExecution(() => project.readDocumentVersion(documentId));

			const page = paged ? readWordPage(result.result.text, offset, limit) : undefined;
			const text = page?.text ?? result.result.text;
			const meta = page
				? ` [words ${offset}-${offset + page.wordCount}/${page.pagination.totalWords}]`
				: '';

			return {
				structuredContent: {
					documentId,
					revision: result.result.revision,
					text,
					...(page ? { pagination: page.pagination } : {}),
				},
				content: [
					{
						type: 'text',
						text: text + meta,
					},
				],
			};
		} catch (error) {
			const appError = handleError(error, 'readDocument');
			throw appError;
		}
	},
};

export const writeDocumentHandler: ToolDefinition = {
	name: 'write_document',
	title: 'Write Document',
	description:
		"Replace a document's entire text with content, so include the parts you are keeping. " +
		'Scrivener formatting that the edit does not touch (styles, images, footnotes) is ' +
		'preserved. If the edit would lose formatting, nothing is written and the call fails; ' +
		'repeating it with allowFormattingLoss: true saves a Scrivener snapshot and then ' +
		'writes. Rejected if the document changed since you read it; pass the revision from ' +
		'read_document as expectedRevision to be sure of this check. Refused when the project ' +
		'was opened readOnly, or while Scrivener may have it open unless force is true. Returns ' +
		'whether formatting was preserved. This writes immediately: use review_changes to let ' +
		'the writer approve an edit first, update_document for title or metadata, or ' +
		'create_document for a new document.',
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
			content: {
				...SHARED_DEFS.content,
				description:
					'The complete new text, as plain text. It replaces everything in the ' +
					'document, so include the parts you are keeping; an empty string clears it.',
			},
			force: SHARED_DEFS.force,
			expectedRevision: {
				type: 'string',
				description:
					'SHA-256 revision from read_document or manuscript_dashboard. The write is ' +
					'rejected if the saved document no longer matches it.',
			},
			allowFormattingLoss: {
				type: 'boolean',
				description:
					'Default false. Set true only after a write was refused for formatting loss ' +
					'and the writer accepts that; preview the edit with review_changes if ' +
					'unsure.',
			},
		},
		required: ['documentId', 'content'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		try {
			const project = requireProject(context);
			validateInput(args, documentContentSchema);

			const documentId = getStringArg(args, 'documentId');
			const content = getStringArg(args, 'content');

			if (!isValidUUID(documentId)) {
				throw createError(
					ErrorCode.INVALID_INPUT,
					{ documentId },
					'Invalid document ID format'
				);
			}

			await requireExistingDocument(project, documentId);
			const { result: report } = await measureExecution(() =>
				project.writeDocumentPreserving(documentId, content, {
					force: getOptionalBooleanArg(args, 'force'),
					expectedRevision: getOptionalStringArg(args, 'expectedRevision'),
					allowFormattingLoss: getOptionalBooleanArg(args, 'allowFormattingLoss'),
				})
			);

			// Report fidelity honestly: a clean preserving write vs. a lossy regenerate,
			// naming anything the edit could not preserve and any snapshot taken.
			let text: string;
			if (report.mode === 'preserved' && report.atRisk.length === 0) {
				text = 'Document updated. All surrounding formatting preserved.';
			} else if (report.mode === 'preserved') {
				text =
					`Document updated. Formatting outside the edited text was preserved, but the edited ` +
					`text dropped: ${report.atRisk.join(', ')}.${
						report.snapshotId
							? ` A snapshot was taken first (id ${report.snapshotId}).`
							: ''
					}`;
			} else if (report.mode === 'created') {
				text = 'Document created.';
			} else {
				text = `Document updated, but its formatting could not be preserved (${report.atRisk.join(', ')}). ${
					report.snapshotId
						? `A snapshot was taken first (id ${report.snapshotId}) — restore it in Scrivener to recover the original.`
						: ''
				}`;
			}

			return {
				content: [{ type: 'text', text }],
				structuredContent: report as unknown as Record<string, unknown>,
			};
		} catch (error) {
			const appError = handleError(error, 'writeDocument');
			throw appError;
		}
	},
};

export const createDocumentHandler: ToolDefinition = {
	name: 'create_document',
	title: 'Create Document',
	description:
		'Create a text document or, with documentType "Folder", a folder in the binder and ' +
		'return its new id. Without parentId the item goes to the top level of the binder, ' +
		'outside the manuscript, so pass the Draft folder or a chapter folder to add a scene. ' +
		'content is stored for Text documents and ignored for folders. Every call creates ' +
		'another item, even with the same title. A parentId that is not a folder is an error. ' +
		'Refused when the project was opened readOnly, or while Scrivener may have it open ' +
		'unless force is true. Use write_document to change the text of an existing document, ' +
		'or update_document to set its synopsis, label or status.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			title: {
				type: 'string',
				description:
					'Title for the new item, 1–255 characters. A longer title is rejected.',
			},
			content: {
				...SHARED_DEFS.content,
				description:
					'Initial plain text for a Text document, up to 10,000,000 characters. Omit ' +
					'for an empty document.',
			},
			parentId: {
				...SHARED_DEFS.folderId,
				description:
					'UUID of the binder folder to create the item in, from get_structure. Omit ' +
					'for the top level of the binder.',
			},
			documentType: {
				type: 'string',
				enum: ['Text', 'Folder'],
				description: 'Whether to create a "Text" document (default) or a "Folder".',
			},
			force: SHARED_DEFS.force,
		},
		required: ['title'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			documentId: {
				type: 'string',
				description: 'Scrivener UUID of the newly created document or folder.',
			},
		},
		required: ['documentId'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		try {
			const project = requireProject(context);
			validateInput(args, {
				title: { type: 'string' as const, required: true, minLength: 1, maxLength: 255 },
				content: { type: 'string' as const, required: false, maxLength: 10000000 },
				parentId: { type: 'string' as const, required: false },
				documentType: { type: 'string' as const, required: false },
			});

			const title = truncate(getStringArg(args, 'title'), 255);
			const content = getOptionalStringArg(args, 'content') || '';
			const parentId = getOptionalStringArg(args, 'parentId');
			const documentType = (getOptionalStringArg(args, 'documentType') || 'Text') as
				'Text' | 'Folder';

			if (parentId && !isValidUUID(parentId)) {
				throw createError(
					ErrorCode.INVALID_INPUT,
					{ parentId },
					'Invalid parent ID format'
				);
			}

			const result = await measureExecution(() =>
				project.createDocument(title, content, parentId, documentType, {
					force: getOptionalBooleanArg(args, 'force') ?? false,
				})
			);

			return {
				content: [
					{
						type: 'text',
						text: `Document created with ID: ${result.result}`,
					},
				],
				structuredContent: { documentId: result.result },
			};
		} catch (error) {
			const appError = handleError(error, 'createDocument');
			throw appError;
		}
	},
};

export const deleteDocumentHandler: ToolDefinition = {
	name: 'delete_document',
	title: 'Delete Document',
	description:
		"Move a document or folder, with everything inside it, to the project's Trash. Nothing " +
		'is erased: restore_document brings it back until the writer empties the Trash in ' +
		'Scrivener. An item already in the Trash is left as it is. The Draft, Research and ' +
		'Trash folders cannot be deleted, and an unknown id is an error. Refused when the ' +
		'project was opened readOnly, or while Scrivener may have it open unless force is true. ' +
		'Use dryRun first to validate the change without writing, then pass the ' +
		'expectedRevision it returns so that a changed binder is refused, and list_trash to see ' +
		'what is already there.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			documentId: SHARED_DEFS.docId,
			force: SHARED_DEFS.force,
			dryRun: SHARED_DEFS.dryRun,
			expectedRevision: SHARED_DEFS.binderRevision,
		},
		required: ['documentId'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		try {
			const project = requireProject(context);
			validateInput(args, documentIdSchema);

			const documentId = getStringArg(args, 'documentId');
			const result = await project.deleteDocument(documentId, {
				force: getOptionalBooleanArg(args, 'force') ?? false,
				dryRun: getOptionalBooleanArg(args, 'dryRun'),
				expectedRevision: getOptionalStringArg(args, 'expectedRevision'),
			});
			return {
				content: [
					{
						type: 'text',
						text: result?.dryRun
							? `Validated trash preview: ${JSON.stringify(result)}`
							: 'Document moved to trash',
					},
				],
			};
		} catch (error) {
			const appError = handleError(error, 'deleteDocument');
			throw appError;
		}
	},
};

export const moveDocumentHandler: ToolDefinition = {
	name: 'move_document',
	title: 'Move Document',
	description:
		'Move a document or folder, with its contents, into another binder folder. It goes to ' +
		'the end unless position is given. Text and metadata are unchanged. The Draft, Research ' +
		'and Trash folders cannot be moved, and a folder cannot go inside itself or its own ' +
		'descendants. Refused when the project was opened readOnly, or while Scrivener may have ' +
		'it open unless force is true. Use dryRun first to validate the move without writing, ' +
		'then pass the expectedRevision it returns so that a changed binder is refused. Use ' +
		'delete_document to discard an item, or restore_document to bring one back from the ' +
		'Trash.',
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
					'UUID of the destination folder, from get_structure. Use the current parent ' +
					'folder to reorder within it.',
			},
			force: SHARED_DEFS.force,
			dryRun: SHARED_DEFS.dryRun,
			expectedRevision: SHARED_DEFS.binderRevision,
			position: {
				type: 'integer',
				minimum: 0,
				maximum: Number.MAX_SAFE_INTEGER,
				description:
					"Zero-based index among the target folder's other items; a value greater " +
					'than their number is an error. Omit to append at the end.',
			},
		},
		required: ['documentId', 'targetFolderId'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		try {
			const project = requireProject(context);
			validateInput(args, documentMoveSchema);

			const documentId = getStringArg(args, 'documentId');
			const targetFolderId = getStringArg(args, 'targetFolderId');
			const position = getOptionalNumberArg(args, 'position');
			const result = await project.moveDocument(documentId, targetFolderId, position, {
				force: getOptionalBooleanArg(args, 'force') ?? false,
				dryRun: getOptionalBooleanArg(args, 'dryRun'),
				expectedRevision: getOptionalStringArg(args, 'expectedRevision'),
			});
			return {
				content: [
					{
						type: 'text',
						text: result?.dryRun
							? `Validated move preview: ${JSON.stringify(result)}`
							: 'Document moved successfully',
					},
				],
			};
		} catch (error) {
			const appError = handleError(error, 'moveDocument');
			throw appError;
		}
	},
};

export const updateDocumentHandler: ToolDefinition = {
	name: 'update_document',
	title: 'Update Document Title & Metadata',
	description:
		"Change a document's title, synopsis, notes, label, status or custom fields in one " +
		'call. Pass at least one field; fields you omit stay as they are. A label or status ' +
		'name the project does not have yet is created. Refused when the project was opened ' +
		'readOnly, or while Scrivener may have it open unless force is true. Use write_document ' +
		'to change the text, or move_document to change its place in the binder. See existing ' +
		'label and status names with get_compile_settings.',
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
			force: SHARED_DEFS.force,
			title: {
				type: 'string',
				description: 'New title for the document. Omit to leave the title unchanged.',
			},
			synopsis: {
				type: 'string',
				description: 'Synopsis / index-card text shown in the Scrivener outliner.',
			},
			notes: { type: 'string', description: 'Document notes (the inspector Notes pane).' },
			label: {
				type: 'string',
				maxLength: 10000,
				description:
					'Label name. A new name creates a gray label; an empty string clears the assignment.',
			},
			status: {
				type: 'string',
				maxLength: 10000,
				description:
					'Status name (e.g. "First Draft"). A new name creates a status; an empty string clears it.',
			},
			customMetadata: {
				type: 'object',
				additionalProperties: { type: 'string' },
				description: 'Map of custom metadata field names to string values.',
			},
		},
		required: ['documentId'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		validateInput(args, documentIdSchema);

		const documentId = getStringArg(args, 'documentId');
		const title = getOptionalStringArg(args, 'title');
		const synopsis = getOptionalStringArg(args, 'synopsis');
		const notes = getOptionalStringArg(args, 'notes');
		const label = getOptionalStringArg(args, 'label');
		const status = getOptionalStringArg(args, 'status');
		const customMetadata = args.customMetadata as Record<string, string> | undefined;
		const options = { force: getOptionalBooleanArg(args, 'force') ?? false };
		const hasMetadata =
			synopsis !== undefined ||
			notes !== undefined ||
			label !== undefined ||
			status !== undefined ||
			customMetadata !== undefined;
		if (!hasMetadata && title === undefined)
			throw createError(
				ErrorCode.INVALID_INPUT,
				{ documentId },
				'Nothing to update: provide title, synopsis, notes, label, status or customMetadata.'
			);
		await project.ensureWritable(options.force);

		if (hasMetadata) {
			await project.updateMetadata(
				documentId,
				{ title, synopsis, notes, label, status, customMetadata },
				options
			);
		} else if (title !== undefined) {
			await project.renameDocument(documentId, title, options);
		}

		return {
			content: [
				{
					type: 'text',
					text: 'Document updated successfully',
				},
			],
		};
	},
};

export const documentHandlers = [
	getDocumentInfoHandler,
	readDocumentHandler,
	writeDocumentHandler,
	createDocumentHandler,
	deleteDocumentHandler,
	moveDocumentHandler,
	updateDocumentHandler,
];
