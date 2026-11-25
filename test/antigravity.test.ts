import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
	buildAntigravityThread,
	discoverAntigravityFiles,
	parseAntigravityFiles,
	parseTranscript,
	withQuotaEvents,
} from '../src/adapters/antigravity.ts'
import { runCli } from '../src/cli.ts'
import { ALL_TIME_RANGE } from '../src/engine/range.ts'
import { buildAntigravityDoctor, formatAntigravityDoctor } from '../src/engine/antigravity-doctor.ts'
import { parsePriceSnapshot } from '../src/engine/cost.ts'
import { buildSlices } from '../src/engine/slices.ts'
import { CacheStore } from '../src/store.ts'
import { syncCache } from '../src/sync.ts'
import { syncAntigravity } from '../src/sync-antigravity.ts'
import { SENTINEL_PRIVATE, createClaudeFixture } from './fixtures/make.ts'

const BASE = Date.parse('2026-11-20T10:00:00.000Z')
const SESSION = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

function iso(sec: number): string {
	return new Date(BASE + sec * 1000).toISOString().replace('.000Z', 'Z')
}

type Record_ = Record<string, unknown>

function user(sec: number, index: number, content: string): Record_ {
	return { step_index: index, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(sec), content }
}

function system(sec: number, index: number, content: string): Record_ {
	return { step_index: index, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(sec), content }
}

function planner(sec: number, index: number, extra: Record_ = {}): Record_ {
	return {
		step_index: index,
		source: 'MODEL',
		type: 'PLANNER_RESPONSE',
		status: 'DONE',
		created_at: iso(sec),
		model: 'gemini-test-model',
		input_tokens: 100,
		cache_read_tokens: 400,
		output_tokens: 50,
		content: SENTINEL_PRIVATE,
		thinking: SENTINEL_PRIVATE,
		...extra,
	}
}

function tool(sec: number, index: number, extra: Record_ = {}): Record_ {
	return { step_index: index, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(sec), content: SENTINEL_PRIVATE, ...extra }
}

function call(name: string, args: Record_ = {}): Record_ {
	return { name, args }
}

function jsonl(records: readonly Record_[]): string {
	return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
}

function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-antigravity-test-'))
	return fn(root).finally(() => {
		rmSync(root, { recursive: true, force: true })
	})
}

function writeTranscript(geminiDir: string, sessionId: string, records: readonly Record_[], store = 'antigravity-cli'): string {
	const dir = join(geminiDir, store, 'brain', sessionId, '.system_generated', 'logs')
	mkdirSync(dir, { recursive: true })
	const file = join(dir, 'transcript.jsonl')
	writeFileSync(file, jsonl(records))
	return file
}

function writeSummaries(geminiDir: string, rows: readonly [string, string][], store = 'antigravity-cli'): void {
	const db = new DatabaseSync(join(geminiDir, store, 'conversation_summaries.db'))
	db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)')
	for (const [id, uri] of rows) db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(id, JSON.stringify([uri]))
	db.close()
}

function glog(at: number, text: string): string {
	const d = new Date(at)
	const pad = (value: number, width = 2) => String(value).padStart(width, '0')
	return `E${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}000   1234 errorreport.go:282] ${text}`
}

function writeLog(geminiDir: string, name: string, lines: readonly string[], mtimeMs: number): void {
	const dir = join(geminiDir, 'antigravity-cli', 'log')
	mkdirSync(dir, { recursive: true })
	const file = join(dir, name)
	writeFileSync(file, `${lines.join('\n')}\n`)
	utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
}

const QUOTA = 'agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 55m50s.'

function build(records: readonly Record_[], workspace: string | null = null) {
	const built = buildAntigravityThread(SESSION, 'antigravity-cli/brain/x/transcript.jsonl', parseTranscript(jsonl(records)), workspace)
	assert.ok(built !== null)
	return built
}

test('a step with usage and an unpriced model keeps its tokens and a null cost, and a priced fixture model gets a cost', () => {
	const built = build([
		user(0, 0, 'hello'),
		planner(2, 1),
		planner(4, 2, { model: 'gemini-priced', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 1_000_000 }),
	])
	assert.equal(built.requests.length, 2)
	assert.deepEqual(built.requests[0]!.tokens, { uncached: 100, cacheRead: 400, cacheWrite5m: 0, cacheWrite1h: 0, output: 50, reasoning: 0 })

	const fixture = parsePriceSnapshot({
		asOf: '2026-11-01',
		source: 'test fixture',
		models: { 'gemini-priced': { input: 1, output: 2, cacheRead: 0.5, cacheWrite5m: 1, cacheWrite1h: 1 } },
	})
	const corpus = { threads: [built.thread], requests: built.requests, timeline: built.timeline, facts: [built.facts], quotaAttachments: [] }
	const doctor = buildAntigravityDoctor(corpus, [fixture], ALL_TIME_RANGE)
	const unpriced = doctor.models.find((row) => row.model === 'gemini-test-model')!
	const priced = doctor.models.find((row) => row.model === 'gemini-priced')!
	assert.equal(unpriced.costUsd, null)
	assert.equal(unpriced.uncachedTokens, 100)
	assert.equal(priced.costUsd, 3)

	const text = formatAntigravityDoctor(doctor).join('\n')
	assert.match(text, /gemini-test-model: requests=1 uncached=100 cache_read=400 output=50 cost=unavailable/)
	assert.match(text, /gemini-priced: requests=1 .* cost=\$3\.0000/)
})

test('a planner step without a model keeps the unknown model and is counted for doctor', () => {
	const built = build([user(0, 0, 'hi'), planner(2, 1, { model: undefined }), planner(4, 2)])
	assert.equal(built.requests[0]!.model, 'unknown')
	assert.equal(built.facts.plannerSteps, 2)
	assert.equal(built.facts.plannerStepsWithoutModel, 1)
	const doctor = buildAntigravityDoctor({ threads: [built.thread], requests: built.requests, timeline: built.timeline, facts: [built.facts], quotaAttachments: [] }, [], ALL_TIME_RANGE)
	assert.equal(doctor.stepsWithoutModelShare, 0.5)
	assert.match(formatAntigravityDoctor(doctor).join('\n'), /no_model=1 \(50\.0%\) \(estimated\)/)
})

test('a tool step lasts until the next step, capped before a wake, and the last step stays open', () => {
	const built = build([
		user(0, 0, 'go'),
		planner(2, 1, { tool_calls: [call('run_command', { CommandLine: '"gh pr checks 12"' }), call('read_file', { Path: '"/tmp/a"' })] }),
		tool(10, 2),
		tool(25, 3, { status: 'ERROR' }),
		system(3000, 4, '[Message] timestamp=2026-11-20T10:50:00Z sender=system priority=high content=check'),
		planner(3002, 5, { tool_calls: [call('run_command', { CommandLine: '"sleep 5"' })] }),
		tool(3010, 6),
	])
	const [first, second, last] = built.timeline.toolSpans
	assert.equal(built.timeline.toolSpans.length, 3)
	assert.deepEqual([first!.tool, first!.program, first!.sub], ['run_command', 'gh', 'pr checks'])
	assert.equal(first!.start, BASE + 10_000)
	assert.equal(first!.end, BASE + 25_000, 'the span is the gap to the next step')
	assert.equal(second!.tool, 'read_file')
	assert.equal(second!.isError, true)
	assert.equal(second!.end, BASE + 25_000 + 60_000, 'the gap to a wake is capped at one minute')
	assert.equal(last!.program, 'sleep')
	assert.equal(last!.end, null)
	assert.deepEqual(built.timeline.errors.map((error) => error.kind), ['tool_error'])
})

test('wakes name their source and dispatch ids are kept, never the message text', () => {
	const dispatch = `<USER_REQUEST>\nYou are working inside Orca. Your task ID is task_ae77cfd97730 dispatch ctx_363b8f14d1a8 Your Orca session ID is: orca_session_id:fd3eaac6-06f2-4dcb-b5dc-c0e7a5e566d2 ${SENTINEL_PRIVATE}`
	const built = build([
		user(0, 0, dispatch),
		planner(2, 1),
		user(100, 2, 'typed by the owner'),
		system(200, 3, `[Message] timestamp=x sender=${SESSION}/task-3 priority=high content=Task id 3 finished`),
		system(300, 4, 'work efficiently reminder'),
		user(400, 5, '[Orca: other chats active]'),
	])
	assert.deepEqual(
		built.timeline.wakes.map((wake) => [wake.source, wake.detail]),
		[
			['dispatch', 'dispatch'],
			['human', 'typed'],
			['task_notification', 'task_result'],
			['system', 'orca_note'],
		],
	)
	assert.deepEqual(built.facts.taskIds, ['task_ae77cfd97730'])
	assert.deepEqual(built.facts.dispatchIds, ['ctx_363b8f14d1a8'])
	assert.equal(built.facts.orcaSessionId, 'fd3eaac6-06f2-4dcb-b5dc-c0e7a5e566d2')
	assert.ok(!JSON.stringify(built).includes(SENTINEL_PRIVATE))

	const slices = buildSlices(built.requests, built.timeline.toolSpans, built.timeline.wakes)
	assert.ok(slices.some((slice) => slice.state === 'wait_input' && slice.wake.source === 'human'))
})

test('a step that goes back in time is counted and keeps the earlier time', () => {
	const built = build([user(10, 0, 'a'), planner(8, 1), planner(12, 2)])
	assert.equal(built.timeline.outOfOrder, 1)
	assert.equal(built.requests[0]!.at, BASE + 10_000)
})

test('a quota log line attaches by id on the line, the id nearby, the only id in the file, then by time', async () => {
	await withTempDir(async (root) => {
		const other = '33333333-3333-4333-8333-333333333333'
		writeTranscript(root, SESSION, [user(0, 0, 'a'), planner(2, 1), planner(600, 2)])
		writeTranscript(root, OTHER, [user(4000, 0, 'a'), planner(4002, 1), planner(4600, 2)])
		writeTranscript(root, other, [user(9000, 0, 'a'), planner(9002, 1), planner(9600, 2)])
		const at = (sec: number) => BASE + sec * 1000
		writeLog(
			root,
			'a.log',
			[
				glog(at(100), `session ${SESSION} started`),
				glog(at(110), `${QUOTA} ${SESSION}`),
				glog(at(130), QUOTA),
				glog(at(131), QUOTA),
			],
			at(200),
		)
		writeLog(root, 'b.log', [glog(at(4100), `session ${OTHER} started`), glog(at(4300), QUOTA)], at(4400))
		writeLog(root, 'c.log', [glog(at(9100), 'nothing to see'), glog(at(9300), QUOTA)], at(9400))

		const files = await parseAntigravityFiles(await discoverAntigravityFiles({ geminiDir: root }), { geminiDir: root })
		const attached = await withQuotaEvents(files, { geminiDir: root })
		const methods = attached.flatMap((file) => file.quotaAttachments.map((entry) => [file.built.thread.sessionId, entry.method]))
		assert.deepEqual(methods, [
			[SESSION, 'id_on_line'],
			[SESSION, 'id_nearby'],
			[OTHER, 'id_in_file'],
			[other, 'time_overlap'],
		])
		const quota = attached.find((file) => file.built.thread.sessionId === SESSION)!.built.timeline.errors
		assert.deepEqual(quota.map((error) => error.kind), ['quota_rejected', 'quota_rejected'], 'the duplicate line of one rejection adds no event')
		assert.equal(quota[0]!.resetsAtMs, at(110) + (55 * 60 + 50) * 1000)
	})
})

test('sync stores the Antigravity corpus, keeps it private, and skips an unchanged cache', async () => {
	await withTempDir(async (root) => {
		const geminiDir = join(root, 'gemini')
		const ledgerHome = join(root, 'ledger')
		const claude = createClaudeFixture(join(root, 'claude'))
		writeTranscript(geminiDir, SESSION, [
			user(0, 0, `<USER_REQUEST>\nYou are working inside Orca. Your task ID is task_ae77cfd97730 ${SENTINEL_PRIVATE}`),
			planner(2, 1, { tool_calls: [call('run_command', { CommandLine: `"echo ${SENTINEL_PRIVATE}"` })], title: SENTINEL_PRIVATE }),
			tool(10, 2),
			user(4000, 3, 'continue'),
			planner(4002, 4),
		])
		writeSummaries(geminiDir, [[SESSION, 'file:///tmp/synthetic-workspace']])
		writeLog(geminiDir, 'a.log', [glog(BASE + 100_000, `${QUOTA} ${SESSION}`)], BASE + 200_000)

		const options = { ledgerHome, claudeDir: claude.claudeDir, geminiDir }
		await syncCache(options)
		const store = new CacheStore({ ledgerHome })
		try {
			const corpus = store.loadAntigravityData()
			assert.equal(corpus.threads.length, 1)
			assert.equal(corpus.threads[0]!.provider, 'gemini')
			assert.equal(corpus.requests.length, 2)
			assert.equal(corpus.requests[0]!.cwd, '/tmp/synthetic-workspace')
			assert.equal(corpus.facts[0]!.workspace, '/tmp/synthetic-workspace')
			assert.deepEqual(corpus.facts[0]!.taskIds, ['task_ae77cfd97730'])
			assert.equal(corpus.timeline.toolSpans.length, 1)
			assert.deepEqual(corpus.timeline.errors.map((error) => error.kind), ['quota_rejected'])
			assert.deepEqual(corpus.quotaAttachments.map((entry) => entry.method), ['id_on_line'])
			assert.equal(store.loadClaudeData().threads.every((thread) => thread.provider === 'claude'), true, 'Claude loads never see Gemini rows')
		} finally {
			store.close()
		}

		const db = new DatabaseSync(join(ledgerHome, 'cache.db'), { readOnly: true })
		try {
			for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
				const rows = JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())
				assert.ok(!rows.includes(SENTINEL_PRIVATE), `${name} holds no transcript text`)
			}
		} finally {
			db.close()
		}

		const again = await syncCache(options)
		assert.equal(again.mode, 'incremental')

		writeTranscript(geminiDir, SESSION, [user(0, 0, 'new'), planner(2, 1)])
		await syncCache(options)
		const second = new CacheStore({ ledgerHome })
		try {
			assert.equal(second.loadAntigravityData().requests.length, 1, 'a changed transcript replaces its rows')
			assert.equal(second.loadAntigravityData().timeline.errors.length, 1, 'the log is read again with it')
		} finally {
			second.close()
		}

		rmSync(join(geminiDir, 'antigravity-cli', 'brain', SESSION), { recursive: true })
		await syncCache(options)
		const third = new CacheStore({ ledgerHome })
		try {
			assert.equal(third.loadAntigravityData().threads.length, 0, 'a removed conversation leaves the cache')
		} finally {
			third.close()
		}
	})
})

test('a changed quota log rewrites the attachments without a transcript change', async () => {
	await withTempDir(async (root) => {
		const geminiDir = join(root, 'gemini')
		const ledgerHome = join(root, 'ledger')
		const claude = createClaudeFixture(join(root, 'claude'))
		writeTranscript(geminiDir, SESSION, [user(0, 0, 'a'), planner(2, 1), planner(600, 2)])
		const options = { ledgerHome, claudeDir: claude.claudeDir, geminiDir }
		await syncCache(options)
		writeLog(geminiDir, 'a.log', [glog(BASE + 100_000, `${QUOTA} ${SESSION}`)], BASE + 200_000)
		await syncCache(options)
		const store = new CacheStore({ ledgerHome })
		try {
			assert.equal(store.loadAntigravityData().quotaAttachments.length, 1)
		} finally {
			store.close()
		}
	})
})

test('a sync with an explicit Claude directory and no Gemini directory never reads ~/.gemini', async () => {
	await withTempDir(async (root) => {
		const claude = createClaudeFixture(join(root, 'claude'))
		const ledgerHome = join(root, 'ledger')
		const original = process.env.HOME
		process.env.HOME = join(root, 'home')
		try {
			mkdirSync(join(root, 'home'), { recursive: true })
			writeTranscript(join(root, 'home', '.gemini'), SESSION, [user(0, 0, 'a'), planner(2, 1)])
			await syncCache({ ledgerHome, claudeDir: claude.claudeDir })
		} finally {
			if (original === undefined) delete process.env.HOME
			else process.env.HOME = original
		}
		const store = new CacheStore({ ledgerHome })
		try {
			assert.equal(store.loadAntigravityData().threads.length, 0)
		} finally {
			store.close()
		}
	})
})

test('doctor prints the Antigravity lines only when the cache holds a transcript', async () => {
	await withTempDir(async (root) => {
		const geminiDir = join(root, 'gemini')
		const claude = createClaudeFixture(join(root, 'claude'))
		const lines: string[] = []
		const io = { stdout: (line: string) => lines.push(line), stderr: (line: string) => lines.push(line) }
		const options = { ledgerHome: join(root, 'ledger'), claudeDir: claude.claudeDir, geminiDir, nowMs: BASE + 10 * 86_400_000 }
		await runCli(['doctor', '--since', 'all'], io, options)
		assert.ok(!lines.join('\n').includes('antigravity_'))

		writeTranscript(geminiDir, SESSION, [user(0, 0, 'a'), planner(2, 1), planner(4, 2, { model: undefined })])
		writeLog(geminiDir, 'a.log', [glog(BASE + 100_000, `${QUOTA} ${SESSION}`)], BASE + 200_000)
		lines.length = 0
		await runCli(['doctor', '--since', 'all'], io, options)
		const text = lines.join('\n')
		assert.match(text, /antigravity_sessions: 1 planner_steps=2 no_model=1 \(50\.0%\) \(estimated\)/)
		assert.match(text, /antigravity_quota: 1 id_on_line=1/)
		assert.match(text, /quota_stall .* via=id_on_line stall=no later wake/)
	})
})

test('the Antigravity step skips unchanged files, including a transcript of only noise, and reads a new summary row', async () => {
	await withTempDir(async (root) => {
		const geminiDir = join(root, 'gemini')
		const store = new CacheStore({ ledgerHome: join(root, 'ledger') })
		try {
			await store.withWriteLock(() => undefined).catch(() => undefined)
			const claude = createClaudeFixture(join(root, 'claude'))
			await syncCache({ store, claudeDir: claude.claudeDir })
			writeTranscript(geminiDir, SESSION, [user(0, 0, 'a'), planner(2, 1)])
			writeTranscript(geminiDir, OTHER, [{ step_index: 0, type: 'CHECKPOINT', source: 'SYSTEM', created_at: iso(0), content: 'x' }])
			const first = await syncAntigravity(store, { geminiDir })
			assert.equal(first.filesChanged, 2, 'a noise-only transcript still gets a row')
			assert.deepEqual(await syncAntigravity(store, { geminiDir }), { filesScanned: 2, filesChanged: 0, filesRemoved: 0 })
			assert.equal(store.loadAntigravityData().facts.find((facts) => facts.thread === SESSION)!.workspace, null)

			writeSummaries(geminiDir, [[SESSION, 'file:///tmp/late-workspace']])
			const after = await syncAntigravity(store, { geminiDir })
			assert.equal(after.filesChanged, 2)
			assert.equal(store.loadAntigravityData().facts.find((facts) => facts.thread === SESSION)!.workspace, '/tmp/late-workspace')
		} finally {
			store.close()
		}
	})
})
