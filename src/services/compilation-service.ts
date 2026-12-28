/**
 * Document compilation and export service
 */

import { DOCUMENT_TYPES } from '../core/constants.js';
import { createError, ErrorCode } from '../core/errors.js';
import { getLogger } from '../core/logger.js';
import { getAccurateWordCount } from '../utils/text-metrics.js';
import { getDocumentType } from '../utils/scrivener-utils.js';
import { escapeHtml } from '../utils/markup.js';
import { classifyLayout } from './compile-settings.js';
import type {
	DocumentInfo,
	ProjectMetadata,
	ProjectStatistics,
	ScrivenerDocument,
} from '../types/index.js';
import type { RTFContent } from './parsers/rtf-handler.js';
import { RTFHandler } from './parsers/rtf-handler.js';
import {
	findInlineAnnotations,
	labelNotes,
	proseWithNotes,
	separateInlineNotes,
} from './parsers/inline-annotations.js';

const logger = getLogger('compilation-service');

export interface CompilationOptions {
	separator?: string;
	outputFormat?: 'text' | 'markdown' | 'html' | 'latex' | 'json';
	includeSynopsis?: boolean;
	includeNotes?: boolean;
}

/** One binder item to render in a structured compile. */
export interface StructuredEntry {
	title: string;
	/** Plain-text body (empty for folders). */
	content: string;
	/** 1-based binder depth, used as the heading level (top-level = 1). */
	depth: number;
	isFolder: boolean;
	/** Resolved Section Type ID (ScrivenerDocument.sectionTypeId), if any. */
	sectionTypeId?: string;
}

export interface StructuredCompileOptions {
	outputFormat?: 'text' | 'markdown' | 'html';
	/** Text inserted between consecutive sibling documents (e.g. "#" or "* * *"). */
	sceneSeparator?: string;
	/** Emit each document's title as a heading. Default true. */
	includeTitles?: boolean;
	/**
	 * A compile format's section-type -> layout-ID map (CompileFormat.sectionLayouts).
	 * When given, entries whose sectionTypeId resolves to a recognized standard
	 * layout (see classifyLayout) get that layout's title/numbering/page-break
	 * behavior instead of the generic includeTitles/sceneSeparator behavior.
	 * Omit for today's unchanged, format-agnostic compile.
	 */
	sectionLayouts?: Record<string, string>;
}

export interface SearchOptions {
	caseSensitive?: boolean;
	regex?: boolean;
	searchMetadata?: boolean;
	maxResults?: number;
}

export interface SearchResult {
	documentId: string;
	title: string;
	matches: string[];
	path?: string;
	wordCount?: number;
}

function appendParagraphs(content: RTFContent, paragraphs: string[]): RTFContent {
	if (paragraphs.length === 0) return content;
	const text = `\n\n${paragraphs.join('\n\n')}`;
	return {
		...content,
		plainText: content.plainText + text,
		formattedText: [...content.formattedText, { text }],
	};
}

export class CompilationService {
	private rtfHandler: RTFHandler;

	constructor() {
		this.rtfHandler = new RTFHandler();
	}

	/**
	 * Compile multiple documents into a single output
	 */
	async compileDocuments(
		documents: Array<{ id: string; content: RTFContent | string; title: string }>,
		options: CompilationOptions = {}
	): Promise<string | object> {
		const {
			separator = '\n\n---\n\n',
			outputFormat = 'text',
			includeSynopsis = false,
			includeNotes = false,
		} = options;

		const rtfContents = documents.map((doc): RTFContent => {
			const { content, notes } = separateInlineNotes<RTFContent>(
				typeof doc.content === 'string'
					? {
							plainText: doc.content,
							formattedText: [{ text: doc.content }],
							metadata: {},
						}
					: doc.content
			);
			return appendParagraphs(content, labelNotes(notes));
		});

		if (outputFormat !== 'json' && (includeSynopsis || includeNotes)) {
			for (let index = 0; index < rtfContents.length; index++) {
				const content = rtfContents[index];
				const additions = [
					includeSynopsis && content.metadata?.synopsis
						? `Synopsis: ${content.metadata.synopsis}`
						: '',
					includeNotes && content.metadata?.notes
						? `Notes: ${content.metadata.notes}`
						: '',
				].filter(Boolean);
				rtfContents[index] = appendParagraphs(content, additions);
			}
		}

		switch (outputFormat) {
			case 'text':
				return this.compileToText(rtfContents, separator);

			case 'markdown':
				return this.compileToMarkdown(rtfContents, separator, documents);

			case 'html':
				return this.compileToHtml(rtfContents, separator, documents);

			case 'latex':
				return this.compileToLatex(rtfContents, documents);

			case 'json':
				return this.compileToJson(documents, rtfContents, {
					includeSynopsis,
					includeNotes,
				});

			default:
				throw createError(
					ErrorCode.INVALID_INPUT,
					undefined,
					`Unsupported output format: ${outputFormat}`
				);
		}
	}

	/**
	 * Deterministically compile an ordered, depth-tagged list of binder items into
	 * a structured manuscript: folder titles become headings at their binder depth,
	 * document titles optionally become headings, and a scene separator is inserted
	 * between consecutive sibling documents. Unlike compile_documents' AI path this
	 * needs no API key and is fully reproducible. With no `sectionLayouts` given it
	 * reflects only the *binder* structure, generic across every compile format.
	 * Passing a format's sectionLayouts applies that format's standard-layout
	 * title/numbering/page-break behavior per entry (see classifyLayout) - still
	 * best-effort, since the layouts' full rules live outside the project file.
	 */
	compileStructured(entries: StructuredEntry[], options: StructuredCompileOptions = {}): string {
		const {
			outputFormat = 'text',
			sceneSeparator = '',
			includeTitles = true,
			sectionLayouts,
		} = options;

		const heading = (title: string, depth: number): string => {
			const level = Math.min(Math.max(depth, 1), 6);
			if (outputFormat === 'markdown') return `${'#'.repeat(level)} ${title}`;
			if (outputFormat === 'html') return `<h${level}>${escapeHtml(title)}</h${level}>`;
			// Plain text: underline the top two levels, upper-case deeper ones.
			if (level === 1) return `${title}\n${'='.repeat(title.length)}`;
			if (level === 2) return `${title}\n${'-'.repeat(title.length)}`;
			return title.toUpperCase();
		};

		const pageBreak = (): string =>
			outputFormat === 'html' ? '<div style="page-break-before:always"></div>' : '\f';

		let chapterNumber = 0;
		const parts: string[] = [];
		let prevWasDocument = false;
		for (const entry of entries) {
			const level = Math.max(1, entry.depth);
			if (entry.isFolder) {
				parts.push(heading(entry.title, level));
				prevWasDocument = false;
				continue;
			}

			// Only override the generic behavior when this entry actually resolves to a
			// layout - an entry with no sectionTypeId isn't "AS-IS", it's unknown, and
			// should keep the generic includeTitles/sceneSeparator behavior.
			const layoutId = entry.sectionTypeId
				? sectionLayouts?.[entry.sectionTypeId]
				: undefined;
			const layout = layoutId ? classifyLayout(layoutId) : undefined;

			if (layout?.pageBreakBefore) parts.push(pageBreak());
			else if (prevWasDocument && sceneSeparator) parts.push(sceneSeparator);

			const seg: string[] = [];
			const titleVisible = layout ? layout.titleVisible : includeTitles && !!entry.title;
			if (titleVisible) {
				const title = layout?.numbered ? `Chapter ${++chapterNumber}` : entry.title;
				seg.push(heading(title, level));
			}
			const body = proseWithNotes(entry.content).trim();
			if (body)
				seg.push(
					outputFormat === 'html'
						? body
								.split(/\n{2,}/)
								.map(
									(block) => `<p>${escapeHtml(block).replace(/\n/g, '<br/>')}</p>`
								)
								.join('\n')
						: body
				);
			if (seg.length > 0) parts.push(seg.join('\n\n'));
			prevWasDocument = true;
		}

		const joined = parts.join('\n\n');
		return outputFormat === 'html' ? `<article>\n${joined}\n</article>` : joined;
	}

	searchInDocuments(
		documents: Array<{
			id: string;
			content: string;
			title: string;
			metadata?: Record<string, unknown>;
		}>,
		query: string,
		options: SearchOptions = {}
	): SearchResult[] {
		if (!query) return [];

		const {
			caseSensitive = false,
			regex = false,
			searchMetadata = false,
			maxResults = Infinity,
		} = options;

		const results: SearchResult[] = [];
		let resultCount = 0;

		for (const doc of documents) {
			if (resultCount >= maxResults) break;

			const matches: string[] = [];

			// Search in content
			matches.push(...this.findMatches(doc.content, query, { caseSensitive, regex }));

			// Search in metadata if requested
			if (searchMetadata && doc.metadata) {
				if (this.matchesQuery(doc.title, query, caseSensitive)) {
					matches.push(`Title: ${doc.title}`);
				}

				if (
					doc.metadata.synopsis &&
					typeof doc.metadata.synopsis === 'string' &&
					this.matchesQuery(doc.metadata.synopsis, query, caseSensitive)
				) {
					matches.push(`Synopsis: ${doc.metadata.synopsis.substring(0, 100)}...`);
				}

				if (
					doc.metadata.notes &&
					typeof doc.metadata.notes === 'string' &&
					this.matchesQuery(doc.metadata.notes, query, caseSensitive)
				) {
					matches.push(`Notes: ${doc.metadata.notes.substring(0, 100)}...`);
				}

				if (doc.metadata.keywords) {
					// scrivener-project.ts always joins keywords into a single comma-separated
					// string before it reaches here; accept a real array too for callers that don't.
					const keywordList = Array.isArray(doc.metadata.keywords)
						? (doc.metadata.keywords as unknown[])
						: typeof doc.metadata.keywords === 'string'
							? doc.metadata.keywords.split(',').map((k) => k.trim())
							: [];
					for (const keyword of keywordList) {
						if (
							typeof keyword === 'string' &&
							keyword &&
							this.matchesQuery(keyword, query, caseSensitive)
						) {
							matches.push(`Keyword: ${keyword}`);
						}
					}
				}
			}

			if (matches.length > 0) {
				results.push({
					documentId: doc.id,
					title: doc.title,
					matches: matches.slice(0, 10), // Limit matches per document
					wordCount: getAccurateWordCount(doc.content),
				});
				resultCount++;
			}
		}

		return results;
	}

	/**
	 * Export project in various formats
	 */
	async exportProject(
		structure: ScrivenerDocument[],
		format: string,
		options: Record<string, unknown> = {}
	): Promise<{ format: string; content: string; metadata: Record<string, unknown> }> {
		logger.info(`Exporting project as ${format}`);

		let content: string;
		const metadata: Record<string, unknown> = {
			exportDate: new Date().toISOString(),
			format,
			documentCount: this.countDocuments(structure),
		};

		switch (format) {
			case 'markdown':
				content = this.exportAsMarkdown(structure, options);
				break;

			case 'html':
				content = this.exportAsHtml(structure, options);
				break;

			case 'json':
				content = JSON.stringify(structure, null, 2);
				break;

			case 'epub':
				// Placeholder for EPUB export
				throw createError(
					ErrorCode.NOT_IMPLEMENTED,
					undefined,
					'EPUB export not yet implemented'
				);

			default:
				throw createError(
					ErrorCode.INVALID_INPUT,
					undefined,
					`Unsupported export format: ${format}`
				);
		}

		return { format, content, metadata };
	}

	/**
	 * Annotations and footnotes marked in a document's own RTF.
	 */
	extractAnnotations(rtfContent: string): Map<string, string> {
		return new Map([
			...this.rtfHandler.preserveScrivenerAnnotations(rtfContent),
			...findInlineAnnotations(this.rtfHandler.extractPlainText(rtfContent)),
		]);
	}

	/** `trash` holds the binder's trash subtree; its items are counted only as trashed. */
	getStatistics(
		documents: ScrivenerDocument[],
		trash: ScrivenerDocument[] = []
	): ProjectStatistics {
		const stats: ProjectStatistics = {
			totalDocuments: 0,
			totalFolders: 0,
			totalWords: 0,
			totalCharacters: 0,
			draftDocuments: 0,
			researchDocuments: 0,
			trashedDocuments: 0,
			metadata: {} as ProjectMetadata,
			documentsByType: {} as Record<string, number>,
			documentsByStatus: {} as Record<string, number>,
			documentsByLabel: {} as Record<string, number>,
			averageDocumentLength: 0,
			longestDocument: null,
			shortestDocument: null,
			recentlyModified: [],
		};

		let longest: { doc: ScrivenerDocument; words: number } | null = null;
		let shortest: { doc: ScrivenerDocument; words: number } | null = null;

		let textDocuments = 0;
		const processDocuments = (docs: ScrivenerDocument[], section?: string) => {
			for (const doc of docs) {
				stats.totalDocuments++;
				// Top-level DraftFolder/ResearchFolder nodes keep their raw binder type.
				const rawType = doc.type as string;
				const kind = getDocumentType(rawType);

				if (kind === DOCUMENT_TYPES.FOLDER) {
					stats.totalFolders++;
				} else if (kind === DOCUMENT_TYPES.TEXT) {
					textDocuments++;
					if (section === 'DraftFolder') stats.draftDocuments++;
					else if (section === 'ResearchFolder') stats.researchDocuments++;
					const text = doc.content || '';
					const words = doc.wordCount ?? getAccurateWordCount(text);
					stats.totalWords += words;
					stats.totalCharacters += doc.characterCount ?? text.length;
					if (doc.status) {
						stats.documentsByStatus[doc.status] =
							(stats.documentsByStatus[doc.status] || 0) + 1;
					}
					if (doc.label) {
						stats.documentsByLabel[doc.label] =
							(stats.documentsByLabel[doc.label] || 0) + 1;
					}
					if (!longest || words > longest.words) longest = { doc, words };
					if (!shortest || words < shortest.words) shortest = { doc, words };
				}

				stats.documentsByType[doc.type] = (stats.documentsByType[doc.type] || 0) + 1;

				if (doc.children) {
					processDocuments(doc.children, section ?? rawType);
				}
			}
		};

		processDocuments(documents);
		const countTrashed = (docs: ScrivenerDocument[]): void => {
			for (const doc of docs) {
				if (getDocumentType(doc.type as string) !== DOCUMENT_TYPES.FOLDER)
					stats.trashedDocuments++;
				if (doc.children) countTrashed(doc.children);
			}
		};
		countTrashed(trash);

		const toInfo = (entry: { doc: ScrivenerDocument; words: number }): DocumentInfo => ({
			id: entry.doc.id,
			title: entry.doc.title,
			type: entry.doc.type,
			wordCount: entry.words,
			path: [],
		});
		if (longest) stats.longestDocument = toInfo(longest);
		if (shortest) stats.shortestDocument = toInfo(shortest);

		if (textDocuments > 0) {
			stats.averageDocumentLength = Math.round(stats.totalWords / textDocuments);
		}

		return stats;
	}

	private compileToText(contents: RTFContent[], separator: string): string {
		return contents
			.map((c) => c.plainText)
			.filter((text) => text.trim())
			.join(separator);
	}

	private compileToMarkdown(
		contents: RTFContent[],
		separator: string,
		documents: Array<{ title: string }>
	): string {
		const parts: string[] = [];

		for (let i = 0; i < contents.length; i++) {
			const content = contents[i];
			const doc = documents[i];

			if (content.plainText?.trim()) {
				if (doc.title) parts.push(`# ${doc.title}\n`);

				if (content.formattedText) {
					let mdContent = '';
					for (const part of content.formattedText) {
						let text = part.text;
						if (part.style?.bold && part.style?.italic) {
							text = `***${text}***`;
						} else if (part.style?.bold) {
							text = `**${text}**`;
						} else if (part.style?.italic) {
							text = `*${text}*`;
						}
						mdContent += text;
					}
					parts.push(mdContent);
				} else {
					parts.push(content.plainText || '');
				}
			}
		}

		return parts.join(separator);
	}

	private compileToHtml(
		contents: RTFContent[],
		separator: string,
		documents: Array<{ title: string }>
	): string {
		const parts: string[] = ['<!DOCTYPE html>', '<html>', '<body>'];

		for (let i = 0; i < contents.length; i++) {
			const content = contents[i];
			const doc = documents[i];

			if (!content.plainText?.trim()) {
				continue;
			}

			if (doc.title) parts.push(`<h1>${escapeHtml(doc.title)}</h1>`);

			if (content.formattedText) {
				let html = '';
				for (const part of content.formattedText) {
					let text = escapeHtml(part.text);
					if (part.style?.bold) {
						text = `<strong>${text}</strong>`;
					}
					if (part.style?.italic) {
						text = `<em>${text}</em>`;
					}
					html += text;
				}

				const body = html.replace(/\n{2,}/g, '</p>\n<p>').replace(/\n/g, '<br/>');
				parts.push(`<p>${body}</p>`);
			} else {
				parts.push(`<p>${escapeHtml(content.plainText)}</p>`);
			}

			if (separator && i < contents.length - 1) {
				parts.push('<hr/>');
			}
		}

		parts.push('</body>', '</html>');
		return parts.join('\n');
	}

	private compileToLatex(_contents: RTFContent[], _documents: Array<{ title: string }>): string {
		const parts: string[] = ['\\documentclass{article}', '\\begin{document}'];

		for (let i = 0; i < _contents.length; i++) {
			const content = _contents[i];
			const doc = _documents[i];

			if (content.plainText?.trim()) {
				parts.push(`\\section{${this.escapeLatex(doc.title)}}`);

				if (content.formattedText) {
					let latexContent = '';
					for (const part of content.formattedText) {
						let text = this.escapeLatex(part.text);
						if (part.style?.bold && part.style?.italic) {
							text = `\\textbf{\\textit{${text}}}`;
						} else if (part.style?.bold) {
							text = `\\textbf{${text}}`;
						} else if (part.style?.italic) {
							text = `\\textit{${text}}`;
						}
						latexContent += text;
					}
					parts.push(latexContent);
				} else {
					const text = content.plainText || '';
					parts.push(this.escapeLatex(text));
				}

				if (i < _contents.length - 1) {
					parts.push('\\par\\bigskip');
				}
			}
		}

		parts.push('\\end{document}');
		return parts.join('\n\n');
	}

	private compileToJson(
		documents: Array<{ id: string; title: string }>,
		contents: RTFContent[],
		options: { includeSynopsis?: boolean; includeNotes?: boolean }
	): object {
		const result = {
			documents: documents.map((doc, index) => {
				const content = contents[index];
				const docData: Record<string, unknown> = {
					id: doc.id,
					title: doc.title,
					content: content.plainText || '',
					wordCount: getAccurateWordCount(content.plainText || ''),
				};

				if (content.formattedText) {
					docData.formattedText = content.formattedText;
				}

				// Include optional metadata based on options
				if (options.includeSynopsis && content.metadata?.synopsis) {
					docData.synopsis = content.metadata.synopsis;
				}

				if (options.includeNotes && content.metadata?.notes) {
					docData.notes = content.metadata.notes;
				}

				return docData;
			}),
			totalWordCount: contents.reduce((sum, c) => {
				const text = c.plainText || '';
				return sum + getAccurateWordCount(text);
			}, 0),
			metadata: {
				compiledAt: new Date().toISOString(),
				documentCount: documents.length,
			},
		};

		return result;
	}

	private findMatches(
		content: string,
		query: string,
		options: { caseSensitive?: boolean; regex?: boolean }
	): string[] {
		const matches: string[] = [];

		if (options.regex) {
			try {
				const flags = options.caseSensitive ? 'g' : 'gi';
				const regex = new RegExp(query, flags);
				for (const match of content.matchAll(regex)) {
					const contextStart = Math.max(0, match.index - 50);
					const contextEnd = Math.min(content.length, match.index + match[0].length + 50);
					matches.push(content.substring(contextStart, contextEnd));
					if (matches.length >= 10) break;
				}
			} catch (error) {
				logger.warn('Invalid regex pattern', {
					errorType: error instanceof Error ? error.name : 'UnknownError',
				});
			}
		} else {
			const searchContent = options.caseSensitive ? content : content.toLowerCase();
			const searchQuery = options.caseSensitive ? query : query.toLowerCase();

			let index = searchContent.indexOf(searchQuery);
			while (index !== -1 && matches.length < 10) {
				const contextStart = Math.max(0, index - 50);
				const contextEnd = Math.min(content.length, index + query.length + 50);
				const context = content.substring(contextStart, contextEnd);

				// Avoid duplicate contexts
				if (!matches.includes(context)) {
					matches.push(context);
				}

				index = searchContent.indexOf(searchQuery, index + 1);
			}
		}

		return matches;
	}

	private matchesQuery(text: string, query: string, caseSensitive: boolean): boolean {
		const searchText = caseSensitive ? text : text.toLowerCase();
		const searchQuery = caseSensitive ? query : query.toLowerCase();
		return searchText.includes(searchQuery);
	}

	private exportAsMarkdown(
		structure: ScrivenerDocument[],
		options: Record<string, unknown>
	): string {
		const lines: string[] = [];
		const includeMetadata = (options.includeMetadata as boolean) ?? true;
		const maxDepth = (options.maxDepth as number) ?? Infinity;
		const includeWordCounts = (options.includeWordCounts as boolean) ?? false;
		const includeStatus = (options.includeStatus as boolean) ?? false;
		const includeAnnotations = options.includeAnnotations === true;

		const processDocument = (doc: ScrivenerDocument, depth: number) => {
			if (depth > maxDepth) return;

			const heading = '#'.repeat(Math.min(depth + 1, 6));
			lines.push(`${heading} ${doc.title}`);

			if (includeMetadata) {
				if (doc.synopsis) {
					lines.push(`\n> ${doc.synopsis}\n`);
				}
				if (doc.keywords?.length) {
					lines.push(`**Keywords:** ${doc.keywords.join(', ')}\n`);
				}
				if (includeStatus && doc.status) {
					lines.push(`**Status:** ${doc.status}\n`);
				}
				if (includeWordCounts && doc.wordCount) {
					lines.push(`**Word Count:** ${doc.wordCount}\n`);
				}
			}

			if (doc.content) {
				lines.push(`\n${proseWithNotes(doc.content, includeAnnotations)}\n`);
			}

			if (doc.children) {
				for (const child of doc.children) {
					processDocument(child, depth + 1);
				}
			}
		};

		for (const doc of structure) {
			processDocument(doc, 0);
		}

		return lines.join('\n');
	}

	private exportAsHtml(structure: ScrivenerDocument[], options: Record<string, unknown>): string {
		const includeMetadata = (options.includeMetadata as boolean) ?? true;
		const maxDepth = (options.maxDepth as number) ?? Infinity;
		const includeWordCounts = (options.includeWordCounts as boolean) ?? false;
		const includeStatus = (options.includeStatus as boolean) ?? false;
		const includeAnnotations = options.includeAnnotations === true;

		const lines: string[] = [
			'<!DOCTYPE html>',
			'<html>',
			'<head>',
			'<meta charset="UTF-8">',
			'<title>Scrivener Project Export</title>',
			'<style>',
			'body { font-family: Georgia, serif; max-width: 800px; margin: 0 auto; padding: 20px; }',
			'h1, h2, h3, h4, h5, h6 { font-family: Arial, sans-serif; }',
			'.synopsis { font-style: italic; color: #666; }',
			'.keywords { color: #999; font-size: 0.9em; }',
			'.status { color: #007acc; font-weight: bold; }',
			'.word-count { color: #888; font-size: 0.8em; }',
			'</style>',
			'</head>',
			'<body>',
		];

		const processDocument = (doc: ScrivenerDocument, depth: number) => {
			if (depth > maxDepth) return;

			const tag = `h${Math.min(depth + 1, 6)}`;
			lines.push(`<${tag}>${escapeHtml(doc.title)}</${tag}>`);

			if (includeMetadata) {
				if (doc.synopsis) {
					lines.push(`<p class="synopsis">${escapeHtml(doc.synopsis)}</p>`);
				}

				if (doc.keywords?.length) {
					lines.push(
						`<p class="keywords">Keywords: ${doc.keywords.map((k: string) => escapeHtml(k)).join(', ')}</p>`
					);
				}

				if (includeStatus && doc.status) {
					lines.push(`<p class="status">Status: ${escapeHtml(doc.status)}</p>`);
				}

				if (includeWordCounts && doc.wordCount) {
					lines.push(`<p class="word-count">Word Count: ${doc.wordCount}</p>`);
				}
			}

			if (doc.content) {
				lines.push(
					`<div>${escapeHtml(proseWithNotes(doc.content, includeAnnotations))}</div>`
				);
			}

			if (doc.children) {
				lines.push('<div class="children">');
				for (const child of doc.children) {
					processDocument(child, depth + 1);
				}
				lines.push('</div>');
			}
		};

		for (const doc of structure) {
			processDocument(doc, 0);
		}

		lines.push('</body>', '</html>');
		return lines.join('\n');
	}

	private escapeLatex(text: string): string {
		// Single pass: sequential replaces re-escaped the braces that
		// \textbackslash{} itself introduces.
		const map: Record<string, string> = {
			'\\': '\\textbackslash{}',
			'{': '\\{',
			'}': '\\}',
			_: '\\_',
			'%': '\\%',
			'#': '\\#',
			'&': '\\&',
			$: '\\$',
			'~': '\\textasciitilde{}',
			'^': '\\textasciicircum{}',
		};
		return text.replace(/[\\{}_%#&$~^]/g, (ch) => map[ch]);
	}

	private countDocuments(structure: ScrivenerDocument[]): number {
		let count = 0;
		const traverse = (docs: ScrivenerDocument[]) => {
			for (const doc of docs) {
				count++;
				if (doc.children) {
					traverse(doc.children);
				}
			}
		};
		traverse(structure);
		return count;
	}
}
