import { DOCUMENT_TYPES } from '../core/constants.js';
import { createError, ErrorCode } from '../core/errors.js';
import type { CompilationService } from './compilation-service.js';
import { documentIndexer } from './document-indexer.js';
import type { DocumentManager } from './document-manager.js';
import type { DocumentInfo, ProjectStructure, ScrivenerDocument } from '../types/index.js';
import { findSubtree } from '../utils/binder-tree.js';

/** Per-document lookups: info with ancestry, limited structure views, annotations. */
export class ProjectDocumentInfo {
	constructor(
		private readonly documentManager: DocumentManager,
		private readonly compilationService: CompilationService,
		private readonly getProjectStructure: (
			includeTrash?: boolean
		) => Promise<ScrivenerDocument[]>,
		private readonly isIndexInitialized: () => boolean,
		private readonly countWords: (
			documentIds: readonly string[]
		) => Promise<ReadonlyMap<string, number>>
	) {}

	private get indexInitialized(): boolean {
		return this.isIndexInitialized();
	}

	async getDocumentInfo(documentId: string): Promise<{
		document: ScrivenerDocument | null;
		path: Array<{ id: string; title: string; type: string }>;
		metadata: Record<string, string>;
		location: 'active' | 'trash' | 'unknown';
	}> {
		// Use document indexer for O(1) lookup if available
		if (this.indexInitialized) {
			const docInfo = documentIndexer.getDocumentInfo(documentId);
			if (docInfo) {
				const metadata: Record<string, string> = {};
				if (docInfo.document.synopsis) metadata.synopsis = docInfo.document.synopsis;
				if (docInfo.document.notes) metadata.notes = docInfo.document.notes;
				if (docInfo.document.keywords && docInfo.document.keywords.length > 0) {
					metadata.keywords = docInfo.document.keywords.join(', ');
				}
				if (docInfo.document.status) metadata.status = docInfo.document.status;
				if (docInfo.document.label) metadata.label = docInfo.document.label;

				return {
					document: docInfo.document,
					path: docInfo.path,
					metadata,
					location: docInfo.location,
				};
			}
		}

		// Fallback to tree search if index not available or document not found
		const structure = await this.getProjectStructure(true);
		let foundDoc: ScrivenerDocument | null = null;
		let path: Array<{ id: string; title: string; type: string }> = [];
		let location: 'active' | 'trash' | 'unknown' = 'unknown';

		const searchInDocs = (
			docs: ScrivenerDocument[],
			currentPath: Array<{ id: string; title: string; type: string }>
		): boolean => {
			for (const doc of docs) {
				const newPath = [...currentPath, { id: doc.id, title: doc.title, type: doc.type }];

				if (doc.id === documentId) {
					foundDoc = doc;
					path = newPath;
					return true;
				}

				if (doc.children && searchInDocs(doc.children, newPath)) {
					return true;
				}
			}
			return false;
		};

		if (searchInDocs(structure, [])) {
			location = path.some(({ type }) => type === 'TrashFolder') ? 'trash' : 'active';
		}

		const metadata: Record<string, string> = {};
		if (foundDoc) {
			const doc = foundDoc as ScrivenerDocument;
			if (doc.synopsis) metadata.synopsis = doc.synopsis;
			if (doc.notes) metadata.notes = doc.notes;
			if (doc.label) metadata.label = doc.label;
			if (doc.status) metadata.status = doc.status;
			if (doc.keywords && doc.keywords.length > 0) {
				metadata.keywords = doc.keywords.join(', ');
			}
			if (doc.includeInCompile !== undefined) {
				metadata.includeInCompile = doc.includeInCompile ? 'true' : 'false';
			}

			if (doc.customMetadata) {
				Object.assign(metadata, doc.customMetadata);
			}
		}

		return { document: foundDoc, path, metadata, location };
	}

	/**
	 * The binder tree with current word counts on its text documents. `folderId` narrows it to that
	 * item and its contents; `maxDepth` (0 for the top level shown) leaves deeper items out.
	 */
	async getProjectStructureLimited(options?: {
		maxDepth?: number;
		folderId?: string;
		includeTrash?: boolean;
		summaryOnly?: boolean;
	}): Promise<ProjectStructure> {
		const { folderId, includeTrash, maxDepth = Infinity } = options ?? {};
		let items = await this.getProjectStructure(includeTrash);
		if (folderId !== undefined) {
			const folder = findSubtree(items, folderId);
			if (!folder)
				throw createError(
					ErrorCode.NOT_FOUND,
					{ folderId },
					`No binder item has the ID "${folderId}". Call get_structure without folderId ` +
						'to list IDs, or set includeTrash if it is in the Trash.'
				);
			items = [folder];
		}

		const textDocuments: DocumentInfo[] = [];
		const convertToDocumentInfo = (doc: ScrivenerDocument, depth: number): DocumentInfo => {
			const cut = depth >= maxDepth && !!doc.children?.length;
			const info: DocumentInfo = {
				...doc,
				path: typeof doc.path === 'string' ? doc.path.split('/') : doc.path,
				children: cut
					? undefined
					: doc.children?.map((child) => convertToDocumentInfo(child, depth + 1)),
				...(cut && { hasChildren: true as const }),
			};
			if (doc.type === DOCUMENT_TYPES.TEXT) textDocuments.push(info);
			return info;
		};
		// The root wraps every top-level item, not just the first, or the binder would collapse
		// to its first entry.
		const children = items.map((doc) => convertToDocumentInfo(doc, 0));
		const counts = await this.countWords(textDocuments.map(({ id }) => id));
		for (const info of textDocuments) info.wordCount = counts.get(info.id) ?? 0;

		const titled = (...titles: string[]) =>
			children.find(({ title }) => titles.includes(title));
		return {
			root: { id: 'root', title: 'Project Root', type: 'Folder', path: [''], children },
			draft: titled('Manuscript', 'Draft'),
			research: titled('Research'),
			trash: includeTrash ? titled('Trash') : undefined,
			templates: [],
		};
	}

	/**
	 * Comments, annotations and footnotes by key: those marked in the document's own RTF, then
	 * those Scrivener keeps beside it. Unreadable files throw, since an empty result would say
	 * the document has none.
	 */
	async getDocumentAnnotations(documentId: string): Promise<Map<string, string>> {
		const annotations = this.compilationService.extractAnnotations(
			await this.documentManager.readDocumentRaw(documentId)
		);
		for (const { id, kind, text } of await this.documentManager.readLinkedComments(documentId))
			annotations.set(`${kind === 'footnote' ? 'fn' : 'comm'}_${id}`, text);
		return annotations;
	}
}
