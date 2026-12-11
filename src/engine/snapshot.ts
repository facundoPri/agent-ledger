// v2 snapshot: the rollups every panel screen filters in memory. Pure: the sync thread hands in the corpus and the
// price table, and gets back columnar parts with dictionary-coded dimensions. Dollars are priced per request here,
// from the table passed in, so no part ever carries a price older than its `version`.
import type {
	Addition,
	CodexThreadFacts,
	Evidence,
	PrefixMutationEvent,
	PullRequest,
	RepoResolution,
	Request,
	SkillInvocation,
	Thread,
	ThreadId,
	TimelineFacts,
	ToolSpan,
} from '../domain.ts'
import { analyzeCacheBreaks, type CacheBreakEvent } from './breaks.ts'
import { priceRequest, resolveRequestTierPrices, type PriceSnapshot, type UsdByKind } from './cost.ts'
import { defaultRatioFor, modelFamily } from './ledger.ts'
import { linkSessionToPrs, type PrCandidate, type SessionPrLink } from './project.ts'
import { buildSlices, timeSplit } from './slices.ts'

export const SNAPSHOT_PARTS = ['core', 'hourly', 'tools', 'skills', 'repos', 'sessions'] as const
export type SnapshotPartName = (typeof SNAPSHOT_PARTS)[number]

/** Orca answers at most 1 MiB per request, measured by `answerSize`; every part and every `session` answer stays under it. */
export const ANSWER_MAX_BYTES = 1024 * 1024
/** What one snapshot part may weigh in `answerSize`, so the data can grow for a while before it reaches the limit. */
export const PART_BUDGET_BYTES = 800 * 1024

const utf8 = new TextEncoder()

/**
 * The size Orca counts for a plugin answer before refusing it as `too_large`: 8 bytes per number, 1 per boolean or
 * null, a string's UTF-8 bytes, 8 per array plus 4 per element, and 4 plus the key's bytes per object key. Orca also
 * refuses more than 10,000 arrays and objects, root included; this returns `Infinity` then. Read from Orca's request
 * handler (`app.asar`, November 2026): if Orca changes it, re-read it there. A number costs 12 bytes in an array,
 * about three times its JSON, which is why large columns travel packed into strings (`packInts`).
 */
export function answerSize(value: unknown, maxObjects = 10_000): number {
	let size = 0
	let objects = 0
	const walk = (v: unknown): void => {
		if (v === null || v === undefined || typeof v === 'boolean') size += 1
		else if (typeof v === 'number') size += 8
		else if (typeof v === 'string') size += utf8.encode(v).byteLength
		else if (typeof v === 'object') {
			objects += 1
			if (Array.isArray(v)) {
				size += 8
				for (const x of v) {
					size += 4
					walk(x)
				}
			} else {
				for (const [key, x] of Object.entries(v)) {
					size += 4 + utf8.encode(key).byteLength
					walk(x)
				}
			}
		}
	}
	walk(value)
	return objects > maxObjects ? Infinity : size
}

/** Integers as base-36 text joined by commas; `null` is `-`, so an empty string is always an empty column. Throws on `NaN` or an infinity. */
export function packInts(values: readonly (number | null)[]): string {
	return values
		.map((v) => {
			if (v === null) return '-'
			if (!Number.isFinite(v)) throw new RangeError(`cannot pack ${v}`)
			return Math.round(v).toString(36)
		})
		.join(',')
}

/** Splits a column joined by `,` into exactly `rows` entries: a lone empty row and an empty column both encode as `''`. */
function splitRows(packed: string, rows: number): string[] {
	return rows === 0 ? [] : packed.split(',')
}

export function unpackInts(packed: string): (number | null)[] {
	if (packed === '') return []
	return packed.split(',').map((v) => (v === '-' ? null : parseInt(v, 36)))
}
export const HOURLY_DAYS = 90
/** The slowest calls kept: the 10 of each day, and the 5 of each class and calendar month. */
export const SLOWEST_PER_DAY = 10
export const SLOWEST_PER_CLASS_MONTH = 5
/** A tool class counts as run by a session when it took at least this share of the session's tool time. */
export const SESSION_CLASS_MIN_SHARE = 0.1
/** Command shapes kept per class as examples, the most called first. */
export const SHAPES_PER_CLASS = 5

/** 16 log-2 buckets of call or run duration. Bucket `i < 15` holds durations under `DURATION_BUCKET_UPPER_MS[i]`. */
export const DURATION_BUCKETS = 16
export const DURATION_BUCKET_UPPER_MS: readonly number[] = Array.from({ length: DURATION_BUCKETS - 1 }, (_, i) => 32 * 2 ** i)

export function durationBucket(ms: number): number {
	for (let i = 0; i < DURATION_BUCKET_UPPER_MS.length; i += 1) if (ms < DURATION_BUCKET_UPPER_MS[i]!) return i
	return DURATION_BUCKETS - 1
}

/** A histogram as the parts store it: `[bucket, count, bucket, count, …]` for the non-empty buckets. */
export type SparseHistogram = number[]

export function sparseHistogram(dense: readonly number[]): SparseHistogram {
	const sparse: number[] = []
	for (let i = 0; i < dense.length; i += 1) if (dense[i]! > 0) sparse.push(i, dense[i]!)
	return sparse
}

/** Adds a sparse histogram into a dense one of `DURATION_BUCKETS`, so rows of a filter sum before a quantile. */
export function addHistogram(dense: number[], sparse: SparseHistogram): number[] {
	for (let i = 0; i < sparse.length; i += 2) dense[sparse[i]!] = (dense[sparse[i]!] ?? 0) + sparse[i + 1]!
	return dense
}

/**
 * Approximate quantile of one dense 16-bucket histogram (the UI labels it as approximate): the geometric middle of the
 * bucket the quantile falls in. `null` for an empty histogram.
 */
export function histogramQuantile(hist: readonly number[], q: number): number | null {
	const total = hist.reduce((sum, n) => sum + n, 0)
	if (total === 0) return null
	const target = q * total
	let seen = 0
	for (let i = 0; i < hist.length; i += 1) {
		seen += hist[i]!
		if (seen >= target && hist[i]! > 0) {
			const upper = DURATION_BUCKET_UPPER_MS[i] ?? DURATION_BUCKET_UPPER_MS.at(-1)! * 2
			const lower = i === 0 ? upper / 2 : DURATION_BUCKET_UPPER_MS[i - 1]!
			return Math.round(Math.sqrt(lower * upper))
		}
	}
	return null
}

// ---------- dictionaries ----------

/** Interns dimension values; a column stores the index. */
export class Dict<T extends string | null = string> {
	readonly values: T[] = []
	private readonly index = new Map<T, number>()
	id(value: T): number {
		let i = this.index.get(value)
		if (i === undefined) {
			i = this.values.length
			this.values.push(value)
			this.index.set(value, i)
		}
		return i
	}
}

const roundUsd = (usd: number): number => Math.round(usd * 1e6) / 1e6

// ---------- shared per-request facts ----------

export type Role = 'main' | 'subagent' | 'workflow' | 'auto-review' | 'automation'

const AUTOMATION_SOURCES: ReadonlySet<string> = new Set(['automation', 'pull_request_fix_automation'])

export function roleOf(thread: Thread | undefined, codex: CodexThreadFacts | undefined): Role {
	if (thread === undefined) return 'main'
	if (thread.provider === 'codex') {
		const source = codex?.threadSource ?? thread.source
		if (source === 'guardian_review') return 'auto-review'
		if (source === 'subagent') return 'subagent'
		if (AUTOMATION_SOURCES.has(source)) return 'automation'
		return 'main'
	}
	if (thread.source === 'subagent' || thread.parent !== null) return thread.source === 'workflow' ? 'workflow' : 'subagent'
	if (thread.source === 'workflow') return 'workflow'
	return 'main'
}

export type ToolFamily = 'shell' | 'mcp' | 'subagent' | 'builtin'

const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'exec', 'exec_command', 'shell', 'local_shell', 'unified_exec'])
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(['Task', 'Agent', 'spawn_agent'])

/** What the Tools table groups by: the command class of a shell call, `mcp:server.tool`, or the tool name. */
export function toolClassOf(span: ToolSpan): { readonly cls: string; readonly family: ToolFamily } {
	if (span.tool.startsWith('mcp:')) return { cls: span.mcpTool === undefined ? span.tool : `${span.tool}.${span.mcpTool}`, family: 'mcp' }
	if (span.cls !== undefined) return { cls: span.cls, family: 'shell' }
	if (SHELL_TOOLS.has(span.tool)) return { cls: span.tool, family: 'shell' }
	if (SUBAGENT_TOOLS.has(span.tool)) return { cls: span.tool, family: 'subagent' }
	return { cls: span.tool, family: 'builtin' }
}

export function spanMs(span: ToolSpan): number | null {
	if (span.background || span.end === null) return null
	return Math.max(0, span.end - span.start)
}

export function promptOf(request: Request): number {
	const t = request.tokens
	return t.uncached + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h
}

export function priceOf(snapshots: readonly PriceSnapshot[], request: Request): number | null {
	const priced = priceRequest(snapshots, request)
	return priced.kind === 'priced' ? priced.costUsd : null
}

/** The request's dollars and the same dollars by token kind, or null without a price. */
export function priceWithKinds(snapshots: readonly PriceSnapshot[], request: Request): { usd: number; byKind: UsdByKind } | null {
	const priced = priceRequest(snapshots, request)
	return priced.kind === 'priced' ? { usd: priced.costUsd, byKind: priced.byKind } : null
}

/** Estimated tokens of a tool result, from its characters at the default ratio of the reading model. */
export function resultTokensOf(span: ToolSpan, model: string): number {
	return Math.round(span.resultChars / defaultRatioFor('tool_result', modelFamily(model)))
}

/** Estimated tokens of a call's arguments, from their serialized characters at the ratio of a result. `null` when the harness gave no length. */
export function inputTokensOf(span: ToolSpan, model: string): number | null {
	return span.inputChars === undefined ? null : Math.round(span.inputChars / defaultRatioFor('tool_result', modelFamily(model)))
}

/** Where a tool call sits among its thread's requests: the request that asked for it, the first that read it, how many carried it. */
export interface SpanCarry {
	readonly calledBy: number | null
	readonly firstReadBy: number | null
	/** Requests after the first read that still held the result: up to the next compaction or the end of the thread. */
	readonly carried: number
	readonly resultTokens: number
	/** Carrying requests without a price, so their share of the result's context has no dollars. */
	readonly carriedUnpriced: number
	/** Estimated: result tokens times each carrying request's cache-read price. `null` when none of them has a price. */
	readonly carryUsd: number | null
}

/** `times` sorted ascending; the first index with a time after `t`. */
function upperBound(times: readonly number[], t: number): number {
	let lo = 0
	let hi = times.length
	while (lo < hi) {
		const mid = (lo + hi) >> 1
		if (times[mid]! <= t) lo = mid + 1
		else hi = mid
	}
	return lo
}

/**
 * The carry of each span of one thread. `requests` are the thread's requests sorted by time and `times` their
 * effective times (interpolated for Codex where known); `segmentEnds[i]` is the index after the last request of
 * request i's context (the next compaction or the thread end). Prefix sums keep it linear in spans plus requests.
 */
export function spanCarries(
	spans: readonly ToolSpan[],
	requests: readonly Request[],
	times: readonly number[],
	segmentEnds: readonly number[],
	cacheReadRate: (request: Request) => number | null,
): SpanCarry[] {
	const rateSum = new Array<number>(requests.length + 1).fill(0)
	const pricedCount = new Array<number>(requests.length + 1).fill(0)
	for (let i = 0; i < requests.length; i += 1) {
		const rate = cacheReadRate(requests[i]!)
		rateSum[i + 1] = rateSum[i]! + (rate ?? 0)
		pricedCount[i + 1] = pricedCount[i]! + (rate === null ? 0 : 1)
	}
	return spans.map((span) => {
		const after = upperBound(times, span.start)
		const calledBy = after > 0 ? after - 1 : null
		const first = upperBound(times, span.end ?? span.start)
		if (first >= requests.length) {
			return { calledBy, firstReadBy: null, carried: 0, resultTokens: resultTokensOf(span, requests[calledBy ?? 0]?.model ?? ''), carriedUnpriced: 0, carryUsd: null }
		}
		const end = segmentEnds[first]!
		const resultTokens = resultTokensOf(span, requests[first]!.model)
		const pricedCarries = pricedCount[end]! - pricedCount[first + 1]!
		const carryUsd = pricedCarries > 0 ? (resultTokens * (rateSum[end]! - rateSum[first + 1]!)) / 1e6 : null
		return { calledBy, firstReadBy: first, carried: end - first - 1, resultTokens, carriedUnpriced: end - first - 1 - pricedCarries, carryUsd }
	})
}

/** Effective times for `spanCarries`: the interpolated time where there is one, else the request's own. Ascending. */
export function effectiveTimes(requests: readonly Request[], at: readonly (number | null)[]): number[] {
	const times: number[] = []
	let last = Number.NEGATIVE_INFINITY
	for (let i = 0; i < requests.length; i += 1) {
		last = Math.max(last, at[i] ?? requests[i]!.at)
		times.push(last)
	}
	return times
}

/** Cache-read price per million tokens of a request's model on its day, memoized by model and day. */
export function cacheReadRates(snapshots: readonly PriceSnapshot[]): (request: Request) => number | null {
	const memo = new Map<string, Map<number, number | null>>()
	return (request) => {
		let byDay = memo.get(request.model)
		if (byDay === undefined) memo.set(request.model, (byDay = new Map()))
		const day = Math.floor(request.at / 86_400_000)
		let rate = byDay.get(day)
		if (rate === undefined) {
			rate = resolveRequestTierPrices(snapshots, request.model, request.at, { uncached: 0, cacheRead: 1, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0 })?.prices.cacheRead ?? null
			byDay.set(day, rate)
		}
		return rate
	}
}

/** True when request `curr` starts a new context: a compaction (Claude), or a prompt drop that resets it (Codex). */
export function startsNewContext(prev: Request, curr: Request, codex: boolean): boolean {
	if (curr.segment > prev.segment) return true
	if (!codex) return false
	const loss = promptOf(prev) - promptOf(curr)
	return loss > 2_000 && loss > promptOf(prev) * 0.05
}

/** For each request (sorted by time), the index after the last request of its context. */
export function segmentEndsOf(requests: readonly Request[], codex: boolean): number[] {
	const ends = new Array<number>(requests.length)
	let end = requests.length
	for (let i = requests.length - 1; i >= 0; i -= 1) {
		ends[i] = end
		if (i > 0 && startsNewContext(requests[i - 1]!, requests[i]!, codex)) end = i
	}
	return ends
}

/**
 * Forked and resumed transcripts copy their tool calls and skill runs along with their requests, under the same ids.
 * Keep one copy of each: the one in the earliest-started thread, as `dedupeRequests` keeps the earliest request.
 * A slash skill run has no tool id; it drops when the request it ran on is a replay.
 */
export function dedupeFacts(
	threads: readonly Thread[],
	requests: readonly Request[],
	toolSpans: readonly ToolSpan[],
	skillInvocations: readonly SkillInvocation[],
): { toolSpans: ToolSpan[]; skillInvocations: SkillInvocation[] } {
	const startOf = new Map(threads.map((thread) => [thread.id, thread.startedAt]))
	// Call ids are unique per harness, not across harnesses.
	const providerOf = new Map(threads.map((thread) => [thread.id, thread.provider]))
	const callKey = (thread: ThreadId, toolUseId: string) => `${providerOf.get(thread) ?? ''}|${toolUseId}`
	const earlier = (a: ThreadId, b: ThreadId) => {
		const sa = startOf.get(a) ?? Number.POSITIVE_INFINITY
		const sb = startOf.get(b) ?? Number.POSITIVE_INFINITY
		return sa !== sb ? sa < sb : a < b
	}
	const keep = new Map<string, ThreadId>()
	const claim = (id: string, thread: ThreadId) => {
		const held = keep.get(id)
		if (held === undefined || earlier(thread, held)) keep.set(id, thread)
	}
	for (const span of toolSpans) claim(callKey(span.thread, span.toolUseId), span.thread)
	for (const invocation of skillInvocations) if (invocation.toolUseId !== null) claim(`skill:${callKey(invocation.thread, invocation.toolUseId)}`, invocation.thread)
	const replayed = new Set(requests.filter((request) => request.replayOf !== null).map((request) => `${request.thread}|${request.seq}`))
	const seen = new Set<string>()
	const once = (key: string) => (seen.has(key) ? false : (seen.add(key), true))
	return {
		toolSpans: toolSpans.filter((span) => keep.get(callKey(span.thread, span.toolUseId)) === span.thread && once(`${span.thread}|${span.toolUseId}`)),
		skillInvocations: skillInvocations.filter((invocation) =>
			invocation.toolUseId === null
				? !replayed.has(`${invocation.thread}|${invocation.seq}`)
				: keep.get(`skill:${callKey(invocation.thread, invocation.toolUseId)}`) === invocation.thread && once(`${invocation.thread}|skill:${invocation.toolUseId}`),
		),
	}
}

// ---------- local time ----------

export function localDayKeyer(): (at: number) => string {
	const memo = new Map<number, string>()
	return (at) => {
		// Every real UTC offset is a multiple of 15 minutes, so one entry per quarter hour is exact.
		const quarter = Math.floor(at / 900_000)
		let day = memo.get(quarter)
		if (day === undefined) {
			const d = new Date(at)
			day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
			memo.set(quarter, day)
		}
		return day
	}
}

// ---------- input ----------

export interface SnapshotInput {
	readonly threads: readonly Thread[]
	/** Deduplicated by `dedupeRequests`: replays carry `replayOf` and are left out here. */
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly timeline: TimelineFacts
	readonly evidence: readonly Evidence[]
	readonly codexThreads: readonly CodexThreadFacts[]
	readonly pullRequests: readonly PullRequest[]
	readonly subscriptions: readonly SnapshotSubscription[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly priceWarnings: readonly string[]
	readonly version: string
	readonly builtAt: number
	readonly timeZone: string
	/** The home directory of this machine, so a session's folder can read `~/…`. Left out: folders stay as written. */
	readonly homeDir?: string
}

interface PartBase<N extends SnapshotPartName> {
	readonly part: N
	/** Cache identity and price version. Equal versions mean equal data. */
	readonly version: string
	readonly builtAt: number
}

/** A missing price is `null`, never 0. `unpriced` counts the requests of the row without a price. */
export interface TokenColumns {
	readonly requests: number[]
	readonly uncached: number[]
	readonly cacheRead: number[]
	readonly cacheWrite: number[]
	readonly output: number[]
	readonly usd: (number | null)[]
	readonly unpriced: number[]
}

/**
 * `core.daily` and `hourly.hourly`: the row's `usd` split by token kind, `null` exactly when `usd` is. Output is the rest:
 * `usd` minus these three. They are summed from the same requests as `usd`, so the split is exact.
 */
export interface DailyUsdKinds {
	readonly usdUncached: (number | null)[]
	readonly usdCacheRead: (number | null)[]
	readonly usdCacheWrite: (number | null)[]
}

export interface UsageDims {
	readonly harness: string[]
	readonly subscription: (string | null)[]
	readonly model: string[]
	readonly effort: string[]
	readonly role: string[]
	/** `null` is Others: outside any repo. */
	readonly repo: (string | null)[]
}

export interface UsageColumns extends TokenColumns {
	readonly harness: number[]
	readonly subscription: number[]
	readonly model: number[]
	readonly effort: number[]
	readonly role: number[]
	readonly repo: number[]
}

/** The fields of a detected subscription (`src/adapters/subscriptions.ts`) the snapshot reads. */
export interface SnapshotSubscription {
	readonly id: string
	readonly harness: string
	readonly label: string
	readonly limitBucket: string
	readonly kind: 'windows' | 'monthly' | 'payg'
	readonly lastActivityAt: number | null
	readonly inactive: boolean
}

const MAIN_BUCKETS: ReadonlySet<string> = new Set(['default', 'codex'])

/** The subscription a harness's requests spend: its main bucket with the newest activity. */
export function requestSubscriptions(subscriptions: readonly SnapshotSubscription[]): Map<string, string> {
	const byHarness = new Map<string, SnapshotSubscription>()
	for (const subscription of subscriptions) {
		if (!MAIN_BUCKETS.has(subscription.limitBucket) && subscription.harness !== 'opencode') continue
		const known = byHarness.get(subscription.harness)
		if (known === undefined || (subscription.lastActivityAt ?? 0) > (known.lastActivityAt ?? 0)) byHarness.set(subscription.harness, subscription)
	}
	return new Map([...byHarness].map(([harness, subscription]) => [harness, subscription.id]))
}

export interface CoverageRow {
	readonly harness: string
	readonly requests: number
	readonly effortKnown: number
	readonly repoResolved: number
	readonly priced: number
	readonly timeOwn: number
	readonly timeInterpolated: number
	readonly timeNone: number
	readonly replaysDropped: number
}

export interface CorePart extends PartBase<'core'> {
	readonly timeZone: string
	readonly dims: UsageDims & { readonly day: string[] }
	readonly daily: UsageColumns & DailyUsdKinds & { readonly day: number[] }
	readonly subscriptions: readonly SnapshotSubscription[]
	readonly coverage: readonly CoverageRow[]
	readonly priceWarnings: readonly string[]
	/** Date of the oldest price table (`YYYY-MM-DD`): the date every dollar is at least as fresh as. `null` with none loaded. Absent in older snapshots. */
	readonly pricesAsOf?: string | null
}

export interface HourlyPart extends PartBase<'hourly'> {
	readonly dims: UsageDims
	/**
	 * `hour` is the UTC hour start in hours since the epoch (multiply by 3,600,000 for ms). The usd split by kind lets a
	 * range of hours (a plan's window) stand in for `core.daily`; absent in a part built before it was added.
	 */
	readonly hourly: UsageColumns & Partial<DailyUsdKinds> & { readonly hour: number[] }
}

/** The `tools` part as the panel reads it, after `unpackTools`. */
export interface ToolsData extends PartBase<'tools'> {
	readonly dims: {
		readonly day: string[]
		readonly harness: string[]
		readonly repo: (string | null)[]
		readonly cls: string[]
		/** Family of each class, aligned with `cls`. */
		readonly family: ToolFamily[]
		readonly session: string[]
		/** Command shapes (program, subcommand and flag names; never arguments or paths). */
		readonly shape: string[]
		/** Aligned with `cls`: up to `SHAPES_PER_CLASS` shapes of the class over all time, the most called first. A shape equal to its class is left out. */
		readonly clsShapes: number[][]
	}
	readonly toolDaily: {
		readonly day: number[]
		readonly harness: number[]
		readonly repo: number[]
		readonly cls: number[]
		readonly calls: number[]
		/** Summed duration of calls with an end, background calls excluded. */
		readonly ms: number[]
		readonly timed: number[]
		readonly errors: number[]
		readonly chained: number[]
		readonly background: number[]
		/** Distinct sessions with a call in the cell. A session has one harness and one repo, so only a sum over days can count it twice. */
		readonly sessions: number[]
		/** Estimated: result tokens carried by later requests. */
		readonly contextTokens: number[]
		/** Dollars of the priced carries; `null` when none was priced. */
		readonly contextUsd: (number | null)[]
		/** The part of `contextTokens` carried by requests without a price. */
		readonly contextUnpricedTokens: number[]
		/** Durations of the timed calls; sum rows with `addHistogram`. */
		readonly hist: SparseHistogram[]
	}
	/** The 10 slowest calls of each day and the 5 slowest of each class and month: filter by range and take the top 50. */
	readonly slowest: {
		readonly day: number[]
		readonly harness: number[]
		readonly repo: number[]
		readonly cls: number[]
		readonly ms: number[]
		readonly session: number[]
		readonly span: string[]
		/** `dims.shape` index, or -1 when the call has no shape beyond its class. */
		readonly shape: number[]
	}
}

type Packed<T> = { readonly [K in keyof T]: string }

/**
 * The `tools` part as it travels: `ToolsData` with every column packed by `packInts`, `contextUsd` in ten-thousandths
 * of a dollar, `hist` as each row's sparse histogram with entries joined by `.` and rows by `,`, and the span ids
 * joined by `,` (an empty id or one holding `,` throws). `unpackTools` throws when a column's length differs. Unpacked, the
 * columns would cost about three times their JSON in `answerSize` and pass Orca's limit.
 */
export interface ToolsPart extends PartBase<'tools'> {
	readonly dims: ToolsData['dims']
	readonly toolDaily: Packed<ToolsData['toolDaily']>
	readonly slowest: Packed<ToolsData['slowest']>
}

const USD_UNITS = 1e4

export function packTools(data: ToolsData): ToolsPart {
	const { hist, contextUsd, ...ints } = data.toolDaily
	const { span, ...slowInts } = data.slowest
	const packAll = <T extends Record<string, readonly (number | null)[]>>(cols: T) => Object.fromEntries(Object.entries(cols).map(([k, v]) => [k, packInts(v)])) as Packed<T>
	return {
		part: 'tools',
		version: data.version,
		builtAt: data.builtAt,
		dims: data.dims,
		toolDaily: {
			...packAll(ints),
			contextUsd: packInts(contextUsd.map((usd) => (usd === null ? null : usd * USD_UNITS))),
			hist: hist.map((h) => packInts(h).replaceAll(',', '.')).join(','),
		},
		slowest: {
			...packAll(slowInts),
			span: span
				.map((id) => {
					if (id === '' || id.includes(',')) throw new RangeError(`cannot pack span id ${JSON.stringify(id)}`)
					return id
				})
				.join(','),
		},
	}
}

export function unpackTools(part: ToolsPart): ToolsData {
	const { hist, contextUsd, ...intCols } = part.toolDaily
	const { span, ...slowInts } = part.slowest
	const ints = (packed: string) =>
		unpackInts(packed).map((v) => {
			if (v === null) throw new RangeError('a null in an integer column of the tools part')
			return v
		})
	const unpackAll = <K extends string>(cols: Record<K, string>) => Object.fromEntries(Object.entries<string>(cols).map(([k, v]) => [k, ints(v)])) as Record<K, number[]>
	const daily = unpackAll(intCols)
	const slow = unpackAll(slowInts)
	const data: ToolsData = {
		part: 'tools',
		version: part.version,
		builtAt: part.builtAt,
		dims: part.dims,
		toolDaily: {
			...daily,
			contextUsd: unpackInts(contextUsd).map((v) => (v === null ? null : v / USD_UNITS)),
			hist: splitRows(hist, daily.day.length).map((h) => (h === '' ? [] : ints(h.replaceAll('.', ',')))),
		},
		slowest: { ...slow, span: splitRows(span, slow.day.length) },
	}
	for (const [group, cols] of [['toolDaily', data.toolDaily], ['slowest', data.slowest]] as const) {
		const rows = cols.day.length
		for (const [name, col] of Object.entries(cols)) if ((col as unknown[]).length !== rows) throw new RangeError(`tools ${group}.${name} has ${(col as unknown[]).length} rows, not ${rows}`)
	}
	return data
}

export interface SkillsPart extends PartBase<'skills'> {
	readonly dims: { readonly day: string[]; readonly harness: string[]; readonly repo: (string | null)[]; readonly skill: string[] }
	readonly skillDaily: {
		readonly day: number[]
		readonly harness: number[]
		readonly repo: number[]
		readonly skill: number[]
		readonly invocations: number[]
		/** Runs of consecutive requests attributed to the skill (`request.skill`). */
		readonly runs: number[]
		readonly activeMs: number[]
		/** Run windows; sum rows with `addHistogram`. */
		readonly hist: SparseHistogram[]
	}
}

export interface PrInfo {
	readonly repo: string
	readonly number: number
	readonly state: PullRequest['state'] | null
	readonly createdAt: number | null
	readonly mergedAt: number | null
	readonly via: SessionPrLink['via']
}

export interface ReposPart extends PartBase<'repos'> {
	readonly dims: { readonly day: string[]; readonly repo: (string | null)[]; readonly worktree: (string | null)[]; readonly pr: (string | null)[] }
	/** `dims.pr` keys (`repo#number`) of every PR a session links to, aligned with `prs`; index 0 is `null`, no PR. */
	readonly prs: readonly (PrInfo | null)[]
	/** Spend by day, repo, worktree and the session's first linked PR, so each request counts once. The sessions part lists every PR of a session. */
	readonly prDaily: TokenColumns & { readonly day: number[]; readonly repo: number[]; readonly worktree: number[]; readonly pr: number[] }
}

/** What one page of the `sessions` part holds, so a panel picks the pages a range needs. */
export interface SessionsPageBounds {
	readonly count: number
	/** The earliest start and the latest end among the page's sessions. */
	readonly startMin: number
	readonly endMax: number
}

export interface SessionsPart extends PartBase<'sessions'> {
	/** On a page of the part (`pageSessions`): its place and the bounds of every page, newest first. Absent on a whole part. */
	readonly page?: { readonly index: number; readonly pages: readonly SessionsPageBounds[] }
	readonly dims: {
		readonly harness: string[]
		readonly repo: (string | null)[]
		readonly worktree: (string | null)[]
		/** The working directory of the session's first request, the home directory as `~`. `null`: none recorded. */
		readonly folder: (string | null)[]
		readonly model: string[]
		readonly cls: (string | null)[]
		readonly pr: (string | null)[]
		readonly skill: string[]
		/** `null`: the repo chain did not record how it matched. */
		readonly repoResolution: (RepoResolution | null)[]
	}
	readonly sessions: TokenColumns & {
		readonly id: string[]
		readonly harness: number[]
		readonly repo: number[]
		readonly worktree: number[]
		readonly folder: number[]
		readonly start: number[]
		readonly end: number[]
		readonly threads: number[]
		readonly subagents: number[]
		/** Cache rebuilds that are not compactions (after idle, model switch, prefix change, unexplained). Codex: 0. */
		readonly rebuilds: number[]
		readonly compactions: number[]
		readonly toolCalls: number[]
		readonly topModel: number[]
		/** The class with the most tool time. */
		readonly topClass: number[]
		/** `pr` ids of every PR the session links to, the first linked first. Empty: no PR. */
		readonly prs: number[][]
		/** How the main thread's repo matched. */
		readonly repoResolution: number[]
		/** Wall-clock time the model or a tool ran, threads in parallel counted once. Estimated from slices. */
		readonly activeMs: number[]
		/** `cls` ids of the classes with at least `SESSION_CLASS_MIN_SHARE` of the session's tool time. */
		readonly classes: number[][]
		/** `skill` ids of the skills the session ran (a request attributed to it, or an invocation). */
		readonly skills: number[][]
		/** Tokens of the requests with no price, so a priced session still shows what its dollars leave out. */
		readonly unpricedTokens: number[]
	}
}

export type SnapshotPart = CorePart | HourlyPart | ToolsPart | SkillsPart | ReposPart | SessionsPart

export interface Snapshot {
	readonly version: string
	readonly builtAt: number
	readonly parts: { readonly [K in SnapshotPartName]: Extract<SnapshotPart, { part: K }> }
}

// ---------- builders ----------

class TokenAcc {
	requests = 0
	uncached = 0
	cacheRead = 0
	cacheWrite = 0
	output = 0
	usd = 0
	priced = 0
	unpriced = 0
	unpricedTokens = 0
	usdUncached = 0
	usdCacheRead = 0
	usdCacheWrite = 0
	add(request: Request, usd: number | null, byKind: UsdByKind | null = null): void {
		const t = request.tokens
		this.requests += 1
		this.uncached += t.uncached
		this.cacheRead += t.cacheRead
		this.cacheWrite += t.cacheWrite5m + t.cacheWrite1h
		this.output += t.output
		if (usd === null) {
			this.unpriced += 1
			this.unpricedTokens += t.uncached + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output
		} else {
			this.usd += usd
			this.priced += 1
			if (byKind !== null) {
				this.usdUncached += byKind.uncached
				this.usdCacheRead += byKind.cacheRead
				this.usdCacheWrite += byKind.cacheWrite
			}
		}
	}
}

function emptyTokenColumns(): TokenColumns {
	return { requests: [], uncached: [], cacheRead: [], cacheWrite: [], output: [], usd: [], unpriced: [] }
}

function pushTokens(cols: TokenColumns, acc: TokenAcc): void {
	cols.requests.push(acc.requests)
	cols.uncached.push(acc.uncached)
	cols.cacheRead.push(acc.cacheRead)
	cols.cacheWrite.push(acc.cacheWrite)
	cols.output.push(acc.output)
	cols.usd.push(acc.priced === 0 ? null : roundUsd(acc.usd))
	cols.unpriced.push(acc.unpriced)
}

interface ThreadInfo {
	readonly thread: Thread
	readonly harness: string
	readonly role: Role
	readonly repo: string | null
	readonly worktree: string | null
	readonly sessionId: string
}

/** One thread's repo falls back to its session's main thread, so subagents land in the same repo. */
function threadInfos(threads: readonly Thread[], codexThreads: readonly CodexThreadFacts[]): Map<ThreadId, ThreadInfo> {
	const codexById = new Map(codexThreads.map((facts) => [facts.thread, facts]))
	const sessionRepo = new Map<string, { repo: string | null; worktree: string | null }>()
	for (const thread of threads) {
		if (thread.repoKey === undefined) continue
		const known = sessionRepo.get(thread.sessionId)
		if (known === undefined || thread.parent === null) sessionRepo.set(thread.sessionId, { repo: thread.repoKey, worktree: thread.worktree ?? null })
	}
	const infos = new Map<ThreadId, ThreadInfo>()
	for (const thread of threads) {
		const fallback = sessionRepo.get(thread.sessionId)
		infos.set(thread.id, {
			thread,
			harness: thread.provider,
			role: roleOf(thread, codexById.get(thread.id)),
			repo: thread.repoKey ?? fallback?.repo ?? null,
			worktree: thread.worktree ?? fallback?.worktree ?? null,
			sessionId: thread.sessionId,
		})
	}
	return infos
}

/** The working directory of the session's first request that has one, with the home directory written as `~`. */
export function sessionFolder(requests: readonly Request[], homeDir: string | undefined): string | null {
	let first: Request | undefined
	for (const request of requests) if (request.cwd !== null && request.cwd !== '' && (first === undefined || request.at < first.at)) first = request
	if (first === undefined) return null
	const cwd = first.cwd!.length > 1 ? first.cwd!.replace(/[\\/]+$/, '') : first.cwd!
	const home = homeDir === undefined ? '' : homeDir.replace(/[\\/]+$/, '')
	if (home === '') return cwd
	if (cwd === home) return '~'
	return cwd.startsWith(`${home}/`) || cwd.startsWith(`${home}\\`) ? `~${cwd.slice(home.length)}` : cwd
}

const UNKNOWN_THREAD = (thread: ThreadId): ThreadInfo => ({
	thread: { id: thread, provider: 'claude', sessionId: thread, parent: null, agentType: null, source: 'main', startedAt: 0, file: '' },
	harness: 'claude',
	role: 'main',
	repo: null,
	worktree: null,
	sessionId: thread,
})

export type TimeBasis = 'own' | 'interpolated' | 'none'

/**
 * Codex writes many token counts with one timestamp. A request keeps its own time when no other request of its thread
 * shares it; otherwise the requests sharing it are spread across their turn, from the turn's start (its wake) to that
 * timestamp, and marked interpolated. Without a turn start they have no time. Claude requests always keep theirs.
 */
export function requestTimes(requests: readonly Request[], wakeStarts: readonly number[], codex: boolean): { at: (number | null)[]; basis: TimeBasis[] } {
	const at: (number | null)[] = requests.map((request) => request.at)
	const basis: TimeBasis[] = requests.map(() => 'own')
	if (!codex) return { at, basis }
	let i = 0
	while (i < requests.length) {
		let j = i + 1
		while (j < requests.length && requests[j]!.at === requests[i]!.at) j += 1
		if (j - i > 1) {
			const t = requests[i]!.at
			// The turn's start, never before the request ahead of the group: times stay in order.
			const w = upperBound(wakeStarts, t - 1) - 1
			const previous = i > 0 ? (at[i - 1] ?? requests[i - 1]!.at) : Number.NEGATIVE_INFINITY
			const start = w >= 0 ? Math.max(wakeStarts[w]!, previous) : null
			for (let k = i; k < j; k += 1) {
				if (start === null) {
					at[k] = null
					basis[k] = 'none'
				} else {
					at[k] = Math.round(start + ((t - start) * (k - i + 1)) / (j - i))
					basis[k] = 'interpolated'
				}
			}
		}
		i = j
	}
	return { at, basis }
}

function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
	const map = new Map<K, T[]>()
	for (const item of items) {
		const k = key(item)
		const list = map.get(k)
		if (list === undefined) map.set(k, [item])
		else list.push(item)
	}
	return map
}

function byTime(a: Request, b: Request): number {
	return a.at - b.at || a.seq - b.seq
}

/** Requests of each thread, replays left out, sorted by time. */
export function liveRequestsByThread(requests: readonly Request[]): Map<ThreadId, Request[]> {
	const map = groupBy(
		requests.filter((request) => request.replayOf === null),
		(request) => request.thread,
	)
	for (const list of map.values()) list.sort(byTime)
	return map
}

function usageGrain(subscriptionOf: ReadonlyMap<string, string>): {
	dims: UsageDims
	keyOf: (info: ThreadInfo, request: Request) => number[]
} {
	const dims = {
		harness: new Dict<string>(),
		subscription: new Dict<string | null>(),
		model: new Dict<string>(),
		effort: new Dict<string>(),
		role: new Dict<string>(),
		repo: new Dict<string | null>(),
	}
	return {
		dims: {
			harness: dims.harness.values,
			subscription: dims.subscription.values,
			model: dims.model.values,
			effort: dims.effort.values,
			role: dims.role.values,
			repo: dims.repo.values,
		},
		keyOf: (info, request) => [
			dims.harness.id(info.harness),
			dims.subscription.id(subscriptionOf.get(info.harness) ?? null),
			dims.model.id(request.model),
			dims.effort.id(request.effort ?? 'unknown'),
			dims.role.id(info.role),
			dims.repo.id(info.repo),
		],
	}
}

function usageColumns(): UsageColumns {
	return { harness: [], subscription: [], model: [], effort: [], role: [], repo: [], ...emptyTokenColumns() }
}

function pushUsageKey(cols: UsageColumns, key: readonly number[]): void {
	cols.harness.push(key[0]!)
	cols.subscription.push(key[1]!)
	cols.model.push(key[2]!)
	cols.effort.push(key[3]!)
	cols.role.push(key[4]!)
	cols.repo.push(key[5]!)
}

/** Breaks per session, Codex left out: it never writes cache, so its prompt drops are context resets, not rebuilds. */
export function sessionBreaks(input: Pick<SnapshotInput, 'threads' | 'requests' | 'prefixMutations' | 'snapshots'>): Map<string, CacheBreakEvent[]> {
	const threads = input.threads.filter((thread) => thread.provider !== 'codex')
	const ids = new Set(threads.map((thread) => thread.id))
	const analysis = analyzeCacheBreaks({
		threads,
		requests: input.requests.filter((request) => ids.has(request.thread)),
		prefixMutations: input.prefixMutations,
		snapshots: input.snapshots,
	})
	return groupBy(analysis.breaks, (event) => event.sessionId)
}

function prKey(link: { repo: string; number: number }): string {
	return `${link.repo}#${link.number}`
}

/** Builds every part from one corpus and one price table. */
export function buildSnapshot(raw: SnapshotInput): Snapshot {
	const facts = dedupeFacts(raw.threads, raw.requests, raw.timeline.toolSpans, raw.skillInvocations)
	const input: SnapshotInput = { ...raw, timeline: { ...raw.timeline, toolSpans: facts.toolSpans }, skillInvocations: facts.skillInvocations }
	const base = { version: input.version, builtAt: input.builtAt }
	const dayOf = localDayKeyer()
	const infos = threadInfos(input.threads, input.codexThreads)
	const info = (thread: ThreadId) => infos.get(thread) ?? UNKNOWN_THREAD(thread)
	const byThread = liveRequestsByThread(input.requests)
	const priceById = new Map<Request, { usd: number; byKind: UsdByKind } | null>()
	for (const list of byThread.values()) for (const request of list) priceById.set(request, priceWithKinds(input.snapshots, request))
	const usd = (request: Request) => priceById.get(request)?.usd ?? null
	const kindsOf = (request: Request) => priceById.get(request)?.byKind ?? null

	// core and hourly
	const subscriptionOf = requestSubscriptions(input.subscriptions)
	const daily = usageGrain(subscriptionOf)
	const hourly = usageGrain(subscriptionOf)
	const dayDict = new Dict<string>()
	const dailyCells = new Map<string, { key: number[]; day: number; acc: TokenAcc }>()
	const hourlyCells = new Map<string, { key: number[]; hour: number; acc: TokenAcc }>()
	const hourlyFrom = input.builtAt - HOURLY_DAYS * 86_400_000
	const coverage = new Map<string, { requests: number; effortKnown: number; repoResolved: number; priced: number; own: number; interpolated: number; none: number; replays: number }>()
	const coverageOf = (harness: string) => {
		let row = coverage.get(harness)
		if (row === undefined) {
			row = { requests: 0, effortKnown: 0, repoResolved: 0, priced: 0, own: 0, interpolated: 0, none: 0, replays: 0 }
			coverage.set(harness, row)
		}
		return row
	}
	for (const request of input.requests) if (request.replayOf !== null) coverageOf(info(request.thread).harness).replays += 1

	const wakesByThread = groupBy(input.timeline.wakes, (wake) => wake.thread)
	const timesByThread = new Map<ThreadId, (number | null)[]>()
	for (const [thread, list] of byThread) {
		const ti = info(thread)
		const times = requestTimes(
			list,
			(wakesByThread.get(thread) ?? []).map((wake) => wake.at).sort((a, b) => a - b),
			ti.harness === 'codex',
		)
		timesByThread.set(thread, times.at)
		const cov = coverageOf(ti.harness)
		for (let i = 0; i < list.length; i += 1) {
			const request = list[i]!
			const price = usd(request)
			cov.requests += 1
			if (request.effort !== undefined && request.effort !== 'unknown') cov.effortKnown += 1
			if (ti.repo !== null) cov.repoResolved += 1
			if (price !== null) cov.priced += 1
			cov[times.basis[i]!] += 1
			const at = request.at
			const dKey = daily.keyOf(ti, request)
			const day = dayDict.id(dayOf(at))
			const dk = `${day}|${dKey.join(',')}`
			let dc = dailyCells.get(dk)
			if (dc === undefined) {
				dc = { key: dKey, day, acc: new TokenAcc() }
				dailyCells.set(dk, dc)
			}
			dc.acc.add(request, price, kindsOf(request))
			if (at >= hourlyFrom) {
				const hKey = hourly.keyOf(ti, request)
				const hour = Math.floor(at / 3_600_000)
				const hk = `${hour}|${hKey.join(',')}`
				let hc = hourlyCells.get(hk)
				if (hc === undefined) {
					hc = { key: hKey, hour, acc: new TokenAcc() }
					hourlyCells.set(hk, hc)
				}
				hc.acc.add(request, price, kindsOf(request))
			}
		}
	}
	const dailyCols = { day: [] as number[], ...usageColumns(), usdUncached: [] as (number | null)[], usdCacheRead: [] as (number | null)[], usdCacheWrite: [] as (number | null)[] }
	for (const cell of dailyCells.values()) {
		dailyCols.day.push(cell.day)
		pushUsageKey(dailyCols, cell.key)
		pushTokens(dailyCols, cell.acc)
		const priced = cell.acc.priced > 0
		dailyCols.usdUncached.push(priced ? roundUsd(cell.acc.usdUncached) : null)
		dailyCols.usdCacheRead.push(priced ? roundUsd(cell.acc.usdCacheRead) : null)
		dailyCols.usdCacheWrite.push(priced ? roundUsd(cell.acc.usdCacheWrite) : null)
	}
	const hourlyCols = { hour: [] as number[], ...usageColumns(), usdUncached: [] as (number | null)[], usdCacheRead: [] as (number | null)[], usdCacheWrite: [] as (number | null)[] }
	for (const cell of hourlyCells.values()) {
		hourlyCols.hour.push(cell.hour)
		pushUsageKey(hourlyCols, cell.key)
		pushTokens(hourlyCols, cell.acc)
		const priced = cell.acc.priced > 0
		hourlyCols.usdUncached.push(priced ? roundUsd(cell.acc.usdUncached) : null)
		hourlyCols.usdCacheRead.push(priced ? roundUsd(cell.acc.usdCacheRead) : null)
		hourlyCols.usdCacheWrite.push(priced ? roundUsd(cell.acc.usdCacheWrite) : null)
	}

	const core: CorePart = {
		part: 'core',
		...base,
		timeZone: input.timeZone,
		dims: { day: dayDict.values, ...daily.dims },
		daily: dailyCols,
		// The declared fields only: the version hashes what changes a row, and a plan's windows would bloat `core`.
		subscriptions: input.subscriptions.map(({ id, harness, label, limitBucket, kind, lastActivityAt, inactive }) => ({ id, harness, label, limitBucket, kind, lastActivityAt, inactive })),
		coverage: [...coverage].map(([harness, c]) => ({
			harness,
			requests: c.requests,
			effortKnown: c.effortKnown,
			repoResolved: c.repoResolved,
			priced: c.priced,
			timeOwn: c.own,
			timeInterpolated: c.interpolated,
			timeNone: c.none,
			replaysDropped: c.replays,
		})),
		priceWarnings: input.priceWarnings,
		pricesAsOf: input.snapshots.reduce<PriceSnapshot | null>((best, s) => (best === null || s.asOfMs < best.asOfMs ? s : best), null)?.asOf ?? null,
	}
	const hourlyPart: HourlyPart = { part: 'hourly', ...base, dims: hourly.dims, hourly: hourlyCols }

	// tools
	const rates = cacheReadRates(input.snapshots)
	const tDims = { day: new Dict<string>(), harness: new Dict<string>(), repo: new Dict<string | null>(), cls: new Dict<string>(), session: new Dict<string>(), shape: new Dict<string>() }
	const shapeCalls = new Map<number, Map<string, number>>()
	const shapeOf = (span: ToolSpan, cls: number): string | null => (span.shape === undefined || span.shape === tDims.cls.values[cls] ? null : span.shape)
	const families: ToolFamily[] = []
	const clsId = (span: ToolSpan) => {
		const { cls, family } = toolClassOf(span)
		const id = tDims.cls.id(cls)
		families[id] = family
		return id
	}
	interface ToolCell {
		day: number
		harness: number
		repo: number
		cls: number
		calls: number
		ms: number
		timed: number
		errors: number
		chained: number
		background: number
		contextTokens: number
		contextUsd: number
		contextPriced: boolean
		contextUnpricedTokens: number
		hist: number[]
		sessions: Set<string>
	}
	const toolCells = new Map<string, ToolCell>()
	type SlowCall = { ms: number; day: number; harness: number; repo: number; cls: number; span: string; shape: string | null }
	const slowGroups = new Map<string, { keep: number; calls: SlowCall[] }>()
	const keepSlow = (group: string, keep: number, call: SlowCall) => {
		let entry = slowGroups.get(group)
		if (entry === undefined) slowGroups.set(group, (entry = { keep, calls: [] }))
		entry.calls.push(call)
		if (entry.calls.length > keep * 8) {
			entry.calls.sort((a, b) => b.ms - a.ms)
			entry.calls.length = keep
		}
	}
	const slowSession = new Map<SlowCall, string>()
	const sessionToolMs = new Map<string, Map<number, number>>()
	const sessionToolCalls = new Map<string, number>()
	const spansByThread = groupBy(input.timeline.toolSpans, (span) => span.thread)
	for (const [thread, spans] of spansByThread) {
		const ti = info(thread)
		const requests = byThread.get(thread) ?? []
		const times = timesByThread.get(thread)
		const carries = spanCarries(spans, requests, effectiveTimes(requests, times ?? requests.map((r) => r.at)), segmentEndsOf(requests, ti.harness === 'codex'), rates)
		const harness = tDims.harness.id(ti.harness)
		const repo = tDims.repo.id(ti.repo)
		for (let i = 0; i < spans.length; i += 1) {
			const span = spans[i]!
			const carry = carries[i]!
			const cls = clsId(span)
			const day = tDims.day.id(dayOf(span.start))
			const key = `${day}|${harness}|${repo}|${cls}`
			let cell = toolCells.get(key)
			if (cell === undefined) {
				cell = { day, harness, repo, cls, calls: 0, ms: 0, timed: 0, errors: 0, chained: 0, background: 0, contextTokens: 0, contextUsd: 0, contextPriced: false, contextUnpricedTokens: 0, hist: new Array<number>(DURATION_BUCKETS).fill(0), sessions: new Set() }
				toolCells.set(key, cell)
			}
			const ms = spanMs(span)
			const shape = shapeOf(span, cls)
			if (shape !== null) {
				const counts = shapeCalls.get(cls) ?? new Map<string, number>()
				counts.set(shape, (counts.get(shape) ?? 0) + 1)
				shapeCalls.set(cls, counts)
			}
			cell.sessions.add(ti.sessionId)
			cell.calls += 1
			if (span.isError) cell.errors += 1
			if (span.chain === true) cell.chained += 1
			if (span.background) cell.background += 1
			cell.contextTokens += carry.resultTokens * carry.carried
			if (carry.carryUsd !== null) {
				cell.contextUsd += carry.carryUsd
				cell.contextPriced = true
			}
			cell.contextUnpricedTokens += carry.resultTokens * carry.carriedUnpriced
			sessionToolCalls.set(ti.sessionId, (sessionToolCalls.get(ti.sessionId) ?? 0) + 1)
			if (ms !== null) {
				cell.ms += ms
				cell.timed += 1
				cell.hist[durationBucket(ms)]! += 1
				const perSession = sessionToolMs.get(ti.sessionId) ?? new Map<number, number>()
				perSession.set(cls, (perSession.get(cls) ?? 0) + ms)
				sessionToolMs.set(ti.sessionId, perSession)
				// A call without a usable id cannot be linked or packed (`packTools`): it counts above, it is not listed.
				if (span.toolUseId !== '' && !span.toolUseId.includes(',')) {
					const call: SlowCall = { ms, day, harness, repo, cls, span: span.toolUseId, shape }
					keepSlow(`d${day}`, SLOWEST_PER_DAY, call)
					keepSlow(`c${cls}|${dayOf(span.start).slice(0, 7)}`, SLOWEST_PER_CLASS_MONTH, call)
					slowSession.set(call, ti.sessionId)
				}
			}
		}
	}
	const toolDaily: ToolsData['toolDaily'] = { day: [], harness: [], repo: [], cls: [], calls: [], ms: [], timed: [], errors: [], chained: [], background: [], sessions: [], contextTokens: [], contextUsd: [], contextUnpricedTokens: [], hist: [] }
	for (const cell of toolCells.values()) {
		toolDaily.day.push(cell.day)
		toolDaily.harness.push(cell.harness)
		toolDaily.repo.push(cell.repo)
		toolDaily.cls.push(cell.cls)
		toolDaily.calls.push(cell.calls)
		toolDaily.ms.push(cell.ms)
		toolDaily.timed.push(cell.timed)
		toolDaily.errors.push(cell.errors)
		toolDaily.chained.push(cell.chained)
		toolDaily.background.push(cell.background)
		toolDaily.sessions.push(cell.sessions.size)
		toolDaily.contextTokens.push(cell.contextTokens)
		// Estimated, so four decimals carry all it says.
		toolDaily.contextUsd.push(cell.contextPriced ? Math.round(cell.contextUsd * 1e4) / 1e4 : null)
		toolDaily.contextUnpricedTokens.push(cell.contextUnpricedTokens)
		toolDaily.hist.push(sparseHistogram(cell.hist))
	}
	const clsShapes = tDims.cls.values.map((_, cls) =>
		[...(shapeCalls.get(cls) ?? [])]
			.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
			.slice(0, SHAPES_PER_CLASS)
			.map(([shape]) => tDims.shape.id(shape)),
	)
	const slowest: ToolsData['slowest'] = { day: [], harness: [], repo: [], cls: [], ms: [], session: [], span: [], shape: [] }
	const kept = new Set<SlowCall>()
	for (const { keep, calls } of slowGroups.values()) for (const call of calls.sort((a, b) => b.ms - a.ms).slice(0, keep)) kept.add(call)
	for (const call of [...kept].sort((a, b) => b.ms - a.ms)) {
		slowest.day.push(call.day)
		slowest.harness.push(call.harness)
		slowest.repo.push(call.repo)
		slowest.cls.push(call.cls)
		slowest.ms.push(call.ms)
		slowest.session.push(tDims.session.id(slowSession.get(call)!))
		slowest.span.push(call.span)
		slowest.shape.push(call.shape === null ? -1 : tDims.shape.id(call.shape))
	}
	const tools = packTools({
		part: 'tools',
		...base,
		dims: { day: tDims.day.values, harness: tDims.harness.values, repo: tDims.repo.values, cls: tDims.cls.values, family: families, session: tDims.session.values, shape: tDims.shape.values, clsShapes },
		toolDaily,
		slowest,
	})

	// skills
	const sDims = { day: new Dict<string>(), harness: new Dict<string>(), repo: new Dict<string | null>(), skill: new Dict<string>() }
	const skillCells = new Map<string, { day: number; harness: number; repo: number; skill: number; invocations: number; runs: number; activeMs: number; hist: number[] }>()
	const skillCell = (day: string, ti: ThreadInfo, skill: string) => {
		const ids = [sDims.day.id(day), sDims.harness.id(ti.harness), sDims.repo.id(ti.repo), sDims.skill.id(skill)] as const
		const key = ids.join('|')
		let cell = skillCells.get(key)
		if (cell === undefined) {
			cell = { day: ids[0], harness: ids[1], repo: ids[2], skill: ids[3], invocations: 0, runs: 0, activeMs: 0, hist: new Array<number>(DURATION_BUCKETS).fill(0) }
			skillCells.set(key, cell)
		}
		return cell
	}
	const threadStart = new Map(input.threads.map((t) => [t.id, t.startedAt]))
	const seqAt = new Map<ThreadId, Map<number, number>>()
	for (const [thread, list] of byThread) seqAt.set(thread, new Map(list.map((request) => [request.seq, request.at])))
	for (const invocation of input.skillInvocations) {
		const list = byThread.get(invocation.thread)
		const at = seqAt.get(invocation.thread)?.get(invocation.seq) ?? list?.find((request) => request.seq >= invocation.seq)?.at ?? list?.at(-1)?.at ?? threadStart.get(invocation.thread)
		if (at === undefined) continue
		skillCell(dayOf(at), info(invocation.thread), invocation.name).invocations += 1
	}
	for (const [thread, list] of byThread) {
		const ti = info(thread)
		let i = 0
		while (i < list.length) {
			const skill = list[i]!.skill
			let j = i + 1
			while (j < list.length && list[j]!.skill === skill) j += 1
			if (skill !== null) {
				const window = list[j - 1]!.at - list[i]!.at
				const cell = skillCell(dayOf(list[i]!.at), ti, skill)
				cell.runs += 1
				cell.activeMs += window
				cell.hist[durationBucket(window)]! += 1
			}
			i = j
		}
	}
	const skillDaily: SkillsPart['skillDaily'] = { day: [], harness: [], repo: [], skill: [], invocations: [], runs: [], activeMs: [], hist: [] }
	for (const cell of skillCells.values()) {
		skillDaily.day.push(cell.day)
		skillDaily.harness.push(cell.harness)
		skillDaily.repo.push(cell.repo)
		skillDaily.skill.push(cell.skill)
		skillDaily.invocations.push(cell.invocations)
		skillDaily.runs.push(cell.runs)
		skillDaily.activeMs.push(cell.activeMs)
		skillDaily.hist.push(sparseHistogram(cell.hist))
	}
	const skills: SkillsPart = {
		part: 'skills',
		...base,
		dims: { day: sDims.day.values, harness: sDims.harness.values, repo: sDims.repo.values, skill: sDims.skill.values },
		skillDaily,
	}

	// sessions and repos
	const breaks = sessionBreaks(input)
	const prCandidates: PrCandidate[] = input.pullRequests.map((pr) => ({ repo: pr.repo, number: pr.number, branch: pr.branch }))
	const prByKey = new Map(input.pullRequests.map((pr) => [prKey(pr).toLowerCase(), pr]))
	// One spelling per PR: a typed `pr:facundopri/x#5` and a remote `facundoPri/x#5` are the same PR.
	const prSpelling = new Map<string, string>()
	const spelledKey = (link: { repo: string; number: number }): string => {
		const key = prKey(link)
		const known = prSpelling.get(key.toLowerCase())
		if (known !== undefined) return known
		prSpelling.set(key.toLowerCase(), key)
		return key
	}
	const evidenceByThread = groupBy(
		input.evidence.filter((evidence) => evidence.source === 'pr_link'),
		(evidence) => evidence.thread,
	)
	const sessionThreads = groupBy([...infos.values()], (ti) => ti.sessionId)
	const rDims = { day: new Dict<string>(), repo: new Dict<string | null>(), worktree: new Dict<string | null>(), pr: new Dict<string | null>() }
	const prs: (PrInfo | null)[] = []
	rDims.pr.id(null)
	prs[0] = null
	const prDailyCells = new Map<string, { day: number; repo: number; worktree: number; pr: number; acc: TokenAcc }>()
	const ssDims = {
		harness: new Dict<string>(),
		repo: new Dict<string | null>(),
		worktree: new Dict<string | null>(),
		folder: new Dict<string | null>(),
		model: new Dict<string>(),
		cls: new Dict<string | null>(),
		pr: new Dict<string | null>(),
		skill: new Dict<string>(),
		repoResolution: new Dict<RepoResolution | null>(),
	}
	const invocationsByThread = groupBy(input.skillInvocations, (invocation) => invocation.thread)
	ssDims.pr.id(null)
	const sessionCols: SessionsPart['sessions'] = {
		id: [],
		harness: [],
		repo: [],
		worktree: [],
		folder: [],
		start: [],
		end: [],
		threads: [],
		subagents: [],
		rebuilds: [],
		compactions: [],
		toolCalls: [],
		topModel: [],
		topClass: [],
		prs: [],
		repoResolution: [],
		activeMs: [],
		classes: [],
		skills: [],
		unpricedTokens: [],
		...emptyTokenColumns(),
	}
	for (const [sessionId, members] of sessionThreads) {
		const requests = members.flatMap((ti) => byThread.get(ti.thread.id) ?? [])
		if (requests.length === 0) continue
		const main = members.find((ti) => ti.thread.parent === null) ?? members[0]!
		const branchKeys = new Set(requests.map((request) => request.branch).filter((branch): branch is string => branch !== null))
		const prRefs = members.flatMap((ti) => (evidenceByThread.get(ti.thread.id) ?? []).map((evidence) => evidence.ref))
		const links = linkSessionToPrs({ repoKey: main.repo, prRefs, branchKeys }, prCandidates)
		const linkIds = links.map((link) => {
			const key = spelledKey(link)
			const id = rDims.pr.id(key)
			if (prs[id] === undefined) {
				const pr = prByKey.get(key.toLowerCase())
				prs[id] = { repo: link.repo, number: link.number, state: pr?.state ?? null, createdAt: pr?.createdAt ?? null, mergedAt: pr?.mergedAt ?? null, via: link.via }
			}
			return id
		})
		const prIndex = linkIds[0] ?? 0
		const acc = new TokenAcc()
		const modelTokens = new Map<string, number>()
		let compactions = 0
		for (const ti of members) {
			const list = byThread.get(ti.thread.id) ?? []
			for (let i = 1; i < list.length; i += 1) if (startsNewContext(list[i - 1]!, list[i]!, ti.harness === 'codex')) compactions += 1
		}
		for (const request of requests) {
			const ti = info(request.thread)
			const price = usd(request)
			acc.add(request, price)
			modelTokens.set(request.model, (modelTokens.get(request.model) ?? 0) + promptOf(request) + request.tokens.output)
			const day = rDims.day.id(dayOf(request.at))
			const repo = rDims.repo.id(ti.repo)
			const worktree = rDims.worktree.id(ti.worktree)
			const key = `${day}|${repo}|${worktree}|${prIndex}`
			let cell = prDailyCells.get(key)
			if (cell === undefined) {
				cell = { day, repo, worktree, pr: prIndex, acc: new TokenAcc() }
				prDailyCells.set(key, cell)
			}
			cell.acc.add(request, price)
		}
		const topModel = [...modelTokens].sort((a, b) => b[1] - a[1])[0]![0]
		const toolMs = sessionToolMs.get(sessionId)
		const topCls = toolMs === undefined ? null : [...toolMs].sort((a, b) => b[1] - a[1])[0]![0]
		sessionCols.id.push(sessionId)
		sessionCols.harness.push(ssDims.harness.id(main.harness))
		sessionCols.repo.push(ssDims.repo.id(main.repo))
		sessionCols.worktree.push(ssDims.worktree.id(main.worktree))
		sessionCols.folder.push(ssDims.folder.id(sessionFolder(requests, input.homeDir)))
		sessionCols.start.push(requests.reduce((min, request) => Math.min(min, request.at), Number.POSITIVE_INFINITY))
		sessionCols.end.push(requests.reduce((max, request) => Math.max(max, request.at), Number.NEGATIVE_INFINITY))
		sessionCols.threads.push(members.length)
		sessionCols.subagents.push(members.filter((ti) => ti.role === 'subagent').length)
		sessionCols.rebuilds.push((breaks.get(sessionId) ?? []).filter((event) => event.cause !== 'compaction').length)
		sessionCols.compactions.push(compactions)
		sessionCols.toolCalls.push(sessionToolCalls.get(sessionId) ?? 0)
		sessionCols.topModel.push(ssDims.model.id(topModel))
		sessionCols.topClass.push(ssDims.cls.id(topCls === null ? null : tDims.cls.values[topCls]!))
		sessionCols.prs.push(links.map((link) => ssDims.pr.id(spelledKey(link))))
		sessionCols.repoResolution.push(ssDims.repoResolution.id(main.thread.repoResolution ?? null))
		const memberIds = members.map((ti) => ti.thread.id)
		const slices = buildSlices(
			requests,
			memberIds.flatMap((id) => spansByThread.get(id) ?? []),
			memberIds.flatMap((id) => wakesByThread.get(id) ?? []),
		)
		sessionCols.activeMs.push(timeSplit(slices, new Set(members.filter((ti) => ti.thread.parent === null).map((ti) => ti.thread.id))).activeMs)
		const toolTotal = toolMs === undefined ? 0 : [...toolMs.values()].reduce((acc, ms) => acc + ms, 0)
		sessionCols.classes.push(
			toolMs === undefined || toolTotal === 0
				? []
				: [...toolMs]
						.filter(([, ms]) => ms / toolTotal >= SESSION_CLASS_MIN_SHARE)
						.sort((a, b) => b[1] - a[1])
						.map(([cls]) => ssDims.cls.id(tDims.cls.values[cls]!)),
		)
		const skillNames = new Set<string>()
		for (const request of requests) if (request.skill !== null) skillNames.add(request.skill)
		for (const id of memberIds) for (const invocation of invocationsByThread.get(id) ?? []) skillNames.add(invocation.name)
		sessionCols.skills.push([...skillNames].sort().map((name) => ssDims.skill.id(name)))
		pushTokens(sessionCols, acc)
		sessionCols.unpricedTokens.push(acc.unpricedTokens)
	}
	const prDaily: ReposPart['prDaily'] = { day: [], repo: [], worktree: [], pr: [], ...emptyTokenColumns() }
	for (const cell of prDailyCells.values()) {
		prDaily.day.push(cell.day)
		prDaily.repo.push(cell.repo)
		prDaily.worktree.push(cell.worktree)
		prDaily.pr.push(cell.pr)
		pushTokens(prDaily, cell.acc)
	}
	const repos: ReposPart = {
		part: 'repos',
		...base,
		dims: { day: rDims.day.values, repo: rDims.repo.values, worktree: rDims.worktree.values, pr: rDims.pr.values },
		prs,
		prDaily,
	}
	const sessions: SessionsPart = {
		part: 'sessions',
		...base,
		dims: {
			harness: ssDims.harness.values,
			repo: ssDims.repo.values,
			worktree: ssDims.worktree.values,
			folder: ssDims.folder.values,
			model: ssDims.model.values,
			cls: ssDims.cls.values,
			pr: ssDims.pr.values,
			skill: ssDims.skill.values,
			repoResolution: ssDims.repoResolution.values,
		},
		sessions: sessionCols,
	}

	return { ...base, parts: { core, hourly: hourlyPart, tools, skills, repos, sessions } }
}
