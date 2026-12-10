import {
	appendFileSync,
	existsSync,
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
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { mock } from 'node:test'
import { Worker } from 'node:worker_threads'
import {
	afterEach,
	assert,
	beforeEach,
	mockHost,
	mountWorker,
	test,
	type TestWorker,
} from 'orca/testing'
import { ALL_TIME_RANGE } from '../engine/range.ts'
import { getLocalDayBounds } from '../engine/status.ts'
import { syncCache } from '../sync.ts'
import { MAX_VIEW_RESPONSE_BYTES } from './paging.ts'
import { LEDGER_SUMMARY_COMMAND, STATUS_BAR_ITEM_ID } from './protocol.ts'
import * as workerModule from './worker.ts'

// Fixtures sit at the start of today and run-outs land hours ahead, so the local time of day changes what the views report.
// Pin it to 12:xx by picking the fixed-offset zone where the current UTC hour is noon. TZ is process-wide, so the sync thread sees it too.
const LOCAL_HOUR = 12
const utcOffsetHours = (((LOCAL_HOUR - new Date().getUTCHours() + 12) % 24) + 24) % 24 - 12
process.env.TZ = utcOffsetHours === 0 ? 'Etc/GMT' : `Etc/GMT${utcOffsetHours > 0 ? '-' : '+'}${Math.abs(utcOffsetHours)}`

const SENTINEL = 'SENTINEL-PRIVATE'

let worker: TestWorker | undefined
let tempRoot: string | undefined
let prevHome: string | undefined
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

function createMinimalClaudeFixture(
	claudeDir: string,
	options?: {
		readonly baseAtMs?: number
		readonly cwd?: string
		readonly projectSlug?: string
		readonly sessionId?: string
		readonly idPrefix?: string
	},
): void {
	const projectSlug = options?.projectSlug ?? 'proj-worker'
	const sessionId = options?.sessionId ?? 'sess-worker-001'
	const idPrefix = options?.idPrefix ?? 'msg_worker'
	const cwd = options?.cwd ?? '/tmp/synthetic-worker'
	const baseAtMs = options?.baseAtMs ?? getLocalDayBounds(Date.now()).startMs + 60_000

	const projectDir = join(claudeDir, 'projects', projectSlug)
	mkdirSync(projectDir, { recursive: true })
	const listingContent = [
		`- alpha-skill: ${SENTINEL} ${'a'.repeat(100)}`,
		`- unused-heavy: ${SENTINEL} ${'b'.repeat(400)}`,
	].join('\n')
	const lines = [
		JSON.stringify({
			type: 'attachment',
			sessionId,
			timestamp: new Date(baseAtMs).toISOString(),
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
			sessionId,
			cwd,
			gitBranch: 'main',
			attributionSkill: 'alpha-skill',
			timestamp: new Date(baseAtMs).toISOString(),
			message: {
				id: `${idPrefix}_001`,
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
			sessionId,
			cwd,
			gitBranch: 'main',
			timestamp: new Date(baseAtMs + 5_000).toISOString(),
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
			sessionId,
			cwd,
			gitBranch: 'main',
			timestamp: new Date(baseAtMs + 20 * 60_000).toISOString(),
			message: {
				id: `${idPrefix}_002`,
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
	writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
}

// The first tick also syncs Codex and builds the snapshot; on a loaded machine it has run past 2 s. A real hang still fails.
async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error('Timed out waiting for background worker sync')
		}
		await new Promise((resolve) => setTimeout(resolve, 15))
	}
}

beforeEach(() => {
	prevHome = process.env.HOME
	prevLedgerHome = process.env.AGENT_LEDGER_HOME
	prevOrcaDir = process.env.AGENT_LEDGER_ORCA_DIR
	prevClaudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR
	tempRoot = mkdtempSync(join(tmpdir(), 'agent-ledger-worker-test-'))
	const orcaDir = join(tempRoot, 'orca')
	const claudeDir = join(tempRoot, 'claude')
	const ledgerHome = join(tempRoot, 'ledger')
	mkdirSync(orcaDir, { recursive: true })
	mkdirSync(claudeDir, { recursive: true })
	process.env.HOME = tempRoot
	process.env.AGENT_LEDGER_HOME = ledgerHome
	process.env.AGENT_LEDGER_ORCA_DIR = orcaDir
	process.env.AGENT_LEDGER_CLAUDE_DIR = claudeDir
})

afterEach(async () => {
	await worker?.deactivate()
	worker = undefined
	if (prevHome === undefined) delete process.env.HOME
	else process.env.HOME = prevHome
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
	const baseAtMs = getLocalDayBounds(Date.now()).startMs + 60_000
	const wasteScoped = await worker.request('view', {
		name: 'waste',
		range: {
			since: new Date(baseAtMs + 10 * 60_000).toISOString(),
			until: new Date(baseAtMs + 60 * 60_000).toISOString(),
		},
	})
	assert.equal(wasteScoped.status, 'ready')
	assert.equal(wasteScoped.view.view, 'waste')
	if (wasteScoped.view.view !== 'waste') throw new Error('Expected waste view')
	assert.equal(wasteScoped.view.totals.requestsInRange, 1)

	const summaryEmptyRange = await worker.request('view', {
		name: 'summary',
		range: { since: '2020-01-01', until: '2020-01-02' },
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

	const statusBarCalls = worker.host.callsOf('statusBar.update') as {
		id: string
		text?: string
		tone?: string
		tooltip?: string
	}[]
	assert.ok(statusBarCalls.length >= 1)
	const latestBar = statusBarCalls.at(-1)!
	assert.equal(latestBar.id, STATUS_BAR_ITEM_ID)
	assert.equal(latestBar.text, '$0.33 today')
	assert.equal(latestBar.tone, 'neutral')

	const syncedSummary = await worker.command(LEDGER_SUMMARY_COMMAND)
	assert.equal(syncedSummary, latestBar.text)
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

test('debounces agent.status.changed done events by 5s, syncs, posts ledger.changed, and updates status bar + ledger.summary', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	const baseAtMs = getLocalDayBounds(Date.now()).startMs + 60_000
	createMinimalClaudeFixture(claudeDir, { baseAtMs })

	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	const initialSyncLogs = worker.logs.filter((line) => line.includes('claude synced:')).length
	const initialPosts = worker.posts.filter((p) => p.event === 'ledger.changed').length
	assert.equal(await worker.command(LEDGER_SUMMARY_COMMAND), '$0.33 today')

	// Append a third request ($1.00 = 200k 5m write on claude-opus-5-5 -> $1.33 today).
	const transcriptPath = join(claudeDir, 'projects', 'proj-worker', 'sess-worker-001.jsonl')
	const extraLine = JSON.stringify({
		parentUuid: 'u3',
		sessionId: 'sess-worker-001',
		cwd: '/tmp/synthetic-worker',
		gitBranch: 'main',
		timestamp: new Date(baseAtMs + 25 * 60_000).toISOString(),
		message: {
			id: 'msg_worker_003',
			type: 'message',
			role: 'assistant',
			model: 'claude-opus-5-5[1m]',
			content: [{ type: 'text', text: SENTINEL }],
			usage: {
				input_tokens: 0,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 200_000,
				cache_creation: {
					ephemeral_5m_input_tokens: 200_000,
					ephemeral_1h_input_tokens: 0,
				},
				output_tokens: 0,
			},
		},
		type: 'assistant',
	})
	appendFileSync(transcriptPath, `${extraLine}\n`, 'utf8')

	mock.timers.enable({ apis: ['setTimeout'] })
	try {
		// Non-done state must not trigger a sync.
		await worker.emit('agent.status.changed', {
			workspaceId: null,
			paneKey: 'tab-1:pane-1',
			state: 'working',
			receivedAt: Date.now(),
		})
		mock.timers.tick(10_000)
		assert.equal(
			worker.logs.filter((line) => line.includes('claude synced:')).length,
			initialSyncLogs,
		)

		// First done arms a 5s debounce; 4,999ms later it must not have fired yet.
		await worker.emit('agent.status.changed', {
			workspaceId: null,
			paneKey: 'tab-1:pane-1',
			state: 'done',
			receivedAt: Date.now(),
		})
		mock.timers.tick(4_999)
		assert.equal(
			worker.logs.filter((line) => line.includes('claude synced:')).length,
			initialSyncLogs,
		)

		// Second done resets the 5s timer; another 4,999ms later it still must not have fired.
		await worker.emit('agent.status.changed', {
			workspaceId: null,
			paneKey: 'tab-1:pane-2',
			state: 'done',
			receivedAt: Date.now(),
		})
		mock.timers.tick(4_999)
		assert.equal(
			worker.logs.filter((line) => line.includes('claude synced:')).length,
			initialSyncLogs,
		)

		// Completing the 5,000ms debounce triggers exactly one sync.
		mock.timers.tick(1)
	} finally {
		mock.timers.reset()
	}

	await waitFor(
		() => worker!.logs.filter((line) => line.includes('claude synced:')).length > initialSyncLogs,
	)

	assert.equal(
		worker.logs.filter((line) => line.includes('claude synced:')).length,
		initialSyncLogs + 1,
	)
	assert.ok(worker.posts.filter((p) => p.event === 'ledger.changed').length > initialPosts)

	const statusCalls = worker.host.callsOf('statusBar.update') as {
		id: string
		text?: string
	}[]
	const latestBar = statusCalls.at(-1)!
	assert.equal(latestBar.id, STATUS_BAR_ITEM_ID)
	assert.equal(latestBar.text, '$1.33 today')
	assert.equal(await worker.command(LEDGER_SUMMARY_COMMAND), '$1.33 today')

	const updated = await worker.request('view', { name: 'summary' })
	assert.equal(updated.status, 'ready')
	assert.equal(updated.view.view, 'summary')
	if (updated.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(updated.view.totals.requests, 3)
	assert.deepEqual(worker.refusals, [])
})

test('deactivate clears pending debounced agent.status.changed sync and event listeners cleanly', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	createMinimalClaudeFixture(claudeDir)

	worker = await mountWorker(workerModule)
	const target = worker
	await waitFor(() => target.logs.some((line) => line.includes('claude synced:')))
	const syncLogsBefore = target.logs.filter((line) => line.includes('claude synced:')).length
	assert.equal(syncLogsBefore, 1)

	mock.timers.enable({ apis: ['setTimeout'] })
	try {
		await target.emit('agent.status.changed', {
			workspaceId: null,
			paneKey: 'tab-1:pane-9',
			state: 'done',
			receivedAt: Date.now(),
		})
		await target.deactivate()
		worker = undefined
		mock.timers.tick(10_000)
	} finally {
		mock.timers.reset()
	}

	await new Promise((resolve) => setTimeout(resolve, 20))
	const syncLogsAfter = target.logs.filter((line) => line.includes('claude synced:')).length
	assert.equal(syncLogsAfter, syncLogsBefore)
})

test('unchanged agent.status.changed done sync still posts ledger.changed without requiring file mutations', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	createMinimalClaudeFixture(claudeDir)

	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
	const postsBefore = worker.posts.filter((p) => p.event === 'ledger.changed').length

	mock.timers.enable({ apis: ['setTimeout'] })
	try {
		await worker.emit('agent.status.changed', {
			workspaceId: null,
			paneKey: 'tab-1:pane-3',
			state: 'done',
			receivedAt: Date.now(),
		})
		mock.timers.tick(5_000)
	} finally {
		mock.timers.reset()
	}

	await waitFor(
		() => worker!.posts.filter((p) => p.event === 'ledger.changed').length > postsBefore,
	)
	assert.equal(worker.posts.filter((p) => p.event === 'ledger.changed').length, postsBefore + 1)
	assert.deepEqual(worker.refusals, [])
})

function appendThirdRequest(claudeDir: string): void {
	const line = JSON.stringify({
		parentUuid: 'u3',
		sessionId: 'sess-worker-001',
		cwd: '/tmp/synthetic-worker',
		gitBranch: 'main',
		timestamp: new Date(getLocalDayBounds(Date.now()).startMs + 25 * 60_000).toISOString(),
		message: {
			id: 'msg_worker_003',
			type: 'message',
			role: 'assistant',
			model: 'claude-opus-5-5[1m]',
			content: [{ type: 'text', text: SENTINEL }],
			usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 },
		},
		type: 'assistant',
	})
	appendFileSync(join(claudeDir, 'projects', 'proj-worker', 'sess-worker-001.jsonl'), `${line}\n`, 'utf8')
}

/** Another process holds the cache write lock, so a sync that changed files waits on it (up to 30 s, `DEFAULT_CACHE_LOCK_TIMEOUT_MS`). */
function holdCacheLock(): () => void {
	const lock = join(process.env.AGENT_LEDGER_HOME!, '.cache.lock')
	writeFileSync(lock, `${process.pid}:0:held`)
	return () => rmSync(lock, { force: true })
}

/** One transcript with `count` priced requests, heavy enough that loading it and building the views takes a while. */
function createLargeClaudeFixture(claudeDir: string, count: number): void {
	const projectDir = join(claudeDir, 'projects', 'proj-large')
	mkdirSync(projectDir, { recursive: true })
	const baseAtMs = Date.now() - 2 * 86_400_000
	const lines: string[] = []
	for (let i = 0; i < count; i += 1) {
		lines.push(
			JSON.stringify({
				parentUuid: `u${i}`,
				sessionId: 'sess-large',
				cwd: '/tmp/synthetic-large',
				gitBranch: 'main',
				timestamp: new Date(baseAtMs + i * 1_000).toISOString(),
				message: {
					id: `msg_large_${i}`,
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'tool_use', id: `toolu_large_${i}`, name: 'Bash', input: { command: `bun test ${i % 50}` } }],
					usage: { input_tokens: 10, cache_read_input_tokens: 1_000 + i, cache_creation_input_tokens: 100, output_tokens: 20 },
				},
				type: 'assistant',
			}),
		)
	}
	writeFileSync(join(projectDir, 'sess-large.jsonl'), `${lines.join('\n')}\n`, 'utf8')
}

test('the request thread keeps its event loop free while a sync loads the corpus and builds the views', async () => {
	createLargeClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!, 12_000)
	let maxGapMs = 0
	let last = performance.now()
	const probe = setInterval(() => {
		const now = performance.now()
		maxGapMs = Math.max(maxGapMs, now - last)
		last = now
	}, 5)
	try {
		const startedAt = performance.now()
		worker = await mountWorker(workerModule)
		await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')), 60_000)
		const syncMs = performance.now() - startedAt
		const build = Number(/build=(\d+)ms/.exec(worker.logs.find((line) => line.includes('claude synced:'))!)?.[1])
		assert.ok(build >= 200, `the fixture is heavy enough to block a thread (view build ${build} ms)`)
		assert.ok(maxGapMs < Math.max(build / 2, 100), `longest stall ${maxGapMs.toFixed(0)} ms during a ${syncMs.toFixed(0)} ms sync with a ${build} ms build`)
	} finally {
		clearInterval(probe)
	}
})

test('answers ping, views and plan at once while a sync waits, and builds a missed view after it lands', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	createMinimalClaudeFixture(claudeDir)
	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
	const built = await worker.request('view', { name: 'waste', range: '7d' })
	assert.equal(built.status, 'ready')

	const release = holdCacheLock()
	try {
		appendThirdRequest(claudeDir)
		const refresh = await worker.request('view', { name: 'summary', refresh: true })
		assert.equal(refresh.status, 'syncing')
		assert.equal(refresh.view?.view, 'summary', 'the last summary stays on screen during the sync')

		const startedAt = Date.now()
		const ping = await worker.request('ledger.ping')
		assert.equal(ping.ok, true)
		const cached = await worker.request('view', { name: 'waste', range: '7d' })
		assert.equal(cached.status, 'ready', 'a view built before the sync answers from the cache')
		assert.deepEqual(cached.view, built.view)
		// The worker no longer precomputes Cache, so it is built on demand, behind the sync.
		const missed = await worker.request('view', { name: 'cache' })
		assert.equal(missed.status, 'syncing')
		assert.equal(missed.view, null)
		const plan = await worker.request('plan', {})
		assert.notEqual(plan.status, 'error')
		assert.ok(Date.now() - startedAt < 1_000, 'no handler waited for the sync holding the lock')
		assert.equal(worker.logs.filter((line) => line.includes('claude synced:')).length, 1, 'the sync is still waiting')
	} finally {
		release()
	}

	await waitFor(() => worker!.logs.filter((line) => line.includes('claude synced:')).length === 2, 8_000)
	const summary = await worker.request('view', { name: 'summary' })
	assert.equal(summary.status, 'ready')
	if (summary.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(summary.view.totals.requests, 3)
	const cache = await worker.request('view', { name: 'cache' })
	assert.equal(cache.status, 'ready')
	assert.equal(cache.view.view, 'cache')
	assert.deepEqual(worker.refusals, [])
})

test('a cap saved during a sync answers with the new cap at once', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	createMinimalClaudeFixture(claudeDir)
	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
	assert.equal((await worker.request('plan', {})).status, 'ready')

	const release = holdCacheLock()
	try {
		appendThirdRequest(claudeDir)
		await worker.request('view', { name: 'summary', refresh: true })
		const capped = await worker.request('plan', { cap: { unit: 'usd', amount: 300, resetDay: 1 } })
		assert.equal(capped.status, 'ready')
		assert.equal(capped.plan?.budget.cap, 300)
		assert.notEqual(capped.plan?.budget.status, 'no_cap', 'the whole budget follows the new cap')
		assert.ok(capped.plan?.budget.sustainablePerDay !== null)
		assert.equal(worker.logs.filter((line) => line.includes('claude synced:')).length, 1, 'the sync is still waiting')
	} finally {
		release()
	}
	await waitFor(() => worker!.logs.filter((line) => line.includes('claude synced:')).length === 2, 8_000)
	assert.equal((await worker.request('plan', {})).plan?.budget.cap, 300)
})

test('deactivate aborts a sync waiting on the cache lock and the work queued behind it', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	createMinimalClaudeFixture(claudeDir)
	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	const release = holdCacheLock()
	try {
		appendThirdRequest(claudeDir)
		await worker.request('view', { name: 'summary', refresh: true })
		assert.equal((await worker.request('view', { name: 'work' })).status, 'syncing', 'the Work build queues behind the sync')
		await new Promise((resolve) => setTimeout(resolve, 150))
		const target = worker
		worker = undefined
		// The abort reaches the lock wait itself: deactivate returns while the lock is still held.
		const stoppedAt = Date.now()
		await target.deactivate()
		assert.ok(Date.now() - stoppedAt < 1_000, `deactivate took ${Date.now() - stoppedAt} ms with the lock held`)
		const db = new DatabaseSync(join(process.env.AGENT_LEDGER_HOME!, 'cache.db'), { readOnly: true })
		try {
			const row = db.prepare('SELECT COUNT(*) AS n FROM request').get() as { n: number }
			assert.equal(row.n, 2, 'the aborted sync wrote nothing to the cache')
		} finally {
			db.close()
		}
	} finally {
		release()
	}
})

test('sync thread: an abort fails every queued job at once and close still runs', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	createMinimalClaudeFixture(claudeDir)
	const thread = new Worker(new URL('./sync-thread.ts', import.meta.url), { workerData: { role: 'agent-ledger-sync', generation: 0, seq: 0 } })
	const replies = new Map<number, { ok: boolean; errorName?: string }>()
	// Lock notices carry no id.
	thread.on('message', (response: { id?: number; ok: boolean; errorName?: string }) => {
		if (response.id !== undefined) replies.set(response.id, response)
	})
	const settled = (id: number, timeoutMs = 8_000) => waitFor(() => replies.has(id), timeoutMs)
	try {
		thread.postMessage({ id: 1, type: 'tick', force: false })
		await settled(1)
		assert.equal(replies.get(1)?.ok, true)

		const release = holdCacheLock()
		try {
			appendThirdRequest(claudeDir)
			thread.postMessage({ id: 2, type: 'tick', force: true })
			// Let tick 2 reach the lock wait; the rest queue behind it, then the abort.
			await new Promise((resolve) => setTimeout(resolve, 150))
			thread.postMessage({ id: 3, type: 'tick', force: true })
			thread.postMessage({ id: 4, type: 'view', query: { name: 'work', by: 'tool', unusedOnly: false, range: ALL_TIME_RANGE, workspacePath: null, nowMs: Date.now() } })
			thread.postMessage({ id: 5, type: 'plan' })
			thread.postMessage({ type: 'abort' })
			thread.postMessage({ id: 6, type: 'close' })
			// The abort reaches the lock wait itself: every job settles while the lock is still held.
			await settled(6, 1_000)
		} finally {
			release()
		}
		const tick = replies.get(2) as { ok: boolean; errorName?: string; reply?: { errorName?: string | null } } | undefined
		assert.equal(tick?.errorName ?? tick?.reply?.errorName, 'AbortError', 'the running tick stopped on the abort')
		for (const id of [3, 4, 5]) assert.equal(replies.get(id)?.errorName, 'AbortError', `queued job ${id} failed fast`)
		assert.equal(replies.get(6)?.ok, true, 'close still runs after the abort')
	} finally {
		await thread.terminate()
	}
})

test('sync thread: a thread killed while it holds the cache lock leaves no lock, and the next sync succeeds', async () => {
	createMinimalClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!)
	await syncCache()
	// With the cache in place the thread's sync is incremental and parses the new transcript under the write lock.
	createLargeClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!, 12_000)
	const lockPath = join(process.env.AGENT_LEDGER_HOME!, '.cache.lock')
	const thread = new Worker(new URL('./sync-thread.ts', import.meta.url), { workerData: { role: 'agent-ledger-sync', generation: 0, seq: 0 } })
	const locks = workerModule.watchThreadLocks(thread)
	thread.postMessage({ id: 1, type: 'tick', force: false })
	// Kill the thread there, as an out-of-memory exit would.
	await waitFor(() => existsSync(lockPath), 30_000)
	await thread.terminate()
	assert.ok(existsSync(lockPath), 'the dead thread left the cache lock under this live PID')
	assert.equal(await locks.release(), 1)
	assert.equal(existsSync(lockPath), false)
	const result = await syncCache({ lockTimeoutMs: 1_000 })
	assert.ok(result.filesChanged > 0, 'the next sync writes the transcript the dead thread did not')
})

test('a sync thread that cannot load falls back to syncing in the worker and logs why', async () => {
	createMinimalClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!)
	// Node does not strip types under node_modules: the way a thread fails to load when the plugin is installed there.
	const entry = join(tempRoot!, 'node_modules', 'agent-ledger', 'sync-thread.ts')
	mkdirSync(join(entry, '..'), { recursive: true })
	writeFileSync(entry, 'const typed: number = 1\nexport { typed }\n')
	workerModule.useSyncThreadUrl(pathToFileURL(entry))
	try {
		worker = await mountWorker(workerModule)
		await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
		const fallback = worker.logs.find((line) => line.includes('sync thread could not load'))
		assert.match(fallback ?? '', /could not load \(ERR_[A-Z_]+\); syncing in the worker instead/)
		const summary = (await worker.request('view', { name: 'summary' })) as { status: string }
		assert.equal(summary.status, 'ready')
	} finally {
		workerModule.useSyncThreadUrl(null)
	}
})

test('a sync thread that exits early for another reason gets one more thread before the worker syncs in process', async () => {
	createMinimalClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!)
	const entry = join(tempRoot!, 'exits.mjs')
	writeFileSync(entry, 'process.exit(1)\n')
	workerModule.useSyncThreadUrl(pathToFileURL(entry))
	try {
		worker = await mountWorker(workerModule)
		await waitFor(() => worker!.logs.some((line) => line.includes('claude sync failed (SyncThreadExit)')))
		assert.ok(!worker.logs.some((line) => line.includes('could not load')), 'one early exit is not yet a load failure')
		await worker.request('view', { name: 'summary', refresh: true })
		await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
		assert.ok(worker.logs.some((line) => line.includes('sync thread could not load (exit 1); syncing in the worker instead')))
	} finally {
		workerModule.useSyncThreadUrl(null)
	}
})

test('a sync thread that dies holding a lock: the worker releases it and starts a new thread with a tick at once', async () => {
	const dir = join(tempRoot!, 'fake-thread')
	mkdirSync(dir, { recursive: true })
	const lockPath = join(dir, 'held.lock')
	const entry = join(dir, 'thread.mjs')
	// Answers the first job, then dies holding a lock on the second; a respawned thread answers every job.
	writeFileSync(
		entry,
		`import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
const spawns = ${JSON.stringify(join(dir, 'spawns'))}
appendFileSync(spawns, 'x')
const first = readFileSync(spawns, 'utf8').length === 1
parentPort.postMessage({ type: 'ready' })
let jobs = 0
parentPort.on('message', (message) => {
	if (message.type === 'abort') return
	jobs += 1
	if (first && jobs === 2) {
		const token = process.pid + ':0:fake-thread'
		parentPort.postMessage({ type: 'lock', held: true, lockPath: ${JSON.stringify(lockPath)}, token })
		writeFileSync(${JSON.stringify(lockPath)}, token)
		process.exit(1)
	}
	parentPort.postMessage({ id: message.id, seq: jobs, ok: false, errorName: 'FakeThread' })
})
`,
	)
	workerModule.useSyncThreadUrl(pathToFileURL(entry))
	try {
		worker = await mountWorker(workerModule)
		await waitFor(() => existsSync(join(dir, 'spawns')) && readFileSync(join(dir, 'spawns'), 'utf8').length >= 2)
		await waitFor(() => !existsSync(lockPath))
		assert.ok(worker.logs.some((line) => line.includes('released 1 lock file(s) the sync thread left')))
		assert.ok(!worker.logs.some((line) => line.includes('could not load')), 'a thread that loaded is not replaced by the in-process sync')
	} finally {
		workerModule.useSyncThreadUrl(null)
	}
})

test('a sync whose cache.db did not change keeps every cached view', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	createMinimalClaudeFixture(claudeDir)
	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
	const waste = await worker.request('view', { name: 'waste', range: '7d' })
	const cache = await worker.request('view', { name: 'cache' })
	assert.equal(waste.status, 'ready')
	assert.equal(cache.status, 'ready')

	const postsBefore = worker.posts.filter((p) => p.event === 'ledger.changed').length
	mock.timers.enable({ apis: ['setTimeout'] })
	try {
		await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'tab-1:pane-4', state: 'done', receivedAt: Date.now() })
		mock.timers.tick(5_000)
	} finally {
		mock.timers.reset()
	}
	await waitFor(() => worker!.posts.filter((p) => p.event === 'ledger.changed').length > postsBefore)
	assert.equal(worker.logs.filter((line) => line.includes('claude synced:')).length, 1, 'the sync found nothing new')

	// Hold the next sync, so a dropped view would answer `syncing` instead of coming from the cache.
	const release = holdCacheLock()
	try {
		appendThirdRequest(claudeDir)
		await worker.request('view', { name: 'summary', refresh: true })
		const wasteAfter = await worker.request('view', { name: 'waste', range: '7d' })
		const cacheAfter = await worker.request('view', { name: 'cache' })
		assert.equal(wasteAfter.status, 'ready')
		assert.equal(cacheAfter.status, 'ready')
		assert.deepEqual(wasteAfter.view, waste.view, 'the 7d window kept its anchor and its view')
		assert.deepEqual(cacheAfter.view, cache.view)
	} finally {
		release()
	}
	await waitFor(() => worker!.logs.filter((line) => line.includes('claude synced:')).length === 2, 8_000)
})

test('resolves workspaces from workspace.list, filters threads by cwd prefix, and excludes remote hosts', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	const baseAtMs = getLocalDayBounds(Date.now()).startMs + 60_000
	createMinimalClaudeFixture(claudeDir, {
		baseAtMs,
		cwd: '/tmp/ws-alpha/packages/web',
		projectSlug: 'proj-alpha',
		sessionId: 'sess-alpha-001',
		idPrefix: 'msg_alpha',
	})
	createMinimalClaudeFixture(claudeDir, {
		baseAtMs,
		cwd: '/tmp/ws-alpha-extra',
		projectSlug: 'proj-alpha-extra',
		sessionId: 'sess-extra-001',
		idPrefix: 'msg_extra',
	})

	const host = mockHost({
		results: {
			'workspace.list': {
				workspaces: [
					{
						id: 'ws-alpha',
						kind: 'worktree',
						name: 'alpha',
						project: 'repo-a',
						projectId: 'p1',
						path: '/tmp/ws-alpha',
						branch: 'main',
						hostId: 'local',
					},
					{
						id: 'ws-alpha-extra',
						kind: 'worktree',
						name: 'alpha-extra',
						project: 'repo-b',
						projectId: 'p2',
						path: '/tmp/ws-alpha-extra',
						branch: 'feat/x',
						hostId: null,
					},
					{
						id: 'ws-remote',
						kind: 'worktree',
						name: 'remote-box',
						project: 'repo-r',
						projectId: 'p3',
						path: '/remote/repo',
						branch: 'main',
						hostId: 'ssh:box-1',
					},
				],
				truncated: false,
			},
		},
	})

	worker = await mountWorker(workerModule, { host })
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	const allRes = await worker.request('view', { name: 'summary' })
	assert.equal(allRes.status, 'ready')
	assert.equal(allRes.view.view, 'summary')
	if (allRes.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(allRes.view.totals.requests, 4)
	assert.deepEqual(
		allRes.workspaces?.map((w) => w.id),
		['ws-alpha', 'ws-alpha-extra'],
	)

	const alphaRes = await worker.request('view', { name: 'summary', workspaceId: 'ws-alpha' })
	assert.equal(alphaRes.status, 'ready')
	assert.equal(alphaRes.view.view, 'summary')
	if (alphaRes.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(alphaRes.view.totals.requests, 2)
	assert.equal(alphaRes.view.totals.threads, 1)
	assert.equal(alphaRes.workspaceId, 'ws-alpha')

	const extraRes = await worker.request('view', { name: 'summary', workspaceId: 'ws-alpha-extra' })
	assert.equal(extraRes.status, 'ready')
	assert.equal(extraRes.view.view, 'summary')
	if (extraRes.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(extraRes.view.totals.requests, 2)
	assert.equal(extraRes.view.totals.threads, 1)

	const missingRes = await worker.request('view', { name: 'summary', workspaceId: 'ws-missing' })
	assert.equal(missingRes.status, 'ready')
	assert.equal(missingRes.view.view, 'summary')
	if (missingRes.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(missingRes.view.totals.requests, 0)
	assert.equal(missingRes.workspaceNotFound, true)

	assert.deepEqual(worker.refusals, [])
})

test('paginates view responses with offset/limit and keeps every response strictly under 1 MiB', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	const projectDir = join(claudeDir, 'projects', 'proj-paged')
	mkdirSync(projectDir, { recursive: true })
	const baseAtMs = getLocalDayBounds(Date.now()).startMs + 60_000

	const lines: string[] = []
	for (let i = 0; i < 75; i += 1) {
		lines.push(
			JSON.stringify({
				parentUuid: i === 0 ? null : `u${i - 1}`,
				sessionId: 'sess-paged-001',
				cwd: '/tmp/synthetic-paged',
				gitBranch: 'main',
				timestamp: new Date(baseAtMs + i * 1_000).toISOString(),
				message: {
					id: `msg_paged_${String(i).padStart(3, '0')}`,
					type: 'message',
					role: 'assistant',
					model: `synthetic-model-${String(i).padStart(3, '0')}`,
					content: [{ type: 'text', text: SENTINEL }],
					usage: {
						input_tokens: 100,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
						output_tokens: 50,
					},
				},
				type: 'assistant',
			}),
		)
	}
	writeFileSync(join(projectDir, 'sess-paged-001.jsonl'), `${lines.join('\n')}\n`, 'utf8')

	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	const page1 = await worker.request('view', { name: 'summary', offset: 0, limit: 30 })
	assert.equal(page1.status, 'ready')
	assert.equal(page1.view.view, 'summary')
	if (page1.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(page1.view.byModel.length, 30)
	assert.deepEqual(page1.page, {
		offset: 0,
		limit: 30,
		returned: 30,
		total: 75,
		hasMore: true,
		nextOffset: 30,
	})
	assert.ok(Buffer.byteLength(JSON.stringify(page1), 'utf8') < MAX_VIEW_RESPONSE_BYTES)

	const page2 = await worker.request('view', { name: 'summary', offset: 30, limit: 30 })
	assert.equal(page2.status, 'ready')
	assert.equal(page2.view.view, 'summary')
	if (page2.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(page2.view.byModel.length, 30)
	assert.equal(page2.page?.hasMore, true)
	assert.equal(page2.page?.nextOffset, 60)

	const page3 = await worker.request('view', { name: 'summary', offset: 60, limit: 30 })
	assert.equal(page3.status, 'ready')
	assert.equal(page3.view.view, 'summary')
	if (page3.view.view !== 'summary') throw new Error('Expected summary view')
	assert.equal(page3.view.byModel.length, 15)
	assert.equal(page3.page?.hasMore, false)
	assert.equal(page3.page?.nextOffset, null)

	const allModels = new Set([
		...page1.view.byModel.map((m) => m.model),
		...page2.view.byModel.map((m) => m.model),
		...page3.view.byModel.map((m) => m.model),
	])
	assert.equal(allModels.size, 75)

	// Invalid pagination and workspaceId params are rejected with invalid_params.
	await assert.rejects(
		() => worker!.request('view', { name: 'summary', offset: -1 }),
		(err: unknown) => (err as { code?: unknown })?.code === 'invalid_params',
	)
	await assert.rejects(
		() => worker!.request('view', { name: 'summary', limit: 0 }),
		(err: unknown) => (err as { code?: unknown })?.code === 'invalid_params',
	)
	await assert.rejects(
		() =>
			worker!.request('view', {
				name: 'summary',
				workspaceId: 123 as unknown as string,
			}),
		(err: unknown) => (err as { code?: unknown })?.code === 'invalid_params',
	)
	assert.deepEqual(worker.refusals, [])
})

// P5: the status bar counts sessions that wait for the owner.
function writeWaitingFixtures(claudeDir: string, ledgerHome: string, atMs: number): void {
	const sessionId = 'sess-waiting-001'
	const projectDir = join(claudeDir, 'projects', 'proj-waiting')
	mkdirSync(projectDir, { recursive: true })
	const base = { sessionId, cwd: '/tmp/synthetic-waiting', gitBranch: 'main' }
	const lines = [
		JSON.stringify({
			...base,
			type: 'user',
			uuid: 'u1',
			parentUuid: null,
			timestamp: new Date(atMs).toISOString(),
			message: { role: 'user', content: SENTINEL },
		}),
		JSON.stringify({
			...base,
			type: 'assistant',
			uuid: 'a1',
			parentUuid: 'u1',
			timestamp: new Date(atMs + 2_000).toISOString(),
			message: {
				id: 'msg_waiting_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5',
				stop_reason: 'end_turn',
				content: [{ type: 'text', text: SENTINEL }],
				usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 },
			},
		}),
	]
	writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${lines.join('\n')}\n`, 'utf8')

	const envelope = { hash: 'h', observed_at: atMs }
	const entries = [
		{
			...envelope,
			kind: 'dispatch',
			id: 'ctx_waiting',
			task_id: 'task_1',
			run_id: null,
			status: 'dispatched',
			failure_count: 0,
			retry_of_dispatch_id: null,
			creator_dispatch_id: null,
			follow_up_of_dispatch_id: null,
			origin_ref: null,
			assignee_orca_session_id: null,
			creator_orca_session_id: null,
			coordinator_orca_session_id: null,
			depth: 0,
			created_at: new Date(atMs).toISOString(),
			dispatched_at: null,
			completed_at: null,
			last_heartbeat_at: null,
			worker_session: { provider: 'claude', sessionId, threadId: null },
			creator_session: null,
			coordinator_session: null,
		},
		{ ...envelope, kind: 'item_link', id: 'l1', item_uid: 'item_1', link_kind: 'dispatch', ref: 'ctx_waiting' },
		{
			...envelope,
			kind: 'item_event',
			id: 'e1',
			item_uid: 'item_1',
			at: atMs + 60_000,
			event_kind: 'status',
			from: 'working',
			to: 'needs_you',
			actor: 'bot',
			chars: 0,
			answers: null,
			cause: null,
			ref: null,
		},
	]
	mkdirSync(join(ledgerHome, 'journal'), { recursive: true })
	writeFileSync(
		join(ledgerHome, 'journal', 'orca-2026-01.ndjson'),
		`${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
		'utf8',
	)
}

test('P5: a session whose item is in Needs you shows in the status bar count and warns', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	const ledgerHome = process.env.AGENT_LEDGER_HOME!
	writeWaitingFixtures(claudeDir, ledgerHome, Date.now() - 30 * 60_000)

	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	const calls = worker.host.callsOf('statusBar.update') as { text?: string; tone?: string; tooltip?: string }[]
	const latest = calls.at(-1)!
	assert.match(latest.text ?? '', /^1 waiting for you · /)
	assert.equal(latest.tone, 'warning')
	assert.ok(!JSON.stringify(calls).includes(SENTINEL))
	assert.deepEqual(worker.refusals, [])
})

test('answers view name work with exact/inferred/unattributed rows, workspace filtering, and paging under 1 MiB', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	const orcaDir = process.env.AGENT_LEDGER_ORCA_DIR!
	const baseAtMs = getLocalDayBounds(Date.now()).startMs + 60_000

	mkdirSync(join(orcaDir, 'profiles', 'local-default'), { recursive: true })
	writeFileSync(
		join(orcaDir, 'profiles', 'local-default', 'orca-data.json'),
		JSON.stringify({
			worktreeMeta: {
				'proj-1::/tmp/ws-ticket-exact': {
					hostId: 'local',
					displayName: SENTINEL,
					linkedLinearIssue: 'syn-777',
				},
			},
		}),
		'utf8',
	)

	const projectDir = join(claudeDir, 'projects', 'proj-work-worker')
	mkdirSync(projectDir, { recursive: true })
	writeFileSync(
		join(projectDir, 'sess-work-exact.jsonl'),
		JSON.stringify({
			parentUuid: null,
			sessionId: 'sess-work-exact',
			cwd: '/tmp/ws-ticket-exact',
			gitBranch: `feat/syn-777-${SENTINEL}`,
			timestamp: new Date(baseAtMs).toISOString(),
			message: {
				id: 'msg_work_exact_1',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5',
				content: [{ type: 'text', text: SENTINEL }],
				usage: {
					input_tokens: 0,
					cache_read_input_tokens: 100_000,
					cache_creation_input_tokens: 20_000,
					cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 },
					output_tokens: 1_000,
				},
			},
			type: 'assistant',
		}) + '\n',
		'utf8',
	)
	writeFileSync(
		join(projectDir, 'sess-work-unattr.jsonl'),
		JSON.stringify({
			parentUuid: null,
			sessionId: 'sess-work-unattr',
			cwd: '/tmp/ws-other',
			gitBranch: 'main',
			timestamp: new Date(baseAtMs + 10_000).toISOString(),
			message: {
				id: 'msg_work_unattr_1',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5',
				content: [{ type: 'text', text: SENTINEL }],
				usage: {
					input_tokens: 0,
					cache_read_input_tokens: 100_000,
					cache_creation_input_tokens: 20_000,
					cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 },
					output_tokens: 1_000,
				},
			},
			type: 'assistant',
		}) + '\n',
		'utf8',
	)

	const host = mockHost({
		results: {
			'workspace.list': {
				workspaces: [
					{
						id: 'ws-exact',
						kind: 'worktree',
						name: 'exact',
						project: 'repo-a',
						projectId: 'p1',
						path: '/tmp/ws-ticket-exact',
						branch: 'main',
						hostId: 'local',
					},
				],
				truncated: false,
			},
		},
	})

	worker = await mountWorker(workerModule, { host })
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	const res = await worker.request('view', { name: 'work', limit: 10 })
	assert.equal(res.status, 'ready')
	assert.equal(res.view.view, 'work')
	if (res.view.view !== 'work') throw new Error('Expected work view')
	assert.equal(res.view.totals.totalRefs, 1)
	assert.equal(res.view.totals.exactRequests, 1)
	assert.equal(res.view.totals.unattributedRequests, 1)
	assert.ok(res.view.rows.some((r) => r.ref === 'ticket:SYN-777' && r.basis === 'exact'))
	assert.ok(res.view.rows.some((r) => r.ref === 'unattributed' && r.requests === 1))
	assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') < MAX_VIEW_RESPONSE_BYTES)
	assert.ok(!JSON.stringify(res).includes(SENTINEL))

	const scoped = await worker.request('view', { name: 'work', workspaceId: 'ws-exact' })
	assert.equal(scoped.status, 'ready')
	assert.equal(scoped.view.view, 'work')
	if (scoped.view.view !== 'work') throw new Error('Expected work view')
	assert.equal(scoped.view.totals.exactRequests, 1)
	assert.equal(scoped.view.totals.unattributedRequests, 0)
	assert.deepEqual(worker.refusals, [])
})

test('workspace-scoped work view preserves inherited parent ticket attribution for child thread in its own workspace', async () => {
	const claudeDir = process.env.AGENT_LEDGER_CLAUDE_DIR!
	const orcaDir = process.env.AGENT_LEDGER_ORCA_DIR!
	const baseAtMs = Date.now() - 60_000

	mkdirSync(join(orcaDir, 'profiles', 'local-default'), { recursive: true })
	writeFileSync(
		join(orcaDir, 'profiles', 'local-default', 'orca-data.json'),
		JSON.stringify({
			worktreeMeta: {
				'proj-1::/tmp/ws-parent-root': {
					hostId: 'local',
					linkedLinearIssue: 'SYN-888',
				},
			},
		}),
		'utf8',
	)

	const projectDir = join(claudeDir, 'projects', 'proj-inherit-scope')
	const subagentDir = join(projectDir, 'sess-parent-scope', 'subagents')
	mkdirSync(subagentDir, { recursive: true })

	writeFileSync(
		join(projectDir, 'sess-parent-scope.jsonl'),
		[
			JSON.stringify({
				parentUuid: null,
				sessionId: 'sess-parent-scope',
				cwd: '/tmp/ws-parent-root',
				gitBranch: 'main',
				timestamp: new Date(baseAtMs).toISOString(),
				message: {
					id: 'msg_parent_scope_0',
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [
						{
							type: 'tool_use',
							id: 'toolu_spawn_child',
							name: 'Agent',
							input: { prompt: 'do work' },
						},
					],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 100_000,
						cache_creation_input_tokens: 20_000,
						cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 1_000,
					},
				},
				type: 'assistant',
			}),
			JSON.stringify({
				parentUuid: 'msg_parent_scope_0',
				sessionId: 'sess-parent-scope',
				cwd: '/tmp/ws-parent-root',
				timestamp: new Date(baseAtMs + 5_000).toISOString(),
				type: 'user',
				message: {
					role: 'user',
					content: [
						{
							type: 'tool_result',
							tool_use_id: 'toolu_spawn_child',
							content: 'done',
						},
					],
				},
				toolUseResult: { agentId: 'child-scope-1' },
			}),
		].join('\n') + '\n',
		'utf8',
	)
	writeFileSync(
		join(subagentDir, 'agent-child-scope-1.meta.json'),
		JSON.stringify({
			agentType: 'Explore',
			description: 'child work',
			toolUseId: 'toolu_spawn_child',
		}),
		'utf8',
	)
	writeFileSync(
		join(subagentDir, 'agent-child-scope-1.jsonl'),
		JSON.stringify({
			parentUuid: null,
			sessionId: 'sess-parent-scope',
			cwd: '/tmp/ws-child-only',
			gitBranch: 'main',
			timestamp: new Date(baseAtMs + 2_000).toISOString(),
			message: {
				id: 'msg_child_scope_0',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5',
				content: [{ type: 'text', text: 'child done' }],
				usage: {
					input_tokens: 0,
					cache_read_input_tokens: 100_000,
					cache_creation_input_tokens: 20_000,
					cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 },
					output_tokens: 1_000,
				},
			},
			type: 'assistant',
		}) + '\n',
		'utf8',
	)

	const host = mockHost({
		results: {
			'workspace.list': {
				workspaces: [
					{
						id: 'ws-child',
						kind: 'worktree',
						name: 'child-only',
						project: 'repo-a',
						projectId: 'p1',
						path: '/tmp/ws-child-only',
						branch: 'main',
						hostId: 'local',
					},
				],
				truncated: false,
			},
		},
	})

	worker = await mountWorker(workerModule, { host })
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	const scoped = await worker.request('view', { name: 'work', workspaceId: 'ws-child' })
	assert.equal(scoped.status, 'ready')
	assert.equal(scoped.view.view, 'work')
	if (scoped.view.view !== 'work') throw new Error('Expected work view')
	assert.equal(scoped.view.totals.requests, 1)
	assert.equal(scoped.view.totals.exactRequests, 1)
	assert.equal(scoped.view.totals.unattributedRequests, 0)
	assert.ok(scoped.view.rows.some((r) => r.ref === 'ticket:SYN-888' && r.basis === 'exact'))
	assert.deepEqual(worker.refusals, [])
})

/** Two statusline readings: the 5 h window climbs from 70% (50 min ago) to `fiveHourUsed` (5 min ago), so it runs out within half an hour. */
function writeStatuslineFixture(ledgerHome: string, nowMs: number, fiveHourUsed: number, weeklyUsed: number): void {
	const line = (agoMs: number, used: number) => ({
		at: nowMs - agoMs,
		session: 'sess-a',
		model: 'claude-opus-4-1',
		rate_limits: {
			five_hour: { used_percentage: used, resets_at: Math.floor((nowMs + 2 * 3_600_000) / 1000) },
			seven_day: { used_percentage: weeklyUsed, resets_at: Math.floor((nowMs + 3 * 86_400_000) / 1000) },
		},
	})
	mkdirSync(ledgerHome, { recursive: true })
	writeFileSync(join(ledgerHome, 'statusline.jsonl'), `${[line(50 * 60_000, 70), line(5 * 60_000, fiveHourUsed)].map((l) => JSON.stringify(l)).join('\n')}\n`)
}

test('plan: answers syncing, then the statusline burndown, names the window in the status bar, and sets the monthly cap', async () => {
	createMinimalOrcaFixture(process.env.AGENT_LEDGER_ORCA_DIR!)
	createMinimalClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!)
	writeStatuslineFixture(process.env.AGENT_LEDGER_HOME!, Date.now(), 92, 40)

	worker = await mountWorker(workerModule)
	const early = await worker.request('plan', {})
	assert.ok(early.status === 'syncing' || early.status === 'ready')

	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
	await waitFor(() => worker!.posts.some((p) => p.event === 'plan.changed'))

	const ready = await worker.request('plan', {})
	assert.equal(ready.status, 'ready')
	assert.equal(ready.plan?.claude?.fiveHour.current?.usedPercent, 92)
	assert.equal(ready.plan?.claude?.weekly.current?.usedPercent, 40)
	assert.equal(ready.plan?.budget.cap, null)
	assert.equal(ready.plan?.windowsSource.claude.fiveHour, 'statusline')

	const calls = worker.host.callsOf('statusBar.update') as { text?: string; tone?: string; tooltip?: string }[]
	const latest = calls.at(-1)!
	assert.match(latest.text ?? '', /^5h 92% · out \d\d:\d\d$/)
	assert.equal(latest.tone, 'danger')
	assert.match(latest.tooltip ?? '', /weekly 40% used, /)

	const capped = await worker.request('plan', { cap: { unit: 'usd', amount: 300, resetDay: 1 } })
	assert.equal(capped.status, 'ready')
	assert.equal(capped.plan?.budget.cap, 300)
	const config = JSON.parse(readFileSync(join(process.env.AGENT_LEDGER_HOME!, 'config.json'), 'utf8'))
	assert.deepEqual(config, { budget: { monthlyUsd: 300 } })
	const cleared = await worker.request('plan', { cap: null })
	assert.equal(cleared.plan?.budget.cap, null)
	assert.deepEqual(JSON.parse(readFileSync(join(process.env.AGENT_LEDGER_HOME!, 'config.json'), 'utf8')), {}, 'Remove clears monthlyUsd too')

	// The form writes the unit and the reset day too, as `budget set` does.
	const configPath = join(process.env.AGENT_LEDGER_HOME!, 'config.json')
	const tokens = await worker.request('plan', { cap: { unit: 'tokens', amount: 600_000_000, resetDay: 15 } })
	assert.deepEqual([tokens.plan?.budget.unit, tokens.plan?.budget.cap, tokens.plan?.budget.resetDay], ['tokens', 600_000_000, 15])
	assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), { budget: { cap: { unit: 'tokens', amount: 600_000_000, resetDay: 15 } } })

	for (const cap of [
		{ unit: 'usd', amount: -5, resetDay: 1 },
		{ unit: 'usd', amount: 0, resetDay: 1 },
		{ unit: 'usd', amount: 5, resetDay: 0 },
		{ unit: 'usd', amount: 5, resetDay: 32 },
		{ unit: 'eur', amount: 5, resetDay: 1 },
		{ amount: 5 },
	]) {
		await assert.rejects(worker.request('plan', { cap } as never), (error: unknown) => (error as { code?: string }).code === 'invalid_params')
	}
	assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).budget.cap.amount, 600_000_000, 'a refused cap leaves the config alone')
})

test('plan: deactivate waits for a cap write in flight, and the request does not reopen the cache', async () => {
	createMinimalOrcaFixture(process.env.AGENT_LEDGER_ORCA_DIR!)
	createMinimalClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!)
	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))

	// Another process holds the config lock, so the cap write waits.
	const lock = join(process.env.AGENT_LEDGER_HOME!, 'config.json.lock')
	writeFileSync(lock, `${process.pid}:0:held`)
	const pending = worker.request('plan', { cap: { unit: 'usd', amount: 300, resetDay: 1 } })
	const outcome = pending.then(
		() => 'resolved',
		(error: unknown) => (error as { code?: string }).code,
	)
	let deactivated = false
	const stopping = worker.deactivate().then(() => {
		deactivated = true
	})
	await new Promise((resolve) => setTimeout(resolve, 150))
	assert.equal(deactivated, false, 'deactivate waits for the plan request')
	rmSync(lock)
	await stopping
	worker = undefined
	assert.equal(await outcome, 'unavailable', 'the request stops before touching the closed cache')
})

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]))
}

test('span-text: shows a call\'s text from the transcript and keeps it nowhere, even after a full sync', async () => {
	createMinimalOrcaFixture(process.env.AGENT_LEDGER_ORCA_DIR!)
	createMinimalClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!)
	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
	const session = { id: 'sess-worker-001', span: 'toolu_worker_bash' }
	let detail = await worker.request('session', session)
	for (let tries = 0; detail.status === 'syncing' && tries < 200; tries += 1) {
		await new Promise((resolve) => setTimeout(resolve, 15))
		detail = await worker.request('session', session)
	}
	assert.equal(detail.status, 'ready')

	const text = await worker.request('span-text', session)
	assert.equal(text.status, 'ready')
	if (text.status !== 'ready') throw new Error('expected text')
	assert.ok(text.input.kind === 'text' && text.input.text.includes(SENTINEL), 'the arguments are shown')
	assert.ok(text.output.kind === 'text' && text.output.text.startsWith(SENTINEL) && text.output.cut === 0, 'the result is shown whole')

	const syncs = worker.logs.filter((line) => line.includes('claude synced:')).length
	await worker.request('view', { name: 'summary', refresh: true })
	await waitFor(() => worker!.logs.filter((line) => line.includes('claude synced:')).length > syncs)

	const answers: unknown[] = []
	for (const part of ['core', 'hourly', 'tools', 'skills', 'repos', 'sessions'] as const) answers.push(await worker.request('snapshot', { part }))
	answers.push(await worker.request('session', { id: session.id }), await worker.request('session', session), await worker.request('view', { name: 'tools' }))
	for (const answer of answers) assert.ok(!JSON.stringify(answer).includes(SENTINEL), 'no snapshot part, session answer or view carries the text')
	assert.ok(!worker.logs.join('\n').includes(SENTINEL), 'no log line carries it')
	assert.ok(!JSON.stringify(worker.posts).includes(SENTINEL), 'no event carries it')
	const stored = filesUnder(process.env.AGENT_LEDGER_HOME!)
	assert.ok(stored.some((file) => file.endsWith('cache.db')))
	for (const file of stored) assert.ok(!readFileSync(file).includes(SENTINEL), `${file} holds no text`)

	// A cache file can hold a page only after a checkpoint: close the worker and look again, logs included.
	const closing = worker
	worker = undefined
	await closing.deactivate()
	for (const file of filesUnder(process.env.AGENT_LEDGER_HOME!)) assert.ok(!readFileSync(file).includes(SENTINEL), `${file} holds no text after close`)
	assert.ok(!closing.logs.join('\n').includes(SENTINEL), 'no log line carries it after close')
	assert.ok(!JSON.stringify(closing.posts).includes(SENTINEL))
})

test('span-text: answers only for ids the ledger indexed, and rejects anything but the two ids', async () => {
	createMinimalOrcaFixture(process.env.AGENT_LEDGER_ORCA_DIR!)
	createMinimalClaudeFixture(process.env.AGENT_LEDGER_CLAUDE_DIR!)
	worker = await mountWorker(workerModule)
	await waitFor(() => worker!.logs.some((line) => line.includes('claude synced:')))
	const refused = (error: unknown) => (error as { code?: string }).code === 'invalid_params'
	for (const input of [
		{ id: 'sess-worker-001', span: 'toolu_worker_bash', path: '/etc/hosts' },
		{ id: 'sess-worker-001', span: 'toolu_worker_bash', file: 'x.jsonl' },
		{ id: 'sess-worker-001' },
		{ span: 'toolu_worker_bash' },
		{ id: 7, span: 'toolu_worker_bash' },
		{ id: 'sess-worker-001', span: '' },
		{ id: 'sess-worker-001', span: 'a'.repeat(300) },
		'sess-worker-001',
		null,
	]) {
		await assert.rejects(worker.request('span-text', input as never), refused)
	}
	let crafted = await worker.request('span-text', { id: 'sess-worker-001', span: '../../etc/hosts' })
	for (let tries = 0; crafted.status === 'syncing' && tries < 200; tries += 1) {
		await new Promise((resolve) => setTimeout(resolve, 15))
		crafted = await worker.request('span-text', { id: 'sess-worker-001', span: '../../etc/hosts' })
	}
	assert.deepEqual(crafted, { status: 'not_found' })
	assert.deepEqual(await worker.request('span-text', { id: '../proj-worker/sess-worker-001', span: 'toolu_worker_bash' }), { status: 'not_found' })
})
