import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, beforeEach, mountWorker, test, type TestWorker } from 'orca/testing'
import { syncCache } from '../sync.ts'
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
	const listingContent = [
		`- alpha-skill: ${SENTINEL} ${'a'.repeat(100)}`,
		`- unused-heavy: ${SENTINEL} ${'b'.repeat(400)}`,
	].join('\n')
	const lines = [
		JSON.stringify({
			type: 'attachment',
			sessionId: 'sess-worker-001',
			timestamp: '2026-11-25T00:00:00.000Z',
			attachment: {
				type: 'skill_listing',
				content: listingContent,
				skillCount: 2,
				isInitial: true,
				names: ['alpha-skill', 'unused-heavy'],
			},
		}),
		JSON.stringify({
			parentUuid: null,
			sessionId: 'sess-worker-001',
			cwd: '/tmp/synthetic-worker',
			gitBranch: 'main',
			attributionSkill: 'alpha-skill',
			timestamp: '2026-11-25T00:00:00.000Z',
			message: {
				id: 'msg_worker_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5[1m]',
				content: [
					{ type: 'text', text: SENTINEL },
					{
						type: 'tool_use',
						id: 'toolu_worker_skill',
						name: 'Skill',
						input: { skill: 'alpha-skill', args: SENTINEL },
					},
					{
						type: 'tool_use',
						id: 'toolu_worker_bash',
						name: 'Bash',
						input: { command: `cd /tmp && /Users/synthetic/bin/vitest run | head -n 5 # ${SENTINEL}` },
					},
				],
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
		JSON.stringify({
			parentUuid: 'u1',
			sessionId: 'sess-worker-001',
			cwd: '/tmp/synthetic-worker',
			gitBranch: 'main',
			timestamp: '2026-11-25T00:00:05.000Z',
			message: {
				role: 'user',
				content: [
					{
						type: 'tool_result',
						tool_use_id: 'toolu_worker_bash',
						content: `${SENTINEL} ${'o'.repeat(4_000)}`,
					},
				],
			},
			type: 'user',
		}),
		JSON.stringify({
			parentUuid: 'u2',
			sessionId: 'sess-worker-001',
			cwd: '/tmp/synthetic-worker',
			gitBranch: 'main',
			timestamp: '2026-11-25T00:20:00.000Z',
			message: {
				id: 'msg_worker_002',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5[1m]',
				content: [{ type: 'text', text: SENTINEL }],
				usage: {
					input_tokens: 0,
					cache_read_input_tokens: 11000,
					cache_creation_input_tokens: 50000,
					cache_creation: {
						ephemeral_5m_input_tokens: 50000,
						ephemeral_1h_input_tokens: 0,
					},
					output_tokens: 200,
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
	assert.equal(ready.view.view, 'summary')
	if (ready.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(ready.view.totals.requests, 2)
	assert.equal(ready.view.totals.claudeFamilyRequests, 2)
	// msg_worker_001: 0.074; msg_worker_002: (11000*0.2 + 50000*5 + 200*20) / 1e6 = 0.2562 -> total = 0.3302
	assert.ok(ready.view.totals.claudeFamilyCostUsd !== null)
	assert.ok(Math.abs(ready.view.totals.claudeFamilyCostUsd - 0.3302) < 1e-9)
	assert.ok(!JSON.stringify(ready).includes(SENTINEL))

	const cacheReady = await worker.request('view', { name: 'cache' })
	assert.equal(cacheReady.status, 'ready')
	assert.equal(cacheReady.view.view, 'cache')
	if (cacheReady.view.view !== 'cache') throw new Error('Expected cache view')
	assert.equal(cacheReady.view.totals.breaks, 1)
	assert.equal(cacheReady.view.totals.partialBreaks, 1)
	// P(0)=61,000, R(1)=11,000 -> L=50,000, rewrite=50,000 -> waste = 50,000 * (5 - 0.2) / 1e6 = 0.24
	assert.ok(cacheReady.view.totals.wasteUsd !== null)
	assert.ok(Math.abs(cacheReady.view.totals.wasteUsd - 0.24) < 1e-9)
	assert.equal(cacheReady.view.worstBreaks[0]?.cause, 'ttl_expiry')
	assert.ok(!JSON.stringify(cacheReady).includes(SENTINEL))

	const toolsReady = await worker.request('view', { name: 'tools', by: 'program' })
	assert.equal(toolsReady.status, 'ready')
	assert.equal(toolsReady.view.view, 'tools')
	if (toolsReady.view.view !== 'tools') throw new Error('Expected tools view')
	assert.equal(toolsReady.view.by, 'program')
	assert.equal(toolsReady.view.totals.calls, 1)
	assert.equal(toolsReady.view.rows[0]?.key, 'vitest')
	assert.equal(toolsReady.view.rows[0]?.pipedCalls, 1)
	assert.ok(JSON.stringify(toolsReady).length < 1_048_576)
	assert.ok(!JSON.stringify(toolsReady).includes(SENTINEL))

	const skillsAll = await worker.request('view', { name: 'skills' })
	assert.equal(skillsAll.status, 'ready')
	assert.equal(skillsAll.view.view, 'skills')
	if (skillsAll.view.view !== 'skills') throw new Error('Expected skills view')
	assert.equal(skillsAll.view.unusedOnly, false)
	assert.equal(skillsAll.view.totals.distinctCatalogs, 1)
	assert.equal(skillsAll.view.totals.listedSkills, 2)
	assert.equal(skillsAll.view.totals.invocations, 1)
	assert.equal(skillsAll.view.rows.length, 2)
	const alphaRow = skillsAll.view.rows.find((r) => r.name === 'alpha-skill')
	const unusedRow = skillsAll.view.rows.find((r) => r.name === 'unused-heavy')
	assert.ok(alphaRow && unusedRow)
	assert.equal(alphaRow.taxCostUsd, 0)
	assert.ok((alphaRow.workCostUsd ?? 0) > 0)
	assert.ok((unusedRow.taxCostUsd ?? 0) > 0)
	assert.ok(JSON.stringify(skillsAll).length < 1_048_576)
	assert.ok(!JSON.stringify(skillsAll).includes(SENTINEL))

	const skillsUnused = await worker.request('view', { name: 'skills', unusedOnly: true })
	assert.equal(skillsUnused.status, 'ready')
	assert.equal(skillsUnused.view.view, 'skills')
	if (skillsUnused.view.view !== 'skills') throw new Error('Expected skills view')
	assert.equal(skillsUnused.view.unusedOnly, true)
	assert.deepEqual(
		skillsUnused.view.rows.map((r) => r.name),
		['unused-heavy'],
	)
	assert.ok(!JSON.stringify(skillsUnused).includes(SENTINEL))

	const wasteReady = await worker.request('view', { name: 'waste' })
	assert.equal(wasteReady.status, 'ready')
	assert.equal(wasteReady.view.view, 'waste')
	if (wasteReady.view.view !== 'waste') throw new Error('Expected waste view')
	assert.equal(wasteReady.view.totals.requestsInRange, 2)
	// Fixture has a 20m 5m-TTL break rewriting 50k tokens vs 10k cold write -> 5m->1h net = +$0.21 > 0.
	assert.equal(wasteReady.view.totals.ttlSwitchesRecommended, 1)
	const ttlDriver = wasteReady.view.drivers.find((d) => d.kind === 'ttl_change')
	assert.ok(ttlDriver && ttlDriver.netUsd > 0)
	assert.ok(wasteReady.view.drivers.some((d) => d.sourceView === 'skills'))
	assert.ok(JSON.stringify(wasteReady).length < 1_048_576)
	assert.ok(!JSON.stringify(wasteReady).includes(SENTINEL))

	// Optional range filtering works purely in-memory off the sync path.
	const wasteScoped = await worker.request('view', {
		name: 'waste',
		range: { since: '2026-11-25T00:10:00Z', until: '2026-11-25T01:00:00Z' },
	})
	assert.equal(wasteScoped.status, 'ready')
	assert.equal(wasteScoped.view.view, 'waste')
	if (wasteScoped.view.view !== 'waste') throw new Error('Expected waste view')
	assert.equal(wasteScoped.view.totals.requestsInRange, 1)

	const summaryEmptyRange = await worker.request('view', {
		name: 'summary',
		range: { since: '2026-11-01', until: '2026-11-02' },
	})
	assert.equal(summaryEmptyRange.status, 'ready')
	assert.equal(summaryEmptyRange.view.view, 'summary')
	if (summaryEmptyRange.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(summaryEmptyRange.view.totals.requests, 0)

	const waste7d = await worker.request('view', { name: 'waste', range: '7d' })
	assert.equal(waste7d.status, 'ready')
	assert.equal(waste7d.view.view, 'waste')
	if (waste7d.view.view !== 'waste') throw new Error('Expected waste view')
	assert.equal(waste7d.view.range.preset, '7d')
	assert.equal(waste7d.view.spanDays, 7)
	assert.equal(waste7d.view.spanWeeks, 1)

	const syncedSummary = await worker.command(LEDGER_SUMMARY_COMMAND)
	assert.equal(
		syncedSummary,
		'Agent Ledger: $0.33 API-equiv (2 Claude requests) · 1 Orca dispatches (1 joined)',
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

test('rejects unsupported view names and tools groupings with invalid_params', async () => {
	worker = await mountWorker(workerModule)
	await assert.rejects(
		() => worker!.request('view', { name: 'unknown' as 'summary' }),
		(error: unknown) =>
			typeof error === 'object' &&
			error !== null &&
			(error as { code?: unknown }).code === 'invalid_params',
	)
	await assert.rejects(
		() => worker!.request('view', { name: 'tools', by: 'bad' as 'tool' }),
		(error: unknown) =>
			typeof error === 'object' &&
			error !== null &&
			(error as { code?: unknown }).code === 'invalid_params',
	)
	await assert.rejects(
		() =>
			worker!.request('view', {
				name: 'skills',
				unusedOnly: 'yes' as unknown as boolean,
			}),
		(error: unknown) =>
			typeof error === 'object' &&
			error !== null &&
			(error as { code?: unknown }).code === 'invalid_params',
	)
	await assert.rejects(
		() =>
			worker!.request('view', {
				name: 'summary',
				unusedOnly: true,
			} as unknown as { name: 'summary' }),
		(error: unknown) =>
			typeof error === 'object' &&
			error !== null &&
			(error as { code?: unknown }).code === 'invalid_params',
	)
	await assert.rejects(
		() =>
			worker!.request('view', {
				name: 'waste',
				range: '99d' as unknown as '7d',
			}),
		(error: unknown) =>
			typeof error === 'object' &&
			error !== null &&
			(error as { code?: unknown }).code === 'invalid_params',
	)
	await assert.rejects(
		() =>
			worker!.request('view', {
				name: 'waste',
				range: { since: '2026-11-25', until: '2026-11-20' },
			}),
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
	assert.equal(recovered.view.view, 'summary')
	if (recovered.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(recovered.view.totals.requests, 2)

	const recoveredCache = await worker.request('view', { name: 'cache' })
	assert.equal(recoveredCache.status, 'ready')
	assert.equal(recoveredCache.view.view, 'cache')
	if (recoveredCache.view.view !== 'cache') throw new Error('Expected cache view')
	assert.equal(recoveredCache.view.totals.breaks, 1)
})

test('worker uses cache.db and cleanly reopens after an external sync --rebuild', async () => {
	const orcaDir = process.env.AGENT_LEDGER_ORCA_DIR!
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	const ledgerHome = process.env.AGENT_LEDGER_HOME!
	createMinimalOrcaFixture(orcaDir)
	createMinimalClaudeFixture(claudeDir)

	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	const dbPath = join(ledgerHome, 'cache.db')
	const initialStat = statSync(dbPath)
	assert.equal(initialStat.mode & 0o777, 0o600)

	const before = await worker.request('view', { name: 'summary' })
	assert.equal(before.status, 'ready')
	assert.equal(before.view.view, 'summary')
	if (before.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(before.view.totals.requests, 2)

	// Append a third request and trigger an external atomic rebuild while the worker handle is open.
	const transcriptPath = join(claudeDir, 'projects', 'proj-worker', 'sess-worker-001.jsonl')
	const extraLine = JSON.stringify({
		parentUuid: 'u3',
		sessionId: 'sess-worker-001',
		cwd: '/tmp/synthetic-worker',
		gitBranch: 'main',
		timestamp: '2026-11-25T00:21:00.000Z',
		message: {
			id: 'msg_worker_003',
			type: 'message',
			role: 'assistant',
			model: 'claude-opus-5-5[1m]',
			content: [{ type: 'text', text: SENTINEL }],
			usage: {
				input_tokens: 100,
				cache_read_input_tokens: 61_000,
				cache_creation_input_tokens: 500,
				cache_creation: {
					ephemeral_5m_input_tokens: 500,
					ephemeral_1h_input_tokens: 0,
				},
				output_tokens: 100,
			},
		},
		type: 'assistant',
	})
	appendFileSync(transcriptPath, `${extraLine}\n`, 'utf8')

	const rebuilt = await syncCache({ claudeDir, ledgerHome, rebuild: true })
	assert.equal(rebuilt.mode, 'rebuild')
	const rebuiltStat = statSync(dbPath)
	assert.notEqual(rebuiltStat.ino, initialStat.ino)

	const logCountBeforeRefresh = worker.logs.filter((line) => line.includes('claude synced:')).length
	const refreshRes = await worker.request('view', { name: 'summary', refresh: true })
	assert.equal(refreshRes.status, 'syncing')

	await waitFor(
		() =>
			worker!.logs.filter((line) => line.includes('claude synced:')).length > logCountBeforeRefresh,
	)

	const after = await worker.request('view', { name: 'summary' })
	assert.equal(after.status, 'ready')
	assert.equal(after.view.view, 'summary')
	if (after.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(after.view.totals.requests, 3)
	assert.ok(!JSON.stringify(after).includes(SENTINEL))
})
