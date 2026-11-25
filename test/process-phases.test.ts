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

function waitSignals(overrides: Partial<WaitSignals> = {}, pending: Partial<Pending> = {}): WaitSignals {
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
