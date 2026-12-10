import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseArgs, runCli } from '../src/cli.ts'
import { RolloutBuilder, UUID_A, writeRollout } from './fixtures/codex.ts'
import { createClaudeFixture } from './fixtures/make.ts'

async function run(argv: readonly string[]): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
	const stdout: string[] = []
	const stderr: string[] = []
	const code = await runCli(argv, { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) })
	return { code, stdout, stderr }
}

test('a removed command prints one line naming its replacement and exits 2', async () => {
	const cases: [readonly string[], string][] = [
		[['waste'], 'agent-ledger waste was removed; use agent-ledger summary'],
		[['waste', '--help'], 'agent-ledger waste was removed; use agent-ledger summary'],
		[['cache', '--json'], 'agent-ledger cache was removed; use agent-ledger explain break <requestId>'],
		[['work', 'pr:o/r#1'], 'agent-ledger work was removed; use the Repos screen in the panel'],
		[['explain', 'ref', 'pr:o/r#1'], 'agent-ledger explain ref was removed; use the Repos screen in the panel'],
		[['codex', '--since', '7d'], 'agent-ledger codex was removed; use agent-ledger summary --harness codex'],
		[['skills', '--unused'], 'agent-ledger skills --unused was removed; use agent-ledger skills'],
		[['tools', '--by', 'program'], 'agent-ledger tools --by program was removed; use agent-ledger tools --by tool'],
		[['tools', '--by=program'], 'agent-ledger tools --by program was removed; use agent-ledger tools --by tool'],
	]
	for (const [argv, line] of cases) assert.deepEqual(await run(argv), { code: 2, stdout: [], stderr: [line] }, argv.join(' '))
})

test('--help lists only the kept commands, and a bare run or flags alone run summary', async () => {
	const help = (await run(['--help'])).stdout.join('\n')
	for (const gone of [' waste', ' cache', ' work', 'explain ref', ' codex', '--unused', 'program']) assert.ok(!help.includes(gone), `help has no ${gone}`)
	for (const kept of ['sync', 'doctor', 'windows', 'budget', 'summary', 'sessions', 'session <', 'tools', 'skills', 'prs', 'explain break', 'waits', 'spec lint', 'spec clauses', 'statusline record']) assert.ok(help.includes(kept), `help has ${kept}`)
	assert.equal(parseArgs([]).kind, 'summary')
	assert.equal(parseArgs(['--since', '7d', '--json']).kind, 'summary')
	assert.deepEqual(parseArgs(['summary', '--harness', 'gemini']), { kind: 'error', message: 'Invalid value for --harness: gemini (expected: claude|codex)' })
	assert.deepEqual(parseArgs(['tools', '--by', 'nope']), { kind: 'error', message: 'Invalid value for --by: nope (expected: tool|mcp)' })
})

test('summary --harness keeps one harness, and the two add up to the whole', async () => {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-cli-harness-'))
	const env = {
		AGENT_LEDGER_HOME: join(root, 'ledger'),
		AGENT_LEDGER_CLAUDE_DIR: join(root, 'claude'),
		AGENT_LEDGER_CODEX_HOME: join(root, 'codex'),
		AGENT_LEDGER_ORCA_DIR: join(root, 'orca'),
		AGENT_LEDGER_GEMINI_DIR: join(root, 'gemini'),
		AGENT_LEDGER_OPENCODE_DIR: join(root, 'opencode'),
		AGENT_LEDGER_CLAUDE_JSON: join(root, 'claude.json'),
	}
	const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
	try {
		for (const [key, dir] of Object.entries(env)) {
			if (!dir.endsWith('.json')) mkdirSync(dir, { recursive: true })
			process.env[key] = dir
		}
		createClaudeFixture(env.AGENT_LEDGER_CLAUDE_DIR)
		writeRollout(join(env.AGENT_LEDGER_CODEX_HOME, '.codex', 'sessions'), UUID_A, new RolloutBuilder(UUID_A).meta(0).turn(1).request(2, { input: 1_000, cached: 0, output: 10 }).text())
		const requests = async (harness: string[]) => {
			const out = await run(['summary', ...harness, '--json'])
			assert.equal(out.code, 0, out.stderr.join('\n'))
			return (JSON.parse(out.stdout.join('\n')) as { totals: { requests: number } }).totals.requests
		}
		const [all, claude, codex] = [await requests([]), await requests(['--harness', 'claude']), await requests(['--harness=codex'])]
		assert.equal(codex, 1)
		assert.ok(claude > 0)
		assert.equal(claude + codex, all)
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
		rmSync(root, { recursive: true, force: true })
	}
})
