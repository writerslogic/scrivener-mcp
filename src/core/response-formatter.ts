// Large responses spill to retrievable storage; JSON values and array positions stay intact.

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { types } from 'node:util';
import { redactDiagnostics } from '../utils/redaction.js';

// Reserve space for bounded dispatch and MCP result metadata in paged responses.
export const RESULT_METADATA_BYTE_RESERVE = 512;

const PAYLOAD_THRESHOLD = 4000; // chars before spilling to disk
let spoolDir: string | undefined;
const MAX_SPOOL_BYTES = 64 * 1024 * 1024;
const MAX_SPOOL_RESULTS = 256;
const SPOOL_TTL_MS = 60 * 60 * 1000;
export const RESULT_RETENTION = `Results expire after one hour, on server restart, or when the ${MAX_SPOOL_BYTES / 1024 / 1024} MiB/${MAX_SPOOL_RESULTS}-result cache fills.`;
const RESULT_HINT = `Use read_result with resultId equal to _ref to retrieve bounded chunks. ${RESULT_RETENTION}`;
const spoolEntries = new Map<string, { filepath: string; bytes: number; createdAt: number }>();

export function cleanupAbandonedSpoolDirs(): void {
	const now = Date.now();
	for (const name of fs.readdirSync(os.tmpdir())) {
		if (!name.startsWith('scrivener-mcp-spool-')) continue;
		if (!/^scrivener-mcp-spool-[A-Za-z0-9]{6}$/.test(name)) continue;
		const dir = path.join(os.tmpdir(), name);
		try {
			const stat = fs.lstatSync(dir);
			if (
				!stat.isDirectory() ||
				stat.isSymbolicLink() ||
				now - stat.mtimeMs <= SPOOL_TTL_MS ||
				(process.getuid && stat.uid !== process.getuid())
			)
				continue;
			const ownerPath = path.join(dir, '.owner.json');
			const fd = fs.openSync(
				ownerPath,
				fs.constants.O_RDONLY |
					(fs.constants.O_NOFOLLOW ?? 0) |
					(fs.constants.O_NONBLOCK ?? 0)
			);
			let owner: { version?: unknown; pid?: unknown; host?: unknown; directory?: unknown };
			try {
				const ownerStat = fs.fstatSync(fd);
				if (
					!ownerStat.isFile() ||
					ownerStat.size > 1024 ||
					fs.lstatSync(ownerPath).isSymbolicLink()
				)
					continue;
				const bytes = Buffer.alloc(1025);
				const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
				if (count !== ownerStat.size) continue;
				owner = JSON.parse(bytes.subarray(0, count).toString('utf8'));
			} finally {
				fs.closeSync(fd);
			}
			if (
				!owner ||
				owner.version !== 1 ||
				owner.directory !== name ||
				owner.host !== os.hostname() ||
				typeof owner.pid !== 'number' ||
				!Number.isSafeInteger(owner.pid) ||
				owner.pid <= 0 ||
				owner.pid > 2147483647
			)
				continue;
			try {
				process.kill(owner.pid, 0);
				continue;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
			}
			const current = fs.lstatSync(dir);
			if (
				current.isDirectory() &&
				!current.isSymbolicLink() &&
				current.dev === stat.dev &&
				current.ino === stat.ino
			) {
				fs.rmSync(dir, { recursive: true });
			}
		} catch (error) {
			if (
				error instanceof SyntaxError ||
				['ENOENT', 'ELOOP', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')
			)
				continue;
			throw error;
		}
	}
}

function getSpoolDir(): string {
	if (!spoolDir) {
		cleanupAbandonedSpoolDirs();
		spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrivener-mcp-spool-'));
		fs.chmodSync(spoolDir, 0o700);
		fs.writeFileSync(
			path.join(spoolDir, '.owner.json'),
			JSON.stringify({
				version: 1,
				pid: process.pid,
				host: os.hostname(),
				directory: path.basename(spoolDir),
			}),
			{ flag: 'wx', mode: 0o600 }
		);
	}
	return spoolDir;
}

/**
 * Compact JSON serialization preserving explicit absence and positional data.
 */
export function compact(data: unknown): string {
	return JSON.stringify(data) ?? 'null';
}

function spool(json: string, label: string): string {
	if (typeof label !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(label))
		throw new Error('Result label must contain 1–64 letters, digits, underscores or hyphens');
	cleanupSpool();
	const bytes = Buffer.byteLength(json);
	if (bytes > MAX_SPOOL_BYTES) throw new Error('Result exceeds the 64 MiB retrieval limit');
	let totalBytes = [...spoolEntries.values()].reduce((total, entry) => total + entry.bytes, 0);
	for (const [oldId, entry] of spoolEntries) {
		if (totalBytes + bytes <= MAX_SPOOL_BYTES && spoolEntries.size < MAX_SPOOL_RESULTS) break;
		fs.rmSync(entry.filepath, { force: true });
		spoolEntries.delete(oldId);
		totalBytes -= entry.bytes;
	}
	const id = crypto.randomUUID();
	const filepath = path.join(getSpoolDir(), `${label}-${id}.json`);
	fs.writeFileSync(filepath, json, { flag: 'wx', mode: 0o600 });
	spoolEntries.set(id, { filepath, bytes, createdAt: Date.now() });
	return id;
}

/**
 * Format a data payload for MCP response. If the payload exceeds the threshold,
 * spill to disk and return a tracker reference instead.
 */
export function formatPayload(data: unknown, label?: string): string {
	const json = compact(data);
	if (json.length <= PAYLOAD_THRESHOLD) return json;

	const id = spool(json, label ?? 'result');

	return compact({
		_ref: id,
		_size: json.length,
		_preview: json.slice(0, 200),
		_hint: RESULT_HINT,
	});
}

/**
 * A tool result whose text and structuredContent carry the same payload. A large payload is
 * spooled, and both then carry the read_result reference.
 */
export function payloadResult(
	data: unknown,
	label: string,
	isError = false
): {
	content: Array<{ type: 'text'; text: string }>;
	structuredContent: Record<string, unknown>;
	isError?: true;
} {
	const text = formatPayload(data, label);
	return {
		content: [{ type: 'text', text }],
		structuredContent: JSON.parse(text) as Record<string, unknown>,
		...(isError ? { isError: true as const } : {}),
	};
}

export function formatList(items: unknown[], label?: string): string {
	return formatPayload(items, label ?? 'list');
}

export function readResult(
	resultId: string,
	offset = 0,
	limit = 16384
): {
	resultId: string;
	text: string;
	offset: number;
	nextOffset: number | null;
	totalBytes: number;
} {
	if (
		typeof resultId !== 'string' ||
		!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(resultId)
	)
		throw new Error('Invalid result identifier');
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		!Number.isInteger(limit) ||
		limit < 4 ||
		limit > 65536
	)
		throw new Error(
			'Result offset must be a non-negative safe integer and limit must be 4–65536 bytes'
		);
	cleanupSpool();
	const entry = spoolEntries.get(resultId);
	if (!entry)
		throw new Error('Result was not found or has expired; repeat the original read operation');
	if (offset > entry.bytes) throw new Error('Result offset exceeds its byte length');
	const fd = fs.openSync(
		entry.filepath,
		fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
	);
	try {
		const saved = fs.fstatSync(fd);
		if (
			!saved.isFile() ||
			saved.size !== entry.bytes ||
			fs.lstatSync(entry.filepath).isSymbolicLink()
		)
			throw new Error('Stored result changed; repeat the original read operation');
		const buffer = Buffer.alloc(Math.min(limit + 1, entry.bytes - offset));
		let count = 0;
		while (count < buffer.length) {
			const bytesRead = fs.readSync(fd, buffer, count, buffer.length - count, offset + count);
			if (!bytesRead) throw new Error('Stored result changed during retrieval');
			count += bytesRead;
		}
		if (buffer.length && (buffer[0] & 0xc0) === 0x80)
			throw new Error('Result offset must be a UTF-8 character boundary; use nextOffset');
		let end = Math.min(limit, count);
		while (end < count && (buffer[end] & 0xc0) === 0x80) end--;
		const next = offset + end;
		return {
			resultId,
			text: buffer.toString('utf8', 0, end),
			offset,
			nextOffset: next < entry.bytes ? next : null,
			totalBytes: entry.bytes,
		};
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Mask an error into a short, actionable message.
 * Strips stack traces, database tracebacks, and internal paths.
 */
export function formatError(error: unknown, operation?: string): string {
	let message: string;

	if (error instanceof Error || types.isNativeError(error)) {
		message = error.message;
	} else if (typeof error === 'string') {
		message = error;
	} else {
		message = 'Operation failed';
	}

	// Strip stack traces
	message = message.replace(/(?:\r?\n)\s*at\s+[^\r\n]*/g, '');
	const sanitize = (text: string): string => {
		const paths = text
			.split(/[\r\n]/, 1)[0]
			// A quoted path ends at its closing quote when a boundary follows, so the
			// explanation after it survives. An apostrophe before a space may be part of
			// the path (James' Novel), so it does not close one. Otherwise the fallback applies.
			.replace(
				/(["'`])(?:file:\/\/|[a-z]:[\\/]|\\\\|\/|~[\\/])(?:(?!\1)[^\r\n])*\1(?=$|[.,;:!?)\]}]|(?<!')\s)/gi,
				'$1[path]$1'
			)
			// Unquoted paths may contain spaces or quotes; redact through the end of the line.
			.replace(
				/(^|[\s"'`=([{<]|:(?!\/\/))(?:file:\/\/|[a-z]:[\\/]|\\\\|\/|~[\\/])[^\r\n]*/gi,
				'$1[path]'
			);
		return String(redactDiagnostics(paths)).replace(/[\r\n\t]+/g, ' ');
	};
	message = sanitize(message);
	// Strip SQL/Cypher query dumps
	message = message.replace(
		/(?:SELECT|INSERT|UPDATE|DELETE|MATCH|MERGE|CREATE)\s.{50,}/gi,
		'[query]'
	);
	// Translate internal service names to writer-friendly language
	const translations: [RegExp, string][] = [
		[/\bHolographicMemorySystem\b|\bHMS\b/g, 'semantic search'],
		[/\bhhmSystem\b|\bhhm\b/gi, 'semantic search'],
		[/\bNeo4j\b/gi, 'character graph database'],
		[/\bBullMQ\b/gi, 'background job queue'],
		[/\bIORedis\b|\bRedis\b/gi, 'background job queue'],
		[/\bLangChain\b/gi, 'AI writing assistant'],
		[/\bHandlerContext\b/g, 'server context'],
		[/\bOpenAI\b/g, 'AI service'],
	];
	for (const [pattern, replacement] of translations) {
		message = message.replace(pattern, replacement);
	}

	const prefix = operation ? `${sanitize(operation)}: ` : '';
	const formatted = `${prefix}${message.trim()}`;
	return formatted.length > 200 ? `${formatted.slice(0, 197)}...` : formatted;
}

export function cleanupSpool(): void {
	const cutoff = Date.now() - SPOOL_TTL_MS;
	for (const [id, entry] of spoolEntries) {
		if (entry.createdAt >= cutoff) continue;
		fs.rmSync(entry.filepath, { force: true });
		spoolEntries.delete(id);
	}
}

export function disposeSpool(): void {
	if (spoolDir) fs.rmSync(spoolDir, { recursive: true, force: true });
	spoolEntries.clear();
	spoolDir = undefined;
}
