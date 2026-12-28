/**
 * Document management service for Scrivener projects
 */

import { LRUCache } from '../core/cache.js';
import { DOCUMENT_TYPES } from '../core/constants.js';
import { createError, ErrorCode } from '../core/errors.js';
import { getLogger } from '../core/logger.js';
import type { ScrivenerDocument } from '../types/index.js';
import type { ProjectStructure } from '../types/internal.js';
import { handleError, isValidUUID, validateInput } from '../utils/common.js';
import {
	assertValidProjectDocumentId,
	getDocumentPaths,
	readProjectTextFile,
	SCRIVENER_LIMITS,
} from '../utils/scrivener-utils.js';
import { parseLinkedComments, type LinkedComment } from './document-comments.js';
import type { RTFContent } from './parsers/rtf-handler.js';
import { RTFHandler } from './parsers/rtf-handler.js';
import { DocumentTree, type ArtifactLoadWarning } from './document-tree.js';
import { BinderEditor } from './binder-editor.js';
import { DocumentWriter } from './document-writer.js';
import {
	documentRevision,
	type CommitOptions,
	type MutationRecord,
	type MutationCoordinator,
} from './editorial/mutation-coordinator.js';

const logger = getLogger('document-manager');

export class DocumentManager {
	private writer: DocumentWriter;
	private binder: BinderEditor;
	private tree: DocumentTree;
	private projectPath: string;
	private rtfHandler: RTFHandler;
	private documentCache: LRUCache<RTFContent>;
	private readonly cachedRevisions = new Map<string, string>();
	private readonly observedRevisions = new Map<string, string>();
	private projectStructure?: ProjectStructure;
	private operationQueue: Map<string, Promise<unknown>>;
	private readonly batchSize = 10;
	private flushInterval: NodeJS.Timeout;
	private closing = false;
	private closePromise?: Promise<void>;

	constructor(projectPath: string, readOnly = false) {
		this.projectPath = projectPath;
		this.rtfHandler = new RTFHandler();
		this.documentCache = new LRUCache<RTFContent>({
			ttl: 5 * 60 * 1000, // 5 minutes
			maxEntries: 50,
			onEvict: (key, _value) => {
				logger.debug(`Document ${key} evicted from cache`);
			},
		});
		this.operationQueue = new Map();

		// Auto-flush pending writes every 5 seconds
		this.flushInterval = setInterval(() => {
			void this.flushPendingWrites().catch(() =>
				logger.error('Queued manuscript writes failed; pending writes retained for retry')
			);
		}, 5000);
		this.flushInterval.unref();

		this.tree = new DocumentTree(
			this.projectPath,
			this.rtfHandler,
			() => this.projectStructure
		);

		this.binder = new BinderEditor(
			() => this.projectStructure,
			(id, content) => this.writeDocument(id, content)
		);

		this.writer = new DocumentWriter(
			this.projectPath,
			this.rtfHandler,
			this.documentCache,
			(documentId) => this.observedRevisions.get(documentId),
			(documentId, revision) => this.observedRevisions.set(documentId, revision),
			readOnly
		);
	}

	setProjectStructure(structure: ProjectStructure): void {
		this.projectStructure = structure;
	}

	getProjectStructureData(): ProjectStructure | undefined {
		return this.projectStructure;
	}

	async readDocument(documentId: string): Promise<string> {
		try {
			validateInput(
				{ documentId },
				{
					documentId: { type: 'string', required: true },
				}
			);

			if (!isValidUUID(documentId)) {
				throw createError(
					ErrorCode.INVALID_INPUT,
					{ documentId },
					'Invalid document ID format'
				);
			}

			return this.dedupedOperation(`read:${documentId}`, async () => {
				const rtfContent = await this.readDocumentFormatted(documentId);
				return rtfContent.plainText || '';
			});
		} catch (error) {
			throw handleError(error, 'readDocument');
		}
	}

	/**
	 * Deduplicate operations to prevent redundant work
	 */
	private async dedupedOperation<T>(key: string, operation: () => Promise<T>): Promise<T> {
		if (this.operationQueue.has(key)) {
			return this.operationQueue.get(key) as Promise<T>;
		}

		const promise = operation().finally(() => {
			this.operationQueue.delete(key);
		});

		this.operationQueue.set(key, promise);
		return promise;
	}

	async readDocumentRaw(documentId: string): Promise<string> {
		const saved = await this.writer.coordinator.readRaw(documentId);
		this.observedRevisions.set(documentId, saved.revision);
		return saved.raw;
	}

	/** Comments and footnotes Scrivener keeps beside the document; empty when it has none. */
	async readLinkedComments(documentId: string): Promise<LinkedComment[]> {
		assertValidProjectDocumentId(documentId);
		const xml = await readProjectTextFile(
			this.projectPath,
			getDocumentPaths(this.projectPath, documentId).comments,
			{ maxBytes: SCRIVENER_LIMITS.MAX_COMMENTS_BYTES, optional: true }
		);
		if (xml === undefined) return [];
		return parseLinkedComments(xml, (rtf) => this.rtfHandler.extractPlainText(rtf));
	}

	/**
	 * Read document with formatting preserved
	 */
	async readDocumentFormatted(documentId: string): Promise<RTFContent> {
		try {
			validateInput(
				{ documentId },
				{
					documentId: { type: 'string', required: true },
				}
			);

			if (!isValidUUID(documentId)) {
				throw createError(
					ErrorCode.INVALID_INPUT,
					{ documentId },
					'Invalid document ID format'
				);
			}

			const cacheKey = `doc:${documentId}`;
			const saved = await this.writer.coordinator.readRaw(documentId);
			this.observedRevisions.set(documentId, saved.revision);
			const cached = this.documentCache.get(cacheKey);

			if (cached && this.cachedRevisions.get(documentId) === saved.revision) {
				logger.debug(`Cache hit for document ${documentId}`);
				return cached;
			}

			if (!saved.exists) return { plainText: '', formattedText: [], metadata: {} };
			const rtfContent = await this.rtfHandler.parseRTF(saved.raw);
			this.documentCache.set(cacheKey, rtfContent);
			this.cachedRevisions.set(documentId, saved.revision);
			return rtfContent;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				logger.warn(`Document ${documentId} not found`);
				return {
					plainText: '',
					formattedText: [],
					metadata: {},
				};
			}
			throw handleError(error, 'readDocumentFormatted');
		}
	}

	async writeDocument(
		documentId: string,
		content: string | RTFContent,
		immediate = false,
		options: CommitOptions = {}
	): Promise<void> {
		return this.writer.writeDocument(documentId, content, immediate, options);
	}

	// Preserve supplied RTF bytes; back up first and invalidate the parsed cache.
	async writeRawContent(
		documentId: string,
		rawRtf: string,
		options: CommitOptions = {}
	): Promise<MutationRecord> {
		return this.writer.writeRawContent(documentId, rawRtf, options);
	}

	getMutationCoordinator(): MutationCoordinator {
		this.assertOpen();
		return this.writer.coordinator;
	}

	private assertWritable(): void {
		this.assertOpen();
		this.writer.coordinator.assertWritable();
	}

	private assertOpen(): void {
		if (this.closing) throw new Error('Document manager is closing');
	}

	async readDocumentRevision(documentId: string): Promise<string> {
		return documentRevision(await this.readDocumentRaw(documentId));
	}

	getObservedRevision(documentId: string): string | undefined {
		return this.observedRevisions.get(documentId);
	}

	async readDocumentVersion(
		documentId: string
	): Promise<{ text: string; revision: string; exists: boolean }> {
		const saved = await this.readDocumentFormattedVersion(documentId);
		return { text: saved.content.plainText, revision: saved.revision, exists: saved.exists };
	}

	async readDocumentFormattedVersion(
		documentId: string
	): Promise<{ content: RTFContent; revision: string; exists: boolean }> {
		const saved = await this.writer.coordinator.readRaw(documentId);
		const parsed = saved.exists
			? await this.rtfHandler.parseRTF(saved.raw)
			: { plainText: '', formattedText: [], metadata: {} };
		this.documentCache.set(`doc:${documentId}`, parsed);
		this.cachedRevisions.set(documentId, saved.revision);
		this.observedRevisions.set(documentId, saved.revision);
		return { content: parsed, revision: saved.revision, exists: saved.exists };
	}

	/**
	 * Flush pending writes in batches
	 * Takes a snapshot of pending writes and clears the map before processing,
	 * so new writes during processing go into the fresh map.
	 */
	private async flushPendingWrites(): Promise<void> {
		return this.writer.flushPendingWrites();
	}

	async createDocument(
		title: string,
		content = '',
		parentId?: string,
		type: 'Text' | 'Folder' = DOCUMENT_TYPES.TEXT
	): Promise<string> {
		this.assertWritable();
		return this.binder.createDocument(title, content, parentId, type);
	}

	async deleteDocument(documentId: string): Promise<void> {
		this.assertWritable();
		return this.binder.deleteDocument(documentId);
	}

	/**
	 * Rename a document
	 */
	async renameDocument(documentId: string, newTitle: string): Promise<void> {
		this.assertWritable();
		return this.binder.renameDocument(documentId, newTitle);
	}

	/**
	 * Move a document to a different parent
	 */
	async moveDocument(
		documentId: string,
		newParentId: string | null,
		position?: number
	): Promise<void> {
		this.assertWritable();
		return this.binder.moveDocument(documentId, newParentId, position);
	}

	/**
	 * Recover a document from trash
	 */
	async recoverFromTrash(documentId: string, targetParentId?: string): Promise<void> {
		this.assertWritable();
		return this.binder.recoverFromTrash(documentId, targetParentId);
	}

	async getWordCount(documentId?: string): Promise<{ words: number; characters: number }> {
		try {
			if (documentId) {
				validateInput(
					{ documentId },
					{
						documentId: { type: 'string', required: true },
					}
				);

				if (!isValidUUID(documentId)) {
					throw createError(
						ErrorCode.INVALID_INPUT,
						{ documentId },
						'Invalid document ID format'
					);
				}
			}

			let totalWords = 0;
			let totalChars = 0;

			if (documentId) {
				const content = await this.readDocument(documentId);
				const words = content
					.trim()
					.split(/\s+/)
					.filter((w) => w.length > 0);
				totalWords = words.length;
				totalChars = content.length;
			} else {
				const documents = await this.getAllDocuments();
				const textDocuments = documents.filter(
					(doc) => doc.type === DOCUMENT_TYPES.TEXT && doc.id
				);

				const results: Array<{ words: number; characters: number }> = [];
				for (let i = 0; i < textDocuments.length; i += this.batchSize) {
					const batch = textDocuments.slice(i, i + this.batchSize);
					const batchPromises = batch.map(async (doc: ScrivenerDocument) => {
						const content = await this.readDocument(doc.id!);
						const words = content
							.trim()
							.split(/\s+/)
							.filter((w) => w.length > 0);
						return { words: words.length, characters: content.length };
					});
					const batchResults = await Promise.all(batchPromises);
					results.push(...batchResults);
				}

				// Sum up results
				for (const result of results) {
					totalWords += result.words;
					totalChars += result.characters;
				}
			}

			return { words: totalWords, characters: totalChars };
		} catch (error) {
			throw handleError(error, 'getWordCount');
		}
	}

	async getAllDocuments(includeTrash = false): Promise<ScrivenerDocument[]> {
		return this.tree.getAllDocuments(includeTrash);
	}

	/**
	 * Flat list of every document beneath the folder with the given id
	 * (descendants only, not the folder itself), each with its path threaded.
	 * Returns an empty list when the id is unknown or names a leaf document.
	 */
	async getDocumentsUnderFolder(folderId: string): Promise<ScrivenerDocument[]> {
		return this.tree.getDocumentsUnderFolder(folderId);
	}

	async getProjectStructure(includeTrash = false): Promise<ScrivenerDocument[]> {
		return this.tree.getProjectStructure(includeTrash);
	}

	/** Synopsis and notes files that could not be read; those documents show them as empty. */
	getLoadWarnings(): ArtifactLoadWarning[] {
		return this.tree.getLoadWarnings();
	}

	clearCache(documentId?: string): void {
		if (documentId) {
			this.documentCache.delete(`doc:${documentId}`);
			this.cachedRevisions.delete(documentId);
		} else {
			this.documentCache.clear();
			this.cachedRevisions.clear();
		}
	}

	async close(): Promise<void> {
		this.closing = true;
		clearInterval(this.flushInterval);
		this.closePromise ??= this.writer
			.close()
			.then(() => {
				this.documentCache.clear();
				this.cachedRevisions.clear();
				this.observedRevisions.clear();
			})
			.catch((error) => {
				this.closePromise = undefined;
				throw error;
			});
		return this.closePromise;
	}
}
