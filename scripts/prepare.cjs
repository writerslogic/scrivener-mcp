if (!process.env.CI) {
	if (
		!require('node:fs').existsSync(
			require('node:path').join(__dirname, '../assets/c2pa-binding/binding_bg.wasm')
		)
	) {
		// Building needs the pinned Rust toolchain; without it, take the published, hash-checked file.
		const version = (command) =>
			require('node:child_process').spawnSync(command, ['--version'], { encoding: 'utf8' })
				.stdout ?? '';
		const canBuild =
			version('rustc').startsWith('rustc 1.96.0 ') &&
			version('wasm-pack').trim() === 'wasm-pack 0.14.0';
		require('node:child_process').execFileSync(
			process.execPath,
			[
				require('node:path').join(
					__dirname,
					canBuild ? 'build-c2pa-binding.mjs' : 'fetch-c2pa-binding.mjs'
				),
			],
			{ stdio: 'inherit' }
		);
	}
	require('node:child_process').execFileSync(
		process.execPath,
		[
			require('node:path').join(
				require.resolve('@typescript/native/package.json'),
				'../bin/tsc'
			),
		],
		{
			stdio: 'inherit',
		}
	);
}
