import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runCli } from '../src/cli.ts'
import { MIN_NODE_MAJOR } from '../src/runtime-floor.ts'
import { probe, type RuntimeProbe } from '../src/runtime.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function makeIo() {
	const stdout: string[] = []
	const stderr: string[] = []
	return {
		stdout,
		stderr,
		io: {
			stdout: (line: string) => stdout.push(line),
			stderr: (line: string) => stderr.push(line),
		},
	}
}

test('probe() verifies Node >= 24, sqlite, zstd, worker_threads, and readOnly write refusal', async () => {
	const result = await probe()

	assert.equal(result.ok, true)
	assert.equal(result.nodeSupported, true)
	assert.ok(result.nodeMajor >= MIN_NODE_MAJOR)
	assert.equal(result.checks.sqlite.status, 'ok')
	assert.equal(result.checks.zstd.status, 'ok')
	assert.equal(result.checks.workerThreads.status, 'ok')
	assert.equal(result.checks.readOnlyWriteRefusal.status, 'ok')
})

test('CLI --version reports package and manifest version', async () => {
	const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
		version: string
	}
	const manifest = JSON.parse(
		readFileSync(resolve(REPO_ROOT, 'src/orca-plugin.json'), 'utf8'),
	) as { version: string }

	assert.equal(pkg.version, manifest.version)

	const capture = makeIo()
	const code = await runCli(['--version'], capture.io)

	assert.equal(code, 0)
	assert.deepEqual(capture.stderr, [])
	assert.deepEqual(capture.stdout, [`agent-ledger ${pkg.version}`])
})

test('CLI doctor --runtime --json returns passing RuntimeProbe JSON', async () => {
	const capture = makeIo()
	const code = await runCli(['doctor', '--runtime', '--json'], capture.io)

	assert.equal(code, 0)
	assert.deepEqual(capture.stderr, [])

	const parsed = JSON.parse(capture.stdout.join('\n')) as RuntimeProbe
	assert.equal(parsed.ok, true)
	assert.equal(parsed.checks.sqlite.status, 'ok')
	assert.equal(parsed.checks.zstd.status, 'ok')
	assert.equal(parsed.checks.workerThreads.status, 'ok')
	assert.equal(parsed.checks.readOnlyWriteRefusal.status, 'ok')
})

test('CLI doctor --runtime --summary prints ok summary lines', async () => {
	const capture = makeIo()
	const code = await runCli(['doctor', '--runtime', '--summary'], capture.io)

	assert.equal(code, 0)
	assert.deepEqual(capture.stderr, [])
	const text = capture.stdout.join('\n')
	assert.match(text, /status: ok/)
	assert.match(text, /sqlite: ok/)
	assert.match(text, /zstd: ok/)
	assert.match(text, /worker_threads: ok/)
	assert.match(text, /sqlite_readonly_refusal: ok/)
})

test('CLI rejects unknown commands with exit code 2', async () => {
	const capture = makeIo()
	const code = await runCli(['nope'], capture.io)

	assert.equal(code, 2)
	assert.equal(capture.stdout.length, 0)
	assert.ok(capture.stderr.length > 0)
})
