/**
 * Project loading and saving service
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { parseStringPromise, Builder } from 'xml2js';
import { getLogger } from '../core/logger.js';
import { createError, ErrorCode } from '../core/errors.js';
import type { ProjectStructure, BinderItem } from '../types/internal.js';
import { ensureDir, safeParse, safeStringify, safeWriteFile, buildPath } from '../utils/common.js';
import { findScrivxPath, getDefaultScrivxPath } from '../utils/scrivener-utils.js';
import { exposeXmlAttributes, encodeNewBinderAttributes } from '../utils/scrivener-xml.js';
import { readElementOrder, restoreElementOrder, type ElementOrder } from '../utils/xml-order.js';
import {
	MutationCoordinator,
	validateCreationDocuments,
	validateMetadataUpdates,
	type CreationDocument,
	type MetadataFileUpdate,
} from './editorial/mutation-coordinator.js';

const logger = getLogger('project-loader');

export interface ProjectLoaderOptions {
	readOnly?: boolean;
	autoBackup?: boolean;
	backupInterval?: number;
	maxBackups?: number;
	scrivxPath?: string;
}

export class ProjectLoader {
	private projectPath: string;
	private scrivxPath: string;
	private projectStructure?: ProjectStructure;
	private lastLoadTime?: number;
	private options: ProjectLoaderOptions;
	private loadedRevision?: string;
	/** Sibling interleaving of the saved .scrivx, which the xml2js object model cannot represent. */
	private elementOrder?: ElementOrder;
	private readonly coordinator: MutationCoordinator;
	private readonly activeWrites = new Set<Promise<void>>();
	private closePromise?: Promise<void>;

	constructor(projectPath: string, options: ProjectLoaderOptions = {}) {
		// Validate input at system boundary before any filesystem operations
		if (projectPath.includes('\0')) {
			throw createError(ErrorCode.INVALID_INPUT, 'Project path must not contain null bytes');
		}

		this.projectPath = path.resolve(projectPath);
		this.coordinator = new MutationCoordinator(this.projectPath, undefined, options.readOnly);
		this.scrivxPath = options.scrivxPath
			? path.resolve(options.scrivxPath)
			: getDefaultScrivxPath(this.projectPath);
		this.options = {
			autoBackup: false,
			backupInterval: 3600000, // 1 hour
			maxBackups: 5,
			...options,
		};
	}

	async loadProject(): Promise<ProjectStructure> {
		this.scrivxPath = await findScrivxPath(this.projectPath, this.scrivxPath);
		logger.info(`Loading project from ${this.scrivxPath}`);

		try {
			await this.coordinator.recover();
			const saved = await this.coordinator.readProjectFile(this.scrivxPath);
			if (!saved.exists) {
				throw createError(
					ErrorCode.NOT_FOUND,
					`Scrivener project file not found at "${this.scrivxPath}"`
				);
			}
			const scrivxContent = saved.raw;
			this.projectStructure = await parseStringPromise(scrivxContent, {
				explicitArray: false,
				mergeAttrs: false,
			});
			exposeXmlAttributes(this.projectStructure);
			this.elementOrder = readElementOrder(scrivxContent);

			if (!this.projectStructure?.ScrivenerProject) {
				throw createError(
					ErrorCode.INVALID_FORMAT,
					'Invalid Scrivener project structure: Missing ScrivenerProject element'
				);
			}

			if ((this.projectStructure.ScrivenerProject.Binder as unknown) === '') {
				this.projectStructure.ScrivenerProject.Binder = {};
			}

			if (!this.projectStructure.ScrivenerProject.Binder) {
				this.projectStructure.ScrivenerProject.Binder = {};
			}

			this.loadedRevision = saved.revision;
			this.lastLoadTime = Date.now();
			this.projectStructure._loadTime = this.lastLoadTime;

			logger.info('Project loaded successfully');
			return this.projectStructure;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				throw createError(
					ErrorCode.NOT_FOUND,
					`Scrivener project file not found at "${this.scrivxPath}"`
				);
			} else if ((error as NodeJS.ErrnoException).code === 'EACCES') {
				throw createError(
					ErrorCode.PERMISSION_DENIED,
					`Permission denied reading project file at "${this.scrivxPath}"`
				);
			} else if ((error as Error).message?.includes('XML')) {
				throw createError(
					ErrorCode.INVALID_FORMAT,
					`Invalid XML in project file: ${(error as Error).message}`
				);
			}
			throw error;
		}
	}

	async saveProject(structure?: ProjectStructure, expectedRevision?: string): Promise<void> {
		if (this.closePromise) throw new Error('Project loader is closing');
		return this.trackWrite(
			this.saveProjectData(structure, undefined, undefined, expectedRevision)
		);
	}

	getLoadedRevision(): string {
		if (!this.loadedRevision) throw new Error('Project is not loaded');
		return this.loadedRevision;
	}

	async saveProjectWithDocuments(
		structure: ProjectStructure,
		documents: readonly CreationDocument[]
	): Promise<void> {
		if (this.closePromise) throw new Error('Project loader is closing');
		return this.trackWrite(
			this.saveProjectData(structure, validateCreationDocuments(documents))
		);
	}

	async saveProjectWithMetadata(
		structure: ProjectStructure,
		files: readonly MetadataFileUpdate[]
	): Promise<void> {
		if (this.closePromise) throw new Error('Project loader is closing');
		return this.trackWrite(
			this.saveProjectData(structure, undefined, validateMetadataUpdates(files))
		);
	}

	private trackWrite(write: Promise<void>): Promise<void> {
		const tracked = write.finally(() => this.activeWrites.delete(tracked));
		this.activeWrites.add(tracked);
		return tracked;
	}

	private async saveProjectData(
		structure?: ProjectStructure,
		documents?: readonly CreationDocument[],
		metadataFiles?: readonly MetadataFileUpdate[],
		expected?: string
	): Promise<void> {
		this.coordinator.assertWritable();
		const projectToSave = structure || this.projectStructure;
		const expectedRevision = expected ?? this.loadedRevision;

		if (!projectToSave) {
			throw createError(ErrorCode.INVALID_STATE, 'No project loaded to save');
		}

		if (!expectedRevision)
			throw createError(
				ErrorCode.INVALID_STATE,
				'Load the project before saving so its saved revision can be checked'
			);
		const cleanStructure = this.cleanForSaving(projectToSave);
		const creationDocuments = documents;
		logger.info(`Saving project to ${this.scrivxPath}`);

		if (this.options.autoBackup) {
			await this.createBackup();
		}

		const builder = new Builder({
			xmldec: { version: '1.0', encoding: 'UTF-8' },
			renderOpts: { pretty: true, indent: '    ' },
		});

		try {
			const xml = restoreElementOrder(builder.buildObject(cleanStructure), this.elementOrder);
			// Guard against writing empty or truncated XML over a valid project file.
			if (!xml || !xml.trimStart().startsWith('<?xml')) {
				throw createError(
					ErrorCode.PROJECT_INVALID,
					`Refusing to write malformed project XML to ${this.scrivxPath}`
				);
			}
			const mutation = creationDocuments
				? await this.coordinator.commitProjectCreation(this.scrivxPath, xml, {
						expectedRevision,
						documents: creationDocuments,
					})
				: metadataFiles
					? await this.coordinator.commitProjectMetadata(this.scrivxPath, xml, {
							expectedRevision,
							files: metadataFiles,
						})
					: await this.coordinator.commitProjectFile(this.scrivxPath, xml, {
							expectedRevision,
						});
			this.loadedRevision = mutation.afterRevision;
			// Builder output never interleaves, so only a restored order needs re-reading.
			if (this.elementOrder) this.elementOrder = readElementOrder(xml);
			this.projectStructure = projectToSave;
			this.lastLoadTime = Date.now();
			logger.info('Project saved successfully');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EACCES') {
				throw createError(
					ErrorCode.PERMISSION_DENIED,
					`Permission denied writing to ${this.scrivxPath}`
				);
			} else if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
				throw createError(ErrorCode.IO_ERROR, 'No space left on device');
			}
			throw createError(
				ErrorCode.IO_ERROR,
				{ operation: 'saveProject' },
				`Failed to save project: ${(error as Error).message}`
			);
		}
	}

	/**
	 * Reload the project from disk
	 */
	async reloadProject(): Promise<ProjectStructure> {
		logger.info('Reloading project from disk');
		this.projectStructure = undefined;
		return await this.loadProject();
	}

	async isProjectModified(): Promise<boolean> {
		if (!this.loadedRevision) return false;
		const saved = await this.coordinator.readProjectFile(this.scrivxPath);
		return !saved.exists || saved.revision !== this.loadedRevision;
	}

	close(): Promise<void> {
		if (!this.closePromise) {
			const closing = this.activeWrites.size
				? this.drainAndClose()
				: this.coordinator.close();
			this.closePromise = closing.finally(() => {
				this.closePromise = undefined;
			});
		}
		return this.closePromise;
	}

	private async drainAndClose(): Promise<void> {
		const results = await Promise.allSettled(this.activeWrites);
		const errors = new Set(
			results
				.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
				.map((result) => result.reason)
		);
		try {
			await this.coordinator.close();
		} catch (error) {
			errors.add(error);
		}
		if (errors.size === 1) throw errors.values().next().value;
		if (errors.size > 1)
			throw new AggregateError(errors, 'Project writes failed during shutdown');
	}

	getProjectStructure(): ProjectStructure | undefined {
		return this.projectStructure;
	}

	updateProjectStructure(structure: ProjectStructure): void {
		exposeXmlAttributes(structure);
		this.projectStructure = structure;
	}

	async createBackup(): Promise<string> {
		const backupDir = buildPath(this.projectPath, '.backups');
		this.coordinator.assertProjectPath(backupDir);
		await ensureDir(backupDir);

		const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
		const backupName = `backup-${timestamp}-${randomUUID()}.scrivx`;
		const backupPath = buildPath(backupDir, backupName);

		try {
			const saved = await this.coordinator.readProjectFile(this.scrivxPath);
			if (!saved.exists) throw new Error('Project file is missing; cannot create a backup');
			this.coordinator.assertProjectPath(backupPath);
			await safeWriteFile(backupPath, saved.raw);
			logger.info(`Backup created at ${backupPath}`);

			await this.cleanupOldBackups();

			return backupPath;
		} catch (error) {
			logger.warn(`Failed to create backup: ${(error as Error).message}`);
			throw createError(ErrorCode.IO_ERROR, `Backup failed: ${(error as Error).message}`);
		}
	}

	async restoreFromBackup(backupPath: string): Promise<void> {
		if (this.closePromise) throw new Error('Project loader is closing');
		return this.trackWrite(this.restoreProject(backupPath));
	}

	private async restoreProject(backupPath: string): Promise<void> {
		const observedRevision = this.loadedRevision;
		try {
			const resolved = path.resolve(backupPath);
			if (
				path.dirname(resolved) !== path.join(this.projectPath, '.backups') ||
				path.extname(resolved).toLowerCase() !== '.scrivx'
			)
				throw new Error('Restore requires a project backup returned by listBackups');
			const backup = await this.coordinator.readProjectArtifact(resolved);
			if (!backup.exists) throw new Error('Project backup was not found');
			const parsed = await parseStringPromise(backup.raw, {
				explicitArray: false,
				mergeAttrs: false,
			});
			if (!parsed?.ScrivenerProject)
				throw new Error('Project backup does not contain a ScrivenerProject');
			const current = await this.coordinator.readProjectFile(this.scrivxPath);
			const expectedRevision = observedRevision ?? current.revision;
			if (current.revision !== expectedRevision)
				throw new Error('Stale project revision; reload the saved binder before restoring');
			await this.createBackup();
			const mutation = await this.coordinator.commitProjectFile(this.scrivxPath, backup.raw, {
				expectedRevision,
			});
			this.loadedRevision = mutation.afterRevision;
			await this.reloadProject();
			logger.info('Project restored successfully');
		} catch (error) {
			throw createError(
				ErrorCode.IO_ERROR,
				{ operation: 'restoreFromBackup' },
				`Failed to restore from backup: ${(error as Error).message}`
			);
		}
	}

	/**
	 * List available backups
	 */
	async listBackups(): Promise<Array<{ path: string; date: Date; size: number }>> {
		const backupDir = path.join(this.projectPath, '.backups');

		try {
			this.coordinator.assertProjectPath(backupDir);
			const files = await fs.readdir(backupDir);
			const backups = [];

			for (const file of files) {
				if (file.endsWith('.scrivx')) {
					const filePath = path.join(backupDir, file);
					this.coordinator.assertProjectPath(filePath);
					const stats = await fs.stat(filePath);
					if (!stats.isFile()) continue;
					backups.push({
						path: filePath,
						date: stats.mtime,
						size: stats.size,
					});
				}
			}

			backups.sort((a, b) => b.date.getTime() - a.date.getTime());
			return backups;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
			throw createError(
				ErrorCode.IO_ERROR,
				`Failed to list project backups: ${(error as Error).message}`
			);
		}
	}

	validateProjectStructure(structure: ProjectStructure): boolean {
		if (!structure?.ScrivenerProject) {
			logger.error('Invalid structure: Missing ScrivenerProject');
			return false;
		}

		const project = structure.ScrivenerProject;

		// Check for required elements
		const projectAny = project as Record<string, unknown>;
		if (!project.Binder && !projectAny.Collections && !projectAny.Research) {
			logger.warn('Project has no content (no Binder, Collections, or Research)');
		}

		if (project.Binder) {
			if (!this.validateBinder(project.Binder)) {
				return false;
			}
		}

		return true;
	}

	private cleanForSaving(structure: ProjectStructure): Record<string, unknown> {
		const clean = safeParse(safeStringify(structure), {}) as Record<string, unknown>;

		delete clean._loadTime;
		delete clean._modified;
		encodeNewBinderAttributes(clean);

		// Ensure ScrivenerProject is at root
		if (clean.ScrivenerProject) {
			return { ScrivenerProject: clean.ScrivenerProject };
		}

		return clean;
	}

	private async cleanupOldBackups(): Promise<void> {
		if (!this.options.maxBackups || this.options.maxBackups <= 0) {
			return;
		}

		try {
			const backups = await this.listBackups();

			if (backups.length > this.options.maxBackups) {
				const toDelete = backups.slice(this.options.maxBackups);

				for (const backup of toDelete) {
					await fs.unlink(backup.path);
					logger.info(`Deleted old backup: ${backup.path}`);
				}
			}
		} catch (error) {
			logger.warn('Failed to cleanup old backups:', { error });
		}
	}

	private validateBinder(binder: unknown): boolean {
		if (!binder) return true;

		const binderObj = binder as { BinderItem?: unknown };

		const items = Array.isArray(binderObj.BinderItem)
			? binderObj.BinderItem
			: binderObj.BinderItem
				? [binderObj.BinderItem]
				: [];

		for (const item of items) {
			if (!this.validateBinderItem(item)) {
				return false;
			}
		}

		return true;
	}

	private validateBinderItem(item: BinderItem): boolean {
		if (!item) return true;

		// Check required fields
		if (!item.UUID) {
			logger.error('BinderItem missing UUID');
			return false;
		}

		if (!item.Type) {
			logger.error(`BinderItem ${item.UUID} missing Type`);
			return false;
		}

		if (item.Children?.BinderItem) {
			const children = Array.isArray(item.Children.BinderItem)
				? item.Children.BinderItem
				: [item.Children.BinderItem];

			for (const child of children) {
				if (!this.validateBinderItem(child)) {
					return false;
				}
			}
		}

		return true;
	}

	/**
	 * Export project structure as JSON
	 */
	async exportAsJson(prettyPrint = true): Promise<string> {
		if (!this.projectStructure) {
			throw createError(ErrorCode.INVALID_STATE, 'No project loaded');
		}

		const clean = this.cleanForSaving(this.projectStructure);
		return prettyPrint ? JSON.stringify(clean, null, 2) : safeStringify(clean);
	}

	/**
	 * Import project structure from JSON
	 */
	async importFromJson(jsonString: string): Promise<void> {
		try {
			const structure = safeParse(jsonString, {});
			exposeXmlAttributes(structure);

			if (!this.validateProjectStructure(structure)) {
				throw createError(ErrorCode.INVALID_FORMAT, 'Invalid project structure in JSON');
			}

			this.projectStructure = structure;
			await this.saveProject();
		} catch (error) {
			if (error instanceof SyntaxError) {
				throw createError(ErrorCode.INVALID_FORMAT, 'Invalid JSON format');
			}
			throw error;
		}
	}

	getProjectMetadata(): Record<string, unknown> {
		if (!this.projectStructure?.ScrivenerProject) {
			return {};
		}

		const project = this.projectStructure.ScrivenerProject;
		return {
			title: project.ProjectSettings?.ProjectTitle,
			author: project.ProjectSettings?.FullName || project.ProjectSettings?.Author,
			created: (project.ProjectSettings as Record<string, unknown>)?.Created,
			modified: (project.ProjectSettings as Record<string, unknown>)?.Modified,
			version: (project as Record<string, unknown>).Version,
			identifier: (project as Record<string, unknown>).Identifier,
		};
	}
}
