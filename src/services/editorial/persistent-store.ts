import { mkdirSync, chmodSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
	enableWriteAheadLog,
	openSqliteDatabase,
	type SqliteDatabase,
	type SqliteStatement,
} from '../../utils/sqlite.js';

export interface StorePageOptions {
	after?: string;
	limit?: number;
}

export interface StorePage<T> {
	items: T[];
	nextCursor: string | null;
}

function validField(value: unknown): value is string {
	return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(value);
}

export class PersistentStore {
	private readonly db: SqliteDatabase;
	private readonly statements: {
		get: SqliteStatement;
		list: SqliteStatement;
		put: SqliteStatement;
		delete: SqliteStatement;
	};

	constructor(filePath: string) {
		const file = resolve(filePath);
		try {
			const entry = lstatSync(file);
			if (!entry.isFile() || entry.isSymbolicLink())
				throw new Error('Editorial state must use a regular file without symlinks');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		this.db = openSqliteDatabase(file);
		try {
			chmodSync(file, 0o600);
			this.db.pragma('busy_timeout = 5000');
			const version = this.db.pragma('user_version', { simple: true }) as number;
			if (version > 1)
				throw new Error('Editorial database schema is newer than this server supports');
			enableWriteAheadLog(this.db);
			this.db.pragma('synchronous = FULL');
			if (version === 0) {
				this.db
					.transaction(() => {
						const current = this.db.pragma('user_version', { simple: true }) as number;
						if (current > 1)
							throw new Error(
								'Editorial database schema is newer than this server supports'
							);
						this.db.exec(
							'CREATE TABLE IF NOT EXISTS editorial_state (namespace TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(namespace, id))'
						);
						this.db.pragma('user_version = 1');
					})
					.immediate();
			}
			this.statements = {
				get: this.db.prepare(
					'SELECT value FROM editorial_state WHERE namespace = ? AND id = ?'
				),
				list: this.db.prepare(
					'SELECT value FROM editorial_state WHERE namespace = ? ORDER BY id'
				),
				put: this.db.prepare(
					'INSERT INTO editorial_state(namespace, id, value) VALUES (?, ?, ?) ON CONFLICT(namespace, id) DO UPDATE SET value = excluded.value'
				),
				delete: this.db.prepare(
					'DELETE FROM editorial_state WHERE namespace = ? AND id = ?'
				),
			};
		} catch (error) {
			this.db.close();
			throw error;
		}
	}

	get<T>(namespace: string, id: string): T | undefined {
		const row = this.statements.get.get(namespace, id) as { value: string } | undefined;
		return row ? (JSON.parse(row.value) as T) : undefined;
	}

	list<T>(namespace: string, limits?: { maxItems: number; maxBytes: number }): T[] {
		if (limits) {
			if (
				![limits.maxItems, limits.maxBytes].every(
					(value) => Number.isSafeInteger(value) && value > 0
				)
			)
				throw new Error('State list bounds must be positive safe integers');
			return this.transaction(() => {
				const size = this.db
					.prepare(
						'SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS bytes FROM editorial_state WHERE namespace = ?'
					)
					.get(namespace) as { count: number; bytes: number };
				if (size.count > limits.maxItems || size.bytes > limits.maxBytes)
					throw new Error('Stored state exceeds the bounded read budget');
				return this.list<T>(namespace);
			});
		}
		const rows = this.statements.list.all(namespace) as Array<{ value: string }>;
		return rows.map((row) => JSON.parse(row.value) as T);
	}

	usage(namespace: string): { count: number; bytes: number } {
		return this.db
			.prepare(
				'SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS bytes FROM editorial_state WHERE namespace = ?'
			)
			.get(namespace) as { count: number; bytes: number };
	}

	count(namespace: string): number {
		const row = this.db
			.prepare('SELECT COUNT(*) AS count FROM editorial_state WHERE namespace = ?')
			.get(namespace) as { count: number };
		return row.count;
	}

	pageEntries(
		namespace: string,
		options: StorePageOptions = {}
	): StorePage<{ id: string; bytes: number }> {
		const limit = options.limit ?? 20;
		if (
			!Number.isInteger(limit) ||
			limit < 1 ||
			limit > 100 ||
			(options.after !== undefined &&
				(typeof options.after !== 'string' || options.after.length > 160))
		)
			throw new Error('State entry pages require a 1–100 item limit and a valid cursor');
		const rows = this.db
			.prepare(
				`SELECT id, length(CAST(value AS BLOB)) AS bytes FROM editorial_state WHERE namespace = ?${options.after === undefined ? '' : ' AND id > ?'} ORDER BY id LIMIT ?`
			)
			.all(
				namespace,
				...(options.after === undefined ? [] : [options.after]),
				limit + 1
			) as Array<{ id: string; bytes: number }>;
		return {
			items: rows.slice(0, limit),
			nextCursor: rows.length > limit ? rows[limit - 1].id : null,
		};
	}

	page<T>(
		namespace: string,
		options: StorePageOptions = {},
		fields?: readonly string[],
		filter?: { field: string; values: readonly string[] },
		arrayCounts?: { field: string; property: string; values: readonly string[] }
	): StorePage<T> {
		const limit = options.limit ?? 20;
		if (
			!Number.isInteger(limit) ||
			limit < 1 ||
			limit > 100 ||
			(options.after !== undefined &&
				(typeof options.after !== 'string' ||
					!options.after.length ||
					options.after.length > 160))
		)
			throw new Error('History pages require a 1–100 item limit and a valid cursor');
		if (
			fields &&
			(!fields.length || fields.length > 32 || fields.some((field) => !validField(field)))
		)
			throw new Error('Invalid history projection');
		if (
			filter &&
			(!validField(filter.field) ||
				!filter.values.length ||
				filter.values.length > 10 ||
				filter.values.some((value) => typeof value !== 'string' || value.length > 256))
		)
			throw new Error('Invalid history filter');
		if (
			arrayCounts &&
			(!fields ||
				!validField(arrayCounts.field) ||
				!validField(arrayCounts.property) ||
				!arrayCounts.values.length ||
				arrayCounts.values.length > 10 ||
				arrayCounts.values.some((value) => !validField(value)))
		)
			throw new Error('Invalid array count projection');
		const counts = arrayCounts
			? `,'counts',json_object(${arrayCounts.values.map((value) => `'${value}',(SELECT COUNT(*) FROM json_each(editorial_state.value, '$.${arrayCounts.field}') WHERE json_extract(json_each.value, '$.${arrayCounts.property}') = '${value}')`).join(',')})`
			: '';
		const projection = fields
			? `json_object(${fields.map((field) => `'${field}', value -> '$.${field}'`).join(',')}${counts})`
			: 'value';
		const predicate = filter
			? ` AND json_extract(value, '$.${filter.field}') IN (${filter.values.map(() => '?').join(',')})`
			: '';
		const rows = this.db
			.prepare(
				`SELECT id, ${projection} AS value FROM editorial_state WHERE namespace = ? AND id > ?${predicate} ORDER BY id LIMIT ?`
			)
			.all(namespace, options.after ?? '', ...(filter?.values ?? []), limit + 1) as Array<{
			id: string;
			value: string;
		}>;
		return {
			items: rows.slice(0, limit).map((row) => {
				const value = JSON.parse(row.value);
				if (fields)
					for (const field of fields) if (value[field] === null) delete value[field];
				return value as T;
			}),
			nextCursor: rows.length > limit ? rows[limit - 1].id : null,
		};
	}

	put<T>(namespace: string, id: string, value: T): void {
		const json = JSON.stringify(value);
		if (json === undefined || Buffer.byteLength(json) > 64 * 1024 * 1024)
			throw new Error('Editorial state exceeds the storage limit');
		this.statements.put.run(namespace, id, json);
	}

	countBy(
		namespace: string,
		field: string,
		filter: { field: string; value: string }
	): Record<string, number> {
		if (
			![field, filter.field].every(validField) ||
			typeof filter.value !== 'string' ||
			filter.value.length > 256
		)
			throw new Error('Invalid state count fields');
		const rows = this.db
			.prepare(
				'SELECT json_extract(value, ?) AS bucket, COUNT(*) AS count FROM editorial_state WHERE namespace = ? AND json_extract(value, ?) = ? GROUP BY bucket'
			)
			.all(`$.${field}`, namespace, `$.${filter.field}`, filter.value) as Array<{
			bucket: unknown;
			count: number;
		}>;
		const counts: Record<string, number> = Object.create(null);
		for (const row of rows) {
			if (
				typeof row.bucket !== 'string' ||
				row.bucket.length > 128 ||
				!Number.isSafeInteger(row.count)
			)
				throw new Error('Malformed state count result');
			counts[row.bucket] = row.count;
		}
		return counts;
	}

	delete(namespace: string, id: string): void {
		this.statements.delete.run(namespace, id);
	}

	transaction<T>(operation: () => T): T {
		if (
			['[object AsyncFunction]', '[object AsyncGeneratorFunction]'].includes(
				Object.prototype.toString.call(operation)
			)
		)
			throw new Error('Persistent transactions must be synchronous');
		return this.db
			.transaction(() => {
				const result = operation();
				if (result && typeof (result as { then?: unknown }).then === 'function')
					throw new Error('Persistent transactions must be synchronous');
				return result;
			})
			.immediate();
	}

	close(): void {
		if (this.db.isOpen) this.db.close();
	}
}
