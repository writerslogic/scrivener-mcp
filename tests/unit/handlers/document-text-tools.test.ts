import { describe, expect, it, jest } from '@jest/globals';
import { findMentionsHandler } from '../../../src/handlers/search-handlers.js';
import { updateDocumentHandler } from '../../../src/handlers/document-handlers.js';
import type { HandlerContext } from '../../../src/handlers/types.js';

const id = 'A1B2C3D4-0000-4000-8000-000000000001';

function context(project: Record<string, unknown>): HandlerContext {
	return { project } as unknown as HandlerContext;
}

describe('find_mentions', () => {
	it('reads saved text and keeps the match inside each snippet', async () => {
		const text = `${'x'.repeat(150)} Elena waited. ${'y'.repeat(150)}`;
		const project = {
			getAllDocuments: async () => [
				{ id, title: 'Scene', type: 'Text', path: '/Scene' },
				{ id: 'folder', title: 'Part', type: 'Folder', path: '/Part' },
			],
			readDocument: jest.fn(async () => text),
		};
		const result = await findMentionsHandler.handler({ entity: 'elena' }, context(project));
		const { mentions } = result.structuredContent as {
			mentions: Array<{ id: string; snippet: string }>;
		};
		expect(mentions).toHaveLength(1);
		expect(mentions[0].id).toBe(id);
		expect(mentions[0].snippet).toContain('Elena');
		expect(project.readDocument).toHaveBeenCalledTimes(1);
	});
});

describe('update_document', () => {
	it('refuses a call that names no field instead of reporting success', async () => {
		const project = {
			ensureWritable: jest.fn(async () => undefined),
			updateMetadata: jest.fn(),
			renameDocument: jest.fn(),
		};
		await expect(
			updateDocumentHandler.handler({ documentId: id }, context(project))
		).rejects.toThrow(/Nothing to update/);
		expect(project.ensureWritable).not.toHaveBeenCalled();
	});
});
