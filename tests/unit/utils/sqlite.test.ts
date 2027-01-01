import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from '@photostructure/sqlite';
import {
	enableWriteAheadLog,
	ForeignSchemaError,
	isSqliteBusy,
	openSqliteDatabase,
} from '../../../src/utils/sqlite.js';

test('bundles SQLite 3.54.1 or newer', () => {
	const db = openSqliteDatabase(':memory:');
	try {
		const { version } = db.prepare('SELECT sqlite_version() AS version').get() as {
			version: string;
		};
		const [major, minor, patch] = version.split('.').map(Number);
		expect(major * 1_000_000 + minor * 1_000 + patch).toBeGreaterThanOrEqual(3_054_001);
	} finally {
		db.close();
	}
});

test('waits for another process that is switching the same database to write-ahead logging', () => {
	const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
	const refusing = (times: number, error: Error) => {
		const exec = jest.fn(() => {
			if (exec.mock.calls.length <= times) throw error;
		});
		return { exec };
	};
	const opening = refusing(3, busy);
	enableWriteAheadLog(opening);
	expect(opening.exec).toHaveBeenCalledTimes(4);
	const broken = refusing(1, new Error('disk I/O error'));
	expect(() => enableWriteAheadLog(broken)).toThrow('disk I/O error');
	expect(broken.exec).toHaveBeenCalledTimes(1);
});

test('rejects values the driver would otherwise store as NULL or coerce', () => {
	const db = openSqliteDatabase(':memory:');
	try {
		db.exec('CREATE TABLE t(a)');
		const insert = db.prepare('INSERT INTO t(a) VALUES (?)');
		const named = db.prepare('INSERT INTO t(a) VALUES (@a)');
		for (const value of [new Date(0), true, [1], new Map(), () => 1, Symbol('s')]) {
			expect(() => insert.run(value)).toThrow(TypeError);
			expect(() => named.run({ a: value })).toThrow(TypeError);
		}
		expect(() => named.run({ a: { nested: 1 } })).toThrow(TypeError);
		for (const value of [null, undefined, 1, 1.5, 2n, 'text', new Uint8Array([1])])
			insert.run(value);
		named.run({ a: 'named' });
		expect(db.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 8 });
		expect(db.prepare('SELECT count(*) AS n FROM t WHERE a = ?').get(2)).toEqual({ n: 1 });
	} finally {
		db.close();
	}
});

test('identifies SQLITE_BUSY from a competing connection but not other failures', async () => {
	const root = await mkdtemp(join(tmpdir(), 'scrivener-sqlite-'));
	const file = join(root, 'busy.sqlite');
	const owner = openSqliteDatabase(file);
	const competitor = openSqliteDatabase(file, { timeout: 0 });
	try {
		owner.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)');
		owner.exec('BEGIN IMMEDIATE');
		let busy: unknown;
		try {
			competitor.exec('BEGIN IMMEDIATE');
		} catch (error) {
			busy = error;
		}
		expect(isSqliteBusy(busy)).toBe(true);
		owner.exec('ROLLBACK');

		owner.exec('INSERT INTO t(id) VALUES (1)');
		expect(() => owner.exec('INSERT INTO t(id) VALUES (1)')).toThrow(/UNIQUE/);
		let constraint: unknown;
		try {
			owner.exec('INSERT INTO t(id) VALUES (1)');
		} catch (error) {
			constraint = error;
		}
		expect(isSqliteBusy(constraint)).toBe(false);
		expect(isSqliteBusy(new Error('database is locked'))).toBe(false);
	} finally {
		competitor.close();
		owner.close();
		await rm(root, { recursive: true, force: true });
	}
});

test('returns plain-object rows with Buffer BLOBs from get, all and iterate', () => {
	const db = openSqliteDatabase(':memory:');
	try {
		db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, payload BLOB)');
		db.prepare('INSERT INTO t(payload) VALUES (?)').run(new Uint8Array([0, 127, 128, 255]));
		const select = db.prepare('SELECT id, payload FROM t');
		const rows = [select.get(), ...select.all(), ...select.iterate()] as Array<{
			payload: unknown;
		}>;
		expect(rows).toHaveLength(3);
		for (const row of rows) {
			expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
			expect(Buffer.isBuffer(row.payload)).toBe(true);
			expect([...(row.payload as Buffer)]).toEqual([0, 127, 128, 255]);
		}
		expect(db.prepare('SELECT id FROM t WHERE id = ?').get(99)).toBeUndefined();
	} finally {
		db.close();
	}
});

describe('databases that arrive with a project', () => {
	// The search index versions before 0.18 created and nothing ever queried.
	const RETIRED_SEARCH = `
		CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
			id UNINDEXED, title, synopsis, notes, content='documents', content_rowid='rowid'
		);
		CREATE TRIGGER IF NOT EXISTS documents_ai AFTER INSERT ON documents BEGIN
			INSERT INTO documents_fts(rowid, id, title) VALUES (new.rowid, new.id, new.title);
		END;
		CREATE TRIGGER IF NOT EXISTS documents_ad AFTER DELETE ON documents BEGIN
			DELETE FROM documents_fts WHERE rowid = old.rowid;
		END;
		CREATE TRIGGER IF NOT EXISTS documents_au AFTER UPDATE ON documents BEGIN
			DELETE FROM documents_fts WHERE rowid = old.rowid;
		END;`;
	let root: string;
	let file: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'scrivener-sqlite-'));
		file = join(root, 'project.sqlite');
	});
	afterEach(() => rm(root, { recursive: true, force: true }));

	/** Write a database the way another program would, without the server's own checks. */
	function craft(sql: string): void {
		const db = new DatabaseSync(file);
		try {
			db.enableDefensive(false);
			db.exec(`
				CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, synopsis TEXT, notes TEXT);
				CREATE UNIQUE INDEX unique_title ON documents (title);
				CREATE INDEX by_synopsis ON documents (synopsis);
				${sql}
				INSERT INTO documents (id, title) VALUES ('a', 'Harbour');`);
		} finally {
			db.close();
		}
	}
	const names = (db: { prepare: DatabaseSync['prepare'] }) =>
		db
			.prepare('SELECT name FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name')
			.all()
			.map((row) => (row as { name: string }).name);

	test('drops the retired search index and keeps the documents', () => {
		craft(RETIRED_SEARCH);
		const db = openSqliteDatabase(file);
		try {
			expect(names(db)).toEqual(['by_synopsis', 'documents', 'unique_title']);
			db.exec("UPDATE documents SET title = 'Lighthouse' WHERE id = 'a'");
			expect(db.prepare('SELECT id, title FROM documents').all()).toEqual([
				{ id: 'a', title: 'Lighthouse' },
			]);
		} finally {
			db.close();
		}
	});

	test('drops a retired search index that SQLite could not load', () => {
		craft(RETIRED_SEARCH);
		const crafted = new DatabaseSync(file);
		try {
			crafted.enableDefensive(false);
			crafted.exec("UPDATE documents_fts_config SET v = 99 WHERE k = 'version'");
		} finally {
			crafted.close();
		}
		const db = openSqliteDatabase(file);
		try {
			expect(names(db)).toEqual(['by_synopsis', 'documents', 'unique_title']);
			expect(() => db.exec('DELETE FROM sqlite_schema')).toThrow('may not be modified');
		} finally {
			db.close();
		}
	});

	test('reads a database that still has the retired index without changing it', () => {
		craft(RETIRED_SEARCH);
		const db = openSqliteDatabase(file, { readOnly: true });
		try {
			expect(names(db)).toContain('documents_fts');
		} finally {
			db.close();
		}
	});

	const index = 'CREATE VIRTUAL TABLE planted USING fts5(body);';
	test.each([
		['virtual table', index],
		[
			'trigger',
			'CREATE TABLE log (id); CREATE TRIGGER planted AFTER INSERT ON documents BEGIN INSERT INTO log VALUES (new.id); END;',
		],
		['view', 'CREATE VIEW planted AS SELECT * FROM documents;'],
		['object beside the retired ones', `${RETIRED_SEARCH} ${index}`],
		[
			'virtual table that claims to be an ordinary one',
			`${index}
			PRAGMA writable_schema = ON;
			UPDATE sqlite_schema SET rootpage = 2 WHERE name = 'planted';
			PRAGMA writable_schema = RESET;`,
		],
	])('refuses a planted %s and leaves the file alone', (_kind, sql) => {
		craft(sql);
		const read = () => {
			const db = new DatabaseSync(file, { readOnly: true });
			try {
				return names(db);
			} finally {
				db.close();
			}
		};
		const before = read();
		for (const readOnly of [false, true]) {
			const open = () => openSqliteDatabase(file, { readOnly });
			expect(open).toThrow(ForeignSchemaError);
			expect(open).toThrow('"planted"');
		}
		expect(read()).toEqual(before);
	});
});
