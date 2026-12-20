import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
	generateScrivenerUUID,
	parseMetadata,
	findMetadataField,
	buildMetadataItems,
	findBinderItem,
	clearBinderCache,
	getDocumentPath,
	getSynopsisPath,
	getNotesPath,
	readProjectTextFile,
	ProjectDataFolder,
	traverseBinder,
} from '../../../src/utils/scrivener-utils.js';
import { ErrorCode } from '../../../src/utils/common.js';
import { dirname, join, resolve, sep } from 'path';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { BinderItem, BinderContainer } from '../../../src/types/internal.js';

describe('Scrivener Utils', () => {
	describe('generateScrivenerUUID', () => {
		it('should generate a valid UUID format', () => {
			const uuid = generateScrivenerUUID();
			expect(uuid).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i);
		});

		it('should generate unique UUIDs', () => {
			const uuid1 = generateScrivenerUUID();
			const uuid2 = generateScrivenerUUID();
			expect(uuid1).not.toBe(uuid2);
		});

		it('should generate UUIDs consistently', () => {
			const uuids = Array.from({ length: 100 }, () => generateScrivenerUUID());
			const uniqueUuids = new Set(uuids);
			expect(uniqueUuids.size).toBe(100);
		});
	});

	describe('parseMetadata', () => {
		it('reads native FieldID elements, preserves empty values and safely retains arbitrary field names', () => {
			const native = [
				{ FieldID: 'storyTime', Value: '2040-06-03' },
				{ FieldID: 'pov', Value: '' },
				{ FieldID: '__proto__', Value: 'Literal field' },
				{ ID: 'legacy', Value: 'Retained' },
			] as Parameters<typeof parseMetadata>[0];
			const result = parseMetadata(native);
			expect(result.storyTime).toBe('2040-06-03');
			expect(result.pov).toBe('');
			expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(true);
			expect(result.__proto__).toBe('Literal field');
			expect(result.legacy).toBe('Retained');
		});

		it('uses native FieldID for new entries and gives it precedence over legacy aliases', () => {
			const items = buildMetadataItems({
				storyTime: '2040-06-03',
				pov: '',
				absent: undefined,
			});
			expect(items).toEqual([
				{ FieldID: 'storyTime', Value: '2040-06-03' },
				{ FieldID: 'pov', Value: '' },
			]);
			const mixed = { FieldID: 'native', ID: 'old', Value: 'Author value' };
			expect(findMetadataField([mixed], 'native')).toBe(mixed);
			expect(findMetadataField([mixed], 'old')).toBeUndefined();
		});
		it('should parse simple metadata items', () => {
			const metaDataItems = [
				{ ID: 'author', Value: 'John Doe' },
				{ ID: 'genre', Value: 'Science Fiction' },
				{ ID: 'year', Value: '2024' },
			];

			const result = parseMetadata(metaDataItems);
			expect(result).toEqual({
				author: 'John Doe',
				genre: 'Science Fiction',
				year: '2024',
			});
		});

		it('should handle empty metadata', () => {
			const result = parseMetadata([]);
			expect(result).toEqual({});
		});

		it('should handle undefined metadata', () => {
			const result = parseMetadata(undefined);
			expect(result).toEqual({});
		});

		it('should handle null metadata', () => {
			const result = parseMetadata(null as unknown as undefined);
			expect(result).toEqual({});
		});

		it('should override duplicate keys with last value', () => {
			const metaDataItems = [
				{ ID: 'author', Value: 'First Author' },
				{ ID: 'author', Value: 'Second Author' },
			];

			const result = parseMetadata(metaDataItems);
			expect(result).toEqual({
				author: 'Second Author',
			});
		});

		it('should handle special characters in keys and values', () => {
			const metaDataItems = [
				{ ID: 'special-key_123', Value: 'Value with spaces & symbols!' },
				{ ID: 'unicode-key', Value: 'Café résumé naïve' },
			];

			const result = parseMetadata(metaDataItems);
			expect(result).toEqual({
				'special-key_123': 'Value with spaces & symbols!',
				'unicode-key': 'Café résumé naïve',
			});
		});
	});

	describe('findBinderItem', () => {
		let mockBinder: BinderContainer;

		beforeEach(() => {
			clearBinderCache();
			mockBinder = {
				BinderItem: {
					UUID: 'root',
					Title: 'Root',
					Type: 'Folder',
					Children: {
						BinderItem: [
							{
								UUID: 'chapter-1',
								Title: 'Chapter 1',
								Type: 'Text',
								Children: {
									BinderItem: [
										{
											UUID: 'scene-1-1',
											Title: 'Scene 1',
											Type: 'Text',
										},
									],
								},
							},
							{
								UUID: 'chapter-2',
								Title: 'Chapter 2',
								Type: 'Text',
							},
							{
								UUID: 'research',
								Title: 'Research',
								Type: 'Folder',
								Children: {
									BinderItem: [
										{
											UUID: 'character-notes',
											Title: 'Character Notes',
											Type: 'Text',
										},
									],
								},
							},
						],
					},
				},
			};
		});

		it('should find a top-level item', () => {
			const result = findBinderItem(mockBinder, 'chapter-1');
			expect(result).toBeDefined();
			expect(result?.UUID).toBe('chapter-1');
			expect(result?.Title).toBe('Chapter 1');
		});

		it('should find a nested item', () => {
			const result = findBinderItem(mockBinder, 'scene-1-1');
			expect(result).toBeDefined();
			expect(result?.UUID).toBe('scene-1-1');
			expect(result?.Title).toBe('Scene 1');
		});

		it('should find a deeply nested item', () => {
			const result = findBinderItem(mockBinder, 'character-notes');
			expect(result).toBeDefined();
			expect(result?.UUID).toBe('character-notes');
			expect(result?.Title).toBe('Character Notes');
		});

		it('should return null for non-existent item', () => {
			const result = findBinderItem(mockBinder, 'non-existent');
			expect(result).toBeNull();
		});

		it('should find the root item itself', () => {
			const result = findBinderItem(mockBinder, 'root');
			expect(result).toBeDefined();
			expect(result?.UUID).toBe('root');
			expect(result?.Title).toBe('Root');
		});

		it('should handle empty binder', () => {
			const emptyBinder: BinderContainer = {
				BinderItem: {
					UUID: 'empty',
					Title: 'Empty',
					Type: 'Folder',
					Children: { BinderItem: [] },
				},
			};
			const result = findBinderItem(emptyBinder, 'non-existent');
			expect(result).toBeNull();
		});
	});

	describe('Path Utilities', () => {
		const projectPath = resolve('path', 'to', 'project.scriv');

		describe('getDocumentPath', () => {
			it('should generate correct document path', () => {
				const documentId = 'ABC123';
				const result = getDocumentPath(projectPath, documentId);
				expect(result).toBe(join(projectPath, 'Files', 'Data', 'ABC123', 'content.rtf'));
			});

			it.each([...new Set(['/', sep])])(
				'should handle trailing separator %s in project path',
				(separator) => {
					const projectPathWithSlash = projectPath + separator;
					const documentId = 'ABC123';
					const result = getDocumentPath(projectPathWithSlash, documentId);
					expect(result).toBe(
						join(projectPath, 'Files', 'Data', 'ABC123', 'content.rtf')
					);
				}
			);
		});

		describe('getSynopsisPath', () => {
			it('should generate correct synopsis path', () => {
				const documentId = 'ABC123';
				const result = getSynopsisPath(projectPath, documentId);
				expect(result).toBe(join(projectPath, 'Files', 'Data', 'ABC123', 'synopsis.txt'));
			});
		});

		describe('getNotesPath', () => {
			it('should generate correct notes path', () => {
				const documentId = 'ABC123';
				const result = getNotesPath(projectPath, documentId);
				expect(result).toBe(join(projectPath, 'Files', 'Data', 'ABC123', 'notes.rtf'));
			});
		});
	});

	describe('traverseBinder', () => {
		let mockBinder: BinderContainer;
		let visitedItems: BinderItem[];

		beforeEach(() => {
			visitedItems = [];
			mockBinder = {
				BinderItem: {
					UUID: 'root',
					Title: 'Root',
					Type: 'Folder',
					Children: {
						BinderItem: [
							{
								UUID: 'chapter-1',
								Title: 'Chapter 1',
								Type: 'Text',
								Children: {
									BinderItem: [
										{
											UUID: 'scene-1-1',
											Title: 'Scene 1',
											Type: 'Text',
										},
									],
								},
							},
							{
								UUID: 'chapter-2',
								Title: 'Chapter 2',
								Type: 'Text',
							},
						],
					},
				},
			};
		});

		it('should visit all items in depth-first order', () => {
			traverseBinder(mockBinder, (item) => {
				visitedItems.push(item);
			});

			expect(visitedItems).toHaveLength(4);
			expect(visitedItems.map((item) => item.UUID)).toEqual([
				'root',
				'chapter-1',
				'scene-1-1',
				'chapter-2',
			]);
		});

		it('should visit every item regardless of callback return value', () => {
			traverseBinder(mockBinder, (item) => {
				visitedItems.push(item);
				return item.UUID === 'chapter-1';
			});

			expect(visitedItems).toHaveLength(4);
			expect(visitedItems.map((item) => item.UUID)).toEqual([
				'root',
				'chapter-1',
				'scene-1-1',
				'chapter-2',
			]);
		});

		it('should handle empty binder', () => {
			const emptyBinder: BinderContainer = {
				BinderItem: {
					UUID: 'empty',
					Title: 'Empty',
					Type: 'Folder',
					Children: { BinderItem: [] },
				},
			};

			traverseBinder(emptyBinder, (item) => {
				visitedItems.push(item);
			});

			expect(visitedItems).toHaveLength(1);
			expect(visitedItems[0].UUID).toBe('empty');
		});

		it('should provide correct depth information', () => {
			const depths: number[] = [];
			traverseBinder(mockBinder, (item, depth) => {
				visitedItems.push(item);
				depths.push(depth);
				return false;
			});

			expect(depths).toEqual([0, 1, 2, 1]);
		});
	});

	describe('readProjectTextFile', () => {
		let tempRoot: string;

		beforeEach(async () => {
			tempRoot = await mkdtemp(join(tmpdir(), 'scrivener-artifact-'));
		});

		afterEach(async () => {
			await rm(tempRoot, { recursive: true, force: true });
		});

		it.each([9, 10, 11])('enforces byte limit at %i bytes before decoding', async (bytes) => {
			const file = join(tempRoot, 'artifact.txt');
			await writeFile(file, 'a'.repeat(bytes));
			if (bytes <= 10) {
				expect(await readProjectTextFile(tempRoot, file, { maxBytes: 10 })).toBe(
					'a'.repeat(bytes)
				);
			} else {
				await expect(
					readProjectTextFile(tempRoot, file, { maxBytes: 10 })
				).rejects.toMatchObject({
					code: ErrorCode.DOCUMENT_TOO_LARGE,
					message: 'Project artifact artifact.txt is 11 bytes; the limit is 10 bytes',
					details: { size: 11, maxBytes: 10 },
				});
			}
		});

		it.each([-1, NaN, Infinity, 0.5, 64 * 1024 * 1024 + 1])(
			'rejects invalid byte limit %s',
			async (maxBytes) => {
				await expect(
					readProjectTextFile(tempRoot, join(tempRoot, 'absent'), {
						maxBytes,
						optional: true,
					})
				).rejects.toThrow(/byte limit/i);
			}
		);
	});
	describe('ProjectDataFolder', () => {
		const ID = '30000000-0000-4000-8000-000000000001';
		let tempRoot: string;
		let data: string;

		beforeEach(async () => {
			tempRoot = await mkdtemp(join(tmpdir(), 'scrivener-data-folder-'));
			data = join(tempRoot, 'Files', 'Data');
		});

		afterEach(async () => {
			await rm(tempRoot, { recursive: true, force: true });
		});

		const read = async (id = ID) =>
			(await ProjectDataFolder.open(tempRoot)).readOptionalText(id, 'synopsis.txt', {
				maxBytes: 10,
			});

		it('reads a document file and treats missing folders and files as absent', async () => {
			expect(await read()).toBeUndefined();
			await mkdir(join(data, ID), { recursive: true });
			expect(await read()).toBeUndefined();
			await writeFile(join(data, ID, 'synopsis.txt'), 'Synopsis');
			expect(await read()).toBe('Synopsis');
			expect(await read('30000000-0000-4000-8000-000000000002')).toBeUndefined();
		});

		it('enforces the byte limit', async () => {
			await mkdir(join(data, ID), { recursive: true });
			await writeFile(join(data, ID, 'synopsis.txt'), 'a'.repeat(11));
			await expect(read()).rejects.toMatchObject({ code: ErrorCode.DOCUMENT_TOO_LARGE });
		});

		it.each(['Files', 'Files/Data', `Files/Data/${ID}`, `Files/Data/${ID}/synopsis.txt`])(
			'refuses a symlink at %s',
			async (linked) => {
				const outside = await mkdtemp(join(tmpdir(), 'scrivener-data-outside-'));
				try {
					await mkdir(join(outside, 'Files', 'Data', ID), { recursive: true });
					await writeFile(join(outside, 'Files', 'Data', ID, 'synopsis.txt'), 'outside');
					const link = join(tempRoot, ...linked.split('/'));
					await mkdir(dirname(link), { recursive: true });
					await symlink(
						join(outside, ...linked.split('/')),
						link,
						linked.endsWith('.txt') ? 'file' : 'junction'
					);
					await expect(read()).rejects.toMatchObject({
						code: ErrorCode.PATH_INVALID,
						message: expect.stringMatching(/symlink/i),
					});
				} finally {
					await rm(outside, { recursive: true, force: true });
				}
			}
		);

		it('reads a folder named in another letter case as the full path check does', async () => {
			const mixedCase = 'ABCDEF00-0000-4000-8000-00000000000A';
			const folder = join(data, mixedCase.toLowerCase());
			await mkdir(folder, { recursive: true });
			await writeFile(join(folder, 'synopsis.txt'), 'Lower');
			const viaFullCheck = await readProjectTextFile(
				tempRoot,
				join(data, mixedCase, 'synopsis.txt'),
				{ maxBytes: 10, optional: true }
			);
			expect(await read(mixedCase)).toBe(viaFullCheck);
		});
	});
});
