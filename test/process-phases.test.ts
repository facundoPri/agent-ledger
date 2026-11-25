import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	attributeWait,
	classifyPhase,
	isOvernight,
	isPollingCall,
	PHASE_RULES,
	WAIT_RULES,
	type CallSignals,
	type Pending,
	type PhaseSignals,
	type WaitSignals,
} from '../scripts/process/phases.ts'
import { joinProcessData, linkCodexLauncher, type ProcessSession } from '../scripts/process/join.ts'
import { ANSWERED, dispatchWorking, ITEM_STATUS_COLUMNS, isWorkerSignal, modelResumeAt, prStateAt, reactionMs, readyAtUntil, statusPeriods } from '../scripts/process/report-flow.ts'
import type { CodexSessionFacts, DispatchFact, GithubFile, ItemEvent, ItemFact, OrcaFile, OrcaMessage, PrFact, SessionFact, TimelineSlice, ToolCall } from '../scripts/process/types.ts'

function phaseSignals(overrides: Partial<PhaseSignals> = {}): PhaseSignals {
	return {
		role: 'worker',
		project: 'repo-a',
		worktree: 'ticket-1',
		codexKind: null,
		state: 'model',
		skill: null,
		call: null,
		launchedKind: null,
		turnCause: 'dispatch',
		waitOwner: null,
		...overrides,
	}
}

const NOTHING_PENDING: Pending = { ci: false, coderabbit: false, gptRun: false, ownerItem: false, workers: false, quota: false }

/** `pending` is set only through the second argument. */
function waitSignals(overrides: Partial<Omit<WaitSignals, 'pending'>> = {}, pending: Partial<Pending> = {}): WaitSignals {
	return {
		kind: 'wait_input',
		provider: 'claude',
		role: 'worker',
		agentPrompted: false,
		wokenBy: 'unknown',
		wakeCause: null,
		durationMs: 5 * 60_000,
		openAtEnd: false,
		dispatchDone: false,
		background: null,
		poll: null,
		...overrides,
		pending: { ...NOTHING_PENDING, ...pending },
	}
}

function bash(program: string, extra: Partial<CallSignals> = {}): CallSignals {
	return { tool: 'Bash', program, durationMs: 60_000, ...extra }
}

const PHASE_CASES: readonly { rule: string; phase: string; signals: PhaseSignals }[] = [
	{ rule: 'wait.idle_done', phase: 'idle', signals: phaseSignals({ state: 'wait_input', waitOwner: 'idle_done' }) },
	{ rule: 'wait.owner', phase: 'owner_wait', signals: phaseSignals({ state: 'wait_input', waitOwner: 'owner' }) },
	{ rule: 'wait.ci', phase: 'ci', signals: phaseSignals({ state: 'tool', waitOwner: 'ci' }) },
	{ rule: 'wait.coderabbit', phase: 'coderabbit', signals: phaseSignals({ state: 'tool', waitOwner: 'coderabbit' }) },
	{ rule: 'wait.gpt_review', phase: 'review_gpt', signals: phaseSignals({ state: 'wait_input', waitOwner: 'gpt_review' }) },
	{ rule: 'wait.orchestration', phase: 'handoff', signals: phaseSignals({ state: 'wait_input', waitOwner: 'coordinator' }) },
	{ rule: 'skill.retro', phase: 'retro_reflect', signals: phaseSignals({ skill: 'reflect' }) },
	{ rule: 'worktree.retro', phase: 'retro_reflect', signals: phaseSignals({ worktree: 'retro-ticket-1' }) },
	{ rule: 'codex.review', phase: 'review_gpt', signals: phaseSignals({ codexKind: 'review' }) },
	{ rule: 'codex.browser_qa', phase: 'browser_qa', signals: phaseSignals({ codexKind: 'browser_qa' }) },
	{ rule: 'launch.review', phase: 'review_gpt', signals: phaseSignals({ state: 'tool', call: bash('git'), launchedKind: 'review' }) },
	{ rule: 'launch.browser_qa', phase: 'browser_qa', signals: phaseSignals({ state: 'tool', call: bash('python3'), launchedKind: 'browser_qa' }) },
	{ rule: 'call.browser', phase: 'browser_qa', signals: phaseSignals({ state: 'tool', call: bash('ego-browser') }) },
	{ rule: 'skill.verify', phase: 'browser_qa', signals: phaseSignals({ skill: 'verify-app' }) },
	{ rule: 'call.orchestration', phase: 'handoff', signals: phaseSignals({ state: 'tool', call: bash('orca', { sub: 'orchestration send' }) }) },
	{ rule: 'bot.worker_turn', phase: 'handoff', signals: phaseSignals({ role: 'bot_chat', project: 'bot:helper', worktree: null, turnCause: 'worker_message' }) },
	{ rule: 'worktree.arena', phase: 'arena', signals: phaseSignals({ worktree: 'grill-ticket-9-arena' }) },
	{ rule: 'skill.planning', phase: 'planning', signals: phaseSignals({ skill: 'to-spec' }) },
	{ rule: 'bot.default', phase: 'planning', signals: phaseSignals({ role: 'bot_chat', project: 'bot:helper', worktree: null, turnCause: 'owner' }) },
	{ rule: 'project.default', phase: 'implementation', signals: phaseSignals() },
	{ rule: 'fallback', phase: 'other', signals: phaseSignals({ project: 'other' }) },
]

test('classifyPhase: every rule in the table has a case that reaches it', () => {
	assert.deepEqual(new Set(PHASE_CASES.map((c) => c.rule)), new Set(PHASE_RULES.map((rule) => rule.id)))
	for (const c of PHASE_CASES) {
		assert.deepEqual(classifyPhase(c.signals), { phase: c.phase, rule: c.rule }, c.rule)
	}
})

test('classifyPhase precedence: a wait belongs to whoever it waited on, even in an arena worktree', () => {
	const signals = phaseSignals({ worktree: 'arena-design', state: 'wait_input', waitOwner: 'coderabbit' })
	assert.equal(classifyPhase(signals).phase, 'coderabbit')
})

test('classifyPhase precedence: a Codex review run inside an arena worktree is GPT review, not arena', () => {
	assert.equal(classifyPhase(phaseSignals({ worktree: 'grill-ticket-9-arena', codexKind: 'review' })).phase, 'review_gpt')
})

test('classifyPhase precedence: a retro skill wins over the codex kind and the worktree', () => {
	assert.equal(classifyPhase(phaseSignals({ worktree: 'arena-design', codexKind: 'review', skill: 'retro' })).phase, 'retro_reflect')
})

test('classifyPhase precedence: quota and background waits keep the phase of the step they paused', () => {
	assert.equal(classifyPhase(phaseSignals({ state: 'wait_input', waitOwner: 'quota' })).phase, 'implementation')
	assert.equal(classifyPhase(phaseSignals({ worktree: 'grill-ticket-9-arena', state: 'wait_input', waitOwner: 'background_work' })).phase, 'arena')
})

const WAIT_CASES: readonly { rule: string; owner: string; signals: WaitSignals }[] = [
	{ rule: 'idle.open_at_end', owner: 'idle_done', signals: waitSignals({ openAtEnd: true, dispatchDone: true, wokenBy: null }) },
	{ rule: 'idle.redispatch', owner: 'idle_done', signals: waitSignals({ wokenBy: 'dispatch' }) },
	{ rule: 'quota.pending', owner: 'quota', signals: waitSignals({ wokenBy: 'orca_message' }, { quota: true }) },
	{ rule: 'owner.ask_user', owner: 'owner', signals: waitSignals({ kind: 'ask_user', wokenBy: null }) },
	{ rule: 'agent.prompt', owner: 'coordinator', signals: waitSignals({ provider: 'codex', role: 'plain', agentPrompted: true, wokenBy: 'human' }) },
	{ rule: 'owner.human_wake', owner: 'owner', signals: waitSignals({ wokenBy: 'human' }) },
	{ rule: 'owner.reply_wake', owner: 'owner', signals: waitSignals({ role: 'bot_chat', wokenBy: 'system', wakeCause: 'owner_reply' }) },
	{ rule: 'gpt.launched_run', owner: 'gpt_review', signals: waitSignals({ wokenBy: 'task_notification', background: { ...bash('codex'), launchedKind: 'review' } }) },
	{ rule: 'ci.watch', owner: 'ci', signals: waitSignals({ kind: 'polling', wokenBy: null, poll: bash('gh', { sub: 'run watch' }) }) },
	{ rule: 'ci.gh_pending', owner: 'ci', signals: waitSignals({ kind: 'polling', wokenBy: null, poll: bash('gh', { sub: 'pr checks' }) }, { ci: true, coderabbit: true }) },
	{ rule: 'coderabbit.gh_pending', owner: 'coderabbit', signals: waitSignals({ kind: 'polling', wokenBy: null, poll: bash('gh', { sub: 'pr checks' }) }, { coderabbit: true }) },
	{ rule: 'ci.poll_pending', owner: 'ci', signals: waitSignals({ kind: 'polling', wokenBy: null, poll: bash('sleep') }, { ci: true }) },
	{ rule: 'coderabbit.poll_pending', owner: 'coderabbit', signals: waitSignals({ wokenBy: 'task_notification', background: { ...bash('seq', { sleepSec: 30, durationMs: 0 }), launchedKind: null } }, { coderabbit: true }) },
	{ rule: 'owner.poll_needs_you', owner: 'owner', signals: waitSignals({ kind: 'polling', wokenBy: null, poll: bash('sleep') }, { ownerItem: true }) },
	{ rule: 'scheduled.poll', owner: 'scheduled', signals: waitSignals({ kind: 'polling', wokenBy: null, poll: { tool: 'Monitor', durationMs: 120_000 } }) },
	{ rule: 'background.task', owner: 'background_work', signals: waitSignals({ wokenBy: 'task_notification', background: { tool: 'Agent', durationMs: 0, launchedKind: null } }) },
	{ rule: 'worker.message_wake', owner: 'worker', signals: waitSignals({ role: 'bot_chat', wokenBy: 'orca_message', wakeCause: 'worker_message' }) },
	{ rule: 'idle.over_cap', owner: 'idle_done', signals: waitSignals({ wokenBy: 'orca_message', durationMs: 4 * 3_600_000 }) },
	{ rule: 'worker.active', owner: 'worker', signals: waitSignals({ role: 'bot_chat', wokenBy: 'system' }, { workers: true }) },
	{ rule: 'owner.item_needs_you', owner: 'owner', signals: waitSignals({ role: 'bot_chat', wokenBy: 'system' }, { ownerItem: true }) },
	{ rule: 'coordinator.message_wake', owner: 'coordinator', signals: waitSignals({ wokenBy: 'orca_message', wakeCause: 'coordinator_message' }) },
	{ rule: 'scheduled.timer', owner: 'scheduled', signals: waitSignals({ provider: 'gemini', wokenBy: 'scheduled' }) },
	{ rule: 'fallback', owner: 'unknown', signals: waitSignals({ role: 'bot_chat', wokenBy: 'system' }) },
]

test('attributeWait: every rule in the table has a case that reaches it', () => {
	assert.deepEqual(new Set(WAIT_CASES.map((c) => c.rule)), new Set(WAIT_RULES.map((rule) => rule.id)))
	for (const c of WAIT_CASES) {
		assert.deepEqual(attributeWait(c.signals), { owner: c.owner, rule: c.rule }, c.rule)
	}
})

test('attributeWait precedence: a quota stop outranks the human who later woke the session', () => {
	assert.equal(attributeWait(waitSignals({ wokenBy: 'human' }, { quota: true })).owner, 'quota')
})

test('attributeWait precedence: a finished worker re-dispatched is idle, even with a CI run pending', () => {
	assert.equal(attributeWait(waitSignals({ wokenBy: 'dispatch' }, { ci: true })).owner, 'idle_done')
})

test('attributeWait precedence: a running GPT review the session launched outranks the coordinator that woke it', () => {
	assert.equal(attributeWait(waitSignals({ wokenBy: 'orca_message', wakeCause: 'coordinator_message' }, { gptRun: true })).owner, 'gpt_review')
})

test('attributeWait precedence: a poll names CI before CodeRabbit and CodeRabbit before the owner', () => {
	const poll = { kind: 'polling' as const, wokenBy: null, poll: bash('sleep') }
	assert.equal(attributeWait(waitSignals(poll, { ci: true, coderabbit: true, ownerItem: true })).owner, 'ci')
	assert.equal(attributeWait(waitSignals(poll, { coderabbit: true, ownerItem: true })).owner, 'coderabbit')
})

test('attributeWait precedence: a long bot wait with workers still running is the workers\' wait, not idle', () => {
	assert.equal(attributeWait(waitSignals({ role: 'bot_chat', wokenBy: 'system', durationMs: 6 * 3_600_000 }, { workers: true })).owner, 'worker')
})

test('attributeWait precedence: a bot with workers running and an item in Needs you waits on the workers', () => {
	assert.equal(attributeWait(waitSignals({ role: 'bot_chat', wokenBy: 'system' }, { workers: true, ownerItem: true })).owner, 'worker')
})

test('attributeWait precedence: a background non-poll task is background work even with CI pending', () => {
	const signals = waitSignals({ wokenBy: 'task_notification', background: { ...bash('bun', { sleepSec: 600, durationMs: 0 }), launchedKind: null } }, { ci: true })
	assert.equal(attributeWait(signals).owner, 'background_work')
})

test('isPollingCall: waits count only when the command just waits and holds the session 20 s or more', () => {
	assert.equal(isPollingCall(bash('sleep', { durationMs: 30_000 })), true)
	assert.equal(isPollingCall(bash('sleep', { durationMs: 5_000 })), false)
	assert.equal(isPollingCall(bash('gh', { sub: 'pr checks' })), true)
	assert.equal(isPollingCall(bash('gh', { sub: 'pr view' })), false)
	assert.equal(isPollingCall(bash('gh', { sub: 'pr view', sleepSec: 30 })), true)
	assert.equal(isPollingCall(bash('bun', { sleepSec: 600 })), false)
	assert.equal(isPollingCall({ tool: 'Monitor', durationMs: 60_000 }), true)
})

test('isOvernight: more than 3 h overlapping 01:00-09:00 at UTC-3', () => {
	const at = (iso: string): number => Date.parse(iso)
	assert.equal(isOvernight(at('2030-01-02T02:00:00Z'), at('2030-01-02T08:00:00Z')), true)
	assert.equal(isOvernight(at('2030-01-02T05:00:00Z'), at('2030-01-02T07:00:00Z')), false)
	assert.equal(isOvernight(at('2030-01-02T13:00:00Z'), at('2030-01-02T20:00:00Z')), false)
	assert.equal(isOvernight(at('2030-01-02T11:30:00Z'), at('2030-01-02T18:00:00Z')), true)
})

test('classifyPhase: a wait on a launched Codex run takes the phase of the run kind', () => {
	const wait = { state: 'wait_input' as const, waitOwner: 'gpt_review' as const }
	assert.deepEqual(classifyPhase(phaseSignals({ ...wait, launchedKind: 'review' })), { phase: 'review_gpt', rule: 'wait.gpt_review' })
	assert.deepEqual(classifyPhase(phaseSignals({ ...wait, launchedKind: 'browser_qa' })), { phase: 'browser_qa', rule: 'launch.browser_qa' })
	assert.deepEqual(classifyPhase(phaseSignals({ ...wait, launchedKind: 'other' })), { phase: 'implementation', rule: 'project.default' })
})

test('isPollingCall: a detached call is never foreground polling', () => {
	assert.equal(isPollingCall(bash('sleep', { durationMs: 60_000, background: true })), false)
})

// ---------- join ----------

const T0 = Date.parse('2030-01-02T12:00:00Z')
const MIN = 60_000

function fact(overrides: Partial<SessionFact>): SessionFact {
	return {
		provider: 'claude',
		sessionId: 's-1',
		file: 'synthetic.jsonl',
		cwd: null,
		project: 'repo-a',
		worktree: 'ticket-1',
		branch: null,
		startedAt: T0 - 60 * MIN,
		endedAt: T0 + 60 * MIN,
		orca: { orcaSessionId: null, role: 'plain', dispatchIds: [], taskIds: [], bot: null },
		firstUserChars: 0,
		catalogSkills: null,
		threads: [],
		requests: [],
		toolCalls: [],
		timeline: [],
		skills: [],
		compactions: [],
		cacheBreaks: [],
		errors: [],
		...overrides,
	}
}

function codexFacts(overrides: Partial<CodexSessionFacts>): CodexSessionFacts {
	return {
		originator: null,
		source: 'cli',
		threadSource: null,
		parentSessionId: null,
		oneShot: false,
		kind: 'other',
		planType: null,
		windowBurn: [],
		hitLimit: false,
		limitHits: [],
		badLines: [],
		...overrides,
	}
}

function pr(overrides: Partial<PrFact>): PrFact {
	return {
		repo: 'owner/repo-a',
		number: 1,
		branch: 'ticket-1',
		baseBranch: 'main',
		state: 'open',
		createdAt: T0 - 120 * MIN,
		mergedAt: null,
		closedAt: null,
		mergedBy: null,
		additions: 0,
		deletions: 0,
		changedFiles: 0,
		commits: [],
		checks: [],
		reviews: [],
		comments: [],
		reviewThreads: { total: 0, resolved: 0 },
		forcePushes: [],
		...overrides,
	}
}

function shellCall(program: string, start: number, end: number | null): ToolCall {
	return { thread: 0, tool: 'Bash', program, start, end, resultChars: 0, isError: false }
}

function session(f: SessionFact): ProcessSession {
	return {
		key: `${f.provider}:${f.sessionId}`,
		provider: f.provider,
		fact: f,
		project: f.project,
		role: 'worker',
		worktree: f.worktree,
		branch: null,
		orcaSessionIds: [],
		dispatches: [],
		items: [],
		prs: [],
		launcher: null,
		launched: [],
		codexParent: null,
		start: f.startedAt,
		end: f.endedAt,
	}
}

test('linkCodexLauncher: a concurrent shell call in the same worktree needs timing evidence that it ran the run', () => {
	const run = fact({ provider: 'codex', sessionId: 'run-1', startedAt: T0, endedAt: T0 + 5 * MIN })
	const npmTest = shellCall('npm', T0 - 3 * MIN, T0 + 10 * MIN)
	assert.equal(linkCodexLauncher(run, [session(fact({ toolCalls: [npmTest] }))]), null)
	const startsIt = shellCall('cat', T0 - 1_000, T0 + 1_000)
	assert.equal(linkCodexLauncher(run, [session(fact({ toolCalls: [npmTest, startsIt] }))])?.call, startsIt)
	const waitsForIt = shellCall('sed', T0 - 40_000, T0 + 5 * MIN + 30_000)
	assert.equal(linkCodexLauncher(run, [session(fact({ toolCalls: [waitsForIt] }))])?.via, 'same_worktree')
})

function orcaFile(items: ItemFact[]): OrcaFile {
	return { collectedAt: T0, since: T0 - 30 * 24 * 60 * MIN, items, dispatches: [], messages: [], sessionMap: [], automations: [] }
}

const GITHUB: GithubFile = { collectedAt: T0, since: T0 - 30 * 24 * 60 * MIN, prs: [] }

function item(number: number, moves: { at: number; to: string }[]): ItemFact {
	return {
		number,
		uid: `item-${number}`,
		bot: 'helper',
		project: 'repo-a',
		status: moves.at(-1)?.to ?? 'planned',
		chatId: null,
		createdAt: T0 - 10 * 24 * 60 * MIN,
		events: moves.map((move, index) => ({ id: `e-${index}`, at: move.at, kind: 'status', to: move.to, chars: 0 })),
		dispatchIds: [],
		prs: [],
	}
}

test('joinProcessData: an item still in Needs you at the window start stays in the window with no later event', () => {
	const window = { since: T0, until: T0 + 60 * MIN }
	const waiting = item(1, [{ at: T0 - 3 * 24 * 60 * MIN, to: 'needs_you' }])
	const done = item(2, [{ at: T0 - 3 * 24 * 60 * MIN, to: 'done' }])
	const data = joinProcessData(window, [], orcaFile([waiting, done]), GITHUB)
	assert.deepEqual(data.items.map((i) => i.number), [1])
})

test('joinProcessData: a Codex parent resolves only among Codex sessions', () => {
	const window = { since: T0 - 60 * MIN, until: T0 + 60 * MIN }
	const parent = fact({ provider: 'codex', sessionId: 'shared-id', codex: codexFacts({}) })
	const child = fact({ provider: 'codex', sessionId: 'child', codex: codexFacts({ parentSessionId: 'shared-id', source: 'subagent' }) })
	const clash = fact({ provider: 'gemini', sessionId: 'shared-id' })
	const data = joinProcessData(window, [null, { provider: 'codex', collectedAt: T0, since: 0, sessions: [parent, child] }, { provider: 'gemini', collectedAt: T0, since: 0, sessions: [clash] }], orcaFile([]), GITHUB)
	assert.equal(data.sessions.find((s) => s.fact.sessionId === 'child')?.codexParent?.key, 'codex:shared-id')
})

// ---------- report-flow, as of --until ----------

test('statusPeriods: moves at or after until are not known, so a later done or reopen does not change the state', () => {
	const until = T0
	const laterDone = item(3, [{ at: T0 - 30 * MIN, to: 'in_progress' }, { at: T0 + 30 * MIN, to: 'done' }])
	assert.deepEqual(statusPeriods(laterDone, until).at(-1), { status: 'in_progress', start: T0 - 30 * MIN, end: until, endActor: null, endKind: null })
	const laterReopen = item(4, [{ at: T0 - 30 * MIN, to: 'done' }, { at: T0 + 30 * MIN, to: 'in_progress' }])
	assert.equal(statusPeriods(laterReopen, until).at(-1)?.status, 'done')
})

test('prStateAt: a merge or close after until leaves the PR open', () => {
	const merged = pr({ mergedAt: T0 + MIN, closedAt: T0 + MIN })
	assert.equal(prStateAt(merged, T0), 'open')
	assert.equal(prStateAt(merged, T0 + 2 * MIN), 'merged')
	assert.equal(prStateAt(pr({ closedAt: T0 - MIN }), T0), 'closed')
})

test('dispatchWorking: a dispatch that never started has no working time; a legacy row starts at creation', () => {
	const dispatch = { createdAt: T0, settledAt: T0 + 10 * MIN } as DispatchFact
	assert.equal(dispatchWorking({ ...dispatch, startedAt: null }, T0 + 60 * MIN), null)
	assert.deepEqual(dispatchWorking(dispatch, T0 + 60 * MIN), { start: T0, end: T0 + 10 * MIN })
})

test('modelResumeAt: a resume after until is not a resume', () => {
	const timeline: TimelineSlice[] = [{ state: 'wait_input', start: T0, end: T0 + 45 * MIN }, { state: 'model', start: T0 + 45 * MIN, end: T0 + 46 * MIN }]
	assert.equal(modelResumeAt(timeline, T0, T0 + 30 * MIN), null)
	assert.equal(modelResumeAt(timeline, T0, T0 + 60 * MIN), T0 + 45 * MIN)
})

test('reactionMs: a delivery during an active turn is 0; a pickup after until is not observed', () => {
	const timeline: TimelineSlice[] = [
		{ state: 'model', start: T0, end: T0 + 5 * MIN },
		{ state: 'wait_input', start: T0 + 5 * MIN, end: T0 + 45 * MIN },
	]
	assert.equal(reactionMs(timeline, T0 + MIN, T0 + MIN, T0 + 60 * MIN), 0)
	assert.equal(reactionMs(timeline, T0 + 10 * MIN, T0 + 10 * MIN, T0 + 60 * MIN), 35 * MIN)
	assert.equal(reactionMs(timeline, T0 + 10 * MIN, T0 + 10 * MIN, T0 + 30 * MIN), null)
	assert.equal(reactionMs(timeline, T0 + 10 * MIN, T0 + 10 * MIN, T0 + 45 * MIN), null, 'a wake exactly at until is not observed')
	assert.equal(reactionMs(timeline, T0 + MIN, T0 + 2 * MIN, T0 + 2 * MIN), null, 'a delivery at until is not observed')
})

test('isWorkerSignal: a coordinator status tagged with the dispatch is not the worker speaking', () => {
	const base = { at: T0, type: 'status', toOrcaSessionId: null, taskId: null, dispatchId: 'd-1', chars: 0 } as OrcaMessage
	const workerIds = new Set(['worker-1'])
	assert.equal(isWorkerSignal({ ...base, fromOrcaSessionId: 'coordinator-1', fromKind: 'session', toKind: 'dispatch' }, 'd-1', workerIds), false)
	assert.equal(isWorkerSignal({ ...base, fromOrcaSessionId: 'run-1', fromKind: 'structured', toKind: 'run' }, 'd-1', workerIds), true)
	assert.equal(isWorkerSignal({ ...base, fromOrcaSessionId: 'worker-1', dispatchId: null, fromKind: 'session' }, 'd-1', workerIds), true)
})

test('statusPeriods: the owner reply ends the Needs-you wait even when the item stays in needs_you', () => {
	const events: ItemEvent[] = [
		{ id: 'e-0', at: T0, kind: 'status', to: 'needs_you', chars: 0 },
		{ id: 'e-1', at: T0 + 10 * MIN, kind: 'owner_reply', actor: 'owner', chars: 0 },
	]
	const periods = statusPeriods({ ...item(5, []), events }, T0 + 60 * MIN)
	assert.deepEqual(periods.slice(-2), [
		{ status: 'needs_you', start: T0, end: T0 + 10 * MIN, endActor: 'owner', endKind: 'owner_reply' },
		{ status: ANSWERED, start: T0 + 10 * MIN, end: T0 + 60 * MIN, endActor: null, endKind: null },
	])
})

test('readyAtUntil: readiness comes from the head current at until, not a push after it', () => {
	const ready = pr({
		commits: [
			{ sha: 'a', authoredAt: T0 - 60 * MIN, committedAt: T0 - 60 * MIN, pushedAt: T0 - 60 * MIN },
			{ sha: 'b', authoredAt: T0 + 30 * MIN, committedAt: T0 + 30 * MIN, pushedAt: T0 + 30 * MIN },
		],
		checks: [
			{ name: 'ci', headSha: 'a', startedAt: T0 - 59 * MIN, completedAt: T0 - 50 * MIN, conclusion: 'success', isReviewBot: false },
			{ name: 'ci', headSha: 'b', startedAt: T0 + 31 * MIN, completedAt: T0 + 40 * MIN, conclusion: 'success', isReviewBot: false },
		],
		reviews: [{ author: 'review-bot', isBot: true, state: 'COMMENTED', submittedAt: T0 - 45 * MIN, commitSha: 'a', inlineComments: 0 }],
	})
	assert.equal(readyAtUntil(ready, T0), T0 - 45 * MIN)
	assert.equal(readyAtUntil(ready, T0 + 35 * MIN), null, 'head b had no finished check yet')
	assert.equal(readyAtUntil(ready, T0 + 60 * MIN), T0 + 40 * MIN)
})

test('readyAtUntil: an open PR with a head check unfinished at until is not ready', () => {
	const commits = [{ sha: 'a', authoredAt: T0 - 60 * MIN, committedAt: T0 - 60 * MIN, pushedAt: T0 - 60 * MIN }]
	const checks = [
		{ name: 'lint', headSha: 'a', startedAt: T0 - 59 * MIN, completedAt: T0 - 50 * MIN, conclusion: 'success', isReviewBot: false },
		{ name: 'test', headSha: 'a', startedAt: T0 - 59 * MIN, completedAt: T0 + 10 * MIN, conclusion: 'success', isReviewBot: false },
	]
	assert.equal(readyAtUntil(pr({ commits, checks }), T0), null, 'finishes after until')
	assert.equal(readyAtUntil(pr({ commits, checks: [checks[0], { ...checks[1], completedAt: null }] }), T0), null, 'never finished')
	assert.equal(readyAtUntil(pr({ commits, checks }), T0 + 20 * MIN), T0 + 10 * MIN)
	const mergedEarly = pr({ commits, checks, mergedAt: T0 - 40 * MIN, closedAt: T0 - 40 * MIN })
	assert.equal(readyAtUntil(mergedEarly, T0), T0 - 50 * MIN, 'a merged PR ignores checks that finish after the merge')
	const rerun = { name: 'lint', headSha: 'a', startedAt: T0 + 5 * MIN, completedAt: null, conclusion: null, isReviewBot: false }
	assert.equal(readyAtUntil(pr({ commits, checks: [checks[0], rerun] }), T0), T0 - 50 * MIN, 'a rerun that starts after until does not undo readiness')
})

test('item table: the status columns cover the post-reply state, so they add up to the lead', () => {
	const events: ItemEvent[] = [
		{ id: 'e-0', at: T0, kind: 'status', to: 'needs_you', chars: 0 },
		{ id: 'e-1', at: T0 + 10 * MIN, kind: 'owner_reply', actor: 'owner', chars: 0 },
	]
	const fixture = { ...item(6, []), createdAt: T0 - 30 * MIN, events }
	const periods = statusPeriods(fixture, T0 + 60 * MIN)
	const inColumns = periods.filter((p) => ITEM_STATUS_COLUMNS.includes(p.status)).reduce((total, p) => total + (p.end - p.start), 0)
	assert.equal(inColumns, 90 * MIN)
	assert.equal(periods.find((p) => p.status === ANSWERED)?.end, T0 + 60 * MIN)
})
