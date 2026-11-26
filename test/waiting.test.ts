import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseArgs } from '../src/cli.ts'
import type {
	Dispatch,
	ItemEvent,
	ModelId,
	OrcaMessage,
	Request,
	RequestId,
	Thread,
	ThreadId,
	ToolSpan,
	Wake,
} from '../src/domain.ts'
import { formatStatusBarPresentation } from '../src/engine/status.ts'
import { projectOfCwd, waitingNow, type WaitingFacts } from '../src/engine/waiting.ts'
import { dispatchItemLinks, formatWaitingView } from '../src/waiting.ts'
import { buildWaitingView } from '../src/views.ts'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 25, 6, 0, 0)

const PRIVATE_SESSION = 'SENTINEL-PRIVATE-session-0001'
const PRIVATE_PROJECT = 'SENTINEL-PRIVATE-project'

function thread(sessionId = PRIVATE_SESSION): Thread {
	return {
		id: sessionId as ThreadId,
		provider: 'claude',
		sessionId,
		parent: null,
		agentType: null,
		source: 'test',
		startedAt: T0,
		file: 'test.jsonl',
	}
}

function request(t: Thread, at: number, seq = 0): Request {
	return {
		id: `${t.id}:${seq}` as RequestId,
		thread: t.id,
		seq,
		segment: 0,
		at,
		model: 'claude-opus-5-5' as ModelId,
		tokens: { uncached: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 1, reasoning: 0 },
		usageTrust: 'exact',
		skill: null,
		branch: 'feature',
		cwd: `/Users/someone/orca/workspaces/${PRIVATE_PROJECT}/ws-1`,
		replayOf: null,
		window: null,
	}
}

function wake(t: Thread, at: number): Wake {
	return { thread: t.id, at, source: 'human', detail: 'test' }
}

function dispatch(id: string, worker: string): Dispatch {
	return {
		id,
		task: 'task_1',
		run: null,
		status: 'dispatched',
		failures: 0,
		retryOf: null,
		originRef: null,
		worker: worker as ThreadId,
		coordinator: null,
		join: 'exact',
		firstSeen: T0,
		lastSeen: T0,
	}
}

function itemEvent(id: string, at: number, kind: string, to: string | null = null): ItemEvent {
	return { id, itemUid: 'item_1', at, kind, from: null, to, actor: 'bot', chars: 0, answers: null, cause: null, ref: null, firstSeen: at }
}

function message(id: string, at: number, type: string, extra: Partial<OrcaMessage> = {}): OrcaMessage {
	return {
		id,
		type,
		at,
		deliveredAt: null,
		from: null,
		to: null,
		fromKind: 'dispatch',
		toKind: 'run',
		taskId: null,
		dispatchId: 'ctx_1',
		threadId: null,
		chars: 10,
		outcome: null,
		firstSeen: at,
		...extra,
	}
}

/** One session that woke at T0, worked for 3 minutes, and then went quiet. */
function facts(overrides: Partial<WaitingFacts> = {}): WaitingFacts {
	const t = thread()
	return {
		threads: [t],
		requests: [request(t, T0 + MIN), request(t, T0 + 3 * MIN, 1)],
		timeline: { toolSpans: [], wakes: [wake(t, T0)], compactions: [], errors: [], outOfOrder: 0 },
		dispatches: [dispatch('ctx_1', PRIVATE_SESSION)],
		itemLinks: [{ itemUid: 'item_1', dispatchId: 'ctx_1' }],
		itemEvents: [],
		messages: [],
		...overrides,
	}
}

const NEEDS_YOU = [itemEvent('e1', T0 + MIN, 'status', 'working'), itemEvent('e2', T0 + 3 * MIN, 'status', 'needs_you')]

test('a session that waits 20 minutes with its item in Needs you is listed as waiting for the owner', () => {
	const result = waitingNow(facts({ itemEvents: NEEDS_YOU }), T0 + 23 * MIN)
	assert.equal(result.rows.length, 1)
	const row = result.rows[0]!
	assert.equal(row.waitingFor, 'owner')
	assert.equal(row.itemStatus, 'needs_you')
	assert.equal(row.minutes, 20)
	assert.equal(row.waitingSince, T0 + 3 * MIN)
	assert.equal(row.project, PRIVATE_PROJECT)
	assert.equal(row.stale, false)
})

test('a wait under two minutes is not listed', () => {
	assert.equal(waitingNow(facts({ itemEvents: NEEDS_YOU }), T0 + 4 * MIN + 30_000).rows.length, 0)
})

test('a finished worker with no owner evidence is idle_done and not listed', () => {
	const result = waitingNow(facts({ messages: [message('m1', T0 + 3 * MIN, 'worker_done')] }), T0 + 30 * MIN)
	assert.equal(result.rows.length, 0)
	assert.equal(result.idleDone, 1)
})

test('a finished worker is idle_done even when its item needs the owner', () => {
	const result = waitingNow(
		facts({ itemEvents: NEEDS_YOU, messages: [message('m1', T0 + 3 * MIN, 'worker_done')] }),
		T0 + 30 * MIN,
	)
	assert.deepEqual(result.rows, [])
	assert.equal(result.idleDone, 1)
})

test('a tool with no result yet is not a wait, and a torn pair older than 24 hours is', () => {
	const t = thread()
	const open: ToolSpan = {
		thread: t.id, toolUseId: 'tu_open', tool: 'Agent', program: null, sub: null, start: T0 + MIN, end: null,
		background: false, resultChars: 0, isError: false, subagentType: null, subagentModel: null,
	}
	const base = facts()
	const live = { ...base, timeline: { ...base.timeline, toolSpans: [open] } }
	assert.equal(waitingNow(live, T0 + 10 * MIN).rows.length, 0)
	assert.equal(waitingNow({ ...live, itemEvents: NEEDS_YOU }, T0 + 26 * 60 * MIN).rows.length, 1)

	const asking = { ...base, timeline: { ...base.timeline, toolSpans: [{ ...open, tool: 'AskUserQuestion' }] }, itemEvents: NEEDS_YOU }
	assert.deepEqual(waitingNow(asking, T0 + 20 * MIN).rows.map((r) => r.waitingFor), ['owner'])
})

test('an unanswered ask to the coordinator is a coordinator wait with ask true, and a reply on its thread removes it', () => {
	const ask = message('ask_1', T0 + 3 * MIN, 'ask')
	const asked = waitingNow(facts({ messages: [ask] }), T0 + 20 * MIN)
	assert.deepEqual(asked.rows.map((r) => [r.waitingFor, r.ask]), [['coordinator', true]])

	const reply = message('rep_1', T0 + 10 * MIN, 'reply', { fromKind: 'run', toKind: 'dispatch', threadId: 'ask_1' })
	const answered = waitingNow(facts({ messages: [ask, reply] }), T0 + 20 * MIN)
	assert.deepEqual(answered.rows.map((r) => [r.waitingFor, r.ask]), [['unknown', false]])

	// The reply does not exist yet at an earlier `at`.
	const before = waitingNow(facts({ messages: [ask, reply] }), T0 + 9 * MIN)
	assert.deepEqual(before.rows.map((r) => r.waitingFor), ['coordinator'])
})

test('an ask from an earlier turn does not count', () => {
	const old = message('ask_old', T0 - 10 * MIN, 'ask')
	assert.deepEqual(waitingNow(facts({ messages: [old] }), T0 + 20 * MIN).rows.map((r) => r.ask), [false])
})

test('an ask and a Needs you item: the row waits for the owner and keeps ask true', () => {
	const result = waitingNow(facts({ itemEvents: NEEDS_YOU, messages: [message('ask_1', T0 + 3 * MIN, 'ask')] }), T0 + 20 * MIN)
	assert.deepEqual(result.rows.map((r) => [r.waitingFor, r.ask]), [['owner', true]])
})

test('a question on the item with no owner reply is owner evidence without a move into Needs you', () => {
	const events = [itemEvent('e1', T0 + MIN, 'status', 'working'), itemEvent('e2', T0 + 3 * MIN, 'question')]
	const result = waitingNow(facts({ itemEvents: events }), T0 + 20 * MIN)
	assert.deepEqual(result.rows.map((r) => [r.waitingFor, r.itemStatus]), [['owner', 'working']])

	const replied = [...events, itemEvent('e3', T0 + 10 * MIN, 'owner_reply')]
	assert.deepEqual(waitingNow(facts({ itemEvents: replied }), T0 + 20 * MIN).rows.map((r) => r.waitingFor), ['unknown'])
})

test('the owner reply ends the Needs you wait and the item reads as answered', () => {
	const events = [...NEEDS_YOU, itemEvent('e3', T0 + 10 * MIN, 'owner_reply')]
	const result = waitingNow(facts({ itemEvents: events }), T0 + 20 * MIN)
	assert.deepEqual(result.rows.map((r) => [r.waitingFor, r.itemStatus]), [['unknown', 'answered']])
})

test('an open wait with no evidence is waiting, cause unknown', () => {
	assert.deepEqual(waitingNow(facts(), T0 + 20 * MIN).rows.map((r) => [r.waitingFor, r.itemStatus]), [['unknown', null]])
})

test('after 24 hours no evidence means idle_done, and owner evidence keeps the row listed as stale', () => {
	const late = T0 + 3 * MIN + 25 * 60 * MIN
	const none = waitingNow(facts(), late)
	assert.equal(none.rows.length, 0)
	assert.equal(none.idleDone, 1)

	const stale = waitingNow(facts({ itemEvents: NEEDS_YOU }), late)
	assert.deepEqual(stale.rows.map((r) => [r.waitingFor, r.stale]), [['owner', true]])
})

test('--at before a Wake lists the session and after it does not', () => {
	const t = thread()
	const second = T0 + 60 * MIN
	const two = facts({
		requests: [request(t, T0 + MIN), request(t, T0 + 3 * MIN, 1), request(t, second + 10_000, 2)],
		timeline: { toolSpans: [], wakes: [wake(t, T0), wake(t, second)], compactions: [], errors: [], outOfOrder: 0 },
	})
	assert.equal(waitingNow(two, second - MIN).rows.length, 1)
	assert.equal(waitingNow(two, second + 60_000).rows.length, 0)
	assert.equal(waitingNow(two, second + 10 * MIN).rows[0]?.waitingSince, second + 10_000)
})

test('a tool still running at `at` is not a wait', () => {
	const t = thread()
	const span: ToolSpan = {
		thread: t.id,
		toolUseId: 'tu_1',
		tool: 'Bash',
		program: null,
		sub: null,
		start: T0 + 3 * MIN,
		end: T0 + 40 * MIN,
		background: false,
		resultChars: 0,
		isError: false,
		subagentType: null,
		subagentModel: null,
	}
	const base = facts()
	const running = { ...base, timeline: { ...base.timeline, toolSpans: [span] } }
	assert.equal(waitingNow(running, T0 + 20 * MIN).rows.length, 0)
	assert.equal(waitingNow(running, T0 + 45 * MIN).rows[0]?.waitingSince, T0 + 40 * MIN)
})

test('subagent threads never get a row', () => {
	const main = thread()
	const sub: Thread = { ...thread('sub-1'), parent: { thread: main.id, toolUseId: 'tu' } }
	const base = facts()
	const withSub = {
		...base,
		threads: [main, sub],
		timeline: { ...base.timeline, wakes: [wake(main, T0), wake(sub, T0)] },
	}
	assert.equal(waitingNow(withSub, T0 + 20 * MIN).rows.length, 1)
})

test('dispatch item links accept the bare id and the prefixed form', () => {
	const links = dispatchItemLinks([
		{ kind: 'item_link', id: 'l1', item_uid: 'i1', link_kind: 'dispatch', ref: 'ctx_1', hash: 'h', observed_at: 1 },
		{ kind: 'item_link', id: 'l2', item_uid: 'i2', link_kind: 'dispatch', ref: 'dispatch:ctx_2', hash: 'h', observed_at: 1 },
		{ kind: 'item_link', id: 'l3', item_uid: 'i3', link_kind: 'pr', ref: 'ctx_3', hash: 'h', observed_at: 1 },
		{ kind: 'item_link', id: 'l4', item_uid: null, link_kind: 'dispatch', ref: 'ctx_4', hash: 'h', observed_at: 1 },
	])
	assert.deepEqual(links, [
		{ itemUid: 'i1', dispatchId: 'ctx_1' },
		{ itemUid: 'i2', dispatchId: 'ctx_2' },
	])
})

test('the dispatch may name the session id while the thread id carries a project slug', () => {
	const t: Thread = { ...thread(), id: `slug/${PRIVATE_SESSION}` as ThreadId }
	const base = facts()
	const slugged = {
		...base,
		threads: [t],
		requests: [request(t, T0 + 3 * MIN)],
		timeline: { ...base.timeline, wakes: [wake(t, T0)] },
		itemEvents: NEEDS_YOU,
	}
	assert.deepEqual(waitingNow(slugged, T0 + 20 * MIN).rows.map((r) => r.waitingFor), ['owner'])
})

test('projectOfCwd names the Orca project, falls back to the folder, and never returns a path', () => {
	assert.equal(projectOfCwd('/Users/x/orca/workspaces/agent-ledger/p5-waiting'), 'agent-ledger')
	assert.equal(projectOfCwd('/Users/x/code/link-log/'), 'link-log')
	assert.equal(projectOfCwd(null), null)
})

test('summary holds no session ids, project names, or branch names; text names them; json keeps them', () => {
	const view = buildWaitingView({ waiting: waitingNow(facts({ itemEvents: NEEDS_YOU }), T0 + 23 * MIN), generatedAt: T0 })
	const summary = formatWaitingView(view, 'summary')
	assert.match(summary, /waiting_for_you: 1/)
	assert.ok(!summary.includes('SENTINEL-PRIVATE'))
	assert.ok(!summary.includes('feature'))
	const text = formatWaitingView(view, 'text')
	assert.ok(text.includes(PRIVATE_PROJECT))
	assert.ok(text.includes(PRIVATE_SESSION.slice(0, 8)))
	assert.equal(JSON.parse(formatWaitingView(view, 'json')).counts.owner, 1)
})

test('parseArgs: waits --now with --at and a format', () => {
	assert.deepEqual(parseArgs(['waits', '--now', '--at', '2026-11-25T06:30:00Z', '--summary']), {
		kind: 'waits-now',
		at: Date.UTC(2026, 10, 25, 6, 30),
		format: 'summary',
	})
	assert.deepEqual(parseArgs(['waits', '--now'], 5), { kind: 'waits-now', at: 5, format: 'text' })
	assert.equal(parseArgs(['waits']).kind, 'error')
	assert.equal(parseArgs(['waits', '--at', '2026-11-25T06:30:00Z']).kind, 'waits-now')
	assert.equal(parseArgs(['waits', '--now', '--at', 'nope']).kind, 'error')
	assert.equal(parseArgs(['waits', '--now', '--json', '--summary']).kind, 'error')
})

test('the status bar counts owner waits, warns, and keeps the other counts in the tooltip', () => {
	const today = {
		dayStartMs: 0, dayEndMs: 1, requests: 1, claudeFamilyRequests: 1, pricedRequests: 1, unpricedRequests: 0,
		derivedPriceRequests: 0, partialUsageRequests: 0, costUsd: 1.5, basis: 'exact' as const,
	}
	const quiet = formatStatusBarPresentation({ synced: true, today, waiting: { owner: 0, coordinator: 2, unknown: 3 } })
	assert.equal(quiet.text, '$1.50 today')
	assert.equal(quiet.tone, 'neutral')
	assert.match(quiet.tooltip, /2 waiting for the coordinator, 3 waiting, cause unknown/)

	const loud = formatStatusBarPresentation({ synced: true, today, waiting: { owner: 2, coordinator: 0, unknown: 0 } })
	assert.equal(loud.text, '2 waiting for you · $1.50 today')
	assert.equal(loud.tone, 'warning')

	const danger = formatStatusBarPresentation({
		synced: true,
		today,
		urgentWindow: { label: '5h', usedPercent: 95, estimated: false, state: 'ok', exhaustsAt: null, pace: null, resetsAt: null, detail: '5h 95% used (exact)' },
		waiting: { owner: 1, coordinator: 0, unknown: 0 },
	})
	assert.equal(danger.tone, 'danger')
})
