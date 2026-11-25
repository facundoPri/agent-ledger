import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { privatePathsIn } from '../scripts/check-private-paths.ts'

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
