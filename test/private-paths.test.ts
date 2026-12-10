import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { addedLines, privateContentIn, privatePathsIn } from '../scripts/check-private-paths.ts'

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/check-private-paths.ts')

test('privatePathsIn flags the private folders and nothing else', () => {
	assert.deepEqual(
		privatePathsIn(['src/a.ts', 'local/x.json', 'fixtures/private/t.jsonl', 'fixtures/public/t.jsonl', 'docs/local/n.md', '.scratch/n', '.orca/s']),
		['local/x.json', 'fixtures/private/t.jsonl', '.scratch/n', '.orca/s'],
	)
})

test('the script rejects staged private files and a diff range that adds them', () => {
	const dir = mkdtempSync(join(tmpdir(), 'private-paths-'))
	try {
		const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env })
		const run = (...args: string[]) => spawnSync('node', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', env })
		git('init', '-q')
		writeFileSync(join(dir, 'ok.txt'), 'ok')
		git('add', 'ok.txt')
		assert.equal(run().status, 0)
		git('commit', '-qm', 'base')
		mkdirSync(join(dir, 'local'))
		writeFileSync(join(dir, 'local', 'secret.json'), '{}')
		git('add', '-f', 'local/secret.json')
		const staged = run()
		assert.equal(staged.status, 1)
		assert.match(staged.stderr, /local\/secret\.json/)
		git('commit', '-qm', 'bad')
		assert.equal(run('HEAD~1...HEAD').status, 1)
		assert.equal(run('HEAD...HEAD').status, 0)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// Built from parts so this file never holds a string the check rejects.
const me = { home: '/Users/' + 'janedoe', user: 'janedoe', email: 'jane' + '@example.org' }

test('privateContentIn flags the runner\'s identity and credentials, and lets synthetic values through', () => {
	const flagged = [
		[`cwd: '${me.home}/code/app'`, 'your home folder path'],
		['/home/' + me.user + '/x', 'your user name in a path'],
		[`author: ${me.email.toUpperCase()}`, 'your git email'],
		['sk-ant-' + 'oat01-' + 'a'.repeat(80), 'Anthropic key or OAuth token'],
		['token=' + 'ghp_' + 'A'.repeat(36), 'GitHub token'],
		['see https://linear' + '.app/acme/issue/ACM-1/x', 'Linear link'],
		['-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', 'private key'],
	] as const
	for (const [line, why] of flagged) assert.equal(privateContentIn(line, me), why, line)
	for (const line of ["'/Users/someone/orca'", '/Users/janedoe2/x', "const TOKEN = 'sk-ant-oat01-SYNTHETIC-TOKEN-never-on-disk'", 'Ticket FAC-12.', 't@example.com']) {
		assert.equal(privateContentIn(line, me), null, line)
	}
	assert.equal(privateContentIn('/Users/x', { home: '', user: '', email: '' }), null, 'an unknown identity matches nothing')
})

test('addedLines reads only added lines, with their file', () => {
	const patch = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-old', '+new', '++plus', 'diff --git a/b.md b/b.md', 'new file mode 100644', '--- /dev/null', '+++ b/b.md', '@@ -0,0 +1 @@', '+hello'].join('\n')
	assert.deepEqual(addedLines(patch), [
		{ path: 'a.ts', line: 'new' },
		{ path: 'a.ts', line: '+plus' },
		{ path: 'b.md', line: 'hello' },
	])
})

test('the script rejects a staged line with the committer\'s email', () => {
	const dir = mkdtempSync(join(tmpdir(), 'private-content-'))
	try {
		const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env })
		git('init', '-q')
		git('config', 'user.email', me.email)
		writeFileSync(join(dir, 'notes.md'), `contact ${me.email}\n`)
		git('add', 'notes.md')
		const result = spawnSync('node', [SCRIPT], { cwd: dir, encoding: 'utf8', env })
		assert.equal(result.status, 1)
		assert.match(result.stderr, /notes\.md: your git email/)
		assert.doesNotMatch(result.stderr, new RegExp(me.email), 'the leaked value is not printed')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
