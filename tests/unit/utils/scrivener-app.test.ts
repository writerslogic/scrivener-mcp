import { afterEach, beforeEach, describe, it, expect } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	isProjectOpenInScrivener,
	resolveProjectNames,
	detectOpenScrivenerProjects,
} from '../../../src/utils/scrivener-app.js';

describe('resolveProjectNames', () => {
	const paths = [
		'/Users/me/Documents/NECESSARY.scriv',
		'/Users/me/Documents/_Books/My Novel.scriv',
		'/Users/me/Desktop/Untitled.scriv',
		'/Users/me/Documents/archive/Untitled.scriv',
	];

	it('matches a window name to its .scriv path by basename', () => {
		const { resolved, unresolved } = resolveProjectNames(['NECESSARY'], paths);
		expect(unresolved).toEqual([]);
		expect(resolved).toEqual([
			{ name: 'NECESSARY', path: '/Users/me/Documents/NECESSARY.scriv' },
		]);
	});

	it('matches names that contain spaces', () => {
		const { resolved } = resolveProjectNames(['My Novel'], paths);
		expect(resolved).toEqual([
			{ name: 'My Novel', path: '/Users/me/Documents/_Books/My Novel.scriv' },
		]);
	});

	it('returns every candidate when identically named projects exist', () => {
		const { resolved, unresolved } = resolveProjectNames(['Untitled'], paths);
		expect(unresolved).toEqual([]);
		expect(resolved).toHaveLength(2);
		expect(resolved.map((r) => r.path)).toEqual([
			'/Users/me/Desktop/Untitled.scriv',
			'/Users/me/Documents/archive/Untitled.scriv',
		]);
	});

	it('reports names with no matching .scriv folder as unresolved', () => {
		const { resolved, unresolved } = resolveProjectNames(['Ghost Project'], paths);
		expect(resolved).toEqual([]);
		expect(unresolved).toEqual(['Ghost Project']);
	});

	it('handles a mix of resolved and unresolved names', () => {
		const { resolved, unresolved } = resolveProjectNames(['NECESSARY', 'Ghost'], paths);
		expect(resolved.map((r) => r.name)).toEqual(['NECESSARY']);
		expect(unresolved).toEqual(['Ghost']);
	});

	it('returns empty results for an empty name list', () => {
		expect(resolveProjectNames([], paths)).toEqual({ resolved: [], unresolved: [] });
	});
});

describe('detectOpenScrivenerProjects', () => {
	it('reports unsupported without throwing on non-macOS platforms', async () => {
		if (process.platform === 'darwin') {
			// On macOS the probe talks to the OS; only assert it resolves to a
			// well-formed result and never throws.
			const result = await detectOpenScrivenerProjects();
			expect(result.supported).toBe(true);
			expect(Array.isArray(result.names)).toBe(true);
			return;
		}
		const result = await detectOpenScrivenerProjects();
		expect(result).toEqual({
			supported: false,
			running: false,
			names: [],
			permissionDenied: false,
			timedOut: false,
		});
	});
});

describe('isProjectOpenInScrivener', () => {
	let root: string;
	let project: string;
	const windows = {
		supported: true,
		running: true,
		names: [],
		permissionDenied: false,
		timedOut: false,
	};
	const OWN_ID = '11111111-AAAA-4BBB-8CCC-222222222222';
	const probe = (running: boolean | undefined, detection: object = {}, lockId?: string) =>
		isProjectOpenInScrivener(project, {
			isScrivenerRunning: async () => running,
			detectOpenScrivenerProjects: async () => ({ ...windows, ...detection }),
			readLockId: async () => lockId,
		});
	const lock = (host = hostname(), uuid = OWN_ID) =>
		writeFile(
			join(project, 'Files', 'user.lock'),
			`platform=mac\nhost=${host}\nuser=\nuuid=${uuid}\napp=Scrivener\nproject_path=/x/Novel.scriv\n`
		);

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'scrivener-open-'));
		project = join(root, 'Novel.scriv');
		await mkdir(join(project, 'Files'), { recursive: true });
	});
	afterEach(() => rm(root, { recursive: true, force: true }));

	it('lets edits through while Scrivener is not running', async () => {
		expect(await probe(false)).toBe('closed');
	});

	it('ignores a lock this computer left behind in a crash', async () => {
		await lock('renamed-since');
		expect(await probe(false, {}, OWN_ID.toLowerCase())).toBe('closed');
		expect(await probe(true, {}, OWN_ID)).toBe('open');
	});

	it('goes by the computer name when Scrivener keeps no identifier here', async () => {
		await lock(hostname().split('.')[0].toUpperCase());
		expect(await probe(false)).toBe('closed');
		await lock('another-mac');
		expect(await probe(false)).toBe('unknown');
	});

	it('does not touch a project another computer holds, even one with the same name', async () => {
		await lock(hostname(), '33333333-AAAA-4BBB-8CCC-222222222222');
		expect(await probe(false, {}, OWN_ID)).toBe('unknown');
		expect(await probe(true, {}, OWN_ID)).toBe('unknown');
	});

	it('does not guess about a lock it cannot read', async () => {
		for (const text of ['', 'writer', `host=${hostname()}\n${'x'.repeat(17 * 1024)}`]) {
			await writeFile(join(project, 'Files', 'user.lock'), text);
			expect(await probe(false)).toBe('unknown');
			expect(await probe(true)).toBe('open');
		}
	});

	it('goes by the lock where windows cannot be listed, as on Windows', async () => {
		expect(await probe(true, { supported: false })).toBe('closed');
		await lock();
		expect(await probe(true, { supported: false })).toBe('open');
	});

	it('goes by window titles on macOS', async () => {
		expect(await probe(true, { names: ['Other'] })).toBe('closed');
		expect(await probe(true, { names: ['Novel'] })).toBe('open');
		expect(await probe(true, { permissionDenied: true })).toBe('unknown');
		expect(await probe(true, { timedOut: true })).toBe('unknown');
	});

	it('stays unknown when nobody can tell whether Scrivener is running', async () => {
		expect(await probe(undefined)).toBe('unknown');
	});

	it('asks this computer', async () => {
		const expected = process.platform === 'linux' ? ['unknown'] : ['closed', 'unknown'];
		expect(expected).toContain(await isProjectOpenInScrivener(project));
	});
});
