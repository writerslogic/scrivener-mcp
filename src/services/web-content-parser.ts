/**
 * Web Content Parser Service
 * Extracts and processes content from HTML sources using htmlparser2 and css-select
 */

import { parseDocument } from 'htmlparser2';
import { selectAll, selectOne } from 'css-select';
import { getInnerHTML, getOuterHTML, prepend, removeElement } from 'domutils';
import { isTag, isText, hasChildren } from 'domhandler';
import type { AnyNode, Document, Element } from 'domhandler';
import TurndownService from 'turndown';
import type { ContentExtractionOptions } from '../types/analysis.js';
import { getLogger } from '../core/logger.js';
import { splitIntoSentences } from '../utils/common.js';

const logger = getLogger('WebContentParser');

type Dom = Document;

function load(html: string): Dom {
	return parseDocument(html);
}

function all($: Dom, selector: string): Element[] {
	return selectAll<AnyNode, Element>(selector, $);
}

function removeAll($: Dom, selector: string): void {
	for (const el of all($, selector)) removeElement(el);
}

function textOf(nodes: AnyNode[]): string {
	let out = '';
	for (const node of nodes) {
		if (isText(node)) out += node.data;
		else if (isTag(node)) {
			if (node.name !== 'script' && node.name !== 'style') out += textOf(node.children);
		} else if (hasChildren(node)) out += textOf(node.children);
	}
	return out;
}

function innerHtml(nodes: Element[]): string {
	return nodes.length > 0 ? getInnerHTML(nodes[0]) : '';
}

function attrOf(nodes: Element[], name: string): string | undefined {
	return nodes[0]?.attribs[name];
}

/** Inner HTML of <body>, or of the whole fragment when the source has no <body>. */
function bodyHtml($: Dom): string {
	const body = selectOne('body', $);
	return body ? getInnerHTML(body) : getInnerHTML($);
}

export interface ParsedWebContent {
	title?: string;
	author?: string;
	publishDate?: string;
	content: string;
	summary?: string;
	metadata: {
		wordCount?: number;
		paragraphCount?: number;
		imageCount?: number;
		linkCount?: number;
		headingCount?: number;
		[key: string]: string | number | boolean | undefined;
	};
	links: Array<{
		text: string;
		url: string;
		type?: 'internal' | 'external' | string;
	}>;
	images: Array<{
		alt?: string;
		src?: string;
		url?: string;
		title?: string;
		caption?: string;
	}>;
	headings?: Array<{
		level: number;
		text: string;
		id?: string;
	}>;
}

export interface ResearchExtraction {
	facts: string[];
	quotes: string[];
	statistics: string[];
	sources: string[];
	keyTerms: string[];
	relevanceScore: number;
}

// ContentExtractionOptions is imported from types/analysis.js

export class WebContentParser {
	private turndownService: TurndownService;

	constructor() {
		this.turndownService = new TurndownService({
			headingStyle: 'atx',
			bulletListMarker: '-',
			codeBlockStyle: 'fenced',
		});

		// Configure turndown service for better markdown conversion
		this.turndownService.addRule('removeComments', {
			filter: (node) => node.nodeType === 8,
			replacement: () => '',
		});

		this.turndownService.addRule('removeScript', {
			filter: ['script', 'style', 'noscript'],
			replacement: () => '',
		});
	}

	parseHtmlContent(
		html: string,
		baseUrl?: string,
		options: ContentExtractionOptions = {}
	): ParsedWebContent {
		const $ = load(html);

		if (options.removeElements) {
			options.removeElements.forEach((selector: string) => {
				removeAll($, selector);
			});
		}

		removeAll(
			$,
			'script, style, noscript, nav, footer, aside, .ads, .advertisement, .social-share'
		);

		const title = this.extractTitle($);
		const author = this.extractAuthor($);
		const publishDate = this.extractPublishDate($);

		const content = this.extractMainContent($, options.mainContentSelector);
		const summary = this.extractSummary($);

		const links = options.includeLinks ? this.extractLinks($, baseUrl) : [];
		const images = options.includeImages ? this.extractImages($, baseUrl) : [];
		const headings = options.includeHeadings ? this.extractHeadings($) : [];

		const metadata = this.calculateMetadata($, content);

		return {
			title,
			author,
			publishDate,
			content: options.convertToMarkdown ? this.turndownService.turndown(content) : content,
			summary,
			metadata,
			links,
			images,
			headings,
		};
	}

	extractResearchData(parsedContent: ParsedWebContent, keywords?: string[]): ResearchExtraction {
		const $ = load(parsedContent.content);
		const body = selectOne('body', $);
		const text = textOf(body ? [body] : $.children) || parsedContent.content;

		const facts = this.extractFacts(text);

		const quotes = this.extractQuotes($, text);

		const statistics = this.extractStatistics(text);

		const sources = this.extractSources($, parsedContent.links);

		const keyTerms = this.extractKeyTerms(text, keywords);

		const relevanceScore = this.calculateRelevanceScore(text, keyTerms, keywords);

		return {
			facts,
			quotes,
			statistics,
			sources,
			keyTerms,
			relevanceScore,
		};
	}

	htmlToMarkdown(
		html: string,
		options?: { preserveImages?: boolean; preserveLinks?: boolean }
	): string {
		const $ = load(html);
		if (options?.preserveImages === false) removeAll($, 'img');
		if (options?.preserveLinks === false) {
			for (const anchor of all($, 'a')) {
				for (const child of [...anchor.children]) prepend(anchor, child);
				removeElement(anchor);
			}
		}

		return this.turndownService.turndown(getOuterHTML($.children));
	}

	extractArticleContent(html: string): {
		title: string;
		content: string;
		metadata: Record<string, unknown>;
	} {
		const $ = load(html);

		// Try common article selectors
		const articleSelectors = [
			'article',
			'.post-content',
			'.entry-content',
			'.article-content',
			'.content',
			'main',
			'.main-content',
		];

		let articleContent = '';
		for (const selector of articleSelectors) {
			const element = all($, selector);
			if (element.length > 0 && textOf(element).trim().length > 200) {
				articleContent = innerHtml(element);
				break;
			}
		}

		// Fallback to body if no article content found
		if (!articleContent) {
			articleContent = bodyHtml($) || html;
		}

		return {
			title: this.extractTitle($),
			content: this.turndownService.turndown(articleContent),
			metadata: this.extractArticleMetadata($),
		};
	}

	private extractMainContent($: Dom, selector?: string): string {
		if (selector) {
			const selected = all($, selector);
			if (selected.length > 0) {
				return innerHtml(selected);
			}
		}

		// Try common content selectors in order of preference
		const contentSelectors = [
			'article',
			'.post-content',
			'.entry-content',
			'.article-content',
			'.content',
			'main .content',
			'#content',
			'.main-content',
			'main',
		];

		for (const selector of contentSelectors) {
			const element = all($, selector);
			if (element.length > 0) {
				const text = textOf(element).trim();
				if (text.length > 100) {
					// Ensure substantial content
					return innerHtml(element);
				}
			}
		}

		// Fallback: extract from body, removing navigation and sidebars
		removeAll($, 'nav, .nav, .navigation, .sidebar, .side-bar, header, footer');
		return bodyHtml($);
	}

	private extractTitle($: Dom): string {
		// Try different title sources in order of preference
		const titleSources = [
			'h1',
			'.title',
			'.post-title',
			'.article-title',
			'.entry-title',
			'title',
			'[property="og:title"]',
			'[name="twitter:title"]',
		];

		for (const source of titleSources) {
			const element = all($, source);
			if (element.length > 0) {
				const title =
					source === 'title' || source.includes('[')
						? attrOf(element, 'content') || textOf(element)
						: textOf(element);

				if (title && title.trim().length > 0) {
					return title.trim();
				}
			}
		}

		return 'Untitled';
	}

	private extractAuthor($: Dom): string | undefined {
		const authorSelectors = [
			'.author',
			'.byline',
			'.post-author',
			'.article-author',
			'[rel="author"]',
			'[property="author"]',
			'[name="author"]',
		];

		for (const selector of authorSelectors) {
			const element = all($, selector);
			if (element.length > 0) {
				const author = attrOf(element, 'content') || textOf(element);
				if (author && author.trim().length > 0) {
					return author.trim();
				}
			}
		}

		return undefined;
	}

	private extractPublishDate($: Dom): string | undefined {
		const dateSelectors = [
			'time[datetime]',
			'.date',
			'.publish-date',
			'.post-date',
			'[property="article:published_time"]',
			'[name="date"]',
		];

		for (const selector of dateSelectors) {
			const element = all($, selector);
			if (element.length > 0) {
				const date =
					attrOf(element, 'datetime') || attrOf(element, 'content') || textOf(element);
				if (date && date.trim().length > 0) {
					return date.trim();
				}
			}
		}

		return undefined;
	}

	private extractSummary($: Dom): string | undefined {
		const summarySelectors = [
			'.summary',
			'.excerpt',
			'.description',
			'[name="description"]',
			'[property="og:description"]',
			'[name="twitter:description"]',
		];

		for (const selector of summarySelectors) {
			const element = all($, selector);
			if (element.length > 0) {
				const summary = attrOf(element, 'content') || textOf(element);
				if (summary && summary.trim().length > 0) {
					return summary.trim();
				}
			}
		}

		return undefined;
	}

	private extractLinks(
		$: Dom,
		baseUrl?: string
	): Array<{ text: string; url: string; type: 'internal' | 'external' }> {
		const links: Array<{ text: string; url: string; type: 'internal' | 'external' }> = [];

		all($, 'a[href]').forEach((element) => {
			const href = element.attribs.href;
			const text = textOf([element]).trim();

			if (href && text) {
				let url = href;

				if (baseUrl && href.startsWith('/')) {
					url = new URL(href, baseUrl).href;
				}

				const type =
					href.startsWith('http') && baseUrl && !href.includes(new URL(baseUrl).hostname)
						? 'external'
						: 'internal';

				links.push({ text, url, type });
			}
		});

		return links;
	}

	private extractImages(
		$: Dom,
		baseUrl?: string
	): Array<{ alt: string; src: string; title?: string }> {
		const images: Array<{ alt: string; src: string; title?: string }> = [];

		all($, 'img[src]').forEach((element) => {
			const src = element.attribs.src;
			const alt = element.attribs.alt || '';
			const title = element.attribs.title;

			if (src) {
				let imageSrc = src;

				if (baseUrl && src.startsWith('/')) {
					imageSrc = new URL(src, baseUrl).href;
				}

				images.push({ alt, src: imageSrc, title });
			}
		});

		return images;
	}

	private extractHeadings($: Dom): Array<{ level: number; text: string; id?: string }> {
		const headings: Array<{ level: number; text: string; id?: string }> = [];

		all($, 'h1, h2, h3, h4, h5, h6').forEach((element) => {
			const level = parseInt(element.name.charAt(1)) || 1;
			const text = textOf([element]).trim();
			const id = element.attribs.id;

			if (text) {
				headings.push({ level, text, id });
			}
		});

		return headings;
	}

	private calculateMetadata($: Dom, content: string): ParsedWebContent['metadata'] {
		const text = textOf(load(content).children);
		const words = text
			.trim()
			.split(/\s+/)
			.filter((word: string) => word.length > 0);

		return {
			wordCount: words.length,
			paragraphCount: all($, 'p').length,
			imageCount: all($, 'img').length,
			linkCount: all($, 'a[href]').length,
			headingCount: all($, 'h1, h2, h3, h4, h5, h6').length,
		};
	}

	private extractFacts(text: string): string[] {
		const facts: string[] = [];
		const sentences = splitIntoSentences(text);

		// Look for sentences with factual patterns
		const factPatterns = [
			/\b\d+(\.\d+)?%?\b/, // Numbers/percentages
			/\b(according to|research shows|studies indicate|data reveals)\b/i,
			/\b(proved|demonstrated|discovered|found|established)\b/i,
			/\b(since|during|in \d{4}|between \d{4})\b/i, // Time references
		];

		sentences.forEach((sentence) => {
			if (
				sentence.trim().length > 20 &&
				factPatterns.some((pattern) => pattern.test(sentence))
			) {
				facts.push(sentence.trim());
			}
		});

		return facts.slice(0, 20); // Limit to 20 facts
	}

	private extractQuotes($: Dom, text: string): string[] {
		const quotes: string[] = [];

		all($, 'blockquote').forEach((element) => {
			const quote = textOf([element]).trim();
			if (quote.length > 10) {
				quotes.push(quote);
			}
		});

		const quotedText = text.match(/"([^"]{20,500})"/g);
		if (quotedText) {
			quotedText.forEach((quote) => {
				quotes.push(quote.replace(/"/g, '').trim());
			});
		}

		return [...new Set(quotes)].slice(0, 10);
	}

	private extractStatistics(text: string): string[] {
		const statistics: string[] = [];
		const sentences = splitIntoSentences(text);

		// Look for sentences with statistical patterns
		const statPatterns = [
			/\b\d+(\.\d+)?%\b/, // Percentages
			/\b\d{1,3}(,\d{3})*(\.\d+)?\b/, // Large numbers with commas
			/\b(increased|decreased|rose|fell|dropped) by \d+/i,
			/\b\d+ (times|fold) (more|less|higher|lower)\b/i,
		];

		sentences.forEach((sentence) => {
			if (
				sentence.trim().length > 15 &&
				statPatterns.some((pattern) => pattern.test(sentence))
			) {
				statistics.push(sentence.trim());
			}
		});

		return statistics.slice(0, 15); // Limit to 15 statistics
	}

	private extractSources($: Dom, links: ParsedWebContent['links']): string[] {
		const sources: string[] = [];

		links
			.filter((link) => link.type === 'external')
			.forEach((link) => {
				sources.push(`${link.text} (${link.url})`);
			});

		// Look for citation patterns
		all($, '.citation, .reference, .source').forEach((element) => {
			const citation = textOf([element]).trim();
			if (citation.length > 5) {
				sources.push(citation);
			}
		});

		return [...new Set(sources)].slice(0, 10);
	}

	private extractKeyTerms(text: string, keywords?: string[]): string[] {
		const words = text
			.toLowerCase()
			.replace(/[^\w\s]/g, ' ')
			.split(/\s+/)
			.filter((word) => word.length > 3);

		const frequency: { [key: string]: number } = {};
		words.forEach((word) => {
			frequency[word] = (frequency[word] || 0) + 1;
		});

		const keyTerms = Object.entries(frequency)
			.filter(([_word, count]) => count > 2)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 20)
			.map(([word]) => word);

		if (keywords) {
			keywords.forEach((keyword) => {
				if (
					text.toLowerCase().includes(keyword.toLowerCase()) &&
					!keyTerms.includes(keyword.toLowerCase())
				) {
					keyTerms.unshift(keyword.toLowerCase());
				}
			});
		}

		return keyTerms.slice(0, 15);
	}

	private calculateRelevanceScore(text: string, keyTerms: string[], keywords?: string[]): number {
		if (!keywords || keywords.length === 0) {
			return 0.5; // Default relevance
		}

		let matches = 0;
		const textLower = text.toLowerCase();

		keywords.forEach((keyword) => {
			const keywordLower = keyword.toLowerCase();
			if (textLower.includes(keywordLower)) {
				matches++;
				// Bonus for exact matches in key terms
				if (keyTerms.includes(keywordLower)) {
					matches += 0.5;
				}
			}
		});

		return Math.min(matches / keywords.length, 1.0);
	}

	private extractArticleMetadata($: Dom): Record<string, unknown> {
		const metadata: Record<string, unknown> = {};

		all($, 'meta[property^="og:"], meta[name^="twitter:"]').forEach((element) => {
			const property = element.attribs.property || element.attribs.name;
			const content = element.attribs.content;

			if (property && content) {
				metadata[property] = content;
			}
		});

		const safeJsonLdFields = new Set([
			'@context',
			'@type',
			'name',
			'headline',
			'description',
			'author',
			'datePublished',
			'dateModified',
			'publisher',
			'image',
			'url',
			'mainEntityOfPage',
			'articleBody',
			'wordCount',
			'inLanguage',
			'keywords',
		]);

		all($, 'script[type="application/ld+json"]').forEach((element) => {
			try {
				const parsed: unknown = JSON.parse(getInnerHTML(element) || '');
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

				const safe: Record<string, unknown> = {};
				for (const key of Object.keys(parsed as Record<string, unknown>)) {
					if (safeJsonLdFields.has(key)) {
						safe[key] = (parsed as Record<string, unknown>)[key];
					}
				}
				metadata.jsonLd = safe;
			} catch (err) {
				logger.warn('Failed to parse JSON-LD structured data', { error: err });
			}
		});

		return metadata;
	}
}

// Export singleton instance
export const webContentParser = new WebContentParser();
