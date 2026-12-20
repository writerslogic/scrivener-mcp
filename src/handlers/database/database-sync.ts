import { safeStringify } from '../../utils/common.js';
import { escapeIdentifier } from '../../utils/database.js';
import { SQLQueryBuilder } from './query-builder.js';
import type { SQLiteManager } from './sqlite-manager.js';
import type { Neo4jManager } from './neo4j-manager.js';

export interface DocumentSyncData {
	id: string;
	title: string;
	type: string;
	path: string;
	synopsis?: string;
	notes?: string;
	wordCount?: number;
	characterCount?: number;
	/** Identifies the content file the counts were taken from; see readContentStats. */
	contentSignature?: string;
}

/** The counts last taken from a document's content file, and that file's signature. */
export interface ContentStats {
	signature: string;
	wordCount: number;
	characterCount: number;
}

/** A document the batch sync could not write, with the error that stopped it. */
export interface DocumentSyncFailure {
	id: string;
	error: unknown;
}

const GRAPH_BATCH_SIZE = 50;
const SQLITE_CONSTRAINT = 19;
const SQLITE_MISMATCH = 20;

function isRowError(error: unknown): boolean {
	if (error instanceof TypeError) return true;
	const code = (error as { errcode?: unknown } | null)?.errcode;
	return typeof code === 'number' && [SQLITE_CONSTRAINT, SQLITE_MISMATCH].includes(code & 0xff);
}

function documentRow(document: DocumentSyncData): { id: string } & Record<string, unknown> {
	return {
		id: document.id,
		title: document.title,
		type: document.type,
		path: document.path,
		synopsis: document.synopsis || null,
		notes: document.notes || null,
		word_count: document.wordCount || 0,
		character_count: document.characterCount || 0,
		modified_at: new Date().toISOString(),
	};
}

function upsertSql(
	table: 'documents' | 'characters',
	data: { id: string } & Record<string, unknown>
): { sql: string; params: unknown[] } {
	const { sql, params } = SQLQueryBuilder.insert(table, data);
	const updates = Object.keys(data)
		.filter((column) => column !== 'id')
		.map((column) => `${escapeIdentifier(column)} = excluded.${escapeIdentifier(column)}`);
	return { sql: `${sql} ON CONFLICT(id) DO UPDATE SET ${updates.join(', ')}`, params };
}

/** Document sync, character sync and relationship writes across the stores. */
export class DatabaseSync {
	constructor(
		private readonly getSqlite: () => SQLiteManager | null,
		private readonly getNeo4j: () => Neo4jManager | null
	) {}

	private get sqliteManager(): SQLiteManager | null {
		return this.getSqlite();
	}

	private get neo4jManager(): Neo4jManager | null {
		return this.getNeo4j();
	}

	private upsert(
		sqlite: SQLiteManager | null,
		table: 'documents' | 'characters',
		data: { id: string } & Record<string, unknown>
	): void {
		if (!sqlite) return;
		const { sql, params } = upsertSql(table, data);
		sqlite
			.getDatabase()
			.prepare(sql)
			.run(...params);
	}

	/** Synchronize the optional graph before the atomic local upsert. */
	async syncDocumentData(documentData: DocumentSyncData): Promise<void> {
		const sqlite = this.sqliteManager;
		const neo4j = this.neo4jManager;
		if (neo4j?.isAvailable()) await neo4j.upsertDocument(documentData);
		this.upsert(sqlite, 'documents', documentRow(documentData));
	}

	/** The content signatures and counts recorded by the last batch sync, by document ID. */
	readContentStats(): Map<string, ContentStats> {
		const stats = new Map<string, ContentStats>();
		const sqlite = this.sqliteManager;
		if (!sqlite) return stats;
		const rows = sqlite
			.getDatabase()
			.prepare(
				'SELECT document_id, signature, word_count, character_count FROM document_content_stats'
			)
			.all() as Array<{
			document_id: string;
			signature: string;
			word_count: number;
			character_count: number;
		}>;
		for (const row of rows)
			stats.set(row.document_id, {
				signature: row.signature,
				wordCount: row.word_count,
				characterCount: row.character_count,
			});
		return stats;
	}

	/**
	 * Sync many documents as syncDocumentData does each one: a document the graph rejects is not
	 * written locally. The local rows are written by one prepared statement in one transaction,
	 * taken after all graph I/O; a row SQLite rejects is reported without undoing the others.
	 */
	async syncDocumentsData(
		documents: readonly DocumentSyncData[]
	): Promise<DocumentSyncFailure[]> {
		const sqlite = this.sqliteManager;
		const neo4j = this.neo4jManager;
		const failures: DocumentSyncFailure[] = [];
		let ready: readonly DocumentSyncData[] = documents;
		if (neo4j?.isAvailable()) {
			const accepted: DocumentSyncData[] = [];
			for (let i = 0; i < documents.length; i += GRAPH_BATCH_SIZE) {
				const batch = documents.slice(i, i + GRAPH_BATCH_SIZE);
				const results = await Promise.allSettled(
					batch.map((document) => neo4j.upsertDocument(document))
				);
				results.forEach((result, j) => {
					if (result.status === 'fulfilled') accepted.push(batch[j]);
					else failures.push({ id: batch[j].id, error: result.reason });
				});
			}
			ready = accepted;
		}
		if (!sqlite || ready.length === 0) return failures;
		const rows = ready.map(documentRow);
		const { sql } = upsertSql('documents', rows[0]);
		const statsSql = `INSERT INTO document_content_stats (document_id, signature, word_count, character_count)
			VALUES (?, ?, ?, ?) ON CONFLICT(document_id) DO UPDATE SET signature = excluded.signature,
			word_count = excluded.word_count, character_count = excluded.character_count`;
		const rejected = await sqlite.transaction<DocumentSyncFailure[]>(() => {
			const db = sqlite.getDatabase();
			const statement = db.prepare(sql);
			const recordStats = db.prepare(statsSql);
			const forgetStats = db.prepare(
				'DELETE FROM document_content_stats WHERE document_id = ?'
			);
			const local: DocumentSyncFailure[] = [];
			for (const [index, row] of rows.entries()) {
				const { contentSignature, wordCount, characterCount } = ready[index];
				try {
					statement.run(...Object.values(row));
					if (contentSignature === undefined) forgetStats.run(row.id);
					else
						recordStats.run(
							row.id,
							contentSignature,
							wordCount || 0,
							characterCount || 0
						);
				} catch (error) {
					// Only a failure of this row's own values is skipped; busy, I/O and full-disk
					// errors abort the transaction so it can retry or fail as a whole.
					if (!isRowError(error)) throw error;
					local.push({ id: row.id, error });
				}
			}
			return local;
		});
		return [...failures, ...rejected];
	}

	/**
	 * Sync character data between databases
	 */
	async syncCharacterData(characterData: {
		id: string;
		name: string;
		role?: string;
		description?: string;
		traits?: string[];
		notes?: string;
	}): Promise<void> {
		const sqlite = this.sqliteManager;
		if (sqlite) {
			this.upsert(sqlite, 'characters', {
				id: characterData.id,
				name: characterData.name,
				role: characterData.role || null,
				description: characterData.description || null,
				traits: safeStringify(characterData.traits || []),
				notes: characterData.notes || null,
				modified_at: new Date().toISOString(),
			});
		}

		const neo4j = this.neo4jManager;
		if (neo4j?.isAvailable()) await neo4j.upsertCharacter(characterData);
	}

	async createRelationship(
		fromId: string,
		fromType: string,
		toId: string,
		toType: string,
		relationshipType: string,
		properties: Record<string, unknown> = {}
	): Promise<void> {
		// Store in SQLite relationships table
		if (this.sqliteManager) {
			if (fromType === 'document' && toType === 'document') {
				const stmt = this.sqliteManager.getDatabase().prepare(`
					INSERT OR REPLACE INTO document_relationships
					(source_document_id, target_document_id, relationship_type, notes)
					VALUES (?, ?, ?, ?)
				`);

				stmt.run(fromId, toId, relationshipType, safeStringify(properties));
			}
		}

		// Store in Neo4j
		const neo4j = this.neo4jManager;
		if (neo4j?.isAvailable()) {
			const fromLabel = this.getNodeLabel(fromType);
			const toLabel = this.getNodeLabel(toType);

			await neo4j.createRelationship(
				fromId,
				fromLabel,
				toId,
				toLabel,
				relationshipType,
				properties
			);
		}
	}

	/**
	 * Helper to get Neo4j node label from type
	 */
	private getNodeLabel(type: string): string {
		switch (type.toLowerCase()) {
			case 'document':
				return 'Document';
			case 'character':
				return 'Character';
			case 'theme':
				return 'Theme';
			case 'plot':
			case 'plotthread':
				return 'PlotThread';
			default:
				return 'Entity';
		}
	}
}
