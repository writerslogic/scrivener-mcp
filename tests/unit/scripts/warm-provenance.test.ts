import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const evidence = JSON.parse(
	readFileSync('assets/c2pa-supply-chain/warm/npm-provenance.json', 'utf8')
);
const release = readFileSync('assets/c2pa-supply-chain/warm/provenance.intoto.jsonl', 'utf8');
const association = JSON.parse(readFileSync('assets/c2pa-supply-chain/upstream.json', 'utf8'))
	.sourceAssociation.warm;
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const runner = `import { validateWarmProvenance, warmReleaseSubjects } from './scripts/create-c2pa-inventory.mjs';
let text = ''; for await (const chunk of process.stdin) text += chunk;
const input = JSON.parse(text);
try {
	validateWarmProvenance(input.evidence, input.association, input.lock);
	const subjects = warmReleaseSubjects(Buffer.from(input.release), input.evidence.packages[0]);
	process.stdout.write(JSON.stringify(Object.fromEntries(subjects)));
} catch (error) { process.stdout.write(error.code); }`;
function check(value: typeof evidence, releaseText = release): string {
	return execFileSync(process.execPath, ['--input-type=module', '-e', runner], {
		input: JSON.stringify({ evidence: value, association, lock, release: releaseText }),
		encoding: 'utf8',
	});
}
it('binds the locked Warm tarball and its inventory to the attested publishing run', () => {
	const subjects = JSON.parse(check(evidence));
	const file = `warm-memory-${association.version}.tgz`;
	expect(subjects[file]).toBe(evidence.packages[0].tarballSHA256);
	expect(subjects[`${file}.cdx.json`]).toMatch(/^[a-f0-9]{64}$/);
});
it.each([
	'missing',
	'duplicate',
	'integrity',
	'commit',
	'subject',
	'tarball',
	'workflow',
	'ref',
	'run',
])('rejects %s provenance', (fault) => {
	const changed = structuredClone(evidence);
	const [item] = changed.packages;
	if (fault === 'missing') changed.packages.pop();
	if (fault === 'duplicate') changed.packages.push(item);
	if (fault === 'integrity') item.integrity = 'sha512-' + 'a'.repeat(86) + '==';
	if (fault === 'commit') item.commit = '0'.repeat(40);
	if (fault === 'subject') item.subject.digest.sha512 = '0'.repeat(128);
	if (fault === 'tarball') item.tarballSHA256 = 'not-a-digest';
	if (fault === 'workflow') item.workflow.repository = 'https://github.com/other/warm';
	if (fault === 'ref') item.workflow.ref = 'refs/heads/main';
	if (fault === 'run')
		item.run = 'https://github.com/writerslogic/warm/actions/runs/1/attempts/1';
	expect(check(changed)).toMatch(/^(?:INVALID_UPSTREAM_METADATA|UPSTREAM_VERSION_MISMATCH)$/);
});
it('rejects release provenance from another commit', () => {
	const forged = release
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const bundle = JSON.parse(line);
			const payload = Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8');
			bundle.dsseEnvelope.payload = Buffer.from(
				payload.split(association.commit).join('0'.repeat(40))
			).toString('base64');
			return JSON.stringify(bundle);
		})
		.join('\n');
	expect(check(evidence, forged)).toBe('UPSTREAM_VERSION_MISMATCH');
});
