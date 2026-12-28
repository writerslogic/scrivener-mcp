import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DatabaseService } from '../../../src/handlers/database/database-service.js';
import type { ContextAnalyzer } from '../../../src/analysis/context-analyzer.js';
import { ContextSyncService } from '../../../src/sync/context-sync.js';

let root: string;
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), 'scrivener-context-sync-'));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

function service(): ContextSyncService {
	return new ContextSyncService(root, {} as DatabaseService, {} as ContextAnalyzer, {
		autoSync: false,
		syncInterval: 30000,
		contextFileFormat: 'json',
		includeAnalysis: false,
		includeRelationships: false,
	});
}

test('writes nothing after close, even when closed at once', async () => {
	const directories = ['analysis', 'chapters', 'characters', 'plots', 'themes'];
	for (let round = 0; round < 20; round++) {
		await service().close();
		expect((await fs.readdir(path.join(root, '.scrivener-context'))).sort()).toEqual(
			directories
		);
		await fs.rm(path.join(root, '.scrivener-context'), { recursive: true });
	}
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(await fs.readdir(root)).toEqual([]);
});

test('close waits for the document being synced and skips the rest', async () => {
	const sync = service();
	const synced: string[] = [];
	let finish = (): void => undefined;
	jest.spyOn(sync, 'syncDocument').mockImplementation(async (documentId) => {
		await new Promise<void>((resolve) => (finish = resolve));
		synced.push(documentId);
	});
	sync.markDocumentChanged('one');
	sync.markDocumentChanged('two');
	const running = sync.performSync();
	const closing = sync.close().then(() => synced.push('closed'));
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(synced).toEqual([]);
	finish();
	await Promise.all([running, closing]);
	expect(synced).toEqual(['one', 'closed']);
	expect(sync.getSyncStatus().pendingChanges).toEqual(['one', 'two']);
});
