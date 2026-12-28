// Installs the C2PA WebAssembly binding from this version's published npm package, for machines
// without the pinned Rust toolchain that `npm run build:c2pa` needs. The file is accepted only if
// it matches the artifact and source hashes recorded in assets/c2pa-binding/build.json.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkC2paBinding } from './check-c2pa-binding.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TARGET = join(ROOT, 'assets/c2pa-binding/binding_bg.wasm');
const MEMBER = 'package/assets/c2pa-binding/binding_bg.wasm';

function npm(args, cwd) {
	const cli = process.env.npm_execpath;
	return cli && /(^|[\\/])npm-cli\.js$/.test(cli)
		? execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
		: execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
				cwd,
				encoding: 'utf8',
				shell: process.platform === 'win32',
			});
}

const { name, version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'c2pa-binding-'));
try {
	// npm checks the tarball against the registry's integrity hash.
	const packed = JSON.parse(
		npm(
			[
				'pack',
				`${name}@${version}`,
				'--json',
				'--ignore-scripts',
				'--pack-destination',
				work,
			],
			work
		)
	);
	const archive = join(work, packed[0].filename);
	execFileSync('tar', ['-xzf', archive, '-C', work, MEMBER]);
	const staged = `${TARGET}.${process.pid}.tmp`;
	copyFileSync(join(work, MEMBER), staged);
	renameSync(staged, TARGET);
	try {
		await checkC2paBinding();
	} catch (error) {
		rmSync(TARGET, { force: true });
		throw new Error(
			`The published ${name}@${version} binding does not match this checkout's build.json; ` +
				'install the pinned toolchain and run npm run build:c2pa',
			{ cause: error }
		);
	}
	console.log(`C2PA binding installed from ${name}@${version} and verified`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
