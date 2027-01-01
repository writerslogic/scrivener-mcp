import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { publishConfigFile, readConfigFile } from './config-file.js';
import type { ServerEntry } from './runtime.js';
import { applyToml, inspectToml, removeToml, sameValue, withUserSettings } from './toml-config.js';

export const SERVER_NAME = 'scrivener';

export type ClientId =
	| 'claude-desktop'
	| 'claude-code'
	| 'cursor'
	| 'vscode'
	| 'lm-studio'
	| 'boltai'
	| 'raycast'
	| 'grok'
	| 'codex';

export interface ClientSpec {
	id: ClientId;
	name: string;
	/** Top-level key that holds the server map. */
	rootKey: 'mcpServers' | 'servers' | 'mcp_servers';
	/** Config file syntax; JSON unless stated. */
	format?: 'json' | 'toml';
	/** Absolute config path, or null when the client has no file (Raycast) or this OS. */
	configPath: () => string | null;
	/** Paths whose existence shows the client is installed. */
	markers: () => string[];
	/** Whether a server entry needs an explicit transport type. */
	needsType?: boolean;
	/** Environment defaults for this client; a value the user set on the entry wins. */
	env?: Record<string, string>;
	/** Extra keys for the entry, such as a start-up timeout; the user's own value wins. */
	settings?: Record<string, unknown>;
	restartHint: string;
}

const home = homedir();
const os = platform();

function appSupport(...parts: string[]): string {
	return join(home, 'Library', 'Application Support', ...parts);
}

function appData(...parts: string[]): string {
	return join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), ...parts);
}

function claudePackage(): string {
	const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
	return join(local, 'Packages', 'Claude_pzs8sxrjxfjjc');
}

/**
 * Claude Desktop from the Windows package keeps its settings in a private copy of AppData and reads
 * that copy when it has one. Without one it still sees the shared file, so writing a private file
 * beside an existing shared one would hide the servers the person already has.
 */
export function claudeConfigOnWindows(shared = appData('Claude'), own = claudePackage()): string {
	const file = 'claude_desktop_config.json';
	const packaged = join(own, 'LocalCache', 'Roaming', 'Claude', file);
	const usesPackaged =
		existsSync(packaged) || (existsSync(own) && !existsSync(join(shared, file)));
	return usesPackaged ? packaged : join(shared, file);
}

function grokHome(): string {
	const configured = process.env.GROK_HOME;
	return configured && configured.trim() ? configured : join(home, '.grok');
}

function codexHome(): string {
	const configured = process.env.CODEX_HOME;
	return configured && configured.trim() ? configured : join(home, '.codex');
}

function apps(...names: string[]): string[] {
	return names.flatMap((n) => [join('/Applications', n), join(home, 'Applications', n)]);
}

export const CLIENTS: ClientSpec[] = [
	{
		id: 'claude-desktop',
		name: 'Claude Desktop',
		rootKey: 'mcpServers',
		configPath: () =>
			os === 'darwin'
				? appSupport('Claude', 'claude_desktop_config.json')
				: os === 'win32'
					? claudeConfigOnWindows()
					: join(home, '.config', 'Claude', 'claude_desktop_config.json'),
		markers: () => [
			...apps('Claude.app'),
			...(os === 'win32' ? [claudePackage()] : []),
			dirname(CLIENTS[0].configPath() ?? ''),
		],
		// Claude Desktop does not refresh its tool list on tools/list_changed, so progressively
		// activated tools, including every write tool, never reach the model.
		env: { SCRIVENER_MCP_EAGER_TOOLS: '1' },
		restartHint: 'Quit Claude Desktop fully (Cmd+Q) and reopen it.',
	},
	{
		id: 'claude-code',
		name: 'Claude Code',
		rootKey: 'mcpServers',
		configPath: () => join(home, '.claude.json'),
		markers: () => [join(home, '.claude')],
		restartHint: 'Start a new Claude Code session.',
	},
	{
		id: 'cursor',
		name: 'Cursor',
		rootKey: 'mcpServers',
		configPath: () => join(home, '.cursor', 'mcp.json'),
		markers: () => [...apps('Cursor.app'), join(home, '.cursor')],
		restartHint: 'Restart Cursor.',
	},
	{
		id: 'vscode',
		name: 'VS Code',
		rootKey: 'servers',
		needsType: true,
		configPath: () =>
			os === 'darwin'
				? appSupport('Code', 'User', 'mcp.json')
				: os === 'win32'
					? appData('Code', 'User', 'mcp.json')
					: join(home, '.config', 'Code', 'User', 'mcp.json'),
		markers: () => [...apps('Visual Studio Code.app'), dirname(CLIENTS[3].configPath() ?? '')],
		restartHint: 'Reload the VS Code window.',
	},
	{
		id: 'lm-studio',
		name: 'LM Studio',
		rootKey: 'mcpServers',
		configPath: () => join(home, '.lmstudio', 'mcp.json'),
		markers: () => [...apps('LM Studio.app'), join(home, '.lmstudio')],
		restartHint: 'Restart LM Studio.',
	},
	{
		id: 'boltai',
		name: 'BoltAI',
		rootKey: 'mcpServers',
		configPath: () => (os === 'darwin' ? join(home, '.boltai', 'mcp.json') : null),
		markers: () => (os === 'darwin' ? [...apps('BoltAI.app'), join(home, '.boltai')] : []),
		restartHint: 'In BoltAI open Settings > Plugins > ... > Reload Config.',
	},
	{
		id: 'raycast',
		name: 'Raycast',
		rootKey: 'mcpServers',
		configPath: () => null,
		markers: () => (os === 'darwin' ? apps('Raycast.app') : []),
		restartHint: 'Confirm the Install Server dialog that Raycast opens.',
	},
	{
		id: 'grok',
		name: 'Grok Build',
		rootKey: 'mcp_servers',
		format: 'toml',
		configPath: () => join(grokHome(), 'config.toml'),
		markers: () => [grokHome(), join(grokHome(), 'bin', 'grok')],
		restartHint: 'Start a new grok session; `grok mcp list` should show scrivener.',
	},
	{
		// The ChatGPT desktop app, Codex CLI and the Codex IDE extension share this file.
		id: 'codex',
		name: 'ChatGPT and Codex',
		rootKey: 'mcp_servers',
		format: 'toml',
		configPath: () => join(codexHome(), 'config.toml'),
		// Only the current ChatGPT app bundles Codex; the older ChatGPT app never reads this file.
		markers: () => [
			...apps('ChatGPT.app').map((app) => join(app, 'Contents', 'Resources', 'codex-cli')),
			codexHome(),
		],
		// Codex ignores tools/list_changed unless its experimental mcp_tool_list_changed feature is on.
		env: { SCRIVENER_MCP_EAGER_TOOLS: '1' },
		// Codex gives a server 10 seconds by default; a first npx download can take longer.
		settings: { startup_timeout_sec: 60 },
		restartHint: 'Quit the ChatGPT desktop app and reopen it, or start a new Codex session.',
	},
];

export function clientById(id: string): ClientSpec | undefined {
	return CLIENTS.find((c) => c.id === id);
}

export function isInstalled(client: ClientSpec): boolean {
	const path = client.configPath();
	if (path && existsSync(path)) return true;
	return client.markers().some((m) => m && existsSync(m));
}

export function detectClients(): ClientSpec[] {
	return CLIENTS.filter(isInstalled);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The entry setup wants for this client. Environment variables the user added to the current
 * entry survive a repair; only the variables setup itself writes (PATH) are replaced.
 */
function desiredEntry(
	client: ClientSpec,
	entry: ServerEntry,
	current?: unknown
): Record<string, unknown> {
	const userEnv = isObject(current) && isObject(current.env) ? current.env : {};
	const env = { ...client.env, ...userEnv, ...entry.env };
	const launch = Object.keys(env).length ? { ...entry, env } : { ...entry };
	const typed = client.needsType ? { type: 'stdio', ...launch } : launch;
	return client.settings ? { ...typed, ...client.settings } : typed;
}

export type ConfigStatus = 'missing' | 'configured' | 'outdated' | 'unreadable';

export interface Inspection {
	status: ConfigStatus;
	detail?: string;
}

type Parsed = { ok: true; value: Record<string, unknown> } | { ok: false; reason: string };

function parseConfig(text: string | null): Parsed {
	if (text === null || text.trim() === '') return { ok: true, value: {} };
	try {
		const value = JSON.parse(text) as unknown;
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			return { ok: false, reason: 'top level is not a JSON object' };
		}
		return { ok: true, value: value as Record<string, unknown> };
	} catch {
		return { ok: false, reason: 'invalid JSON syntax' };
	}
}

function serverMap(root: Record<string, unknown>, key: string): Record<string, unknown> | null {
	const map = root[key];
	if (map === undefined) return {};
	return isObject(map) ? map : null;
}

/** Pure: report the state of the scrivener entry in a config file's text. */
export function inspectText(
	client: ClientSpec,
	text: string | null,
	entry: ServerEntry
): Inspection {
	if (client.format === 'toml') {
		const found = inspectToml(text, SERVER_NAME);
		if (!found.ok) return { status: 'unreadable', detail: found.reason };
		if (!found.present) return { status: 'missing' };
		return sameValue(
			found.current,
			withUserSettings(found.current, desiredEntry(client, entry, found.current))
		)
			? { status: 'configured' }
			: { status: 'outdated' };
	}
	const parsed = parseConfig(text);
	if (!parsed.ok) return { status: 'unreadable', detail: parsed.reason };
	const map = serverMap(parsed.value, client.rootKey);
	if (map === null)
		return { status: 'unreadable', detail: `"${client.rootKey}" is not an object` };
	if (!(SERVER_NAME in map)) return { status: 'missing' };
	return sameValue(map[SERVER_NAME], desiredEntry(client, entry, map[SERVER_NAME]))
		? { status: 'configured' }
		: { status: 'outdated' };
}

export type ApplyResult =
	{ ok: true; text: string; changed: boolean } | { ok: false; reason: string };

/** Pure: return the config text with the scrivener entry added or repaired. */
export function applyText(
	client: ClientSpec,
	text: string | null,
	entry: ServerEntry
): ApplyResult {
	if (client.format === 'toml') {
		const found = inspectToml(text, SERVER_NAME);
		const current = found.ok ? found.current : undefined;
		return applyToml(text, SERVER_NAME, desiredEntry(client, entry, current));
	}
	const parsed = parseConfig(text);
	if (!parsed.ok) return { ok: false, reason: parsed.reason };
	const map = serverMap(parsed.value, client.rootKey);
	if (map === null) return { ok: false, reason: `"${client.rootKey}" is not an object` };
	const desired = desiredEntry(client, entry, map[SERVER_NAME]);
	if (SERVER_NAME in map && sameValue(map[SERVER_NAME], desired)) {
		return { ok: true, text: text ?? '', changed: false };
	}
	parsed.value[client.rootKey] = { ...map, [SERVER_NAME]: desired };
	return { ok: true, text: `${JSON.stringify(parsed.value, null, 2)}\n`, changed: true };
}

/** Pure: return the config text with the scrivener entry removed. */
export function removeText(client: ClientSpec, text: string | null): ApplyResult {
	if (client.format === 'toml') return removeToml(text, SERVER_NAME);
	const parsed = parseConfig(text);
	if (!parsed.ok) return { ok: false, reason: parsed.reason };
	const map = serverMap(parsed.value, client.rootKey);
	if (map === null) return { ok: false, reason: `"${client.rootKey}" is not an object` };
	if (!(SERVER_NAME in map)) return { ok: true, text: text ?? '', changed: false };
	const { [SERVER_NAME]: _removed, ...rest } = map;
	parsed.value[client.rootKey] = rest;
	return { ok: true, text: `${JSON.stringify(parsed.value, null, 2)}\n`, changed: true };
}

export interface ClientOutcome {
	client: ClientSpec;
	outcome: 'added' | 'repaired' | 'unchanged' | 'removed' | 'skipped' | 'failed';
	path?: string;
	backup?: string;
	message?: string;
}

function untouched(client: ClientSpec, path: string, reason: string): string {
	return client.format === 'toml'
		? `Left ${path} untouched: ${reason}. Fix or move it, then run setup again.`
		: `Left ${path} untouched because it is not valid JSON (${reason}). Fix or move it, then run setup again.`;
}

export function inspectClient(client: ClientSpec, entry: ServerEntry): Inspection {
	const path = client.configPath();
	if (!path) return { status: 'missing', detail: 'no config file; uses an install link' };
	try {
		return inspectText(client, readConfigFile(path).text, entry);
	} catch (error) {
		return { status: 'unreadable', detail: (error as Error).message };
	}
}

export function configureClient(
	client: ClientSpec,
	entry: ServerEntry,
	options: { repairExisting?: boolean } = {}
): ClientOutcome {
	const path = client.configPath();
	if (!path) return { client, outcome: 'skipped', message: 'uses an install link' };
	try {
		const snapshot = readConfigFile(path);
		const before = snapshot.text;
		const wasPresent = inspectText(client, before, entry).status;
		if (options.repairExisting === false && ['configured', 'outdated'].includes(wasPresent))
			return { client, outcome: 'unchanged', path };
		const result = applyText(client, before, entry);
		if (!result.ok) {
			return {
				client,
				outcome: 'failed',
				path,
				message: untouched(client, path, result.reason),
			};
		}
		if (!result.changed) return { client, outcome: 'unchanged', path };
		const publication = publishConfigFile(path, snapshot, result.text);
		return {
			client,
			outcome: wasPresent === 'outdated' ? 'repaired' : 'added',
			path,
			...publication,
		};
	} catch (error) {
		return { client, outcome: 'failed', path, message: (error as Error).message };
	}
}

export function removeFromClient(client: ClientSpec): ClientOutcome {
	const path = client.configPath();
	if (!path) return { client, outcome: 'skipped', message: 'remove it from the app settings' };
	try {
		const snapshot = readConfigFile(path);
		const before = snapshot.text;
		if (before === null) return { client, outcome: 'unchanged', path };
		const result = removeText(client, before);
		if (!result.ok) {
			return {
				client,
				outcome: 'failed',
				path,
				message: untouched(client, path, result.reason),
			};
		}
		if (!result.changed) return { client, outcome: 'unchanged', path };
		const publication = publishConfigFile(path, snapshot, result.text);
		return { client, outcome: 'removed', path, ...publication };
	} catch (error) {
		return { client, outcome: 'failed', path, message: (error as Error).message };
	}
}
