import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Addition, ModelId, Request, RequestId, Thread, ThreadId, TokenCounts, ToolSpan, Wake } from '../src/domain.ts'
import { parsePriceSnapshot } from '../src/engine/cost.ts'
import { buildSessionAnswer, groupCarryRate, type RequestDetail, type SessionDetail, type SessionDetailInput, type SpanDetail } from '../src/engine/session-detail.ts'
import { ANSWER_MAX_BYTES, answerSize, PART_BUDGET_BYTES } from '../src/engine/snapshot.ts'

const T0 = Date.UTC(2026, 10, 20, 12)
const MIN = 60_000

const PRICES = [
	parsePriceSnapshot({ asOf: '2026-01-01', source: 'test', models: { 'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 } } }),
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
	return { thread: threadId as ThreadId, toolUseId: id, tool: 'Bash', program: null, sub: null, start, end: ms === null ? null : start + ms, background: false, resultChars: 3_600, isError: false, subagentType: null, subagentModel: null, ...partial }
}

function input(partial: Partial<SessionDetailInput>): SessionDetailInput {
	return {
		sessionId: 's',
		threads: [thread('s')],
		codexThreads: [],
		requests: [],
		additions: [],
		prefixMutations: [],
		timeline: { toolSpans: [], wakes: [], compactions: [], errors: [], outOfOrder: 0 },
		snapshots: PRICES,
		version: 'v1',
		...partial,
	}
}

const detail = (i: SessionDetailInput) => buildSessionAnswer(i, { id: i.sessionId }) as SessionDetail

/** A main thread whose cache expires after an hour away, then compacts, plus one subagent. */
function claudeSession(): SessionDetailInput {
	const prefix = 50_000
	const requests: Request[] = [
		request('s', 0, T0, { tokens: tokens({ uncached: 100, cacheWrite5m: prefix }) }),
		request('s', 1, T0 + MIN, { tokens: tokens({ uncached: 100, cacheRead: prefix, cacheWrite5m: 2_000 }) }),
		// 70 minutes away: the 5 minute cache expired, the whole prefix is written again.
		request('s', 2, T0 + 71 * MIN, { tokens: tokens({ uncached: 100, cacheWrite5m: prefix + 2_000 }) }),
		// A compaction starts a new segment: its rewrite is not a rebuild.
		request('s', 3, T0 + 72 * MIN, { segment: 1, tokens: tokens({ uncached: 100, cacheWrite5m: 8_000 }) }),
		request('sub', 0, T0 + 2 * MIN, { tokens: tokens({ uncached: 100, cacheWrite5m: 9_000 }) }),
	]
	const additions: Addition[] = [
		{ thread: 's' as ThreadId, seq: 1, kind: 'tool_result', name: 'Bash', key: null, toolUseId: 't1', chars: 3_600, callChars: 0, image: false, persisted: false },
		{ thread: 's' as ThreadId, seq: 1, kind: 'user', name: null, key: null, toolUseId: null, chars: 1_200, callChars: 0, image: false, persisted: false },
	]
	const spans: ToolSpan[] = [span('s', 't1', T0 + 10_000, 5_000, { cls: 'git', shape: 'git diff --stat', chain: true, permissionSource: 'user', permissionWaitMs: 4_000 })]
	return input({
		threads: [thread('s'), thread('sub', { sessionId: 's', source: 'subagent', agentType: 'general-purpose', parent: { thread: 's' as ThreadId, toolUseId: 'x' } })],
		requests,
		additions,
		timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 },
	})
}

test('one row per request with its break, and rebuilds split by cause with compactions apart', () => {
	const d = detail(claudeSession())
	assert.equal(d.requests.total, 5)
	assert.equal(d.requests.rows.id.length, 5)
	assert.equal(d.requests.merged, false)
	assert.equal(d.totals.breaks.afterIdle.count, 1)
	assert.equal(d.totals.breaks.afterCompaction.count, 1)
	assert.equal(d.totals.breaks.rebuilds, 1, 'a compaction is not a rebuild')
	assert.ok((d.totals.breaks.afterIdle.usd ?? 0) > 0)
	assert.equal(d.totals.compactions, 1)
	const idle = d.requests.rows.id.indexOf('s:2')
	assert.equal(d.requests.dims.cause[d.requests.rows.breakCause[idle]!], 'ttl_expiry')
	assert.equal(d.requests.rows.gapMs[idle], 70 * MIN)
	assert.equal(d.requests.rows.breakKind[idle], 'full')
	assert.equal(d.totals.cacheRead, 50_000)
	assert.equal(d.totals.breakAnalysis, true)
	const main = d.threads.find((t) => t.role === 'main')!
	const sub = d.threads.find((t) => t.role === 'subagent')!
	assert.equal(main.requests, 4)
	assert.equal(main.rebuilds, 1)
	assert.equal(sub.label, 'general-purpose')
	assert.equal(d.threads[0], main, 'main first')
})

test('time split counts parallel threads once and leaves long waits as idle; Model and You lanes; skill runs', () => {
	const wake = (threadId: string, at: number): Wake => ({ thread: threadId as ThreadId, at, source: 'human', detail: 'user:human', end: null })
	const d = detail(
		input({
			threads: [thread('s'), thread('sub', { sessionId: 's', source: 'subagent', agentType: 'Explore', parent: { thread: 's' as ThreadId, toolUseId: 'x' } })],
			requests: [
				request('s', 0, T0 + MIN),
				request('s', 1, T0 + 4 * MIN),
				request('s', 2, T0 + 11 * MIN, { skill: 'tdd' }),
				request('s', 3, T0 + 73 * MIN, { skill: 'tdd' }),
				request('sub', 0, T0 + 2.5 * MIN),
			],
			timeline: {
				toolSpans: [span('s', 't1', T0 + MIN, 2 * MIN)],
				wakes: [wake('s', T0), wake('s', T0 + 10 * MIN), wake('s', T0 + 72 * MIN), wake('sub', T0 + 2 * MIN)],
				compactions: [],
				errors: [],
				outOfOrder: 0,
			},
		}),
	)
	assert.deepEqual(d.totals.time, { activeMs: 6 * MIN, modelMs: 4 * MIN, toolMs: 2 * MIN, waitMs: 6 * MIN, idleMs: 61 * MIN }, 'the subagent ran inside the tool call')
	const lane = (state: 'model' | 'wait', threadId: string) =>
		d.activity.rows.state.flatMap((st, i) => (st === state && d.activity.dims.thread[d.activity.rows.thread[i]!] === threadId ? [[d.activity.rows.start[i]! - T0, d.activity.rows.end[i]! - T0]] : []))
	// The 61 minutes away are idle, not waiting on you: the lane leaves them out and the timeline folds them.
	assert.deepEqual(lane('wait', 's'), [[4 * MIN, 10 * MIN]])
	assert.equal(lane('model', 's').length, 4)
	assert.deepEqual(lane('model', 'sub'), [[2 * MIN, 2.5 * MIN]])
	assert.deepEqual(d.skills.dims.skill, ['tdd'])
	assert.equal(d.skills.rows.requests[0], 2, 'two consecutive requests are one run')
	assert.equal(d.skills.rows.end[0]! - d.skills.rows.start[0]!, 62 * MIN)
})

test('tokens added since the previous request are split by source and scaled to the prompt growth', () => {
	const d = detail(claudeSession())
	const row = d.requests.rows.id.indexOf('s:1')
	const { tool_result, user } = d.requests.rows.added
	const growth = 100 + 50_000 + 2_000 - (100 + 50_000)
	assert.ok(Math.abs(tool_result[row]! + user[row]! - growth) <= 1)
	assert.ok(tool_result[row]! > user[row]!)
	const rows = d.requests.rows.id.flatMap((id, i) => (d.requests.dims.thread[d.requests.rows.thread[i]!] === 's' ? [i] : []))
	const rates = rows.map((i) => d.requests.rows.carryRate[i]!)
	assert.equal(rates.at(-1), 0, 'nothing reads what entered at the last request')
	assert.ok(rates[0]! > 0, 'later requests read what entered first')
	assert.ok(rates.every((r, k) => k === 0 || r <= rates[k - 1]!), 'fewer requests are left to carry it as the thread goes on')
	assert.equal(rates[2], 0, 'the compaction after it ends its context')

	const base = claudeSession()
	const unpriced = detail({ ...base, requests: base.requests.map((r) => (r.id === 's:2' ? { ...r, model: 'no-price-model' as Request['model'] } : r)) })
	const first = unpriced.requests.rows.id.indexOf('s:0')
	assert.equal(unpriced.requests.rows.carryRate[first], null, 'one carrier without a price leaves the carry without dollars')
})

test('a merged row weighs its carry by what entered at each request, and any unpriced one leaves it without dollars', () => {
	assert.equal(groupCarryRate([{ added: 100, carryRate: 2 }, { added: 300, carryRate: 6 }, { added: 0, carryRate: null }]), 5)
	assert.equal(groupCarryRate([{ added: 100, carryRate: 2 }, { added: 10, carryRate: null }]), null)
	assert.equal(groupCarryRate([{ added: 0, carryRate: 3 }, { added: 0, carryRate: 1 }]), 3)
})

test('a request with no price has no dollars by kind', () => {
	const i = input({ requests: [request('s', 0, T0, { model: 'unknown-model' as ModelId })] })
	const req = buildSessionAnswer(i, { id: 's', req: 's:0' }) as RequestDetail
	assert.equal(req.usd, null)
	assert.equal(req.usdByKind, null)
})

test('request and tool call drill-downs answer in full', () => {
	const i = claudeSession()
	const req = buildSessionAnswer(i, { id: 's', req: 's:2' }) as RequestDetail
	assert.equal(req.kind, 'request')
	assert.equal(req.break?.cause, 'ttl_expiry')
	assert.equal(req.prev, 's:1')
	assert.equal(req.prevRebuild, null)
	assert.ok(req.usdByKind !== null && req.usd !== null)
	const kinds = req.usdByKind!
	assert.ok(Math.abs(kinds.uncached + kinds.cacheRead + kinds.cacheWrite + kinds.output - req.usd!) < 1e-5, 'the kinds add up to the request')
	assert.ok(Math.abs(kinds.output - (req.tokens.output * 20) / 1e6) < 1e-6)
	assert.equal(req.prevPrompt, (buildSessionAnswer(i, { id: 's', req: 's:1' }) as RequestDetail).prompt)
	const first = buildSessionAnswer(i, { id: 's', req: 's:0' }) as RequestDetail
	assert.equal(first.prevPrompt, null)
	assert.deepEqual(first.called, ['t1'])
	assert.equal(first.nextRebuild, 's:2')
	const read = buildSessionAnswer(i, { id: 's', req: 's:1' }) as RequestDetail
	assert.deepEqual(read.readFirst, ['t1'])
	assert.equal(read.additions.length, 2)
	const call = buildSessionAnswer(i, { id: 's', span: 't1' }) as SpanDetail
	assert.equal(call.kind, 'span')
	assert.equal(call.shape, 'git diff --stat')
	assert.equal(call.calledBy, 's:0')
	assert.equal(call.firstReadBy, 's:1')
	assert.equal(call.carriedBy, 1, 'carried by the requests after the first read, until the compaction')
	assert.equal(call.permissionWaitMs, 4_000)
	assert.equal(call.chained, true)
	assert.equal(buildSessionAnswer(i, { id: 's', span: 'nope' }), null)
})

test('a call sizes its arguments, and a subagent call is tied to its thread only by the id the transcript carries', () => {
	const base = claudeSession()
	const spans: ToolSpan[] = [
		span('s', 't1', T0 + 10_000, 5_000, { inputChars: 237 }),
		span('s', 'agent1', T0 + MIN + 1_000, 90_000, { tool: 'Agent', subagentType: 'general-purpose', inputChars: 474, resultChars: 2_370 }),
		span('s', 'noargs', T0 + 2_000, 1_000),
	]
	const linked = input({
		...base,
		threads: [thread('s'), thread('sub', { sessionId: 's', source: 'subagent', agentType: 'general-purpose', parent: { thread: 's' as ThreadId, toolUseId: 'agent1' } })],
		timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 },
	})
	const t1 = buildSessionAnswer(linked, { id: 's', span: 't1' }) as SpanDetail
	assert.equal(t1.inputChars, 237)
	assert.equal(t1.inputTokens, 100, '237 characters at 2.37 per token')
	assert.equal(t1.inputUsd, 0.002, 'the arguments at the output price of the request that wrote them, $20 per 1M')
	assert.equal(t1.resultUsd, Math.round(t1.resultTokens * 5) / 1e6, 'the result at the 5-minute cache write price of its first reader, which wrote cache')
	assert.equal(t1.spawned, null)
	const noArgs = buildSessionAnswer(linked, { id: 's', span: 'noargs' }) as SpanDetail
	assert.equal(noArgs.inputTokens, null, 'no length, no guess')
	assert.equal(noArgs.inputUsd, null, 'no length, no dollars')

	const call = buildSessionAnswer(linked, { id: 's', span: 'agent1' }) as SpanDetail
	assert.equal(call.inputTokens, 200)
	assert.equal(call.resultTokens, 1_000)
	assert.equal(call.spawned?.threads, 1)
	assert.equal(call.spawned?.requests, 1)
	assert.equal(call.spawned?.cacheWrite, 9_000)
	assert.equal(call.spawned?.firstRequest, 'sub:0')
	assert.ok((call.spawned?.usd ?? 0) > 0)

	const list = buildSessionAnswer(linked, { id: 's' }) as SessionDetail
	assert.deepEqual(list.threads.find((t) => t.id === 'sub')?.spawn, { inputTokens: 200, resultTokens: 1_000, background: false })
	assert.equal(list.threads.find((t) => t.id === 's')?.spawn, null)
	const inBackground = input({ ...linked, timeline: { ...linked.timeline, toolSpans: spans.map((x) => (x.toolUseId === 'agent1' ? { ...x, background: true } : x)) } })
	assert.equal((buildSessionAnswer(inBackground, { id: 's' }) as SessionDetail).threads.find((t) => t.id === 'sub')?.spawn?.background, true, 'its result is the launch notice, not the report')

	const unlinked = buildSessionAnswer({ ...linked, threads: base.threads }, { id: 's' }) as SessionDetail
	assert.equal(unlinked.threads.find((t) => t.id === 'sub')?.spawn, null, 'the thread names a call that is not in the session')

	const twin = thread('sub2', { sessionId: 's', source: 'subagent', agentType: 'general-purpose', parent: { thread: 's' as ThreadId, toolUseId: 'agent1' } })
	const shared = input({ ...linked, threads: [...linked.threads, twin], requests: [...linked.requests, request('sub2', 0, T0 + MIN + 2_000)] })
	const both = buildSessionAnswer(shared, { id: 's' }) as SessionDetail
	assert.deepEqual(['sub', 'sub2'].map((id) => both.threads.find((t) => t.id === id)?.spawn), [null, null], 'one report for two threads is split between neither')
	assert.equal((buildSessionAnswer(shared, { id: 's', span: 'agent1' }) as SpanDetail).spawned?.threads, 2)
})

test('spans merge per time bucket and every call is counted', () => {
	const spans: ToolSpan[] = []
	for (let k = 0; k < 6_180; k += 1) spans.push(span('s', `t${k}`, T0 + k * 2_000, k === 4_001 ? 60_000 : 900, { cls: k % 3 === 0 ? 'test' : 'git' }))
	const d = detail(input({ requests: [request('s', 0, T0)], timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } }))
	assert.equal(d.spans.toolCalls, 6_180)
	assert.ok(d.spans.marks < 6_180 && d.spans.marks <= 2 * 1_500, `${d.spans.marks} marks`)
	assert.equal(d.spans.rows.n.reduce((a, b) => a + b, 0), 6_180)
	const slow = d.spans.rows.slowest.indexOf('t4001')
	assert.ok(d.spans.rows.n[slow]! > 1)
	assert.equal(d.spans.rows.slowestMs[slow], 60_000, 'the slowest call, not the mark average')
})

test('merged marks keep the sums of tokens in and out, the unknown inputs and the largest call', () => {
	const spans: ToolSpan[] = []
	for (let k = 0; k < 6_180; k += 1) {
		spans.push(span('s', `t${k}`, T0 + k * 2_000, 900, { cls: k % 3 === 0 ? 'test' : 'git', resultChars: 100 + (k % 50) * 40 + (k === 3_000 ? 500_000 : 0), ...(k % 5 === 0 ? {} : { inputChars: 40 + (k % 7) * 10 }) }))
	}
	const inp = input({ requests: [request('s', 0, T0)], timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } })
	const d = detail(inp)
	const rows = d.spans.rows
	assert.ok(d.spans.marks < 6_180, 'the marks merged')
	assert.ok(answerSize(d) <= PART_BUDGET_BYTES + 1_024)
	const calls = spans.map((sp) => buildSessionAnswer(inp, { id: 's', span: sp.toolUseId }) as SpanDetail)
	const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0)
	assert.equal(sum(rows.resultTokens), sum(calls.map((c) => c.resultTokens)))
	assert.equal(sum(rows.inputTokens), sum(calls.map((c) => c.inputTokens ?? 0)))
	assert.equal(sum(rows.inputUnknown), calls.filter((c) => c.inputTokens === null).length)
	const big = rows.largest.indexOf('t3000')
	assert.ok(big >= 0 && rows.n[big]! > 1)
	assert.equal(rows.largestTokens[big], calls[3_000]!.resultTokens, 'the largest call, not the mark sum')
})

test('a class with one call carries the tokens the call drawer shows for it', () => {
	const spans = [span('s', 'a', T0, 900, { cls: 'git', resultChars: 4_000, inputChars: 120 }), span('s', 'b', T0 + 5_000, 900, { cls: 'test', resultChars: 700 })]
	const inp = input({ requests: [request('s', 0, T0)], timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } })
	const d = detail(inp)
	for (const sp of spans) {
		const call = buildSessionAnswer(inp, { id: 's', span: sp.toolUseId }) as SpanDetail
		const m = d.spans.rows.largest.indexOf(sp.toolUseId)
		assert.equal(d.spans.rows.resultTokens[m], call.resultTokens)
		assert.equal(d.spans.rows.largestTokens[m], call.resultTokens)
		assert.equal(d.spans.rows.inputTokens[m], call.inputTokens ?? 0)
		assert.equal(d.spans.rows.inputUnknown[m], call.inputTokens === null ? 1 : 0)
	}
})

test('a session too large for 1 MiB merges request rows and keeps the largest single prompt', () => {
	const requests: Request[] = []
	for (let k = 0; k < 30_000; k += 1) {
		requests.push(request('s', k, T0 + k * 1_000, { tokens: tokens({ uncached: 10, cacheRead: k === 777 ? 900_000 : 1_000 + k, output: 5 }) }))
	}
	const d = detail(input({ requests }))
	assert.ok(answerSize(d) <= PART_BUDGET_BYTES + 1_024, `${answerSize(d)} in Orca's units`)
	assert.ok(answerSize(d) < ANSWER_MAX_BYTES)
	assert.equal(d.requests.merged, true)
	assert.equal(d.requests.total, 30_000)
	assert.equal(d.requests.rows.n.reduce((a, b) => a + b, 0), 30_000)
	assert.equal(Math.max(...d.requests.rows.maxPrompt), 900_010, 'the largest prompt, not a sum')
	assert.ok(d.requests.rows.maxPrompt.every((p) => p <= 900_010))
	const big = d.requests.rows.maxPrompt.indexOf(900_010)
	assert.equal(d.requests.rows.freshOfLargest[big], 10, 'what of that prompt was not cached, not the group sum')
	assert.ok(d.requests.rows.uncached[big]! > 10)
})

test('a merged row points at the request its break happened on', () => {
	const requests: Request[] = []
	let at = T0
	for (let k = 0; k < 30_000; k += 1) {
		// 70 minutes away before request 5003: the cache expired and the prefix is written again.
		at += k === 5_003 ? 70 * MIN : 1_000
		requests.push(request('s', k, at, { tokens: tokens({ uncached: 10, ...(k === 0 || k === 5_003 ? { cacheWrite5m: 50_000 } : { cacheRead: 50_000 }), output: 5 }) }))
	}
	const d = detail(input({ requests }))
	assert.equal(d.requests.merged, true)
	const rows = d.requests.rows
	const row = rows.breakId.indexOf('s:5003')
	assert.ok(row >= 0)
	assert.equal(d.requests.dims.cause[rows.breakCause[row]!], 'ttl_expiry')
	assert.notEqual(rows.id[row], 's:5003', 'the row starts on an earlier request')
	assert.equal(rows.breakId.filter((id) => id !== null).length, rows.breakCause.filter((c) => c >= 0).length)
})

test('a merged row with an unpriced request has no dollar sum', () => {
	const requests: Request[] = []
	for (let k = 0; k < 30_000; k += 1) requests.push(request('s', k, T0 + k * 1_000, { model: (k === 1 ? 'unknown-model' : 'claude-opus-5-5') as ModelId }))
	const d = detail(input({ requests }))
	assert.equal(d.requests.merged, true)
	assert.equal(d.requests.rows.usd[0], null, 'the first group holds the unpriced request')
	assert.ok(d.requests.rows.usd.slice(1).every((usd) => usd !== null))
	assert.equal(d.totals.unpriced, 1)
})

test('a session with many threads and tool classes still fits under 1 MiB', () => {
	const threads = [thread('s'), ...Array.from({ length: 40 }, (_, k) => thread(`sub${k}`, { sessionId: 's', source: 'subagent', parent: { thread: 's' as ThreadId, toolUseId: `x${k}` } }))]
	const requests: Request[] = []
	const spans: ToolSpan[] = []
	threads.forEach((t, k) => {
		for (let r = 0; r < 100; r += 1) requests.push(request(t.id, r, T0 + (k * 100 + r) * 10_000))
		for (let c = 0; c < 1_000; c += 1) spans.push(span(t.id, `${t.id}-t${c}`, T0 + (k * 1_000 + c) * 1_000, 500, { cls: `cls${c % 12}` }))
	})
	const d = detail(input({ threads, requests, timeline: { toolSpans: spans, wakes: [], compactions: [], errors: [], outOfOrder: 0 } }))
	assert.ok(answerSize(d) <= PART_BUDGET_BYTES + 1_024, `${answerSize(d)} in Orca's units`)
	assert.equal(d.spans.rows.n.reduce((a, b) => a + b, 0), 41_000, 'every call is still counted')
	assert.equal(d.requests.rows.n.reduce((a, b) => a + b, 0), 4_100)
})

test('Codex: no break analysis; a prompt drop is a context reset flagged as a compaction; times interpolate', () => {
	const threads = [thread('c', { provider: 'codex', sessionId: 'c', source: 'cli' })]
	const requests = [
		request('c', 0, T0 + 2 * MIN, { tokens: tokens({ uncached: 1_000, cacheRead: 90_000 }) }),
		request('c', 1, T0 + 5 * MIN, { tokens: tokens({ uncached: 1_000, cacheRead: 95_000 }) }),
		request('c', 2, T0 + 5 * MIN, { tokens: tokens({ uncached: 1_000, cacheRead: 3_000 }) }),
	]
	const d = detail(input({ sessionId: 'c', threads, requests, timeline: { toolSpans: [], wakes: [{ thread: 'c' as ThreadId, at: T0 + 3 * MIN, source: 'human', detail: 'user:human', end: null }], compactions: [], errors: [], outOfOrder: 0 } }))
	assert.equal(d.totals.breakAnalysis, false)
	assert.equal(d.totals.breaks.rebuilds, 0)
	assert.equal(d.totals.compactions, 1)
	assert.deepEqual(d.requests.rows.timeBasis.map((b) => d.requests.timeBases[b]), ['own', 'interpolated', 'interpolated'])
	assert.equal(d.requests.rows.at[1], T0 + 4 * MIN)
})
