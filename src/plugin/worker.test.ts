import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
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
	tempRoot = mkdtempSync(join(tmpdir(), 'agent-ledger-worker-test-'))
	const orcaDir = join(tempRoot, 'orca')
	const ledgerHome = join(tempRoot, 'ledger')
	mkdirSync(orcaDir, { recursive: true })
	process.env.AGENT_LEDGER_HOME = ledgerHome
	process.env.AGENT_LEDGER_ORCA_DIR = orcaDir
})

afterEach(async () => {
	await worker?.deactivate()
	worker = undefined
	if (prevLedgerHome === undefined) {
		delete process.env.AGENT_LEDGER_HOME
	} else {
		process.env.AGENT_LEDGER_HOME = prevLedgerHome
	}
	if (prevOrcaDir === undefined) {
		delete process.env.AGENT_LEDGER_ORCA_DIR
	} else {
		process.env.AGENT_LEDGER_ORCA_DIR = prevOrcaDir
	}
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

test('registers ledger.summary command and syncs Orca journal off the request path on activate', async () => {
	const orcaDir = process.env.AGENT_LEDGER_ORCA_DIR!
	const ledgerHome = process.env.AGENT_LEDGER_HOME!
	mkdirSync(orcaDir, { recursive: true })
	createMinimalOrcaFixture(orcaDir)

	worker = await mountWorker(workerModule)

	const immediateSummary = await worker.command(LEDGER_SUMMARY_COMMAND)
	assert.equal(typeof immediateSummary, 'string')
	assert.ok(String(immediateSummary).length > 0)

	await waitFor(() => worker!.logs.some((line) => line.includes('orca journal synced:')))

	const syncedSummary = await worker.command(LEDGER_SUMMARY_COMMAND)
	assert.equal(syncedSummary, 'Agent Ledger: 1 Orca dispatches (1 joined)')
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
