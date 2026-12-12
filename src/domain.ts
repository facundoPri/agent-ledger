export type Brand<T, B extends string> = T & { readonly __brand: B }
export type ThreadId = Brand<string, 'ThreadId'>
export type RequestId = Brand<string, 'RequestId'>
export type ModelId = Brand<string, 'ModelId'>
export type Provider = 'claude' | 'codex' | 'gemini' | 'opencode' | 'omp' | 'pi'
export type SourceProvider =
	| Provider
	| 'orca_journal'
	| 'orca_evidence'
	| 'orca_worktree'
	| 'git_trailer'

export type WorkRef = `ticket:${string}` | `pr:${string}` | `item:${string}`

export const EVIDENCE_SOURCES = [
	'orca_item_link',
	'dispatch_origin',
	'worktree_meta',
	'pr_link',
	'branch',
	'commit_trailer',
] as const

export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number]

/** FACT. A ranked link from a thread to a unit of work. */
export interface Evidence {
	readonly thread: ThreadId
	readonly fromSeq: number
	/** Inclusive upper request seq when this source explicitly transitions away mid-thread. */
	readonly untilSeq?: number | null
	readonly ref: WorkRef
	readonly source: EvidenceSource
}

export type MetricBasis = 'exact' | 'allocated' | 'estimated'
export type UsageTrust = 'exact' | 'partial'
export type ClaudeThreadClass = 'main' | 'subagent' | 'workflow'
export type WriteTier = '5m' | '1h'

/** Review bots counted when `github.reviewBots` is not in config.json. Lowercase logins without `[bot]`. */
export const DEFAULT_REVIEW_BOTS: readonly string[] = ['coderabbitai']

export const TIME_RANGE_PRESETS = ['7d', '30d', 'all'] as const
export type TimeRangePreset = (typeof TIME_RANGE_PRESETS)[number]
export type BoundedTimeRangePreset = Exclude<TimeRangePreset, 'all'>

/** Unparsed time range parameters crossing a CLI or protocol boundary. */
export interface TimeRangeInput {
	readonly since?: string | null
	readonly until?: string | null
}

/**
 * Validated inclusive time window `[sinceMs, untilMs]` in epoch milliseconds.
 * Discriminated by `kind` so illegal combinations (e.g. an all-history range with `explicitDays`)
 * cannot be represented. When both bounds are non-null, `sinceMs <= untilMs`.
 */
export type TimeRange =
	| {
			readonly kind: 'all'
			readonly preset: 'all'
			readonly sinceMs: null
			readonly untilMs: null
			readonly explicitDays: null
			readonly label: 'all'
	  }
	| {
			readonly kind: 'preset'
			readonly preset: BoundedTimeRangePreset
			readonly sinceMs: number
			readonly untilMs: null
			readonly explicitDays: 7 | 30
			readonly label: BoundedTimeRangePreset
	  }
	| {
			readonly kind: 'custom'
			readonly preset: 'custom'
			readonly sinceMs: number | null
			readonly untilMs: number | null
			readonly explicitDays: 7 | 30 | null
			readonly label: string
	  }

export const PREFIX_MUTATION_SIGNALS = [
	'deferred_tools_delta',
	'mcp_instructions_delta',
	'agent_listing_delta',
	'skill_listing',
] as const

export type PrefixMutationSignal = (typeof PREFIX_MUTATION_SIGNALS)[number]

export const ADDITION_KINDS = [
	'base',
	'user',
	'tool_result',
	'skill_body',
	'skill_catalog',
	'injected',
	'compaction_summary',
] as const

export type AdditionKind = (typeof ADDITION_KINDS)[number]

/** FACT. Non-content marker that a prefix-mutating attachment arrived before request `seq`. */
export interface PrefixMutationEvent {
	readonly thread: ThreadId
	readonly seq: number
	readonly signal: PrefixMutationSignal
}

/** FACT. Something that entered the thread's context before request `seq`. Lengths and names only, never content. */
export interface Addition {
	readonly thread: ThreadId
	readonly seq: number
	readonly kind: AdditionKind
	readonly name: string | null
	readonly key: string | null
	readonly toolUseId: string | null
	readonly chars: number
	readonly callChars: number
	readonly image: boolean
	readonly persisted: boolean
	readonly piped?: boolean
	readonly persistedBytes?: number | null
}

/** FACT. One skill entry parsed from a skill_listing attachment. Name and length only, never description text. */
export interface CatalogEntry {
	readonly name: string
	readonly chars: number
}

/** FACT. One distinct skill listing, shared by every thread that loaded it. */
export interface Catalog {
	readonly hash: string
	readonly entries: readonly CatalogEntry[]
}

export const SKILL_VIAS = ['tool', 'slash'] as const

export type SkillVia = (typeof SKILL_VIAS)[number]

/** FACT. One explicit Skill tool invocation captured from an assistant tool_use block. */
export interface SkillInvocation {
	readonly thread: ThreadId
	readonly seq: number
	readonly name: string
	readonly toolUseId: string | null
	/** v2. How the skill started: the Skill tool, or a slash command. Absent until an adapter sets it. */
	readonly via?: SkillVia
}

/** FACT. Per-file parser verification counts for skill_listing attachments vs attachment.names[]. */
export interface FileSkillCatalogStats {
	readonly listingsSeen: number
	readonly comparedListings: number
	readonly parsedEntries: number
	readonly expectedNames: number
	readonly comparedEntries: number
	readonly mismatchedListings: number
	readonly mismatchedEntries: number
}

/** FACT. Aggregate parser verification counts for skill_listing attachments vs attachment.names[]. */
export interface SkillCatalogStats extends FileSkillCatalogStats {
	readonly distinctCatalogs: number
}

/** FACT. Tracked source file state in the local cache database. */
export interface SourceFileRecord {
	readonly path: string
	readonly provider: SourceProvider
	readonly size: number
	readonly mtime: number
	readonly metaSize: number | null
	readonly metaMtime: number | null
	readonly revision?: string | null
	readonly parsedAt: number
	readonly catalogStats: FileSkillCatalogStats
}

export interface TokenCounts {
	readonly uncached: number
	readonly cacheRead: number
	readonly cacheWrite5m: number
	readonly cacheWrite1h: number
	readonly output: number
	readonly reasoning: number
}

export interface WindowSample {
	readonly provider: Provider
	readonly account: string
	readonly windowMinutes: 300 | 10080
	readonly at: number
	readonly usedPercent: number
	readonly resetsAt: number
	readonly source: WindowSampleSource
	/** v2. The rate limit this sample belongs to. Absent until an adapter sets it. The `limitId`, `planType` and `creditsJson` fields persist on `window_sample` rows only; a `Request.window` read back from the cache does not carry them. */
	readonly limitId?: string
	/** v2. The plan the account was on when the sample was taken. */
	readonly planType?: string
	/** v2. The credits block of the reading, as JSON text. */
	readonly creditsJson?: string
}

export type WindowSampleSource = 'codex_rollout' | 'statusline' | 'claude_json' | 'usage_api' | 'quota_rejected'

export interface ThreadParent {
	readonly thread: ThreadId
	readonly toolUseId: string
}

export const REPO_RESOLUTIONS = ['git', 'orca-path', 'none'] as const

/** Which step of the repo chain matched. `none` means the session ran outside any repo (Others). */
export type RepoResolution = (typeof REPO_RESOLUTIONS)[number]

export interface Thread {
	readonly id: ThreadId
	readonly provider: Provider
	readonly sessionId: string
	readonly parent: ThreadParent | null
	readonly agentType: string | null
	readonly source: string
	readonly startedAt: number
	readonly file: string
	/** v2. The repo the session ran in. Absent until the repo resolver sets it. */
	readonly repoKey?: string
	readonly repoResolution?: RepoResolution
	/** v2. The worktree the session ran in. */
	readonly worktree?: string
}

export interface Request {
	readonly id: RequestId
	readonly thread: ThreadId
	readonly seq: number
	readonly segment: number
	readonly at: number
	readonly model: ModelId
	readonly tokens: TokenCounts
	readonly usageTrust: UsageTrust
	readonly skill: string | null
	readonly branch: string | null
	readonly cwd: string | null
	readonly replayOf: RequestId | null
	readonly window: WindowSample | null
	readonly nonThinkingOutputChars?: number
	/** v2. Reasoning level recorded for this request, as the harness wrote it (`unknown` when it did not). */
	readonly effort?: string
	/** v2. Time spent thinking, in milliseconds. */
	readonly thinkingMs?: number
}

export interface CostStateObservation {
	readonly model: ModelId
	readonly at: number
	readonly tokens: TokenCounts
	readonly costUsd: number
	readonly hasWriteSplit: boolean
	readonly webSearchRequests: number
}

export type DispatchJoin = 'exact' | 'preamble'

export interface Dispatch {
	readonly id: string
	readonly task: string
	readonly run: string | null
	readonly status: string
	readonly failures: number
	readonly retryOf: string | null
	readonly originRef: string | null
	readonly worker: ThreadId | null
	readonly coordinator: ThreadId | null
	readonly join: DispatchJoin
	readonly firstSeen: number
	readonly lastSeen: number
}

export interface ProviderSessionRef {
	readonly provider: string
	readonly sessionId: string | null
	readonly threadId: string | null
}

export interface ParseErrorRecord {
	readonly file: string
	readonly line: number
	readonly errorName: string
}

export interface DispatchJournalPayload {
	readonly kind: 'dispatch'
	readonly id: string
	readonly task_id: string
	readonly run_id: string | null
	readonly status: string
	readonly failure_count: number
	readonly retry_of_dispatch_id: string | null
	readonly creator_dispatch_id: string | null
	readonly follow_up_of_dispatch_id: string | null
	readonly origin_ref: string | null
	readonly assignee_orca_session_id: string | null
	readonly creator_orca_session_id: string | null
	readonly coordinator_orca_session_id: string | null
	readonly depth: number
	readonly created_at: string
	readonly dispatched_at: string | null
	readonly completed_at: string | null
	readonly last_heartbeat_at: string | null
	readonly worker_session: ProviderSessionRef | null
	readonly creator_session: ProviderSessionRef | null
	readonly coordinator_session: ProviderSessionRef | null
}

export interface TaskJournalPayload {
	readonly kind: 'task'
	readonly id: string
	readonly parent_id: string | null
	readonly run_id: string | null
	readonly status: string
	readonly created_at: string
	readonly completed_at: string | null
}

export interface RunJournalPayload {
	readonly kind: 'run'
	readonly id: string
	readonly coordinator_orca_session_id: string | null
	readonly coordinator_session: ProviderSessionRef | null
	readonly created_at: string
	readonly updated_at: string | null
}

export interface ItemLinkJournalPayload {
	readonly kind: 'item_link'
	readonly id: string
	readonly item_uid: string | null
	readonly link_kind: string
	readonly ref: string
}

export interface BotWorkJournalPayload {
	readonly kind: 'bot_work'
	readonly id: string
	readonly bot_id: string
	readonly task_id: string
	readonly dispatch_id: string
	readonly created_at: number | string
	readonly closed_at: number | string | null
}

// P2: journal item events and messages
export interface ItemEventJournalPayload {
	readonly kind: 'item_event'
	readonly id: string
	readonly item_uid: string
	readonly at: number
	readonly event_kind: string
	readonly from: string | null
	readonly to: string | null
	readonly actor: string
	readonly chars: number
	readonly answers: string | null
	readonly cause: string | null
	readonly ref: string | null
}

export interface MessageJournalPayload {
	readonly kind: 'message'
	readonly id: string
	readonly message_type: string
	readonly at: number
	readonly delivered_at: number | null
	readonly from: string | null
	readonly to: string | null
	readonly from_kind: string
	readonly to_kind: string
	readonly task_id: string | null
	readonly dispatch_id: string | null
	readonly thread_id: string | null
	readonly chars: number
	readonly outcome: string | null
}

export interface ItemEvent {
	readonly id: string
	readonly itemUid: string
	readonly at: number
	readonly kind: string
	readonly from: string | null
	readonly to: string | null
	readonly actor: string
	readonly chars: number
	readonly answers: string | null
	readonly cause: string | null
	readonly ref: string | null
	readonly firstSeen: number
}

export interface OrcaMessage {
	readonly id: string
	readonly type: string
	readonly at: number
	readonly deliveredAt: number | null
	readonly from: string | null
	readonly to: string | null
	readonly fromKind: string
	readonly toKind: string
	readonly taskId: string | null
	readonly dispatchId: string | null
	readonly threadId: string | null
	readonly chars: number
	readonly outcome: string | null
	readonly firstSeen: number
}
// end P2

export type OrcaJournalPayload =
	| DispatchJournalPayload
	| TaskJournalPayload
	| RunJournalPayload
	| ItemLinkJournalPayload
	| BotWorkJournalPayload
	| ItemEventJournalPayload
	| MessageJournalPayload

export type OrcaJournalKind = OrcaJournalPayload['kind']

export type OrcaJournalEntry = OrcaJournalPayload & {
	readonly hash: string
	readonly observed_at: number
}

export const JOURNAL_ENVELOPE_KEYS = ['kind', 'id', 'hash', 'observed_at'] as const

export const PROVIDER_SESSION_KEYS = ['provider', 'sessionId', 'threadId'] as const

type PayloadFieldKey<K extends OrcaJournalKind> = Exclude<
	keyof Extract<OrcaJournalPayload, { readonly kind: K }>,
	'kind' | 'id'
>

export const JOURNAL_PAYLOAD_KEYS = {
	dispatch: [
		'task_id',
		'run_id',
		'status',
		'failure_count',
		'retry_of_dispatch_id',
		'creator_dispatch_id',
		'follow_up_of_dispatch_id',
		'origin_ref',
		'assignee_orca_session_id',
		'creator_orca_session_id',
		'coordinator_orca_session_id',
		'depth',
		'created_at',
		'dispatched_at',
		'completed_at',
		'last_heartbeat_at',
		'worker_session',
		'creator_session',
		'coordinator_session',
	],
	task: ['parent_id', 'run_id', 'status', 'created_at', 'completed_at'],
	run: ['coordinator_orca_session_id', 'coordinator_session', 'created_at', 'updated_at'],
	item_link: ['item_uid', 'link_kind', 'ref'],
	bot_work: ['bot_id', 'task_id', 'dispatch_id', 'created_at', 'closed_at'],
	item_event: ['item_uid', 'at', 'event_kind', 'from', 'to', 'actor', 'chars', 'answers', 'cause', 'ref'],
	message: [
		'message_type',
		'at',
		'delivered_at',
		'from',
		'to',
		'from_kind',
		'to_kind',
		'task_id',
		'dispatch_id',
		'thread_id',
		'chars',
		'outcome',
	],
} as const satisfies { readonly [K in OrcaJournalKind]: readonly PayloadFieldKey<K>[] }

type AssertPayloadKeysExact<T extends { readonly [K in OrcaJournalKind]: readonly string[] }> = {
	[K in OrcaJournalKind]: Exclude<PayloadFieldKey<K>, T[K][number]> extends never
		? Exclude<T[K][number], PayloadFieldKey<K>> extends never
			? true
			: never
		: never
}

type RequireExactKeys<T extends Record<OrcaJournalKind, true>> = T
export type JournalPayloadKeysExactCheck = RequireExactKeys<
	AssertPayloadKeysExact<typeof JOURNAL_PAYLOAD_KEYS>
>

export const WORKER_CLASSES = ['implementation', 'arena', 'retro'] as const
export type WorkerClass = (typeof WORKER_CLASSES)[number]

export interface SpecClausePattern {
	readonly source: string
	readonly flags: string
}

/** One clause a worker spec can carry. `classes` lists the worker classes that require it. */
export interface SpecClause {
	readonly id: string
	readonly patterns: readonly SpecClausePattern[]
	readonly classes: readonly WorkerClass[]
	readonly why: string
}

/** Clause ids only: a lint result never holds spec text. */
export interface SpecLintResult {
	readonly workerClass: WorkerClass
	readonly required: readonly string[]
	readonly present: readonly string[]
	readonly missing: readonly string[]
	/** Clauses found in the spec that the class does not require. */
	readonly extra: readonly string[]
}

// P3: timeline facts for Claude threads. Lengths, names, and times only, never content.

export const WAKE_SOURCES = [
	'human',
	'dispatch',
	'orca_message',
	'task_notification',
	'scheduled',
	'system',
	'unknown',
] as const

export type WakeSource = (typeof WAKE_SOURCES)[number]

/** FACT. One tool call with a clock, paired from `tool_use` and `tool_result` by id. `end` is null for a torn pair. */
export interface ToolSpan {
	readonly thread: ThreadId
	readonly toolUseId: string
	readonly tool: string
	readonly program: string | null
	readonly sub: string | null
	readonly start: number
	readonly end: number | null
	readonly background: boolean
	readonly resultChars: number
	/** Characters of the serialized arguments, never the arguments. Absent when the harness does not expose them. */
	readonly inputChars?: number
	readonly isError: boolean
	readonly subagentType: string | null
	readonly subagentModel: string | null
	/** P7. Present and true when the call drives a browser or the desktop. Absent otherwise. */
	readonly browser?: boolean
	/** v2. Command class of a shell call (`git`, `test`, `browser`, ...). */
	readonly cls?: string
	/** v2. The tool name of an MCP call, without the server prefix. */
	readonly mcpTool?: string
	/** v2. True when the command chains calls with `&&`, `;` or `|`. */
	readonly chain?: boolean
	/** v2. Program, subcommand and flags of the call. Never arguments or paths. */
	readonly shape?: string
	/** v2. Who approved a call that waited for permission. */
	readonly permissionSource?: string
	/** v2. Milliseconds the call waited for that approval. */
	readonly permissionWaitMs?: number
}

/** FACT. The record that started a turn after a wait. `detail` names the classification rule. */
export interface Wake {
	readonly thread: ThreadId
	readonly at: number
	readonly source: WakeSource
	readonly detail: string
	/** The last timed record of the turn this Wake started (Codex `turn.end`). Null when the harness gives none. */
	readonly end: number | null
}

export interface CompactionEvent {
	readonly thread: ThreadId
	readonly at: number
	readonly trigger: string | null
	readonly preTokens: number | null
	readonly postTokens: number | null
}

export const ERROR_KINDS = [
	'quota_rejected',
	'rate_limit_429',
	'overloaded_529',
	'api_error',
	'tool_error',
	'interrupted',
] as const

export type ErrorKind = (typeof ERROR_KINDS)[number]

export interface ErrorEvent {
	readonly thread: ThreadId
	readonly at: number
	readonly kind: ErrorKind
	readonly resetsAtMs: number | null
}

/** All timeline facts of one thread, or of a corpus. */
export interface TimelineFacts {
	readonly toolSpans: readonly ToolSpan[]
	readonly wakes: readonly Wake[]
	readonly compactions: readonly CompactionEvent[]
	readonly errors: readonly ErrorEvent[]
	/** Records whose timestamp went backwards. Counted, never reordered. */
	readonly outOfOrder: number
}

export type SliceState = 'model' | 'tool' | 'wait_input'

/** DERIVED, never stored. Slices of one thread do not overlap. A `wait_input` slice names the Wake that ended it. */
export type Slice = {
	readonly thread: ThreadId
	readonly start: number
	readonly end: number
} & (
	| { readonly state: 'model' | 'tool'; readonly wake: null }
	| { readonly state: 'wait_input'; readonly wake: Wake }
)

// P7: Codex thread facts. Lengths, names, ids, classes, and times only, never message or tool text.

export type CodexFirstUserClass = 'dispatch' | 'orca_message' | 'human' | 'system'

/** FACT. What a Codex rollout says about the thread as a whole. One row per Codex thread. */
export interface CodexThreadFacts {
	readonly thread: ThreadId
	readonly originator: string | null
	readonly source: string | null
	readonly threadSource: string | null
	/** Set only for a subagent or guardian child. */
	readonly parentSessionId: string | null
	/** True for a `codex exec` run. */
	readonly oneShot: boolean
	readonly planType: string | null
	readonly cwd: string | null
	readonly branch: string | null
	readonly endedAt: number
	readonly firstUserChars: number
	readonly firstUserClass: CodexFirstUserClass | null
	readonly orcaSessionId: string | null
	readonly taskIds: readonly string[]
	readonly dispatchIds: readonly string[]
}

/** DERIVED, never stored. The shell call of another session that was running when a `codex exec` run started. */
export interface CodexLaunch {
	readonly run: ThreadId
	readonly launcher: ThreadId
	readonly toolUseId: string
	readonly via: 'codex_call' | 'same_cwd' | 'timing'
}
// end P7

// P4: one session is every thread that shares a session id: the main file, its subagents, and its workflow files.

export interface SessionFacts {
	readonly sessionId: string
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly timeline: TimelineFacts
	readonly skillInvocations: readonly SkillInvocation[]
	readonly prefixMutations: readonly PrefixMutationEvent[]
}

// P8: Antigravity facts. The transcript has no cwd or branch, so a session's project and branch come from the Orca join
// and carry the `estimated` basis. Ids, counts, and times only, never message, thinking, or tool text.

export const QUOTA_ATTACH_METHODS = ['id_on_line', 'id_nearby', 'id_in_file', 'time_overlap'] as const

export type QuotaAttachMethod = (typeof QUOTA_ATTACH_METHODS)[number]

/** FACT. What a transcript carries beyond the shared thread, request, and timeline rows. */
export interface AntigravityThreadFacts {
	readonly thread: ThreadId
	/** The workspace folder from `conversation_summaries.db`, or null when the summary row is missing. */
	readonly workspace: string | null
	readonly orcaSessionId: string | null
	readonly taskIds: readonly string[]
	readonly dispatchIds: readonly string[]
	/** Planner steps that carry token usage. */
	readonly plannerSteps: number
	/** Of those, the steps that name no model. */
	readonly plannerStepsWithoutModel: number
}

/** FACT. How a `quota_rejected` ErrorEvent found its session. `ord` is the event's position in the thread's errors. */
export interface QuotaAttachment {
	readonly thread: ThreadId
	readonly ord: number
	readonly method: QuotaAttachMethod
}

export interface AntigravityCorpus {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly timeline: TimelineFacts
	readonly facts: readonly AntigravityThreadFacts[]
	readonly quotaAttachments: readonly QuotaAttachment[]
}

// P5: sessions that wait right now. Names, counts, and times only, never content.

/** Who a session's open wait is for, as far as P2 and P3 facts can tell. P10 replaces `unknown` with the Wait owner. */
export type WaitingFor = 'owner' | 'coordinator' | 'unknown'

/** DERIVED, never stored. One main thread whose last Slice is an open `wait_input`. */
export interface WaitingRow {
	readonly thread: ThreadId
	readonly provider: Provider
	readonly sessionId: string
	readonly project: string | null
	readonly branch: string | null
	readonly waitingSince: number
	readonly minutes: number
	readonly lastRecordAt: number
	readonly waitingFor: WaitingFor
	/** Status of the linked item at `at`, or null with no linked item. */
	readonly itemStatus: string | null
	/** An unanswered `ask` to the coordinator exists. It never makes the row an owner wait. */
	readonly ask: boolean
	/** The last record is 24 hours old or more, and owner evidence keeps the row listed. */
	readonly stale: boolean
}

export interface WaitingNow {
	readonly at: number
	readonly rows: readonly WaitingRow[]
	/** Open waits dropped as `idle_done`: a finished worker, or no owner evidence after 24 hours. */
	readonly idleDone: number
}
// end P5

// ---- P9: GitHub PR facts ----

export type PullRequestState = 'open' | 'merged' | 'closed'

export type PushSource = 'force_push' | 'check_suite' | 'same_push' | 'committer_date'

export type BotResultClass = 'finished' | 'paused' | 'skipped' | 'rate_limited' | 'other'

export type PrCommentKind =
	| 'review_summary'
	| 'rate_limited'
	| 'review_skipped'
	| 'review_in_progress'
	| 'review_failed'
	| 'verify'
	| 'bot_reply'
	| 'command'
	| 'review_body'
	| 'other'

export type PrSkipReason = 'paused' | 'draft' | 'no_reviewable_changes' | 'disabled' | 'other'

/** FACT. Commits that share `pushedAt` were pushed together. */
export interface PullRequestCommit {
	readonly sha: string
	readonly authoredAt: number
	readonly committedAt: number
	readonly pushedAt: number
	readonly pushedSource: PushSource
}

/** FACT. A CI job or a review bot's status. The result text is reduced to `result` and never stored. */
export interface PullRequestCheck {
	readonly name: string
	readonly headSha: string
	readonly startedAt: number | null
	readonly completedAt: number | null
	readonly conclusion: string | null
	readonly isReviewBot: boolean
	readonly app: string | null
	readonly result: BotResultClass | null
	readonly rateLimitWaitSec: number | null
}

/** FACT. `author` is kept only for bots; a human reviewer is stored as `null`. */
export interface PullRequestReview {
	readonly author: string | null
	readonly isBot: boolean
	readonly state: string
	readonly submittedAt: number
	readonly commitSha: string | null
	readonly inlineComments: number
}

/** FACT. Kind and length only; the comment text is never stored. */
export interface PullRequestComment {
	readonly author: string | null
	readonly isBot: boolean
	readonly at: number
	readonly editedAt: number | null
	readonly kind: PrCommentKind
	readonly chars: number
	readonly rateLimitWaitSec: number | null
	readonly reason: PrSkipReason | null
}

/** FACT. One GitHub pull request. It has no title, body, or comment text. */
export interface PullRequest {
	readonly repo: string
	readonly number: number
	readonly branch: string
	readonly baseBranch: string
	readonly state: PullRequestState
	readonly createdAt: number
	readonly mergedAt: number | null
	readonly closedAt: number | null
	readonly additions: number
	readonly deletions: number
	readonly changedFiles: number
	readonly commits: readonly PullRequestCommit[]
	readonly checks: readonly PullRequestCheck[]
	readonly reviews: readonly PullRequestReview[]
	readonly comments: readonly PullRequestComment[]
	readonly reviewThreads: { readonly total: number; readonly resolved: number }
	readonly forcePushes: readonly number[]
	/** True when a commit has more check suites, or a suite more check runs, than one page holds. */
	readonly incompleteChecks: boolean
}

/** FACT. A PR that an Orca item links to by a `pr` item link. */
export interface PrItemLink {
	readonly repo: string
	readonly number: number
	readonly itemUid: string | null
}

/** Sync cursor of a cached PR: GitHub's `updatedAt` and the state when it was fetched. Not a fact. */
export interface CachedPrCursor {
	readonly updatedAt: number
	readonly state: PullRequestState
}

export interface FetchedPr {
	readonly pr: PullRequest
	/** GitHub's `updatedAt`, kept as a cursor and not as a fact. */
	readonly updatedAt: number
	/** When the detail request started. A later observation wins when two syncs write the same PR. */
	readonly observedAt: number
}
