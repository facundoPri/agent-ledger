import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, beforeEach, mountWorker, test, type TestWorker } from 'orca/testing'
import { LEDGER_SUMMARY_COMMAND } from './protocol.ts'
import * as workerModule from './worker.ts'

const SENTINEL = 'SENTINEL-PRIVATE'

let worker: TestWorker | undefined
let tempRoot: string | undefined
let prevLedgerHome: string | undefined
let prevOrcaDir: string | undefined
let prevClaudeDir: string | undefined

function createMinimalOrcaFixture(orcaDir: string): void {
	const orch = new DatabaseSync(join(orcaDir, 'orchestration.db'))
	try {
		orch.exec(`
			CREATE TABLE runs (
				id TEXT PRIMARY KEY,
				objective TEXT NOT NULL,
				coordinator_orca_session_id TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE tasks (
				id TEXT PRIMARY KEY,
				parent_id TEXT,
				run_id TEXT NOT NULL,
				task_title TEXT,
				spec TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at TEXT NOT NULL,
				completed_at TEXT
			);
			CREATE TABLE dispatch_contexts (
				id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				status TEXT NOT NULL,
				failure_count INTEGER NOT NULL DEFAULT 0,
				last_failure TEXT,
				retry_of_dispatch_id TEXT,
				creator_dispatch_id TEXT,
				follow_up_of_dispatch_id TEXT,
				origin_ref TEXT,
				assignee_orca_session_id TEXT,
				creator_orca_session_id TEXT,
				depth INTEGER NOT NULL DEFAULT 1,
				created_at TEXT NOT NULL,
				dispatched_at TEXT,
				completed_at TEXT,
				last_heartbeat_at TEXT
			);
		`)
		orch
			.prepare('INSERT INTO runs (id, objective, coordinator_orca_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
			.run('run_worker_test', SENTINEL, 'sess_coord', '2026-11-25 00:00:00', '2026-11-25 00:01:00')
		orch
			.prepare('INSERT INTO tasks (id, parent_id, run_id, task_title, spec, status, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
			.run('task_worker_test', null, 'run_worker_test', SENTINEL, SENTINEL, 'completed', '2026-11-25 00:00:00', '2026-11-25 00:01:00')
		orch
			.prepare(
				`INSERT INTO dispatch_contexts (
					id, task_id, run_id, status, failure_count, last_failure,
					assignee_orca_session_id, creator_orca_session_id, depth, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				'ctx_worker_test',
				'task_worker_test',
				'run_worker_test',
				'completed',
				0,
				SENTINEL,
				'sess_worker',
				'sess_coord',
				1,
				'2026-11-25 00:00:00',
			)
	} finally {
		orch.close()
	}

	const sess = new DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
	try {
		sess.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
		const insert = sess.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
		insert.run(
			'sess_worker',
			JSON.stringify({
				title: SENTINEL,
				providerHandleChain: [{ handle: { provider: 'claude', sessionId: 'aaaa-bbbb-cccc' } }],
			}),
		)
		insert.run(
			'sess_coord',
			JSON.stringify({
				title: SENTINEL,
				providerHandleChain: [{ handle: { provider: 'claude', sessionId: 'dddd-eeee-ffff' } }],
			}),
		)
	} finally {
		sess.close()
	}
}

function createMinimalClaudeFixture(claudeDir: string): void {
	const projectDir = join(claudeDir, 'projects', 'proj-worker')
	mkdirSync(projectDir, { recursive: true })
	const lines = [
		JSON.stringify({
			parentUuid: null,
			sessionId: 'sess-worker-001',
			cwd: '/tmp/synthetic-worker',
			gitBranch: 'main',
			timestamp: '2026-11-25T00:00:00.000Z',
			message: {
				id: 'msg_worker_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5[1m]',
				content: [{ type: 'text', text: SENTINEL }],
				usage: {
					input_tokens: 1000,
					cache_read_input_tokens: 50000,
					cache_creation_input_tokens: 10000,
					cache_creation: {
						ephemeral_5m_input_tokens: 10000,
						ephemeral_1h_input_tokens: 0,
					},
					output_tokens: 500,
				},
			},
			type: 'assistant',
		}),
	]
	writeFileSync(join(projectDir, 'sess-worker-001.jsonl'), `${lines.join('\n')}\n`, 'utf8')
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error('Timed out waiting for background worker sync')
		}
		await new Promise((resolve) => setTimeout(resolve, 15))
	}
}

beforeEach(() => {
	prevLedgerHome = process.env.AGENT_LEDGER_HOME
	prevOrcaDir = process.env.AGENT_LEDGER_ORCA_DIR
	prevClaudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR
	tempRoot = mkdtempSync(join(tmpdir(), 'agent-ledger-worker-test-'))
	const orcaDir = join(tempRoot, 'orca')
	const claudeDir = join(tempRoot, 'claude')
	const ledgerHome = join(tempRoot, 'ledger')
	mkdirSync(orcaDir, { recursive: true })
	mkdirSync(claudeDir, { recursive: true })
	process.env.AGENT_LEDGER_HOME = ledgerHome
	process.env.AGENT_LEDGER_ORCA_DIR = orcaDir
	process.env.AGENT_LEDGER_CLAUDE_DIR = claudeDir
})

afterEach(async () => {
	await worker?.deactivate()
	worker = undefined
	if (prevLedgerHome === undefined) delete process.env.AGENT_LEDGER_HOME
	else process.env.AGENT_LEDGER_HOME = prevLedgerHome
	if (prevOrcaDir === undefined) delete process.env.AGENT_LEDGER_ORCA_DIR
	else process.env.AGENT_LEDGER_ORCA_DIR = prevOrcaDir
	if (prevClaudeDir === undefined) delete process.env.AGENT_LEDGER_CLAUDE_DIR
	else process.env.AGENT_LEDGER_CLAUDE_DIR = prevClaudeDir
	if (tempRoot) {
		rmSync(tempRoot, { recursive: true, force: true })
		tempRoot = undefined
	}
})

test('answers ledger.ping with a passing runtime probe', async () => {
	worker = await mountWorker(workerModule)
	const result = await worker.request('ledger.ping')

	assert.equal(result.ok, true)
	assert.equal(result.nodeSupported, true)
	assert.ok(result.nodeMajor >= 24)
	assert.equal(result.checks.sqlite.status, 'ok')
	assert.equal(result.checks.zstd.status, 'ok')
	assert.equal(result.checks.workerThreads.status, 'ok')
	assert.equal(result.checks.readOnlyWriteRefusal.status, 'ok')
	assert.deepEqual(worker.refusals, [])
})

test('syncs Orca journal and Claude summary off the request path, answers view, and posts ledger.changed', async () => {
	const orcaDir = process.env.AGENT_LEDGER_ORCA_DIR!
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	const ledgerHome = process.env.AGENT_LEDGER_HOME!
	createMinimalOrcaFixture(orcaDir)
	createMinimalClaudeFixture(claudeDir)

	worker = await mountWorker(workerModule)

	// Calling view immediately must not block on sync
	const initial = await worker.request('view', { name: 'summary' })
	assert.ok(initial.status === 'syncing' || initial.status === 'ready')

	await waitFor(
		() =>
			worker!.logs.some((line) => line.includes('orca journal synced:')) &&
			worker!.logs.some((line) => line.includes('claude synced:')),
	)

	assert.ok(worker.posts.some((p) => p.event === 'ledger.changed'))

	const ready = await worker.request('view', { name: 'summary' })
	assert.equal(ready.status, 'ready')
	assert.equal(ready.view.totals.requests, 1)
	assert.equal(ready.view.totals.claudeFamilyRequests, 1)
	// Opus 5.5: (1000*4 + 50000*0.2 + 10000*5 + 500*20) / 1e6 = 0.074
	assert.ok(ready.view.totals.claudeFamilyCostUsd !== null)
	assert.ok(Math.abs(ready.view.totals.claudeFamilyCostUsd - 0.074) < 1e-9)
	assert.ok(!JSON.stringify(ready).includes(SENTINEL))

	const syncedSummary = await worker.command(LEDGER_SUMMARY_COMMAND)
	assert.equal(
		syncedSummary,
		'Agent Ledger: $0.07 API-equiv (1 Claude requests) · 1 Orca dispatches (1 joined)',
	)
	assert.deepEqual(worker.refusals, [])

	for (const logLine of worker.logs) {
		assert.ok(!logLine.includes(SENTINEL))
	}

	const journalDir = join(ledgerHome, 'journal')
	const files = readdirSync(journalDir).filter((name) => name.endsWith('.ndjson'))
	assert.equal(files.length, 1)
	const content = readFileSync(join(journalDir, files[0]!), 'utf8')
	assert.ok(content.includes('ctx_worker_test'))
	assert.ok(!content.includes(SENTINEL))
})

test('rejects unsupported view names with invalid_params', async () => {
	worker = await mountWorker(workerModule)
	await assert.rejects(
		() => worker!.request('view', { name: 'unknown' as 'summary' }),
		(error: unknown) =>
			typeof error === 'object' &&
			error !== null &&
			(error as { code?: unknown }).code === 'invalid_params',
	)
})

test('notifies open panels with ledger.changed when initial Claude scan fails and returns error view state', async () => {
	process.env.AGENT_LEDGER_CLAUDE_DIR = join(tempRoot!, 'does-not-exist-claude')
	worker = await mountWorker(workerModule)

	await waitFor(() => worker!.logs.some((line) => line.includes('claude sync failed')))
	assert.ok(worker.posts.some((p) => p.event === 'ledger.changed'))

	const response = await worker.request('view', { name: 'summary' })
	assert.equal(response.status, 'error')
	assert.equal(response.errorName, 'ClaudeDirNotFoundError')
	assert.equal(response.view, null)

	// Fix directory and send refresh: true -> starts background retry immediately and recovers
	const recoveredDir = join(tempRoot!, 'does-not-exist-claude')
	createMinimalClaudeFixture(recoveredDir)
	const retryRes = await worker.request('view', { name: 'summary', refresh: true })
	assert.equal(retryRes.status, 'syncing')

	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
	const recovered = await worker.request('view', { name: 'summary' })
	assert.equal(recovered.status, 'ready')
	assert.equal(recovered.view.totals.requests, 1)
})
