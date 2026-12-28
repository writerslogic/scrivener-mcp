import type { SignCredentialRequest } from './services/content-credentials/types.js';
import type { ReviewedPublication } from './services/content-credentials/publication-lineage.js';
/**
 * Scrivener Project class using modular services
 */

import * as path from 'path';
import { homedir } from 'node:os';
import { ContentAnalyzer, ContextAnalyzer } from './analysis/index.js';
import { DOCUMENT_TYPES } from './core/constants.js';

import { createError, ErrorCode } from './core/errors.js';

import { initializeAsyncServices, shutdownAsyncServices } from './handlers/async-handlers.js';
import { DatabaseService } from './handlers/database/index.js';
import { ContextSyncService, type SyncStatus } from './sync/context-sync.js';
import { CleanupManager } from './utils/common.js';
import { readProjectTextFile, SCRIVENER_LIMITS } from './utils/scrivener-utils.js';
import type {
	ScrivenerProjectOptions,
	DocumentSnapshots,
	SnapshotContent,
	WriteFidelityReport,
	ManuscriptBriefing,
	SnapshotComparison,
} from './project-types.js';

import { ensureProjectDataDirectory } from './utils/project-utils.js';

// Import service modules
import { CompilationService } from './services/compilation-service.js';
import { documentIndexer } from './services/document-indexer.js';
import { DocumentManager } from './services/document-manager.js';
import type { ArtifactLoadWarning } from './services/document-tree.js';
import { MetadataManager } from './services/metadata-manager.js';

import { buildCompileMetadata, type CompileMetadata } from './services/compile-settings.js';
import type { SnapshotEntry } from './services/snapshots.js';

import type { ChapterContext } from './analysis/context-analyzer.js';
import type { RTFContent } from './services/parsers/rtf-handler.js';
import type {
	ExportOptions,
	ProjectStatistics,
	ProjectStructure,
	ScrivenerDocument,
	ScrivenerMetadata,
} from './types/index.js';

import { getLogger } from './core/logger.js';
import { ProjectLoader } from './services/project-loader.js';
import { ProjectSnapshots } from './services/project-snapshots.js';
import { ProjectReports } from './services/project-reports.js';
import { ProjectExporter } from './services/project-exporter.js';
import { ProjectMetadataEditor } from './services/project-metadata-editor.js';
import { flattenDocuments } from './services/document-tree.js';
import { localDate } from './services/writing-history.js';
import { BinderEditor } from './services/binder-editor.js';
import { exposeXmlAttributes } from './utils/scrivener-xml.js';
import { ProjectContent, type ManuscriptDocument } from './services/project-content.js';
import { ProjectContextBridge } from './services/project-context-bridge.js';
import { ProjectTrash } from './services/project-trash.js';
import { ProjectWriter } from './services/project-writer.js';
import { ProjectDocumentInfo } from './services/project-document-info.js';
import type { WriteOptions } from './services/project-writer.js';
import { PersistentStore } from './services/editorial/persistent-store.js';
import { ProjectSource } from './services/editorial/project-source.js';
import {
	manuscriptDocuments,
	registerProject,
	resolveRegisteredProject,
} from './services/editorial/project-registry.js';
import { ChangeImpactService } from './services/editorial/change-impact.js';
import { ReviewService } from './services/editorial/review-service.js';
import { SeriesBible } from './services/editorial/series-bible.js';
import { ContinuityService } from './services/editorial/continuity-service.js';
import { PassageSearch } from './services/editorial/passage-search.js';
import { WorkflowService } from './services/editorial/workflow-service.js';
import { NarrativeAnalysis } from './services/editorial/narrative-analysis.js';
import { RelationshipEngine } from './services/relationship-engine.js';
import type { PresetOptions } from './services/export/export-presets.js';

export interface EditorialServices {
	source: ProjectSource;
	store: PersistentStore;
	seriesStore: PersistentStore;
	review: ReviewService;
	impact: ChangeImpactService;
	bible: SeriesBible;
	continuity: ContinuityService;
	search: PassageSearch;
	workflows: WorkflowService;
	narrative: NarrativeAnalysis;
	relationships: RelationshipEngine;
}

export interface StructuralWriteOptions {
	force?: boolean;
	dryRun?: boolean;
	expectedRevision?: string;
}

export interface StructuralWriteResult {
	dryRun: boolean;
	expectedRevision: string;
}

const logger = getLogger('scrivener-project');

export type {
	ScrivenerProjectOptions,
	DocumentSnapshots,
	SnapshotContent,
	WriteFidelityReport,
	ManuscriptBriefing,
	SnapshotComparison,
} from './project-types.js';

export class ScrivenerProject {
	private editorial?: EditorialServices;
	private closePromise?: Promise<void>;
	private readonly releasedResources = new Set<string>();
	private savedRefresh?: Promise<void>;
	private documentInfo: ProjectDocumentInfo;
	private writer: ProjectWriter;
	private trash: ProjectTrash;
	private contextBridge: ProjectContextBridge;
	private content: ProjectContent;
	private metadataEditor: ProjectMetadataEditor;
	private exporter: ProjectExporter;
	private reports: ProjectReports;
	private snapshots: ProjectSnapshots;
	private projectPath: string;
	private documentManager: DocumentManager;
	private projectLoader: ProjectLoader;
	private compilationService: CompilationService;
	private metadataManager: MetadataManager;
	private databaseService: DatabaseService;
	private contentAnalyzer: ContentAnalyzer;
	private contextAnalyzer?: ContextAnalyzer;
	private contextSync?: ContextSyncService;
	private cleanupManager: CleanupManager;
	private options: ScrivenerProjectOptions;
	private indexInitialized = false;
	constructor(projectPath: string, options: ScrivenerProjectOptions = {}) {
		this.projectPath = path.resolve(projectPath);
		const { hhmSystem: _legacyMemory, ...projectOptions } = options;
		this.options = {
			autoSave: false,
			autoBackup: false,
			cacheSize: 50,
			syncInterval: 30000,
			...projectOptions,
		};

		this.documentManager = new DocumentManager(this.projectPath, this.options.readOnly);
		this.projectLoader = new ProjectLoader(this.projectPath, {
			readOnly: this.options.readOnly,
			autoBackup: this.options.autoBackup,
			scrivxPath: this.options.scrivxPath,
		});
		this.compilationService = new CompilationService();
		this.metadataManager = new MetadataManager(
			() => this.projectLoader.getProjectStructure()?.ScrivenerProject
		);
		this.databaseService = new DatabaseService(this.projectPath);
		this.contentAnalyzer = new ContentAnalyzer();
		this.cleanupManager = new CleanupManager();

		this.cleanupManager.register(async () => {
			await this.close();
		});

		this.snapshots = new ProjectSnapshots(
			this.projectPath,
			(includeTrash) => this.getAllDocuments(includeTrash),
			(documentId) => this.readDocument(documentId)
		);

		this.reports = new ProjectReports(
			this.projectPath,
			this.documentManager,
			this.compilationService,
			(documentId) => this.readDocument(documentId),
			() => this.getProjectMetadata(),
			() => this.getCompileMetadata(),
			this.databaseService
		);

		this.exporter = new ProjectExporter(
			this.compilationService,
			() => this.getProjectStructure(),
			() => this.getProjectMetadata(),
			(documentId) => this.readDocument(documentId),
			this.projectPath,
			(documentId) => this.documentManager.readDocumentRaw(documentId),
			() => this.getCompileMetadata(),
			this.documentManager.getMutationCoordinator()
		);

		this.metadataEditor = new ProjectMetadataEditor(
			this.projectPath,
			this.projectLoader,
			this.metadataManager,
			async (structure, files) => {
				await this.projectLoader.saveProjectWithMetadata(structure, files);
				this.documentManager.setProjectStructure(structure);
			},
			() => this.indexInitialized
		);

		this.content = new ProjectContent(
			this.documentManager,
			this.compilationService,
			(documentId) => this.readDocument(documentId),
			(includeTrash) => this.getAllDocuments(includeTrash),
			(documentId) => this.getDocumentInfo(documentId),
			() => this.getCompileMetadata()
		);

		this.contextBridge = new ProjectContextBridge(
			this.projectPath,
			this.databaseService,
			() => this.contextSync,
			() => this.contextAnalyzer,
			(includeTrash) => this.getAllDocuments(includeTrash),
			(documentId) => this.readDocument(documentId),
			(documentId) => this.getDocumentInfo(documentId),
			() => this.indexInitialized
		);

		this.trash = new ProjectTrash(
			this.compilationService,
			(documentId) => this.readDocument(documentId),
			(includeTrash) => this.getProjectStructure(includeTrash)
		);

		this.writer = new ProjectWriter(
			this.projectPath,
			this.documentManager,
			undefined,
			(documentId) => this.markDocumentChanged(documentId),
			(documentId) => this.getDocumentInfo(documentId),
			this.options.readOnly ?? false,
			(structure, documents) =>
				this.projectLoader.saveProjectWithDocuments(structure, documents),
			(documentId, words, operationId) =>
				this.recordWordsWritten(documentId, words, operationId)
		);

		this.documentInfo = new ProjectDocumentInfo(
			this.documentManager,
			this.compilationService,
			(includeTrash) => this.getProjectStructure(includeTrash),
			() => this.indexInitialized,
			(documentIds) => this.contextBridge.countWords(documentIds)
		);
	}

	/**
	 * Loads only the binder: enough for editorial services and document reads. Unlike
	 * loadProject() it builds no search index, starts no background services and writes no
	 * database or context files into the manuscript.
	 */
	async loadStructure(): Promise<void> {
		this.documentManager
			.getMutationCoordinator()
			.assertProjectPath(path.join(this.projectPath, '.scrivener-mcp'));

		await ensureProjectDataDirectory(this.projectPath);

		const structure = await this.projectLoader.loadProject();
		this.documentManager.setProjectStructure(structure);
	}

	async loadProject(): Promise<void> {
		logger.info('Loading Scrivener project');
		await this.loadStructure();

		const documents = await this.getProjectStructure();
		await documentIndexer.buildIndex(documents);
		this.indexInitialized = true;
		logger.info('Document index built');

		await this.databaseService.initialize();

		await initializeAsyncServices({
			projectPath: this.projectPath,
			continuity: (options) => this.getEditorialServices().continuity.analyze(options),
			source: () => this.getEditorialServices().source,
			databasePath: path.join(this.projectPath, 'scrivener.db'),
			openaiApiKey: process.env.OPENAI_API_KEY,
		});

		this.contextAnalyzer = new ContextAnalyzer(this.databaseService, this.contentAnalyzer);

		this.contextSync = new ContextSyncService(
			this.projectPath,
			this.databaseService,
			this.contextAnalyzer,
			{
				autoSync: true,
				syncInterval: this.options.syncInterval || 30000,
				contextFileFormat: 'both',
				includeAnalysis: true,
				includeRelationships: true,
			}
		);

		// Perform initial sync with the documents just listed for the index.
		await this.performInitialSync(flattenDocuments(documents));
		logger.info('Project loaded successfully');
	}

	async saveProject(options: Pick<WriteOptions, 'force'> = {}): Promise<void> {
		await this.ensureWritable(options.force);
		await this.persistProject();
	}

	private async persistProject(
		structure = this.projectLoader.getProjectStructure()
	): Promise<void> {
		await this.projectLoader.saveProject(structure);
	}

	async getProjectStructure(includeTrash = false): Promise<ScrivenerDocument[]> {
		await this.refreshSavedStructure();
		return await this.documentManager.getProjectStructure(includeTrash);
	}

	async getAllDocuments(includeTrash = false): Promise<ScrivenerDocument[]> {
		await this.refreshSavedStructure();
		return await this.documentManager.getAllDocuments(includeTrash);
	}

	async getDocumentsUnderFolder(folderId: string): Promise<ScrivenerDocument[]> {
		await this.refreshSavedStructure();
		return await this.documentManager.getDocumentsUnderFolder(folderId);
	}

	// Document operations
	async readDocument(documentId: string): Promise<string> {
		return await this.documentManager.readDocument(documentId);
	}

	async readDocumentFormatted(documentId: string): Promise<RTFContent> {
		return await this.documentManager.readDocumentFormatted(documentId);
	}

	async readDocumentFormattedVersion(
		documentId: string
	): Promise<{ content: RTFContent; revision: string; exists: boolean }> {
		return this.documentManager.readDocumentFormattedVersion(documentId);
	}

	async ensureWritable(force = false): Promise<void> {
		return this.writer.ensureWritable(force);
	}

	async writeDocument(
		documentId: string,
		content: string | RTFContent,
		options: WriteOptions = {}
	): Promise<void> {
		return this.writer.writeDocument(documentId, content, options);
	}

	/**
	 * Replace a document's text while preserving all Scrivener RTF the edit did not
	 * touch (stylesheet, style refs, images, footnotes, `\Scrv_` groups). Splices the
	 * changed span into the original raw RTF and commits ONLY if re-parsing the result
	 * yields exactly the intended text; otherwise it snapshots and falls back to a full
	 * regenerate. When the changed span dropped non-round-trippable content it also
	 * snapshots first, so the writer always has a native rollback point. Returns a
	 * report of what happened.
	 */
	async writeDocumentPreserving(
		documentId: string,
		newText: string,
		options: WriteOptions = {}
	): Promise<WriteFidelityReport> {
		return this.writer.writeDocumentPreserving(documentId, newText, options);
	}

	async readDocumentVersion(
		documentId: string
	): Promise<{ text: string; revision: string; exists: boolean }> {
		return this.documentManager.readDocumentVersion(documentId);
	}

	getEditorialServices(): EditorialServices {
		if (this.editorial) return this.editorial;
		this.documentManager
			.getMutationCoordinator()
			.assertProjectPath(path.join(this.projectPath, '.scrivener-mcp', 'editorial.sqlite'));
		const store = new PersistentStore(
			path.join(this.projectPath, '.scrivener-mcp', 'editorial.sqlite')
		);
		const seriesStore = new PersistentStore(
			path.join(
				process.env.SCRIVENER_DATA_DIR || path.join(homedir(), '.scrivener-mcp'),
				'series.sqlite'
			)
		);
		try {
			const source = new ProjectSource(
				this.projectPath,
				store,
				async () => {
					if (await this.isProjectModified()) await this.refreshProject();
					return manuscriptDocuments(await this.getProjectStructure());
				},
				(id) => this.documentManager.readDocumentRaw(id),
				() => this.getAllDocuments()
			);
			registerProject(seriesStore, source);
			const review = new ReviewService(
				this.documentManager,
				this.writer,
				store,
				async (id) => {
					const document = (await this.getAllDocuments()).find(
						(item) => item.id === id && item.type === 'Text'
					);
					if (!document)
						throw new Error(
							'Review target is not an active text document in the selected project'
						);
				}
			);
			const bible = new SeriesBible(source, store, seriesStore, (id) =>
				id === source.projectId
					? Promise.resolve(source)
					: resolveRegisteredProject(seriesStore, id)
			);
			const continuity = new ContinuityService(source, store, bible);
			const impact = new ChangeImpactService(source, store, bible, continuity, review);
			const search = new PassageSearch(source, store);
			const narrative = new NarrativeAnalysis(source, store, () => bible.analysisCanon());
			const relationships = new RelationshipEngine(source, store, () =>
				this.databaseService.getNeo4j()
			);
			const workflows = new WorkflowService(source, store, search, {
				analyzeDocument: (document) => narrative.analyzeDocument(document),
				suggestEdits: (document) => narrative.suggestEdits(document),
				propose: (input) => review.propose(input),
				auditContinuity: (input) => continuity.analyze(input),
				exportBeta: (input) => this.exporter.exportWorkflowPreset(input),
			});
			this.editorial = {
				source,
				store,
				seriesStore,
				review,
				impact,
				bible,
				continuity,
				search,
				workflows,
				narrative,
				relationships,
			};
			return this.editorial;
		} catch (error) {
			seriesStore.close();
			store.close();
			throw error;
		}
	}

	async signReviewedPublication(input: SignCredentialRequest, selection: ReviewedPublication) {
		if (this.options.readOnly) throw new Error('Project was opened read-only');
		const { workflows, review } = this.getEditorialServices();
		return this.exporter.signReviewedPublication(input, selection, workflows, review);
	}

	async preflightExport(options: PresetOptions) {
		return this.exporter.preflight(options);
	}

	async exportManuscript(options: PresetOptions, outputPath?: string) {
		return this.exporter.exportPreset(options, outputPath);
	}

	async createDocument(
		title: string,
		content = '',
		parentId?: string,
		type: 'Text' | 'Folder' = DOCUMENT_TYPES.TEXT,
		options: Pick<WriteOptions, 'force'> = {}
	): Promise<string> {
		return this.writer.createDocument(title, content, parentId, type, options);
	}

	async deleteDocument(
		documentId: string,
		options: StructuralWriteOptions = {}
	): Promise<StructuralWriteResult> {
		return this.editBinder((editor) => editor.deleteDocument(documentId), options);
	}

	async renameDocument(
		documentId: string,
		newTitle: string,
		options: StructuralWriteOptions = {}
	): Promise<StructuralWriteResult> {
		return this.editBinder((editor) => editor.renameDocument(documentId, newTitle), options);
	}

	async moveDocument(
		documentId: string,
		newParentId: string | null,
		position?: number,
		options: StructuralWriteOptions = {}
	): Promise<StructuralWriteResult> {
		return this.editBinder(
			(editor) => editor.moveDocument(documentId, newParentId, position),
			options
		);
	}

	private async editBinder(
		edit: (editor: BinderEditor) => Promise<void>,
		options: StructuralWriteOptions
	): Promise<StructuralWriteResult> {
		if (options.dryRun !== undefined && typeof options.dryRun !== 'boolean')
			throw new Error('dryRun must be a boolean');
		const expectedRevision = options.expectedRevision ?? this.projectLoader.getLoadedRevision();
		if (
			!/^[a-f0-9]{64}$/.test(expectedRevision) ||
			expectedRevision !== this.projectLoader.getLoadedRevision()
		)
			throw new Error('Stale binder revision; refresh the structural plan');
		const structure = this.projectLoader.getProjectStructure();
		if (!structure) throw new Error('Project is not loaded');
		const candidate = structuredClone(structure);
		exposeXmlAttributes(candidate);
		const editor = new BinderEditor(
			() => candidate,
			async () => {
				throw new Error(
					'Structural edits cannot create content outside a compound creation'
				);
			}
		);
		if (!options.dryRun) await this.ensureWritable(options.force);
		await edit(editor);
		if (options.dryRun) {
			if (
				expectedRevision !== this.projectLoader.getLoadedRevision() ||
				(await this.projectLoader.isProjectModified())
			)
				throw new Error('Stale binder revision; refresh the structural plan');
		} else {
			await this.projectLoader.saveProject(candidate, expectedRevision);
			this.documentManager.setProjectStructure(candidate);
			if (this.indexInitialized)
				await documentIndexer.buildIndex(await this.documentManager.getProjectStructure());
		}
		return { dryRun: options.dryRun ?? false, expectedRevision };
	}

	async getWordCount(documentId?: string): Promise<{ words: number; characters: number }> {
		return await this.documentManager.getWordCount(documentId);
	}

	/** Logs an applied edit toward writing goals. The edit is already saved, so failing here only warns. */
	private async recordWordsWritten(
		documentId: string,
		words: number,
		operationId: string
	): Promise<void> {
		if (words === 0) return;
		try {
			const date = localDate(new Date());
			await this.databaseService.recordDocumentWords({
				date,
				documentId,
				words,
				operationId,
			});
		} catch (error) {
			logger.warn('Words written were not counted toward writing goals', {
				documentId,
				error,
			});
		}
	}

	/** Net draft words written per local day; see ProjectReports.getDraftWordsByDay. */
	async getDraftWordsByDay(
		from: string,
		to: string
	): Promise<{ days: Map<string, number>; warning?: string }> {
		await this.refreshSavedStructure();
		return this.reports.getDraftWordsByDay(from, to);
	}

	async getTotalWordCount(): Promise<number> {
		const count = await this.documentManager.getWordCount();
		return count.words;
	}

	// Compilation operations
	async compileDocuments(
		documentIds: string[],
		separator = '\n\n---\n\n',
		outputFormat: 'text' | 'markdown' | 'html' | 'latex' | 'json' = 'text'
	): Promise<string | object> {
		return this.content.compileDocuments(documentIds, separator, outputFormat);
	}

	/**
	 * Deterministically compile the binder into a structured manuscript, applying
	 * the binder hierarchy as headings and a scene separator between sibling
	 * documents. Needs no AI/API key. Optionally scoped to a folder's descendants.
	 * Reflects the binder structure, not Scrivener's compile-format section layouts.
	 */
	async compileStructured(
		options: {
			rootFolderId?: string;
			outputFormat?: 'text' | 'markdown' | 'html';
			sceneSeparator?: string;
			includeTitles?: boolean;
			includeExcluded?: boolean;
			/** Apply this compile format's standard section-layout behavior (see CompilationService.compileStructured). */
			compileFormatId?: string;
		} = {}
	): Promise<{ text: string; documentCount: number }> {
		return this.content.compileStructured(options);
	}

	/**
	 * The manuscript's Text documents in binder order, with content -- the same
	 * scope and ordering as compileStructured, but keeping each document's id
	 * (compileStructured's StructuredEntry drops it once headings are flattened
	 * into a single string). Used by scene-sequenced analyzers that need to
	 * attribute a finding back to a document.
	 */
	async getManuscriptDocuments(includeExcluded = false): Promise<ManuscriptDocument[]> {
		return this.content.getManuscriptDocuments(includeExcluded);
	}

	async searchContent(
		query: string,
		options?: {
			caseSensitive?: boolean;
			regex?: boolean;
			searchMetadata?: boolean;
			includeTrash?: boolean;
		}
	): Promise<Array<{ documentId: string; title: string; matches: string[] }>> {
		return this.content.searchContent(query, options);
	}

	async exportProject(
		format: string,
		outputPath?: string,
		options?: Partial<ExportOptions>
	): Promise<unknown> {
		return this.exporter.exportProject(format, outputPath, options);
	}

	async getStatistics(): Promise<ProjectStatistics> {
		return this.reports.getStatistics();
	}

	/**
	 * A single "where am I?" orientation of the manuscript: total words against
	 * the project's draft target (with percent-to-goal and deadline), document and
	 * folder counts, the per-status and per-label breakdown, and the longest and
	 * shortest documents. Composes getStatistics with the project's word targets so
	 * a caller does not have to stitch several tools together after open_project.
	 */
	async getManuscriptBriefing(): Promise<ManuscriptBriefing> {
		return this.reports.getManuscriptBriefing();
	}

	// Metadata operations
	async updateMetadata(
		documentId: string,
		metadata: Record<string, unknown>,
		options: Pick<WriteOptions, 'force'> = {}
	): Promise<void> {
		metadata = structuredClone(metadata);
		await this.ensureWritable(options.force);
		return this.metadataEditor.updateMetadata(documentId, metadata);
	}

	async updateDocumentMetadata(
		documentId: string,
		metadata: {
			synopsis?: string;
			notes?: string;
			label?: string;
			status?: string;
			customMetadata?: Record<string, string>;
		},
		options: Pick<WriteOptions, 'force'> = {}
	): Promise<void> {
		metadata = structuredClone(metadata);
		await this.ensureWritable(options.force);
		return this.metadataEditor.updateDocumentMetadata(documentId, metadata);
	}

	async updateSynopsisAndNotes(
		documentId: string,
		synopsis?: string,
		notes?: string,
		options: Pick<WriteOptions, 'force'> = {}
	): Promise<void> {
		await this.ensureWritable(options.force);
		return this.metadataEditor.updateSynopsisAndNotes(documentId, synopsis, notes);
	}

	async batchUpdateSynopsisAndNotes(
		updates: Array<{
			documentId: string;
			synopsis?: string;
			notes?: string;
		}>,
		options: Pick<WriteOptions, 'force'> = {}
	): Promise<Array<{ documentId: string; success: boolean; error?: string }>> {
		await this.ensureWritable(options.force);
		return this.metadataEditor.batchUpdateSynopsisAndNotes(updates);
	}

	async getProjectMetadata(): Promise<ScrivenerMetadata> {
		const structure = this.projectLoader.getProjectStructure();
		if (!structure) {
			return {};
		}
		return this.metadataManager.getProjectMetadata(structure);
	}

	/**
	 * Read Scrivener's compile-format definitions (Settings/compile.xml) and the
	 * project taxonomy (labels, statuses, collections, section types) as
	 * read-only metadata. Absent compile.xml leaves taxonomy available; unsafe or
	 * unreadable files fail without exposing their contents.
	 */
	async getCompileMetadata(): Promise<CompileMetadata> {
		const structure = this.projectLoader.getProjectStructure();
		const scrivenerProject = structure?.ScrivenerProject;

		const compileXml = await readProjectTextFile(
			this.projectPath,
			path.join(this.projectPath, 'Settings', 'compile.xml'),
			{ maxBytes: SCRIVENER_LIMITS.MAX_CONTENT_SIZE, optional: true }
		);

		return buildCompileMetadata(scrivenerProject, compileXml);
	}

	/**
	 * List document snapshots stored in the project's `Snapshots/` directory,
	 * for one document (`documentId`) or the whole project. Read-only metadata:
	 * each entry carries the owning document's id and title, the snapshot id
	 * (used by `readSnapshot`), its recorded title, and its date. Returns an
	 * empty array when the project or document has no snapshots.
	 */
	async listSnapshots(documentId?: string): Promise<DocumentSnapshots[]> {
		return this.snapshots.listSnapshots(documentId);
	}

	/**
	 * Create a Scrivener-native snapshot of a document's current content, restorable
	 * from Scrivener's own Snapshots browser. Use this before a lossy edit to give
	 * the writer a native rollback point. Requires the document to have content.
	 */
	async takeSnapshot(
		documentId: string,
		title = 'Snapshot',
		options: Pick<WriteOptions, 'force'> = {}
	): Promise<SnapshotEntry> {
		await this.ensureWritable(options.force);
		return this.snapshots.takeSnapshot(documentId, title);
	}

	/**
	 * Read the text of a single snapshot. `snapshotId` must name an actual
	 * snapshot of `documentId` (as returned by `listSnapshots`); unknown ids
	 * throw NOT_FOUND rather than reading outside the snapshot set. Returns the
	 * snapshot's title, date, plain text, and word count.
	 */
	async readSnapshot(documentId: string, snapshotId: string): Promise<SnapshotContent> {
		return this.snapshots.readSnapshot(documentId, snapshotId);
	}

	/**
	 * Compare a snapshot against the document's current text, or against another
	 * snapshot when `againstSnapshotId` is given. Returns a paragraph-level diff
	 * (added/removed paragraphs) and the net word-count change — the "what did I
	 * change since this version?" question snapshots exist to answer.
	 */
	async compareSnapshot(
		documentId: string,
		snapshotId: string,
		againstSnapshotId?: string
	): Promise<SnapshotComparison> {
		return this.snapshots.compareSnapshot(documentId, snapshotId, againstSnapshotId);
	}

	// Project management
	async refreshProject(): Promise<void> {
		this.documentManager.clearCache();
		const structure = await this.projectLoader.reloadProject();
		this.documentManager.setProjectStructure(structure);
		if (this.indexInitialized)
			await documentIndexer.buildIndex(await this.documentManager.getProjectStructure());
	}

	private async refreshSavedStructure(): Promise<void> {
		if (!(await this.projectLoader.isProjectModified())) return;
		this.savedRefresh ??= this.refreshProject().finally(() => {
			this.savedRefresh = undefined;
		});
		await this.savedRefresh;
	}

	/** Synopsis and notes files too large to read; those documents show them as empty. */
	getLoadWarnings(): ArtifactLoadWarning[] {
		return this.documentManager.getLoadWarnings();
	}

	async isProjectModified(): Promise<boolean> {
		return await this.projectLoader.isProjectModified();
	}

	clearCache(documentId?: string): void {
		this.documentManager.clearCache(documentId);
	}

	// Database and analysis
	getDatabaseService(): DatabaseService {
		return this.databaseService;
	}

	getContextAnalyzer(): ContextAnalyzer | undefined {
		return this.contextAnalyzer;
	}

	getContextSync(): ContextSyncService | undefined {
		return this.contextSync;
	}

	async analyzeChapterEnhanced(documentId: string): Promise<ChapterContext> {
		return this.contextBridge.analyzeChapterEnhanced(documentId);
	}

	async buildStoryContext(): Promise<unknown> {
		return this.contextBridge.buildStoryContext();
	}

	getSyncStatus(): SyncStatus | { enabled: false; message: string } {
		return this.contextBridge.getSyncStatus();
	}

	markDocumentChanged(documentId: string): void {
		return this.contextBridge.markDocumentChanged(documentId);
	}

	async exportContextFiles(exportPath: string): Promise<void> {
		return this.contextBridge.exportContextFiles(exportPath);
	}

	async getDocumentInfo(documentId: string): Promise<{
		document: ScrivenerDocument | null;
		path: Array<{ id: string; title: string; type: string }>;
		metadata: Record<string, string>;
		location: 'active' | 'trash' | 'unknown';
	}> {
		await this.refreshSavedStructure();
		return this.documentInfo.getDocumentInfo(documentId);
	}

	async getTrashDocuments(): Promise<ScrivenerDocument[]> {
		return this.trash.getTrashDocuments();
	}

	async searchTrash(
		query: string,
		options?: { caseSensitive?: boolean; regex?: boolean }
	): Promise<Array<{ documentId: string; title: string; matches: string[] }>> {
		return this.trash.searchTrash(query, options);
	}

	async recoverFromTrash(
		documentId: string,
		targetParentId?: string,
		options: StructuralWriteOptions = {}
	): Promise<StructuralWriteResult> {
		return this.editBinder(
			(editor) => editor.recoverFromTrash(documentId, targetParentId),
			options
		);
	}

	async getProjectStructureLimited(options?: {
		maxDepth?: number;
		folderId?: string;
		includeTrash?: boolean;
		summaryOnly?: boolean;
	}): Promise<ProjectStructure> {
		return this.documentInfo.getProjectStructureLimited(options);
	}

	async getDocumentAnnotations(documentId: string): Promise<Map<string, string>> {
		return this.documentInfo.getDocumentAnnotations(documentId);
	}

	// Compatibility aliases for handlers
	async getDocument(documentId: string): Promise<ScrivenerDocument> {
		const info = await this.getDocumentInfo(documentId);
		const doc = await this.readDocument(documentId);

		if (!info.document) {
			throw createError(ErrorCode.NOT_FOUND, `Document ${documentId} not found`);
		}

		return {
			...info.document,
			content: doc || '',
		};
	}

	async getStructure(options?: {
		includeContent?: boolean;
		maxDepth?: number;
	}): Promise<ProjectStructure> {
		return this.getProjectStructureLimited(options);
	}

	get metadata(): ScrivenerMetadata {
		return {
			draftFolder: 'draft', // Default draft folder ID
		};
	}

	get title(): string {
		return this.metadataManager?.getProjectTitle() || 'Untitled Project';
	}

	get structure(): Promise<ProjectStructure> {
		// Alias for getStructure
		return this.getStructure();
	}

	private async performInitialSync(documents?: readonly ScrivenerDocument[]): Promise<void> {
		return this.contextBridge.performInitialSync(documents);
	}

	close(): Promise<void> {
		if (!this.closePromise)
			this.closePromise = this.closeResources().finally(() => {
				this.closePromise = undefined;
			});
		return this.closePromise;
	}

	private async closeResources(): Promise<void> {
		logger.info('Closing Scrivener project');
		const failures: unknown[] = [];
		const release = async (
			name: string,
			operation: () => unknown | Promise<unknown>
		): Promise<boolean> => {
			if (this.releasedResources.has(name)) return true;
			try {
				await operation();
				this.releasedResources.add(name);
				return true;
			} catch (error) {
				failures.push(error);
				return false;
			}
		};
		const workflowsClosed = await release('workflows', () => this.editorial?.workflows.close());
		const queueClosed = await release('queue', () => shutdownAsyncServices());
		if (this.editorial) {
			const editorial = this.editorial;
			const narrativeClosed = await release('narrative', () => editorial.narrative.close());
			const searchClosed = await release('search', () => editorial.search.close());
			if (workflowsClosed && narrativeClosed && searchClosed) {
				const seriesClosed = await release('series-store', () =>
					editorial.seriesStore.close()
				);
				const storeClosed = await release('editorial-store', () => editorial.store.close());
				if (seriesClosed && storeClosed) this.editorial = undefined;
			}
		}
		await release('document-index', async () => {
			if (this.indexInitialized) {
				await documentIndexer.flushChanges();
				documentIndexer.dispose();
				this.indexInitialized = false;
			}
		});
		const syncClosed = await release('context-sync', () => this.contextSync?.close());
		await release('content-analyzer', () => this.contentAnalyzer.dispose());
		await release('documents', () => this.documentManager.close());
		await release('project-loader', () => this.projectLoader.close());
		if (queueClosed && syncClosed)
			await release('database', () => this.databaseService.close());
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1)
			throw new AggregateError(failures, 'Project resources failed to close');
		logger.info('Project closed');
	}
}
