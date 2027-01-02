import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type * as NativeModule from 'warm-memory';

// A CommonJS bridge resolves from this package under both ESM and Jest's transform.
const localRequire = createRequire(__filename);

export function loadNativeBinding(): { module: typeof NativeModule; version: string } {
	const entry = localRequire.resolve('warm-memory');
	const manifest = JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8')) as {
		version?: unknown;
	};
	// The adapter is verified against the pinned 0.9 line, which still reads 0.7 and 0.8 stores; another
	// minor may change the store or API.
	if (typeof manifest.version !== 'string' || !/^0\.9\.\d+$/.test(manifest.version))
		throw new Error('Unsupported Warm package version');
	const module = localRequire('warm-memory') as typeof NativeModule;
	if (typeof module.WarmMemorySystem !== 'function')
		throw new Error('Warm native binding is unavailable');
	return { module, version: manifest.version as string };
}

/** The folder Warm is installed in, from which Warm resolves its optional model runtime. */
export function warmPackageDirectory(): string {
	return dirname(localRequire.resolve('warm-memory'));
}
