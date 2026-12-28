/**
 * Tests for CompilationService
 */

import { CompilationService } from '../../../src/services/compilation-service.js';
import { RTFHandler } from '../../../src/services/parsers/rtf-handler.js';
import type { RTFContent } from '../../../src/services/parsers/rtf-handler.js';

// Mock RTFHandler
jest.mock('../../../src/services/parsers/rtf-handler.js');

describe('CompilationService', () => {
	let compilationService: CompilationService;
	let mockRtfHandler: jest.Mocked<RTFHandler>;

	beforeEach(() => {
		jest.clearAllMocks();
		compilationService = new CompilationService();
		mockRtfHandler = (compilationService as any).rtfHandler;
	});

	describe('compileDocuments', () => {
		const mockDocuments = [
			{
				id: 'doc1',
				title: 'Chapter 1',
				content: {
					plainText: 'Chapter 1 content',
					formattedText: [{ text: 'Chapter 1 content' }],
					metadata: {
						synopsis: 'Chapter 1 synopsis',
						notes: 'Chapter 1 notes',
					},
				} as RTFContent,
			},
			{
				id: 'doc2',
				title: 'Chapter 2',
				content: {
					plainText: 'Chapter 2 content',
					formattedText: [
						{ text: 'Chapter 2 ', style: { bold: true } },
						{ text: 'content', style: { italic: true } },
					],
					metadata: {
						synopsis: 'Chapter 2 synopsis',
						notes: 'Chapter 2 notes',
					},
				} as RTFContent,
			},
		];

		describe('JSON compilation', () => {
			it('should compile to JSON with default options', async () => {
				const result = await compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'json',
				});

				expect(result).toMatchObject({
					documents: expect.arrayContaining([
						expect.objectContaining({
							id: 'doc1',
							title: 'Chapter 1',
							content: 'Chapter 1 content',
							wordCount: 3,
						}),
					]),
					totalWordCount: 6,
					metadata: expect.objectContaining({
						documentCount: 2,
					}),
				});
			});

			it('should include synopsis when option is set', async () => {
				const result = (await compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'json',
					includeSynopsis: true,
				})) as any;

				expect(result.documents[0].synopsis).toBe('Chapter 1 synopsis');
				expect(result.documents[1].synopsis).toBe('Chapter 2 synopsis');
			});

			it('should include notes when option is set', async () => {
				const result = (await compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'json',
					includeNotes: true,
				})) as any;

				expect(result.documents[0].notes).toBe('Chapter 1 notes');
				expect(result.documents[1].notes).toBe('Chapter 2 notes');
			});

			it('should exclude metadata when options are false', async () => {
				const result = (await compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'json',
					includeSynopsis: false,
					includeNotes: false,
				})) as any;

				expect(result.documents[0].synopsis).toBeUndefined();
				expect(result.documents[0].notes).toBeUndefined();
			});
		});

		describe('Markdown compilation', () => {
			it('should compile to markdown with formatting', async () => {
				const result = await compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'markdown',
				});

				expect(result).toContain('# Chapter 1');
				expect(result).toContain('Chapter 1 content');
				expect(result).toContain('# Chapter 2');
				expect(result).toContain('**Chapter 2 ***content*');
			});

			it('should use custom separator', async () => {
				const result = await compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'markdown',
					separator: '\n***\n',
				});

				expect(result).toContain('\n***\n');
			});
		});

		describe('HTML compilation', () => {
			it('should compile to HTML with proper escaping', async () => {
				const docsWithSpecialChars = [
					{
						id: 'doc1',
						title: 'Chapter & Title',
						content: 'Content with <tags> & "quotes"',
					},
				];

				const result = await compilationService.compileDocuments(docsWithSpecialChars, {
					outputFormat: 'html',
				});

				expect(result).toContain('Chapter &amp; Title');
				expect(result).toContain('Content with &lt;tags&gt; &amp; &quot;quotes&quot;');
				expect(result).toContain('<!DOCTYPE html>');
			});

			it('should apply formatting styles', async () => {
				const result = await compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'html',
				});

				expect(result).toContain('<strong>Chapter 2 </strong>');
				expect(result).toContain('<em>content</em>');
			});
		});

		describe('LaTeX compilation', () => {
			it('should compile to LaTeX with proper escaping', async () => {
				const docsWithSpecialChars = [
					{
						id: 'doc1',
						title: 'Chapter_with_underscores',
						content: 'Content with $math$ and %percent',
					},
				];

				const result = await compilationService.compileDocuments(docsWithSpecialChars, {
					outputFormat: 'latex',
				});

				expect(result).toContain('\\section{Chapter\\_with\\_underscores}');
				expect(result).toContain('Content with \\$math\\$ and \\%percent');
				expect(result).toContain('\\documentclass{article}');
				expect(result).toContain('\\begin{document}');
				expect(result).toContain('\\end{document}');
			});

			it('omits the trailing separator after the last document and joins the others with one', async () => {
				const result = (await compilationService.compileDocuments(
					[
						{ id: 'a', title: 'A', content: 'alpha' },
						{ id: 'b', title: 'B', content: 'beta' },
					],
					{ outputFormat: 'latex' }
				)) as string;

				expect(result.match(/\\par\\bigskip/g)).toHaveLength(1);
				expect(result.indexOf('\\par\\bigskip')).toBeGreaterThan(result.indexOf('alpha'));
				expect(result.indexOf('\\par\\bigskip')).toBeLessThan(
					result.indexOf('\\section{B}')
				);
			});

			it('emits no separator for a single document', async () => {
				const result = await compilationService.compileDocuments(
					[{ id: 'a', title: 'A', content: 'alpha' }],
					{ outputFormat: 'latex' }
				);

				expect(result).not.toContain('\\par\\bigskip');
			});

			it('skips empty or whitespace-only documents entirely', async () => {
				const result = await compilationService.compileDocuments(
					[
						{ id: 'a', title: 'A', content: 'alpha' },
						{ id: 'b', title: 'Blank', content: '   \n  ' },
						{ id: 'c', title: 'C', content: 'gamma' },
					],
					{ outputFormat: 'latex' }
				);

				expect(result).not.toContain('Blank');
				expect(result).toContain('\\section{A}');
				expect(result).toContain('\\section{C}');
			});

			it('renders bold, italic and bold-italic runs', async () => {
				const result = await compilationService.compileDocuments(
					[
						{
							id: 'a',
							title: 'A',
							content: {
								plainText: 'x y z',
								formattedText: [
									{ text: 'x', style: { bold: true } },
									{ text: 'y', style: { italic: true } },
									{ text: 'z', style: { bold: true, italic: true } },
								],
							} as RTFContent,
						},
					],
					{ outputFormat: 'latex' }
				);

				expect(result).toContain('\\textbf{x}\\textit{y}\\textbf{\\textit{z}}');
			});
		});

		describe('Text compilation', () => {
			it('should compile to plain text', async () => {
				const result = await compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'text',
				});

				expect(result).toBe('Chapter 1 content\n\n---\n\nChapter 2 content');
			});

			it('should handle string content', async () => {
				const docsWithStringContent = [
					{ id: 'doc1', title: 'Title', content: 'Plain string content' },
				];

				const result = await compilationService.compileDocuments(docsWithStringContent, {
					outputFormat: 'text',
				});

				expect(result).toBe('Plain string content');
			});
		});

		it('should throw error for unsupported format', async () => {
			await expect(
				compilationService.compileDocuments(mockDocuments, {
					outputFormat: 'unsupported' as any,
				})
			).rejects.toThrow('Unsupported output format: unsupported');
		});
	});

	describe('extractAnnotations', () => {
		it('should extract annotations from RTF content', () => {
			const mockAnnotations = new Map([
				['annotation1', 'This is an annotation'],
				['comment1', 'This is a comment'],
				['footnote1', 'This is a footnote'],
			]);

			mockRtfHandler.preserveScrivenerAnnotations = jest
				.fn()
				.mockReturnValue(mockAnnotations);
			mockRtfHandler.extractPlainText = jest.fn().mockReturnValue('');

			const rtfContent = '{\\rtf1 Some content with annotations}';
			const result = compilationService.extractAnnotations(rtfContent);

			expect(result).toEqual(mockAnnotations);
			expect(mockRtfHandler.preserveScrivenerAnnotations).toHaveBeenCalledWith(rtfContent);
		});

		it('should return empty map for content without annotations', () => {
			mockRtfHandler.preserveScrivenerAnnotations = jest.fn().mockReturnValue(new Map());
			mockRtfHandler.extractPlainText = jest.fn().mockReturnValue('Plain content');

			const result = compilationService.extractAnnotations('{\\rtf1 Plain content}');

			expect(result.size).toBe(0);
		});
	});

	describe('searchInDocuments', () => {
		it('returns no results for an empty query', () => {
			expect(
				compilationService.searchInDocuments(
					[{ id: 'doc', title: 'Doc', content: 'text' }],
					''
				)
			).toEqual([]);
		});

		it('uses each regex occurrence to locate its context', () => {
			const first = `first ${'a'.repeat(60)} needle ${'b'.repeat(60)}`;
			const second = `second ${'c'.repeat(60)} needle ${'d'.repeat(60)}`;
			const results = compilationService.searchInDocuments(
				[{ id: 'doc', title: 'Doc', content: `${first}\n${second}` }],
				'needle',
				{ regex: true }
			);
			expect(results[0].matches).toEqual([
				`${'a'.repeat(49)} needle ${'b'.repeat(49)}`,
				`${'c'.repeat(49)} needle ${'d'.repeat(49)}`,
			]);
		});

		const mockSearchDocs = [
			{
				id: 'doc1',
				title: 'Test Document',
				content: 'This is a test document with some content about testing.',
				metadata: {
					synopsis: 'A document for testing search',
					notes: 'Contains test-related content',
					keywords: 'test, search, document',
				},
			},
			{
				id: 'doc2',
				title: 'Another Document',
				content: 'This document has different content without the search term.',
				metadata: {
					synopsis: 'Another synopsis',
					notes: 'Different notes',
				},
			},
		];

		it('should find matches in content', () => {
			const results = compilationService.searchInDocuments(mockSearchDocs, 'test');

			expect(results).toHaveLength(1);
			expect(results[0].documentId).toBe('doc1');
			expect(results[0].matches.length).toBeGreaterThan(0);
			expect(results[0].wordCount).toBe(10);
		});

		it('should perform case-sensitive search when enabled', () => {
			// Search for 'This' which is capitalized in the content
			const results = compilationService.searchInDocuments(mockSearchDocs, 'This', {
				caseSensitive: true,
			});

			expect(results).toHaveLength(2); // Both docs start with 'This'

			// Search for 'test' lowercase should find matches
			const resultsLowercase = compilationService.searchInDocuments(mockSearchDocs, 'test', {
				caseSensitive: true,
			});

			expect(resultsLowercase).toHaveLength(1);
			expect(resultsLowercase[0].documentId).toBe('doc1');
			expect(resultsLowercase[0].matches.length).toBeGreaterThan(0);
		});

		it('should search in metadata when enabled', () => {
			const results = compilationService.searchInDocuments(mockSearchDocs, 'synopsis', {
				searchMetadata: true,
			});

			expect(results).toHaveLength(1); // Only doc2 has 'synopsis' in metadata
			expect(results[0].documentId).toBe('doc2');
			expect(results[0].matches).toContainEqual(expect.stringContaining('Synopsis: '));
		});

		it('should search in keywords', () => {
			const results = compilationService.searchInDocuments(mockSearchDocs, 'search', {
				searchMetadata: true,
			});

			expect(results).toHaveLength(2); // Both docs have 'search' (doc1 in keyword string, doc2 in content)

			const doc1Result = results.find((r) => r.documentId === 'doc1');
			expect(doc1Result?.matches).toContainEqual('Keyword: search');
		});

		it('should limit results when maxResults is set', () => {
			const manyDocs = Array(10)
				.fill(null)
				.map((_, i) => ({
					id: `doc${i}`,
					title: `Document ${i}`,
					content: `Content with test in document ${i}`,
					metadata: {},
				}));

			const results = compilationService.searchInDocuments(manyDocs, 'test', {
				maxResults: 3,
			});

			expect(results).toHaveLength(3);
		});

		it('should handle regex search', () => {
			const results = compilationService.searchInDocuments(mockSearchDocs, 'test.*document', {
				regex: true,
			});

			expect(results).toHaveLength(1);
			expect(results[0].documentId).toBe('doc1');
		});

		it('should handle invalid regex gracefully', () => {
			const results = compilationService.searchInDocuments(mockSearchDocs, '[invalid(regex', {
				regex: true,
			});

			expect(results).toHaveLength(0);
		});
	});

	describe('exportProject', () => {
		const mockStructure: any[] = [
			{
				id: 'doc1',
				title: 'Chapter 1',
				type: 'Text',
				path: '/Draft/Chapter 1',
				content: 'Chapter 1 content',
				synopsis: 'Chapter 1 synopsis',
				keywords: ['chapter', 'one'],
				status: 'Draft',
				wordCount: 100,
				children: [],
			},
			{
				id: 'folder1',
				title: 'Part 1',
				type: 'Folder',
				path: '/Draft/Part 1',
				children: [
					{
						id: 'doc2',
						title: 'Chapter 2',
						type: 'Text',
						path: '/Draft/Part 1/Chapter 2',
						content: 'Chapter 2 content',
						children: [],
					},
				],
			},
		];

		describe('Markdown export', () => {
			it('should export with default options', async () => {
				const result = await compilationService.exportProject(mockStructure, 'markdown');

				expect(result.format).toBe('markdown');
				expect(result.content).toContain('# Chapter 1');
				expect(result.content).toContain('> Chapter 1 synopsis');
				expect(result.content).toContain('**Keywords:** chapter, one');
				expect(result.content).toContain('Chapter 1 content');
				expect(result.metadata.documentCount).toBe(3);
			});

			it('should respect maxDepth option', async () => {
				const result = await compilationService.exportProject(mockStructure, 'markdown', {
					maxDepth: 0,
				});

				expect(result.content).toContain('Chapter 1');
				expect(result.content).not.toContain('Chapter 2');
			});

			it('should include status and word count when options are set', async () => {
				const result = await compilationService.exportProject(mockStructure, 'markdown', {
					includeStatus: true,
					includeWordCounts: true,
				});

				expect(result.content).toContain('**Status:** Draft');
				expect(result.content).toContain('**Word Count:** 100');
			});

			it('should exclude metadata when option is false', async () => {
				const result = await compilationService.exportProject(mockStructure, 'markdown', {
					includeMetadata: false,
				});

				expect(result.content).not.toContain('> Chapter 1 synopsis');
				expect(result.content).not.toContain('**Keywords:**');
			});
		});

		describe('HTML export', () => {
			it('should export with proper HTML structure', async () => {
				const result = await compilationService.exportProject(mockStructure, 'html');

				expect(result.format).toBe('html');
				expect(result.content).toContain('<!DOCTYPE html>');
				expect(result.content).toContain('<h1>Chapter 1</h1>');
				expect(result.content).toContain('<p class="synopsis">Chapter 1 synopsis</p>');
				expect(result.content).toContain('<p class="keywords">Keywords: chapter, one</p>');
			});

			it('should include custom styles for status and word count', async () => {
				const result = await compilationService.exportProject(mockStructure, 'html', {
					includeStatus: true,
					includeWordCounts: true,
				});

				expect(result.content).toContain('.status { color: #007acc; font-weight: bold; }');
				expect(result.content).toContain('.word-count { color: #888; font-size: 0.8em; }');
				expect(result.content).toContain('<p class="status">Status: Draft</p>');
				expect(result.content).toContain('<p class="word-count">Word Count: 100</p>');
			});

			it('should respect maxDepth option', async () => {
				const result = await compilationService.exportProject(mockStructure, 'html', {
					maxDepth: 0,
				});

				expect(result.content).toContain('Chapter 1');
				expect(result.content).not.toContain('Chapter 2');
			});
		});

		describe('JSON export', () => {
			it('should export as JSON string', async () => {
				const result = await compilationService.exportProject(mockStructure, 'json');

				expect(result.format).toBe('json');
				const parsed = JSON.parse(result.content);
				expect(parsed).toEqual(mockStructure);
			});
		});

		it('should throw error for EPUB format (not implemented)', async () => {
			await expect(compilationService.exportProject(mockStructure, 'epub')).rejects.toThrow(
				'EPUB export not yet implemented'
			);
		});

		it('should throw error for unsupported format', async () => {
			await expect(compilationService.exportProject(mockStructure, 'pdf')).rejects.toThrow(
				'Unsupported export format: pdf'
			);
		});
	});

	describe('getStatistics', () => {
		it('should calculate project statistics', () => {
			const documents: any[] = [
				{ id: '1', title: 'Doc1', type: 'Text', path: '/Draft/Doc1', children: [] },
				{
					id: '2',
					title: 'Folder1',
					type: 'Folder',
					path: '/Draft/Folder1',
					children: [
						{
							id: '3',
							title: 'Doc2',
							type: 'Text',
							path: '/Draft/Folder1/Doc2',
							children: [],
						},
					],
				},
			];

			const stats = compilationService.getStatistics(documents);

			expect(stats).toMatchObject({
				totalDocuments: 3,
				totalFolders: 1,
				documentsByType: {
					Text: 2,
					Folder: 1,
				},
			});
		});
	});

	describe('compileStructured with sectionLayouts', () => {
		const entries = [
			{
				title: 'Chapter One',
				content: 'First chapter body.',
				depth: 1,
				isFolder: false,
				sectionTypeId: 'chapter-type',
			},
			{
				title: 'Chapter Two',
				content: 'Second chapter body.',
				depth: 1,
				isFolder: false,
				sectionTypeId: 'chapter-type',
			},
		];

		it('renders auto-numbered titles and a page break for a recognized CHAPTER-NUMBER layout', () => {
			const result = compilationService.compileStructured(entries, {
				sectionLayouts: { 'chapter-type': 'CHAPTER-NUMBER' },
			});

			expect(result).toContain('Chapter 1');
			expect(result).toContain('Chapter 2');
			expect(result).not.toContain('Chapter One');
			expect(result).toContain('\f');
		});

		it('falls back to generic includeTitles/sceneSeparator behavior for an unrecognized layout', () => {
			const result = compilationService.compileStructured(entries, {
				sectionLayouts: { 'chapter-type': 'CUSTOM-GUID-LAYOUT-1234' },
				sceneSeparator: '* * *',
			});

			expect(result).toContain('Chapter One');
			expect(result).toContain('Chapter Two');
			expect(result).not.toContain('\f');
		});

		it('shows the title without numbering or a page break for TEXT-WITH-HEADER', () => {
			const result = compilationService.compileStructured(entries, {
				sectionLayouts: { 'chapter-type': 'TEXT-WITH-HEADER' },
			});

			expect(result).toContain('Chapter One');
			expect(result).toContain('Chapter Two');
			expect(result).not.toContain('Chapter 1');
			expect(result).not.toContain('\f');
		});

		it('shows the title and breaks the page before each section for NEW-PAGE-HEADER', () => {
			const result = compilationService.compileStructured(entries, {
				sectionLayouts: { 'chapter-type': 'NEW-PAGE-HEADER' },
			});

			expect(result).toContain('Chapter One');
			expect(result).not.toContain('Chapter 1');
			expect(result.match(/\f/g)).toHaveLength(2);
		});

		it('hides the title and adds no page break for AS-IS, even with includeTitles on', () => {
			const result = compilationService.compileStructured(entries, {
				sectionLayouts: { 'chapter-type': 'AS-IS' },
				includeTitles: true,
			});

			expect(result).not.toContain('Chapter One');
			expect(result).toContain('First chapter body.');
			expect(result).not.toContain('\f');
		});

		it('resolves layout ids case-insensitively', () => {
			const result = compilationService.compileStructured(entries, {
				sectionLayouts: { 'chapter-type': 'new-page-header' },
			});

			expect(result.match(/\f/g)).toHaveLength(2);
		});

		it('ignores sectionLayouts for an entry with no matching sectionTypeId', () => {
			const result = compilationService.compileStructured(
				[{ title: 'Untyped', content: 'body', depth: 1, isFolder: false }],
				{ sectionLayouts: { 'chapter-type': 'CHAPTER-NUMBER' } }
			);

			expect(result).toContain('Untyped');
			expect(result).not.toContain('Chapter 1');
		});
	});
});
