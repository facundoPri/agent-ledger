import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import type { Evidence, ModelId, PullRequest, Request, RequestId, Thread, ThreadId, TokenCounts, ToolSpan, Wake } from '../src/domain.ts'
import { parsePriceSnapshot, type PriceSnapshot } from '../src/engine/cost.ts'
import { dedupeRequests } from '../src/engine/dedupe.ts'
import { branchKey } from '../src/engine/project.ts'
import {
	addHistogram,
	ANSWER_MAX_BYTES,
	answerSize,
	packInts,
	packTools,
	PART_BUDGET_BYTES,
	unpackInts,
	unpackTools,
	buildSnapshot,
	DURATION_BUCKETS,
	durationBucket,
	histogramQuantile,
	requestTimes,
	sessionFolder,
	resultTokensOf,
	SNAPSHOT_PARTS,
	sparseHistogram,
	type CorePart,
	type SparseHistogram,
	type ToolsData,
	type SnapshotInput,
} from '../src/engine/snapshot.ts'
import { ALL_TIME_RANGE } from '../src/engine/range.ts'
import { joinSessionPages, pageSessions } from '../src/engine/sessions-pages.ts'
import { registerSnapshotHandlers, snapshotContext } from '../src/plugin/snapshot-handler.ts'
import { SYNC_THREAD_ROLE, type ThreadJob, type ThreadReply, type ThreadResponse } from '../src/plugin/sync-thread.ts'
import { RolloutBuilder, UUID_A, writeRollout } from './fixtures/codex.ts'
import { createClaudeFixture } from './fixtures/make.ts'
import { writeOmpFixture } from './fixtures/omp.ts'

const T0 = Date.UTC(2026, 10, 20, 12)
const MIN = 60_000

const PRICES: readonly PriceSnapshot[] = [
	parsePriceSnapshot({
		asOf: '2026-01-01',
		source: 'test',
		models: { 'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 } },
	}),
]

function tokens(partial: Partial<TokenCounts> = {}): TokenCounts {
	return { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0, ...partial }
}

function thread(id: string, partial: Partial<Thread> = {}): Thread {
	return { id: id as ThreadId, provider: 'claude', sessionId: id, parent: null, agentType: null, source: 'main', startedAt: T0, file: `${id}.jsonl`, ...partial }
}

function request(threadId: string, seq: number, at: number, partial: Partial<Request> = {}): Request {
	return {
		id: `${threadId}:${seq}` as RequestId,
		thread: threadId as ThreadId,
		seq,
		segment: 0,
		at,
		model: 'claude-opus-5-5' as ModelId,
		tokens: tokens({ uncached: 1_000, output: 100 }),
		usageTrust: 'exact',
		skill: null,
		branch: null,
		cwd: null,
		replayOf: null,
		window: null,
		effort: 'high',
		...partial,
	}
}

function span(threadId: string, id: string, start: number, ms: number | null, partial: Partial<ToolSpan> = {}): ToolSpan {
	return {
		thread: threadId as ThreadId,
		toolUseId: id,
		tool: 'Bash',
		program: null,
		sub: null,
		start,
		end: ms === null ? null : start + ms,
		background: false,
		resultChars: 3_600,
		isError: false,
		subagentType: null,
		subagentModel: null,
		...partial,
	}
}

function input(partial: Partial<SnapshotInput>): SnapshotInput {
	return {
		threads: [],
		requests: [],
		additions: [],
		skillInvocations: [],
		prefixMutations: [],
		timeline: { toolSpans: [], wakes: [], compactions: [], errors: [], outOfOrder: 0 },
		evidence: [],
		codexThreads: [],
		pullRequests: [],
		subscriptions: [],
		snapshots: PRICES,
		priceWarnings: [],
		version: 'v1',
		builtAt: T0 + 60 * MIN,
		timeZone: 'UTC',
		...partial,
	}
}

const sum = (values: readonly (number | null)[]) => values.reduce<number>((acc, v) => acc + (v ?? 0), 0)

test('a forked transcript that copies its history counts once', () => {
	const original = [request('a', 0, T0), request('a', 1, T0 + MIN)]
	// The fork copies both requests (same ids) and adds one of its own.
	const fork = [{ ...original[0]!, thread: 'b' as ThreadId }, { ...original[1]!, thread: 'b' as ThreadId }, request('b', 2, T0 + 2 * MIN)]
	const threads = [thread('a'), thread('b', { startedAt: T0 + 30_000 })]
	const deduped = dedupeRequests(threads, [...original, ...fork])
	const snapshot = buildSnapshot(input({ threads, requests: deduped.requests }))
	const { core, sessions } = snapshot.parts
	assert.equal(sum(core.daily.requests), 3)
	assert.equal(sum(sessions.sessions.requests), 3)
	assert.equal(core.coverage.find((row) => row.harness === 'claude')?.replaysDropped, 2)
	const usd = (1_000 * 4 + 100 * 20) / 1e6
	assert.equal(Math.round(sum(core.daily.usd) * 1e6), Math.round(3 * usd * 1e6))
})

test('a fork counts its copied tool calls and skill runs once', () => {
	const original = [request('a', 0, T0), request('a', 1, T0 + MIN)]
	const fork = [{ ...original[0]!, thread: 'b' as ThreadId }, { ...original[1]!, thread: 'b' as ThreadId }, request('b', 2, T0 + 2 * MIN)]
	const threads = [thread('a'), thread('b', { startedAt: T0 + 30_000 })]
	const deduped = dedupeRequests(threads, [...original, ...fork])
	const spans = [span('a', 'toolu_1', T0 + 10_000, 1_000, { cls: 'git' }), span('b', 'toolu_1', T0 + 10_000, 1_000, { cls: 'git' }), span('b', 'toolu_2', T0 + MIN + 10_000, 1_000, { cls: 'git' })]
	const skillInvocations = [
		{ thread: 'a' as ThreadId, seq: 0, name: 'tdd', toolUseId: 'toolu_s' },
		{ thread: 'b' as ThreadId, seq: 0, name: 'tdd', toolUseId: 'toolu_s' },
		{ thread: 'b' as ThreadId, seq: 1, name: 'grill', toolUseId: null, via: 'slash' as const },
	]
	const { tools: packed, skills, sessions } = buildSnapshot(
		input({ threads, requests: deduped.requests, skillInvocations, timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } }),
	).parts
	const tools = unpackTools(packed)
	assert.equal(sum(tools.toolDaily.calls), 2)
	assert.deepEqual([...tools.slowest.span].sort(), ['toolu_1', 'toolu_2'])
	assert.equal(sum(skills.skillDaily.invocations), 1, 'the copied Skill call and the slash run on a replayed request drop')
	assert.equal(sum(sessions.sessions.toolCalls), 2)
})

test('every part carries the version and is columnar with dictionary-coded dimensions', () => {
	const threads = [thread('a', { repoKey: 'owner/demo', worktree: 'demo-wt' }), thread('c', { provider: 'codex', sessionId: 'c', source: 'cli' })]
	const requests = [request('a', 0, T0), request('a', 1, T0 + MIN, { effort: 'xhigh' }), request('c', 0, T0, { model: 'gpt-x' as ModelId })]
	const snapshot = buildSnapshot(input({ threads, requests }))
	for (const name of SNAPSHOT_PARTS) assert.equal(snapshot.parts[name].version, 'v1', name)
	const { daily, dims } = snapshot.parts.core
	assert.deepEqual([...dims.harness].sort(), ['claude', 'codex'])
	assert.deepEqual(dims.repo.includes(null), true, 'Others is a value of the repo dimension')
	const rows = daily.requests.length
	for (const column of [daily.day, daily.harness, daily.model, daily.effort, daily.role, daily.repo, daily.usd]) assert.equal(column.length, rows)
	const codexRow = daily.harness.findIndex((h) => dims.harness[h] === 'codex')
	assert.equal(daily.usd[codexRow], null, 'a missing price is null, never 0')
	assert.equal(daily.unpriced[codexRow], 1)
	assert.deepEqual(dims.repo[daily.repo[codexRow]!], null)
})

test('dollars come from the price table the snapshot is built with', () => {
	const threads = [thread('a')]
	const requests = [request('a', 0, T0)]
	const cheap = buildSnapshot(input({ threads, requests }))
	const doubled = parsePriceSnapshot({ asOf: '2026-01-01', source: 'override', models: { 'claude-opus-5-5': { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: 16 } } })
	const dear = buildSnapshot(input({ threads, requests, snapshots: [doubled] }))
	assert.equal(dear.parts.core.daily.usd[0], cheap.parts.core.daily.usd[0]! * 2)
})

test("dollars by token kind add up to the row's dollars, long-context tier included, and are null with it", () => {
	const prices = [
		parsePriceSnapshot({
			asOf: '2026-01-01',
			source: 'test',
			models: {
				'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, largePrompt: { above: 100_000, input: 8, output: 30, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: 16 } },
				'claude-haiku-x': { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: null },
			},
		}),
	]
	const threads = [thread('a'), thread('b', { sessionId: 'b' })]
	const requests = [
		request('a', 0, T0, { tokens: tokens({ uncached: 1_000, cacheRead: 50_000, cacheWrite5m: 2_000, cacheWrite1h: 3_000, output: 700 }) }),
		// Over the long-context threshold: the whole request is priced at the higher tier.
		request('a', 1, T0 + MIN, { tokens: tokens({ uncached: 5_000, cacheRead: 200_000, cacheWrite5m: 1_000, output: 900 }) }),
		// Priced and unpriced requests of one model in one row: the row is partly priced.
		request('b', 0, T0, { model: 'claude-haiku-x' as ModelId, tokens: tokens({ uncached: 10_000, cacheWrite5m: 4_000, output: 100 }) }),
		request('b', 1, T0 + MIN, { model: 'claude-haiku-x' as ModelId, tokens: tokens({ uncached: 10_000, cacheWrite1h: 4_000, output: 100 }) }),
		request('b', 2, T0 + 2 * MIN, { model: 'gpt-x' as ModelId, tokens: tokens({ uncached: 10, output: 5 }) }),
	]
	const parts = buildSnapshot(input({ threads, requests, snapshots: prices })).parts
	const { daily, dims } = parts.core
	const opus = daily.model.findIndex((m) => dims.model[m] === 'claude-opus-5-5')
	// Hand-priced: request 0 at the base tier, request 1 at the long-context tier.
	const uncached = (1_000 * 4 + 5_000 * 8) / 1e6
	const cacheRead = (50_000 * 0.2 + 200_000 * 0.4) / 1e6
	const cacheWrite = (2_000 * 5 + 3_000 * 8 + 1_000 * 10) / 1e6
	const output = (700 * 20 + 900 * 30) / 1e6
	assert.equal(daily.usdUncached[opus], uncached)
	assert.equal(daily.usdCacheRead[opus], cacheRead)
	assert.equal(daily.usdCacheWrite[opus], cacheWrite)
	assert.ok(Math.abs(daily.usd[opus]! - (uncached + cacheRead + cacheWrite + output)) < 1e-9)
	assert.ok(Math.abs(daily.usd[opus]! - daily.usdUncached[opus]! - daily.usdCacheRead[opus]! - daily.usdCacheWrite[opus]! - output) < 1e-5, 'output is the rest, to the cent')

	const haiku = daily.model.findIndex((m) => dims.model[m] === 'claude-haiku-x')
	assert.equal(daily.unpriced[haiku], 1)
	assert.equal(daily.usdUncached[haiku], 10_000 / 1e6, 'only the priced request counts, in usd and in its kinds alike')
	assert.equal(daily.usdCacheWrite[haiku], (4_000 * 1.25) / 1e6)
	assert.equal(daily.usd[haiku], (10_000 * 1 + 4_000 * 1.25 + 100 * 5) / 1e6)

	const unknown = daily.model.findIndex((m) => dims.model[m] === 'gpt-x')
	for (const col of [daily.usd, daily.usdUncached, daily.usdCacheRead, daily.usdCacheWrite]) assert.equal(col[unknown], null)
	for (const i of daily.usd.keys()) assert.equal(daily.usdUncached[i] === null, daily.usd[i] === null, 'null exactly when usd is')
	assert.equal(daily.usdUncached.length, daily.usd.length)

	// The hourly rows carry the same split, so a range of hours (a plan's window) can stand in for the days.
	const hourly = parts.hourly.hourly
	const sum = (col: readonly (number | null)[]) => col.reduce<number>((t, v) => t + (v ?? 0), 0)
	assert.ok(sum(hourly.usdUncached!) > 0, "the requests fall inside the hourly days")
	for (const [h, d] of [[hourly.usdUncached!, daily.usdUncached], [hourly.usdCacheRead!, daily.usdCacheRead], [hourly.usdCacheWrite!, daily.usdCacheWrite]] as const) assert.ok(Math.abs(sum(h) - sum(d)) < 1e-9)
	for (const i of hourly.usd.keys()) assert.equal(hourly.usdUncached![i] === null, hourly.usd[i] === null, 'null exactly when usd is')
})

test('pricesAsOf is the oldest table date, null with no table', () => {
	const later = parsePriceSnapshot({ asOf: '2026-02-01', source: 'test', models: { 'gpt-6-sol': { input: 1, output: 2, cacheRead: 0.1, cacheWrite5m: 1, cacheWrite1h: 1 } } })
	assert.equal(buildSnapshot(input({ snapshots: [later, ...PRICES] })).parts.core.pricesAsOf, '2026-01-01')
	assert.equal(buildSnapshot(input({ snapshots: [] })).parts.core.pricesAsOf, null)
})

test('Codex request times: own when distinct, interpolated inside the turn when shared, none without a turn', () => {
	const list = [request('c', 0, T0 + MIN), request('c', 1, T0 + 10 * MIN), request('c', 2, T0 + 10 * MIN), request('c', 3, T0 + 10 * MIN)]
	const { at, basis } = requestTimes(list, [T0 + 4 * MIN], true)
	assert.deepEqual(basis, ['own', 'interpolated', 'interpolated', 'interpolated'])
	assert.deepEqual(at, [T0 + MIN, T0 + 6 * MIN, T0 + 8 * MIN, T0 + 10 * MIN])
	assert.deepEqual(requestTimes(list, [], true).basis, ['own', 'none', 'none', 'none'])
	// A group whose turn started before the request ahead of it starts at that request: times never run backwards.
	const late = [request('c', 0, T0 + 100_000), ...[1, 2, 3, 4, 5].map((seq) => request('c', seq, T0 + 200_000))]
	const spread = requestTimes(late, [T0], true).at as number[]
	for (let i = 1; i < spread.length; i += 1) assert.ok(spread[i]! >= spread[i - 1]!, `time ${i} is in order`)
	assert.deepEqual(requestTimes(list, [], false).basis, ['own', 'own', 'own', 'own'], 'Claude keeps its own times')
})

test('the 16-bucket histogram gives approximate quantiles', () => {
	const hist = new Array<number>(DURATION_BUCKETS).fill(0)
	for (const ms of [10, 20, 40, 100, 5_000]) hist[durationBucket(ms)]! += 1
	assert.equal(durationBucket(0), 0)
	assert.equal(durationBucket(10 ** 9), DURATION_BUCKETS - 1)
	const p50 = histogramQuantile(hist, 0.5)!
	assert.ok(p50 >= 32 && p50 <= 64, `p50 ${p50} sits in the 32 to 64 ms bucket`)
	assert.equal(histogramQuantile(new Array(DURATION_BUCKETS).fill(0), 0.5), null)
	const sparse = sparseHistogram(hist)
	assert.deepEqual(sparse, [0, 2, 1, 1, 2, 1, 8, 1])
	assert.deepEqual(addHistogram(new Array(DURATION_BUCKETS).fill(0), sparse), hist)
})

test('tools: calls, time, failures, chains and context cost by class; background calls have no time', () => {
	const threads = [thread('a')]
	const requests = [request('a', 0, T0), request('a', 1, T0 + 2 * MIN), request('a', 2, T0 + 3 * MIN), request('a', 3, T0 + 4 * MIN)]
	const spans = [
		span('a', 't1', T0 + 10_000, 2_000, { cls: 'git', chain: true }),
		span('a', 't2', T0 + 20_000, 4_000, { cls: 'git', isError: true }),
		span('a', 't3', T0 + 30_000, null, { cls: 'git', background: true }),
		span('a', 't4', T0 + 40_000, 500, { tool: 'mcp:claude_ai_Linear', mcpTool: 'save_issue' }),
	]
	const tools = unpackTools(buildSnapshot(input({ threads, requests, timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } })).parts.tools)
	const git = tools.toolDaily.cls.findIndex((c) => tools.dims.cls[c] === 'git')
	assert.equal(tools.toolDaily.calls[git], 3)
	assert.equal(tools.toolDaily.ms[git], 6_000)
	assert.equal(tools.toolDaily.timed[git], 2)
	assert.equal(tools.toolDaily.errors[git], 1)
	assert.equal(tools.toolDaily.chained[git], 1)
	assert.equal(tools.toolDaily.background[git], 1)
	// Each git result is first read by request 1 and carried by the later requests 2 and 3.
	assert.equal(tools.toolDaily.contextTokens[git], 3 * 2 * resultTokensOf(spans[0]!, 'claude-opus-5-5'))
	assert.ok(tools.toolDaily.contextUsd[git]! > 0)
	assert.equal(tools.toolDaily.hist.length, tools.toolDaily.calls.length)
	assert.ok(tools.dims.cls.includes('mcp:claude_ai_Linear.save_issue'))
	assert.equal(tools.dims.family[tools.dims.cls.indexOf('mcp:claude_ai_Linear.save_issue')], 'mcp')
	assert.deepEqual(
		tools.slowest.span.slice(0, 2).sort(),
		['t1', 't2'],
		'the slowest calls name their span, background calls left out',
	)
	assert.equal(tools.dims.session[tools.slowest.session[0]!], 'a')
})

test('tools: context carried by requests without a price stays apart in a cell that also has priced carries', () => {
	const threads = [thread('a'), thread('b')]
	const later = (id: string, model: Request['model']) => [request(id, 0, T0, { model }), request(id, 1, T0 + 2 * MIN, { model }), request(id, 2, T0 + 3 * MIN, { model }), request(id, 3, T0 + 4 * MIN, { model })]
	const requests = [...later('a', 'claude-opus-5-5' as Request['model']), ...later('b', 'unknown-model-x' as Request['model'])]
	const spans = [span('a', 't1', T0 + 10_000, 2_000, { cls: 'git' }), span('b', 't2', T0 + 10_000, 2_000, { cls: 'git' })]
	const tools = unpackTools(buildSnapshot(input({ threads, requests, timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } })).parts.tools)
	const git = tools.toolDaily.cls.findIndex((c) => tools.dims.cls[c] === 'git')
	assert.ok(tools.toolDaily.contextUsd[git]! > 0)
	assert.equal(tools.toolDaily.contextUnpricedTokens[git], 2 * resultTokensOf(spans[1]!, 'unknown-model-x'))
	assert.equal(tools.toolDaily.contextTokens[git], 2 * resultTokensOf(spans[0]!, 'claude-opus-5-5') + 2 * resultTokensOf(spans[1]!, 'unknown-model-x'))
})

test('tools: a result carried first by priced and then by unpriced requests counts the unpriced carries apart', () => {
	const opus = 'claude-opus-5-5' as Request['model']
	const unpriced = 'unknown-model-x' as Request['model']
	const threads = [thread('a')]
	const requests = [request('a', 0, T0, { model: opus }), request('a', 1, T0 + 2 * MIN, { model: opus }), request('a', 2, T0 + 3 * MIN, { model: opus }), request('a', 3, T0 + 4 * MIN, { model: unpriced })]
	const spans = [span('a', 't1', T0 + 10_000, 2_000, { cls: 'git' })]
	const tools = unpackTools(buildSnapshot(input({ threads, requests, timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } })).parts.tools)
	const tokens = resultTokensOf(spans[0]!, 'claude-opus-5-5')
	assert.equal(tools.toolDaily.contextTokens[0], 2 * tokens)
	assert.equal(tools.toolDaily.contextUnpricedTokens[0], tokens, 'the last carry has no price')
	assert.ok(tools.toolDaily.contextUsd[0]! > 0)
})

test('tools: sessions per cell, example shapes per class, and the shape of each slow call', () => {
	const threads = [thread('a'), thread('b')]
	const requests = [request('a', 0, T0), request('b', 0, T0 + MIN)]
	const spans = [
		span('a', 't1', T0 + 10_000, 9_000, { cls: 'bun test', shape: 'bun run typecheck' }),
		span('a', 't2', T0 + 20_000, 1_000, { cls: 'bun test', shape: 'bun test -t' }),
		span('b', 't3', T0 + 70_000, 2_000, { cls: 'bun test', shape: 'bun test -t' }),
		span('b', 't4', T0 + 80_000, 3_000, { cls: 'bun test', shape: 'bun test' }),
		span('b', 't5', T0 + 90_000, 500, { cls: 'sed' }),
	]
	const tools = unpackTools(buildSnapshot(input({ threads, requests, timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } })).parts.tools)
	const bun = tools.dims.cls.indexOf('bun test')
	const sed = tools.dims.cls.indexOf('sed')
	assert.equal(tools.toolDaily.sessions[tools.toolDaily.cls.indexOf(bun)], 2)
	assert.equal(tools.toolDaily.sessions[tools.toolDaily.cls.indexOf(sed)], 1)
	assert.deepEqual(
		tools.dims.clsShapes[bun]!.map((i) => tools.dims.shape[i]),
		['bun test -t', 'bun run typecheck'],
		'the most called shape first; a shape equal to its class is not an example',
	)
	assert.deepEqual(tools.dims.clsShapes[sed], [])
	const slow = (span: string) => tools.slowest.shape[tools.slowest.span.indexOf(span)]!
	assert.equal(tools.dims.shape[slow('t1')], 'bun run typecheck')
	assert.equal(slow('t4'), -1)
	assert.equal(slow('t5'), -1)
})

test('skills: invocations and runs of consecutive requests with an active-window histogram', () => {
	const threads = [thread('a')]
	const requests = [
		request('a', 0, T0, { skill: 'tdd' }),
		request('a', 1, T0 + 2 * MIN, { skill: 'tdd' }),
		request('a', 2, T0 + 3 * MIN),
		request('a', 3, T0 + 4 * MIN, { skill: 'tdd' }),
	]
	const { skills } = buildSnapshot(input({ threads, requests, skillInvocations: [{ thread: 'a' as ThreadId, seq: 0, name: 'tdd', toolUseId: null, via: 'slash' }] })).parts
	assert.deepEqual(skills.dims.skill, ['tdd'])
	assert.equal(skills.skillDaily.invocations[0], 1)
	assert.equal(skills.skillDaily.runs[0], 2)
	assert.equal(skills.skillDaily.activeMs[0], 2 * MIN)
})

test('repos and sessions: PR from pr-link evidence first, else the branch; cache read, write and rebuilds per session', () => {
	const pr = (number: number, branch: string): PullRequest => ({
		repo: 'owner/demo',
		number,
		branch,
		baseBranch: 'main',
		state: 'open',
		createdAt: T0,
		mergedAt: null,
		closedAt: null,
		additions: 0,
		deletions: 0,
		changedFiles: 0,
		commits: [],
		checks: [],
		reviews: [],
		comments: [],
		reviewThreads: { total: 0, resolved: 0 },
		forcePushes: [],
		incompleteChecks: false,
	})
	const threads = [thread('a', { repoKey: 'owner/demo' }), thread('b', { repoKey: 'owner/demo' }), thread('o')]
	const requests = [
		request('a', 0, T0, { branch: branchKey('feat-x'), tokens: tokens({ uncached: 100, cacheWrite5m: 50_000 }) }),
		// An hour later the whole prefix is written again: a rebuild after idle.
		request('a', 1, T0 + 60 * MIN, { branch: branchKey('feat-x'), tokens: tokens({ uncached: 100, cacheWrite5m: 50_000 }) }),
		request('b', 0, T0, { branch: branchKey('feat-x'), tokens: tokens({ cacheRead: 40_000 }) }),
		request('o', 0, T0),
	]
	const evidence: Evidence[] = [{ thread: 'b' as ThreadId, fromSeq: 0, ref: 'pr:owner/demo#9', source: 'pr_link' }]
	const { repos, sessions } = buildSnapshot(input({ threads, requests, evidence, pullRequests: [pr(7, 'feat-x'), pr(9, 'other')] })).parts
	const s = sessions.sessions
	const prsOf = (id: string) => s.prs[s.id.indexOf(id)]!.map((i) => sessions.dims.pr[i])
	assert.deepEqual(prsOf('a'), ['owner/demo#7'], 'matched by branch')
	assert.deepEqual(prsOf('b'), ['owner/demo#9'], 'pr-link evidence wins over the branch')
	assert.deepEqual(prsOf('o'), [])
	assert.equal(s.rebuilds[s.id.indexOf('a')], 1)
	assert.equal(s.cacheWrite[s.id.indexOf('a')], 100_000)
	assert.equal(s.cacheRead[s.id.indexOf('b')], 40_000)
	assert.equal(sessions.dims.repo[s.repo[s.id.indexOf('o')]!], null)
	assert.equal(repos.prs[repos.dims.pr.indexOf('owner/demo#7')]?.via, 'branch')
	assert.equal(sum(repos.prDaily.requests), 4)
})

test('repos and sessions: a session that opened three PRs lists all three, and its spend counts once', () => {
	const threads = [thread('m', { repoKey: 'owner/demo' }), thread('one', { repoKey: 'owner/demo' })]
	const requests = [request('m', 0, T0), request('m', 1, T0 + MIN), request('one', 0, T0)]
	const evidence: Evidence[] = [
		{ thread: 'm' as ThreadId, fromSeq: 0, ref: 'pr:owner/demo#64', source: 'pr_link' },
		{ thread: 'm' as ThreadId, fromSeq: 0, ref: 'pr:owner/demo#65', source: 'pr_link' },
		{ thread: 'm' as ThreadId, fromSeq: 1, ref: 'pr:owner/demo#66', source: 'pr_link' },
		{ thread: 'one' as ThreadId, fromSeq: 0, ref: 'pr:owner/demo#70', source: 'pr_link' },
	]
	const { repos, sessions } = buildSnapshot(input({ threads, requests, evidence })).parts
	const s = sessions.sessions
	const prsOf = (id: string) => s.prs[s.id.indexOf(id)]!.map((i) => sessions.dims.pr[i])
	assert.deepEqual(prsOf('m'), ['owner/demo#64', 'owner/demo#65', 'owner/demo#66'])
	assert.deepEqual(prsOf('one'), ['owner/demo#70'], 'a session with one PR is unchanged')
	for (const key of ['owner/demo#64', 'owner/demo#65', 'owner/demo#66']) assert.equal(repos.prs[repos.dims.pr.indexOf(key)]?.number, Number(key.split('#')[1]), `${key} has its PR info`)
	assert.equal(sum(repos.prDaily.requests), 3, 'each request counts once')
	const paged = joinSessionPages(pageSessions(sessions, 1))
	assert.deepEqual(paged.sessions.prs[paged.sessions.id.indexOf('m')]!.map((i) => paged.dims.pr[i]), prsOf('m'), 'pages keep every PR')

	const spelled = buildSnapshot(
		input({
			threads: [thread('p', { repoKey: 'Owner/demo' }), thread('q', { repoKey: 'Owner/demo' })],
			requests: [request('p', 0, T0), request('q', 0, T0)],
			evidence: [
				{ thread: 'p' as ThreadId, fromSeq: 0, ref: 'pr:Owner/demo#5', source: 'pr_link' },
				{ thread: 'q' as ThreadId, fromSeq: 0, ref: 'pr:owner/demo#5', source: 'pr_link' },
			],
		}),
	).parts
	assert.deepEqual(spelled.sessions.dims.pr, [null, 'Owner/demo#5'], 'two spellings of one PR make one key')
})

test('sessions: the folder is the first request\'s working directory, with the home directory as ~', () => {
	const home = '/home/someone'
	const threads = [thread('a'), thread('b'), thread('c'), thread('d')]
	const requests = [
		request('a', 1, T0 + MIN, { cwd: `${home}/code/app/src` }),
		request('a', 0, T0, { cwd: `${home}/code/app` }),
		request('b', 0, T0, { cwd: '/tmp/scratch' }),
		request('c', 0, T0, { cwd: home }),
		request('d', 0, T0),
	]
	const { sessions } = buildSnapshot(input({ threads, requests, homeDir: home })).parts
	const folderOf = (id: string) => sessions.dims.folder[sessions.sessions.folder[sessions.sessions.id.indexOf(id)]!]
	assert.equal(folderOf('a'), '~/code/app')
	assert.equal(folderOf('b'), '/tmp/scratch')
	assert.equal(folderOf('c'), '~')
	assert.equal(folderOf('d'), null)
	assert.equal(sessionFolder([request('a', 0, T0, { cwd: '/home/someonelse/x' })], home), '/home/someonelse/x', 'a sibling of home is not inside it')
	assert.equal(sessionFolder([request('a', 0, T0, { cwd: '/Users/abc/x' })], '/Users/ab'), '/Users/abc/x', 'a path that starts with the home string is not inside it')
	assert.equal(sessionFolder([request('a', 0, T0, { cwd: '/home/someone/app/' })], '/home/someone/'), '~/app', 'trailing slashes on both')
	assert.equal(sessionFolder([request('a', 0, T0, { cwd: 'C:\\Users\\x\\app' })], 'C:\\Users\\x'), '~\\app', 'a Windows path')
	assert.equal(sessionFolder([request('a', 0, T0, { cwd: '/srv/app' })], '/'), '/srv/app', 'a root home leaves paths as written')
})

test('sessions: active time, repo resolution, classes with at least 10 % of tool time, and skills run', () => {
	const threads = [thread('a', { repoKey: 'owner/demo', repoResolution: 'orca-path' }), thread('b')]
	const requests = [
		request('a', 0, T0 + MIN),
		request('a', 1, T0 + 5 * MIN, { skill: 'tdd' }),
		// A GPT model inside a Claude session has no Claude price: its tokens stay apart.
		request('a', 2, T0 + 5 * MIN, { model: 'gpt-unpriced' as ModelId, tokens: tokens({ uncached: 700, output: 30 }) }),
		request('b', 0, T0),
	]
	const spans = [
		span('a', 'x1', T0 + MIN, 90_000, { cls: 'test' }),
		span('a', 'x2', T0 + 3 * MIN, 12_000, { cls: 'git' }),
		span('a', 'x3', T0 + 4 * MIN, 1_000, { cls: 'grep' }),
	]
	const wakes: Wake[] = [{ thread: 'a' as ThreadId, at: T0, source: 'human', detail: 'user:human', end: null }]
	const skillInvocations = [{ thread: 'a' as ThreadId, seq: 0, name: 'browser', toolUseId: 'k1' }]
	const { sessions } = buildSnapshot(input({ threads, requests, skillInvocations, timeline: { toolSpans: spans, wakes, compactions: [], errors: [], outOfOrder: 0 } })).parts
	const s = sessions.sessions
	const a = s.id.indexOf('a')
	assert.equal(s.activeMs[a], 5 * MIN)
	assert.equal(sessions.dims.repoResolution[s.repoResolution[a]!], 'orca-path')
	assert.equal(sessions.dims.repoResolution[s.repoResolution[s.id.indexOf('b')]!], null)
	assert.deepEqual(
		s.classes[a]!.map((c) => sessions.dims.cls[c]),
		['test', 'git'],
		'grep took 1 % of the tool time',
	)
	assert.deepEqual(
		s.skills[a]!.map((k) => sessions.dims.skill[k]),
		['browser', 'tdd'],
	)
	assert.deepEqual(s.skills[s.id.indexOf('b')], [])
	assert.equal(s.unpricedTokens[a], 730)
	assert.equal(s.unpriced[a], 1)
	assert.ok((s.usd[a] ?? 0) > 0, 'the priced requests keep their dollars')
	assert.equal(s.unpricedTokens[s.id.indexOf('b')], 0)
})

test('each part stays under the part budget, as Orca measures it, on a corpus the size of this Mac (synthetic)', () => {
	const threads: Thread[] = []
	const requests: Request[] = []
	const spans: ToolSpan[] = []
	const wakes: Wake[] = []
	const models = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-6.2-sol']
	const efforts = ['low', 'medium', 'high', 'xhigh']
	const classes = ['git', 'test', 'build', 'browser', 'grep', 'ls', 'cat', 'node', 'npm', 'gh']
	for (let s = 0; s < 1_500; s += 1) {
		const id = `s${s}`
		const start = T0 - (s % 120) * 86_400_000
		threads.push(thread(id, { repoKey: `owner/repo-${s % 12}`, worktree: `wt-${s % 40}` }))
		wakes.push({ thread: id as ThreadId, at: start, source: 'human', detail: 'user:human', end: null })
		for (let r = 0; r < 60; r += 1) {
			requests.push(request(id, r, start + r * MIN, { model: models[(s + r) % 4] as ModelId, effort: efforts[r % 4] }))
			spans.push(span(id, `${id}-t${r}`, start + r * MIN + 1_000, 100 + ((s * 7 + r * 13) % 10_000), { cls: classes[(s + r) % classes.length] }))
		}
	}
	const snapshot = buildSnapshot(input({ threads, requests, timeline: { toolSpans: spans, wakes, compactions: [], errors: [], outOfOrder: 0 }, builtAt: T0 }))
	for (const name of SNAPSHOT_PARTS) {
		const size = answerSize(snapshot.parts[name])
		assert.ok(size < PART_BUDGET_BYTES, `${name} is ${size} bytes`)
	}
})

test('answerSize counts an answer the way Orca does before refusing it as too_large', () => {
	assert.equal(answerSize(null), 1)
	assert.equal(answerSize(true), 1)
	assert.equal(answerSize(12.5), 8)
	assert.equal(answerSize('héllo'), 6, 'UTF-8 bytes')
	assert.equal(answerSize([1, 2]), 8 + 2 * (4 + 8))
	assert.equal(answerSize({ ab: 1, c: 'x' }), 4 + 2 + 8 + (4 + 1 + 1))
	assert.equal(answerSize([[], []], 3), 3 * 8 + 2 * 4, 'three arrays fit a limit of three')
	assert.equal(answerSize([[], [], []], 3), Infinity, 'more arrays and objects than Orca accepts')
	assert.ok(answerSize(Array.from({ length: 1_000 }, (_, i) => i)) > 3 * JSON.stringify(Array.from({ length: 1_000 }, (_, i) => i)).length)
})

test('packed integer columns round-trip, nulls included', () => {
	assert.equal(packInts([0, 35, 36, null, 1_234_567]), '0,z,10,-,qglj')
	assert.deepEqual(unpackInts('0,z,10,-,qglj'), [0, 35, 36, null, 1_234_567])
	assert.deepEqual(unpackInts(packInts([])), [])
	assert.deepEqual(unpackInts(packInts([null])), [null])
})

/**
 * A tools part shaped like this Mac's in November 2026 (synthetic): 8,000 class-day cells over 123 days, 543 classes,
 * 780 sessions, 5,000 slowest calls, with values skewed the way real counts are (a median far below the maximum).
 */
function heavyTools(): ToolsData {
	const rows = 8_000
	const slow = 5_000
	let seed = 1
	const rand = () => {
		seed = (seed * 48_271) % 2_147_483_647
		return seed / 2_147_483_647
	}
	/** An integer up to `max` whose median is about `median`. */
	const skewed = (median: number, max: number) => Math.floor(max * rand() ** (Math.log(median / max) / Math.log(0.5)))
	const col = <T = number>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i))
	return {
		part: 'tools',
		version: 'v1',
		builtAt: T0,
		dims: {
			day: col(123, (i) => `2026-${String(7 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`),
			harness: ['claude-code', 'codex'],
			repo: col(21, (i) => `owner/repo-${i}`),
			cls: col(543, (i) => `class-${i}`.padEnd(1 + skewed(8, 60), 'x')),
			family: col(543, () => 'shell'),
			session: col(780, (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`),
			shape: col(995, (i) => `command-${i}`.padEnd(5 + skewed(12, 53), ' ')),
			clsShapes: col(543, (i) => col(i % 6, (k) => (i + k) % 995)),
		},
		toolDaily: {
			day: col(rows, (i) => Math.floor((i * 123) / rows)),
			harness: col(rows, () => (rand() < 0.3 ? 1 : 0)),
			repo: col(rows, () => skewed(3, 20)),
			cls: col(rows, () => skewed(60, 542)),
			calls: col(rows, () => 1 + skewed(2, 2_729)),
			ms: col(rows, () => skewed(4_978, 176_744_018)),
			timed: col(rows, () => skewed(3, 2_729)),
			errors: col(rows, () => (rand() < 0.2 ? skewed(1, 187) : 0)),
			chained: col(rows, () => skewed(1, 1_213)),
			background: col(rows, () => (rand() < 0.05 ? skewed(1, 223) : 0)),
			sessions: col(rows, () => 1 + skewed(1, 120)),
			contextTokens: col(rows, () => skewed(45_240, 216_923_942)),
			contextUsd: col<number | null>(rows, () => (rand() < 0.03 ? null : skewed(102, 866_698) / 1e4)),
			contextUnpricedTokens: col(rows, () => (rand() < 0.03 ? skewed(45_240, 2_000_000) : 0)),
			hist: col<SparseHistogram>(rows, () => col(2 * (1 + skewed(2, 14)), (k) => (k % 2 === 0 ? k : 1 + skewed(4, 2_502)))),
		},
		slowest: {
			day: col(slow, (i) => Math.floor((i * 123) / slow)),
			harness: col(slow, () => (rand() < 0.3 ? 1 : 0)),
			repo: col(slow, () => skewed(3, 20)),
			cls: col(slow, () => skewed(60, 542)),
			ms: col(slow, () => skewed(6_440, 176_744_018)),
			session: col(slow, () => skewed(100, 779)),
			span: col(slow, (i) => `toolu_01${String(i).padStart(22, 'A')}`),
			shape: col(slow, () => (rand() < 0.3 ? -1 : skewed(100, 994))),
		},
	}
}

test('a tool call with an empty or comma-holding id still counts, and stays out of the slowest calls', () => {
	const threads = [thread('a')]
	const requests = [request('a', 0, T0)]
	const spans = [span('a', '', T0 + 1_000, 500, { cls: 'git' }), span('a', 'x,y', T0 + 2_000, 500, { cls: 'git' }), span('a', 'toolu_ok', T0 + 3_000, 500, { cls: 'git' })]
	const tools = unpackTools(buildSnapshot(input({ threads, requests, timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } })).parts.tools)
	assert.equal(sum(tools.toolDaily.calls), 3)
	assert.deepEqual(tools.slowest.span, ['toolu_ok'])
})

test('a one-row tools part keeps an empty histogram, and bad values throw instead of packing wrong', () => {
	const data = heavyTools()
	const one = <T,>(col: readonly T[]) => col.slice(0, 1)
	const single: ToolsData = {
		...data,
		toolDaily: { ...(Object.fromEntries(Object.entries(data.toolDaily).map(([k, v]) => [k, one(v as unknown[])])) as unknown as ToolsData['toolDaily']), hist: [[]] },
		slowest: { ...data.slowest, day: [], harness: [], repo: [], cls: [], ms: [], session: [], span: [], shape: [] },
	}
	assert.deepEqual(unpackTools(packTools(single)), single)
	assert.throws(() => packInts([Number.NaN]), RangeError)
	assert.throws(() => packInts([Infinity]), RangeError)
	const withSpan = (span: string) => ({ ...single, slowest: { day: [0], harness: [0], repo: [0], cls: [0], ms: [1], session: [0], span: [span], shape: [-1] } })
	assert.deepEqual(unpackTools(packTools(withSpan('toolu_1'))).slowest.span, ['toolu_1'])
	assert.throws(() => packTools(withSpan('a,b')), RangeError)
	assert.throws(() => packTools(withSpan('')), RangeError)
	const packed = packTools(single)
	assert.throws(() => unpackTools({ ...packed, toolDaily: { ...packed.toolDaily, calls: '1,2' } }), RangeError, 'a column longer than the others')
	assert.throws(() => unpackTools({ ...packed, toolDaily: { ...packed.toolDaily, calls: '-' } }), RangeError, 'a null in an integer column')
})

test('a heavy tools part packs under the part budget and unpacks to the same columns', () => {
	const data = heavyTools()
	assert.ok(answerSize(data) > ANSWER_MAX_BYTES, 'unpacked, Orca refuses it')
	const part = packTools(data)
	const size = answerSize(part)
	assert.ok(size < PART_BUDGET_BYTES, `tools is ${size} bytes`)
	assert.deepEqual(unpackTools(part), data)
})

// ---------- the request thread's handler ----------

type Handler = (input: unknown) => Promise<unknown>

function handlerHarness(replies: ((job: { type: string; known: string | null; page?: number }) => { seq: number; reply: unknown })[]) {
	const handlers = new Map<string, Handler>()
	const orca = { panels: { handle: (name: string, handler: Handler) => (handlers.set(name, handler), { dispose: () => handlers.delete(name) }) } }
	const state = { busy: false, notified: 0, calls: [] as { type: string; known: string | null }[], gates: [] as (() => void)[] }
	const deps = {
		call: (job: { type: string; known: string | null; page?: number }) => {
			state.calls.push(job)
			const next = replies.shift()!
			return new Promise((resolve) => state.gates.push(() => resolve(next(job))))
		},
		busy: () => state.busy,
		disposed: () => false,
		notify: () => (state.notified += 1),
	}
	registerSnapshotHandlers(orca as never, deps as never)
	const ask = (name: string, input: unknown) => {
		const answer = handlers.get(name)!(input)
		return answer
	}
	const release = async () => {
		while (state.gates.length > 0) state.gates.shift()!()
		await new Promise((resolve) => setImmediate(resolve))
	}
	return { ask, state, release }
}

const corePart = (version: string) => ({ part: 'core', version }) as never

test('snapshot handler: idle asks the thread, a held version answers unchanged, and an older reply never wins', async () => {
	const h = handlerHarness([
		() => ({ seq: 10, reply: { type: 'snapshot', version: 'v2', part: corePart('v2'), errorName: null } }),
		(job) => ({ seq: 11, reply: { type: 'snapshot', version: 'v2', part: job.known === 'v2' ? null : corePart('v2'), errorName: null } }),
		() => ({ seq: 9, reply: { type: 'snapshot', version: 'v1', part: corePart('v1'), errorName: null } }),
		(job) => ({ seq: 12, reply: { type: 'snapshot', version: 'v2', part: job.known === 'v2' ? null : corePart('v2'), errorName: null } }),
	])
	const first = h.ask('snapshot', { part: 'core' })
	await h.release()
	assert.deepEqual(await first, { status: 'ready', version: 'v2', unchanged: false, part: corePart('v2') })
	const again = h.ask('snapshot', { part: 'core', version: 'v2' })
	await h.release()
	assert.deepEqual(await again, { status: 'ready', version: 'v2', unchanged: true, part: null })
	assert.equal(h.state.calls[1]!.known, 'v2', 'the thread is asked with the version held')
	const late = h.ask('snapshot', { part: 'core' })
	await h.release()
	assert.equal(((await late) as { version: string }).version, 'v2', 'a reply with an older seq is dropped')
	await assert.rejects(Promise.resolve().then(() => h.ask('snapshot', { part: 'nope' })), /part must be one of/)
})

test('snapshot handler: each page of the sessions part is cached and asked for on its own, and a bad page is refused', async () => {
	const page = (version: string, index: number) => ({ part: 'sessions', version, page: { index, pages: [] } }) as never
	const h = handlerHarness([
		() => ({ seq: 1, reply: { type: 'snapshot', version: 'v1', part: page('v1', 0), errorName: null } }),
		() => ({ seq: 2, reply: { type: 'snapshot', version: 'v1', part: page('v1', 2), errorName: null } }),
		(job) => ({ seq: 3, reply: { type: 'snapshot', version: 'v1', part: job.known === 'v1' ? null : page('v1', 2), errorName: null } }),
	])
	const first = h.ask('snapshot', { part: 'sessions' })
	await h.release()
	assert.equal(((await first) as { part: { page: { index: number } } }).part.page.index, 0, 'no page asks for the first')
	const third = h.ask('snapshot', { part: 'sessions', page: 2 })
	await h.release()
	assert.equal(((await third) as { part: { page: { index: number } } }).part.page.index, 2)
	assert.deepEqual(
		h.state.calls.map((c) => (c as { page?: number }).page),
		[0, 2],
	)
	const again = h.ask('snapshot', { part: 'sessions', page: 2 })
	await h.release()
	assert.equal(h.state.calls[2]!.known, 'v1', 'a page held is asked with its version')
	assert.equal(((await again) as { unchanged: boolean }).unchanged, false)
	await assert.rejects(Promise.resolve().then(() => h.ask('snapshot', { part: 'sessions', page: -1 })), /page must be/)
	await assert.rejects(Promise.resolve().then(() => h.ask('snapshot', { part: 'sessions', page: 1.5 })), /page must be/)
})

test('snapshot handler: during a sync it answers at once, asks behind it, and notifies once when the part lands', async () => {
	const h = handlerHarness([
		() => ({ seq: 3, reply: { type: 'snapshot', version: 'v1', part: corePart('v1'), errorName: null } }),
		(job) => ({ seq: 4, reply: { type: 'snapshot', version: 'v1', part: job.known === 'v1' ? null : corePart('v1'), errorName: null } }),
	])
	h.state.busy = true
	assert.deepEqual(await h.ask('snapshot', { part: 'core' }), { status: 'syncing', version: null, unchanged: false, part: null })
	await h.release()
	assert.equal(h.state.notified, 1)
	assert.deepEqual(await h.ask('snapshot', { part: 'core' }), { status: 'syncing', version: 'v1', unchanged: false, part: corePart('v1') })
	await h.release()
	assert.equal(h.state.notified, 1, 'an unchanged version does not notify again')
})

test('session handler: not found, syncing, and a thread error', async () => {
	const h = handlerHarness([
		() => ({ seq: 1, reply: { type: 'session', version: 'v1', found: false, answer: null } }),
		() => ({ seq: 2, reply: { type: 'snapshot', version: null, part: null, errorName: 'PriceSnapshotLoadError' } }),
	])
	const missing = h.ask('session', { id: 'nope' })
	await h.release()
	assert.deepEqual(await missing, { status: 'not_found', answer: null })
	const failed = h.ask('snapshot', { part: 'tools' })
	await h.release()
	assert.deepEqual(await failed, { status: 'error', errorName: 'PriceSnapshotLoadError', version: null, unchanged: false, part: null })
	await assert.rejects(Promise.resolve().then(() => h.ask('session', { id: 's', req: 'a', span: 'b' })), /not both/)
})

test('snapshot handler: a failure behind a sync with nothing cached notifies, so the panel asks again and sees the error', async () => {
	const h = handlerHarness([() => ({ seq: 1, reply: { type: 'snapshot', version: null, part: null, errorName: 'SnapshotBuildError' } })])
	h.state.busy = true
	assert.deepEqual(await h.ask('snapshot', { part: 'core' }), { status: 'syncing', version: null, unchanged: false, part: null })
	await h.release()
	assert.equal(h.state.notified, 1)
})

test('snapshot handler: a thread with no snapshot yet (a respawn) makes the cached part syncing, not ready', async () => {
	const h = handlerHarness([
		() => ({ seq: 1, reply: { type: 'snapshot', version: 'a:v1', part: corePart('a:v1'), errorName: null } }),
		() => ({ seq: 2, reply: { type: 'snapshot', version: null, part: null, errorName: null } }),
	])
	const first = h.ask('snapshot', { part: 'core' })
	await h.release()
	assert.equal(((await first) as { status: string }).status, 'ready')
	const after = h.ask('snapshot', { part: 'core' })
	await h.release()
	assert.deepEqual(await after, { status: 'syncing', version: 'a:v1', unchanged: false, part: corePart('a:v1') })
})

test('session handler: an answer evicted while the thread said it was current is asked for again in full', async () => {
	const answer = (id: string) => ({ kind: 'session', id }) as never
	const replies: Parameters<typeof handlerHarness>[0] = [
		() => ({ seq: 1, reply: { type: 'session', version: 'v1', found: true, answer: answer('s0') } }),
		(job) => ({ seq: 2, reply: { type: 'session', version: 'v1', found: true, answer: job.known === 'v1' ? null : answer('s0') } }),
	]
	for (let k = 1; k <= 24; k += 1) replies.push(() => ({ seq: 2 + k, reply: { type: 'session', version: 'v1', found: true, answer: answer(`s${k}`) } }))
	replies.push((job) => ({ seq: 40, reply: { type: 'session', version: 'v1', found: true, answer: job.known === null ? answer('s0') : null } }))
	const h = handlerHarness(replies)
	const first = h.ask('session', { id: 's0' })
	await h.release()
	await first
	const again = h.ask('session', { id: 's0' })
	const others = Array.from({ length: 24 }, (_, k) => h.ask('session', { id: `s${k + 1}` }))
	// The other sessions land first and evict s0 before the thread's "still current" reply arrives.
	await new Promise((resolve) => setImmediate(resolve))
	const [held, ...rest] = h.state.gates.splice(0)
	for (const gate of rest) gate()
	await Promise.all(others)
	held!()
	await new Promise((resolve) => setImmediate(resolve))
	await h.release()
	assert.deepEqual(await again, { status: 'ready', answer: answer('s0') })
	assert.equal(h.state.calls.at(-1)!.known, null)
})

test('session handler: the evicted-answer re-ask during a sync runs behind it, once, and notifies when it lands', async () => {
	const answer = (id: string) => ({ kind: 'session', id }) as never
	const replies: Parameters<typeof handlerHarness>[0] = [
		() => ({ seq: 1, reply: { type: 'session', version: 'v1', found: true, answer: answer('s0') } }),
		(job) => ({ seq: 2, reply: { type: 'session', version: 'v1', found: true, answer: job.known === 'v1' ? null : answer('s0') } }),
	]
	for (let k = 1; k <= 24; k += 1) replies.push(() => ({ seq: 2 + k, reply: { type: 'session', version: 'v1', found: true, answer: answer(`s${k}`) } }))
	replies.push((job) => ({ seq: 40, reply: { type: 'session', version: 'v1', found: true, answer: job.known === null ? answer('s0') : null } }))
	const h = handlerHarness(replies)
	const first = h.ask('session', { id: 's0' })
	await h.release()
	await first
	const again = h.ask('session', { id: 's0' })
	const others = Array.from({ length: 24 }, (_, k) => h.ask('session', { id: `s${k + 1}` }))
	await new Promise((resolve) => setImmediate(resolve))
	const [held, ...rest] = h.state.gates.splice(0)
	for (const gate of rest) gate()
	await Promise.all(others)
	h.state.busy = true
	held!()
	assert.deepEqual(await again, { status: 'syncing', answer: null }, 'the handler does not wait on the re-ask during a sync')
	const calls = h.state.calls.length
	void h.ask('session', { id: 's0' })
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(h.state.calls.length, calls, 'a second ask joins the re-ask in flight')
	await h.release()
	assert.equal(h.state.notified, 1)
	h.state.busy = false
	assert.equal(h.state.calls.at(-1)!.known, null)
})

test('the snapshot version context ignores activity timestamps and moves with the day, the zone and the plans', () => {
	const plan = { id: 'claude:x:default', harness: 'claude', label: 'Max 20x', limitBucket: 'default', kind: 'windows' as const, lastActivityAt: 1, inactive: false }
	const base = snapshotContext('2026-11-28', 'UTC', [plan])
	assert.equal(snapshotContext('2026-11-28', 'UTC', [{ ...plan, lastActivityAt: 999 }]), base)
	assert.notEqual(snapshotContext('2026-11-29', 'UTC', [plan]), base)
	assert.notEqual(snapshotContext('2026-11-28', 'America/Buenos_Aires', [plan]), base)
	assert.notEqual(snapshotContext('2026-11-28', 'UTC', [{ ...plan, label: 'Pro' }]), base)
	assert.notEqual(snapshotContext('2026-11-28', 'UTC', [{ ...plan, inactive: true }]), base)
})

test('tool calls from different harnesses that share an id both count', () => {
	const threads = [thread('a'), thread('c', { provider: 'codex', sessionId: 'c', source: 'cli' })]
	const requests = [request('a', 0, T0), request('c', 0, T0)]
	const spans = [span('a', 'call_1', T0 + 1_000, 500), span('c', 'call_1', T0 + 1_000, 500)]
	const tools = unpackTools(buildSnapshot(input({ threads, requests, timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } })).parts.tools)
	assert.equal(sum(tools.toolDaily.calls), 2)
})

// ---------- the sync thread, driven directly ----------

test('sync thread: the snapshot reads Codex and OMP while the Ledger views stay on Claude, and a price change alone rebuilds it', async () => {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-snapshot-thread-'))
	const dirs = {
		AGENT_LEDGER_HOME: join(root, 'ledger'),
		AGENT_LEDGER_CLAUDE_DIR: join(root, 'claude'),
		AGENT_LEDGER_CODEX_HOME: join(root, 'codex'),
		AGENT_LEDGER_ORCA_DIR: join(root, 'orca'),
		AGENT_LEDGER_GEMINI_DIR: join(root, 'gemini'),
		AGENT_LEDGER_OPENCODE_DIR: join(root, 'opencode'),
		AGENT_LEDGER_OMP_DIR: join(root, 'omp'),
		AGENT_LEDGER_CLAUDE_JSON: join(root, 'claude.json'),
	}
	for (const dir of Object.values(dirs)) if (!dir.endsWith('.json')) mkdirSync(dir, { recursive: true })
	createClaudeFixture(dirs.AGENT_LEDGER_CLAUDE_DIR)
	writeOmpFixture(dirs.AGENT_LEDGER_OMP_DIR, join(root, 'omp-repo'), join(root, 'omp-wt'))
	writeRollout(join(dirs.AGENT_LEDGER_CODEX_HOME, '.codex', 'sessions'), UUID_A, new RolloutBuilder(UUID_A).meta(0).turn(1).request(2, { input: 1_000, cached: 0, output: 10 }).text())
	const worker = new Worker(new URL('../src/plugin/sync-thread.ts', import.meta.url), {
		workerData: { role: SYNC_THREAD_ROLE, generation: 0, seq: 0 },
		env: { ...process.env, ...dirs },
	})
	let id = 0
	const pending = new Map<number, (response: ThreadResponse) => void>()
	worker.on('message', (response: ThreadResponse) => pending.get(response.id)?.(response))
	const send = <T extends ThreadReply['type']>(job: ThreadJob): Promise<Extract<ThreadReply, { type: T }>> =>
		new Promise((resolve, reject) => {
			const callId = ++id
			pending.set(callId, (response) => (response.ok ? resolve(response.reply as Extract<ThreadReply, { type: T }>) : reject(new Error(response.errorName))))
			worker.postMessage({ id: callId, ...job })
		})
	try {
		const first = await send<'tick'>({ type: 'tick', force: false })
		assert.equal(first.errorName, null, first.logs.join('\n'))
		assert.equal(first.changed, true)
		const core = await send<'snapshot'>({ type: 'snapshot', part: 'core', known: null })
		assert.ok(core.version !== null && core.part?.part === 'core')
		const corePart = core.part as CorePart
		assert.deepEqual([...corePart.dims.harness].sort(), ['claude', 'codex', 'omp'], first.logs.join('\n'))
		const omp = corePart.dims.harness.indexOf('omp')
		const ompRows = corePart.daily.harness.flatMap((h, i) => (h === omp ? [i] : []))
		const ompUsd = ompRows.reduce((sum, i) => sum + corePart.daily.usd[i]!, 0)
		// The ledger's table, not OMP's own cost: Opus 0.032 + cache warm 0.00102 + errored call 0.00004 + gpt-6-astra 0.0035.
		assert.ok(Math.abs(ompUsd - 0.03656) < 1e-6, `OMP priced at ${ompUsd}`)
		assert.ok(ompRows.some((i) => corePart.daily.unpriced[i]! > 0), 'a model the table does not list stays unpriced')
		const summary = await send<'view'>({ type: 'view', query: { name: 'summary', by: 'tool', unusedOnly: false, range: ALL_TIME_RANGE, workspacePath: null, nowMs: Date.now() } })
		const viewJson = JSON.stringify(summary.view)
		assert.ok(!viewJson.includes('gpt-synthetic-1'), 'the Ledger views read no Codex rows')
		assert.ok(!viewJson.includes('unlisted-model'), 'the Ledger views read no OMP rows')

		const quiet = await send<'tick'>({ type: 'tick', force: false })
		assert.equal(quiet.changed, false, 'nothing changed: the snapshot stands')
		assert.equal((await send<'snapshot'>({ type: 'snapshot', part: 'core', known: core.version })).part, null)

		writeFileSync(
			join(dirs.AGENT_LEDGER_HOME, 'prices.local.json'),
			JSON.stringify({ version: 1, models: { 'gpt-synthetic-1': { input: { usdPerMTok: 1, setAt: '2026-11-27T00:00:00Z' } } } }),
		)
		const priced = await send<'tick'>({ type: 'tick', force: false })
		assert.equal(priced.changed, true, 'a price change alone tells the panel to refetch')
		const after = await send<'snapshot'>({ type: 'snapshot', part: 'core', known: core.version })
		assert.notEqual(after.version, core.version)
		assert.equal(after.version!.split('|')[0], core.version!.split('|')[0], 'same cache, new price version')
	} finally {
		await send({ type: 'close' }).catch(() => undefined)
		await worker.terminate()
		rmSync(root, { recursive: true, force: true })
	}
})
