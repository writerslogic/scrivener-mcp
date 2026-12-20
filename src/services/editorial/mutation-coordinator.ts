import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { constants as bufferConstants } from 'node:buffer';
import { hostname } from 'node:os';
import * as path from 'node:path';
import { isUnsupportedDirectorySyncError, safeWriteFile } from '../../utils/common.js';
import {
	getDocumentPath,
	getNotesPath,
	getSynopsisPath,
	isValidScrivenerDocumentId,
} from '../../utils/scrivener-utils.js';
import { planSnapshot, writePlannedSnapshot, type SnapshotEntry } from '../snapshots.js';
import { PersistentStore, type StorePage, type StorePageOptions } from './persistent-store.js';
import {
	MutationRetention,
	mutationRetentionLimits,
	MUTATION_METADATA_RESERVE,
	type MutationRetentionLimits,
} from './mutation-retention.js';

const MAX_RAW_BYTES = 64 * 1024 * 1024;
const DEFAULT_BINDER_BYTES = 128 * 1024 * 1024;
const BINDER_LIMIT_VARIABLE = 'SCRIVENER_MAX_BINDER_BYTES';

/**
 * Largest .scrivx the server reads. Loading holds the binder as one string plus its parsed object
 * tree, so the default leaves room within Node's default heap; the ceiling is the string limit.
 */
export function binderByteLimit(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[BINDER_LIMIT_VARIABLE];
	if (raw === undefined || raw === '') return DEFAULT_BINDER_BYTES;
	const value = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : NaN;
	if (!Number.isSafeInteger(value) || value > bufferConstants.MAX_STRING_LENGTH)
		throw new Error(
			`${BINDER_LIMIT_VARIABLE} must be a positive integer of at most ${bufferConstants.MAX_STRING_LENGTH} bytes`
		);
	return value;
}

const mebibytes = (bytes: number): string => `${(bytes / 1048576).toFixed(1)} MiB`;
const MAX_CHECKSUM_BYTES = 4 * 1024 * 1024;
const MAX_EXPORT_BYTES = 32 * 1024 * 1024;
const MAX_EXPORT_RESULT_BYTES = 8 * 1024 * 1024;
const SAVED_READ_FLAGS =
	constants.O_RDONLY |
	(constants.O_NOFOLLOW ?? 0) |
	(constants.O_NONBLOCK ?? 0) |
	(constants.O_NOCTTY ?? 0);
const JOURNAL = 'mutations';
const CLAIMS = 'mutation-claims';
const PENDING = 'mutation-pending';
const activeClaims = new Set<string>();

export function documentRevision(raw: string | Buffer): string {
	return createHash('sha256').update(raw).digest('hex');
}

export interface MutationRecord {
	id: string;
	documentId: string;
	targetKind?: 'document' | 'binder' | 'snapshot';
	projectFile?: string;
	beforeRevision: string;
	afterRevision: string;
	beforeRaw: string;
	afterRaw: string;
	/**
	 * Binder records keep only revisions: recovery compares hashes and binder history lives in
	 * project backups, so the raw fields are empty. Older binder records carry inline content.
	 */
	rawOmitted?: true;
	beforeExists: boolean;
	state: 'prepared' | 'committed' | 'conflicted';
	snapshotId?: string;
	snapshot?: SnapshotEntry;
	snapshotRequest?: { title: string; date: string };
	createdAt: string;
	completedAt?: string;
	undoes?: string;
	creationDocuments?: CreationDocument[];
	creationSummary?: Array<{ documentId: string; revision: string }>;
	creationOutcome?: CreationOutcome;
	metadataFiles?: MetadataFileMutation[];
}

export interface MetadataFileUpdate {
	documentId: string;
	kind: 'synopsis' | 'notes';
	raw: string;
}

interface MetadataFileMutation {
	documentId: string;
	kind: MetadataFileUpdate['kind'];
	beforeRaw: string;
	afterRaw: string;
	beforeExists: boolean;
	beforeRevision: string;
	afterRevision: string;
}

export function validateMetadataUpdates(value: unknown): MetadataFileUpdate[] {
	if (!Array.isArray(value) || value.length > 2)
		throw new Error('Metadata requires at most two sidecars');
	const kinds = new Set<string>();
	return value.map((entry: unknown) => {
		const update = entry as Partial<MetadataFileUpdate> | null;
		if (
			!update ||
			typeof update.documentId !== 'string' ||
			!isValidScrivenerDocumentId(update.documentId) ||
			(update.kind !== 'synopsis' && update.kind !== 'notes') ||
			typeof update.raw !== 'string' ||
			Buffer.byteLength(update.raw) > MAX_RAW_BYTES ||
			kinds.has(update.kind) ||
			update.documentId !== value[0].documentId
		)
			throw new Error('Invalid metadata sidecar update');
		kinds.add(update.kind);
		return { documentId: update.documentId, kind: update.kind, raw: update.raw };
	});
}

export interface CreationDocument {
	documentId: string;
	raw: string;
}

export function validateCreationDocuments(value: unknown): CreationDocument[] {
	if (!Array.isArray(value) || value.length > 100)
		throw new Error('Compound creation supports at most 100 text documents');
	const identities = new Set<string>();
	let bytes = 0;
	return value.map((entry: unknown) => {
		const document = entry as Partial<CreationDocument> | null;
		if (
			!document ||
			typeof document.documentId !== 'string' ||
			!isValidScrivenerDocumentId(document.documentId) ||
			typeof document.raw !== 'string'
		)
			throw new Error('Invalid compound creation document');
		const identity = document.documentId.toLowerCase();
		if (identities.has(identity))
			throw new Error('Duplicate compound creation document identity');
		identities.add(identity);
		bytes += Buffer.byteLength(document.raw);
		if (bytes > MAX_RAW_BYTES) throw new Error('Compound creation content exceeds 64 MiB');
		return { documentId: document.documentId, raw: document.raw };
	});
}

export type CreationOutcome = 'prepared' | 'published' | 'rolled-back' | 'conflicted';

export interface CreationOperationSummary {
	id: string;
	projectFile: string;
	state: MutationRecord['state'];
	creationOutcome: CreationOutcome;
	creationSummary: Array<{ documentId: string; revision: string }>;
	createdAt: string;
	completedAt: string | null;
}

interface MutationTarget {
	documentId: string;
	targetKind: 'document' | 'binder' | 'snapshot';
	projectFile?: string;
}

interface OperationOwner {
	ownerPid: number;
	host: string;
	token: string;
}

interface MutationClaim extends OperationOwner {
	operationId: string;
}

/** Drop the project claim if this token still holds it; the in-process record always goes. */
function releaseClaim(store: PersistentStore, token: string): void {
	try {
		store.transaction(() => {
			if (store.get<MutationClaim>(CLAIMS, 'project')?.token === token)
				store.delete(CLAIMS, 'project');
		});
	} finally {
		activeClaims.delete(token);
	}
}

function assertOperationOwner(value: unknown): asserts value is OperationOwner {
	const owner = value as Partial<OperationOwner> | null;
	if (
		!owner ||
		!Number.isSafeInteger(owner.ownerPid) ||
		owner.ownerPid! <= 0 ||
		owner.ownerPid! > 2_147_483_647 ||
		typeof owner.host !== 'string' ||
		!owner.host.length ||
		owner.host.length > 255 ||
		typeof owner.token !== 'string' ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(owner.token)
	)
		throw new Error('Malformed operation ownership record; manual inspection is required');
}

export function operationOwnerState(
	owner: OperationOwner,
	activeTokens: ReadonlySet<string>
): 'alive' | 'dead' | 'unknown' {
	assertOperationOwner(owner);
	if (owner.host !== hostname()) return 'unknown';
	if (owner.ownerPid === process.pid) return activeTokens.has(owner.token) ? 'alive' : 'unknown';
	try {
		process.kill(owner.ownerPid, 0);
		return 'alive';
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown';
	}
}

export interface CommitOptions {
	expectedRevision?: string;
	operationId?: string;
	undoes?: string;
	snapshotTitle?: string;
}

export interface ExportPublicationRequest {
	operationId: string;
	requestHash: string;
	outputPath: string;
}

interface ExportPublicationRecord {
	id: string;
	targetKind: 'export';
	requestHash: string;
	projectFile: string;
	state: 'prepared' | 'committed' | 'conflicted';
	createdAt: string;
	completedAt?: string;
	artifact?: {
		bytes: number;
		sha256: string;
		base64: string;
		result: Record<string, unknown>;
	};
}

function isExportPublication(value: unknown): value is ExportPublicationRecord {
	return (
		!!value &&
		typeof value === 'object' &&
		(value as { targetKind?: unknown }).targetKind === 'export'
	);
}

export class MutationCoordinator {
	private store?: PersistentStore;
	private indexInitialized = false;
	private retention?: MutationRetention;
	private ownsStore: boolean;
	private readonly activeMutations = new Set<Promise<unknown>>();
	private closePromise?: Promise<void>;
	readonly projectPath: string;

	constructor(
		projectPath: string,
		store?: PersistentStore,
		private readonly readOnly = false,
		private readonly retentionLimits: MutationRetentionLimits = mutationRetentionLimits(),
		private readonly binderMaxBytes: number = binderByteLimit()
	) {
		this.projectPath = path.resolve(projectPath);
		this.store = store;
		this.ownsStore = !store;
	}

	assertWritable(): void {
		if (this.readOnly) throw new Error('Project was opened read-only');
	}

	private state(): PersistentStore {
		if (!this.store) {
			this.assertProjectPath(
				path.join(this.projectPath, '.scrivener-mcp', 'editorial.sqlite')
			);
			this.store = new PersistentStore(
				path.join(this.projectPath, '.scrivener-mcp', 'editorial.sqlite')
			);
			this.ownsStore = true;
		}
		if (!this.indexInitialized) {
			const store = this.store;
			store.transaction(() => {
				const version = store.get<number>('mutation-meta', 'pending-index-version');
				if (version === 1) return;
				if (version !== undefined)
					throw new Error('Unsupported mutation pending-index version');
				let after: string | undefined;
				do {
					const page = store.pageEntries(JOURNAL, { after, limit: 100 });
					for (const entry of page.items) {
						const value = store.get<MutationRecord | ExportPublicationRecord>(
							JOURNAL,
							entry.id
						);
						if (
							!value ||
							typeof value !== 'object' ||
							value.id !== entry.id ||
							!['prepared', 'committed', 'conflicted'].includes(value.state)
						)
							throw new Error('Malformed mutation journal record');
						if (value.state === 'prepared') {
							const record = isExportPublication(value)
								? this.exportPublication(value)
								: this.mutation(value);
							store.put(PENDING, record.id, { id: record.id });
						}
					}
					after = page.nextCursor ?? undefined;
				} while (after !== undefined);
				store.put('mutation-meta', 'pending-index-version', 1);
			});
			this.indexInitialized = true;
		}
		if (!this.retention) {
			const retention = new MutationRetention(
				this.store,
				this.retentionLimits,
				(id, bytes) => {
					const value = this.store!.get<unknown>(JOURNAL, id);
					const record = isExportPublication(value)
						? this.exportPublication(value)
						: this.mutation(value);
					if (record.id !== id)
						throw new Error('Mutation journal identity does not match its key');
					return this.retentionSize(record, bytes);
				}
			);
			retention.initialize();
			this.retention = retention;
		}
		return this.store;
	}

	private retentionSize(
		record: MutationRecord | ExportPublicationRecord,
		serializedBytes = Buffer.byteLength(JSON.stringify(record))
	): { bytes: number; undoBytes?: number } {
		const bytes =
			(isExportPublication(record) && !record.artifact
				? Math.ceil(MAX_EXPORT_BYTES / 3) * 4 + MAX_EXPORT_RESULT_BYTES + serializedBytes
				: serializedBytes) + MUTATION_METADATA_RESERVE;
		const undoBytes =
			!isExportPublication(record) &&
			(record.targetKind ?? 'document') === 'document' &&
			record.beforeExists
				? bytes + MUTATION_METADATA_RESERVE
				: undefined;
		return { bytes, undoBytes };
	}

	private reserveMutation(record: MutationRecord): void {
		const { bytes, undoBytes } = this.retentionSize(record);
		const original = record.undoes ? this.get(record.undoes) : undefined;
		const inverse =
			original?.state === 'committed' &&
			original.beforeExists &&
			(original.targetKind ?? 'document') === 'document' &&
			record.targetKind === 'document' &&
			original.documentId === record.documentId &&
			record.beforeExists &&
			original.beforeRevision === record.afterRevision &&
			original.afterRevision === record.beforeRevision;
		this.retention!.reserve(record.id, bytes, undoBytes, inverse ? original.id : undefined);
	}

	assertProjectPath(target: string): void {
		const root = realpathSync(this.projectPath);
		const relative = path.relative(this.projectPath, target);
		if (relative.startsWith('..') || path.isAbsolute(relative))
			throw new Error('Path leaves the project');
		let current = root;
		for (const component of relative.split(path.sep)) {
			current = path.join(current, component);
			try {
				if (lstatSync(current).isSymbolicLink())
					throw new Error('Refusing a symlink in a project mutation path');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
		}
	}

	private documentPath(documentId: string): string {
		if (typeof documentId !== 'string' || !isValidScrivenerDocumentId(documentId))
			throw new Error('Invalid document ID');
		const target = getDocumentPath(this.projectPath, documentId);
		this.assertProjectPath(target);
		return target;
	}

	private projectFilePath(filePath: string): string {
		if (typeof filePath !== 'string' || filePath.includes('\0'))
			throw new Error('Invalid binder file path');
		const target = path.resolve(filePath);
		const parent = path.dirname(target);
		if (
			(process.platform === 'win32'
				? parent.toLowerCase() !== this.projectPath.toLowerCase()
				: parent !== this.projectPath) ||
			path.extname(target).toLowerCase() !== '.scrivx'
		)
			throw new Error('Binder file must be a .scrivx file directly inside the project');
		this.assertProjectPath(target);
		return target;
	}

	private targetPath(target: MutationTarget): string {
		return target.targetKind === 'binder'
			? this.projectFilePath(path.join(this.projectPath, target.projectFile ?? ''))
			: this.documentPath(target.documentId);
	}

	private metadataPath(file: Pick<MetadataFileUpdate, 'documentId' | 'kind'>): string {
		const target =
			file.kind === 'synopsis'
				? getSynopsisPath(this.projectPath, file.documentId)
				: getNotesPath(this.projectPath, file.documentId);
		this.assertProjectPath(target);
		return target;
	}

	private savedLimit(target: string): number {
		return path.extname(target).toLowerCase() === '.scrivx'
			? this.binderMaxBytes
			: MAX_RAW_BYTES;
	}

	private async readSavedBytes(
		target: string,
		maximum = this.savedLimit(target)
	): Promise<{ bytes: Buffer; exists: boolean; revision: string }> {
		try {
			const handle = await fs.open(target, SAVED_READ_FLAGS);
			try {
				const stat = await handle.stat();
				if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 0)
					throw new Error('Saved content is not a supported regular file');
				if (stat.size > maximum)
					throw new Error(
						`${path.basename(target)} is ${mebibytes(stat.size)} (${stat.size} bytes); the limit is ${mebibytes(maximum)} (${maximum} bytes).${
							path.extname(target).toLowerCase() === '.scrivx' &&
							maximum === this.binderMaxBytes
								? ` Set ${BINDER_LIMIT_VARIABLE} to raise it; a binder needs roughly 25 times its size in memory to open.`
								: ''
						}`
					);
				if (process.platform === 'win32' || !constants.O_NOFOLLOW) {
					// Windows lacks atomic no-follow and may omit path volume IDs; compare descriptor identities.
					const verification = await fs.open(target, SAVED_READ_FLAGS);
					try {
						this.assertProjectPath(target);
						const [originalIdentity, currentIdentity, entry] = await Promise.all([
							handle.stat({ bigint: true }),
							verification.stat({ bigint: true }),
							fs.lstat(target, { bigint: true }),
						]);
						if (
							entry.isSymbolicLink() ||
							!entry.isFile() ||
							!currentIdentity.isFile() ||
							originalIdentity.dev !== currentIdentity.dev ||
							originalIdentity.ino !== currentIdentity.ino ||
							entry.ino !== currentIdentity.ino
						)
							throw new Error('Saved content changed while opening; retry');
					} finally {
						await verification.close();
					}
				}
				const buffer = Buffer.alloc(stat.size + 1);
				let count = 0;
				while (count < buffer.length) {
					const read = await handle.read(buffer, count, buffer.length - count, count);
					if (!read.bytesRead) break;
					count += read.bytesRead;
				}
				const final = await handle.stat();
				if (
					count !== stat.size ||
					final.size !== stat.size ||
					final.mtimeMs !== stat.mtimeMs
				)
					throw new Error('Saved content changed during the read; retry');
				const bytes = buffer.subarray(0, count);
				return { bytes, exists: true, revision: documentRevision(bytes) };
			} finally {
				await handle.close();
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT')
				return { bytes: Buffer.alloc(0), exists: false, revision: documentRevision('') };
			throw error;
		}
	}

	private async readSaved(
		target: string,
		maximum = this.savedLimit(target)
	): Promise<{ raw: string; exists: boolean; revision: string }> {
		const saved = await this.readSavedBytes(target, maximum);
		const raw = saved.bytes.toString('utf8');
		if (!Buffer.from(raw).equals(saved.bytes))
			throw new Error('Saved content is not valid UTF-8');
		return { raw, exists: saved.exists, revision: saved.revision };
	}

	async readRaw(documentId: string): Promise<{ raw: string; exists: boolean; revision: string }> {
		return this.readSaved(this.documentPath(documentId));
	}

	async readProjectFile(
		filePath: string
	): Promise<{ raw: string; exists: boolean; revision: string }> {
		return this.readSaved(this.projectFilePath(filePath));
	}

	async readProjectArtifact(
		filePath: string
	): Promise<{ raw: string; exists: boolean; revision: string }> {
		const target = path.resolve(filePath);
		this.assertProjectPath(target);
		return this.readSaved(target);
	}

	private claim(): MutationClaim | undefined {
		const value = this.state().get<unknown>(CLAIMS, 'project');
		if (value === undefined) return undefined;
		assertOperationOwner(value);
		const claim = value as Partial<MutationClaim>;
		if (
			typeof claim.operationId !== 'string' ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(claim.operationId)
		)
			throw new Error(
				'Malformed manuscript operation ownership record; manual inspection is required'
			);
		return claim as MutationClaim;
	}

	private mutation(value: unknown): MutationRecord {
		if (!value || typeof value !== 'object')
			throw new Error('Malformed mutation journal record');
		const record = value as Partial<MutationRecord>;
		if (
			typeof record.id !== 'string' ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(record.id) ||
			typeof record.documentId !== 'string' ||
			typeof record.beforeRaw !== 'string' ||
			typeof record.afterRaw !== 'string' ||
			(record.rawOmitted !== undefined && record.rawOmitted !== true) ||
			(record.rawOmitted
				? record.targetKind !== 'binder' ||
					record.beforeRaw !== '' ||
					record.afterRaw !== '' ||
					typeof record.beforeRevision !== 'string' ||
					!/^[a-f0-9]{64}$/.test(record.beforeRevision) ||
					typeof record.afterRevision !== 'string' ||
					!/^[a-f0-9]{64}$/.test(record.afterRevision) ||
					(record.beforeExists === false &&
						record.beforeRevision !== documentRevision(''))
				: Buffer.byteLength(record.beforeRaw) > MAX_RAW_BYTES ||
					Buffer.byteLength(record.afterRaw) > MAX_RAW_BYTES ||
					record.beforeRevision !== documentRevision(record.beforeRaw) ||
					record.afterRevision !== documentRevision(record.afterRaw)) ||
			typeof record.beforeExists !== 'boolean' ||
			(!record.beforeExists && record.beforeRaw !== '') ||
			!['prepared', 'committed', 'conflicted'].includes(record.state ?? '') ||
			(record.targetKind !== undefined &&
				record.targetKind !== 'document' &&
				record.targetKind !== 'binder' &&
				record.targetKind !== 'snapshot')
		)
			throw new Error('Malformed mutation journal record');
		if (record.targetKind === 'binder') {
			if (
				typeof record.projectFile !== 'string' ||
				path.basename(record.projectFile) !== record.projectFile ||
				path.extname(record.projectFile).toLowerCase() !== '.scrivx'
			)
				throw new Error('Malformed binder mutation target');
		} else if (!isValidScrivenerDocumentId(record.documentId))
			throw new Error('Malformed document mutation target');
		if (
			record.snapshot &&
			(record.snapshot.documentId !== record.documentId ||
				record.snapshot.snapshotId !== record.snapshotId)
		)
			throw new Error('Snapshot plan does not match its mutation journal');
		if (record.creationDocuments !== undefined) {
			const documents = validateCreationDocuments(record.creationDocuments);
			if (
				record.targetKind !== 'binder' ||
				!record.beforeExists ||
				!Array.isArray(record.creationSummary) ||
				record.creationSummary.length !== documents.length ||
				!documents.every(
					(document, index) =>
						record.creationSummary![index]?.documentId === document.documentId &&
						record.creationSummary![index]?.revision === documentRevision(document.raw)
				) ||
				!(record.state === 'prepared'
					? record.creationOutcome === 'prepared'
					: record.state === 'committed'
						? record.creationOutcome === 'published'
						: record.creationOutcome === 'rolled-back' ||
							record.creationOutcome === 'conflicted')
			)
				throw new Error('Malformed compound document creation journal');
		} else if (record.creationSummary !== undefined || record.creationOutcome !== undefined)
			throw new Error('Creation metadata is missing its document plan');
		if (record.metadataFiles !== undefined) {
			if (
				record.targetKind !== 'binder' ||
				!record.beforeExists ||
				record.creationDocuments ||
				!Array.isArray(record.metadataFiles)
			)
				throw new Error('Malformed compound metadata journal');
			validateMetadataUpdates(
				record.metadataFiles.map((file) => ({ ...file, raw: file?.afterRaw }))
			);
			for (const file of record.metadataFiles) {
				if (
					typeof file.beforeRaw !== 'string' ||
					Buffer.byteLength(file.beforeRaw) > MAX_RAW_BYTES ||
					typeof file.beforeExists !== 'boolean' ||
					(!file.beforeExists && file.beforeRaw !== '') ||
					file.beforeRevision !== documentRevision(file.beforeRaw) ||
					file.afterRevision !== documentRevision(file.afterRaw)
				)
					throw new Error('Malformed compound metadata revisions');
			}
		}
		return record as MutationRecord;
	}

	listCreations(options: StorePageOptions = {}): StorePage<CreationOperationSummary> {
		return this.state().page<CreationOperationSummary>(
			JOURNAL,
			options,
			[
				'id',
				'projectFile',
				'state',
				'creationOutcome',
				'creationSummary',
				'createdAt',
				'completedAt',
			],
			{
				field: 'creationOutcome',
				values: ['prepared', 'published', 'rolled-back', 'conflicted'],
			}
		);
	}

	get(operationId: string): MutationRecord | undefined {
		const value = this.state().get<unknown>(JOURNAL, operationId);
		if (value === undefined) return undefined;
		const record = this.mutation(value);
		if (record.id !== operationId)
			throw new Error('Mutation journal key does not match its operation ID');
		return record;
	}

	recover(): Promise<MutationRecord[]> {
		return this.trackMutation(this.recoverPending());
	}

	private trackMutation<T>(mutation: Promise<T>): Promise<T> {
		const tracked = mutation.finally(() => this.activeMutations.delete(tracked));
		this.activeMutations.add(tracked);
		return tracked;
	}

	private async recoverPending(): Promise<MutationRecord[]> {
		if (!this.store) {
			const location = path.join(this.projectPath, '.scrivener-mcp', 'editorial.sqlite');
			this.assertProjectPath(location);
			try {
				await fs.lstat(location);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
				throw error;
			}
		}
		const store = this.state();
		if (this.readOnly) {
			if (this.claim() || store.count(PENDING))
				throw new Error(
					'Read-only project has pending mutations; reopen writable to recover'
				);
			return [];
		}
		const recovered: MutationRecord[] = [];
		const visited = new Set<string>();
		let pending: string[] = [];
		while (true) {
			const claim = this.claim();
			if (claim) {
				const alive = operationOwnerState(claim, activeClaims);
				if (alive !== 'dead')
					throw new Error(
						alive === 'alive'
							? 'Another manuscript operation is active; retry after it completes'
							: 'Manuscript operation ownership is ambiguous; inspect the original server before recovery'
					);
			}
			if (!claim) {
				while (pending.length && visited.has(pending[pending.length - 1])) pending.pop();
				if (!pending.length)
					pending = store
						.list<{ id: string }>(PENDING)
						.map((record) => record.id)
						.filter((id) => !visited.has(id));
			}
			const operationId = claim?.operationId ?? pending.pop();
			if (!operationId) return recovered;
			visited.add(operationId);
			const token = randomUUID();
			store.transaction(() => {
				const current = this.claim();
				if (current?.token !== claim?.token)
					throw new Error('Recovery ownership changed; retry');
				store.put<MutationClaim>(CLAIMS, 'project', {
					operationId,
					ownerPid: process.pid,
					host: hostname(),
					token,
				});
				activeClaims.add(token);
			});
			try {
				const value = store.get<unknown>(JOURNAL, operationId);
				if (isExportPublication(value)) {
					const publication = this.exportPublication(value);
					if (publication.id !== operationId)
						throw new Error('Export journal key does not match its operation ID');
					await this.recoverExportPublication(publication);
					continue;
				}
				const record = this.get(operationId);
				if (!record)
					throw new Error('Mutation journal is missing for an interrupted operation');
				if (record.state === 'prepared' && record.metadataFiles) {
					await this.recoverMetadata(record);
					recovered.push(record);
					continue;
				}
				if (record.state === 'prepared' && record.creationDocuments) {
					await this.recoverCreation(record);
					recovered.push(record);
					continue;
				}
				if (record.state === 'prepared') {
					const current = await this.readSaved(
						this.targetPath({
							documentId: record.documentId,
							targetKind: record.targetKind ?? 'document',
							projectFile: record.projectFile,
						})
					);
					if (
						current.exists &&
						(current.revision === record.beforeRevision ||
							current.revision === record.afterRevision)
					)
						await this.ensureSnapshot(record);
					if (current.revision === record.afterRevision && current.exists) {
						if ((record.targetKind ?? 'document') === 'document')
							await this.syncChecksums([
								{ documentId: record.documentId, raw: record.afterRaw },
							]);
						record.state = 'committed';
						record.completedAt = new Date().toISOString();
					} else if (
						current.revision !== record.beforeRevision ||
						current.exists !== record.beforeExists
					) {
						record.state = 'conflicted';
					}
					store.transaction(() => {
						store.put(JOURNAL, record.id, record);
						if (record.state !== 'prepared') store.delete(PENDING, record.id);
					});
				} else store.delete(PENDING, record.id);
				recovered.push(record);
			} finally {
				releaseClaim(store, token);
			}
		}
	}

	private checkpointCreation(record: MutationRecord): void {
		const store = this.state();
		store.transaction(() => {
			store.put(JOURNAL, record.id, record);
			if (record.state !== 'prepared') store.delete(PENDING, record.id);
		});
	}

	private async recoverMetadata(record: MutationRecord): Promise<void> {
		if (!record.metadataFiles || !record.projectFile)
			throw new Error('Metadata recovery plan is missing');
		const binder = await this.readProjectFile(path.join(this.projectPath, record.projectFile));
		const files = [];
		for (const file of record.metadataFiles)
			files.push({ file, saved: await this.readSaved(this.metadataPath(file)) });
		if (
			binder.exists &&
			binder.revision === record.afterRevision &&
			files.every(({ file, saved }) => saved.exists && saved.revision === file.afterRevision)
		) {
			record.state = 'committed';
		} else if (binder.exists && binder.revision === record.beforeRevision) {
			for (const { file } of files) {
				const target = this.metadataPath(file);
				const saved = await this.readSaved(target);
				if (saved.revision === file.beforeRevision && saved.exists === file.beforeExists)
					continue;
				if (!saved.exists || saved.revision !== file.afterRevision) continue;
				this.assertProjectPath(target);
				if (file.beforeExists) await safeWriteFile(target, file.beforeRaw);
				else {
					await fs.unlink(target);
					await this.syncDirectory(path.dirname(target));
				}
			}
			record.state = 'conflicted';
		} else record.state = 'conflicted';
		record.completedAt = new Date().toISOString();
		this.checkpointCreation(record);
	}

	private async assertMetadataRevisions(
		files: MetadataFileMutation[],
		after = false
	): Promise<void> {
		for (const file of files) {
			const saved = await this.readSaved(this.metadataPath(file));
			if (
				saved.exists !== (after || file.beforeExists) ||
				saved.revision !== (after ? file.afterRevision : file.beforeRevision)
			)
				throw new Error('Metadata sidecar revision changed; refresh before retrying');
		}
	}

	private async recoverCreation(
		record: MutationRecord,
		published?: ReadonlySet<string>
	): Promise<void> {
		if (!record.creationDocuments || !record.projectFile)
			throw new Error('Compound creation is missing its durable plan');
		const binder = await this.readSaved(
			this.targetPath({
				documentId: record.documentId,
				targetKind: 'binder',
				projectFile: record.projectFile,
			})
		);
		if (binder.exists && binder.revision === record.afterRevision) {
			let complete = true;
			for (const document of record.creationDocuments) {
				const saved = await this.readRaw(document.documentId);
				if (!saved.exists || saved.revision !== documentRevision(document.raw))
					complete = false;
			}
			if (complete) {
				await this.syncChecksums(record.creationDocuments);
				record.state = 'committed';
				record.creationOutcome = 'published';
			} else {
				record.state = 'conflicted';
				record.creationOutcome = 'conflicted';
			}
		} else if (binder.exists && binder.revision === record.beforeRevision) {
			let conflict = false;
			for (const document of record.creationDocuments) {
				const target = this.documentPath(document.documentId);
				const saved = await this.readSaved(target);
				if (!saved.exists) continue;
				if (
					saved.revision !== documentRevision(document.raw) ||
					(published && !published.has(document.documentId))
				) {
					conflict = true;
					continue;
				}
				this.assertProjectPath(target);
				const current = await this.readSaved(target);
				if (!current.exists) continue;
				if (current.revision !== saved.revision) {
					conflict = true;
					continue;
				}
				await fs.unlink(target);
				await this.syncDirectory(path.dirname(target));
			}
			record.state = 'conflicted';
			record.creationOutcome = conflict ? 'conflicted' : 'rolled-back';
		} else {
			record.state = 'conflicted';
			record.creationOutcome = 'conflicted';
		}
		record.completedAt = new Date().toISOString();
		this.checkpointCreation(record);
	}

	private exportPath(filePath: string): string {
		if (
			typeof filePath !== 'string' ||
			filePath.includes('\0') ||
			filePath.length > 4096 ||
			!path.isAbsolute(filePath)
		)
			throw new Error('Export publication requires an absolute path');
		const target = path.resolve(filePath);
		const directory = path.join(this.projectPath, '.scrivener-mcp', 'exports');
		let relative = path.relative(directory, target);
		if (path.dirname(relative) !== '.')
			relative = path.relative(
				path.join(realpathSync.native(this.projectPath), '.scrivener-mcp', 'exports'),
				target
			);
		if (
			path.dirname(relative) !== '.' ||
			!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.(docx|epub|pdf)$/i.test(relative) ||
			/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(relative)
		)
			throw new Error(
				'Workflow exports require a safe filename directly inside .scrivener-mcp/exports'
			);
		return path.join(directory, relative);
	}

	private exportPublication(value: unknown): ExportPublicationRecord {
		if (!isExportPublication(value)) throw new Error('Malformed export publication journal');
		const record = value;
		if (
			typeof record.id !== 'string' ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(record.id) ||
			typeof record.requestHash !== 'string' ||
			!/^[a-f0-9]{64}$/.test(record.requestHash) ||
			typeof record.projectFile !== 'string' ||
			record.projectFile.length > 4096 ||
			!record.projectFile.startsWith('.scrivener-mcp/exports/') ||
			/[\\/]/.test(record.projectFile.slice('.scrivener-mcp/exports/'.length)) ||
			!['prepared', 'committed', 'conflicted'].includes(record.state) ||
			typeof record.createdAt !== 'string' ||
			record.createdAt.length > 64 ||
			!Number.isFinite(Date.parse(record.createdAt))
		)
			throw new Error('Malformed export publication journal');
		this.exportPath(path.join(this.projectPath, ...record.projectFile.split('/')));
		if (record.state === 'committed' && !record.artifact)
			throw new Error('Committed export publication has no prepared artifact');
		if (record.artifact) {
			const artifact = record.artifact;
			if (
				!Number.isSafeInteger(artifact.bytes) ||
				artifact.bytes < 1 ||
				artifact.bytes > MAX_EXPORT_BYTES ||
				typeof artifact.sha256 !== 'string' ||
				!/^[a-f0-9]{64}$/.test(artifact.sha256) ||
				typeof artifact.base64 !== 'string' ||
				artifact.base64.length > Math.ceil(MAX_EXPORT_BYTES / 3) * 4 ||
				!artifact.result ||
				typeof artifact.result !== 'object' ||
				Array.isArray(artifact.result) ||
				Buffer.byteLength(JSON.stringify(artifact.result)) > MAX_EXPORT_RESULT_BYTES
			)
				throw new Error('Malformed prepared export artifact');
			const bytes = Buffer.from(artifact.base64, 'base64');
			if (
				bytes.length !== artifact.bytes ||
				bytes.toString('base64') !== artifact.base64 ||
				documentRevision(bytes) !== artifact.sha256
			)
				throw new Error('Prepared export artifact failed its integrity check');
		}
		return record;
	}

	private async readExport(record: ExportPublicationRecord) {
		const target = this.exportPath(
			path.join(this.projectPath, ...record.projectFile.split('/'))
		);
		this.assertProjectPath(target);
		const saved = await this.readSavedBytes(target, MAX_EXPORT_BYTES);
		this.assertProjectPath(target);
		return saved;
	}

	private checkpointExport(record: ExportPublicationRecord): void {
		this.state().transaction(() => {
			this.state().put(JOURNAL, record.id, record);
			if (record.state !== 'prepared') this.state().delete(PENDING, record.id);
		});
	}

	private async recoverExportPublication(record: ExportPublicationRecord): Promise<void> {
		if (record.state !== 'prepared') {
			this.state().delete(PENDING, record.id);
			return;
		}
		const current = await this.readExport(record);
		if (!current.exists) return;
		if (
			record.artifact &&
			current.revision === record.artifact.sha256 &&
			current.bytes.length === record.artifact.bytes
		) {
			record.state = 'committed';
			record.completedAt = new Date().toISOString();
		} else record.state = 'conflicted';
		this.checkpointExport(record);
	}

	publishExport(
		request: ExportPublicationRequest,
		prepare: () => Promise<{ buffer: Buffer; result: Record<string, unknown> }>
	): Promise<Record<string, unknown>> {
		return this.trackMutation(this.publishExportData(request, prepare));
	}

	private async publishExportData(
		request: ExportPublicationRequest,
		prepare: () => Promise<{ buffer: Buffer; result: Record<string, unknown> }>
	): Promise<Record<string, unknown>> {
		request = { ...request };
		if (
			!request ||
			typeof request.operationId !== 'string' ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(request.operationId) ||
			typeof request.requestHash !== 'string' ||
			!/^[a-f0-9]{64}$/.test(request.requestHash)
		)
			throw new Error('Export publication requires bounded operation and request identities');
		const target = this.exportPath(request.outputPath);
		this.assertProjectPath(target);
		await this.recover();
		const store = this.state();
		const token = randomUUID();
		const record = store.transaction(() => {
			if (this.claim())
				throw new Error('Another manuscript operation acquired the project; retry');
			const previous = store.get<unknown>(JOURNAL, request.operationId);
			const prior = previous === undefined ? undefined : this.exportPublication(previous);
			const projectFile = `.scrivener-mcp/exports/${path.basename(target)}`;
			if (
				prior &&
				(prior.id !== request.operationId ||
					prior.requestHash !== request.requestHash ||
					prior.projectFile !== projectFile)
			)
				throw new Error('Export operation ID was already used for a different request');
			if (prior?.state === 'conflicted')
				throw new Error(
					'Export publication conflicts with an existing or changed artifact; start a new workflow'
				);
			if (prior?.state === 'committed') return prior;
			const next: ExportPublicationRecord = prior ?? {
				id: request.operationId,
				targetKind: 'export',
				requestHash: request.requestHash,
				projectFile,
				state: 'prepared',
				createdAt: new Date().toISOString(),
			};
			if (!prior) this.retention!.reserve(next.id, this.retentionSize(next).bytes);
			store.put(JOURNAL, next.id, next);
			store.put(PENDING, next.id, { id: next.id });
			store.put<MutationClaim>(CLAIMS, 'project', {
				operationId: next.id,
				ownerPid: process.pid,
				host: hostname(),
				token,
			});
			return next;
		});
		if (record.state === 'committed') return this.exportResult(record);
		activeClaims.add(token);
		try {
			if (!record.artifact) {
				if ((await this.readExport(record)).exists) {
					record.state = 'conflicted';
					this.checkpointExport(record);
					throw new Error('Export destination already exists; it was not overwritten');
				}
				const prepared = await prepare();
				if (
					!Buffer.isBuffer(prepared.buffer) ||
					prepared.buffer.length < 1 ||
					prepared.buffer.length > MAX_EXPORT_BYTES
				)
					throw new Error('Workflow export artifact must contain 1 through 32 MiB');
				const json = JSON.stringify(prepared.result);
				if (
					!prepared.result ||
					typeof prepared.result !== 'object' ||
					Array.isArray(prepared.result) ||
					!json ||
					Buffer.byteLength(json) > MAX_EXPORT_RESULT_BYTES
				)
					throw new Error('Workflow export result exceeds its 8 MiB metadata limit');
				record.artifact = {
					bytes: prepared.buffer.length,
					sha256: documentRevision(prepared.buffer),
					base64: prepared.buffer.toString('base64'),
					result: JSON.parse(json) as Record<string, unknown>,
				};
				store.transaction(() => {
					if (this.claim()?.token !== token)
						throw new Error('Export publication ownership changed');
					store.put(JOURNAL, record.id, record);
				});
			}
			await this.writeExportArtifact(record);
			record.state = 'committed';
			record.completedAt = new Date().toISOString();
			this.checkpointExport(record);
			return await this.exportResult(record);
		} catch (error) {
			const persisted = store.get<ExportPublicationRecord>(JOURNAL, record.id);
			if (persisted?.state === 'prepared' && !persisted.artifact)
				store.transaction(() => {
					if (this.claim()?.token !== token)
						throw new Error('Export publication ownership changed during abort');
					this.retention!.release(record.id);
					store.delete(JOURNAL, record.id);
					store.delete(PENDING, record.id);
					store.delete(CLAIMS, 'project');
				});
			throw error;
		} finally {
			releaseClaim(store, token);
		}
	}

	private async writeExportArtifact(record: ExportPublicationRecord): Promise<void> {
		if (!record.artifact) throw new Error('Export publication has no prepared artifact');
		const current = await this.readExport(record);
		if (current.exists) {
			if (
				current.revision === record.artifact.sha256 &&
				current.bytes.length === record.artifact.bytes
			)
				return;
			record.state = 'conflicted';
			this.checkpointExport(record);
			throw new Error('Export destination changed; it was not overwritten');
		}
		const target = this.exportPath(
			path.join(this.projectPath, ...record.projectFile.split('/'))
		);
		try {
			await this.publishNewFile(target, Buffer.from(record.artifact.base64, 'base64'));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		}
		const published = await this.readExport(record);
		if (
			!published.exists ||
			published.revision !== record.artifact.sha256 ||
			published.bytes.length !== record.artifact.bytes
		) {
			record.state = 'conflicted';
			this.checkpointExport(record);
			throw new Error(
				'Published export conflicts with the prepared artifact; it was not overwritten'
			);
		}
	}

	private async publishNewFile(target: string, bytes: Buffer): Promise<void> {
		if (!Buffer.isBuffer(bytes) || bytes.length > MAX_RAW_BYTES)
			throw new Error('New saved content exceeds its publication size limit');
		const parent = path.dirname(target);
		this.assertProjectPath(target);
		await fs.mkdir(parent, { recursive: true, mode: 0o700 });
		this.assertProjectPath(target);
		const staging = await fs.mkdtemp(path.join(parent, '.mutation-publication-'));
		try {
			const temporary = path.join(staging, 'artifact');
			const handle = await fs.open(temporary, 'wx', 0o600);
			try {
				await handle.writeFile(bytes);
				await handle.sync();
			} finally {
				await handle.close();
			}
			this.assertProjectPath(target);
			await fs.link(temporary, target);
			await this.syncDirectory(parent);
		} finally {
			await fs.rm(staging, { recursive: true, force: true });
		}
	}

	private async syncDirectory(directory: string): Promise<void> {
		try {
			const handle = await fs.open(directory, SAVED_READ_FLAGS);
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
		} catch (error) {
			if (!isUnsupportedDirectorySyncError(error)) throw error;
		}
	}

	private async exportResult(record: ExportPublicationRecord): Promise<Record<string, unknown>> {
		if (!record.artifact || record.state !== 'committed')
			throw new Error('Export receipt is incomplete');
		const current = await this.readExport(record);
		if (
			!current.exists ||
			current.revision !== record.artifact.sha256 ||
			current.bytes.length !== record.artifact.bytes
		)
			throw new Error('Published export changed or disappeared; start a new workflow');
		const result = JSON.parse(JSON.stringify(record.artifact.result)) as Record<
			string,
			unknown
		>;
		return {
			...result,
			path: this.exportPath(path.join(this.projectPath, ...record.projectFile.split('/'))),
			bytes: record.artifact.bytes,
			receipt: {
				operationId: record.id,
				requestHash: record.requestHash,
				sha256: record.artifact.sha256,
			},
		};
	}

	private async ensureSnapshot(record: MutationRecord): Promise<void> {
		if (record.targetKind === 'binder' || !record.beforeExists) return;
		if (!record.snapshot && record.snapshotId) return;
		this.assertProjectPath(
			path.join(this.projectPath, 'Snapshots', `${record.documentId}.snapshots`, 'index.xml')
		);
		if (!record.snapshot) {
			const request = record.snapshotRequest ?? {
				title: 'Before reviewed edit',
				date: record.createdAt,
			};
			record.snapshot = await planSnapshot(
				this.projectPath,
				record.documentId,
				request.title,
				new Date(request.date)
			);
			record.snapshotId = record.snapshot.snapshotId;
			this.state().put(JOURNAL, record.id, record);
		}
		this.assertProjectPath(
			path.join(
				this.projectPath,
				'Snapshots',
				`${record.documentId}.snapshots`,
				`${record.snapshot.snapshotId}.rtf`
			)
		);
		await writePlannedSnapshot(this.projectPath, record.snapshot, record.beforeRaw);
	}

	snapshot(documentId: string, title: string, date: Date): Promise<SnapshotEntry> {
		return this.trackMutation(this.createSnapshot(documentId, title, date));
	}

	private async createSnapshot(
		documentId: string,
		title: string,
		date: Date
	): Promise<SnapshotEntry> {
		if (
			typeof title !== 'string' ||
			title.length > 512 ||
			!(date instanceof Date) ||
			!Number.isFinite(date.getTime())
		)
			throw new Error('Invalid snapshot title or date');
		const before = await this.readRaw(documentId);
		if (!before.exists) throw new Error('Document has no saved content to snapshot');
		const record = await this.commitTarget(
			{ documentId, targetKind: 'snapshot' },
			before.raw,
			{ expectedRevision: before.revision, snapshotTitle: title },
			date
		);
		if (!record.snapshot)
			throw new Error('Snapshot metadata is missing from the completed operation');
		return record.snapshot;
	}

	async commit(
		documentId: string,
		afterRaw: string,
		options: CommitOptions = {}
	): Promise<MutationRecord> {
		return this.commitTarget({ documentId, targetKind: 'document' }, afterRaw, options);
	}

	async commitProjectFile(
		filePath: string,
		afterRaw: string,
		options: CommitOptions & { expectedRevision: string }
	): Promise<MutationRecord> {
		return this.commitTarget(
			this.binderTarget(filePath, options?.expectedRevision),
			afterRaw,
			options
		);
	}

	async commitProjectCreation(
		filePath: string,
		afterRaw: string,
		options: CommitOptions & {
			expectedRevision: string;
			documents: readonly CreationDocument[];
		}
	): Promise<MutationRecord> {
		const target = this.binderTarget(filePath, options?.expectedRevision);
		const documents = validateCreationDocuments(options?.documents);
		return this.commitTarget(target, afterRaw, options, new Date(), documents);
	}

	async commitProjectMetadata(
		filePath: string,
		afterRaw: string,
		options: CommitOptions & { expectedRevision: string; files: readonly MetadataFileUpdate[] }
	): Promise<MutationRecord> {
		return this.commitTarget(
			this.binderTarget(filePath, options.expectedRevision),
			afterRaw,
			options,
			new Date(),
			undefined,
			validateMetadataUpdates(options.files)
		);
	}

	private binderTarget(filePath: string, expectedRevision: unknown): MutationTarget {
		if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision))
			throw new Error('A valid expected binder revision is required');
		const target = this.projectFilePath(filePath);
		return {
			documentId: path.basename(target),
			targetKind: 'binder',
			projectFile: path.basename(target),
		};
	}

	private commitTarget(
		targetInfo: MutationTarget,
		afterRaw: string,
		options: CommitOptions,
		snapshotDate = new Date(),
		creationDocuments?: CreationDocument[],
		metadataUpdates?: MetadataFileUpdate[]
	): Promise<MutationRecord> {
		return this.trackMutation(
			this.commitToTarget(
				targetInfo,
				afterRaw,
				options,
				snapshotDate,
				creationDocuments,
				metadataUpdates
			)
		);
	}

	private async commitToTarget(
		targetInfo: MutationTarget,
		afterRaw: string,
		options: CommitOptions,
		snapshotDate = new Date(),
		creationDocuments?: CreationDocument[],
		metadataUpdates?: MetadataFileUpdate[]
	): Promise<MutationRecord> {
		this.assertWritable();
		const documentId = targetInfo.documentId;
		if (typeof afterRaw !== 'string') throw new Error('Invalid saved content size');
		const afterBytes = Buffer.byteLength(afterRaw);
		const limit = targetInfo.targetKind === 'binder' ? this.binderMaxBytes : MAX_RAW_BYTES;
		if (afterBytes > limit)
			throw new Error(
				`Saved content is ${mebibytes(afterBytes)} (${afterBytes} bytes); the limit is ${mebibytes(limit)} (${limit} bytes)`
			);
		if (
			options.snapshotTitle !== undefined &&
			(typeof options.snapshotTitle !== 'string' || options.snapshotTitle.length > 512)
		)
			throw new Error('Snapshot title must contain at most 512 characters');
		if (
			options.undoes !== undefined &&
			(typeof options.undoes !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(options.undoes))
		)
			throw new Error('Invalid undo operation ID');
		if (
			options.expectedRevision !== undefined &&
			!/^[a-f0-9]{64}$/.test(options.expectedRevision)
		)
			throw new Error('Invalid expected revision');
		const id = options.operationId ?? randomUUID();
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid operation ID');
		const target = this.targetPath(targetInfo);
		const checksumDocuments =
			targetInfo.targetKind === 'document'
				? [{ documentId, raw: afterRaw }]
				: creationDocuments;
		if (checksumDocuments?.length) await this.prepareChecksums(checksumDocuments);
		const store = this.state();
		await this.recover();
		const before = await this.readSaved(target);
		const afterRevision = documentRevision(afterRaw);
		if (metadataUpdates && !before.exists)
			throw new Error('Load an existing binder before updating metadata');
		const metadataFiles: MetadataFileMutation[] | undefined = metadataUpdates ? [] : undefined;
		for (const file of metadataUpdates ?? []) {
			const saved = await this.readSaved(this.metadataPath(file));
			metadataFiles!.push({
				documentId: file.documentId,
				kind: file.kind,
				beforeRaw: saved.raw,
				beforeExists: saved.exists,
				beforeRevision: saved.revision,
				afterRaw: file.raw,
				afterRevision: documentRevision(file.raw),
			});
		}
		const creationSummary = creationDocuments?.map((document) => ({
			documentId: document.documentId,
			revision: documentRevision(document.raw),
		}));
		if (creationDocuments && !this.get(id)) {
			if (!before.exists)
				throw new Error('Load an existing binder before creating documents');
			if (before.revision !== options.expectedRevision)
				throw new Error('Stale document revision; refresh and review the saved changes');
			for (const document of creationDocuments) {
				if ((await this.readRaw(document.documentId)).exists)
					throw new Error(
						'A new document destination already exists; it was not overwritten'
					);
			}
		}
		const token = randomUUID();
		let record: MutationRecord;
		const alreadyCommitted = store.transaction(() => {
			const claim = this.claim();
			if (claim) throw new Error('Another manuscript operation acquired the project; retry');
			const prior = this.get(id);
			if (prior) {
				if (
					prior.documentId !== documentId ||
					(prior.targetKind ?? 'document') !== targetInfo.targetKind ||
					prior.projectFile !== targetInfo.projectFile ||
					prior.afterRevision !== afterRevision ||
					JSON.stringify(
						prior.metadataFiles?.map(({ documentId, kind, afterRevision }) => ({
							documentId,
							kind,
							afterRevision,
						}))
					) !==
						JSON.stringify(
							metadataFiles?.map(({ documentId, kind, afterRevision }) => ({
								documentId,
								kind,
								afterRevision,
							}))
						) ||
					JSON.stringify(prior.creationSummary) !== JSON.stringify(creationSummary) ||
					(options.expectedRevision !== undefined &&
						prior.beforeRevision !== options.expectedRevision)
				)
					throw new Error('Operation ID was already used for different content');
				if (prior.state === 'committed') return prior;
				if (prior.state === 'conflicted')
					throw new Error('Interrupted mutation conflicts with saved manuscript changes');
			}
			if (
				options.expectedRevision !== undefined &&
				before.revision !== options.expectedRevision
			)
				throw new Error('Stale document revision; refresh and review the saved changes');
			record = prior ?? {
				id,
				...targetInfo,
				beforeRevision: before.revision,
				afterRevision,
				...(targetInfo.targetKind === 'binder'
					? { beforeRaw: '', afterRaw: '', rawOmitted: true as const }
					: { beforeRaw: before.raw, afterRaw }),
				beforeExists: before.exists,
				state: 'prepared',
				createdAt: new Date().toISOString(),
				undoes: options.undoes,
				...(metadataFiles ? { metadataFiles } : {}),
				...(creationDocuments
					? { creationDocuments, creationSummary, creationOutcome: 'prepared' as const }
					: {}),
				snapshotRequest:
					targetInfo.targetKind !== 'binder' && before.exists
						? {
								title: options.snapshotTitle ?? 'Before reviewed edit',
								date: snapshotDate.toISOString(),
							}
						: undefined,
			};
			if (!prior) this.reserveMutation(record);
			store.put(JOURNAL, id, record);
			store.put(PENDING, id, { id });
			store.put<MutationClaim>(CLAIMS, 'project', {
				operationId: id,
				ownerPid: process.pid,
				host: hostname(),
				token,
			});
			activeClaims.add(token);
			return undefined;
		});
		if (alreadyCommitted) return alreadyCommitted;
		record = this.get(id)!;
		const published = new Set<string>();
		try {
			let current = await this.readSaved(target);
			if (
				current.revision !== record.beforeRevision ||
				current.exists !== record.beforeExists
			)
				throw new Error('Saved manuscript changed while preparing the mutation');
			await this.ensureSnapshot(record);
			if (record.metadataFiles) {
				await this.assertMetadataRevisions(record.metadataFiles);
				for (const file of record.metadataFiles) {
					await this.assertMetadataRevisions([file]);
					await safeWriteFile(this.metadataPath(file), file.afterRaw);
				}
				await this.assertMetadataRevisions(record.metadataFiles, true);
			}
			if (record.creationDocuments) {
				for (const document of record.creationDocuments) {
					const location = this.documentPath(document.documentId);
					if ((await this.readSaved(location)).exists)
						throw new Error(
							'A new document destination changed; it was not overwritten'
						);
					await this.publishNewFile(location, Buffer.from(document.raw, 'utf8'));
					published.add(document.documentId);
				}
				for (const document of record.creationDocuments) {
					const saved = await this.readRaw(document.documentId);
					if (!saved.exists || saved.revision !== documentRevision(document.raw))
						throw new Error('New document content changed before binder publication');
				}
			}
			current = await this.readSaved(target);
			if (
				current.revision !== record.beforeRevision ||
				current.exists !== record.beforeExists
			)
				throw new Error('Saved manuscript changed before commit; the edit was not applied');
			this.assertProjectPath(target);
			if (targetInfo.targetKind !== 'snapshot') await safeWriteFile(target, afterRaw);
			if (checksumDocuments?.length) await this.syncChecksums(checksumDocuments);
			if (record.creationDocuments) {
				record.creationOutcome = 'published';
			}
			record.state = 'committed';
			record.completedAt = new Date().toISOString();
			store.transaction(() => {
				store.put(JOURNAL, id, record);
				store.delete(PENDING, id);
			});
			return record;
		} catch (error) {
			if (record.metadataFiles) {
				try {
					await this.recoverMetadata(record);
				} catch (recoveryError) {
					throw new AggregateError(
						[error, recoveryError],
						`Metadata operation ${id} requires recovery`,
						{ cause: recoveryError }
					);
				}
			}
			if (record.creationDocuments) {
				try {
					await this.recoverCreation(record, published);
				} catch (recoveryError) {
					throw new AggregateError(
						[error, recoveryError],
						`Creation ${id} requires recovery inspection`,
						{ cause: recoveryError }
					);
				}
				if (record.state === 'committed') return record;
			}
			throw error;
		} finally {
			releaseClaim(store, token);
		}
	}

	private async prepareChecksums(
		documents: readonly CreationDocument[]
	): Promise<{ path: string; raw: string } | undefined> {
		const checksumPath = path.join(this.projectPath, 'Files', 'Data', 'docs.checksum');
		this.assertProjectPath(checksumPath);
		const saved = await this.readSaved(checksumPath, MAX_CHECKSUM_BYTES);
		if (!saved.exists) return undefined;
		// Scrivener's native checksum sidecar uses SHA-1; revision and conflict checks use SHA-256.
		const updates = new Map(
			documents.map(({ documentId, raw }) => {
				const key = `${documentId}/content.rtf=`;
				return [
					key.toLowerCase(),
					{ key, hash: createHash('sha1').update(raw).digest('hex') },
				];
			})
		);
		const lines: string[] = [];
		const updated = new Set<string>();
		for (const line of saved.raw.split('\n').filter(Boolean)) {
			const key = line.slice(0, line.indexOf('=') + 1);
			const canonicalKey = key.toLowerCase();
			const update = updates.get(canonicalKey);
			if (!update) {
				lines.push(line);
			} else if (!updated.has(canonicalKey)) {
				lines.push(`${key}${update.hash}${line.endsWith('\r') ? '\r' : ''}`);
				updated.add(canonicalKey);
			}
		}
		for (const [canonicalKey, update] of updates)
			if (!updated.has(canonicalKey))
				lines.push(`${update.key}${update.hash}${saved.raw.includes('\r\n') ? '\r' : ''}`);
		const raw = `${lines.join('\n')}\n`;
		if (Buffer.byteLength(raw) > MAX_CHECKSUM_BYTES)
			throw new Error('Updated native checksum sidecar exceeds its 4 MiB limit');
		return { path: checksumPath, raw };
	}

	private async syncChecksums(documents: readonly CreationDocument[]): Promise<void> {
		const prepared = await this.prepareChecksums(documents);
		if (prepared) await safeWriteFile(prepared.path, prepared.raw);
	}

	close(): Promise<void> {
		if (this.closePromise) return this.closePromise;
		if (!this.activeMutations.size) {
			this.closeStore();
			return Promise.resolve();
		}
		this.closePromise = this.drainAndClose();
		return this.closePromise;
	}

	private async drainAndClose(): Promise<void> {
		const errors = new Set<unknown>();
		try {
			while (this.activeMutations.size) {
				for (const result of await Promise.allSettled(this.activeMutations)) {
					if (result.status === 'rejected') errors.add(result.reason);
				}
			}
			try {
				this.closeStore();
			} catch (error) {
				errors.add(error);
			}
			if (errors.size === 1) throw errors.values().next().value;
			if (errors.size > 1)
				throw new AggregateError(errors, 'Manuscript mutations failed during shutdown');
		} finally {
			this.closePromise = undefined;
		}
	}

	private closeStore(): void {
		if (this.store && this.ownsStore) this.store.close();
		this.store = undefined;
		this.indexInitialized = false;
		this.retention = undefined;
	}
}
