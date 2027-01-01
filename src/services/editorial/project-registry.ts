import { statSync } from 'node:fs';
import { join } from 'node:path';
import { ProjectLoader } from '../project-loader.js';
import { DocumentTree } from '../document-tree.js';
import { RTFHandler } from '../parsers/rtf-handler.js';
import { findDraftFolder } from '../../utils/binder-tree.js';
import { PersistentStore } from './persistent-store.js';
import { ProjectSource } from './project-source.js';
import type { ManuscriptSource } from './types.js';
import type { ScrivenerDocument } from '../../types/index.js';
import { MutationCoordinator } from './mutation-coordinator.js';

function registeredPathExists(file: string): boolean {
	try {
		statSync(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw new Error(
			'Cannot verify a registered project location; registration was not changed',
			{ cause: error }
		);
	}
}

export function manuscriptDocuments(tree: ScrivenerDocument[]): ScrivenerDocument[] {
	const flatten = (nodes: ScrivenerDocument[]): ScrivenerDocument[] =>
		nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
	return flatten(findDraftFolder(tree)?.children ?? tree).filter(
		(document) => document.type === 'Text' && document.includeInCompile !== false
	);
}

export function registerProject(store: PersistentStore, source: ManuscriptSource): void {
	const prior = store.get<{ projectPath: string }>('registered-projects', source.projectId);
	const originalExists = prior ? registeredPathExists(prior.projectPath) : false;
	store.transaction(() => {
		const current = store.get<{ projectPath: string }>('registered-projects', source.projectId);
		// Another process may have just registered this same location, which is the result wanted here.
		if (
			current?.projectPath !== prior?.projectPath &&
			current?.projectPath !== source.projectPath
		)
			throw new Error('Project registration changed concurrently; retry the request');
		if (current && current.projectPath !== source.projectPath && originalExists)
			throw new Error(
				'This copied project shares an editorial identity with another existing project. Keep the original editorial history separate before registering the copy as a new series project.'
			);
		store.put('registered-projects', source.projectId, {
			projectId: source.projectId,
			projectPath: source.projectPath,
		});
	});
}

export async function resolveRegisteredProject(
	store: PersistentStore,
	projectId: string
): Promise<ManuscriptSource | undefined> {
	const record = store.get<{ projectId: string; projectPath: string }>(
		'registered-projects',
		projectId
	);
	if (!record) return undefined;
	const file = join(record.projectPath, '.scrivener-mcp', 'editorial.sqlite');
	if (!registeredPathExists(file)) return undefined;
	const projectStore = new PersistentStore(file);
	try {
		if (projectStore.get<string>('identity', 'project') !== projectId) return undefined;
		const loader = new ProjectLoader(record.projectPath);
		const rtf = new RTFHandler();
		const reader = new MutationCoordinator(record.projectPath);
		const loadTree = async (): Promise<DocumentTree> => {
			const structure = await loader.loadProject();
			return new DocumentTree(record.projectPath, rtf, () => structure);
		};
		const source = new ProjectSource(
			record.projectPath,
			projectStore,
			async () => manuscriptDocuments(await (await loadTree()).getProjectStructure()),
			async (id) => (await reader.readRaw(id)).raw,
			async () => (await loadTree()).getAllDocuments()
		);
		return source;
	} finally {
		projectStore.close();
	}
}
