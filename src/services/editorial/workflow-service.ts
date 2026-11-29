import { createHash, randomUUID } from 'node:crypto';
import { checkGrammar } from 'narrative-lens';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { analyzeWorkflowDocument } from '../../handlers/async-handlers.js';
import type { SourceDocument, ManuscriptSource } from './types.js';
import type { PersistentStore, StorePageOptions, StorePage } from './persistent-store.js';
import type { PassageSearch } from './passage-search.js';

export type WorkflowKind = 'review-chapter' | 'audit-continuity' | 'beta-reader-draft';
type WorkflowState = 'ready' | 'running' | 'cancelled' | 'failed' | 'completed' | 'interrupted';
export const MAX_ACTIVE_WORKFLOWS = 5;
export const MAX_WORKFLOW_BYTES = 64 * 1024 * 1024;
export const MAX_RETAINED_WORKFLOWS = 100;
type StepState = 'pending' | 'running' | 'completed' | 'failed';

interface WorkflowStep {
	id: string;
	kind: 'index' | 'analyze' | 'propose' | 'continuity' | 'export';
	documentId?: string;
	state: StepState;
	result?: unknown;
	error?: string;
}

interface WorkflowOwner {
	instance: string;
	pid: number;
	host: string;
}

export interface EditorialWorkflow {
	id: string;
	projectId: string;
	kind: WorkflowKind;
	state: WorkflowState;
	stateVersion?: number;
	sourceBytes?: number;
	cancellation?: 'requested' | 'stopped';
	createdAt: string;
	updatedAt: string;
	scope: Array<{ documentId: string; revision: string; title: string; characters: number }>;
	steps: WorkflowStep[];
	progress: number;
	usage: {
		localSteps: number;
		analyzedCharacters: number;
		providerRequests: number;
		providerTokens: number;
	};
	cost: { currency: 'USD'; estimated: number; actual: number; basis: string };
	owner?: WorkflowOwner;
	error?: string;
	idempotencyKey?: string;
	allowExportWarnings?: boolean;
	readonly initialAllowExportWarnings?: boolean;
}

export interface WorkflowDependencies {
	suggestEdits?: (
		document: SourceDocument
	) => Promise<Array<{ start: number; end: number; text: string }>>;
	analyzeDocument?: (document: SourceDocument) => Promise<unknown>;
	propose: (input: {
		documentId: string;
		expectedRevision: string;
		edits: Array<{ start: number; end: number; text: string }>;
		title: string;
		idempotencyKey: string;
	}) => Promise<unknown>;
	auditContinuity: (input: { documentIds: string[] }) => Promise<unknown>;
	exportBeta: (input: {
		workflowId: string;
		documentIds: string[];
		expectedRevisions: Array<{ documentId: string; revision: string }>;
		outputPath: string;
		allowWarnings?: boolean;
	}) => Promise<unknown>;
}

function validateExportWarningAcknowledgment(value: unknown, kind: WorkflowKind): void {
	if (value !== undefined && typeof value !== 'boolean')
		throw new Error('allowExportWarnings must be a boolean');
	if (value !== undefined && kind !== 'beta-reader-draft')
		throw new Error('allowExportWarnings applies only to the beta-reader-draft workflow');
}

function processAlive(owner: WorkflowOwner): 'alive' | 'dead' | 'unknown' {
	if (owner.host !== hostname()) return 'unknown';
	try {
		process.kill(owner.pid, 0);
		return 'alive';
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown';
	}
}

export class WorkflowService {
	private readonly namespace: string;
	private readonly instance = randomUUID();
	private readonly running = new Map<string, Promise<void>>();
	private closed = false;
	private admitting = 0;

	constructor(
		private readonly source: ManuscriptSource,
		private readonly store: PersistentStore,
		private readonly search: PassageSearch,
		private readonly dependencies: WorkflowDependencies
	) {
		this.namespace = `editorial-workflows:${source.projectId}`;
	}

	async start(
		input: Parameters<WorkflowService['startAdmitted']>[0]
	): Promise<EditorialWorkflow> {
		if (this.admitting >= MAX_ACTIVE_WORKFLOWS)
			throw new Error('Workflow admission is saturated; retry later');
		this.admitting++;
		try {
			return await this.startAdmitted(input);
		} finally {
			this.admitting--;
		}
	}

	private async startAdmitted(input: {
		kind: WorkflowKind;
		documentIds?: string[];
		idempotencyKey?: string;
		allowExportWarnings?: boolean;
	}): Promise<EditorialWorkflow> {
		if (this.closed) throw new Error('Workflow service is closed');
		if (!['review-chapter', 'audit-continuity', 'beta-reader-draft'].includes(input.kind))
			throw new Error('Unknown editorial workflow');
		validateExportWarningAcknowledgment(input.allowExportWarnings, input.kind);
		if (
			input.idempotencyKey !== undefined &&
			(typeof input.idempotencyKey !== 'string' ||
				!input.idempotencyKey ||
				input.idempotencyKey.length > 200)
		)
			throw new Error('Workflow idempotency key must contain 1 to 200 characters');
		if (
			input.documentIds &&
			(!Array.isArray(input.documentIds) ||
				input.documentIds.length === 0 ||
				input.documentIds.length > 10000 ||
				input.documentIds.some((id) => typeof id !== 'string' || !id || id.length > 128))
		)
			throw new Error('Invalid workflow document scope');
		if (input.kind === 'review-chapter' && !input.documentIds?.length)
			throw new Error('Review this chapter requires an explicit document scope');
		const all = await this.source.list();
		if (this.closed) throw new Error('Workflow service is closed');
		const selected = input.documentIds
			? new Set(input.documentIds)
			: new Set(all.map((doc) => doc.documentId));
		const documents = all.filter((doc) => selected.has(doc.documentId));
		if (
			!documents.length ||
			documents.length !== selected.size ||
			documents.some((doc) => doc.projectId !== this.source.projectId)
		)
			throw new Error('Workflow scope contains missing or out-of-project documents');
		const id = input.idempotencyKey
			? createHash('sha256')
					.update(`${this.source.projectId}:${input.idempotencyKey}`)
					.digest('hex')
			: randomUUID();
		const prior = this.store.get<EditorialWorkflow>(this.namespace, id);
		if (prior) {
			this.requireSameRequest(prior, input, documents);
			return this.inspect(prior);
		}
		const steps: WorkflowStep[] = [{ id: 'index', kind: 'index', state: 'pending' }];
		if (input.kind !== 'audit-continuity') {
			for (const doc of documents) {
				steps.push({
					id: `analyze:${doc.documentId}`,
					kind: 'analyze',
					documentId: doc.documentId,
					state: 'pending',
				});
				if (input.kind === 'review-chapter')
					steps.push({
						id: `propose:${doc.documentId}`,
						kind: 'propose',
						documentId: doc.documentId,
						state: 'pending',
					});
			}
		}
		if (input.kind === 'audit-continuity')
			steps.push({ id: 'continuity', kind: 'continuity', state: 'pending' });
		if (input.kind === 'beta-reader-draft')
			steps.push({ id: 'export', kind: 'export', state: 'pending' });
		const now = new Date().toISOString();
		const workflow: EditorialWorkflow = {
			id,
			projectId: this.source.projectId,
			kind: input.kind,
			state: 'ready',
			sourceBytes: documents.reduce(
				(sum, document) => sum + Buffer.byteLength(document.text),
				0
			),
			createdAt: now,
			updatedAt: now,
			scope: documents.map((doc) => ({
				documentId: doc.documentId,
				revision: doc.revision,
				title: doc.title,
				characters: doc.text.length,
			})),
			steps,
			progress: 0,
			usage: { localSteps: 0, analyzedCharacters: 0, providerRequests: 0, providerTokens: 0 },
			cost: {
				currency: 'USD',
				estimated: 0,
				actual: 0,
				basis: 'Local deterministic analysis, continuity, proposals and export. No provider calls or token charges; client chat costs are outside this server.',
			},
			idempotencyKey: input.idempotencyKey,
			...(input.kind === 'beta-reader-draft'
				? {
						allowExportWarnings: input.allowExportWarnings ?? false,
						initialAllowExportWarnings: input.allowExportWarnings ?? false,
					}
				: {}),
		};
		const created = this.store.transaction(() => {
			const existing = this.store.get<EditorialWorkflow>(this.namespace, id);
			if (existing) {
				this.requireSameRequest(existing, input, documents);
				return false;
			}
			this.assertAdmission(workflow);
			this.persist(workflow);
			return true;
		});
		if (created) this.schedule(id);
		return created ? workflow : this.get(id);
	}

	private assertAdmission(workflow: EditorialWorkflow): void {
		const usage = this.store.usage(this.namespace);
		const existing = this.store.get(this.namespace, workflow.id);
		if (
			(!existing && usage.count >= MAX_RETAINED_WORKFLOWS) ||
			usage.bytes >= MAX_WORKFLOW_BYTES
		)
			throw new Error(
				'Workflow history budget reached; retain or archive the project state before starting more work. Replay and undo history are never automatically deleted.'
			);
		const active = this.store
			.page<EditorialWorkflow>(
				this.namespace,
				{ limit: 100 },
				['id', 'state', 'sourceBytes', 'owner'],
				{ field: 'state', values: ['ready', 'running', 'cancelled'] }
			)
			.items.filter(
				(item) => item.id !== workflow.id && (item.state !== 'cancelled' || item.owner)
			);
		if (
			active.length >= MAX_ACTIVE_WORKFLOWS ||
			active.reduce(
				(sum, item) => sum + (item.sourceBytes ?? MAX_WORKFLOW_BYTES),
				workflow.sourceBytes ?? MAX_WORKFLOW_BYTES
			) > MAX_WORKFLOW_BYTES
		)
			throw new Error(
				'Workflow admission is saturated: active count or 64 MiB source budget reached; retry after existing work stops'
			);
	}

	private requireSameRequest(
		workflow: EditorialWorkflow,
		input: { kind: WorkflowKind; allowExportWarnings?: boolean },
		documents: SourceDocument[]
	): void {
		if (
			workflow.kind !== input.kind ||
			(workflow.initialAllowExportWarnings ?? false) !==
				(input.allowExportWarnings ?? false) ||
			workflow.scope.length !== documents.length ||
			workflow.scope.some(
				(document, index) => document.documentId !== documents[index].documentId
			)
		)
			throw new Error('Workflow idempotency key was already used for a different request');
	}

	private inspect(value: EditorialWorkflow | undefined): EditorialWorkflow {
		if (!value || value.projectId !== this.source.projectId)
			throw new Error('Editorial workflow was not found in this project');
		if (typeof value.id !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(value.id))
			throw new Error('Invalid workflow identifier');
		if (value.state === 'running' && value.owner && processAlive(value.owner) === 'dead')
			return {
				...value,
				state: 'interrupted',
				error: 'The previous server stopped. Resume validates saved source revisions before continuing.',
			};
		return value;
	}

	private persist(workflow: EditorialWorkflow): void {
		workflow.stateVersion = (workflow.stateVersion ?? 0) + 1;
		workflow.updatedAt = new Date().toISOString();
		const bytes = Buffer.byteLength(JSON.stringify(workflow));
		const prior = this.store.get(this.namespace, workflow.id);
		if (
			this.store.usage(this.namespace).bytes -
				(prior ? Buffer.byteLength(JSON.stringify(prior)) : 0) +
				bytes >
			MAX_WORKFLOW_BYTES
		)
			throw new Error('Workflow result exceeds the retained 64 MiB budget');
		this.store.put(this.namespace, workflow.id, workflow);
	}

	get(id: string): EditorialWorkflow {
		if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(id))
			throw new Error('Invalid workflow identifier');
		return this.inspect(this.store.get<EditorialWorkflow>(this.namespace, id));
	}

	list(): EditorialWorkflow[] {
		return this.store
			.list<EditorialWorkflow>(this.namespace)
			.map((workflow) => this.inspect(workflow))
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}

	listPage(
		options: StorePageOptions = {}
	): StorePage<Omit<EditorialWorkflow, 'scope' | 'steps'>> {
		const page = this.store.page<EditorialWorkflow>(this.namespace, options, [
			'id',
			'projectId',
			'kind',
			'state',
			'createdAt',
			'updatedAt',
			'progress',
			'usage',
			'cost',
			'error',
			'owner',
		]);
		return { ...page, items: page.items.map((workflow) => this.inspect(workflow)) };
	}

	cancel(id: string): EditorialWorkflow {
		return this.store.transaction(() => {
			const workflow = this.get(id);
			if (workflow.state === 'completed') return workflow;
			workflow.state = 'cancelled';
			workflow.cancellation = workflow.owner ? 'requested' : 'stopped';
			this.persist(workflow);
			return workflow;
		});
	}

	async resume(
		id: string,
		options: { allowExportWarnings?: boolean } = {}
	): Promise<EditorialWorkflow> {
		if (this.closed) throw new Error('Workflow service is closed');
		if (!options || typeof options !== 'object' || Array.isArray(options))
			throw new Error('Workflow resume options must be an object');
		const workflow = this.get(id);
		validateExportWarningAcknowledgment(options.allowExportWarnings, workflow.kind);
		if (workflow.state === 'completed') return workflow;
		if (this.running.has(id)) {
			if (
				options.allowExportWarnings !== undefined &&
				options.allowExportWarnings !== (workflow.allowExportWarnings ?? false)
			)
				throw new Error(
					'Workflow is still running; wait for it to stop before changing export acknowledgment'
				);
			return workflow;
		}
		if (workflow.owner && processAlive(workflow.owner) !== 'dead')
			throw new Error(
				'Workflow owner is still running or cannot be identified safely; wait for it to finish before resuming'
			);
		if (!this.onlyExportRemains(workflow)) await this.validateScope(workflow);
		if (this.closed) throw new Error('Workflow service is closed');
		const ready = this.store.transaction(() => {
			const current = this.get(id);
			if (current.state === 'completed') return false;
			if ((current.stateVersion ?? 0) !== (workflow.stateVersion ?? 0))
				throw new Error(
					'Workflow changed while resuming; inspect its current state before retrying'
				);
			if (current.owner && processAlive(current.owner) !== 'dead')
				throw new Error('Workflow is owned by another active or ambiguous server');
			if (options.allowExportWarnings !== undefined)
				current.allowExportWarnings = options.allowExportWarnings;
			this.assertAdmission(current);
			current.cancellation = undefined;
			current.state = 'ready';
			current.error = undefined;
			current.owner = undefined;
			for (const step of current.steps)
				if (step.state !== 'completed') {
					step.state = 'pending';
					step.error = undefined;
				}
			this.persist(current);
			return true;
		});
		if (ready) this.schedule(id);
		return this.get(id);
	}

	async wait(id: string): Promise<EditorialWorkflow> {
		await this.running.get(id);
		return this.get(id);
	}

	private schedule(id: string): void {
		const task = new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.run(id));
		this.running.set(id, task);
		void task.then(
			() => this.running.delete(id),
			() => this.running.delete(id)
		);
	}

	private async validateScope(workflow: EditorialWorkflow): Promise<Map<string, SourceDocument>> {
		const saved = new Map(
			(await this.source.list()).map((document) => [document.documentId, document])
		);
		const documents = new Map<string, SourceDocument>();
		for (const expected of workflow.scope) {
			const current = saved.get(expected.documentId);
			if (
				!current ||
				current.projectId !== workflow.projectId ||
				current.revision !== expected.revision
			)
				throw new Error(
					`Saved source changed for document ${expected.documentId}; start a new workflow to review the new revision`
				);
			documents.set(current.documentId, current);
		}
		return documents;
	}

	async publication(id: string): Promise<{
		path: string;
		sha256: string;
		sourceRevisions: Array<{ documentId: string; revision: string }>;
	}> {
		const workflow = this.get(id);
		if (workflow.kind !== 'beta-reader-draft' || workflow.state !== 'completed')
			throw new Error('Publication requires a completed beta-reader-draft workflow');
		await this.validateScope(workflow);
		const result = workflow.steps.find(
			(step) => step.kind === 'export' && step.state === 'completed'
		)?.result as { path?: unknown; receipt?: { sha256?: unknown } } | undefined;
		if (
			typeof result?.path !== 'string' ||
			typeof result.receipt?.sha256 !== 'string' ||
			!/^[a-f0-9]{64}$/.test(result.receipt.sha256)
		)
			throw new Error('Workflow has no committed export digest');
		return {
			path: result.path,
			sha256: result.receipt.sha256,
			sourceRevisions: workflow.scope
				.map(({ documentId, revision }) => ({ documentId, revision }))
				.sort((left, right) => left.documentId.localeCompare(right.documentId)),
		};
	}

	private onlyExportRemains(workflow: EditorialWorkflow): boolean {
		const pending = workflow.steps.filter((step) => step.state !== 'completed');
		return pending.length === 1 && pending[0].kind === 'export';
	}

	private update(
		id: string,
		operation: (workflow: EditorialWorkflow) => void
	): EditorialWorkflow {
		return this.store.transaction(() => {
			const workflow = this.get(id);
			if (workflow.owner?.instance !== this.instance)
				throw new Error('Workflow ownership changed during execution');
			operation(workflow);
			this.persist(workflow);
			return workflow;
		});
	}

	private async run(id: string): Promise<void> {
		try {
			const ownsWorkflow = this.store.transaction(() => {
				const workflow = this.get(id);
				if (workflow.state !== 'ready' || this.closed) return false;
				if (workflow.owner && processAlive(workflow.owner) !== 'dead')
					throw new Error('Workflow is owned by another server');
				workflow.owner = { instance: this.instance, pid: process.pid, host: hostname() };
				workflow.state = 'running';
				this.persist(workflow);
				return true;
			});
			if (!ownsWorkflow) return;
			steps: for (let index = 0; ; index++) {
				const current = this.get(id);
				if (index >= current.steps.length) break;
				if (this.closed || current.state === 'cancelled') break;
				const step = current.steps[index];
				if (step.state === 'completed') continue;
				const docs = step.documentId
					? new Map([[step.documentId, await this.source.read(step.documentId)]])
					: step.kind === 'export'
						? new Map<string, SourceDocument>()
						: await this.validateScope(current);
				if (step.documentId) {
					const document = docs.get(step.documentId)!;
					if (
						document.projectId !== current.projectId ||
						document.revision !==
							current.scope.find((item) => item.documentId === step.documentId)
								?.revision
					)
						throw new Error(
							'Saved source changed before workflow step; start a new workflow'
						);
				}
				if (this.closed) break;
				const claimed = this.update(id, (workflow) => {
					if (workflow.state !== 'cancelled') workflow.steps[index].state = 'running';
				});
				if (claimed.state === 'cancelled' || this.closed) break;
				const document = step.documentId ? docs.get(step.documentId) : undefined;
				let result: unknown;
				switch (step.kind) {
					case 'index':
						result = await this.search.refresh();
						break;
					case 'analyze': {
						if (!document) throw new Error('Workflow document is missing');
						result = this.dependencies.analyzeDocument
							? await this.dependencies.analyzeDocument(document)
							: await analyzeWorkflowDocument({
									documentId: document.documentId,
									content: document.text,
								});
						break;
					}
					case 'propose': {
						if (!document) throw new Error('Workflow document is missing');
						const edits = this.dependencies.suggestEdits
							? await this.dependencies.suggestEdits(document)
							: checkGrammar(document.text)
									.filter(
										(finding) =>
											finding.kind === 'whitespace' &&
											finding.replacements.length === 1
									)
									.slice(0, 1000)
									.map((finding) => ({
										start: finding.utf16Start,
										end: finding.utf16End,
										text: finding.replacements[0],
									}));
						// Leave the step loop: recording this step as completed would skip it on resume.
						if (this.closed || this.get(id).state === 'cancelled') break steps;
						result = edits.length
							? await this.dependencies.propose({
									documentId: document.documentId,
									expectedRevision: document.revision,
									edits,
									title: 'Review spacing suggestions',
									idempotencyKey: `workflow:${id}:${step.id}`,
								})
							: {
									proposalId: null,
									message:
										'No mechanical spacing edits proposed; consult the completed prose analysis for editorial suggestions.',
								};
						break;
					}
					case 'continuity':
						result = await this.dependencies.auditContinuity({
							documentIds: current.scope.map((doc) => doc.documentId),
						});
						break;
					case 'export':
						result = await this.dependencies.exportBeta({
							workflowId: id,
							allowWarnings: current.allowExportWarnings,
							documentIds: current.scope.map((doc) => doc.documentId),
							expectedRevisions: current.scope.map(({ documentId, revision }) => ({
								documentId,
								revision,
							})),
							outputPath: join(
								this.source.projectPath,
								'.scrivener-mcp',
								'exports',
								`beta-reader-${id}.docx`
							),
						});
						break;
				}
				this.update(id, (workflow) => {
					workflow.steps[index].state = 'completed';
					workflow.steps[index].result = result;
					workflow.usage.localSteps++;
					if (step.kind === 'analyze')
						workflow.usage.analyzedCharacters += document?.text.length ?? 0;
					workflow.progress = Math.round(
						(workflow.steps.filter((item) => item.state === 'completed').length * 100) /
							workflow.steps.length
					);
				});
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			const completed = this.get(id);
			if (
				completed.state !== 'cancelled' &&
				!this.closed &&
				completed.steps.every((step) => step.state === 'completed') &&
				completed.kind !== 'beta-reader-draft'
			)
				await this.validateScope(completed);
			this.update(id, (workflow) => {
				if (workflow.state !== 'cancelled')
					workflow.state = workflow.steps.every((step) => step.state === 'completed')
						? 'completed'
						: 'interrupted';
				if (workflow.state === 'cancelled') workflow.cancellation = 'stopped';
				workflow.owner = undefined;
			});
		} catch (error) {
			const workflow = this.store.get<EditorialWorkflow>(this.namespace, id);
			if (workflow?.owner?.instance === this.instance) {
				this.update(id, (record) => {
					if (record.state !== 'cancelled') record.state = 'failed';
					record.error =
						error instanceof Error ? error.message : 'Editorial workflow failed';
					const active = record.steps.find((step) => step.state === 'running');
					if (active) {
						active.state = 'failed';
						active.error = record.error;
					}
					if (record.state === 'cancelled') record.cancellation = 'stopped';
					record.owner = undefined;
				});
			}
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		const results = await Promise.allSettled(this.running.values());
		const failures = results.filter(
			(result): result is PromiseRejectedResult => result.status === 'rejected'
		);
		if (failures.length)
			throw new AggregateError(
				failures.map((failure) => failure.reason),
				'Workflows failed while closing'
			);
	}
}
