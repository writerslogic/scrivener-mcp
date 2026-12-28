import { safeStringify } from '../../utils/common.js';
import type { SQLiteManager } from './sqlite-manager.js';
import {
	decodeContentAnalysis,
	encodeContentAnalysis,
	MAX_CONTENT_ANALYSIS_BYTES,
} from './content-analysis-storage.js';

export interface ContentAnalysisHistoryOptions {
	limit?: number;
	offset?: number;
}

export interface ContentAnalysisEntry {
	id: number;
	analysisType: string;
	analysisData: unknown;
	analyzedAt: string;
}

export interface WritingSessionInput {
	date: string;
	wordsWritten: number;
	durationMinutes: number;
	documentsWorkedOn: string[];
	notes?: string;
}

/** Net words one write by this server added to a document. */
export interface DocumentWordsInput {
	/** Local calendar date, YYYY-MM-DD. */
	date: string;
	documentId: string;
	words: number;
	/** Identifies the write, so a replayed operation is recorded once. */
	operationId: string;
}

export interface DocumentWords {
	date: string;
	documentId: string;
	words: number;
}

export interface WritingStatistics {
	totalWords: number;
	totalSessions: number;
	averageWordsPerSession: number;
	dailyStats: Array<{ date: string; words: number; sessions: number; duration: number }>;
}

const STATISTICS_TIMEOUT_MS = 10000;

export function storeContentAnalysis(
	sqlite: SQLiteManager | null,
	documentId: string,
	analysisType: string,
	analysisData: unknown
): void {
	if (!sqlite) return;

	const stmt = sqlite.getDatabase().prepare(`
		INSERT INTO content_analysis (document_id, analysis_type, analysis_data)
		VALUES (?, ?, ?)
	`);

	stmt.run(documentId, analysisType, encodeContentAnalysis(analysisData));
}

export function getContentAnalysisHistory(
	sqlite: SQLiteManager | null,
	documentId: string,
	analysisType?: string,
	options: ContentAnalysisHistoryOptions = {}
): ContentAnalysisEntry[] {
	if (!options || typeof options !== 'object' || Array.isArray(options))
		throw new Error('Analysis history options must be an object');
	const { limit, offset = 0 } = options;
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000))
		throw new Error('Analysis history limit must be an integer from 1 to 1000');
	if (!Number.isSafeInteger(offset) || offset < 0)
		throw new Error('Analysis history offset must be a nonnegative safe integer');
	if (!sqlite) return [];

	let sql = `
		SELECT id, analysis_type, substr(CAST(analysis_data AS BLOB), 1, ${MAX_CONTENT_ANALYSIS_BYTES + 1}) AS analysis_data, analyzed_at
		FROM content_analysis
		WHERE document_id = ?
	`;
	const params: Array<string | number> = [documentId];

	if (analysisType) {
		sql += ` AND analysis_type = ?`;
		params.push(analysisType);
	}

	sql += ` ORDER BY analyzed_at DESC, id DESC LIMIT ? OFFSET ?`;
	params.push(limit ?? 1001, offset);

	const rows = sqlite
		.getDatabase()
		.prepare(sql)
		.iterate(...params) as Iterable<{
		id: number;
		analysis_type: string;
		analysis_data: Uint8Array;
		analyzed_at: string;
	}>;
	const results: ContentAnalysisEntry[] = [];
	let remaining = MAX_CONTENT_ANALYSIS_BYTES;
	for (const row of rows) {
		if (results.length === 1000)
			throw new Error(
				'Analysis history exceeds 1000 records; request a page with limit and offset'
			);
		const decoded = decodeContentAnalysis(row.analysis_data, remaining);
		remaining -= decoded.bytes;
		results.push({
			id: row.id,
			analysisType: row.analysis_type,
			analysisData: decoded.value,
			analyzedAt: row.analyzed_at,
		});
	}
	return results;
}

export function recordWritingSession(
	sqlite: SQLiteManager | null,
	sessionData: WritingSessionInput
): void {
	if (!sqlite) return;

	const stmt = sqlite.getDatabase().prepare(`
		INSERT INTO writing_sessions
		(date, words_written, duration_minutes, documents_worked_on, notes)
		VALUES (?, ?, ?, ?, ?)
	`);

	stmt.run(
		sessionData.date,
		sessionData.wordsWritten,
		sessionData.durationMinutes,
		safeStringify(sessionData.documentsWorkedOn),
		sessionData.notes || null
	);
}

export function recordDocumentWords(sqlite: SQLiteManager | null, input: DocumentWordsInput): void {
	if (!sqlite) return;
	const operation = `operation:${input.operationId}`;
	sqlite.execute(
		`INSERT INTO writing_sessions (date, words_written, documents_worked_on, notes)
			SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM writing_sessions WHERE notes = ?)`,
		[input.date, input.words, safeStringify([input.documentId]), operation, operation]
	);
}

/** Net words this server wrote per day and document, from `from` to `to` inclusive. */
export function getDocumentWords(
	sqlite: SQLiteManager | null,
	from: string,
	to: string
): DocumentWords[] {
	if (!sqlite) return [];
	return sqlite.query(
		`SELECT date, json_extract(documents_worked_on, '$[0]') AS documentId,
				SUM(words_written) AS words
			FROM writing_sessions
			WHERE date BETWEEN ? AND ? AND notes LIKE 'operation:%'
			GROUP BY date, documentId`,
		[from, to]
	) as DocumentWords[];
}

export function getWritingStatistics(
	sqlite: SQLiteManager | null,
	days = 30
): Promise<WritingStatistics> {
	if (!sqlite) {
		return Promise.resolve({
			totalWords: 0,
			totalSessions: 0,
			averageWordsPerSession: 0,
			dailyStats: [],
		});
	}

	// Clamp to a safe integer; this value is interpolated into SQL date math
	// (SQLite can't parametrize the "-N days" modifier), so it must not be raw.
	const safeDays = Math.max(1, Math.min(3650, Math.floor(Number(days) || 30)));

	const queryPromise = new Promise<WritingStatistics>((resolve) => {
		const totalResult = sqlite.queryOne(`
			SELECT
				SUM(words_written) as total_words,
				COUNT(*) as total_sessions
			FROM writing_sessions
			WHERE date >= date('now', '-${safeDays} days')
		`) as { total_words: number; total_sessions: number } | undefined;

		const dailyResults = sqlite.query(`
			SELECT
				date,
				SUM(words_written) as words,
				COUNT(*) as sessions,
				SUM(duration_minutes) as duration
			FROM writing_sessions
			WHERE date >= date('now', '-${safeDays} days')
			GROUP BY date
			ORDER BY date DESC
		`) as WritingStatistics['dailyStats'];

		resolve({
			totalWords: totalResult?.total_words || 0,
			totalSessions: totalResult?.total_sessions || 0,
			averageWordsPerSession: totalResult?.total_sessions
				? Math.round((totalResult.total_words || 0) / totalResult.total_sessions)
				: 0,
			dailyStats: dailyResults,
		});
	});

	const timeoutPromise = new Promise<never>((_, reject) =>
		setTimeout(
			() => reject(new Error('Query timeout: getWritingStatistics exceeded 10s')),
			STATISTICS_TIMEOUT_MS
		)
	);

	return Promise.race([queryPromise, timeoutPromise]);
}

export function trackWritingSession(
	sqlite: SQLiteManager | null,
	wordsWritten: number,
	duration: number
): void {
	if (!sqlite) return;

	sqlite.execute(
		`
		INSERT INTO writing_sessions (date, words_written, duration_minutes)
		VALUES (datetime('now'), ?, ?)
	`,
		[wordsWritten, duration]
	);
}

export function createDocumentVersion(
	sqlite: SQLiteManager | null,
	documentId: string,
	content: string,
	summary?: string
): void {
	if (!sqlite) return;

	const wordCount = content.split(/\s+/).length;
	const charCount = content.length;

	sqlite.execute(
		`
		INSERT INTO document_revisions
		(id, document_id, content, word_count, character_count, change_summary)
		VALUES (?, ?, ?, ?, ?, ?)
	`,
		[
			`rev-${documentId}-${Date.now()}`,
			documentId,
			content,
			wordCount,
			charCount,
			summary || 'Auto-saved version',
		]
	);
}
