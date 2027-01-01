/**
 * SQLite connections backed by @photostructure/sqlite, which bundles a current SQLite.
 *
 * Connections keep the strict binding the server relied on under better-sqlite3: only numbers,
 * strings, bigints, byte arrays, null and undefined bind. The underlying driver otherwise stores
 * a Date or other object as NULL and coerces booleans, which would silently lose data.
 */

import { DatabaseSync, enhance } from '@photostructure/sqlite';
import type { DatabaseSyncOptions, StatementSyncInstance } from '@photostructure/sqlite';

const SQLITE_BUSY = 5;
const BOUND_METHODS = ['run', 'get', 'all', 'iterate'] as const;

function assertBindable(value: unknown): void {
	if (
		value === null ||
		value === undefined ||
		typeof value === 'number' ||
		typeof value === 'string' ||
		typeof value === 'bigint' ||
		ArrayBuffer.isView(value)
	)
		return;
	throw new TypeError('SQLite can only bind numbers, strings, bigints, byte arrays and null');
}

function assertBindableArguments(args: readonly unknown[]): void {
	args.forEach((arg, index) => {
		const prototype =
			arg !== null && typeof arg === 'object' ? Object.getPrototypeOf(arg) : undefined;
		if (index === 0 && (prototype === Object.prototype || prototype === null)) {
			for (const value of Object.values(arg as object)) assertBindable(value);
			return;
		}
		assertBindable(arg);
	});
}

const toBuffer = (value: unknown): unknown =>
	value instanceof Uint8Array && !Buffer.isBuffer(value)
		? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
		: value;

// Match better-sqlite3 rows: plain objects (the driver returns null-prototype objects) with
// BLOB columns as Buffer (the driver returns plain Uint8Array).
function normalizeRow(row: unknown): unknown {
	if (Array.isArray(row)) return row.map(toBuffer);
	if (row === null || typeof row !== 'object' || ArrayBuffer.isView(row)) return toBuffer(row);
	const plain: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(row)) plain[key] = toBuffer(value);
	return plain;
}

function* normalizeRows(rows: Iterable<unknown>): Generator<unknown> {
	for (const row of rows) yield normalizeRow(row);
}

function normalizeResult(method: (typeof BOUND_METHODS)[number], result: unknown): unknown {
	if (method === 'get') return result === undefined ? result : normalizeRow(result);
	if (method === 'all') return (result as unknown[]).map(normalizeRow);
	if (method === 'iterate') return normalizeRows(result as Iterable<unknown>);
	return result;
}

function strictStatement<T extends StatementSyncInstance>(statement: T): T {
	for (const method of BOUND_METHODS) {
		const call = statement[method] as (...args: unknown[]) => unknown;
		Object.defineProperty(statement, method, {
			value: (...args: unknown[]) => {
				assertBindableArguments(args);
				return normalizeResult(method, call.apply(statement, args));
			},
		});
	}
	return statement;
}

// The server's schemas consist of these three statements, which SQLite stores in normalized form.
// It builds each object from that text, so a crafted file cannot misstate it as it can rootpage.
const FOREIGN_OBJECTS = `
	SELECT type, name FROM sqlite_schema
	WHERE sql IS NOT NULL
		AND sql NOT GLOB 'CREATE TABLE *'
		AND sql NOT GLOB 'CREATE INDEX *'
		AND sql NOT GLOB 'CREATE UNIQUE INDEX *'`;

/** The search index earlier versions created, and nothing read. */
const RETIRED_OBJECTS = [
	{ type: 'trigger', name: 'documents_ai' },
	{ type: 'trigger', name: 'documents_ad' },
	{ type: 'trigger', name: 'documents_au' },
	{ type: 'table', name: 'documents_fts' },
] as const;

/**
 * DROP TABLE would load FTS5, which reads the index's saved settings from the file. Removing the
 * table's schema entry first leaves only ordinary tables to drop, so FTS5 never runs.
 */
function dropRetiredSearch(db: ReturnType<typeof enhance<DatabaseSync>>): void {
	db.enableDefensive(false);
	try {
		db.transaction(() => {
			for (const { type, name } of RETIRED_OBJECTS)
				if (type === 'trigger') db.exec(`DROP TRIGGER IF EXISTS ${name}`);
			db.exec(`
				PRAGMA writable_schema = ON;
				DELETE FROM sqlite_schema WHERE type = 'table' AND name = 'documents_fts';
				PRAGMA writable_schema = RESET;
				DROP TABLE IF EXISTS documents_fts_data;
				DROP TABLE IF EXISTS documents_fts_idx;
				DROP TABLE IF EXISTS documents_fts_docsize;
				DROP TABLE IF EXISTS documents_fts_config;`);
		}).immediate();
	} finally {
		db.enableDefensive(true);
	}
}

/**
 * Databases travel inside Scrivener projects, so a file can come from someone else. Triggers,
 * views and virtual tables would run their author's SQL, or parse crafted index data, during the
 * server's own statements. The server creates none: retired ones are dropped, others are refused.
 */
function rejectForeignObjects(
	db: ReturnType<typeof enhance<DatabaseSync>>,
	location: string,
	readOnly: boolean
): void {
	db.exec('PRAGMA trusted_schema = OFF');
	const foreign = () => db.prepare(FOREIGN_OBJECTS).all() as { type: string; name: string }[];
	const retired = (object: { type: string; name: string }) =>
		RETIRED_OBJECTS.some(({ type, name }) => type === object.type && name === object.name);

	const found = foreign();
	let refused = found.filter((object) => !retired(object));
	if (found.length > 0 && refused.length === 0 && !readOnly) {
		dropRetiredSearch(db);
		refused = foreign();
	}
	if (refused.length > 0)
		throw new ForeignSchemaError(
			`Refusing to open ${location}: it contains ${refused[0].type} "${refused[0].name}", which Scrivener MCP did not create. Remove it, or move the file away to start a new database.`
		);
}

/** The database holds a trigger, view or virtual table that this server did not create. */
export class ForeignSchemaError extends Error {
	override readonly name = 'ForeignSchemaError';
}

export function openSqliteDatabase(location: string, options: DatabaseSyncOptions = {}) {
	const db = enhance(new DatabaseSync(location, { timeout: 5000, ...options }));
	try {
		rejectForeignObjects(db, location, options.readOnly === true);
	} catch (error) {
		db.close();
		throw error;
	}
	const prepare = db.prepare.bind(db);
	const backup = (db as unknown as { backup(destination: string): Promise<number> }).backup.bind(
		db
	);
	// Own writable properties shadow the native read-only methods and stay replaceable in tests.
	Object.defineProperties(db, {
		prepare: {
			value: (...args: Parameters<typeof prepare>) => strictStatement(prepare(...args)),
			writable: true,
			configurable: true,
		},
		backup: {
			value: (destination: string): Promise<number> => backup(destination),
			writable: true,
			configurable: true,
		},
	});
	return db as typeof db & {
		/** Copy the database to `destination` with SQLite's online backup API. */
		backup(destination: string): Promise<number>;
	};
}

const WAL_DEADLINE_MS = 5000;

/**
 * Switch to write-ahead logging. SQLite refuses this at once, without the busy timeout, when two
 * processes open a new database together, so wait and try again until the other one is done.
 */
export function enableWriteAheadLog(db: { exec(sql: string): void }): void {
	const deadline = Date.now() + WAL_DEADLINE_MS;
	for (;;) {
		try {
			db.exec('PRAGMA journal_mode = WAL');
			return;
		} catch (error) {
			if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
}

export type SqliteDatabase = ReturnType<typeof openSqliteDatabase>;
export type SqliteStatement = StatementSyncInstance;
export type SqliteRunResult = ReturnType<StatementSyncInstance['run']>;

/** True for SQLITE_BUSY and its extended codes. */
export function isSqliteBusy(error: unknown): boolean {
	const code = (error as { errcode?: unknown } | null)?.errcode;
	return typeof code === 'number' && (code & 0xff) === SQLITE_BUSY;
}
