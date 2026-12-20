import { metadataViewpoint } from '../../../src/services/editorial/narrative-analysis.js';

describe('viewpoint from Scrivener custom metadata', () => {
	it.each([
		[{ pov: 'Mara' }, 'Mara'],
		[{ POV_Character: ' Tomas Reyes ' }, 'Tomas Reyes'],
		[{ pointofview: 'Ana' }, 'Ana'],
		[{ status: 'Draft', viewpoint: 'Ana' }, 'Ana'],
	])('reads %j', (metadata, expected) => {
		expect(metadataViewpoint(metadata)).toBe(expected);
	});

	it.each([
		[{}],
		[{ pov: '' }],
		[{ pov: 'Third limited' }],
		[{ pov: '1st person' }],
		[{ location: 'Mara' }],
		[{ pov: 'x'.repeat(129) }],
		[{ pov: '3' }],
		[{ pov: '5C1A2B3D-0E4F-4A5B-8C6D-7E8F9A0B1C2D' }],
	])('ignores %j', (metadata) => {
		expect(metadataViewpoint(metadata)).toBeUndefined();
	});

	it('accepts a name at the 128-character limit', () => {
		expect(metadataViewpoint({ pov: 'x'.repeat(128) })).toBe('x'.repeat(128));
	});
});
