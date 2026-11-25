/**
 * Pure rule tables that give every timeline slice and request a `Phase` and every wait a `WaitOwner`.
 * Callers derive the signals from joined facts (report-flow.ts); nothing here reads a file.
 * Each table is ordered: the first rule whose `when` holds wins, so the order is the precedence.
 */
import type { CodexSessionFacts, Phase, Provider, SliceState, WaitOwner, WakeSource } from './types.ts'

export type CodexKind = CodexSessionFacts['kind']
export type SessionRole = 'bot_chat' | 'worker' | 'plain'

/** What started the turn a slice belongs to, from the wake that ended the previous wait. */
export type TurnCause =
	| 'start'
	| 'owner'
	| 'worker_message'
	| 'coordinator_message'
	| 'dispatch'
	| 'background'
	| 'scheduled'
	| 'system'

export interface CallSignals {
	tool: string
	program?: string
	sub?: string
	browser?: boolean
	subagentType?: string
	background?: boolean
	sleepSec?: number
	durationMs?: number
}

export interface PhaseSignals {
	role: SessionRole
	project: string
	worktree: string | null
	codexKind: CodexKind | null
	state: SliceState | 'request'
	skill: string | null
	call: CallSignals | null
	/** A shell call that launched a `codex exec` run, or a wait on such a run: that run's kind. */
	launchedKind: CodexKind | null
	turnCause: TurnCause
	/** Waits and polling calls only. */
	waitOwner: WaitOwner | null
}

export interface Rule<S, R> {
	id: string
	result: R
	when: (signals: S) => boolean
}

const RETRO_SKILL = /^(retro|reflect)\b/
const RETRO_WORKTREE = /(^|-)retro(-|$)/
const ARENA_WORKTREE = /^grill-.*-arena$|^arena-|-arena$/
const PLANNING_SKILLS: ReadonlySet<string> = new Set(['to-spec', 'to-tickets', 'grill-with-docs', 'grilling', 'domain-modeling'])
const BROWSER_PROGRAMS: ReadonlySet<string> = new Set(['ego-browser', 'playwright', 'agent-browser'])

function isBrowserCall(call: CallSignals | null): boolean {
	if (call === null) return false
	if (call.browser === true) return true
	if (call.program !== undefined && BROWSER_PROGRAMS.has(call.program)) return true
	return call.program === 'orca' && call.sub?.startsWith('browser') === true
}

export function isOrchestrationCall(call: CallSignals | null): boolean {
	if (call === null) return false
	if (call.program === 'orca' && call.sub?.startsWith('orchestration') === true) return true
	return call.tool === 'manage_task'
}

/** Phase of a slice or request. Wait-owner rules come first: a wait belongs to whoever it waited on. */
export const PHASE_RULES: readonly Rule<PhaseSignals, Phase>[] = [
	{ id: 'wait.idle_done', result: 'idle', when: (s) => s.waitOwner === 'idle_done' },
	{ id: 'wait.owner', result: 'owner_wait', when: (s) => s.waitOwner === 'owner' },
	{ id: 'wait.ci', result: 'ci', when: (s) => s.waitOwner === 'ci' },
	{ id: 'wait.coderabbit', result: 'coderabbit', when: (s) => s.waitOwner === 'coderabbit' },
	/** A wait on a launched Codex run is GPT review only for a review run; other runs fall to `launch.*` and the defaults. */
	{ id: 'wait.gpt_review', result: 'review_gpt', when: (s) => s.waitOwner === 'gpt_review' && (s.launchedKind === null || s.launchedKind === 'review') },
	{ id: 'wait.orchestration', result: 'handoff', when: (s) => s.waitOwner === 'worker' || s.waitOwner === 'coordinator' },
	{ id: 'skill.retro', result: 'retro_reflect', when: (s) => s.skill !== null && RETRO_SKILL.test(s.skill) },
	{ id: 'worktree.retro', result: 'retro_reflect', when: (s) => s.worktree !== null && RETRO_WORKTREE.test(s.worktree) },
	{ id: 'codex.review', result: 'review_gpt', when: (s) => s.codexKind === 'review' },
	{ id: 'codex.browser_qa', result: 'browser_qa', when: (s) => s.codexKind === 'browser_qa' },
	{ id: 'launch.review', result: 'review_gpt', when: (s) => s.launchedKind === 'review' },
	{ id: 'launch.browser_qa', result: 'browser_qa', when: (s) => s.launchedKind === 'browser_qa' },
	{ id: 'call.browser', result: 'browser_qa', when: (s) => isBrowserCall(s.call) },
	{ id: 'skill.verify', result: 'browser_qa', when: (s) => s.skill !== null && s.skill.startsWith('verify') },
	{ id: 'call.orchestration', result: 'handoff', when: (s) => isOrchestrationCall(s.call) },
	{ id: 'bot.worker_turn', result: 'handoff', when: (s) => s.role === 'bot_chat' && s.turnCause === 'worker_message' },
	{ id: 'worktree.arena', result: 'arena', when: (s) => s.worktree !== null && ARENA_WORKTREE.test(s.worktree) },
	{ id: 'skill.planning', result: 'planning', when: (s) => s.skill !== null && PLANNING_SKILLS.has(s.skill) },
	{ id: 'bot.default', result: 'planning', when: (s) => s.role === 'bot_chat' },
	{ id: 'project.default', result: 'implementation', when: (s) => s.project !== 'other' && !s.project.startsWith('bot:') },
	{ id: 'fallback', result: 'other', when: () => true },
]

export function classifyPhase(signals: PhaseSignals): { phase: Phase; rule: string } {
	const rule = PHASE_RULES.find((candidate) => candidate.when(signals)) as Rule<PhaseSignals, Phase>
	return { phase: rule.result, rule: rule.id }
}

// ---------- wait owners ----------

export type WaitKind = 'wait_input' | 'ask_user' | 'polling'

/** The Orca event closest before a wake, read from the session's links. */
export type WakeCause = 'owner_reply' | 'worker_message' | 'coordinator_message' | 'item_notice' | null

/** What was outstanding outside the session for at least half of the wait. */
export interface Pending {
	ci: boolean
	coderabbit: boolean
	/** A `codex exec` run launched by this session was running. */
	gptRun: boolean
	/** A linked item sat in Needs you. */
	ownerItem: boolean
	/** Bot chats: a dispatch this coordinator owns was working. */
	workers: boolean
	/**
	 * A quota rejection whose reset was still ahead: at or before the start, or in the wait's first
	 * minute before it ended (Gemini logs the rejection up to 30 s after its last model slice, once its retries fail).
	 */
	quota: boolean
}

export interface WaitSignals {
	kind: WaitKind
	provider: Provider
	role: SessionRole
	/** A Codex exec run or Codex child thread: its "human" prompt comes from the agent that started it. */
	agentPrompted: boolean
	wokenBy: WakeSource | null
	wakeCause: WakeCause
	/** Wall time of the whole wait, before window clipping. */
	durationMs: number
	/** The wait ran past the end of the window with no wake. */
	openAtEnd: boolean
	/** Worker sessions: every linked dispatch had settled or reported `worker_done` before the wait started. */
	dispatchDone: boolean
	/** `task_notification` waits: the background call it answered, if one was found. */
	background: (CallSignals & { launchedKind: CodexKind | null }) | null
	/** Polling calls: the call itself. */
	poll: CallSignals | null
	pending: Pending
}

/**
 * No process cause in this data explains a wait longer than 3 h: the longest wait ended by a
 * background task is 114 min and by an orchestration message 123 min (2026-11-25). Longer waits are
 * sessions left open, owners asleep, or workers parked between dispatches.
 */
export const IDLE_CAP_MS = 3 * 3_600_000

const CI_SUBS: ReadonlySet<string> = new Set(['pr checks', 'run watch', 'run view', 'run list'])
const POLL_PROGRAMS: ReadonlySet<string> = new Set(['sleep', 'seq', 'until', 'while', 'for', 'watch', 'watch-pr'])
const POLL_TOOLS: ReadonlySet<string> = new Set(['Monitor', 'ScheduleWakeup', 'wait'])
/** Programs that do real work while a `timeout N` wrapper sets `sleepSec`. */
const WORK_PROGRAMS: ReadonlySet<string> = new Set([
	'bun', 'npm', 'npx', 'pnpm', 'node', 'tsc', 'vitest', 'python3', 'python', 'perl', 'wrangler', 'codex', 'claude', 'cargo', 'make',
])
const POLL_MIN_MS = 20_000
const POLL_SLEEP_MIN_SEC = 10

/**
 * A command that only waits: a sleep or watch loop, a CI status command, or a Monitor. Says nothing about how long it ran.
 * Limitation: `sleepSec` merges `sleep N` and `timeout N`, so a slow work command under `timeout` reads as polling.
 */
export function isPollingCommand(call: CallSignals): boolean {
	if (POLL_TOOLS.has(call.tool)) return true
	if (call.program === undefined) return false
	if (POLL_PROGRAMS.has(call.program)) return true
	if (call.program === 'gh' && call.sub !== undefined && CI_SUBS.has(call.sub)) return true
	return (call.sleepSec ?? 0) >= POLL_SLEEP_MIN_SEC && !WORK_PROGRAMS.has(call.program)
}

/** A foreground polling call: a polling command that held the session for 20 s or more. */
export function isPollingCall(call: CallSignals): boolean {
	return call.background !== true && (call.durationMs ?? 0) >= POLL_MIN_MS && isPollingCommand(call)
}

function isGhStatus(call: CallSignals | null): boolean {
	return call !== null && call.program === 'gh'
}

function ciCall(call: CallSignals | null): boolean {
	return call !== null && call.program === 'gh' && call.sub !== undefined && /^run /.test(call.sub)
}

function waitedCall(s: WaitSignals): CallSignals | null {
	return s.poll ?? s.background
}

/** A polling call, or a wait for a background poll loop to end. */
function isPollingWait(s: WaitSignals): boolean {
	return s.kind === 'polling' || (s.background !== null && isPollingCommand(s.background))
}

/**
 * Owner of a wait, an `AskUserQuestion` call, or a polling call. Precedence: a finished session
 * outranks everything (nothing was waiting); a quota stop outranks a named waker (nothing could run
 * until the reset); the owner outranks external checks (he holds the next step); a GPT run the
 * session launched outranks who woke it; CI and CodeRabbit outrank owner-by-item for a poll (the
 * poll names the check); the generic background and orchestration rules come last because they
 * name only the channel that ended the wait.
 */
export const WAIT_RULES: readonly Rule<WaitSignals, WaitOwner>[] = [
	{ id: 'idle.open_at_end', result: 'idle_done', when: (s) => s.openAtEnd && s.role !== 'bot_chat' && s.dispatchDone },
	{ id: 'idle.redispatch', result: 'idle_done', when: (s) => s.role === 'worker' && s.wokenBy === 'dispatch' },
	{ id: 'quota.pending', result: 'quota', when: (s) => s.pending.quota },
	{ id: 'owner.ask_user', result: 'owner', when: (s) => s.kind === 'ask_user' },
	{ id: 'agent.prompt', result: 'coordinator', when: (s) => s.agentPrompted && s.wokenBy === 'human' },
	{ id: 'owner.human_wake', result: 'owner', when: (s) => s.wokenBy === 'human' },
	{ id: 'owner.reply_wake', result: 'owner', when: (s) => s.wakeCause === 'owner_reply' },
	{ id: 'gpt.launched_run', result: 'gpt_review', when: (s) => s.background?.launchedKind != null || (s.pending.gptRun && s.kind === 'wait_input') },
	{ id: 'ci.watch', result: 'ci', when: (s) => ciCall(waitedCall(s)) },
	{ id: 'ci.gh_pending', result: 'ci', when: (s) => isGhStatus(waitedCall(s)) && s.pending.ci },
	{ id: 'coderabbit.gh_pending', result: 'coderabbit', when: (s) => isGhStatus(waitedCall(s)) && s.pending.coderabbit },
	{ id: 'ci.poll_pending', result: 'ci', when: (s) => isPollingWait(s) && s.pending.ci },
	{ id: 'coderabbit.poll_pending', result: 'coderabbit', when: (s) => isPollingWait(s) && s.pending.coderabbit },
	{ id: 'owner.poll_needs_you', result: 'owner', when: (s) => isPollingWait(s) && s.pending.ownerItem },
	{ id: 'scheduled.poll', result: 'scheduled', when: (s) => isPollingWait(s) },
	{ id: 'background.task', result: 'background_work', when: (s) => s.wokenBy === 'task_notification' || s.background !== null },
	{ id: 'worker.message_wake', result: 'worker', when: (s) => s.role === 'bot_chat' && s.wakeCause === 'worker_message' },
	{ id: 'idle.over_cap', result: 'idle_done', when: (s) => s.durationMs > IDLE_CAP_MS && !s.pending.ownerItem && !s.pending.workers },
	{ id: 'worker.active', result: 'worker', when: (s) => s.role === 'bot_chat' && s.pending.workers },
	{ id: 'owner.item_needs_you', result: 'owner', when: (s) => s.pending.ownerItem && s.kind === 'wait_input' },
	{ id: 'coordinator.message_wake', result: 'coordinator', when: (s) => s.role !== 'bot_chat' && (s.wakeCause === 'coordinator_message' || s.wokenBy === 'orca_message') },
	{ id: 'scheduled.timer', result: 'scheduled', when: (s) => s.wokenBy === 'scheduled' },
	{ id: 'fallback', result: 'unknown', when: () => true },
]

export function attributeWait(signals: WaitSignals): { owner: WaitOwner; rule: string } {
	const rule = WAIT_RULES.find((candidate) => candidate.when(signals)) as Rule<WaitSignals, WaitOwner>
	return { owner: rule.result, rule: rule.id }
}

/** UTC-3 owner: local 01:00-09:00 is 04:00-12:00Z. */
export const OWNER_UTC_OFFSET_MIN = -180
const NIGHT_START_H = 1
const NIGHT_END_H = 9
export const OVERNIGHT_MIN_MS = 3 * 3_600_000

/** True when a stretch longer than 3 h overlaps the owner's local night (01:00-09:00). */
export function isOvernight(start: number, end: number, offsetMin: number = OWNER_UTC_OFFSET_MIN): boolean {
	if (end - start <= OVERNIGHT_MIN_MS) return false
	const offsetMs = offsetMin * 60_000
	const dayMs = 86_400_000
	const firstDay = Math.floor((start + offsetMs) / dayMs) - 1
	const lastDay = Math.floor((end + offsetMs) / dayMs)
	for (let day = firstDay; day <= lastDay; day++) {
		const nightStart = day * dayMs + NIGHT_START_H * 3_600_000 - offsetMs
		const nightEnd = day * dayMs + NIGHT_END_H * 3_600_000 - offsetMs
		if (start < nightEnd && end > nightStart) return true
	}
	return false
}
