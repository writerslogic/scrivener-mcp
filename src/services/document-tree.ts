import type { DOCUMENT_TYPES } from '../core/constants.js';
import { createError, ErrorCode } from '../core/errors.js';
import { getLogger } from '../core/logger.js';
import type { ScrivenerDocument } from '../types/index.js';
import type {
	BinderContainer,
	BinderItem,
	MetaDataItem,
	ProjectStructure,
} from '../types/internal.js';
import { AppError, handleError } from '../utils/common.js';
import {
	SCRIVENER_LIMITS,
	assertValidProjectDocumentId,
	ProjectDataFolder,
	parseMetadata,
} from '../utils/scrivener-utils.js';
import { findBinderItemById } from './document-manager-helpers.js';
import type { RTFHandler } from './parsers/rtf-handler.js';
import { readDocumentClassification } from './document-classification.js';

const logger = getLogger('document-tree');

/** File names under Files/Data/<UUID>/, as getSynopsisPath and getNotesPath give them. */
const ARTIFACT_FILES = { synopsis: 'synopsis.txt', notes: 'notes.rtf' } as const;

/** Documents whose synopsis and notes files are read at once while listing. */
const ARTIFACT_READ_CONCURRENCY = 16;

/** A read that clears (no warning) or sets a document's load warning. */
interface ArtifactOutcome {
	key: string;
	warning?: ArtifactLoadWarning;
}

interface ArtifactReads {
	synopsis?: string;
	notes?: string;
	outcomes: ArtifactOutcome[];
}

/** A synopsis or notes file that is too large to read or cannot be decoded, shown as empty. */
export type ArtifactLoadWarning = OversizedArtifactWarning | UnreadableNotesWarning;

interface OversizedArtifactWarning {
	documentId: string;
	kind: 'synopsis' | 'notes';
	size: number;
	maxBytes: number;
}

interface UnreadableNotesWarning {
	documentId: string;
	title: string;
	kind: 'notes';
	reason: string;
}

/** A getProjectStructure tree in getAllDocuments order: each document, then its descendants. */
export function flattenDocuments(tree: readonly ScrivenerDocument[]): ScrivenerDocument[] {
	const out: ScrivenerDocument[] = [];
	const visit = (documents: readonly ScrivenerDocument[]) => {
		for (const doc of documents) {
			out.push(doc);
			if (doc.children) visit(doc.children);
		}
	};
	visit(tree);
	return out;
}

/** Builds document lists and trees from the binder structure. */
export class DocumentTree {
	/** Keyed by `${documentId}:${kind}`; a later successful read clears the entry. */
	private readonly loadWarnings = new Map<string, ArtifactLoadWarning>();

	constructor(
		private readonly projectPath: string,
		private readonly rtfHandler: RTFHandler,
		private readonly getStructure: () => ProjectStructure | undefined
	) {}

	private get projectStructure(): ProjectStructure | undefined {
		return this.getStructure();
	}

	/** Synopsis and notes files skipped by the most recent read of each document. */
	getLoadWarnings(): ArtifactLoadWarning[] {
		return [...this.loadWarnings.values()];
	}

	async getAllDocuments(includeTrash = false): Promise<ScrivenerDocument[]> {
		try {
			const binder = this.loadedBinder();
			const data = await ProjectDataFolder.open(this.projectPath);
			const flatList: ScrivenerDocument[] = [];

			// Recurse into every top-level item so nested documents (the normal
			// case: Draft/Part/Chapter) are included, not just the top-level
			// folders. Skip the trash folder unless includeTrash; give trashed
			// items a "Trash/" path prefix.
			const topItems = Array.isArray(binder.BinderItem)
				? binder.BinderItem
				: binder.BinderItem
					? [binder.BinderItem]
					: [];

			for (const item of topItems) {
				const isTrash = item.Type === 'TrashFolder';
				if (isTrash && !includeTrash) continue;
				this.collectDocuments(item, isTrash ? 'Trash/' : '', flatList);
			}

			// Alternate trash representation: a SearchResults container.
			if (
				includeTrash &&
				binder.SearchResults &&
				!topItems.some((item) => item.Type === 'TrashFolder')
			) {
				const searchResults = Array.isArray(binder.SearchResults)
					? binder.SearchResults
					: [binder.SearchResults];

				for (const searchResult of searchResults) {
					const children = searchResult.Children?.BinderItem;
					if (!children) continue;
					const items = Array.isArray(children) ? children : [children];
					for (const child of items) {
						this.collectDocuments(child, 'Trash/', flatList);
					}
				}
			}

			await this.readArtifacts(data, flatList);
			return flatList;
		} catch (error) {
			throw handleError(error, 'getAllDocuments');
		}
	}

	/**
	 * Flat list of every document beneath the folder with the given id
	 * (descendants only, not the folder itself), each with its path threaded.
	 * Returns an empty list when the id is unknown or names a leaf document.
	 */
	async getDocumentsUnderFolder(folderId: string): Promise<ScrivenerDocument[]> {
		try {
			const binder = this.loadedBinder();
			const out: ScrivenerDocument[] = [];

			const folder = findBinderItemById(binder, folderId);
			const children = folder?.Children?.BinderItem;
			if (!children) return out;

			const basePath = `${folder?.Title ?? ''}/`;
			const data = await ProjectDataFolder.open(this.projectPath);
			const items = Array.isArray(children) ? children : [children];
			for (const child of items) {
				this.collectDocuments(child, basePath, out);
			}
			await this.readArtifacts(data, out);
			return out;
		} catch (error) {
			throw handleError(error, 'getDocumentsUnderFolder');
		}
	}

	private loadedBinder(): BinderContainer {
		const binder = this.projectStructure?.ScrivenerProject?.Binder;
		if (!binder) throw createError(ErrorCode.INVALID_STATE, undefined, 'Project not loaded');
		return binder as BinderContainer;
	}

	async getProjectStructure(includeTrash = false): Promise<ScrivenerDocument[]> {
		const binder = this.loadedBinder();
		const data = await ProjectDataFolder.open(this.projectPath);
		const documents: ScrivenerDocument[] = [];

		const binderItems = Array.isArray(binder.BinderItem)
			? binder.BinderItem
			: binder.BinderItem
				? [binder.BinderItem]
				: [];

		// Walk every top-level binder item (each becomes a document, folders recurse
		// into their children), not just the first one — real binders lead with
		// template/front-matter docs and spread content across several top-level
		// folders (Draft/Manuscript, Research, ...). A top-level trash folder is only
		// surfaced when includeTrash, with a "Trash/" path prefix.
		for (const item of binderItems) {
			const isTrash = item.Type === 'TrashFolder';
			if (isTrash && !includeTrash) continue;
			const prefix = isTrash ? 'Trash/' : '';
			const doc = this.binderItemToDocument(item, prefix);
			documents.push(doc);
			if (item.Children?.BinderItem) {
				doc.children = [];
				this.buildDocumentTree(
					item.Children,
					doc.children,
					prefix || `${item.Title}/`,
					this.childDefaultOf(item) ?? doc.sectionTypeId
				);
			}
		}

		if (includeTrash && !binderItems.some((item) => item.Type === 'TrashFolder')) {
			const searchResults = Array.isArray(binder.SearchResults)
				? binder.SearchResults
				: binder.SearchResults
					? [binder.SearchResults]
					: [];

			if (searchResults[0]?.Children?.BinderItem) {
				this.buildDocumentTree(searchResults[0].Children, documents, 'Trash/');
			}
		}

		await this.readArtifacts(data, flattenDocuments(documents));
		return documents;
	}

	/**
	 * Recursively append an item and all its descendants to a flat list,
	 * threading the folder path so each document's path reflects its ancestry.
	 */
	private collectDocuments(
		item: BinderItem,
		parentPath: string,
		out: ScrivenerDocument[],
		inheritedSectionType?: string
	): void {
		const doc = this.binderItemToDocument(item, parentPath, inheritedSectionType);
		out.push(doc);

		const children = item.Children?.BinderItem;
		if (!children) return;
		const childPath = `${parentPath}${item.Title}/`;
		const childDefault = this.childDefaultOf(item) ?? doc.sectionTypeId;
		const items = Array.isArray(children) ? children : [children];
		for (const child of items) {
			this.collectDocuments(child, childPath, out, childDefault);
		}
	}

	private buildDocumentTree(
		container: BinderContainer,
		documents: ScrivenerDocument[],
		parentPath: string,
		inheritedSectionType?: string
	): void {
		if (!container.BinderItem) return;

		const items = Array.isArray(container.BinderItem)
			? container.BinderItem
			: [container.BinderItem];
		for (const item of items) {
			const doc = this.binderItemToDocument(item, parentPath, inheritedSectionType);
			documents.push(doc);

			if (item.Children?.BinderItem) {
				const childPath = `${parentPath}${item.Title}/`;
				doc.children = [];
				this.buildDocumentTree(
					item.Children,
					doc.children,
					childPath,
					this.childDefaultOf(item) ?? doc.sectionTypeId
				);
			}
		}
	}

	/** A folder's own ChildDefault, if it sets one for its descendants. */
	private childDefaultOf(item: BinderItem): string | undefined {
		if (!item.MetaData) return undefined;
		const metadata = Array.isArray(item.MetaData) ? item.MetaData[0] : item.MetaData;
		const sectionType = (metadata as { SectionType?: unknown }).SectionType;
		return sectionType && typeof sectionType === 'object'
			? (sectionType as { ChildDefault?: string }).ChildDefault
			: undefined;
	}

	/**
	 * Scrivener 3 stores a document's synopsis/notes as files under
	 * Files/Data/<UUID>/ (synopsis.txt, notes.rtf) -- the .scrivx MetaData
	 * Synopsis/Notes fields read by binderItemToDocument below are effectively
	 * always empty in real projects. Disk content wins when present; the
	 * MetaData fields remain a fallback for the (untested-as-existing) case
	 * where some other client populates them instead.
	 *
	 * The files are read a few documents at a time; warnings are then applied in document
	 * order, so the result does not depend on which read finished first.
	 */
	private async readArtifacts(
		data: ProjectDataFolder,
		documents: readonly ScrivenerDocument[]
	): Promise<void> {
		const targets = documents.filter((doc) => doc.id);
		const results: ArtifactReads[] = new Array(targets.length);
		let next = 0;
		let failure: { error: unknown } | undefined;
		const worker = async () => {
			while (!failure && next < targets.length) {
				const index = next++;
				try {
					results[index] = await this.readSynopsisAndNotesFromDisk(data, targets[index]);
				} catch (error) {
					failure ??= { error };
				}
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(ARTIFACT_READ_CONCURRENCY, targets.length) }, worker)
		);
		if (failure) throw failure.error;

		targets.forEach((doc, index) => {
			const { synopsis, notes, outcomes } = results[index];
			if (synopsis !== undefined) doc.synopsis = synopsis;
			if (notes !== undefined) doc.notes = notes;
			for (const outcome of outcomes) this.recordOutcome(outcome);
		});
	}

	private recordOutcome({ key, warning }: ArtifactOutcome): void {
		if (!warning) {
			this.loadWarnings.delete(key);
			return;
		}
		if (!this.loadWarnings.has(key)) {
			if ('reason' in warning)
				logger.warn('Skipping unreadable document notes', {
					documentId: warning.documentId,
					reason: warning.reason,
				});
			else logger.warn('Skipping oversized document artifact', { ...warning });
		}
		this.loadWarnings.set(key, warning);
	}

	private async readSynopsisAndNotesFromDisk(
		data: ProjectDataFolder,
		doc: ScrivenerDocument
	): Promise<ArtifactReads> {
		const documentId = doc.id;
		assertValidProjectDocumentId(documentId);
		const [synopsis, notes] = await Promise.all([
			this.readOptionalArtifact(
				data,
				documentId,
				'synopsis',
				SCRIVENER_LIMITS.MAX_SYNOPSIS_BYTES
			),
			this.readOptionalArtifact(data, documentId, 'notes', SCRIVENER_LIMITS.MAX_NOTES_BYTES),
		]);
		const outcomes = [synopsis.outcome];
		let notesText: string | undefined;
		if (notes.text === undefined) {
			outcomes.push(notes.outcome);
		} else {
			// Notes keep their warning until they have been decoded.
			const parsed = await this.parseNotes(documentId, doc.title, notes.text);
			outcomes.push(parsed.outcome);
			notesText = parsed.text;
		}
		return { synopsis: synopsis.text || undefined, notes: notesText || undefined, outcomes };
	}

	/** Notes that cannot be decoded are skipped with a warning, like an oversized file. */
	private async parseNotes(
		documentId: string,
		title: string,
		raw: string
	): Promise<{ text?: string; outcome: ArtifactOutcome }> {
		const key = `${documentId}:notes`;
		try {
			const { plainText } = await this.rtfHandler.parseRTF(raw);
			return { text: plainText, outcome: { key } };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return { outcome: { key, warning: { documentId, title, kind: 'notes', reason } } };
		}
	}

	/**
	 * One oversized synopsis/notes file must not make the whole project
	 * unopenable: skip it, record a warning, and show it as empty. Symlinks and
	 * non-regular files still fail the read.
	 */
	private async readOptionalArtifact(
		data: ProjectDataFolder,
		documentId: string,
		kind: ArtifactLoadWarning['kind'],
		maxBytes: number
	): Promise<{ text?: string; outcome: ArtifactOutcome }> {
		const key = `${documentId}:${kind}`;
		try {
			const text = await data.readOptionalText(documentId, ARTIFACT_FILES[kind], {
				maxBytes,
			});
			return { text, outcome: { key } };
		} catch (error) {
			if (!(error instanceof AppError) || error.code !== ErrorCode.DOCUMENT_TOO_LARGE) {
				throw error;
			}
			const { size, maxBytes: limit } = error.details as { size: number; maxBytes: number };
			return { outcome: { key, warning: { documentId, kind, size, maxBytes: limit } } };
		}
	}

	/** The document as the binder describes it; readArtifacts adds its synopsis and notes files. */
	private binderItemToDocument(
		item: BinderItem,
		parentPath: string,
		inheritedSectionType?: string
	): ScrivenerDocument {
		const doc: ScrivenerDocument = {
			id: item.UUID || '',
			title: item.Title || 'Untitled',
			type: item.Type as
				| typeof DOCUMENT_TYPES.TEXT
				| typeof DOCUMENT_TYPES.FOLDER
				| typeof DOCUMENT_TYPES.OTHER,
			path: `${parentPath}${item.Title}`,
		};

		if (item.MetaData) {
			const metadata = Array.isArray(item.MetaData)
				? item.MetaData[0]
				: (item.MetaData as MetaDataItem);

			// A plain string is the item's own override; an object means only
			// ChildDefault was set (a folder's default for its children, not for
			// itself), so this item still falls back to the inherited value.
			const ownSectionType =
				typeof metadata.SectionType === 'string' ? metadata.SectionType : undefined;
			const resolvedSectionType = ownSectionType ?? inheritedSectionType;
			if (resolvedSectionType) {
				doc.sectionTypeId = resolvedSectionType;
			}

			if (metadata.Synopsis) {
				doc.synopsis = metadata.Synopsis;
			}

			if (metadata.Notes) {
				doc.notes = metadata.Notes;
			}

			Object.assign(
				doc,
				readDocumentClassification(metadata, this.projectStructure?.ScrivenerProject)
			);

			// Absent IncludeInCompile means "include" in Scrivener; only an explicit
			// "No" excludes. Populate the field so compile and stats can honor it.
			if (metadata.IncludeInCompile !== undefined) {
				doc.includeInCompile = metadata.IncludeInCompile !== 'No';
			}

			if (metadata.Keywords) {
				doc.keywords =
					typeof metadata.Keywords === 'string' ? [metadata.Keywords] : metadata.Keywords;
			}

			if (metadata.CustomMetaData?.MetaDataItem) {
				doc.customMetadata = parseMetadata(metadata.CustomMetaData.MetaDataItem);
			}
		}

		return doc;
	}
}
