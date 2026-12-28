import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { detectOpenScrivenerProjects, resolveProjectNames } from '../../utils/scrivener-app.js';
import { expandHomePath } from '../../utils/scrivener-utils.js';
import type { HandlerResult, ToolDefinition } from '../types.js';
import { getOptionalStringArg } from '../types.js';

async function findScrivProjects(dir: string, depth: number): Promise<string[]> {
	if (depth === 0) return [];
	let results: string[] = [];
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const full = path.join(dir, entry.name);
		if (entry.name.endsWith('.scriv')) {
			results.push(full);
		} else if (!entry.name.startsWith('.')) {
			results = results.concat(await findScrivProjects(full, depth - 1));
		}
	}
	return results;
}

export const discoverProjectsHandler: ToolDefinition = {
	name: 'discover_projects',
	title: 'Discover Scrivener Projects',
	description:
		'Find Scrivener projects on disk by scanning Documents, Desktop and iCloud ' +
		'(Library/Mobile Documents), three folder levels deep, and return their paths. Use this ' +
		'when the user names a project without giving its path ("open my novel"), then pass the ' +
		'chosen path to open_project; prefer detect_open_project when they mean the project ' +
		'open in Scrivener now. Opens nothing. Hidden, missing and unreadable folders are ' +
		'skipped without an error, so an empty list does not prove that no project exists: try ' +
		'searchPath.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: true,
	},
	inputSchema: {
		type: 'object',
		properties: {
			searchPath: {
				type: 'string',
				description:
					'Extra folder to scan in addition to the defaults, e.g. an external drive. ' +
					'Absolute or ~-relative; the same three-level depth applies.',
			},
		},
	},
	outputSchema: {
		type: 'object',
		properties: {
			projects: {
				type: 'array',
				description: 'Absolute paths of the .scriv projects found.',
				items: { type: 'string' },
			},
			count: { type: 'number', description: 'Number of projects found.' },
		},
		required: ['projects', 'count'],
	},
	handler: async (args): Promise<HandlerResult> => {
		const home = os.homedir();
		const searchDirs = [
			path.join(home, 'Documents'),
			path.join(home, 'Desktop'),
			path.join(home, 'Library', 'Mobile Documents'),
		];
		const extra = getOptionalStringArg(args, 'searchPath');
		if (extra) searchDirs.push(path.resolve(expandHomePath(extra)));

		const found: string[] = [];
		for (const dir of searchDirs) {
			const projects = await findScrivProjects(dir, 3);
			found.push(...projects);
		}

		if (found.length === 0) {
			return {
				content: [
					{
						type: 'text',
						text: 'No Scrivener projects found in common locations. Use open_project with the full path to your .scriv folder.',
					},
				],
				structuredContent: { projects: [], count: 0 },
			};
		}
		return {
			content: [
				{
					type: 'text',
					text: `Found ${found.length} project(s):\n${found.map((p) => `• ${p}`).join('\n')}\n\nUse open_project with one of these paths.`,
				},
			],
			structuredContent: { projects: found, count: found.length },
		};
	},
};

export const detectOpenProjectHandler: ToolDefinition = {
	name: 'detect_open_project',
	title: 'Detect Open Scrivener Project',
	description:
		'Report which projects are open in the Scrivener app right now, by reading its window ' +
		'names and matching them to .scriv paths. Use this when the user says "my project" or ' +
		'gives no path; if there is exactly one match, pass its path to open_project. Opens ' +
		'nothing. macOS only: elsewhere it returns supported=false, so use discover_projects. ' +
		'The first use may ask the user to let the client control Scrivener. If permission is ' +
		'denied or Scrivener is not running, running is false and the text says why. Open ' +
		'projects with no matching path are listed in unresolved: call again with searchPath ' +
		'set to the folder that holds them.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: true,
	},
	inputSchema: {
		type: 'object',
		properties: {
			searchPath: {
				type: 'string',
				description:
					'Extra folder in which to look for the open projects, in addition to ' +
					'Documents, Desktop and iCloud. Absolute or ~-relative. Use it when a ' +
					'project comes back in unresolved.',
			},
		},
	},
	outputSchema: {
		type: 'object',
		properties: {
			supported: {
				type: 'boolean',
				description: 'False on platforms where detection is not implemented (non-macOS).',
			},
			running: {
				type: 'boolean',
				description: 'Whether the Scrivener app appears to be running.',
			},
			openProjects: {
				type: 'array',
				description: 'Open projects resolved to a .scriv path.',
				items: {
					type: 'object',
					properties: {
						name: {
							type: 'string',
							description: 'Project name as shown in the Scrivener window title.',
						},
						path: {
							type: 'string',
							description: 'Absolute path to the matching .scriv folder.',
						},
					},
					required: ['name', 'path'],
				},
			},
			unresolved: {
				type: 'array',
				description:
					'Open project names that could not be matched to a .scriv folder on disk.',
				items: { type: 'string' },
			},
			count: { type: 'number', description: 'Number of resolved open projects.' },
		},
		required: ['supported', 'running', 'openProjects', 'unresolved', 'count'],
	},
	handler: async (args): Promise<HandlerResult> => {
		const empty = {
			openProjects: [] as { name: string; path: string }[],
			unresolved: [] as string[],
		};
		const reply = (text: string, extra: Record<string, unknown>): HandlerResult => ({
			content: [{ type: 'text', text }],
			structuredContent: { openProjects: [], unresolved: [], count: 0, ...extra },
		});

		const detection = await detectOpenScrivenerProjects();

		if (!detection.supported) {
			return reply(
				'Detecting the open project is only supported on macOS right now. Use discover_projects to list projects, or open_project with the full path.',
				{ supported: false, running: false, ...empty }
			);
		}
		if (detection.timedOut) {
			return reply(
				'Timed out talking to Scrivener. If macOS just asked to allow controlling Scrivener, approve it and try again; otherwise open_project with a path.',
				{ supported: true, running: false, ...empty }
			);
		}
		if (detection.permissionDenied) {
			return reply(
				"macOS blocked reading Scrivener's windows. Grant your MCP client (e.g. Claude) permission in System Settings > Privacy & Security > Automation, enable control of Scrivener, then try again. Meanwhile use discover_projects or open_project with a path.",
				{ supported: true, running: false, ...empty }
			);
		}
		if (!detection.running) {
			return reply(
				'Scrivener does not appear to be running. Open your project in Scrivener and try again, or use discover_projects.',
				{ supported: true, running: false, ...empty }
			);
		}
		if (detection.names.length === 0) {
			return reply(
				'Scrivener is running but no open project window was found. Open a project in Scrivener, or use discover_projects.',
				{ supported: true, running: true, ...empty }
			);
		}

		const home = os.homedir();
		const searchDirs = [
			path.join(home, 'Documents'),
			path.join(home, 'Desktop'),
			path.join(home, 'Library', 'Mobile Documents'),
		];
		const extra = getOptionalStringArg(args, 'searchPath');
		if (extra) searchDirs.push(path.resolve(expandHomePath(extra)));

		const projectPaths: string[] = [];
		for (const dir of searchDirs) {
			projectPaths.push(...(await findScrivProjects(dir, 3)));
		}

		const { resolved, unresolved } = resolveProjectNames(detection.names, projectPaths);
		const structured = {
			supported: true,
			running: true,
			openProjects: resolved,
			unresolved,
			count: resolved.length,
		};

		let text: string;
		if (resolved.length === 1 && unresolved.length === 0) {
			text = `You have "${resolved[0].name}" open in Scrivener:\n${resolved[0].path}\n\nCall open_project with this path to work on it.`;
		} else if (resolved.length > 1) {
			const list = resolved.map((p) => `• ${p.name} — ${p.path}`).join('\n');
			text = `You have ${resolved.length} projects open in Scrivener:\n${list}\n\nAsk the user which one, then call open_project with its path.`;
		} else {
			const list = detection.names.map((n) => `• ${n}`).join('\n');
			text = `Scrivener has these projects open, but none could be matched to a .scriv folder in the usual locations:\n${list}\n\nAsk the user for the full path and call open_project, or pass searchPath to widen the search.`;
		}
		if (resolved.length >= 1 && unresolved.length > 0) {
			text += `\n\n(Also open but unresolved: ${unresolved.join(', ')}.)`;
		}

		return { content: [{ type: 'text', text }], structuredContent: structured };
	},
};
