// v2 session detail: what `session(id)` answers. Pure: the sync thread hands in one session's facts and the price table.
// The list answer stays under its budget in Orca's units by merging spans per time bucket and, when needed, request rows; the drill-downs
// (`req`, `span`) answer one request or one tool call in full.
import { ADDITION_KINDS, type Addition, type AdditionKind, type CodexThreadFacts, type PrefixMutationEvent, type Request, type Slice, type Thread, type ThreadId, type TimelineFacts, type ToolSpan, type Wake } from '../domain.ts'
import type { BreakCause, CacheBreakEvent } from './breaks.ts'
import { resolveRequestTierPrices, type PriceSnapshot, type UsdByKind } from './cost.ts'
import { defaultRatioFor, modelFamily } from './ledger.ts'
import { buildSlices, IDLE_AFTER_MS, timeSplit, type TimeSplit } from './slices.ts'
import {
	answerSize,
	Dict,
	PART_BUDGET_BYTES,
	cacheReadRates,
	liveRequestsByThread,
	priceWithKinds,
	promptOf,
	requestTimes,
	roleOf,
	segmentEndsOf,
	sessionBreaks,
	effectiveTimes,
	spanCarries,
	spanMs,
	startsNewContext,
	toolClassOf,
	type Role,
	type SpanCarry,
	type TimeBasis,
	type ToolFamily,
	inputTokensOf,
} from './snapshot.ts'

/** Marks per thread the timeline can draw; spans in the same bucket merge into one mark. */
export const MARKS_PER_THREAD = 1_500
/** The list answer's budget in Orca's units (`answerSize`), the same as a snapshot part's. */
const LIST_BUDGET_BYTES = PART_BUDGET_BYTES

export interface SessionDetailInput {
	readonly sessionId: string
	readonly threads: readonly Thread[]
	readonly codexThreads: readonly CodexThreadFacts[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly timeline: TimelineFacts
	readonly snapshots: readonly PriceSnapshot[]
	readonly version: string
}

export interface SessionQuery {
	readonly id: string
	readonly req?: string
	readonly span?: string
}

export interface ThreadSummary {
	readonly id: string
	readonly label: string
	readonly role: Role
	readonly harness: string
	readonly requests: number
	readonly rebuilds: number
	readonly compactions: number
	readonly usd: number | null
	readonly unpriced: number
	/** The one tool call that started this thread, with its size in tokens; `null` when no id ties the thread to a call, or the call started several. */
	readonly spawn: SpawnCall | null
}

/** A subagent's spawn call. `inputTokens` is estimated from the arguments' length, `resultTokens` from the report's. */
export interface SpawnCall {
	readonly inputTokens: number | null
	readonly resultTokens: number
	/** The call ran in the background: its result is the launch notice, and the report reached the caller later. */
	readonly background: boolean
}

export interface CauseTotal {
	readonly count: number
	/** Estimated dollars lost; `null` when none of them has a price. */
	readonly usd: number | null
}

/** A compaction is not a break: `afterCompaction` is its own figure, and `rebuilds` leaves it out. */
export interface RebuildTotals {
	readonly rebuilds: number
	readonly afterIdle: CauseTotal
	readonly afterCompaction: CauseTotal
	readonly modelSwitch: CauseTotal
	readonly prefixChange: CauseTotal
	readonly unexplained: CauseTotal
}

/** Tokens that entered the context since the previous request of the thread, by source. Estimated split. */
export type AddedColumns = { readonly [K in AdditionKind]: number[] }

export interface RequestRows {
	/** Requests in the session. */
	readonly total: number
	/** Requests per row when rows were merged to fit; 1 when every request has its row. */
	readonly groupSize: number
	readonly merged: boolean
	readonly dims: { readonly thread: string[]; readonly model: string[]; readonly effort: string[]; readonly cause: BreakCause[] }
	readonly timeBases: readonly TimeBasis[]
	readonly rows: {
		/** The first request of the row. */
		readonly id: string[]
		readonly n: number[]
		readonly thread: number[]
		readonly at: (number | null)[]
		readonly timeBasis: number[]
		/** Since the previous request of the same thread. */
		readonly gapMs: (number | null)[]
		readonly model: number[]
		readonly effort: number[]
		readonly uncached: number[]
		readonly cacheRead: number[]
		readonly cacheWrite: number[]
		readonly output: number[]
		/** The largest single prompt in the row, never a sum. */
		readonly maxPrompt: number[]
		/** Cache write plus uncached input of that same largest request: what of `maxPrompt` did not come from cache. */
		readonly freshOfLargest: number[]
		readonly usd: (number | null)[]
		readonly compactions: number[]
		/** The largest break of the row: cause index, `full` or `partial`, lost tokens, ~$ lost, `high` or `low`. */
		readonly breakCause: number[]
		/** The request that break happened on (a merged row's `id` is its first request). */
		readonly breakId: (string | null)[]
		readonly breakKind: (('full' | 'partial') | null)[]
		readonly lostTokens: (number | null)[]
		readonly wasteUsd: (number | null)[]
		readonly confidence: (('high' | 'low') | null)[]
		readonly added: AddedColumns
		/**
		 * Dollars per million tokens to carry what entered the context at this row: the cache-read price of each later
		 * request of its context, summed. A merged row weighs its requests by what entered at each. `null` when none
		 * of the carrying requests has a price. Estimated, as a tool result's carry.
		 */
		readonly carryRate: (number | null)[]
	}
}

export interface SpanMarks {
	readonly bucketMs: number
	readonly toolCalls: number
	readonly marks: number
	readonly dims: { readonly thread: string[]; readonly cls: string[]; readonly family: ToolFamily[] }
	readonly rows: {
		readonly thread: number[]
		readonly cls: number[]
		readonly start: number[]
		readonly end: number[]
		/** Calls this mark holds. */
		readonly n: number[]
		readonly ms: number[]
		readonly errors: number[]
		/** The slowest call of the mark, for the group drill-down, and how long it took. */
		readonly slowest: string[]
		readonly slowestMs: number[]
		/** Estimated tokens of the results of the calls in the mark, summed. */
		readonly resultTokens: number[]
		/** Estimated tokens of the arguments of the calls whose length is known, summed. */
		readonly inputTokens: number[]
		/** Calls of the mark whose argument length is not known; they add nothing to `inputTokens`. */
		readonly inputUnknown: number[]
		/** The call with the largest result, for the group drill-down, and its result tokens. */
		readonly largest: string[]
		readonly largestTokens: number[]
	}
}

/** The Model and You lanes: `model` and `wait_input` slices of each thread, merged when closer than the span bucket. */
export interface ActivityMarks {
	readonly dims: { readonly thread: string[] }
	readonly rows: {
		readonly thread: number[]
		readonly state: ('model' | 'wait')[]
		readonly start: number[]
		readonly end: number[]
		/** Time in the state inside the mark; under `end - start` when the mark merged slices. */
		readonly ms: number[]
	}
}

/** Runs of consecutive requests of one thread attributed to the same skill (`request.skill`), as in `skillDaily.runs`. */
export interface SkillRuns {
	readonly dims: { readonly thread: string[]; readonly skill: string[] }
	readonly rows: {
		readonly thread: number[]
		readonly skill: number[]
		readonly start: number[]
		readonly end: number[]
		readonly requests: number[]
	}
}

export interface SessionDetail {
	readonly kind: 'session'
	readonly version: string
	readonly id: string
	readonly harness: string
	readonly threads: readonly ThreadSummary[]
	readonly totals: {
		readonly requests: number
		readonly uncached: number
		readonly cacheRead: number
		readonly cacheWrite: number
		readonly output: number
		readonly usd: number | null
		readonly unpriced: number
		readonly compactions: number
		readonly breaks: RebuildTotals
		/** False for Codex: it never writes cache, so it has no break analysis. */
		readonly breakAnalysis: boolean
		/** Wall clock, estimated from slices. */
		readonly time: TimeSplit
	}
	readonly requests: RequestRows
	readonly spans: SpanMarks
	readonly activity: ActivityMarks
	readonly skills: SkillRuns
}

export interface AdditionRow {
	readonly kind: AdditionKind
	readonly name: string | null
	readonly chars: number
	readonly toolUseId: string | null
}

export interface RequestDetail {
	readonly kind: 'request'
	readonly version: string
	readonly sessionId: string
	readonly id: string
	readonly thread: string
	readonly threadLabel: string
	readonly at: number | null
	readonly timeBasis: TimeBasis
	readonly gapMs: number | null
	readonly model: string
	readonly effort: string
	readonly tokens: Request['tokens']
	readonly prompt: number
	readonly cacheReadShare: number | null
	readonly usd: number | null
	/** `usd` by token kind, summed in the same pass, so the kinds add up to it within rounding. `null` without a price. */
	readonly usdByKind: UsdByKind | null
	/** The prompt of the previous request of the thread, `null` for its first. */
	readonly prevPrompt: number | null
	readonly compaction: boolean
	readonly added: { readonly [K in AdditionKind]: number }
	readonly additions: readonly AdditionRow[]
	readonly break: CacheBreakEvent | null
	/** Tool calls this request asked for, and the results it read first. */
	readonly called: readonly string[]
	readonly readFirst: readonly string[]
	readonly prev: string | null
	readonly next: string | null
	readonly prevRebuild: string | null
	readonly nextRebuild: string | null
}

export interface SpanDetail {
	readonly kind: 'span'
	readonly version: string
	readonly sessionId: string
	readonly id: string
	readonly thread: string
	readonly threadLabel: string
	readonly tool: string
	readonly cls: string
	readonly family: ToolFamily
	readonly shape: string | null
	readonly mcpTool: string | null
	readonly start: number
	readonly end: number | null
	readonly ms: number | null
	readonly background: boolean
	readonly failed: boolean
	readonly chained: boolean
	readonly resultChars: number
	/** Estimated from characters. */
	readonly resultTokens: number
	/** Characters of the call's arguments; `null` when the harness does not expose them. */
	readonly inputChars: number | null
	/** Estimated from characters. */
	readonly inputTokens: number | null
	/** Estimated: the arguments at the output price of the request that wrote them. `null` without a price or a length. */
	readonly inputUsd: number | null
	/** Estimated: the result at the price its first reader paid for new prompt (cache write, else uncached input). `null` without a price or a reader. */
	readonly resultUsd: number | null
	/** The thread or threads this call started, from the id the transcript carries. `null` when it started none. */
	readonly spawned: SpawnedThreads | null
	readonly permissionSource: string | null
	readonly permissionWaitMs: number | null
	readonly subagentType: string | null
	readonly subagentModel: string | null
	readonly calledBy: string | null
	readonly firstReadBy: string | null
	readonly carriedBy: number
	/** Estimated. */
	readonly carryTokens: number
	readonly carryUsd: number | null
}

/** What the threads started by one call did. Several threads when one call started several (a workflow). */
export interface SpawnedThreads {
	readonly threads: number
	readonly requests: number
	readonly uncached: number
	readonly cacheRead: number
	readonly cacheWrite: number
	readonly output: number
	readonly usd: number | null
	readonly unpriced: number
	/** The first request of the first thread, the way into it. */
	readonly firstRequest: string | null
}

export type SessionAnswer = SessionDetail | RequestDetail | SpanDetail

const roundUsd = (usd: number): number => Math.round(usd * 1e6) / 1e6

export interface ThreadModel {
	readonly thread: Thread
	readonly role: Role
	readonly label: string
	readonly codex: boolean
	readonly requests: Request[]
	readonly at: (number | null)[]
	readonly basis: TimeBasis[]
	readonly segmentEnds: number[]
	readonly spans: ToolSpan[]
	readonly slices: Slice[]
	readonly carries: SpanCarry[]
	readonly addedByRequest: Map<number, Record<AdditionKind, number>>
	readonly additionsBySeq: Map<number, Addition[]>
}

function labelOf(thread: Thread, role: Role): string {
	if (role === 'subagent') return thread.agentType ?? 'subagent'
	return role
}

function emptyAdded(): Record<AdditionKind, number> {
	return Object.fromEntries(ADDITION_KINDS.map((kind) => [kind, 0])) as Record<AdditionKind, number>
}

/**
 * Tokens added before each request by source: characters per source at the model's default ratio, scaled so the
 * sources sum to the prompt's growth when it grew. An estimate, labelled so.
 */
function addedSplit(requests: readonly Request[], additions: readonly Addition[]): { added: Map<number, Record<AdditionKind, number>>; bySeq: Map<number, Addition[]> } {
	const added = new Map<number, Record<AdditionKind, number>>()
	const bySeq = new Map<number, Addition[]>()
	const sorted = additions.slice().sort((a, b) => a.seq - b.seq)
	const seqs = requests.map((request) => request.seq)
	const order = requests.map((_, i) => i).sort((a, b) => seqs[a]! - seqs[b]!)
	let cursor = 0
	let prevSeq = Number.NEGATIVE_INFINITY
	let prevPrompt = 0
	for (const i of order) {
		const request = requests[i]!
		const family = modelFamily(request.model)
		const raw = emptyAdded()
		const list: Addition[] = []
		while (cursor < sorted.length && sorted[cursor]!.seq <= request.seq) {
			const addition = sorted[cursor]!
			cursor += 1
			if (addition.seq <= prevSeq) continue
			raw[addition.kind] += addition.chars / defaultRatioFor(addition.kind, family)
			list.push(addition)
		}
		const prompt = promptOf(request)
		const growth = prompt - prevPrompt
		const sum = ADDITION_KINDS.reduce((acc, kind) => acc + raw[kind], 0)
		const scale = growth > 0 && sum > 0 ? growth / sum : 1
		const split = emptyAdded()
		for (const kind of ADDITION_KINDS) split[kind] = Math.round(raw[kind] * scale)
		added.set(i, split)
		bySeq.set(request.seq, list)
		prevSeq = request.seq
		prevPrompt = prompt
	}
	return { added, bySeq }
}

function modelThreads(input: SessionDetailInput): ThreadModel[] {
	const codexById = new Map(input.codexThreads.map((facts) => [facts.thread, facts]))
	const byThread = liveRequestsByThread(input.requests)
	const spansByThread = new Map<ThreadId, ToolSpan[]>()
	for (const span of input.timeline.toolSpans) {
		const list = spansByThread.get(span.thread) ?? []
		list.push(span)
		spansByThread.set(span.thread, list)
	}
	const wakesByThread = new Map<ThreadId, Wake[]>()
	for (const wake of input.timeline.wakes) {
		const list = wakesByThread.get(wake.thread) ?? []
		list.push(wake)
		wakesByThread.set(wake.thread, list)
	}
	const additionsByThread = new Map<ThreadId, Addition[]>()
	for (const addition of input.additions) {
		const list = additionsByThread.get(addition.thread) ?? []
		list.push(addition)
		additionsByThread.set(addition.thread, list)
	}
	const rates = cacheReadRates(input.snapshots)
	return input.threads
		.map((thread): ThreadModel => {
			const codex = thread.provider === 'codex'
			const role = roleOf(thread, codexById.get(thread.id))
			const requests = byThread.get(thread.id) ?? []
			const wakes = (wakesByThread.get(thread.id) ?? []).sort((a, b) => a.at - b.at)
			const times = requestTimes(
				requests,
				wakes.map((wake) => wake.at),
				codex,
			)
			const segmentEnds = segmentEndsOf(requests, codex)
			const spans = (spansByThread.get(thread.id) ?? []).slice().sort((a, b) => a.start - b.start)
			const split = addedSplit(requests, additionsByThread.get(thread.id) ?? [])
			return {
				thread,
				role,
				label: labelOf(thread, role),
				codex,
				requests,
				at: times.at,
				basis: times.basis,
				segmentEnds,
				spans,
				slices: buildSlices(requests, spans, wakes),
				carries: spanCarries(spans, requests, effectiveTimes(requests, times.at), segmentEnds, rates),
				addedByRequest: split.added,
				additionsBySeq: split.bySeq,
			}
		})
		.filter((model) => model.requests.length > 0 || model.spans.length > 0)
}

const CAUSE_FIELD: Readonly<Record<BreakCause, keyof Omit<RebuildTotals, 'rebuilds'>>> = {
	ttl_expiry: 'afterIdle',
	compaction: 'afterCompaction',
	model_switch: 'modelSwitch',
	prefix_mutation: 'prefixChange',
	unexplained: 'unexplained',
}

function rebuildTotals(events: readonly CacheBreakEvent[]): RebuildTotals {
	const acc = Object.fromEntries(Object.values(CAUSE_FIELD).map((field) => [field, { count: 0, usd: 0, priced: false }])) as Record<
		keyof Omit<RebuildTotals, 'rebuilds'>,
		{ count: number; usd: number; priced: boolean }
	>
	for (const event of events) {
		const bucket = acc[CAUSE_FIELD[event.cause]]
		bucket.count += 1
		if (event.wasteUsd !== null) {
			bucket.usd += event.wasteUsd
			bucket.priced = true
		}
	}
	const total = (field: keyof typeof acc): CauseTotal => ({ count: acc[field].count, usd: acc[field].priced ? roundUsd(acc[field].usd) : null })
	return {
		rebuilds: events.filter((event) => event.cause !== 'compaction').length,
		afterIdle: total('afterIdle'),
		afterCompaction: total('afterCompaction'),
		modelSwitch: total('modelSwitch'),
		prefixChange: total('prefixChange'),
		unexplained: total('unexplained'),
	}
}

export interface RequestFacts {
	readonly model: ThreadModel
	readonly index: number
	readonly request: Request
	readonly usd: number | null
	readonly byKind: UsdByKind | null
	readonly compaction: boolean
	readonly breakEvent: CacheBreakEvent | null
	readonly gapMs: number | null
	/** Cache-read price per million tokens summed over the later requests of this request's context; see `carryRate`. */
	readonly carryRate: number | null
}

function requestFacts(models: readonly ThreadModel[], snapshots: readonly PriceSnapshot[], breakByRequest: ReadonlyMap<string, CacheBreakEvent>): RequestFacts[][] {
	const rates = cacheReadRates(snapshots)
	return models.map((model) => {
		const rateSum = [0]
		const pricedCount = [0]
		model.requests.forEach((request, i) => {
			const rate = rates(request)
			rateSum.push(rateSum[i]! + (rate ?? 0))
			pricedCount.push(pricedCount[i]! + (rate === null ? 0 : 1))
		})
		const carryRateOf = (index: number): number | null => {
			const end = model.segmentEnds[index]!
			const carriers = end - index - 1
			if (carriers <= 0) return 0
			// A carry with any unpriced request has no dollars: a partial sum would read as the whole.
			return pricedCount[end]! - pricedCount[index + 1]! < carriers ? null : roundRate(rateSum[end]! - rateSum[index + 1]!)
		}
		return model.requests.map((request, index) => {
			const at = model.at[index]!
			let prevAt: number | null = null
			for (let k = index - 1; k >= 0 && prevAt === null; k -= 1) prevAt = model.at[k]!
			return {
				model,
				index,
				request,
				...priced(snapshots, request),
				compaction: index > 0 && startsNewContext(model.requests[index - 1]!, request, model.codex),
				breakEvent: breakByRequest.get(request.id) ?? null,
				gapMs: at === null || prevAt === null ? null : at - prevAt,
				carryRate: carryRateOf(index),
			}
		})
	})
}

const TIME_BASES: readonly TimeBasis[] = ['own', 'interpolated', 'none']

function buildRows(threadFacts: readonly RequestFacts[][], groupSize: number, threadDict: Dict<string>): RequestRows {
	const model = new Dict<string>()
	const effort = new Dict<string>()
	const cause = new Dict<BreakCause>()
	const added = Object.fromEntries(ADDITION_KINDS.map((kind) => [kind, [] as number[]])) as unknown as Record<AdditionKind, number[]>
	const rows: RequestRows['rows'] = {
		id: [],
		n: [],
		thread: [],
		at: [],
		timeBasis: [],
		gapMs: [],
		model: [],
		effort: [],
		uncached: [],
		cacheRead: [],
		cacheWrite: [],
		output: [],
		maxPrompt: [],
		freshOfLargest: [],
		usd: [],
		compactions: [],
		breakCause: [],
		breakId: [],
		breakKind: [],
		lostTokens: [],
		wasteUsd: [],
		confidence: [],
		added,
		carryRate: [],
	}
	let total = 0
	for (const facts of threadFacts) {
		total += facts.length
		for (let start = 0; start < facts.length; start += groupSize) {
			const group = facts.slice(start, start + groupSize)
			const first = group[0]!
			const largest = group.reduce((best, f) => (promptOf(f.request) > promptOf(best.request) ? f : best), first)
			const worst = group.reduce<RequestFacts | null>((best, f) => (f.breakEvent !== null && (best === null || f.breakEvent.lossTokens > best.breakEvent!.lossTokens) ? f : best), null)
			// A merged row with any unpriced request has no dollar sum: a partial sum would read as the whole.
			let usd = 0
			let priced = true
			for (const f of group) {
				if (f.usd === null) priced = false
				else usd += f.usd
			}
			rows.id.push(first.request.id)
			rows.n.push(group.length)
			rows.thread.push(threadDict.id(first.model.thread.id))
			rows.at.push(first.model.at[first.index]!)
			rows.timeBasis.push(TIME_BASES.indexOf(first.model.basis[first.index]!))
			rows.gapMs.push(first.gapMs)
			rows.model.push(model.id(largest.request.model))
			rows.effort.push(effort.id(largest.request.effort ?? 'unknown'))
			rows.uncached.push(group.reduce((acc, f) => acc + f.request.tokens.uncached, 0))
			rows.cacheRead.push(group.reduce((acc, f) => acc + f.request.tokens.cacheRead, 0))
			rows.cacheWrite.push(group.reduce((acc, f) => acc + f.request.tokens.cacheWrite5m + f.request.tokens.cacheWrite1h, 0))
			rows.output.push(group.reduce((acc, f) => acc + f.request.tokens.output, 0))
			rows.maxPrompt.push(promptOf(largest.request))
			rows.freshOfLargest.push(largest.request.tokens.uncached + largest.request.tokens.cacheWrite5m + largest.request.tokens.cacheWrite1h)
			rows.usd.push(priced ? roundUsd(usd) : null)
			rows.compactions.push(group.filter((f) => f.compaction).length)
			const event = worst?.breakEvent ?? null
			rows.breakCause.push(event === null ? -1 : cause.id(event.cause))
			rows.breakId.push(event === null ? null : worst!.request.id)
			rows.breakKind.push(event?.kind ?? null)
			rows.lostTokens.push(event?.lossTokens ?? null)
			rows.wasteUsd.push(event?.wasteUsd === null || event === null ? null : roundUsd(event.wasteUsd))
			rows.confidence.push(event?.confidence ?? null)
			for (const kind of ADDITION_KINDS) added[kind].push(group.reduce((acc, f) => acc + f.model.addedByRequest.get(f.index)![kind], 0))
			rows.carryRate.push(groupCarryRate(group.map((f) => ({ added: ADDITION_KINDS.reduce((acc, kind) => acc + f.model.addedByRequest.get(f.index)![kind], 0), carryRate: f.carryRate }))))
		}
	}
	return { total, groupSize, merged: groupSize > 1, dims: { thread: threadDict.values, model: model.values, effort: effort.values, cause: cause.values }, timeBases: TIME_BASES, rows }
}

const roundRate = (rate: number): number => Math.round(rate * 1e4) / 1e4

/** The rows' carry rate weighed by what entered at each request; `null` when any request that added tokens has none. */
export function groupCarryRate(group: readonly { readonly added: number; readonly carryRate: number | null }[]): number | null {
	if (group.length === 1) return group[0]!.carryRate
	let weight = 0
	let sum = 0
	for (const f of group) {
		if (f.added === 0) continue
		if (f.carryRate === null) return null
		weight += f.added
		sum += f.added * f.carryRate
	}
	return weight > 0 ? roundRate(sum / weight) : (group[0]!.carryRate)
}

function spanExtent(models: readonly ThreadModel[]): { first: number; last: number; toolCalls: number } {
	let first = Number.POSITIVE_INFINITY
	let last = Number.NEGATIVE_INFINITY
	let toolCalls = 0
	for (const model of models) {
		for (const span of model.spans) {
			toolCalls += 1
			first = Math.min(first, span.start)
			last = Math.max(last, span.end ?? span.start)
		}
	}
	return { first, last, toolCalls }
}

function buildMarks(models: readonly ThreadModel[], threadDict: Dict<string>, bucketMs: number): SpanMarks {
	const { first, toolCalls } = spanExtent(models)
	const cls = new Dict<string>()
	const family: ToolFamily[] = []
	const rows: SpanMarks['rows'] = { thread: [], cls: [], start: [], end: [], n: [], ms: [], errors: [], slowest: [], slowestMs: [], resultTokens: [], inputTokens: [], inputUnknown: [], largest: [], largestTokens: [] }
	for (const model of models) {
		const thread = threadDict.id(model.thread.id)
		const marks = new Map<string, { cls: number; start: number; end: number; n: number; ms: number; errors: number; slowest: string; slowestMs: number; resultTokens: number; inputTokens: number; inputUnknown: number; largest: string; largestTokens: number }>()
		for (let s = 0; s < model.spans.length; s += 1) {
			const span = model.spans[s]!
			const out = model.carries[s]!.resultTokens
			const into = inputTokensOf(span, callerModel(model, s))
			const c = toolClassOf(span)
			const clsId = cls.id(c.cls)
			family[clsId] = c.family
			const key = `${clsId}|${Math.floor((span.start - first) / bucketMs)}`
			const ms = spanMs(span) ?? 0
			const mark = marks.get(key)
			if (mark === undefined) {
				marks.set(key, { cls: clsId, start: span.start, end: span.end ?? span.start, n: 1, ms, errors: span.isError ? 1 : 0, slowest: span.toolUseId, slowestMs: ms, resultTokens: out, inputTokens: into ?? 0, inputUnknown: into === null ? 1 : 0, largest: span.toolUseId, largestTokens: out })
				continue
			}
			mark.start = Math.min(mark.start, span.start)
			mark.end = Math.max(mark.end, span.end ?? span.start)
			mark.n += 1
			mark.ms += ms
			if (span.isError) mark.errors += 1
			mark.resultTokens += out
			mark.inputTokens += into ?? 0
			if (into === null) mark.inputUnknown += 1
			if (out > mark.largestTokens) {
				mark.largest = span.toolUseId
				mark.largestTokens = out
			}
			if (ms > mark.slowestMs) {
				mark.slowest = span.toolUseId
				mark.slowestMs = ms
			}
		}
		for (const mark of [...marks.values()].sort((a, b) => a.start - b.start)) {
			rows.thread.push(thread)
			rows.cls.push(mark.cls)
			rows.start.push(mark.start)
			rows.end.push(mark.end)
			rows.n.push(mark.n)
			rows.ms.push(mark.ms)
			rows.errors.push(mark.errors)
			rows.slowest.push(mark.slowest)
			rows.slowestMs.push(mark.slowestMs)
			rows.resultTokens.push(mark.resultTokens)
			rows.inputTokens.push(mark.inputTokens)
			rows.inputUnknown.push(mark.inputUnknown)
			rows.largest.push(mark.largest)
			rows.largestTokens.push(mark.largestTokens)
		}
	}
	return { bucketMs, toolCalls, marks: rows.n.length, dims: { thread: threadDict.values, cls: cls.values, family }, rows }
}

function buildActivity(models: readonly ThreadModel[], threadDict: Dict<string>, bucketMs: number): ActivityMarks {
	const rows: ActivityMarks['rows'] = { thread: [], state: [], start: [], end: [], ms: [] }
	for (const model of models) {
		const thread = threadDict.id(model.thread.id)
		for (const state of ['model', 'wait'] as const) {
			const want = state === 'model' ? 'model' : 'wait_input'
			let last = -1
			// A wait past `IDLE_AFTER_MS` is idle, not waiting on you: the timeline folds it instead of drawing it.
			const slices = model.slices.filter((s) => s.state === want && (state === 'model' || s.end - s.start <= IDLE_AFTER_MS))
			for (const slice of slices.sort((a, b) => a.start - b.start)) {
				const ms = slice.end - slice.start
				// Merge within one bucket of the mark's start, so a run of close turns never grows into one solid mark.
				if (last !== -1 && slice.start - rows.start[last]! < bucketMs) {
					rows.end[last] = Math.max(rows.end[last]!, slice.end)
					rows.ms[last] = rows.ms[last]! + ms
					continue
				}
				last = rows.thread.length
				rows.thread.push(thread)
				rows.state.push(state)
				rows.start.push(slice.start)
				rows.end.push(slice.end)
				rows.ms.push(ms)
			}
		}
	}
	return { dims: { thread: threadDict.values }, rows }
}

function buildSkillRuns(models: readonly ThreadModel[], threadDict: Dict<string>): SkillRuns {
	const skill = new Dict<string>()
	const rows: SkillRuns['rows'] = { thread: [], skill: [], start: [], end: [], requests: [] }
	for (const model of models) {
		const list = model.requests
		const at = (i: number) => model.at[i] ?? list[i]!.at
		let i = 0
		while (i < list.length) {
			const name = list[i]!.skill
			let j = i + 1
			while (j < list.length && list[j]!.skill === name) j += 1
			if (name !== null) {
				rows.thread.push(threadDict.id(model.thread.id))
				rows.skill.push(skill.id(name))
				rows.start.push(at(i))
				rows.end.push(at(j - 1))
				rows.requests.push(j - i)
			}
			i = j
		}
	}
	return { dims: { thread: threadDict.values, skill: skill.values }, rows }
}

function threadOrder(models: ThreadModel[], facts: RequestFacts[][]): void {
	const usdOf = (i: number) => facts[i]!.reduce((acc, f) => acc + (f.usd ?? 0), 0)
	const order = models.map((_, i) => i).sort((a, b) => (models[a]!.role === 'main' ? -1 : 0) - (models[b]!.role === 'main' ? -1 : 0) || usdOf(b) - usdOf(a))
	const m = order.map((i) => models[i]!)
	const f = order.map((i) => facts[i]!)
	models.splice(0, models.length, ...m)
	facts.splice(0, facts.length, ...f)
}

/** The model that asked for a call: the one whose ratio sizes its arguments and result. */
function callerModel(model: ThreadModel, index: number): string {
	return model.requests[model.carries[index]!.calledBy ?? 0]?.model ?? ''
}

/**
 * The call that started each child thread, tied only by the id the transcript carries: the child's `meta.json` names the
 * `tool_use` id of the call that spawned it (`Thread.parent.toolUseId`), and a `tool_use` id is unique in a session, so it matches
 * exactly across nested subagents too. A thread with no such id (every Codex thread) has no spawn call: no time or name guess.
 */
function spawnLinks(models: readonly ThreadModel[]): { byThread: Map<string, SpawnCall>; children: Map<string, number[]> } {
	const children = new Map<string, number[]>()
	models.forEach((model, i) => {
		const id = model.thread.parent?.toolUseId
		if (id === undefined) return
		children.set(id, [...(children.get(id) ?? []), i])
	})
	const byThread = new Map<string, SpawnCall>()
	if (children.size === 0) return { byThread, children }
	for (const model of models) {
		model.spans.forEach((span, s) => {
			const kids = children.get(span.toolUseId)
			if (kids === undefined) return
			// A call that started several threads returned one report: no thread gets a share of it.
			if (kids.length !== 1) return
			byThread.set(models[kids[0]!]!.thread.id, { inputTokens: inputTokensOf(span, callerModel(model, s)), resultTokens: model.carries[s]!.resultTokens, background: span.background })
		})
	}
	return { byThread, children }
}

/** One session's facts, built once and answered many times: the list, each request, each tool call. */
export interface SessionModel {
	readonly input: SessionDetailInput
	readonly models: readonly ThreadModel[]
	readonly facts: readonly RequestFacts[][]
	readonly events: readonly CacheBreakEvent[]
	readonly codex: boolean
}

export function buildSessionModel(input: SessionDetailInput): SessionModel {
	const models = modelThreads(input)
	const codex = input.threads.length > 0 && input.threads.every((thread) => thread.provider === 'codex')
	const events = codex ? [] : (sessionBreaks(input).get(input.sessionId) ?? [])
	const breakByRequest = new Map(events.map((event) => [event.requestId as string, event]))
	const facts = requestFacts(models, input.snapshots, breakByRequest)
	threadOrder(models, facts)
	return { input, models, facts, events, codex }
}

/** Answers `session(id)`, `session(id, req)` or `session(id, span)`. `null` when the request or span is not in the session. */
export function buildSessionAnswer(input: SessionDetailInput, query: SessionQuery): SessionAnswer | null {
	return answerSession(buildSessionModel(input), query)
}

/** What Orca counts for a piece of the answer, not its JSON bytes: a number in a column costs 12 B, not ~4. */
const byteLength = (value: unknown): number => answerSize(value)

export function answerSession(session: SessionModel, query: SessionQuery): SessionAnswer | null {
	const { input, models, facts, events, codex } = session
	if (query.req !== undefined) return requestDetail(input, models, facts, query.req)
	if (query.span !== undefined) return spanDetail(input, models, facts, query.span)
	const spawns = spawnLinks(models)

	const threads: ThreadSummary[] = models.map((model, i) => {
		const list = facts[i]!
		const usd = list.reduce<number | null>((acc, f) => (f.usd === null ? acc : (acc ?? 0) + f.usd), null)
		return {
			id: model.thread.id,
			label: model.label,
			role: model.role,
			harness: model.thread.provider,
			requests: list.length,
			rebuilds: list.filter((f) => f.breakEvent !== null && f.breakEvent.cause !== 'compaction').length,
			compactions: list.filter((f) => f.compaction).length,
			usd: usd === null ? null : roundUsd(usd),
			unpriced: list.filter((f) => f.usd === null).length,
			spawn: spawns.byThread.get(model.thread.id) ?? null,
		}
	})
	const all = facts.flat()
	const sum = (pick: (f: RequestFacts) => number) => all.reduce((acc, f) => acc + pick(f), 0)
	const priced = all.filter((f) => f.usd !== null)
	const totals: SessionDetail['totals'] = {
		requests: all.length,
		uncached: sum((f) => f.request.tokens.uncached),
		cacheRead: sum((f) => f.request.tokens.cacheRead),
		cacheWrite: sum((f) => f.request.tokens.cacheWrite5m + f.request.tokens.cacheWrite1h),
		output: sum((f) => f.request.tokens.output),
		usd: priced.length === 0 ? null : roundUsd(priced.reduce((acc, f) => acc + f.usd!, 0)),
		unpriced: all.length - priced.length,
		compactions: all.filter((f) => f.compaction).length,
		breaks: rebuildTotals(events),
		breakAnalysis: !codex,
		time: timeSplit(
			models.flatMap((model) => model.slices),
			new Set(models.filter((model) => model.thread.parent === null).map((model) => model.thread.id)),
		),
	}
	const threadDict = new Dict<string>()
	for (const model of models) threadDict.id(model.thread.id)
	const harness = models[0]?.thread.provider ?? input.threads[0]?.provider ?? 'claude'
	const extent = spanExtent(models)
	let first = extent.first
	let last = extent.last
	for (const model of models) {
		for (const slice of model.slices) {
			first = Math.min(first, slice.start)
			last = Math.max(last, slice.end)
		}
	}
	const duration = Number.isFinite(first) && Number.isFinite(last) ? last - first : 0
	const longestThread = facts.reduce((max, list) => Math.max(max, list.length), 0)

	// Merge whichever half is larger until the answer fits: request rows in larger groups, or spans in wider buckets.
	let groupSize = 1
	let bucketMs = Math.max(1_000, Math.ceil(duration / MARKS_PER_THREAD))
	let requests = buildRows(facts, groupSize, threadDict)
	let spans = buildMarks(models, threadDict, bucketMs)
	let activity = buildActivity(models, threadDict, bucketMs)
	const skills = buildSkillRuns(models, threadDict)
	let requestBytes = byteLength(requests)
	let spanBytes = byteLength(spans) + byteLength(activity)
	const envelope = byteLength({ threads, totals, skills })
	while (envelope + requestBytes + spanBytes > LIST_BUDGET_BYTES) {
		const canGroup = groupSize < longestThread
		const canWiden = bucketMs <= duration
		if (!canGroup && !canWiden) break
		if (canWiden && (spanBytes >= requestBytes || !canGroup)) {
			bucketMs *= 2
			spans = buildMarks(models, threadDict, bucketMs)
			activity = buildActivity(models, threadDict, bucketMs)
			spanBytes = byteLength(spans) + byteLength(activity)
		} else {
			groupSize *= 2
			requests = buildRows(facts, groupSize, threadDict)
			requestBytes = byteLength(requests)
		}
	}
	return { kind: 'session', version: input.version, id: input.sessionId, harness, threads, totals, requests, spans, activity, skills }
}

function requestDetail(input: SessionDetailInput, models: readonly ThreadModel[], facts: readonly RequestFacts[][], id: string): RequestDetail | null {
	for (let t = 0; t < models.length; t += 1) {
		const list = facts[t]!
		const index = list.findIndex((f) => f.request.id === id)
		if (index === -1) continue
		const f = list[index]!
		const model = models[t]!
		const request = f.request
		const prompt = promptOf(request)
		const rebuildAt = (from: number, step: 1 | -1): string | null => {
			for (let k = from + step; k >= 0 && k < list.length; k += step) {
				const event = list[k]!.breakEvent
				if (event !== null && event.cause !== 'compaction') return list[k]!.request.id
			}
			return null
		}
		return {
			kind: 'request',
			version: input.version,
			sessionId: input.sessionId,
			id: request.id,
			thread: model.thread.id,
			threadLabel: model.label,
			at: model.at[index]!,
			timeBasis: model.basis[index]!,
			gapMs: f.gapMs,
			model: request.model,
			effort: request.effort ?? 'unknown',
			tokens: request.tokens,
			prompt,
			cacheReadShare: prompt === 0 ? null : request.tokens.cacheRead / prompt,
			usd: f.usd === null ? null : roundUsd(f.usd),
			usdByKind: f.byKind === null ? null : { uncached: roundUsd(f.byKind.uncached), cacheRead: roundUsd(f.byKind.cacheRead), cacheWrite: roundUsd(f.byKind.cacheWrite), output: roundUsd(f.byKind.output) },
			prevPrompt: index > 0 ? promptOf(list[index - 1]!.request) : null,
			compaction: f.compaction,
			added: model.addedByRequest.get(index)!,
			additions: (model.additionsBySeq.get(request.seq) ?? []).map((addition) => ({ kind: addition.kind, name: addition.name, chars: addition.chars, toolUseId: addition.toolUseId })),
			break: f.breakEvent,
			called: model.spans.filter((_, s) => model.carries[s]!.calledBy === index).map((span) => span.toolUseId),
			readFirst: model.spans.filter((_, s) => model.carries[s]!.firstReadBy === index).map((span) => span.toolUseId),
			prev: index > 0 ? list[index - 1]!.request.id : null,
			next: index + 1 < list.length ? list[index + 1]!.request.id : null,
			prevRebuild: rebuildAt(index, -1),
			nextRebuild: rebuildAt(index, 1),
		}
	}
	return null
}

/** A request's dollars and the same dollars by kind, both null without a price. */
function priced(snapshots: readonly PriceSnapshot[], request: Request): { usd: number | null; byKind: UsdByKind | null } {
	const p = priceWithKinds(snapshots, request)
	return p === null ? { usd: null, byKind: null } : p
}

function spawnedBy(models: readonly ThreadModel[], facts: readonly RequestFacts[][], id: string): SpawnedThreads | null {
	const kids = spawnLinks(models).children.get(id)
	if (kids === undefined) return null
	const all = kids.flatMap((k) => facts[k]!)
	const priced = all.filter((f) => f.usd !== null)
	const sum = (pick: (f: RequestFacts) => number) => all.reduce((acc, f) => acc + pick(f), 0)
	return {
		threads: kids.length,
		requests: all.length,
		uncached: sum((f) => f.request.tokens.uncached),
		cacheRead: sum((f) => f.request.tokens.cacheRead),
		cacheWrite: sum((f) => f.request.tokens.cacheWrite5m + f.request.tokens.cacheWrite1h),
		output: sum((f) => f.request.tokens.output),
		usd: priced.length === 0 ? null : roundUsd(priced.reduce((acc, f) => acc + f.usd!, 0)),
		unpriced: all.length - priced.length,
		firstRequest: facts[kids[0]!]![0]?.request.id ?? null,
	}
}

/**
 * Tokens at one rate of a request's price: `output` for what the model wrote, `newPrompt` for what entered its prompt
 * (cache write when the request wrote cache, else uncached input). `null` without a request, tokens or a price.
 */
function usdAt(snapshots: readonly PriceSnapshot[], request: Request | null, tokens: number | null, kind: 'output' | 'newPrompt'): number | null {
	if (request === null || tokens === null) return null
	const prices = resolveRequestTierPrices(snapshots, request.model, request.at, request.tokens)?.prices
	if (prices === undefined) return null
	const wroteCache = request.tokens.cacheWrite5m + request.tokens.cacheWrite1h > 0
	const rate = kind === 'output' ? prices.output : wroteCache ? (request.tokens.cacheWrite1h > request.tokens.cacheWrite5m ? prices.cacheWrite1h : prices.cacheWrite5m) : prices.input
	return rate === null ? null : roundUsd((tokens * rate) / 1e6)
}

function spanDetail(input: SessionDetailInput, models: readonly ThreadModel[], facts: readonly RequestFacts[][], id: string): SpanDetail | null {
	for (const model of models) {
		const index = model.spans.findIndex((span) => span.toolUseId === id)
		if (index === -1) continue
		const span = model.spans[index]!
		const carry = model.carries[index]!
		const c = toolClassOf(span)
		const requestId = (i: number | null) => (i === null ? null : (model.requests[i]?.id ?? null))
		const requestAt = (i: number | null) => (i === null ? null : (model.requests[i] ?? null))
		const inputTokens = inputTokensOf(span, callerModel(model, index))
		return {
			kind: 'span',
			version: input.version,
			sessionId: input.sessionId,
			id: span.toolUseId,
			thread: model.thread.id,
			threadLabel: model.label,
			tool: span.tool,
			cls: c.cls,
			family: c.family,
			shape: span.shape ?? null,
			mcpTool: span.mcpTool ?? null,
			start: span.start,
			end: span.end,
			ms: spanMs(span),
			background: span.background,
			failed: span.isError,
			chained: span.chain === true,
			resultChars: span.resultChars,
			resultTokens: carry.resultTokens,
			inputChars: span.inputChars ?? null,
			inputTokens,
			inputUsd: usdAt(input.snapshots, requestAt(carry.calledBy), inputTokens, 'output'),
			resultUsd: usdAt(input.snapshots, requestAt(carry.firstReadBy), carry.resultTokens, 'newPrompt'),
			spawned: spawnedBy(models, facts, id),
			permissionSource: span.permissionSource ?? null,
			permissionWaitMs: span.permissionWaitMs ?? null,
			subagentType: span.subagentType,
			subagentModel: span.subagentModel,
			calledBy: requestId(carry.calledBy),
			firstReadBy: requestId(carry.firstReadBy),
			carriedBy: carry.carried,
			carryTokens: carry.resultTokens * carry.carried,
			carryUsd: carry.carryUsd === null ? null : roundUsd(carry.carryUsd),
		}
	}
	return null
}
