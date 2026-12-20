import { getLogger } from '../core/logger.js';
import type { ContextAnalyzer } from '../analysis/index.js';
import { DOCUMENT_TYPES } from '../core/constants.js';
import { createError, ErrorCode } from '../core/errors.js';
import type { DatabaseService } from '../handlers/database/index.js';
import type { ContentStats, DocumentSyncData } from '../handlers/database/database-sync.js';
import { lstat } from 'node:fs/promises';
import type { ContextSyncService } from '../sync/context-sync.js';
import { type SyncStatus } from '../sync/context-sync.js';
import { getDocumentPath } from '../utils/scrivener-utils.js';
import { documentIndexer } from './document-indexer.js';
import type {
	ScrivenerDocument as AnalyzerDocument,
	ChapterContext,
} from '../analysis/context-analyzer.js';
import type { ScrivenerDocument } from '../types/index.js';
import type { ScrivenerProject } from '../scrivener-project.js';

const logger = getLogger('scrivener-project');

/**
 * Part of every content signature. Change it when the text readDocument returns or the word
 * count changes, so counts recorded by the old method are taken again.
 */
const COUNT_METHOD = 'count-v1';

/** Context analysis, context-file sync and the project-to-database sync. */
export class ProjectContextBridge {
	constructor(
		private readonly projectPath: string,
		private readonly databaseService: DatabaseService,
		private readonly getContextSync: () => ContextSyncService | undefined,
		private readonly getContextAnalyzer: () => ContextAnalyzer | undefined,
		private readonly getAllDocuments: (includeTrash?: boolean) => Promise<ScrivenerDocument[]>,
		private readonly readDocument: (documentId: string) => Promise<string>,
		private readonly getDocumentInfo: ScrivenerProject['getDocumentInfo'],
		private readonly isIndexInitialized: () => boolean
	) {}

	private get contextSync(): ContextSyncService | undefined {
		return this.getContextSync();
	}

	private get contextAnalyzer(): ContextAnalyzer | undefined {
		return this.getContextAnalyzer();
	}

	private get indexInitialized(): boolean {
		return this.isIndexInitialized();
	}

	async analyzeChapterEnhanced(documentId: string): Promise<ChapterContext> {
		if (!this.contextAnalyzer) {
			throw createError(ErrorCode.INVALID_STATE, 'Context analyzer not initialized');
		}

		const document = await this.getDocumentInfo(documentId);
		if (!document.document) {
			throw createError(ErrorCode.NOT_FOUND, `Document ${documentId} not found`);
		}

		const content = await this.readDocument(documentId);
		const allDocuments = await this.getAllDocuments();

		const addCharCount = (doc: ScrivenerDocument): AnalyzerDocument => ({
			id: doc.id,
			title: doc.title,
			type: doc.type,
			synopsis: doc.synopsis,
			notes: doc.notes,
			characterCount: doc.content?.length || 0,
			wordCount: doc.wordCount || 0,
			children: doc.children?.map(addCharCount),
		});
		const documentsWithCharCount = allDocuments.map(addCharCount);
		const documentWithCharCount = addCharCount(document.document);
		return (await this.contextAnalyzer.analyzeChapter(
			documentWithCharCount,
			content,
			documentsWithCharCount
		)) as ChapterContext;
	}

	async buildStoryContext(): Promise<unknown> {
		if (!this.contextAnalyzer) {
			throw createError(ErrorCode.INVALID_STATE, 'Context analyzer not initialized');
		}

		const documents = await this.getAllDocuments();
		const contexts = [];

		for (const doc of documents) {
			if (doc.type === DOCUMENT_TYPES.TEXT) {
				const context = await this.contextAnalyzer.getChapterContext(doc.id);
				if (context) {
					contexts.push(context);
				}
			}
		}

		return await this.contextAnalyzer.buildStoryContext(contexts);
	}

	getSyncStatus(): SyncStatus | { enabled: false; message: string } {
		if (!this.contextSync) {
			return {
				enabled: false,
				message: 'Context sync not initialized',
			};
		}
		return this.contextSync.getSyncStatus();
	}

	markDocumentChanged(documentId: string): void {
		if (this.indexInitialized) {
			documentIndexer.markDocumentChanged(documentId);
		}

		// Also track in context sync if available
		if (this.contextSync) {
			this.contextSync.markDocumentChanged(documentId);
		}
	}

	async exportContextFiles(exportPath: string): Promise<void> {
		if (!this.contextSync) {
			throw createError(ErrorCode.INVALID_STATE, 'Context sync not initialized');
		}
		await this.contextSync.exportContextFiles(exportPath);
	}

	/**
	 * Copies every document into the database. Pass the documents when the caller has just
	 * listed them, to avoid listing the binder again.
	 */
	async performInitialSync(documents?: readonly ScrivenerDocument[]): Promise<void> {
		const allDocs = documents ?? (await this.getAllDocuments());
		const BATCH_SIZE = 50;

		const syncErrors: Array<{ docId: string; error: string }> = [];
		const message = (error: unknown) =>
			error instanceof Error ? error.message : String(error);
		const rows: DocumentSyncData[] = [];
		let known: ReadonlyMap<string, ContentStats> = new Map();
		try {
			known = this.databaseService.readContentStats();
		} catch (error) {
			logger.debug('Recounting every document: content stats are unreadable', { error });
		}
		for (let i = 0; i < allDocs.length; i += BATCH_SIZE) {
			const batch = allDocs.slice(i, i + BATCH_SIZE);
			const results = await Promise.allSettled(
				batch.map((doc) => this.documentSyncData(doc, known.get(doc.id)))
			);
			results.forEach((result, j) => {
				if (result.status === 'fulfilled') rows.push(result.value);
				else syncErrors.push({ docId: batch[j].id, error: message(result.reason) });
			});
			logger.debug(
				`Read ${Math.min(i + BATCH_SIZE, allDocs.length)}/${allDocs.length} documents for sync`
			);
		}
		try {
			for (const failure of await this.databaseService.syncDocumentsData(rows))
				syncErrors.push({ docId: failure.id, error: message(failure.error) });
		} catch (error) {
			for (const row of rows) syncErrors.push({ docId: row.id, error: message(error) });
		}
		if (syncErrors.length > 0) {
			logger.error(`Database sync completed with ${syncErrors.length} error(s)`, {
				syncErrors,
			});
		}
	}

	/**
	 * Counts a text document's words and characters. When its content file still has the
	 * signature recorded with the last counts, those counts are reused without reading it.
	 */
	private async documentSyncData(
		doc: ScrivenerDocument,
		known: ContentStats | undefined
	): Promise<DocumentSyncData> {
		let wordCount = 0;
		let characterCount = 0;
		let contentSignature: string | undefined;

		if (doc.type === DOCUMENT_TYPES.TEXT) {
			// Taken before the read, so a change during the read is seen at the next sync.
			contentSignature = await this.contentSignature(doc.id);
			if (contentSignature !== undefined && contentSignature === known?.signature)
				return this.syncRow(doc, known.wordCount, known.characterCount, contentSignature);
			try {
				const content = await this.readDocument(doc.id);
				const words = content
					.trim()
					.split(/\s+/)
					.filter((w) => w.length > 0);
				wordCount = words.length;
				characterCount = content.length;
			} catch (err) {
				logger.debug('Document has no readable content', { id: doc.id, error: err });
				contentSignature = undefined;
			}
		}

		return this.syncRow(doc, wordCount, characterCount, contentSignature);
	}

	private syncRow(
		doc: ScrivenerDocument,
		wordCount: number,
		characterCount: number,
		contentSignature: string | undefined
	): DocumentSyncData {
		return {
			id: doc.id,
			title: doc.title,
			type: doc.type,
			path: getDocumentPath(this.projectPath, doc.id),
			synopsis: doc.synopsis,
			notes: doc.notes,
			wordCount,
			characterCount,
			contentSignature,
		};
	}

	/** Size, change times and identity of the content file; undefined if it cannot be read. */
	private async contentSignature(documentId: string): Promise<string | undefined> {
		try {
			const stat = await lstat(getDocumentPath(this.projectPath, documentId), {
				bigint: true,
			});
			if (!stat.isFile()) return undefined;
			return [COUNT_METHOD, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(
				':'
			);
		} catch {
			return undefined;
		}
	}
}
