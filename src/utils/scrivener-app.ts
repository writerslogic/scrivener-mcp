// macOS window titles are resolved to project paths through accessibility APIs.
// Other platforms return supported: false; callers need discovery or an explicit path.

import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** Result of probing the running Scrivener app for open projects. */
export interface OpenProjectDetection {
	/** True only on platforms where detection is implemented (macOS). */
	supported: boolean;
	/** True when a Scrivener process with at least one window was found. */
	running: boolean;

	names: string[];
	/** True when macOS blocked the Apple event (Automation permission not granted). */
	permissionDenied: boolean;
	/** True when the probe was killed by its timeout (often a pending TCC prompt). */
	timedOut: boolean;
}

// Sentinel returned by the AppleScript when Scrivener is not running, kept
// distinct from the empty-string "running but no windows" case.
const NOT_RUNNING = '___SCRIVENER_NOT_RUNNING___';

// Constant script — no user input is interpolated, so there is no injection
// surface. It returns the sentinel when the process is absent, otherwise the
// newline-joined window titles.
const WINDOW_NAMES_SCRIPT = `
tell application "System Events"
	if not (exists process "Scrivener") then return "${NOT_RUNNING}"
	set winNames to name of windows of process "Scrivener"
end tell
set AppleScript's text item delimiters to linefeed
return winNames as text
`;

/**
 * Probe the running Scrivener app for the names of open project windows.
 * Never throws: OS/permission/timeout failures are reported via the result.
 */
export async function detectOpenScrivenerProjects(): Promise<OpenProjectDetection> {
	const base: OpenProjectDetection = {
		supported: false,
		running: false,
		names: [],
		permissionDenied: false,
		timedOut: false,
	};

	if (process.platform !== 'darwin') {
		return base;
	}

	try {
		const { stdout } = await execFileAsync('osascript', ['-e', WINDOW_NAMES_SCRIPT], {
			timeout: 5000,
		});
		const out = stdout.trim();
		if (out === NOT_RUNNING) {
			return { ...base, supported: true, running: false };
		}
		const names = out
			.split('\n')
			.map((s) => s.trim())
			.filter(Boolean);
		return { ...base, supported: true, running: true, names };
	} catch (error) {
		const err = error as NodeJS.ErrnoException & { killed?: boolean };
		const message = String(err.message ?? err);
		const timedOut = err.killed === true || /ETIMEDOUT|timed out/i.test(message);
		// TCC / Automation denial surfaces as errAEEventNotPermitted (-1743) or a
		// textual "not allowed / not authorized" message.
		const permissionDenied =
			!timedOut &&
			/-1743|not allowed|not authoriz|assistive access|osascript is not allowed/i.test(
				message
			);
		return { ...base, supported: true, timedOut, permissionDenied };
	}
}

/** A detected open project resolved to a file on disk. */
export interface ResolvedOpenProject {
	/** The project name as shown in Scrivener's window title. */
	name: string;
	/** Absolute path to the matching .scriv folder. */
	path: string;
}

/** Outcome of matching detected window names against .scriv paths on disk. */
export interface NameResolution {
	/** Names matched to exactly one or more .scriv paths (one entry per path). */
	resolved: ResolvedOpenProject[];
	/** Window names with no matching .scriv folder in the searched locations. */
	unresolved: string[];
}

/**
 * Match detected window names to discovered .scriv paths by basename.
 * Pure and deterministic — the OS-dependent probe is separate so this can be
 * unit-tested. A window title carries the project name without the `.scriv`
 * extension, so `NAME` matches a folder basename of `NAME.scriv`. A single name
 * may resolve to several paths when identically named projects exist in
 * different folders; all candidates are returned for the caller to disambiguate.
 */
export function resolveProjectNames(names: string[], projectPaths: string[]): NameResolution {
	const byBasename = new Map<string, string[]>();
	for (const p of projectPaths) {
		const key = path.basename(p, '.scriv');
		const list = byBasename.get(key);
		if (list) list.push(p);
		else byBasename.set(key, [p]);
	}

	const resolved: ResolvedOpenProject[] = [];
	const unresolved: string[] = [];
	for (const name of names) {
		const matches = byBasename.get(name);
		if (matches && matches.length > 0) {
			for (const match of matches) resolved.push({ name, path: match });
		} else {
			unresolved.push(name);
		}
	}
	return { resolved, unresolved };
}

/** True or false when this computer could say, `undefined` when it could not. */
async function isScrivenerRunning(): Promise<boolean | undefined> {
	try {
		if (process.platform === 'win32') {
			const tasklist = path.join(
				process.env.SystemRoot ?? 'C:\\Windows',
				'System32',
				'tasklist.exe'
			);
			const { stdout } = await execFileAsync(
				tasklist,
				['/FI', 'IMAGENAME eq Scrivener.exe', '/FO', 'CSV', '/NH'],
				{ timeout: 15_000, windowsHide: true }
			);
			return /"scrivener\.exe"/i.test(stdout);
		}
		if (process.platform === 'darwin') {
			await execFileAsync('/usr/bin/pgrep', ['-x', 'Scrivener'], { timeout: 5000 });
			return true;
		}
	} catch (error) {
		// pgrep exits with 1 when nothing matches.
		if (process.platform === 'darwin' && (error as { code?: unknown }).code === 1) return false;
	}
	return undefined;
}

/** Who holds a project, going by the lock Scrivener keeps in it while it is open. */
type ProjectLock = 'none' | 'this-computer' | 'another-computer' | 'unreadable';

// A real lock is about 200 bytes of key=value lines. Projects arrive from shared folders.
const MAX_LOCK_BYTES = 16 * 1024;

/** The identifier Scrivener writes into every lock it makes for this account. */
async function readLockId(): Promise<string | undefined> {
	if (process.platform !== 'darwin') return undefined;
	const file = path.join(
		os.homedir(),
		'Library',
		'Application Support',
		'Scrivener',
		'userlock.id'
	);
	try {
		return (await fs.readFile(file, 'utf8')).trim() || undefined;
	} catch {
		return undefined;
	}
}

const shortHost = (name: string) => name.trim().split('.')[0].toLowerCase();

/** Scrivener deletes the lock on closing, so one that stays was left by a crash or a shutdown. */
async function readLock(projectPath: string, lockId: string | undefined): Promise<ProjectLock> {
	const file = path.join(projectPath, 'Files', 'user.lock');
	let text: string;
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(file, 'r');
		const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_LOCK_BYTES + 1));
		if (bytesRead > MAX_LOCK_BYTES) return 'unreadable';
		text = buffer.toString('utf8', 0, bytesRead);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unreadable';
	} finally {
		await handle?.close();
	}
	const field = (name: string) =>
		new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1].trim() || undefined;
	const uuid = field('uuid');
	if (lockId && uuid) {
		return uuid.toLowerCase() === lockId.toLowerCase() ? 'this-computer' : 'another-computer';
	}
	const host = field('host');
	if (!host) return 'unreadable';
	return shortHost(host) === shortHost(os.hostname()) ? 'this-computer' : 'another-computer';
}

const PROBES = { isScrivenerRunning, detectOpenScrivenerProjects, readLockId };

/**
 * Probe whether a specific project is currently open in Scrivener.
 *
 * - Another computer's lock means `'unknown'`: Scrivener there may have the shared project open.
 * - Scrivener is not running here: `'closed'`, since this computer's own lock was left by a crash.
 *   A lock that does not say whose it is means `'unknown'`.
 * - Scrivener is running: a lock or a matching window title means `'open'`. Without either it is
 *   `'closed'`, except when macOS refused to list the windows, which is `'unknown'`.
 * - Whether Scrivener is running cannot be told, as on Linux: `'unknown'`.
 */
export async function isProjectOpenInScrivener(
	projectPath: string,
	probes: typeof PROBES = PROBES
): Promise<'open' | 'closed' | 'unknown'> {
	const [running, lock] = await Promise.all([
		probes.isScrivenerRunning(),
		probes.readLockId().then((lockId) => readLock(projectPath, lockId)),
	]);
	if (running === undefined) return 'unknown';
	if (lock === 'another-computer') return 'unknown';
	if (!running) return lock === 'unreadable' ? 'unknown' : 'closed';
	if (lock !== 'none') return 'open';
	const detection = await probes.detectOpenScrivenerProjects();
	if (!detection.supported) return 'closed';
	if (detection.permissionDenied || detection.timedOut) return 'unknown';
	const { resolved } = resolveProjectNames(detection.names, [projectPath]);
	return resolved.length > 0 ? 'open' : 'closed';
}
