import { createError, ErrorCode } from '../core/errors.js';
import {
	SCRIVENER_LIMITS,
	assertProjectArtifactPath,
	assertValidProjectDocumentId,
	getNotesPath,
	getSynopsisPath,
	parseMetadata,
	readProjectTextFile,
} from '../utils/scrivener-utils.js';
import { documentIndexer } from './document-indexer.js';
import type { MetadataManager } from './metadata-manager.js';
import type { ProjectLoader } from './project-loader.js';
import type { BinderContainer, BinderItem, ProjectStructure } from '../types/internal.js';
import { RTFHandler } from './parsers/rtf-handler.js';
import { spliceRtfText } from './parsers/rtf-splice.js';
import type { ScrivenerDocument } from '../types/index.js';
import { findBinderItemById } from './document-manager-helpers.js';
import { exposeXmlAttributes } from '../utils/scrivener-xml.js';
import type { MetadataFileUpdate } from './editorial/mutation-coordinator.js';
import { readDocumentClassification } from './document-classification.js';

/** Document metadata edits: binder metadata, synopsis/notes files and the index snapshot. */
export class ProjectMetadataEditor {
	constructor(
		private readonly projectPath: string,
		private readonly projectLoader: ProjectLoader,
		private readonly metadataManager: MetadataManager,
		private readonly saveProject: (
			structure: ProjectStructure,
			files: readonly MetadataFileUpdate[]
		) => Promise<void>,
		private readonly isIndexInitialized: () => boolean
	) {}

	private get indexInitialized(): boolean {
		return this.isIndexInitialized();
	}

	// Metadata operations
	async updateMetadata(documentId: string, metadata: Record<string, unknown>): Promise<void> {
		const structure = this.projectLoader.getProjectStructure();
		if (!structure) {
			throw createError(ErrorCode.INVALID_STATE, 'Project not loaded');
		}

		this.validateSynopsisAndNotesPaths(documentId, metadata);
		const nextStructure = structuredClone(structure);
		exposeXmlAttributes(nextStructure);
		const item = this.findBinderItem(
			nextStructure as unknown as Record<string, unknown>,
			documentId
		);
		if (!item) {
			throw createError(ErrorCode.NOT_FOUND, `Document ${documentId} not found`);
		}

		this.metadataManager.updateDocumentMetadata(item, metadata, nextStructure.ScrivenerProject);
		if (metadata.customMetadata) {
			const project = nextStructure.ScrivenerProject;
			if (!project) throw createError(ErrorCode.INVALID_STATE, 'Project root is missing');
			const settings = (project.CustomMetaDataSettings ||= {});
			const fields =
				settings.MetaDataField === undefined
					? []
					: Array.isArray(settings.MetaDataField)
						? settings.MetaDataField
						: [settings.MetaDataField];
			for (const key of Object.keys(
				parseMetadata(item.MetaData?.CustomMetaData?.MetaDataItem)
			)) {
				if (!fields.some((field) => (field.$?.ID ?? field.ID) === key))
					fields.push({
						$: { ID: key, Type: 'Text', Wraps: 'No', Align: 'Left' },
						Title: key,
					});
			}
			settings.MetaDataField = fields;
		}
		const files: MetadataFileUpdate[] = [];
		if (typeof metadata.synopsis === 'string')
			files.push({ documentId, kind: 'synopsis', raw: metadata.synopsis });
		if (typeof metadata.notes === 'string') {
			const raw = await this.notesRtf(documentId, metadata.notes);
			// RTF encoding can expand the text; the saved file must stay readable on load.
			const bytes = Buffer.byteLength(raw, 'utf8');
			if (bytes > SCRIVENER_LIMITS.MAX_NOTES_BYTES)
				throw createError(
					ErrorCode.INVALID_INPUT,
					{ documentId, bytes, maxBytes: SCRIVENER_LIMITS.MAX_NOTES_BYTES },
					`Notes too long once saved as RTF (${bytes} bytes; max ${SCRIVENER_LIMITS.MAX_NOTES_BYTES} bytes)`
				);
			files.push({ documentId, kind: 'notes', raw });
		}
		await this.saveProject(nextStructure, files);
		const classification = readDocumentClassification(
			item.MetaData ?? {},
			nextStructure.ScrivenerProject
		);
		this.patchDocumentIndex(documentId, {
			...metadata,
			...(metadata.label !== undefined ? { label: classification.label ?? '' } : {}),
			...(metadata.status !== undefined ? { status: classification.status ?? '' } : {}),
		});
	}

	/** Keeps the saved notes' formatting: unchanged text keeps its bytes, edits splice into them. */
	private async notesRtf(documentId: string, notes: string): Promise<string> {
		const handler = new RTFHandler();
		const saved = await readProjectTextFile(
			this.projectPath,
			getNotesPath(this.projectPath, documentId),
			{ maxBytes: SCRIVENER_LIMITS.MAX_NOTES_BYTES, optional: true }
		);
		if (saved !== undefined) {
			const splice = spliceRtfText(saved, (await handler.parseRTF(saved)).plainText, notes);
			if (splice && (await handler.parseRTF(splice.rtf)).plainText === notes)
				return splice.rtf;
		}
		return handler.convertToRTF(notes);
	}

	private validateSynopsisAndNotesPaths(
		documentId: string,
		metadata: Record<string, unknown>
	): void {
		assertValidProjectDocumentId(documentId);
		if (typeof metadata.synopsis === 'string') {
			assertProjectArtifactPath(
				this.projectPath,
				getSynopsisPath(this.projectPath, documentId)
			);
		}
		if (typeof metadata.notes === 'string') {
			assertProjectArtifactPath(this.projectPath, getNotesPath(this.projectPath, documentId));
		}
	}

	/**
	 * Keep the document indexer's O(1) getDocumentInfo snapshot in sync with an
	 * in-session metadata update. buildIndex() snapshots each ScrivenerDocument
	 * once at load time; without this, get_document_info keeps serving
	 * pre-update values for the rest of the session even though the binder XML
	 * and disk files are current.
	 */
	private patchDocumentIndex(documentId: string, metadata: Record<string, unknown>): void {
		if (!this.indexInitialized) return;

		const patch: Partial<ScrivenerDocument> = {};
		if (typeof metadata.title === 'string') patch.title = metadata.title;
		if (typeof metadata.synopsis === 'string') patch.synopsis = metadata.synopsis || undefined;
		if (typeof metadata.notes === 'string') patch.notes = metadata.notes || undefined;
		if (typeof metadata.label === 'string') patch.label = metadata.label || undefined;
		if (typeof metadata.status === 'string') patch.status = metadata.status || undefined;
		if (Array.isArray(metadata.keywords)) patch.keywords = metadata.keywords as string[];
		if (typeof metadata.includeInCompile === 'boolean') {
			patch.includeInCompile = metadata.includeInCompile;
		}
		if (metadata.customMetadata) {
			patch.customMetadata = {
				...documentIndexer.getDocumentInfo(documentId)?.document.customMetadata,
				...(metadata.customMetadata as Record<string, string>),
			};
		}

		if (Object.keys(patch).length > 0) {
			documentIndexer.patchDocumentMetadata(documentId, patch);
		}
	}

	async updateDocumentMetadata(
		documentId: string,
		metadata: {
			synopsis?: string;
			notes?: string;
			label?: string;
			status?: string;
			customMetadata?: Record<string, string>;
		}
	): Promise<void> {
		await this.updateMetadata(documentId, metadata);
	}

	async updateSynopsisAndNotes(
		documentId: string,
		synopsis?: string,
		notes?: string
	): Promise<void> {
		await this.updateMetadata(documentId, { synopsis, notes });
	}

	async batchUpdateSynopsisAndNotes(
		updates: Array<{
			documentId: string;
			synopsis?: string;
			notes?: string;
		}>
	): Promise<Array<{ documentId: string; success: boolean; error?: string }>> {
		const results = [];
		for (const update of updates) {
			try {
				await this.updateSynopsisAndNotes(update.documentId, update.synopsis, update.notes);
				results.push({ documentId: update.documentId, success: true });
			} catch (error) {
				results.push({
					documentId: update.documentId,
					success: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return results;
	}

	private findBinderItem(
		structure: Record<string, unknown>,
		documentId: string
	): BinderItem | null {
		const scrivenerProject = structure.ScrivenerProject as Record<string, unknown> | undefined;
		if (!scrivenerProject?.Binder) return null;

		const found = findBinderItemById(scrivenerProject.Binder as BinderContainer, documentId);
		return found ?? null;
	}
}
