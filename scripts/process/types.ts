/**
 * Data shapes for the process diagnosis: how sessions, phases and waits looked in local data.
 *
 * Collectors read local sources and write one JSON file each under the process home
 * (`~/.agent-ledger/process/`, see shared.ts). Those files hold local paths and ids, so they stay
 * on this Mac and are never committed. `report.ts` joins them into a `ProcessReport`.
 *
 * Collectors keep lengths, names, ids, classes, and timestamps. They never keep message text,
 * tool input, tool output, or Orca text columns.
 */

export type Provider = 'claude' | 'codex' | 'gemini'
export type EpochMs = number

export interface TokenTotals {
	uncached: number
	cacheRead: number
	cacheWrite5m: number
	cacheWrite1h: number
	output: number
	reasoning: number
}

export interface ModelUsage {
	model: string
	requests: number
	tokens: TokenTotals
	/** API-equivalent cost at list prices. `null` when the model has no price. */
	costUsd: number | null
}

/** What ended a wait for input: the class of the user record that started the next turn. */
export type WakeSource =
	| 'human' //             a prompt typed by the owner
	| 'dispatch' //          the Orca task preamble that starts a worker
	| 'orca_message' //      an orchestration inbox message from another agent
	| 'task_notification' // a background task or subagent finished
	| 'scheduled' //         cron, ScheduleWakeup, loop, or an Orca automation
	| 'system' //            hook output, compaction resume, or another harness-made record
	| 'unknown'

/** One tool call on a thread. `start` is the tool_use record time, `end` the tool_result time. */
export interface ToolCall {
	thread: number //        index into SessionFact.threads
	tool: string //          tool name, or `mcp:<server>` for MCP tools
	start: EpochMs
	end: EpochMs | null //   null when no result was recorded
	/** Bash only: program key from `extractBashProgramKey`. */
	program?: string
	/** Bash only: up to two subcommand words for gh, git, orca, codex, npm, bun, and pnpm (`pr checks`). */
	sub?: string
	/** Bash only: the largest `sleep N` or `timeout N` in the command, in seconds. */
	sleepSec?: number
	/** Bash only: the `-m` or `--model` value of a `codex` or `claude` call. */
	cliModel?: string
	background?: boolean
	/** Codex: the call drives a browser (Playwright or CDP code, `orca browser`, a browser or computer-use MCP server). */
	browser?: boolean
	/** Codex: which signal marked the call as browser driving (`playwright`, `cdp`, `orca_browser`, `agent_browser`, `mcp:<server>`). */
	browserVia?: string
	/** Agent tool only. */
	subagentType?: string
	subagentModel?: string
	resultChars: number
	isError: boolean
}

/**
 * The main thread's time, split into slices that do not overlap.
 * `tool` wins over `model`, and `model` wins over `wait_input`.
 */
export type SliceState = 'model' | 'tool' | 'wait_input'

export interface TimelineSlice {
	state: SliceState
	start: EpochMs
	end: EpochMs
	/** `tool` slices: index into SessionFact.toolCalls of the call that ends last. */
	call?: number
	/** `wait_input` slices: what ended the wait. */
	wokenBy?: WakeSource
	/** `wait_input` slices: the matched wake rule (`peer`, `auto_continuation`, `stop_hook`, `orca_inbox`, ...). */
	wakeDetail?: string
	/** `model` slices: the model that answered. */
	model?: string
}

export interface ThreadFact {
	threadId: string
	kind: 'main' | 'subagent' | 'workflow'
	agentType: string | null
	parentToolUseId: string | null
	startedAt: EpochMs
	endedAt: EpochMs
	models: ModelUsage[]
	requests: number
	firstPromptTokens: number
	maxPromptTokens: number
	compactions: number
	cacheBreaks: number
	cacheWasteUsd: number
	/** Requests in this thread that replay history already counted in an earlier thread. Not in `requests` or cost. */
	replayRequests?: number
}

/** One model call, kept so the report can assign cost to a time slice or phase. */
export interface RequestPoint {
	at: EpochMs
	thread: number
	model: string
	costUsd: number | null
	promptTokens: number
	cacheReadTokens: number
	outputTokens: number
	skill: string | null
}

export interface SkillUse {
	name: string
	at: EpochMs
	thread: number
}

export interface CompactionEvent {
	at: EpochMs
	thread: number
	trigger: string | null
	preTokens: number | null
	postTokens: number | null
}

export interface CacheBreakPoint {
	at: EpochMs
	thread: number
	cause: string
	kind: 'partial' | 'full'
	gapMs: number
	rewriteTokens: number
	wasteUsd: number | null
}

export interface ErrorEvent {
	at: EpochMs
	thread: number
	/** `api_error`, `rate_limit_429`, `overloaded_529`, `quota_rejected`, `tool_error`, `interrupted`. */
	kind: string
	/** `quota_rejected` only: when the provider says the limit resets. */
	resetsAtMs?: EpochMs
}

export interface OrcaJoin {
	taskIds: string[]
	dispatchIds: string[]
	orcaSessionId: string | null
	/** `bot_chat` for a bot's own chat, `worker` for a dispatched session, `plain` otherwise. */
	role: 'bot_chat' | 'worker' | 'plain'
	bot: string | null
}

/** One plan-window reading per rollout: `windowMinutes` is 300 (5h) or 10080 (weekly). Percentages are integers. */
export interface CodexWindowBurn {
	windowMinutes: number
	/** `used_percent` on the session's first and last `token_count` that carried the window. */
	startPct: number
	endPct: number
	/** Share of the window this session's requests added, taken from `used_percent` steps in time order across all collected sessions. */
	attributedPct?: number
	/** `resets_at` of the window on the session's last reading. */
	resetsAt?: EpochMs
}

export interface CodexLimitHit {
	at: EpochMs
	/** Reset time named in the usage-limit message, or the last known `resets_at` of a window that reached 100%. */
	resetsAt: EpochMs | null
	source: 'error' | 'used_percent'
}

export interface CodexSessionFacts {
	originator: string | null
	/** `exec`, `cli`, `vscode`, or `subagent`. */
	source: string | null
	/** `thread_source`: `user`, `subagent`, `guardian_review`, `automation`, ... */
	threadSource: string | null
	/** Provider session id of the thread that spawned this one. */
	parentSessionId: string | null
	/** A `codex exec` run: a single turn started from the command line. */
	oneShot: boolean
	kind: 'review' | 'browser_qa' | 'implementation' | 'other'
	planType: string | null
	windowBurn: CodexWindowBurn[]
	hitLimit: boolean
	limitHits: CodexLimitHit[]
	/** Line numbers that failed to parse. Never the error text. */
	badLines: number[]
}

export interface SessionFact {
	provider: Provider
	sessionId: string
	file: string
	cwd: string | null
	/** Repo name from `resolveProject`, `bot:<name>` for a bot home, or `other`. */
	project: string
	worktree: string | null
	branch: string | null
	startedAt: EpochMs
	endedAt: EpochMs
	orca: OrcaJoin
	/** Chars of the first user record: the dispatch spec for a worker. */
	firstUserChars: number
	/** Skills in the session's first skill listing, or null when none was recorded. */
	catalogSkills: number | null
	threads: ThreadFact[]
	requests: RequestPoint[]
	toolCalls: ToolCall[]
	timeline: TimelineSlice[]
	skills: SkillUse[]
	compactions: CompactionEvent[]
	cacheBreaks: CacheBreakPoint[]
	errors: ErrorEvent[]
	/** Codex sessions only. */
	codex?: CodexSessionFacts
	/** Claude entrypoint of the first record: `cli`, `orca`, `claude-desktop`, `sdk-cli`, ... */
	entrypoint?: string | null
	/** Claude: wake class of the session's first prompt (the first wake has no wait slice, so it is not in the timeline). */
	startedBy?: WakeSource
	/** Worker sessions: size and shape of the dispatch spec (text after the `=== TASK ===` marker). Feature names only. */
	spec?: { chars: number; headings: number; features: string[] }
}

export interface SessionsFile {
	provider: Provider
	collectedAt: EpochMs
	since: EpochMs
	sessions: SessionFact[]
}

// ---------- GitHub ----------

export interface PrCommit {
	sha: string
	authoredAt: EpochMs
	committedAt: EpochMs
	/** Push time when the timeline exposes it, else the committer date. */
	pushedAt: EpochMs
	/** Where `pushedAt` came from, strongest first. */
	pushedSource?: 'force_push' | 'check_suite' | 'same_push' | 'committer_date'
}

export interface PrCheck {
	name: string
	headSha: string
	startedAt: EpochMs | null
	completedAt: EpochMs | null
	conclusion: string | null
	/** True for a review bot's status (CodeRabbit), false for CI jobs. */
	isReviewBot: boolean
	/** App slug of the check suite (`github-actions`, `coderabbitai`); absent for a commit status. */
	app?: string
	/** Review bots only: the result class read from the check's title, summary or status description. The text itself is never stored. */
	result?: 'finished' | 'paused' | 'skipped' | 'rate_limited' | 'other'
	/** Wait a rate-limit result names, in seconds. */
	rateLimitWaitSec?: number
}

export interface PrReview {
	author: string
	isBot: boolean
	state: string
	submittedAt: EpochMs
	commitSha: string | null
	inlineComments: number
}

export interface PrComment {
	author: string
	isBot: boolean
	at: EpochMs
	/** `review_summary`, `rate_limited`, `review_skipped`, `review_in_progress`, `command` (an `@bot` request), `review_failed`, `verify` (CodeRabbit Verify), `bot_reply` (a bot's answer to a command), `review_body` (a non-empty review submission body), or `other`. */
	kind: string
	chars: number
	/** Last in-place edit. GitHub edits a bot comment as its review progresses, so this is when the summary was final. */
	editedAt?: EpochMs
	/** `rate_limited` only: the wait the notice names, in seconds. */
	rateLimitWaitSec?: number
	/** `review_skipped` only: `paused`, `draft`, `no_reviewable_changes`, `disabled`, or `other`. */
	reason?: string
}

export interface PrFact {
	repo: string
	number: number
	branch: string
	baseBranch: string
	state: 'open' | 'merged' | 'closed'
	createdAt: EpochMs
	mergedAt: EpochMs | null
	closedAt: EpochMs | null
	mergedBy: string | null
	additions: number
	deletions: number
	changedFiles: number
	commits: PrCommit[]
	checks: PrCheck[]
	reviews: PrReview[]
	comments: PrComment[]
	reviewThreads: { total: number; resolved: number }
	forcePushes: EpochMs[]
	/** True when a commit has more check suites, or a suite more check runs, than one page holds; those checks are not collected. */
	incompleteChecks?: boolean
}

export interface GithubFile {
	collectedAt: EpochMs
	since: EpochMs
	prs: PrFact[]
}

// ---------- Orca ----------

export interface ItemEvent {
	id: string
	at: EpochMs
	/** `made`, `status`, `owner_reply`, `owner_status`, `bot_note`, `question`, `linked`, `wait_set`, or `other`. */
	kind: string
	from?: string
	to?: string
	/** `linked` events: `dispatch:<id>` or `pr:<repo>#<n>`. */
	ref?: string
	chars: number
	/** `bot`, `owner`, or `orca` (Orca itself, for example a move to `waiting` after a worker ends). */
	actor?: string
	/** `owner_reply` events: id of the `question` event this reply answers. */
	answers?: string
	/** `owner_status` events: why the owner's move happened (`answer` when a reply moved it). */
	cause?: string
}

export interface ItemFact {
	number: number
	uid: string
	bot: string
	project: string
	status: string
	chatId: string | null
	createdAt: EpochMs
	events: ItemEvent[]
	dispatchIds: string[]
	prs: { repo: string; number: number }[]
}

export interface DispatchFact {
	id: string
	taskId: string
	status: string
	failures: number
	retryOf: string | null
	originRef: string | null
	workerOrcaSessionId: string | null
	coordinatorOrcaSessionId: string | null
	/** `claude`, `codex`, `antigravity`, or null when the journal does not say. */
	agent: string | null
	model: string | null
	createdAt: EpochMs
	settledAt: EpochMs | null
	/** Chars of the dispatch spec, when a source exposes its length. */
	specChars: number | null
	/** `dispatched_at`: when the worker was launched. Null for a dispatch that never started. */
	startedAt?: EpochMs | null
	/** Worker lifecycle state from `worker_dispatches` (`succeeded`, `failed`, `stopped`, `ready`). Null for pruned rows. */
	workerState?: string | null
	/** Repo name the worker's worktree belongs to. Null when the source row is gone. */
	repo?: string | null
	/** Earliest `worker_done` message about this dispatch. */
	workerDoneAt?: EpochMs | null
	/** `live` when `orchestration.db` still has the row, `journal` when only the journal does. */
	source?: 'live' | 'journal'
}

export interface OrcaMessage {
	at: EpochMs
	/** `ask`, `reply`, `escalation`, `worker_done`, `status`, `decision_gate`, or the raw type. */
	type: string
	fromOrcaSessionId: string | null
	toOrcaSessionId: string | null
	taskId: string | null
	dispatchId: string | null
	chars: number
	id?: string
	/** `thread_id` as stored: an `ask` carries its own id, a `reply` the id of the `ask` it answers. */
	threadId?: string | null
	deliveredAt?: EpochMs | null
	/** Endpoint class of each side: `session`, `dispatch`, `run`, `system`, `structured`, `terminal`, or `other`. */
	fromKind?: string
	toKind?: string
	/** `worker_done`: the worker's outcome. `escalation`: the failure kind or stop reason. */
	outcome?: string | null
}

export interface OrcaCoverage {
	oldestItemEventAt: EpochMs | null
	oldestDispatchLiveAt: EpochMs | null
	oldestDispatchJournalAt: EpochMs | null
	oldestMessageAt: EpochMs | null
	/** `orchestration_maintenance.pruned_at`: the last time Orca pruned `orchestration.db`. */
	prunedAt: EpochMs | null
	/** `removed_orchestration_work_coverage.recorded_since` and the rows it holds. */
	removedWorkSince: EpochMs | null
	removedWorkRows: number
	journalDispatchesNotLive: number
}

export interface OrcaWorktree {
	repo: string
	worktree: string
	branch: string | null
	lastActiveAt: number | null
	agents: { agent: string; orcaSessionId: string | null; state: string }[]
}

export interface OrcaFile {
	collectedAt: EpochMs
	since: EpochMs
	items: ItemFact[]
	dispatches: DispatchFact[]
	messages: OrcaMessage[]
	/** Orca session id to provider session id, from `agent-session-domain.db`. */
	sessionMap: { orcaSessionId: string; provider: string; providerSessionId: string }[]
	automations: {
		id: string
		/** `once`, `recurring`, or `removed` (linked to an item but gone from `orca automations list`). */
		kind: string
		createdAt: EpochMs | null
		firesAt: EpochMs | null
		/** Scheduled time and status of each recorded run. Absent when the run lookup failed. */
		runs?: { at: EpochMs; status: string }[]
	}[]
	worktrees?: OrcaWorktree[]
	coverage?: OrcaCoverage
}

// ---------- Report ----------

export const PHASES = [
	'planning',
	'arena',
	'implementation',
	'browser_qa',
	'handoff',
	'review_gpt',
	'coderabbit',
	'ci',
	'owner_wait',
	'retro_reflect',
	/** A session left open after its work ended: kept out of every process phase. */
	'idle',
	'other',
] as const

export type Phase = (typeof PHASES)[number]

/** Who or what a stretch of wall-clock time was waiting on. */
export const WAIT_OWNERS = [
	'owner', //        a human answer or approval
	'coordinator', //  an Orca message from the coordinating bot
	'worker', //       a coordinator waiting on its worker
	'ci',
	'coderabbit',
	'gpt_review', //   a `codex exec` run the session launched, of any kind; the phase comes from the run's kind
	'quota', //        a provider limit reset
	'scheduled', //    a timer with no named external cause
	'background_work', // a background task or subagent of the same session was running
	'idle_done', //    the session's work had ended and nothing woke it in the window, or a finished worker waited for a new dispatch
	'unknown',
] as const

export type WaitOwner = (typeof WAIT_OWNERS)[number]
