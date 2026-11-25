import type {
	ErrorKind,
	MetricBasis,
	PrefixMutationEvent,
	Request,
	SessionFacts,
	SkillInvocation,
	Slice,
	Thread,
	ThreadId,
	TimelineFacts,
	TokenCounts,
	ToolSpan,
	WakeSource,
	WriteTier,
} from '../domain.ts'
import { analyzeCacheBreaks, type BreakCause, type BreakKind } from './breaks.ts'
import { priceRequest, type PriceSnapshot } from './cost.ts'
import { projectOf, type RepoRoot } from './project.ts'
import { buildSlices } from './slices.ts'

// P4: the view model of one session and the one-line rows of a session list. Pure: facts in, plain data out. Names,
// lengths, times, tokens, and cost only. It never holds message, tool input, or tool result text, and it names threads
// by lane number, because a thread id carries a local path.

export const TOP_TOOL_LIMIT = 10

export interface CostFigure {
	/** Sum of the priced requests, or null when none is priced. */
	readonly usd: number | null
	/** `exact` when every request is priced from the card, `estimated` when one is unpriced or has a derived price. */
	readonly basis: MetricBasis
	readonly pricedRequests: number
	readonly unpricedRequests: number
}

export type RequestWriteTier = WriteTier | 'mixed' | null

export interface SessionRequestRow {
	readonly lane: number
	readonly seq: number
	readonly at: number
	readonly model: string
	readonly tokens: TokenCounts
	readonly writeTier: RequestWriteTier
	readonly costUsd: number | null
}

export interface LaneRow {
	readonly lane: number
	readonly threadClass: string
	readonly agentType: string | null
	readonly parentLane: number | null
	readonly requests: number
	readonly costUsd: number
}

export interface SubagentNode {
	readonly lane: number
	readonly threadClass: string
	readonly agentType: string | null
	/** The `Agent` tool span that started this thread, when the parent thread holds it. */
	readonly foldedUnder: { readonly toolUseId: string; readonly start: number; readonly end: number | null } | null
	readonly requests: number
	readonly ownCostUsd: number
	readonly rolledRequests: number
	readonly rolledCostUsd: number
	readonly children: readonly SubagentNode[]
}

export interface SliceRow {
	readonly lane: number
	readonly state: Slice['state']
	readonly start: number
	readonly end: number
	readonly wake: { readonly source: WakeSource; readonly detail: string } | null
}

export type TimelineRun =
	| {
			readonly kind: 'active'
			readonly lane: number
			readonly start: number
			readonly end: number
			readonly modelMs: number
			readonly toolMs: number
			readonly toolCalls: number
	  }
	| {
			readonly kind: 'wait'
			readonly lane: number
			readonly start: number
			readonly end: number
			readonly wake: { readonly source: WakeSource; readonly detail: string }
	  }

export interface WaitRow {
	readonly lane: number
	readonly start: number
	readonly end: number
	readonly durationMs: number
	readonly wakeSource: WakeSource
	readonly wakeDetail: string
}

export interface ToolRow {
	readonly lane: number
	readonly tool: string
	readonly program: string | null
	readonly sub: string | null
	readonly start: number
	readonly durationMs: number
	readonly isError: boolean
	readonly background: boolean
}

export interface SkillRow {
	readonly name: string
	readonly invocations: number
	readonly firstAt: number | null
}

export interface CacheBreakRow {
	readonly lane: number
	readonly at: number
	readonly kind: BreakKind
	readonly cause: BreakCause
	readonly rewriteTokens: number
	readonly wasteUsd: number | null
	readonly wasteBasis: MetricBasis
}

export interface SessionViewModel {
	readonly sessionId: string
	readonly project: string
	readonly worktree: string | null
	readonly firstAt: number | null
	readonly lastAt: number | null
	readonly requests: number
	readonly replays: number
	readonly tokens: TokenCounts
	readonly tokensBasis: MetricBasis
	readonly cost: CostFigure
	readonly activeMs: number
	readonly waitMs: number
	readonly lanes: readonly LaneRow[]
	readonly subagents: readonly SubagentNode[]
	readonly slices: readonly SliceRow[]
	readonly runs: readonly TimelineRun[]
	readonly waits: readonly WaitRow[]
	readonly topTools: readonly ToolRow[]
	readonly skills: readonly SkillRow[]
	readonly compactions: readonly {
		readonly lane: number
		readonly at: number
		readonly trigger: string | null
		readonly preTokens: number | null
		readonly postTokens: number | null
	}[]
	readonly cacheBreaks: readonly CacheBreakRow[]
	readonly errors: readonly { readonly kind: ErrorKind; readonly count: number }[]
	readonly requestRows: readonly SessionRequestRow[]
}

const ZERO_TOKENS: TokenCounts = { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0 }

function addTokens(total: TokenCounts, add: TokenCounts): TokenCounts {
	return {
		uncached: total.uncached + add.uncached,
		cacheRead: total.cacheRead + add.cacheRead,
		cacheWrite5m: total.cacheWrite5m + add.cacheWrite5m,
		cacheWrite1h: total.cacheWrite1h + add.cacheWrite1h,
		output: total.output + add.output,
		reasoning: total.reasoning + add.reasoning,
	}
}

export function writeTierOf(tokens: TokenCounts): RequestWriteTier {
	if (tokens.cacheWrite5m > 0 && tokens.cacheWrite1h > 0) return 'mixed'
	if (tokens.cacheWrite1h > 0) return '1h'
	if (tokens.cacheWrite5m > 0) return '5m'
	return null
}

/** Prices the requests that are not replays, the same rule `summary` uses. */
export function costOf(requests: readonly Request[], snapshots: readonly PriceSnapshot[]): CostFigure {
	let usd = 0
	let priced = 0
	let unpriced = 0
	let derived = 0
	for (const request of requests) {
		if (request.replayOf !== null) continue
		const result = priceRequest(snapshots, request)
		if (result.kind === 'unpriced') {
			unpriced += 1
			continue
		}
		priced += 1
		usd += result.costUsd
		if (result.usedDerivedPrice) derived += 1
	}
	return {
		usd: priced > 0 ? usd : null,
		basis: unpriced === 0 && derived === 0 ? 'exact' : 'estimated',
		pricedRequests: priced,
		unpricedRequests: unpriced,
	}
}

// ---------- Grouping ----------

export interface SessionCorpus {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly timeline: TimelineFacts
	readonly skillInvocations: readonly SkillInvocation[]
	readonly prefixMutations: readonly PrefixMutationEvent[]
}

export function groupSessions(corpus: SessionCorpus): SessionFacts[] {
	const sessionOf = new Map<ThreadId, string>()
	const sessions = new Map<
		string,
		{
			threads: Thread[]
			requests: Request[]
			toolSpans: ToolSpan[]
			wakes: TimelineFacts['wakes'][number][]
			compactions: TimelineFacts['compactions'][number][]
			errors: TimelineFacts['errors'][number][]
			skillInvocations: SkillInvocation[]
			prefixMutations: PrefixMutationEvent[]
		}
	>()
	for (const thread of corpus.threads) {
		sessionOf.set(thread.id, thread.sessionId)
		let bucket = sessions.get(thread.sessionId)
		if (bucket === undefined) {
			bucket = { threads: [], requests: [], toolSpans: [], wakes: [], compactions: [], errors: [], skillInvocations: [], prefixMutations: [] }
			sessions.set(thread.sessionId, bucket)
		}
		bucket.threads.push(thread)
	}
	const bucketOf = (thread: ThreadId) => {
		const id = sessionOf.get(thread)
		return id === undefined ? undefined : sessions.get(id)
	}
	for (const item of corpus.requests) bucketOf(item.thread)?.requests.push(item)
	for (const item of corpus.timeline.toolSpans) bucketOf(item.thread)?.toolSpans.push(item)
	for (const item of corpus.timeline.wakes) bucketOf(item.thread)?.wakes.push(item)
	for (const item of corpus.timeline.compactions) bucketOf(item.thread)?.compactions.push(item)
	for (const item of corpus.timeline.errors) bucketOf(item.thread)?.errors.push(item)
	for (const item of corpus.skillInvocations) bucketOf(item.thread)?.skillInvocations.push(item)
	for (const item of corpus.prefixMutations) bucketOf(item.thread)?.prefixMutations.push(item)

	return [...sessions.entries()].map(([sessionId, bucket]) => ({
		sessionId,
		threads: bucket.threads,
		requests: bucket.requests,
		timeline: {
			toolSpans: bucket.toolSpans,
			wakes: bucket.wakes,
			compactions: bucket.compactions,
			errors: bucket.errors,
			outOfOrder: 0,
		},
		skillInvocations: bucket.skillInvocations,
		prefixMutations: bucket.prefixMutations,
	}))
}

// ---------- Shared pieces ----------

function mainThreadsFirst(threads: readonly Thread[]): Thread[] {
	return [...threads].sort((a, b) => Number(b.source === 'main') - Number(a.source === 'main') || a.startedAt - b.startedAt || a.id.localeCompare(b.id))
}

function sessionCwd(facts: SessionFacts): string | null {
	for (const thread of mainThreadsFirst(facts.threads)) {
		const first = facts.requests
			.filter((request) => request.thread === thread.id && request.cwd !== null)
			.sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
		if (first !== undefined) return first.cwd
	}
	return null
}

function activeAndWaitMs(slices: readonly Slice[], sinceMs: number | null = null, untilMs: number | null = null): { activeMs: number; waitMs: number } {
	let activeMs = 0
	let waitMs = 0
	for (const slice of slices) {
		const length = Math.min(slice.end, untilMs ?? Number.POSITIVE_INFINITY) - Math.max(slice.start, sinceMs ?? Number.NEGATIVE_INFINITY)
		if (length <= 0) continue
		if (slice.state === 'wait_input') waitMs += length
		else activeMs += length
	}
	return { activeMs, waitMs }
}

function requestTimes(requests: readonly Request[]): { firstAt: number | null; lastAt: number | null } {
	let firstAt: number | null = null
	let lastAt: number | null = null
	for (const request of requests) {
		if (request.at <= 0) continue
		if (firstAt === null || request.at < firstAt) firstAt = request.at
		if (lastAt === null || request.at > lastAt) lastAt = request.at
	}
	return { firstAt, lastAt }
}

// ---------- Session list ----------

export interface SessionRow {
	readonly sessionId: string
	readonly project: string
	readonly firstAt: number | null
	readonly lastAt: number | null
	readonly threads: number
	readonly subagentThreads: number
	readonly requests: number
	readonly cost: CostFigure
	readonly activeMs: number
	readonly waitMs: number
}

export interface SessionListRange {
	readonly contains: (atMs: number) => boolean
	readonly sinceMs: number | null
	readonly untilMs: number | null
}

/** One row for a session that has a request in the range, counted over the requests in the range. Null otherwise. */
export function buildSessionRow(
	facts: SessionFacts,
	snapshots: readonly PriceSnapshot[],
	roots: readonly RepoRoot[],
	range: SessionListRange,
): { row: SessionRow; requests: readonly Request[] } | null {
	const inRange = facts.requests.filter((request) => range.contains(request.at))
	if (inRange.length === 0) return null
	const { firstAt, lastAt } = requestTimes(inRange)
	const slices = buildSlices(facts.requests, facts.timeline.toolSpans, facts.timeline.wakes)
	const { activeMs, waitMs } = activeAndWaitMs(slices, range.sinceMs, range.untilMs)
	const threadsInRange = new Set(inRange.map((request) => request.thread))
	return {
		row: {
			sessionId: facts.sessionId,
			project: projectOf(sessionCwd(facts), roots).project,
			firstAt,
			lastAt,
			threads: threadsInRange.size,
			subagentThreads: facts.threads.filter((thread) => thread.source !== 'main' && threadsInRange.has(thread.id)).length,
			requests: inRange.filter((request) => request.replayOf === null).length,
			cost: costOf(inRange, snapshots),
			activeMs,
			waitMs,
		},
		requests: inRange,
	}
}

// ---------- One session ----------

function foldSubagents(
	threads: readonly Thread[],
	laneOf: ReadonlyMap<ThreadId, number>,
	own: ReadonlyMap<ThreadId, { requests: number; costUsd: number }>,
	spans: readonly ToolSpan[],
): SubagentNode[] {
	// A subagent file names the main thread as its parent even when another subagent started it, so the `Agent` span is
	// found by its tool use id across the whole session and the thread nests under the thread that holds that span.
	const spanByUse = new Map<string, ToolSpan>()
	for (const span of spans) spanByUse.set(span.toolUseId, span)
	const holderOf = (thread: Thread): ThreadId | undefined => {
		const span = thread.parent === null ? undefined : spanByUse.get(thread.parent.toolUseId)
		return span !== undefined && span.thread !== thread.id ? span.thread : thread.parent?.thread
	}

	const childrenOf = new Map<ThreadId, Thread[]>()
	const roots: Thread[] = []
	const known = new Set(threads.map((thread) => thread.id))
	for (const thread of threads) {
		const parent = holderOf(thread)
		if (parent === undefined || !known.has(parent) || parent === thread.id) {
			roots.push(thread)
			continue
		}
		const list = childrenOf.get(parent)
		if (list === undefined) childrenOf.set(parent, [thread])
		else list.push(thread)
	}

	const build = (thread: Thread, seen: ReadonlySet<ThreadId>): SubagentNode => {
		const ownFacts = own.get(thread.id) ?? { requests: 0, costUsd: 0 }
		const span = thread.parent === null ? undefined : spanByUse.get(thread.parent.toolUseId)
		const next = new Set(seen).add(thread.id)
		const children = (childrenOf.get(thread.id) ?? [])
			.filter((child) => !next.has(child.id))
			.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
			.map((child) => build(child, next))
		return {
			lane: laneOf.get(thread.id) ?? -1,
			threadClass: thread.source,
			agentType: thread.agentType,
			foldedUnder: span === undefined || thread.parent === null ? null : { toolUseId: thread.parent.toolUseId, start: span.start, end: span.end },
			requests: ownFacts.requests,
			ownCostUsd: ownFacts.costUsd,
			rolledRequests: ownFacts.requests + children.reduce((sum, child) => sum + child.rolledRequests, 0),
			rolledCostUsd: ownFacts.costUsd + children.reduce((sum, child) => sum + child.rolledCostUsd, 0),
			children,
		}
	}
	return roots.sort((a, b) => Number(b.source === 'main') - Number(a.source === 'main') || a.startedAt - b.startedAt || a.id.localeCompare(b.id)).map((root) => build(root, new Set()))
}

function runsOf(unsorted: readonly Slice[], laneOf: ReadonlyMap<ThreadId, number>, spans: readonly ToolSpan[]): TimelineRun[] {
	const runs: TimelineRun[] = []
	const lastActive = new Map<number, number>()
	const slices = [...unsorted].sort((a, b) => a.start - b.start || (laneOf.get(a.thread) ?? 0) - (laneOf.get(b.thread) ?? 0))
	for (const slice of slices) {
		const lane = laneOf.get(slice.thread) ?? -1
		if (slice.state === 'wait_input') {
			runs.push({ kind: 'wait', lane, start: slice.start, end: slice.end, wake: { source: slice.wake.source, detail: slice.wake.detail } })
			continue
		}
		const length = slice.end - slice.start
		const lastIndex = lastActive.get(lane)
		const last = lastIndex === undefined ? undefined : runs[lastIndex]
		if (last !== undefined && last.kind === 'active' && last.end === slice.start) {
			runs[lastIndex!] = {
				...last,
				end: slice.end,
				modelMs: last.modelMs + (slice.state === 'model' ? length : 0),
				toolMs: last.toolMs + (slice.state === 'tool' ? length : 0),
			}
		} else {
			lastActive.set(lane, runs.length)
			runs.push({
				kind: 'active',
				lane,
				start: slice.start,
				end: slice.end,
				modelMs: slice.state === 'model' ? length : 0,
				toolMs: slice.state === 'tool' ? length : 0,
				toolCalls: 0,
			})
		}
	}
	return runs.map((run) =>
		run.kind === 'active'
			? { ...run, toolCalls: spans.filter((span) => (laneOf.get(span.thread) ?? -1) === run.lane && span.start >= run.start && span.start < run.end).length }
			: run,
	)
}

export function buildSessionView(
	facts: SessionFacts,
	snapshots: readonly PriceSnapshot[],
	roots: readonly RepoRoot[] = [],
): SessionViewModel {
	const ordered = mainThreadsFirst(facts.threads)
	const laneOf = new Map<ThreadId, number>(ordered.map((thread, index) => [thread.id, index]))
	const laneNumber = (thread: ThreadId): number => laneOf.get(thread) ?? -1

	const own = new Map<ThreadId, { requests: number; costUsd: number }>()
	const requestRows: SessionRequestRow[] = []
	let tokens = ZERO_TOKENS
	let replays = 0
	for (const request of facts.requests) {
		if (request.replayOf !== null) {
			replays += 1
			continue
		}
		const priced = priceRequest(snapshots, request)
		const costUsd = priced.kind === 'priced' ? priced.costUsd : null
		const entry = own.get(request.thread) ?? { requests: 0, costUsd: 0 }
		entry.requests += 1
		entry.costUsd += costUsd ?? 0
		own.set(request.thread, entry)
		tokens = addTokens(tokens, request.tokens)
		requestRows.push({
			lane: laneNumber(request.thread),
			seq: request.seq,
			at: request.at,
			model: request.model,
			tokens: request.tokens,
			writeTier: writeTierOf(request.tokens),
			costUsd,
		})
	}
	requestRows.sort((a, b) => a.at - b.at || a.lane - b.lane || a.seq - b.seq)

	const slices = buildSlices(facts.requests, facts.timeline.toolSpans, facts.timeline.wakes)
	const { activeMs, waitMs } = activeAndWaitMs(slices)
	const { firstAt, lastAt } = requestTimes(facts.requests)
	const project = projectOf(sessionCwd(facts), roots)

	const spans = facts.timeline.toolSpans
	const topTools = spans
		.filter((span): span is ToolSpan & { end: number } => span.end !== null)
		.map((span): ToolRow => ({
			lane: laneNumber(span.thread),
			tool: span.tool,
			program: span.program,
			sub: span.sub,
			start: span.start,
			durationMs: span.end! - span.start,
			isError: span.isError,
			background: span.background,
		}))
		.sort((a, b) => b.durationMs - a.durationMs || a.start - b.start)
		.slice(0, TOP_TOOL_LIMIT)

	const requestAt = new Map<string, number>()
	for (const request of facts.requests) requestAt.set(`${request.thread}\u0000${request.seq}`, request.at)
	const skills = new Map<string, { invocations: number; firstAt: number | null }>()
	for (const invocation of facts.skillInvocations) {
		const at = requestAt.get(`${invocation.thread}\u0000${invocation.seq}`) ?? null
		const entry = skills.get(invocation.name) ?? { invocations: 0, firstAt: null }
		entry.invocations += 1
		if (at !== null && (entry.firstAt === null || at < entry.firstAt)) entry.firstAt = at
		skills.set(invocation.name, entry)
	}

	const analysis = analyzeCacheBreaks({ threads: facts.threads, requests: facts.requests, prefixMutations: facts.prefixMutations, snapshots })
	const errorCounts = new Map<ErrorKind, number>()
	for (const error of facts.timeline.errors) errorCounts.set(error.kind, (errorCounts.get(error.kind) ?? 0) + 1)

	return {
		sessionId: facts.sessionId,
		project: project.project,
		worktree: project.worktree,
		firstAt,
		lastAt,
		requests: requestRows.length,
		replays,
		tokens,
		tokensBasis: facts.requests.some((request) => request.usageTrust === 'partial') ? 'estimated' : 'exact',
		cost: costOf(facts.requests, snapshots),
		activeMs,
		waitMs,
		lanes: ordered.map((thread, lane): LaneRow => ({
			lane,
			threadClass: thread.source,
			agentType: thread.agentType,
			parentLane: thread.parent === null ? null : (laneOf.get(thread.parent.thread) ?? null),
			requests: own.get(thread.id)?.requests ?? 0,
			costUsd: own.get(thread.id)?.costUsd ?? 0,
		})),
		subagents: foldSubagents(ordered, laneOf, own, spans),
		slices: slices.map((slice): SliceRow => ({
			lane: laneNumber(slice.thread),
			state: slice.state,
			start: slice.start,
			end: slice.end,
			wake: slice.wake === null ? null : { source: slice.wake.source, detail: slice.wake.detail },
		})),
		runs: runsOf(slices, laneOf, spans),
		waits: slices
			.filter((slice): slice is Slice & { state: 'wait_input' } => slice.state === 'wait_input')
			.map((slice): WaitRow => ({
				lane: laneNumber(slice.thread),
				start: slice.start,
				end: slice.end,
				durationMs: slice.end - slice.start,
				wakeSource: slice.wake.source,
				wakeDetail: slice.wake.detail,
			})),
		topTools,
		skills: [...skills.entries()]
			.map(([name, entry]): SkillRow => ({ name, ...entry }))
			.sort((a, b) => b.invocations - a.invocations || a.name.localeCompare(b.name)),
		compactions: facts.timeline.compactions
			.map((event) => ({ lane: laneNumber(event.thread), at: event.at, trigger: event.trigger, preTokens: event.preTokens, postTokens: event.postTokens }))
			.sort((a, b) => a.at - b.at),
		cacheBreaks: analysis.breaks
			.map((event): CacheBreakRow => ({
				lane: laneNumber(event.thread),
				at: event.at,
				kind: event.kind,
				cause: event.cause,
				rewriteTokens: event.rewriteTokens,
				wasteUsd: event.wasteUsd,
				wasteBasis: event.wasteBasis,
			}))
			.sort((a, b) => a.at - b.at),
		errors: [...errorCounts.entries()].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)),
		requestRows,
	}
}

// ---------- Prefix resolution ----------

export type PrefixMatch =
	| { readonly kind: 'none' }
	| { readonly kind: 'one'; readonly sessionId: string }
	| { readonly kind: 'many'; readonly count: number }

export function resolveSessionPrefix(sessionIds: readonly string[], prefix: string): PrefixMatch {
	if (prefix.length === 0) return { kind: 'none' }
	const matches = [...new Set(sessionIds)].filter((id) => id.startsWith(prefix))
	if (matches.length === 0) return { kind: 'none' }
	return matches.length === 1 ? { kind: 'one', sessionId: matches[0]! } : { kind: 'many', count: matches.length }
}
