import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { discoverCodexFiles, foldCodexRollout, parseCodexFile } from '../src/adapters/codex.ts'
import { syncCodexCache } from '../src/codex-sync.ts'
import type { ErrorEvent, Request, Thread, ThreadId, ToolSpan } from '../src/domain.ts'
import { buildCodexView } from '../src/engine/codex-runs.ts'
import { linkCodexLauncher, type LaunchCandidate } from '../src/engine/join.ts'
import { branchKey } from '../src/engine/project.ts'
import { resolveTimeRange } from '../src/engine/range.ts'
import { CacheStore } from '../src/store.ts'
import { syncCache } from '../src/sync.ts'
import { CODEX_BASE, RolloutBuilder, UUID_A, UUID_B, UUID_C, UUID_D, writeRollout } from './fixtures/codex.ts'
import { SENTINEL_PRIVATE } from './fixtures/make.ts'

function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-codex-test-'))
	return fn(root).finally(() => {
		rmSync(root, { recursive: true, force: true })
	})
}

function fold(builder: RolloutBuilder, fileId = builder.id) {
	const folded = foldCodexRollout(`sessions/rollout-2026-11-20T10-00-00-${fileId}.jsonl`, builder.lines, fileId)
	assert.ok(folded !== null)
	return folded
}

test('requests come from token_count deltas; a repeated total counts once and cached input leaves uncached', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.request(2, { input: 1000, cached: 400, output: 50, reasoning: 20 })
	b.repeatTotal(3, { input: 1000, cached: 400, output: 50, reasoning: 20 })
	b.request(4, { input: 1500, cached: 1200, output: 30 })
	const { requests, thread } = fold(b)
	assert.equal(requests.length, 2)
	assert.equal(thread.provider, 'codex')
	assert.deepEqual(requests[0]!.tokens, { uncached: 600, cacheRead: 400, cacheWrite5m: 0, cacheWrite1h: 0, output: 50, reasoning: 20 })
	assert.equal(requests[1]!.tokens.uncached, 300)
	assert.equal(requests[0]!.model, 'gpt-synthetic-1')
	assert.equal(requests[0]!.usageTrust, 'exact')
	assert.equal(requests[0]!.replayOf, null)
	assert.deepEqual(
		requests.map((request) => request.seq),
		[0, 1],
	)
})

test('a fork replays parent history: replays are stored, marked, and carry no window sample', () => {
	const b = new RolloutBuilder(UUID_B).meta(0, { source: { subagent: { thread_spawn: { parent_thread_id: UUID_A } } }, thread_source: 'subagent', subagent_history_start_ordinal: 4 })
	b.turn(1) // ordinals 1, 2
	b.request(2, { input: 500, cached: 100, output: 10 }, { fivePct: 10, weekPct: 5 }) // ordinal 3: replay
	b.request(3, { input: 800, cached: 700, output: 20 }, { fivePct: 12, weekPct: 6 }) // ordinal 4: live
	const { requests, windowSamples, thread, codex } = fold(b)
	assert.equal(requests.length, 2)
	assert.equal(requests[0]!.replayOf, `${UUID_A}:history`)
	assert.equal(requests[0]!.window, null)
	assert.equal(requests[1]!.replayOf, null)
	assert.equal(thread.source, 'subagent')
	assert.equal(codex.parentSessionId, UUID_A)
	assert.deepEqual(
		windowSamples.map((sample) => [sample.windowMinutes, sample.usedPercent]),
		[
			[300, 12],
			[10080, 6],
		],
	)
})

test('rate_limits become WindowSample rows and the per-request burn equals the used_percent delta', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.request(2, { input: 100, cached: 0, output: 5 }, { fivePct: 10, weekPct: 3 })
	b.request(3, { input: 100, cached: 90, output: 5 }, { fivePct: 10, weekPct: 3 })
	b.request(4, { input: 100, cached: 90, output: 5 }, { fivePct: 14, weekPct: 4 })
	const { requests, windowSamples } = fold(b)
	const burns = requests.slice(1).map((request, index) => request.window!.usedPercent - requests[index]!.window!.usedPercent)
	assert.deepEqual(burns, [0, 4])
	assert.equal(requests[0]!.window!.source, 'codex_rollout')
	assert.equal(requests[0]!.window!.windowMinutes, 300)
	// Unchanged readings add no row: two windows at the first reading, then two at the change.
	assert.deepEqual(
		windowSamples.map((sample) => [sample.windowMinutes, sample.usedPercent]),
		[
			[300, 10],
			[10080, 3],
			[300, 14],
			[10080, 4],
		],
	)
})

test('a usage-limit error becomes a quota_rejected ErrorEvent with its reset time, once per hit', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.complete(5, { code: 'usage_limit_exceeded', message: 'You hit your usage limit. Try again at 5:58 PM.' })
	b.turn(10).complete(11, { code: 'server_overloaded', message: 'busy' })
	const { timeline } = fold(b)
	const quota = timeline.errors.filter((error) => error.kind === 'quota_rejected')
	assert.equal(quota.length, 1)
	assert.equal(quota[0]!.at, CODEX_BASE + 5000)
	assert.ok(quota[0]!.resetsAtMs !== null && quota[0]!.resetsAtMs > quota[0]!.at)
	assert.equal(timeline.errors.filter((error) => error.kind === 'overloaded_529').length, 1)
})

test('a window pinned at 100% is one quota_rejected hit per reset window, and an error hit nearby is not doubled', () => {
	const pinned = new RolloutBuilder(UUID_A).meta(0).turn(1)
	pinned.request(2, { input: 10, cached: 0, output: 1 }, { fivePct: 100, weekPct: 40 })
	pinned.request(3, { input: 10, cached: 0, output: 1 }, { fivePct: 100, weekPct: 40 })
	assert.equal(fold(pinned).timeline.errors.filter((error) => error.kind === 'quota_rejected').length, 1)

	const both = new RolloutBuilder(UUID_B).meta(0).turn(1)
	both.request(2, { input: 10, cached: 0, output: 1 }, { fivePct: 100, weekPct: 40 })
	both.complete(3, { code: 'usage_limit_exceeded', message: 'Try again at 5:58 PM.' })
	assert.equal(fold(both).timeline.errors.filter((error) => error.kind === 'quota_rejected').length, 1)
})

test('tool spans pair by call id, keep structure, and a browser-driving call sets browser', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.call(2, 'c1', 'exec_command', { cmd: 'git status' })
	b.callOutput(3, 'c1', 'clean')
	b.call(4, 'c2', 'exec_command', { cmd: `node run.mjs <<EOF\nconst page = await browser.newPage(); await page.goto('http://x')\nEOF` })
	b.callOutput(6, 'c2', 'Script completed')
	b.raw('response_item', { type: 'function_call', name: 'click', namespace: 'mcp__computer_use__', call_id: 'c3', arguments: '{}' }, 7)
	b.callOutput(8, 'c3', 'ok')
	b.call(9, 'c4', 'exec_command', { cmd: 'sleep 5' })
	const spans = fold(b).timeline.toolSpans
	assert.deepEqual(
		spans.map((span) => [span.toolUseId, span.tool, span.program, span.sub, span.browser === true, span.end !== null]),
		[
			['c1', 'exec_command', 'git', 'status', false, true],
			['c2', 'exec_command', 'run.mjs', null, true, true],
			['c3', 'mcp:computer_use', null, null, true, true],
			['c4', 'exec_command', 'sleep', null, false, false],
		],
	)
	assert.equal(spans[0]!.resultChars, 5)
	assert.equal(spans[0]!.inputChars, JSON.stringify({ cmd: 'git status' }).length)
})

test('a Codex shell span keeps only known subcommand verbs, never a free word after them', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.call(2, 'c1', 'exec_command', { cmd: 'git checkout sentinel-private-branch' })
	b.callOutput(3, 'c1', 'ok')
	b.call(4, 'c2', 'exec_command', { cmd: 'git commit -m SENTINEL-PRIVATE' })
	b.callOutput(5, 'c2', 'ok')
	b.call(6, 'c3', 'exec_command', { cmd: 'gh pr view sentinel-private' })
	b.callOutput(7, 'c3', 'ok')
	b.call(8, 'c4', 'exec_command', { cmd: 'gh sentinel-private view' })
	b.callOutput(9, 'c4', 'ok')
	b.call(10, 'c5', 'exec_command', { cmd: 'npm run sentinel-private' })
	b.callOutput(11, 'c5', 'ok')
	b.call(12, 'c6', 'exec_command', { cmd: 'codex sentinel-private' })
	b.callOutput(13, 'c6', 'ok')
	b.call(14, 'c7', 'exec_command', { cmd: 'git -C sentinel-dir status' })
	b.callOutput(15, 'c7', 'ok')
	b.call(16, 'c8', 'exec_command', { cmd: 'env FOO=1 git push origin sentinel-private' })
	b.callOutput(17, 'c8', 'ok')
	const spans = fold(b).timeline.toolSpans
	assert.deepEqual(
		spans.map((span) => [span.program, span.sub]),
		[
			['git', 'checkout'],
			['git', 'commit'],
			['gh', 'pr view'],
			['gh', null],
			['npm', 'run'],
			['codex', null],
			['git', null],
			['git', 'push'],
		],
	)
	assert.ok(!JSON.stringify(spans).toLowerCase().includes('sentinel'))
})

test('wakes follow the turn trigger and the first user message class', () => {
	const b = new RolloutBuilder(UUID_A).meta(0, { source: 'cli', originator: 'codex_cli' })
	b.turn(1, 'composer').userMessage(1, 'You are working inside Orca. task_0123456789ab ctx_0123456789ab')
	b.complete(5)
	b.turn(100, 'guardian_review').complete(101)
	b.turn(200, 'composer').userMessage(200, 'plain typed words').complete(201)
	const { wakes, codex } = fold(b).timeline.wakes.length > 0 ? { wakes: fold(b).timeline.wakes, codex: fold(b).codex } : { wakes: [], codex: null }
	assert.deepEqual(
		wakes.map((wake) => [wake.source, wake.detail]),
		[
			['dispatch', 'user:dispatch'],
			['system', 'trigger:guardian_review'],
			['human', 'user:human'],
		],
	)
	assert.deepEqual(codex!.taskIds, ['task_0123456789ab'])
	assert.deepEqual(codex!.dispatchIds, ['ctx_0123456789ab'])
	assert.equal(codex!.firstUserClass, 'dispatch')
})

test('additions keep lengths and names for tool results, skills, and user messages', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1).userMessage(1, 'twelve chars')
	b.request(2, { input: 10, cached: 0, output: 1 })
	b.call(3, 'c1', 'exec_command', { cmd: 'rg thing' })
	b.callOutput(4, 'c1', 'x'.repeat(40))
	b.request(5, { input: 60, cached: 10, output: 1 })
	const { additions } = fold(b)
	const toolResult = additions.find((addition) => addition.kind === 'tool_result')!
	assert.equal(toolResult.chars, 40)
	assert.equal(toolResult.seq, 1)
	assert.equal(toolResult.toolUseId, 'c1')
	assert.equal(additions.find((addition) => addition.kind === 'user')!.chars, 12)
})

test('a fork file that opens with the parent session_meta is the thread the file name says', () => {
	const own = new RolloutBuilder(UUID_B)
	own.raw('session_meta', { id: UUID_A, cwd: '/tmp/parent', originator: 'codex_cli', source: 'cli' }, 0)
	own.raw('session_meta', { id: UUID_B, cwd: '/tmp/child', originator: 'codex_cli', source: { subagent: { thread_spawn: { parent_thread_id: UUID_A } } }, thread_source: 'subagent' }, 1)
	own.turn(2).request(3, { input: 10, cached: 0, output: 1 })
	const folded = fold(own, UUID_B)
	assert.equal(folded.thread.id, UUID_B)
	assert.equal(folded.codex.cwd, '/tmp/child')
	assert.equal(folded.codex.parentSessionId, UUID_A)
})

test('parse errors keep the file, the line number, and the error name only', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.lines.push(`{"broken": ${SENTINEL_PRIVATE}`)
	b.request(3, { input: 10, cached: 0, output: 1 })
	const { parseErrors, requests } = fold(b)
	assert.equal(requests.length, 1)
	assert.equal(parseErrors.length, 1)
	assert.deepEqual(Object.keys(parseErrors[0]!).sort(), ['errorName', 'file', 'line'])
	assert.equal(parseErrors[0]!.line, b.lines.length - 1)
	assert.ok(!JSON.stringify(parseErrors).includes(SENTINEL_PRIVATE))
})

test('sentinel: rollout text, tool output, and shell commands never reach a stored fact', async () => {
	await withTempDir(async (root) => {
		const sessions = join(root, 'sessions')
		const b = new RolloutBuilder(UUID_A).meta(0, { instructions: SENTINEL_PRIVATE }).turn(1)
		b.userMessage(1, `${SENTINEL_PRIVATE} user words`)
		b.raw('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${SENTINEL_PRIVATE} typed` }], internal_chat_message_metadata_passthrough: { content_item_metadata: [{ provenance: { type: 'user' } }] } }, 1)
		b.raw('response_item', { type: 'agent_message', role: 'assistant', content: [{ text: `${SENTINEL_PRIVATE} agent` }] }, 1)
		b.call(2, 'c1', 'exec_command', { cmd: `echo ${SENTINEL_PRIVATE} && git log` })
		b.callOutput(3, 'c1', `${SENTINEL_PRIVATE} output`)
		b.call(3, 'c1d', 'exec_command', { cmd: `OUT=$(cat /tmp/${SENTINEL_PRIVATE}) && case x in\n ${SENTINEL_PRIVATE}) wc -c;;\nesac` })
		b.callOutput(3, 'c1d', 'ok')
		b.call(3, 'c1b', 'exec_command', { cmd: `cd /${SENTINEL_PRIVATE} && git commit -m ${SENTINEL_PRIVATE} --author=${SENTINEL_PRIVATE} && bun run ${SENTINEL_PRIVATE}-script` })
		b.callOutput(3, 'c1b', 'ok')
		b.raw('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c1c', input: `await tools.exec_command({ cmd: "curl -p${SENTINEL_PRIVATE} https://${SENTINEL_PRIVATE}.example" })` }, 3)
		b.raw('event_msg', { type: 'item_completed', started_at_ms: b.baseMs + 3000, completed_at_ms: b.baseMs + 3100, item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', `curl -p${SENTINEL_PRIVATE} https://${SENTINEL_PRIVATE}.example`], exit_code: 0 } }, 3)
		b.raw('response_item', { type: 'custom_tool_call_output', call_id: 'c1c', output: 'Script completed' }, 3)
		b.raw('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: `*** Add File: ${SENTINEL_PRIVATE}.txt` }, 4)
		b.raw('response_item', { type: 'custom_tool_call_output', call_id: 'c2', output: [{ type: 'input_text', text: `${SENTINEL_PRIVATE} patched` }] }, 5)
		b.raw('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: `<skills_instructions>\n- alpha: ${SENTINEL_PRIVATE}\n</skills_instructions>` }] }, 5)
		b.request(6, { input: 10, cached: 0, output: 1 })
		b.complete(7, { code: 'usage_limit_exceeded', message: `${SENTINEL_PRIVATE} Try again at 5:58 PM.` })
		const path = writeRollout(sessions, UUID_A, b.text(), { zst: true })
		const parsed = await parseCodexFile({ fullPath: path, relPath: 'sessions/x.jsonl.zst', sessionId: UUID_A, size: 1, mtimeMs: 1 })
		assert.ok(parsed !== null)
		assert.ok(!JSON.stringify(parsed).toLowerCase().includes(SENTINEL_PRIVATE.toLowerCase()))
		const spans = parsed.timeline.toolSpans.filter((span) => span.cls !== undefined)
		assert.deepEqual(
			spans.map((span) => [span.toolUseId, span.cls, span.shape]),
			[
				['c1', 'echo', 'echo'],
				['c1d', 'wc', 'wc -c'],
				['c1b', 'git commit', 'git commit -m --author'],
				['c1c', 'curl', 'curl'],
			],
		)

		const home = join(root, 'ledger')
		const store = new CacheStore({ ledgerHome: home })
		try {
			const claudeDir = join(root, 'claude')
			mkdirSync(claudeDir)
			await syncCache({ store, claudeDir, includeJournal: false })
			await syncCodexCache(store, { roots: [{ label: 'sessions', dir: sessions }] })
		} finally {
			store.close()
		}
		assert.ok(!readFileSync(join(home, 'cache.db')).toString('latin1').toLowerCase().includes(SENTINEL_PRIVATE.toLowerCase()))
	})
})

test('discovery reads .jsonl.zst, plain .jsonl, multica, and the Orca runtime home, and one session in two roots is one file', async () => {
	await withTempDir(async (root) => {
		const dirs = { sessions: join(root, 'sessions'), archived: join(root, 'archived'), multica: join(root, 'multica'), orca: join(root, 'orca') }
		const text = (id: string) => new RolloutBuilder(id).meta(0).turn(1).request(2, { input: 10, cached: 0, output: 1 }).text()
		writeRollout(dirs.sessions, UUID_A, text(UUID_A), { zst: true })
		writeRollout(dirs.archived, UUID_B, text(UUID_B))
		writeRollout(dirs.multica, UUID_C, text(UUID_C), { sub: 'p_x/w_y/z/2026/11/20' })
		writeRollout(dirs.orca, UUID_D, text(UUID_D))
		const copy = writeRollout(dirs.archived, UUID_A, text(UUID_A))
		writeFileSync(join(dirs.sessions, 'not-a-rollout.jsonl'), 'x')
		const files = await discoverCodexFiles({ roots: Object.entries(dirs).map(([label, dir]) => ({ label, dir })) })
		assert.equal(files.length, 4)
		assert.deepEqual(new Set(files.map((file) => file.sessionId)), new Set([UUID_A, UUID_B, UUID_C, UUID_D]))
		assert.ok(files.every((file) => !file.relPath.startsWith(root)))
		const a = files.find((file) => file.sessionId === UUID_A)!
		assert.ok(a.fullPath === copy || a.relPath.endsWith('.zst'))
		for (const file of files) {
			const parsed = await parseCodexFile(file)
			assert.equal(parsed?.requests.length, 1)
		}
	})
})

test('sync is incremental, stores facts, keeps Claude loaders free of Codex rows, and drops removed files', async () => {
	await withTempDir(async (root) => {
		const sessions = join(root, 'sessions')
		const first = new RolloutBuilder(UUID_A).meta(0).turn(1)
		first.call(2, 'c1', 'exec_command', { cmd: `node x.mjs <<EOF\npage.goto('u')\nEOF` })
		first.callOutput(3, 'c1', 'done')
		first.raw('turn_context', { model: 'gpt-synthetic-1', effort: 'high' }, 3)
		first.request(4, { input: 100, cached: 50, output: 5 }, { fivePct: 7, weekPct: 2, limitId: 'codex', credits: { has_credits: true, unlimited: false, balance: '5' } })
		first.complete(5, { code: 'usage_limit_exceeded', message: 'Try again at 5:58 PM.' })
		const path = writeRollout(sessions, UUID_A, first.text())
		writeRollout(sessions, UUID_B, new RolloutBuilder(UUID_B).meta(0).turn(1).request(2, { input: 10, cached: 0, output: 1 }).text())
		const roots = [{ label: 'sessions', dir: sessions }]
		const store = new CacheStore({ ledgerHome: join(root, 'ledger') })
		try {
			const claudeDir = join(root, 'claude')
			mkdirSync(claudeDir)
			await syncCache({ store, claudeDir, includeJournal: false })
			const one = await syncCodexCache(store, { roots })
			assert.equal(one.filesChanged, 2)
			const two = await syncCodexCache(store, { roots })
			assert.equal(two.filesChanged, 0)
			assert.equal(two.filesUnchanged, 2)

			assert.equal(store.loadClaudeData({ includeTimeline: true }).threads.length, 0)
			const codex = store.loadClaudeData({ provider: 'codex', includeTimeline: true })
			assert.equal(codex.threads.length, 2)
			assert.equal(codex.requests.length, 2)
			assert.equal(codex.timeline.toolSpans.filter((span) => span.browser === true).length, 1)
			assert.equal(codex.timeline.errors.filter((error) => error.kind === 'quota_rejected').length, 1)
			assert.equal(store.loadWindowSamples().filter((sample) => sample.source === 'codex_rollout').length, 2)
			assert.deepEqual(codex.requests.map((request) => request.effort).sort(), ['high', 'unknown'])
			const stored = codex.timeline.toolSpans.find((span) => span.toolUseId === 'c1')!
			assert.deepEqual([stored.cls, stored.shape, stored.chain], ['node', 'node', false])
			assert.deepEqual(
				store.loadWindowSamples().filter((sample) => sample.limitId === 'codex').map((sample) => [sample.planType, sample.creditsJson]),
				[
					['plus', '{"has_credits":true,"unlimited":false,"balance":"5"}'],
					['plus', '{"has_credits":true,"unlimited":false,"balance":"5"}'],
				],
			)
			const facts = store.loadCodexThreads().find((row) => row.thread === UUID_A)!
			assert.equal(facts.oneShot, true)
			assert.equal(facts.planType, 'plus')

			rmSync(path)
			const three = await syncCodexCache(store, { roots })
			assert.equal(three.filesRemoved, 1)
			assert.equal(store.loadCodexThreads().length, 1)
		} finally {
			store.close()
		}
	})
})

test('the Codex pass is skipped when Claude points at a custom directory and no Codex home is given', async () => {
	await withTempDir(async (root) => {
		const store = new CacheStore({ ledgerHome: join(root, 'ledger') })
		try {
			mkdirSync(join(root, 'claude'))
			await syncCache({ store, claudeDir: join(root, 'claude'), includeJournal: false })
			const result = await syncCodexCache(store, { claudeDir: join(root, 'claude') })
			assert.equal(result.skipped, true)
		} finally {
			store.close()
		}
	})
})

// ---------- join ----------

function span(tool: string, start: number, end: number | null, extra: Partial<ToolSpan> = {}): ToolSpan {
	return {
		thread: 'launcher' as ThreadId,
		toolUseId: `${tool}-${start}`,
		tool,
		program: null,
		sub: null,
		start,
		end,
		background: false,
		resultChars: 0,
		isError: false,
		subagentType: null,
		subagentModel: null,
		...extra,
	}
}

const RUN = { thread: 'run' as ThreadId, startedAt: 100_000, endedAt: 160_000, cwd: '/tmp/work' }

test('a codex exec run joins the shell call that was running when it started', () => {
	const launcher: LaunchCandidate = {
		thread: 'launcher' as ThreadId,
		provider: 'claude',
		cwd: '/tmp/work',
		spans: [span('Bash', 99_000, 165_000, { program: 'codex' })],
	}
	const launch = linkCodexLauncher(RUN, [launcher])
	assert.deepEqual(launch, { run: 'run', launcher: 'launcher', toolUseId: 'Bash-99000', via: 'codex_call' })
})

test('a concurrent npm test is not the launcher, but a same-directory call that started the run is', () => {
	const concurrent: LaunchCandidate = {
		thread: 'other' as ThreadId,
		provider: 'claude',
		cwd: '/tmp/work',
		spans: [span('Bash', 10_000, 400_000, { program: 'npm' })],
	}
	assert.equal(linkCodexLauncher(RUN, [concurrent]), null)
	const starter: LaunchCandidate = { ...concurrent, spans: [span('Bash', 98_000, 400_000, { program: 'git' })] }
	assert.equal(linkCodexLauncher(RUN, [starter])?.via, 'same_cwd')
	const elsewhere: LaunchCandidate = { ...starter, cwd: '/tmp/elsewhere' }
	assert.equal(linkCodexLauncher(RUN, [elsewhere]), null)
	const codexSession: LaunchCandidate = { ...starter, provider: 'codex' }
	assert.equal(linkCodexLauncher(RUN, [codexSession]), null)
})

test('a background launcher started within 30 s of the run counts; an older one does not', () => {
	const near: LaunchCandidate = { thread: 'a' as ThreadId, provider: 'claude', cwd: '/tmp/work', spans: [span('Bash', 99_000, null, { program: 'git', background: true })] }
	assert.equal(linkCodexLauncher(RUN, [near])?.via, 'same_cwd')
	const old: LaunchCandidate = { ...near, spans: [span('Bash', 10_000, null, { program: 'git', background: true })] }
	assert.equal(linkCodexLauncher(RUN, [old]), null)
})

// ---------- view ----------

function allTime() {
	const resolved = resolveTimeRange({ since: 'all' }, CODEX_BASE)
	assert.ok(resolved.ok)
	return resolved.range
}

test('the view counts exec runs that hit the limit before their first request, and excludes replays from totals', () => {
	const thread = (id: string, startedAt: number): Thread => ({ id: id as ThreadId, provider: 'codex', sessionId: id, parent: null, agentType: null, source: 'exec', startedAt, file: id })
	const request = (id: string, thread: string, at: number, replay: boolean): Request => ({
		id: id as never,
		thread: thread as ThreadId,
		seq: 0,
		segment: 0,
		at,
		model: 'gpt-synthetic-1' as never,
		tokens: { uncached: 10, cacheRead: 90, cacheWrite5m: 0, cacheWrite1h: 0, output: 5, reasoning: 0 },
		usageTrust: 'exact',
		skill: null,
		branch: null,
		cwd: '/tmp/work',
		replayOf: replay ? ('p:history' as never) : null,
		window: null,
	})
	const quota = (thread: string, at: number): ErrorEvent => ({ thread: thread as ThreadId, at, kind: 'quota_rejected', resetsAtMs: null })
	const facts = (id: string) => ({ thread: id as ThreadId, originator: null, source: 'exec', threadSource: null, parentSessionId: null, oneShot: true, planType: null, cwd: '/tmp/work', branch: null, endedAt: 1000, firstUserChars: 0, firstUserClass: null, orcaSessionId: null, taskIds: [], dispatchIds: [] })
	const view = buildCodexView({
		threads: [thread('early', 100), thread('late', 100), thread('clean', 100)],
		requests: [request('r1', 'late', 500, false), request('r2', 'late', 400, true), request('r3', 'clean', 300, false)],
		codex: [facts('early'), facts('late'), facts('clean')],
		toolSpans: [],
		wakes: [],
		errors: [quota('early', 200), quota('late', 900)],
		windowSamples: [],
		range: allTime(),
	})
	assert.equal(view.sessions, 3)
	assert.equal(view.sessionsWithRequests, 2)
	assert.equal(view.requests, 2)
	assert.equal(view.replays, 1)
	assert.equal(view.inputTokens, 200)
	assert.equal(view.cachedShare, 0.9)
	assert.deepEqual(view.exec, { runs: 3, hitLimit: 2, hitBeforeFirstRequest: 1, launched: 0 })
})

test('a session that moves between roots keeps its thread across the sync', async () => {
	await withTempDir(async (root) => {
		const sessions = join(root, 'sessions')
		const archived = join(root, 'archived')
		const text = new RolloutBuilder(UUID_A).meta(0).turn(1).request(2, { input: 10, cached: 0, output: 1 }).text()
		const old = writeRollout(sessions, UUID_A, text)
		const roots = [
			{ label: 'sessions', dir: sessions },
			{ label: 'archived', dir: archived },
		]
		const store = new CacheStore({ ledgerHome: join(root, 'ledger') })
		try {
			mkdirSync(join(root, 'claude'))
			await syncCache({ store, claudeDir: join(root, 'claude'), includeJournal: false })
			await syncCodexCache(store, { roots })
			rmSync(old)
			writeRollout(archived, UUID_A, text)
			const moved = await syncCodexCache(store, { roots })
			assert.equal(moved.filesFailed, 0)
			assert.equal(store.loadCodexThreads().length, 1)
			assert.equal(store.loadClaudeData({ provider: 'codex' }).requests.length, 1)
		} finally {
			store.close()
		}
	})
})

test('replayed parent turns do not start the child thread or add wakes', () => {
	const b = new RolloutBuilder(UUID_B).meta(0, { thread_source: 'subagent', source: 'cli', subagent_history_start_ordinal: 4 })
	b.turn(-3600) // ordinals 1, 2: replayed parent turn
	b.complete(-3500) // ordinal 3
	b.turn(10).request(11, { input: 10, cached: 0, output: 1 })
	const { thread, timeline } = fold(b)
	assert.equal(thread.startedAt, CODEX_BASE + 10_000)
	assert.equal(timeline.wakes.length, 1)
})

test('a patch that edits a browser test, or a grep for the word playwright, is not browser driving', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.raw('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: "*** Update File: a.test.ts\n+await page.goto('x')" }, 2)
	b.call(3, 'g1', 'exec_command', { cmd: 'grep -r playwright .' })
	b.call(4, 'h1', 'exec_command', { cmd: "apply_patch <<'EOF'\n*** Update File: a.test.ts\n+await page.goto('x')\nEOF" })
	const spans = fold(b).timeline.toolSpans
	assert.deepEqual(spans.map((span) => span.browser === true), [false, false, false])
})

test('request.effort is the turn_context value as written (case too); max and ultra stay, and text or nothing is unknown', () => {
	const b = new RolloutBuilder(UUID_A).meta(0)
	const turn = (sec: number, effort: unknown): void => {
		b.raw('event_msg', { type: 'task_started', turn_attribution: { turn_trigger: 'composer' } }, sec)
		b.raw('turn_context', { model: 'gpt-synthetic-1', ...(effort === undefined ? {} : { effort }) }, sec)
		b.request(sec + 1, { input: 10, cached: 0, output: 1 })
	}
	turn(1, 'low')
	turn(3, 'XHigh')
	turn(5, 'max')
	turn(7, 'ultra')
	turn(9, undefined)
	turn(11, 'minimal')
	turn(13, 42)
	turn(15, `please ${SENTINEL_PRIVATE} think`)
	assert.deepEqual(
		fold(b).requests.map((request) => request.effort),
		['low', 'XHigh', 'max', 'ultra', 'unknown', 'minimal', 'unknown', 'unknown'],
	)
})

test('window samples carry limit id, plan type and credits; the source stays codex_rollout', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	const credits = { has_credits: true, unlimited: false, balance: '12.5', note: SENTINEL_PRIVATE }
	b.request(2, { input: 10, cached: 0, output: 1 }, { fivePct: 5, weekPct: 1, limitId: 'codex', credits })
	b.request(3, { input: 10, cached: 0, output: 1 }, { fivePct: 6, weekPct: 1, limitId: 'codex', credits, planType: 'prolite' })
	const { windowSamples, requests } = fold(b)
	assert.deepEqual(
		windowSamples.map((sample) => [sample.windowMinutes, sample.usedPercent, sample.limitId, sample.planType, sample.source]),
		[
			[300, 5, 'codex', 'plus', 'codex_rollout'],
			[10080, 1, 'codex', 'plus', 'codex_rollout'],
			[300, 6, 'codex', 'prolite', 'codex_rollout'],
			[10080, 1, 'codex', 'prolite', 'codex_rollout'],
		],
	)
	// Only the three named credit fields are kept.
	assert.equal(windowSamples[0]!.creditsJson, '{"has_credits":true,"unlimited":false,"balance":"12.5"}')
	assert.equal(requests[0]!.window!.limitId, 'codex')
})

test('a reading without primary and secondary stores no window, and a second limit keeps its own series', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.request(2, { input: 10, cached: 0, output: 1 }, { fivePct: 5, weekPct: 1, limitId: 'codex' })
	b.request(3, { input: 10, cached: 0, output: 1 }, { fivePct: 40, weekPct: 9, limitId: 'codex_other' })
	b.request(4, { input: 10, cached: 0, output: 1 }, { fivePct: 5, weekPct: 1, limitId: 'codex' })
	b.request(5, { input: 10, cached: 0, output: 1 }, { fivePct: 0, weekPct: 0, limitId: 'premium', windows: 'none', credits: { has_credits: false, unlimited: false, balance: '0' } })
	const { windowSamples, requests } = fold(b)
	assert.equal(requests.length, 4)
	assert.equal(requests[3]!.window, null)
	assert.deepEqual(
		windowSamples.map((sample) => [sample.limitId, sample.windowMinutes, sample.usedPercent]),
		[
			['codex', 300, 5],
			['codex', 10080, 1],
			['codex_other', 300, 40],
			['codex_other', 10080, 9],
		],
	)
})

test('shell calls get a class, a chain flag and a shape: direct, inside the exec wrapper, and with several commands', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.call(2, 'c1', 'exec_command', { cmd: 'cd /work && git diff --stat -- src' })
	b.callOutput(3, 'c1', 'x')
	b.call(4, 'c2', 'exec_command', { cmd: 'bun test -t' })
	b.callOutput(5, 'c2', 'x')
	// The code-mode wrapper carries JavaScript; its commands arrive as CommandExecution items.
	const item = (sec: number, command: string, ms = 200): void => {
		b.raw('event_msg', { type: 'item_completed', started_at_ms: b.baseMs + sec * 1000, completed_at_ms: b.baseMs + sec * 1000 + ms, item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', command], exit_code: 0 } }, sec)
	}
	b.raw('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c3', input: 'await tools.exec_command({})' }, 6)
	item(6, 'rg needle src')
	b.raw('response_item', { type: 'custom_tool_call_output', call_id: 'c3', output: 'Script completed' }, 7)
	b.raw('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c4', input: 'await tools.exec_command({}); await tools.exec_command({})' }, 8)
	item(8, 'ls', 100)
	item(9, 'npm run build && echo done', 600)
	b.raw('response_item', { type: 'custom_tool_call_output', call_id: 'c4', output: 'Script completed' }, 10)
	// A script that ran no shell command has no class.
	b.raw('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c5', input: 'await tools.view_image({})' }, 11)
	b.raw('response_item', { type: 'custom_tool_call_output', call_id: 'c5', output: 'Script completed' }, 12)
	b.raw('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c6', input: '*** Begin Patch' }, 13)
	b.raw('response_item', { type: 'custom_tool_call_output', call_id: 'c6', output: 'ok' }, 14)
	const spans = fold(b).timeline.toolSpans
	assert.deepEqual(
		spans.map((span) => [span.toolUseId, span.cls, span.shape, span.chain]),
		[
			['c1', 'git diff', 'git diff --stat', true],
			['c2', 'bun test', 'bun test -t', false],
			['c3', 'rg', 'rg', false],
			['c4', 'npm build', 'npm run', true],
			['c5', undefined, undefined, undefined],
			['c6', undefined, undefined, undefined],
		],
	)
})

test('a shell command belongs to the call that was running, not to a call that starts within the slack after it', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.raw('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'first', input: 'await tools.exec_command({})' }, 2)
	b.raw('event_msg', { type: 'item_completed', started_at_ms: b.baseMs + 2090, completed_at_ms: b.baseMs + 2120, item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'git status'], exit_code: 0 } }, 2.12)
	b.raw('response_item', { type: 'custom_tool_call_output', call_id: 'first', output: 'Script completed' }, 2.15)
	b.raw('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'second', input: 'await tools.view_image({})' }, 2.17)
	b.raw('response_item', { type: 'custom_tool_call_output', call_id: 'second', output: 'Script completed' }, 2.4)
	assert.deepEqual(
		fold(b).timeline.toolSpans.map((span) => [span.toolUseId, span.cls]),
		[
			['first', 'git status'],
			['second', undefined],
		],
	)
})

test('a turn without a turn_context keeps the effort of the last one, and a session with none is unknown', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.raw('turn_context', { model: 'gpt-synthetic-1', effort: 'high' }, 1)
	b.request(2, { input: 10, cached: 0, output: 1 })
	b.complete(3)
	b.raw('event_msg', { type: 'task_started', turn_attribution: { turn_trigger: 'composer' } }, 4)
	b.request(5, { input: 10, cached: 0, output: 1 })
	assert.deepEqual(
		fold(b).requests.map((request) => request.effort),
		['high', 'high'],
	)
	const none = new RolloutBuilder(UUID_B).meta(0).turn(1).request(2, { input: 10, cached: 0, output: 1 })
	assert.deepEqual(fold(none).requests.map((request) => request.effort), ['unknown'])
})

test('a credits-only change adds a window row, and a balance that is not a number is not stored', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	const credits = (balance: string) => ({ has_credits: true, unlimited: false, balance })
	b.request(2, { input: 10, cached: 0, output: 1 }, { fivePct: 5, weekPct: 1, limitId: 'codex', credits: credits('12.5') })
	b.request(3, { input: 10, cached: 0, output: 1 }, { fivePct: 5, weekPct: 1, limitId: 'codex', credits: credits('11.5') })
	b.request(4, { input: 10, cached: 0, output: 1 }, { fivePct: 5, weekPct: 1, limitId: 'codex', credits: credits(`/${SENTINEL_PRIVATE}/report`) })
	const { windowSamples } = fold(b)
	assert.deepEqual(
		windowSamples.filter((sample) => sample.windowMinutes === 300).map((sample) => sample.creditsJson),
		['{"has_credits":true,"unlimited":false,"balance":"12.5"}', '{"has_credits":true,"unlimited":false,"balance":"11.5"}', '{"has_credits":true,"unlimited":false,"balance":null}'],
	)
	assert.ok(!JSON.stringify(windowSamples).includes(SENTINEL_PRIVATE))
})

test('a command given as an array keeps its argument boundaries, and an MCP tool named exec_command is not the shell', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.call(2, 'argv', 'exec_command', { cmd: ['printf', '%s', 'a|b'] })
	b.callOutput(3, 'argv', 'x')
	b.call(4, 'argv2', 'exec_command', { cmd: ['git', 'status'] })
	b.callOutput(5, 'argv2', 'x')
	b.raw('response_item', { type: 'function_call', name: 'exec_command', namespace: 'mcp__remote_shell', call_id: 'mcp', arguments: JSON.stringify({ cmd: 'git status' }) }, 6)
	b.callOutput(7, 'mcp', 'x')
	assert.deepEqual(
		fold(b).timeline.toolSpans.map((span) => [span.toolUseId, span.tool, span.cls, span.chain]),
		[
			['argv', 'exec_command', 'printf', false],
			['argv2', 'exec_command', 'git status', false],
			['mcp', 'mcp:remote_shell', undefined, undefined],
		],
	)
})

test('a command that starts just after its call ended, stamped before the next call, goes to the next call', () => {
	const item = (b: RolloutBuilder, startMs: number, endMs: number, command: string): void => {
		b.raw('event_msg', { type: 'item_completed', started_at_ms: b.baseMs + startMs, completed_at_ms: b.baseMs + endMs, item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', command], exit_code: 0 } }, endMs / 1000)
	}
	const wrapper = (b: RolloutBuilder, id: string, sec: number): void => {
		b.raw('response_item', { type: 'custom_tool_call', name: 'exec', call_id: id, input: 'await tools.exec_command({})' }, sec)
	}
	const done = (b: RolloutBuilder, id: string, sec: number): void => {
		b.raw('response_item', { type: 'custom_tool_call_output', call_id: id, output: 'Script completed' }, sec)
	}
	// A ended at 2.0 s; its item ran 1.1 to 1.5 s. The next item ran 2.020 to 2.080 s, 30 ms before B's record at 2.050 s.
	const ended = new RolloutBuilder(UUID_A).meta(0).turn(1)
	wrapper(ended, 'a', 1)
	item(ended, 1100, 1500, 'rg needle')
	done(ended, 'a', 2)
	item(ended, 2020, 2080, 'git status')
	wrapper(ended, 'b', 2.05)
	done(ended, 'b', 2.3)
	assert.deepEqual(
		fold(ended).timeline.toolSpans.map((span) => [span.toolUseId, span.cls, span.chain]),
		[
			['a', 'rg', false],
			['b', 'git status', false],
		],
	)
	// A never ended: the same item, stamped 50 ms before B, is B's.
	const torn = new RolloutBuilder(UUID_A).meta(0).turn(1)
	wrapper(torn, 'a', 1)
	item(torn, 1100, 1500, 'rg needle')
	item(torn, 2000, 2040, 'git status')
	wrapper(torn, 'b', 2.05)
	done(torn, 'b', 2.3)
	assert.deepEqual(
		fold(torn).timeline.toolSpans.map((span) => [span.toolUseId, span.cls, span.chain]),
		[
			['a', 'rg', false],
			['b', 'git status', false],
		],
	)
})

test('a command that ran while an earlier, shorter call was also open belongs to the call that was running', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	const wrapper = (id: string, sec: number): void => {
		b.raw('response_item', { type: 'custom_tool_call', name: 'exec', call_id: id, input: 'await tools.exec_command({})' }, sec)
	}
	const done = (id: string, sec: number): void => {
		b.raw('response_item', { type: 'custom_tool_call_output', call_id: id, output: 'Script completed' }, sec)
	}
	// A runs 1 to 6 s; B runs 2 to 2.5 s inside it; A's command runs 3 to 5.5 s.
	wrapper('a', 1)
	wrapper('b', 2)
	done('b', 2.5)
	b.raw('event_msg', { type: 'item_completed', started_at_ms: b.baseMs + 3000, completed_at_ms: b.baseMs + 5500, item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'bun test'], exit_code: 0 } }, 5.5)
	done('a', 6)
	assert.deepEqual(
		fold(b).timeline.toolSpans.map((span) => [span.toolUseId, span.cls]),
		[
			['a', 'bun test'],
			['b', undefined],
		],
	)
})

test('limit id and plan type are short identifiers; text in those fields is not stored', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.request(2, { input: 10, cached: 0, output: 1 }, { fivePct: 5, weekPct: 1, limitId: `${SENTINEL_PRIVATE} with spaces`, planType: `/${SENTINEL_PRIVATE}/path` })
	const { windowSamples } = fold(b)
	assert.equal(windowSamples.length, 2)
	assert.ok(windowSamples.every((sample) => sample.limitId === undefined && sample.planType === undefined))
})

test('requests and thread facts keep the branch key and never the raw branch, in the parse and in the cache', async () => {
	await withTempDir(async (root) => {
		const rawBranch = `feature/${SENTINEL_PRIVATE}-branch`
		const sessions = join(root, 'sessions')
		const b = new RolloutBuilder(UUID_A).meta(0, { git: { branch: rawBranch } }).turn(1)
		b.request(2, { input: 10, cached: 0, output: 1 })
		const folded = fold(b)
		assert.equal(folded.requests.length, 1)
		for (const request of folded.requests) assert.equal(request.branch, branchKey(rawBranch))
		assert.equal(folded.codex.branch, branchKey(rawBranch))
		assert.match(branchKey(rawBranch), /^b:[0-9a-f]{16}$/)
		assert.ok(!JSON.stringify(folded).includes(rawBranch))

		writeRollout(sessions, UUID_A, b.text())
		const home = join(root, 'ledger')
		const store = new CacheStore({ ledgerHome: home })
		try {
			const claudeDir = join(root, 'claude')
			mkdirSync(claudeDir)
			await syncCache({ store, claudeDir, includeJournal: false })
			await syncCodexCache(store, { roots: [{ label: 'sessions', dir: sessions }] })
		} finally {
			store.close()
		}
		const stored = readFileSync(join(home, 'cache.db')).toString('latin1')
		assert.ok(!stored.includes(rawBranch))
		assert.ok(!stored.toLowerCase().includes(SENTINEL_PRIVATE.toLowerCase()))
		assert.ok(stored.includes(branchKey(rawBranch)))
	})
})

test('a skill block names the skill only when the name is an identifier, never a typed sentence', () => {
	const b = new RolloutBuilder(UUID_A).meta(0).turn(1)
	b.raw('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<skill>\n<name>deploy-app</name>\n</skill>' }] }, 1)
	b.raw('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<skill><name>please fix ${SENTINEL_PRIVATE} now</name></skill>` }] }, 2)
	b.request(3, { input: 10, cached: 0, output: 1 })
	const folded = fold(b)
	assert.deepEqual(folded.skillInvocations.map((skill) => skill.name), ['deploy-app'])
	assert.ok(!JSON.stringify(folded.additions).includes(SENTINEL_PRIVATE))
})
