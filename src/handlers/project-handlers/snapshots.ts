import { compact } from '../../core/response-formatter.js';
import type { HandlerResult, ToolDefinition } from '../types.js';
import {
	requireProject,
	getOptionalStringArg,
	getOptionalBooleanArg,
	getStringArg,
} from '../types.js';
import { SHARED_DEFS } from '../shared-schemas.js';

export const listSnapshotsHandler: ToolDefinition = {
	name: 'list_snapshots',
	title: 'List Document Snapshots',
	description:
		"List saved Scrivener snapshots grouped by document, with each snapshot's id, title and " +
		'date but not its text. Use it to get the snapshotId that read_snapshot and ' +
		'compare_snapshot need. Omit documentId to cover every document that has snapshots. ' +
		'Returns an empty list when there are none. Read-only. Requires an open project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			documentId: {
				type: 'string',
				description:
					'UUID of a single document to list snapshots for. Omit to list all documents.',
			},
		},
	},
	outputSchema: {
		type: 'object',
		properties: {
			documents: {
				type: 'array',
				description: 'One entry per document that has snapshots.',
				items: {
					type: 'object',
					properties: {
						documentId: { type: 'string', description: 'Document UUID.' },
						documentTitle: {
							type: 'string',
							description: 'Document title, if the document is still in the binder.',
						},
						snapshots: {
							type: 'array',
							description: 'Snapshots recorded for this document.',
							items: {
								type: 'object',
								properties: {
									snapshotId: {
										type: 'string',
										description: 'Id to pass to read_snapshot.',
									},
									title: {
										type: 'string',
										description: 'Snapshot title ("" if none).',
									},
									date: { type: 'string', description: 'Snapshot date.' },
								},
							},
						},
					},
				},
			},
		},
		required: ['documents'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const documentId = getOptionalStringArg(args, 'documentId');
		const documents = await project.listSnapshots(documentId);
		return {
			content: [{ type: 'text', text: compact({ documents }) }],
			structuredContent: { documents },
		};
	},
};

export const readSnapshotHandler: ToolDefinition = {
	name: 'read_snapshot',
	title: 'Read Document Snapshot',
	description:
		"Return one snapshot's title, date, word count and plain text (formatting is not " +
		'included). Use this to see an earlier version of a document; use compare_snapshot to ' +
		'see only what changed, or read_document for the current text. An unknown document or ' +
		'snapshot id returns a not-found error. Read-only: it does not restore the snapshot, ' +
		'which the writer can do in Scrivener. Requires an open project.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			documentId: { type: 'string', description: 'UUID of the document.' },
			snapshotId: {
				type: 'string',
				description: 'Snapshot id from list_snapshots.',
			},
		},
		required: ['documentId', 'snapshotId'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			documentId: { type: 'string', description: 'UUID of the document.' },
			snapshotId: { type: 'string', description: 'Id of the snapshot that was read.' },
			title: { type: 'string', description: 'Snapshot title ("" if none).' },
			date: { type: 'string', description: 'Snapshot date.' },
			text: { type: 'string', description: 'Snapshot content as plain text.' },
			wordCount: { type: 'number', description: 'Word count of the snapshot text.' },
		},
		required: ['documentId', 'snapshotId', 'text', 'wordCount'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const documentId = getStringArg(args, 'documentId');
		const snapshotId = getStringArg(args, 'snapshotId');
		const snapshot = await project.readSnapshot(documentId, snapshotId);
		return {
			content: [{ type: 'text', text: compact(snapshot) }],
			structuredContent: snapshot as unknown as Record<string, unknown>,
		};
	},
};

export const compareSnapshotHandler: ToolDefinition = {
	name: 'compare_snapshot',
	title: 'Compare Snapshot',
	description:
		"Compare a snapshot with the document's current text, or with a second snapshot when " +
		'againstSnapshotId is given. Returns the added and removed paragraphs, words added and ' +
		'removed, and the net word change. Paragraphs are compared whole, so an edited ' +
		'paragraph is listed as both removed and added. Use read_snapshot instead for the full ' +
		'earlier text. Read-only. Requires an open project; get snapshot ids from ' +
		'list_snapshots.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			documentId: { type: 'string', description: 'UUID of the document.' },
			snapshotId: {
				type: 'string',
				description:
					'Baseline snapshot id from list_snapshots. Changes are reported relative to ' +
					'this version.',
			},
			againstSnapshotId: {
				type: 'string',
				description:
					'Optional second snapshot id to compare against. Omit to compare against the ' +
					'current document text.',
			},
		},
		required: ['documentId', 'snapshotId'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			documentId: { type: 'string', description: 'UUID of the compared document.' },
			from: {
				type: 'object',
				description: 'The baseline snapshot.',
				properties: {
					snapshotId: { type: 'string', description: 'Baseline snapshot id.' },
					title: { type: 'string', description: 'Baseline snapshot title ("" if none).' },
					date: { type: 'string', description: 'Baseline snapshot date.' },
					wordCount: { type: 'number', description: 'Baseline snapshot word count.' },
				},
			},
			to: {
				type: 'object',
				description: 'What it was compared against ("current" or a snapshot id).',
				properties: {
					snapshotId: {
						type: 'string',
						description: '"current" or the second snapshot id.',
					},
					wordCount: { type: 'number', description: 'Compared-to text word count.' },
				},
			},
			wordDelta: {
				type: 'number',
				description: 'to.wordCount minus from.wordCount (negative means text was cut).',
			},
			wordsAdded: {
				type: 'number',
				description:
					'Words present in the compared-to text but not the snapshot (word-level).',
			},
			wordsRemoved: {
				type: 'number',
				description:
					'Words present in the snapshot but not the compared-to text (word-level).',
			},
			addedParagraphs: {
				type: 'array',
				items: { type: 'string' },
				description: 'Paragraphs present in the compared-to text but not the snapshot.',
			},
			removedParagraphs: {
				type: 'array',
				items: { type: 'string' },
				description: 'Paragraphs present in the snapshot but not the compared-to text.',
			},
			unchangedParagraphs: {
				type: 'number',
				description: 'Count of paragraphs common to both.',
			},
		},
		required: ['documentId', 'from', 'to', 'wordDelta', 'addedParagraphs', 'removedParagraphs'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const documentId = getStringArg(args, 'documentId');
		const snapshotId = getStringArg(args, 'snapshotId');
		const againstSnapshotId = getOptionalStringArg(args, 'againstSnapshotId');
		const comparison = await project.compareSnapshot(documentId, snapshotId, againstSnapshotId);
		return {
			content: [{ type: 'text', text: compact(comparison) }],
			structuredContent: comparison as unknown as Record<string, unknown>,
		};
	},
};

export const createSnapshotHandler: ToolDefinition = {
	name: 'create_snapshot',
	title: 'Create Document Snapshot',
	description:
		"Save a native Scrivener snapshot of a document's current saved text, so that the " +
		"writer can roll back from Scrivener's Snapshots browser. Use this before changing text " +
		'with write_document; review_changes takes its own snapshot when it applies an edit. ' +
		'title labels it in that browser (default "Snapshot"), so name the reason, e.g. "Before ' +
		'rewrite". Each call adds another snapshot and never changes the document. Refused when ' +
		'the project was opened readOnly, or while Scrivener may have it open unless force is ' +
		"true. Returns the new snapshot's id, title and date. Fails if the document has no " +
		'saved content.',
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
	},
	inputSchema: {
		type: 'object',
		properties: {
			documentId: { type: 'string', description: 'UUID of the document to snapshot.' },
			force: SHARED_DEFS.force,
			title: {
				type: 'string',
				description: 'Snapshot title shown in Scrivener. Defaults to "Snapshot".',
			},
		},
		required: ['documentId'],
	},
	outputSchema: {
		type: 'object',
		properties: {
			documentId: { type: 'string', description: 'UUID of the snapshotted document.' },
			snapshotId: {
				type: 'string',
				description: 'Id of the new snapshot (for read_snapshot).',
			},
			title: { type: 'string', description: 'Snapshot title as recorded.' },
			date: { type: 'string', description: 'Timestamp recorded for the snapshot.' },
		},
		required: ['documentId', 'snapshotId', 'title', 'date'],
	},
	handler: async (args, context): Promise<HandlerResult> => {
		const project = requireProject(context);
		const documentId = getStringArg(args, 'documentId');
		const title = getOptionalStringArg(args, 'title') || 'Snapshot';
		const snapshot = await project.takeSnapshot(documentId, title, {
			force: getOptionalBooleanArg(args, 'force') ?? false,
		});
		return {
			content: [{ type: 'text', text: compact(snapshot) }],
			structuredContent: snapshot as unknown as Record<string, unknown>,
		};
	},
};
