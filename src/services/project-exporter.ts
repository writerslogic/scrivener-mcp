import { tmpdir } from 'node:os';
import { signCredentialAsset } from './content-credentials/service.js';
import { readStableCredentialFile } from './content-credentials/local-files.js';
import {
	reviewedPublicationSchema,
	publicationLineageSchema,
	type ReviewedPublication,
} from './content-credentials/publication-lineage.js';
import type { SignCredentialRequest, SignCredentialResult } from './content-credentials/types.js';
import type { ReviewService } from './editorial/review-service.js';
import type { WorkflowService } from './editorial/workflow-service.js';
import * as path from 'node:path';
import { lstat, realpath, mkdtemp, rm } from 'node:fs/promises';
import { createError, ErrorCode } from '../core/errors.js';
import { safeWriteFile } from '../utils/common.js';
import { findDraftFolder } from '../utils/binder-tree.js';
import type { CompilationService } from './compilation-service.js';
import { exportBinary, type ExportSection } from './export/manuscript-exporters.js';
import {
	EXPORT_PRESETS,
	styleCoverage,
	validateExport,
	validatePresetOptions,
	type PresetOptions,
	type ExportFinding,
} from './export/export-presets.js';
import { labelNotes, separateInlineNotes } from './parsers/inline-annotations.js';
import { RTFHandler } from './parsers/rtf-handler.js';
import type { CompileMetadata } from './compile-settings.js';
import { documentRevision, type MutationCoordinator } from './editorial/mutation-coordinator.js';
import type { ExportOptions, ScrivenerDocument, ScrivenerMetadata } from '../types/index.js';

export interface WorkflowExportRequest {
	workflowId: string;
	documentIds: string[];
	expectedRevisions: Array<{ documentId: string; revision: string }>;
	outputPath: string;
	allowWarnings?: boolean;
}

function withoutExportNotes(raw: string): string {
	const ranges: Array<{ start: number; end: number }> = [];
	const opened = new Map<string, number>();
	for (let index = 0; index < raw.length; index++) {
		if (raw[index] === '\\') {
			index++;
			continue;
		}
		if (raw[index] !== '{') continue;
		const marker = /^\{(?:\\\*)?\\Scrv_(annot|comm|inl|fn)(_end)?\b/.exec(
			raw.slice(index, index + 64)
		);
		if (!marker) continue;
		if (!marker[2]) {
			opened.set(marker[1], index);
			continue;
		}
		const start = opened.get(marker[1]);
		if (start === undefined) continue;
		let end = index + marker[0].length;
		while (end < raw.length && raw[end] !== '}') end++;
		if (end < raw.length) ranges.push({ start, end: end + 1 });
		opened.delete(marker[1]);
	}
	const merged: Array<{ start: number; end: number }> = [];
	for (const range of ranges.sort((left, right) => left.start - right.start)) {
		const prior = merged[merged.length - 1];
		if (prior && range.start <= prior.end) prior.end = Math.max(prior.end, range.end);
		else merged.push({ ...range });
	}
	for (const range of merged.reverse()) raw = raw.slice(0, range.start) + raw.slice(range.end);
	return raw;
}

export class ProjectExporter {
	constructor(
		private readonly compilationService: CompilationService,
		private readonly getProjectStructure: () => Promise<ScrivenerDocument[]>,
		private readonly getProjectMetadata: () => Promise<ScrivenerMetadata>,
		private readonly readDocument: (documentId: string) => Promise<string>,
		private readonly projectPath?: string,
		private readonly readRaw?: (documentId: string) => Promise<string>,
		private readonly getCompileMetadata?: () => Promise<CompileMetadata>,
		private readonly mutationCoordinator?: MutationCoordinator
	) {}

	async exportProject(
		format: string,
		outputPath?: string,
		options?: Partial<ExportOptions>
	): Promise<unknown> {
		if (options?.preset)
			return this.exportPreset({ ...options, preset: options.preset }, outputPath);
		if (format === 'docx' || format === 'epub' || format === 'pdf') {
			const { sections, findings, sourceRevisions } = await this.prepare({
				...options,
				preset: 'beta-reader',
			});
			if (
				format === 'pdf' &&
				sections.some((section) =>
					section.formattedText?.some(
						(run) =>
							run.style?.bold ||
							run.style?.italic ||
							run.style?.underline ||
							run.style?.strikethrough
					)
				)
			)
				findings.push({
					code: 'pdf-body-style',
					severity: 'warning',
					message: 'PDF uses plain body text; inline style runs require DOCX or EPUB.',
				});
			this.requireReady(findings, options?.allowWarnings);
			const meta = await this.getProjectMetadata();
			const buffer = await exportBinary(format, sections, {
				title: meta.title || 'Untitled',
				author: meta.author,
				language: options?.language,
			});
			const validation = await validateExport(buffer, format);
			const filePath = await this.writeExportFile(buffer, format, outputPath, meta.title);
			return {
				format,
				path: filePath,
				bytes: buffer.length,
				findings,
				metadata: {
					sourceRevisions,
					exportDate: new Date().toISOString(),
					format,
					documentCount: sections.filter((s) => !s.isFolder).length,
					validation,
				},
			};
		}
		if (format !== 'markdown' && format !== 'html' && format !== 'json')
			throw createError(
				ErrorCode.INVALID_INPUT,
				undefined,
				`Unsupported export format: ${format}`
			);
		return this.compilationService.exportProject(
			await this.hydrateTextDocuments(await this.getProjectStructure()),
			format,
			options
		);
	}

	private async hydrateTextDocuments(
		documents: ScrivenerDocument[]
	): Promise<ScrivenerDocument[]> {
		const hydrated: ScrivenerDocument[] = [];
		for (const document of documents) {
			const copy = { ...document };
			if (document.type === 'Text') copy.content = await this.readDocument(document.id);
			if (document.children)
				copy.children = await this.hydrateTextDocuments(document.children);
			hydrated.push(copy);
		}
		return hydrated;
	}

	async exportWorkflowPreset(input: WorkflowExportRequest): Promise<Record<string, unknown>> {
		if (!this.mutationCoordinator || !this.projectPath || !this.readRaw)
			throw new Error(
				'Durable workflow exports require a project mutation coordinator and raw source reader'
			);
		if (this.mutationCoordinator.projectPath !== path.resolve(this.projectPath))
			throw new Error('Workflow export coordinator belongs to another project');
		if (
			!input ||
			typeof input.workflowId !== 'string' ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(input.workflowId) ||
			typeof input.outputPath !== 'string' ||
			input.outputPath.length > 4096 ||
			input.outputPath.includes('\0') ||
			!path.isAbsolute(input.outputPath)
		)
			throw new Error(
				'Workflow export requires bounded workflow identity and absolute destination'
			);
		const options: PresetOptions = {
			preset: 'beta-reader',
			documentIds: input.documentIds,
			allowWarnings: input.allowWarnings,
		};
		validatePresetOptions(options);
		options.documentIds = options.documentIds?.slice();
		if (
			!options.documentIds?.length ||
			!Array.isArray(input.expectedRevisions) ||
			input.expectedRevisions.length !== options.documentIds.length
		)
			throw new Error(
				'Workflow export requires exactly one expected revision for every scoped document'
			);
		const expected = new Map<string, string>();
		const scoped = new Set(options.documentIds);
		for (const source of input.expectedRevisions) {
			if (
				!source ||
				!scoped.has(source.documentId) ||
				expected.has(source.documentId) ||
				typeof source.revision !== 'string' ||
				!/^[a-f0-9]{64}$/.test(source.revision)
			)
				throw new Error(
					'Workflow source revisions must be unique scoped UUID and SHA-256 pairs'
				);
			expected.set(source.documentId, source.revision);
		}
		const sourceRevisions = [...expected]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([documentId, revision]) => ({ documentId, revision }));
		const requestHash = documentRevision(
			JSON.stringify({
				version: 1,
				workflowId: input.workflowId,
				documentIds: options.documentIds,
				expectedRevisions: sourceRevisions,
				outputPath: path.resolve(input.outputPath),
				preset: options.preset,
				allowWarnings: options.allowWarnings === true,
			})
		);
		return this.mutationCoordinator.publishExport(
			{
				operationId: `export-${requestHash}`,
				requestHash,
				outputPath: input.outputPath,
			},
			async () => {
				const { sections, findings } = await this.prepare(options, expected);
				if (
					findings.some((finding) => finding.severity === 'error') ||
					(findings.length && !options.allowWarnings)
				)
					throw new Error(
						`Beta-reader export preflight: ${findings.map((finding) => finding.message).join(' ')} Review these findings before resuming with allowExportWarnings: true.`
					);
				const meta = await this.getProjectMetadata();
				const format = EXPORT_PRESETS[options.preset].format;
				const buffer = await exportBinary(format, sections, {
					title: meta.title || 'Untitled',
					author: meta.author,
					language: options.language,
					preset: options.preset,
				});
				const validation = await validateExport(buffer, format);
				return {
					buffer,
					result: {
						format,
						preset: options.preset,
						findings,
						metadata: {
							exportDate: new Date().toISOString(),
							documentCount: sections.filter((section) => !section.isFolder).length,
							validation,
							sourceRevisions,
						},
					},
				};
			}
		);
	}

	async signReviewedPublication(
		input: SignCredentialRequest,
		selection: ReviewedPublication,
		workflows: WorkflowService,
		reviews: ReviewService
	): Promise<SignCredentialResult> {
		if (!this.mutationCoordinator || !this.projectPath)
			throw new Error('Reviewed publication requires a project coordinator');
		const selected = reviewedPublicationSchema.parse(selection);
		if (
			(input.mode ?? 'embedded') !== 'embedded' ||
			input.sourceManifestPath ||
			input.preserveInvalidSource ||
			input.publicationLineage
		)
			throw new Error(
				'Reviewed publication signs the committed export with embedded credentials'
			);
		const publication = await workflows.publication(selected.workflowId);
		if (path.resolve(input.assetPath) !== path.resolve(publication.path))
			throw new Error('Publication asset must be the committed workflow export');
		const lineage = publicationLineageSchema.parse({
			version: 1,
			workflowId: selected.workflowId,
			exportSha256: publication.sha256,
			sourceRevisions: publication.sourceRevisions,
			reviews: reviews.publicationReceipts(
				selected.reviewApplicationIds,
				publication.sourceRevisions
			),
			machineAssistance: { localAnalysis: true, manuscript: selected.machineAssistance },
		});
		const verify = async () => {
			const current = await workflows.publication(selected.workflowId);
			if (
				JSON.stringify(current) !== JSON.stringify(publication) ||
				JSON.stringify(
					reviews.publicationReceipts(
						selected.reviewApplicationIds,
						current.sourceRevisions
					)
				) !== JSON.stringify(lineage.reviews)
			)
				throw new Error('Publication source or approval changed while signing');
			const snapshot = await readStableCredentialFile(
				publication.path,
				32 * 1024 * 1024,
				'Workflow export'
			);
			if (documentRevision(snapshot.bytes) !== publication.sha256)
				throw new Error('Published export digest changed');
		};
		await verify();
		const requestHash = documentRevision(
			JSON.stringify({
				version: 1,
				lineage,
				outputPath: path.resolve(input.outputPath),
				title: input.title ?? null,
				mimeType: input.mimeType ?? null,
			})
		);
		const published = await this.mutationCoordinator.publishExport(
			{ operationId: `signed-${requestHash}`, requestHash, outputPath: input.outputPath },
			async () => {
				await verify();
				const directory = await mkdtemp(path.join(tmpdir(), 'scrivener-publication-'));
				try {
					const signed = await signCredentialAsset({
						...input,
						outputPath: path.join(directory, `signed${path.extname(input.outputPath)}`),
						publicationLineage: lineage,
					});
					const { bytes } = await readStableCredentialFile(
						signed.outputPath,
						32 * 1024 * 1024,
						'Signed publication'
					);
					await verify();
					return {
						buffer: bytes,
						result: { ...signed, outputPath: path.resolve(input.outputPath) },
					};
				} finally {
					await rm(directory, { recursive: true, force: true });
				}
			}
		);
		const { path: publishedPath, receipt, ...result } = published;
		void publishedPath;
		void receipt;
		return result as unknown as SignCredentialResult;
	}

	async preflight(options: PresetOptions): Promise<{
		preset: string;
		format: 'docx' | 'epub';
		documentIds: string[];
		findings: ExportFinding[];
		ready: boolean;
	}> {
		const { sections, findings } = await this.prepare(options);
		return {
			preset: options.preset,
			format: EXPORT_PRESETS[options.preset].format,
			documentIds: sections.flatMap((s) => (s.id && !s.isFolder ? [s.id] : [])),
			findings,
			ready:
				!findings.some((finding) => finding.severity === 'error') &&
				(findings.length === 0 || options.allowWarnings === true),
		};
	}

	async exportPreset(
		options: PresetOptions,
		outputPath?: string
	): Promise<Record<string, unknown>> {
		const { sections, findings, sourceRevisions } = await this.prepare(options);
		this.requireReady(findings, options.allowWarnings);
		const format = EXPORT_PRESETS[options.preset].format;
		const meta = await this.getProjectMetadata();
		const buffer = await exportBinary(format, sections, {
			title: meta.title || 'Untitled',
			author: meta.author,
			language: options.language,
			preset: options.preset,
		});
		const validation = await validateExport(buffer, format);
		const filePath = await this.writeExportFile(
			buffer,
			format,
			outputPath,
			`${meta.title || 'manuscript'}-${options.preset}`
		);
		return {
			format,
			preset: options.preset,
			path: filePath,
			bytes: buffer.length,
			findings,
			metadata: {
				sourceRevisions,
				exportDate: new Date().toISOString(),
				documentCount: sections.filter((s) => !s.isFolder).length,
				validation,
			},
		};
	}

	private requireReady(findings: ExportFinding[], allowWarnings?: boolean): void {
		if (
			findings.some((finding) => finding.severity === 'error') ||
			(findings.length && !allowWarnings)
		)
			throw new Error(
				`Export preflight requires attention: ${findings.map((finding) => `${finding.documentId ?? 'export'}: ${finding.message}`).join(' ')} Acknowledge supported warnings with allowWarnings: true.`
			);
	}

	private async prepare(
		options: PresetOptions,
		expectedRevisions?: ReadonlyMap<string, string>
	): Promise<{
		sections: ExportSection[];
		findings: ExportFinding[];
		sourceRevisions: Array<{ documentId: string; revision: string }>;
	}> {
		validatePresetOptions(options);
		const captured = new Map<string, string>();
		const sections = await this.gatherManuscriptSections(options, captured, expectedRevisions);
		for (const section of sections) {
			const { content, notes } = separateInlineNotes({
				plainText: section.text,
				formattedText: section.formattedText ?? [],
			});
			if (notes.size === 0) continue;
			section.notes = labelNotes(notes, options.includeAnnotations);
			section.text = content.plainText;
			if (section.formattedText) section.formattedText = content.formattedText;
		}
		const findings: ExportFinding[] = styleCoverage(sections);
		if (!sections.some((section) => !section.isFolder))
			findings.push({
				code: 'empty-scope',
				severity: 'error',
				message: 'The selected scope contains no compilable text documents.',
			});
		if (this.readRaw) {
			const rtf = new RTFHandler();
			for (const section of sections) {
				if (!section.id || section.isFolder) continue;
				const raw = captured.get(section.id);
				if (raw === undefined)
					throw new Error('Export preflight lost its captured raw source');
				if (/\\(?:pict|object)\b/.test(raw))
					findings.push({
						code: 'embedded-media',
						severity: 'warning',
						documentId: section.id,
						message:
							'Embedded images and objects are omitted by these text-focused presets.',
					});
				if (/\\footnote\b/.test(raw))
					findings.push({
						code: 'native-footnote',
						severity: 'warning',
						documentId: section.id,
						message:
							'Native RTF footnote anchors cannot be mapped reliably; compile this construct in Scrivener if precise placement is required.',
					});
				if (/\\(?:trowd|field)\b/.test(raw))
					findings.push({
						code: 'complex-layout',
						severity: 'warning',
						documentId: section.id,
						message:
							'Tables and fields are reduced to parsed text; their layout or dynamic behavior is unsupported.',
					});
				if (/\\(?:listtext|pntext|listtable|listoverridetable)\b/.test(raw))
					findings.push({
						code: 'generated-list-formatting',
						severity: 'warning',
						documentId: section.id,
						message:
							'Generated list labels and numbering are not reconstructed by these presets; use native Scrivener compile when list formatting is required.',
					});
				const notes = [
					...labelNotes(
						rtf.preserveScrivenerAnnotations(raw),
						options.includeAnnotations
					),
					...(section.notes ?? []),
				];
				if (notes.length) {
					section.notes = notes;
					findings.push({
						code: 'note-placement',
						severity: 'warning',
						documentId: section.id,
						message:
							'Supported Scrivener note markers are exported as labeled notes after their source scene, without native inline anchors.',
					});
				}
			}
		}
		return {
			sections,
			findings,
			sourceRevisions: [...captured].map(([documentId, raw]) => ({
				documentId,
				revision: documentRevision(raw),
			})),
		};
	}

	private async gatherManuscriptSections(
		options?: PresetOptions,
		captured?: Map<string, string>,
		expectedRevisions?: ReadonlyMap<string, string>
	): Promise<ExportSection[]> {
		const structure = await this.getProjectStructure();
		const draft = findDraftFolder(structure);
		const sections: ExportSection[] = [];
		const taxonomy = this.getCompileMetadata ? await this.getCompileMetadata() : undefined;
		const selected = options?.documentIds ? new Set(options.documentIds) : undefined;
		const front = new Set(options?.frontMatterIds ?? []);
		const seen = new Set<string>();
		const rtf = new RTFHandler();
		let capturedBytes = 0;
		const append = async (
			doc: ScrivenerDocument,
			depth: number,
			frontMatter = false
		): Promise<void> => {
			const isText = doc.type === 'Text';
			if (isText && doc.includeInCompile === false && !frontMatter) return;
			if (isText && selected && !selected.has(doc.id) && !frontMatter) return;
			if (seen.has(doc.id)) return;
			seen.add(doc.id);
			const raw = isText && this.readRaw ? await this.readRaw(doc.id) : undefined;
			if (isText && expectedRevisions) {
				if (raw === undefined || documentRevision(raw) !== expectedRevisions.get(doc.id))
					throw new Error(
						'Workflow export source revision changed; review the saved manuscript before starting a new workflow'
					);
			}
			if (raw !== undefined) {
				capturedBytes += Buffer.byteLength(raw);
				if (capturedBytes > 64 * 1024 * 1024)
					throw new Error('Export source snapshot exceeds its 64 MiB raw-content limit');
			}
			if (raw !== undefined) captured?.set(doc.id, raw);
			const formatted =
				raw !== undefined
					? await rtf.parseRTF(options ? withoutExportNotes(raw) : raw)
					: undefined;
			const name = taxonomy?.sectionTypes
				.find((type) => type.id === doc.sectionTypeId)
				?.name.toLowerCase();
			const sectionType = frontMatter
				? 'front-matter'
				: name?.includes('part')
					? 'part'
					: name?.includes('chapter')
						? 'chapter'
						: !isText
							? 'chapter'
							: 'scene';
			sections.push({
				id: doc.id,
				title: doc.title || 'Untitled',
				text: isText ? (formatted?.plainText ?? (await this.readDocument(doc.id))) : '',
				depth,
				isFolder: !isText,
				sectionType,
				formattedText: formatted?.formattedText,
				language: options?.documentLanguages?.[doc.id] ?? options?.language,
			});
		};
		const walk = async (docs: ScrivenerDocument[], depth: number): Promise<void> => {
			for (const doc of docs) {
				if (selected && doc.type !== 'Text') {
					const containsSelected = (node: ScrivenerDocument): boolean =>
						selected.has(node.id) || (node.children ?? []).some(containsSelected);
					if (!containsSelected(doc)) continue;
				}
				if (!front.has(doc.id)) await append(doc, depth);
				if (doc.children?.length) await walk(doc.children, depth + 1);
			}
		};
		const flat = (docs: ScrivenerDocument[]): ScrivenerDocument[] =>
			docs.flatMap((doc) => [doc, ...flat(doc.children ?? [])]);
		const all = flat(structure);
		for (const id of front) {
			const doc = all.find((item) => item.id === id && item.type === 'Text');
			if (!doc) throw new Error('Front matter document is outside the active binder');
			await append(doc, 0, true);
		}
		await walk(draft?.children ?? structure, 0);
		if (selected && [...selected].some((id) => !seen.has(id)))
			throw new Error('Export scope contains an unknown or excluded manuscript document');
		if (
			options?.documentLanguages &&
			Object.keys(options.documentLanguages).some(
				(id) => !sections.some((section) => section.id === id && !section.isFolder)
			)
		)
			throw new Error(
				'Document language refers to a document outside the selected export scope'
			);
		return sections;
	}

	private async writeExportFile(
		buffer: Buffer,
		ext: string,
		outputPath: string | undefined,
		title: string | undefined
	): Promise<string> {
		if (outputPath && (outputPath.includes('\0') || outputPath.length > 4096))
			throw createError(ErrorCode.INVALID_INPUT, {}, 'Invalid output path');
		const safeTitle = (title || 'manuscript').replace(/[^\w.-]+/g, '_') || 'manuscript';
		const base = this.projectPath
			? path.join(this.projectPath, '.scrivener-mcp', 'exports')
			: process.cwd();
		const target = outputPath
			? path.resolve(outputPath)
			: path.join(base, `${safeTitle}.${ext}`);
		if (path.extname(target).toLowerCase() !== `.${ext}`)
			throw new Error('Export file extension does not match its format');
		try {
			if ((await lstat(target)).isSymbolicLink())
				throw new Error('Export destination must not be a symlink');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
		let existing = path.dirname(target);
		while (true) {
			try {
				await lstat(existing);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				const parent = path.dirname(existing);
				if (parent === existing)
					throw new Error('Export destination has no accessible parent', {
						cause: error,
					});
				existing = parent;
			}
		}
		const canonicalTarget = path.join(
			await realpath(existing),
			path.relative(existing, target)
		);
		if (this.projectPath) {
			const relative = path.relative(this.projectPath, target);
			const canonicalProject = await realpath(this.projectPath);
			const canonicalRelative = path.relative(canonicalProject, canonicalTarget);
			const inside = (value: string): boolean =>
				value !== '..' && !value.startsWith(`..${path.sep}`) && !path.isAbsolute(value);
			const exportPrefix = `.scrivener-mcp${path.sep}exports${path.sep}`;
			if (inside(canonicalRelative) && !canonicalRelative.startsWith(exportPrefix))
				throw new Error(
					'Export destination resolves inside protected Scrivener project data'
				);
			if (inside(relative) && canonicalRelative !== relative)
				throw new Error('Exports inside a project must not traverse symlink directories');
			if (
				!relative.startsWith(`..${path.sep}`) &&
				relative !== '..' &&
				!path.isAbsolute(relative) &&
				!relative.startsWith(`.scrivener-mcp${path.sep}exports${path.sep}`)
			)
				throw new Error(
					'Exports inside a Scrivener project must use .scrivener-mcp/exports'
				);
		}
		await safeWriteFile(target, buffer);
		return target;
	}
}
