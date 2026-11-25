import {
	PREFIX_MUTATION_SIGNALS,
	type ClaudeThreadClass,
	type MetricBasis,
	type ModelId,
	type PrefixMutationEvent,
	type PrefixMutationSignal,
	type Request,
	type RequestId,
	type Thread,
	type ThreadId,
	type TimeRange,
	type WriteTier,
} from '../domain.ts'
import {
	promptTokens,
	resolveRequestTierPrices,
	type PriceSnapshot,
	type PriceTier,
} from './cost.ts'
import { computeEffectiveSpan, isInTimeRange, scaleUsdPerWeek } from './range.ts'

export const BREAK_MIN_LOSS_TOKENS = 2_000
export const BREAK_MIN_LOSS_RATIO = 0.05
export const TTL_5M_MS = 5 * 60 * 1_000
export const TTL_1H_MS = 60 * 60 * 1_000
export const TTL_LOW_CONFIDENCE_WINDOW_MS = 60 * 1_000
export const IDLE_RESUME_MIN_GAP_MS = TTL_1H_MS

const TOKENS_PER_MILLION = 1_000_000

export const BREAK_CAUSES = [
	'compaction',
	'model_switch',
	'ttl_expiry',
	'prefix_mutation',
	'unexplained',
] as const

export type BreakCause = (typeof BREAK_CAUSES)[number]
export type BreakKind = 'partial' | 'full'
export type BreakConfidence = 'high' | 'low'
export type CacheThreadClass = ClaudeThreadClass | 'other'
export type BreakWriteTier = WriteTier | 'mixed' | 'uncached'

export interface BreakCauseContext {
	readonly prev: Request
	readonly curr: Request
	readonly gapMs: number | null
	readonly prevTtlMs: number
	readonly signals: readonly PrefixMutationSignal[]
}

export interface BreakCauseRule {
	readonly cause: BreakCause
	readonly match: (ctx: BreakCauseContext) => boolean
	readonly confidence?: (ctx: BreakCauseContext) => BreakConfidence
}

export const BREAK_CAUSE_RULES: readonly BreakCauseRule[] = [
	{
		cause: 'compaction',
		match: (ctx) => ctx.curr.segment > ctx.prev.segment,
	},
	{
		cause: 'model_switch',
		match: (ctx) => ctx.curr.model !== ctx.prev.model,
	},
	{
		cause: 'ttl_expiry',
		match: (ctx) => ctx.gapMs !== null && ctx.gapMs > ctx.prevTtlMs,
		confidence: (ctx) =>
			ctx.gapMs !== null && ctx.gapMs - ctx.prevTtlMs <= TTL_LOW_CONFIDENCE_WINDOW_MS
				? 'low'
				: 'high',
	},
	{
		cause: 'prefix_mutation',
		match: (ctx) => ctx.signals.length > 0,
	},
	{
		cause: 'unexplained',
		match: () => true,
	},
]

export interface CacheBreakEvent {
	readonly requestId: RequestId
	readonly prevRequestId: RequestId
	readonly thread: ThreadId
	readonly sessionId: string
	readonly threadClass: CacheThreadClass
	readonly seq: number
	readonly prevSeq: number
	readonly at: number
	readonly prevAt: number
	readonly prevSegment: number
	readonly currSegment: number
	readonly prevModel: ModelId
	readonly currModel: ModelId
	readonly kind: BreakKind
	readonly cause: BreakCause
	readonly confidence: BreakConfidence
	readonly prevPromptTokens: number
	readonly cacheReadTokens: number
	readonly cacheWrite5mTokens: number
	readonly cacheWrite1hTokens: number
	readonly uncachedTokens: number
	readonly lossTokens: number
	readonly lossRatio: number
	readonly rewriteTokens: number
	readonly wasteUsd: number | null
	readonly wasteBasis: MetricBasis
	readonly priceSnapshotId: string | null
	readonly gapMs: number | null
	readonly prevTier: WriteTier
	readonly prevTtlMs: number
	readonly currTier: BreakWriteTier
	readonly signals: readonly PrefixMutationSignal[]
}

export interface CacheCauseRow {
	readonly cause: BreakCause
	readonly countsBasis: MetricBasis
	readonly breaks: number
	readonly partialBreaks: number
	readonly fullBreaks: number
	readonly lowConfidenceBreaks: number
	readonly rewriteTokens: number
	readonly wasteUsd: number | null
	readonly wasteShare: number | null
	readonly wasteBasis: MetricBasis
	readonly unpricedBreaks: number
}

export interface CacheThreadClassRow {
	readonly threadClass: CacheThreadClass
	readonly countsBasis: MetricBasis
	readonly pairs: number
	readonly breaks: number
	readonly partialBreaks: number
	readonly fullBreaks: number
	readonly rewriteTokens: number
	readonly wasteUsd: number | null
	readonly wasteBasis: MetricBasis
	readonly unpricedBreaks: number
}

export interface WriteSplitSummary {
	readonly coldStartTokens: number
	readonly growthTokens: number
	readonly rewriteTokens: number
	readonly totalWriteTokens: number
	readonly coldStartShare: number
	readonly growthShare: number
	readonly rewriteShare: number
	readonly basis: MetricBasis
}

export interface TtlCounterfactualRow {
	readonly threadClass: 'main' | 'subagent'
	readonly currentTier: WriteTier
	readonly candidateTier: WriteTier
	readonly eligibleEvents: number
	readonly grossSavingUsd: number
	readonly premiumUsd: number
	readonly netSavingUsd: number
	readonly incomplete: boolean
	readonly recommendChange: boolean
	readonly unpricedEvents: number
	readonly basis: MetricBasis
}

export interface IdleResumeThread {
	readonly thread: ThreadId
	readonly sessionId: string
	readonly breaks: number
	readonly maxGapMs: number
	readonly rewriteTokens: number
	readonly wasteUsd: number | null
	readonly wasteBasis: MetricBasis
	readonly worstRequestId: RequestId
}

export interface IdleResumeSummary {
	readonly threads: number
	readonly breaks: number
	readonly rewriteTokens: number
	readonly wasteUsd: number | null
	readonly wasteBasis: MetricBasis
	readonly unpricedBreaks: number
	readonly action: string
}

export type CacheRecommendationKind = 'ttl_change' | 'idle_resume' | 'keep_defaults'

export interface CacheRecommendation {
	readonly kind: CacheRecommendationKind
	readonly title: string
	readonly action: string
	readonly grossUsd: number
	readonly premiumUsd: number
	readonly netUsd: number
	readonly netPerWeekUsd: number | null
	readonly basis: MetricBasis
}

export interface CacheBreaksAnalysis {
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly spanDays: number | null
	readonly spanWeeks: number | null
	readonly totals: {
		readonly countsBasis: MetricBasis
		readonly pairs: number
		readonly breaks: number
		readonly partialBreaks: number
		readonly fullBreaks: number
		readonly partialCountShare: number
		readonly partialWasteShare: number | null
		readonly rewriteTokens: number
		readonly wasteUsd: number | null
		readonly wasteBasis: MetricBasis
		readonly unpricedBreaks: number
		readonly lowConfidenceBreaks: number
		readonly skippedPartialUsageRequests: number
	}
	readonly byCause: readonly CacheCauseRow[]
	readonly byThreadClass: readonly CacheThreadClassRow[]
	readonly writeSplit: WriteSplitSummary
	readonly ttlCounterfactual: readonly TtlCounterfactualRow[]
	readonly idleResumeTotals: IdleResumeSummary
	readonly idleResumeThreads: readonly IdleResumeThread[]
	readonly recommendation: CacheRecommendation
	readonly breaks: readonly CacheBreakEvent[]
}

export type ExplainBreakNotBreakReason = 'cold_start' | 'cache_hit' | 'replay' | 'partial_usage'

export type ExplainBreakResult =
	| {
			readonly status: 'break'
			readonly event: CacheBreakEvent
	  }
	| {
			readonly status: 'not_a_break'
			readonly requestId: RequestId
			readonly thread: ThreadId
			readonly sessionId: string
			readonly seq: number
			readonly reason: ExplainBreakNotBreakReason
			readonly prevRequestId: RequestId | null
			readonly prevPromptTokens: number | null
			readonly cacheReadTokens: number
			readonly lossTokens: number | null
			readonly lossRatio: number | null
			readonly gapMs: number | null
			readonly prevTtlMs: number | null
			readonly signals: readonly PrefixMutationSignal[]
	  }
	| {
			readonly status: 'not_found'
			readonly requestId: RequestId
	  }

export interface AnalyzeCacheBreaksParams {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly prefixMutations?: readonly PrefixMutationEvent[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly range?: TimeRange
	readonly nowMs?: number
}

interface MutableCauseBucket {
	readonly cause: BreakCause
	breaks: number
	partialBreaks: number
	fullBreaks: number
	lowConfidenceBreaks: number
	rewriteTokens: number
	wasteUsdSum: number
	pricedBreaks: number
	unpricedBreaks: number
	derivedBreaks: number
}

interface MutableClassBucket {
	readonly threadClass: CacheThreadClass
	pairs: number
	breaks: number
	partialBreaks: number
	fullBreaks: number
	rewriteTokens: number
	wasteUsdSum: number
	pricedBreaks: number
	unpricedBreaks: number
	derivedBreaks: number
}

interface MutableCounterfactualBucket {
	write5mTokens: number
	write1hTokens: number
	gross5mTo1h: number
	premium5mTo1h: number
	eligible5mTo1h: number
	unpriced5mTo1h: number
	gross1hTo5m: number
	premium1hTo5m: number
	eligible1hTo5m: number
	unpriced1hTo5m: number
}

interface MutableIdleResumeBucket {
	readonly thread: ThreadId
	readonly sessionId: string
	breaks: number
	maxGapMs: number
	rewriteTokens: number
	wasteUsdSum: number
	pricedBreaks: number
	unpricedBreaks: number
	derivedBreaks: number
	worstRequestId: RequestId
	worstWasteUsd: number
	worstRewriteTokens: number
}

const THREAD_CLASS_ORDER: readonly CacheThreadClass[] = ['main', 'subagent', 'workflow', 'other']
const CAUSE_ORDER_INDEX: Readonly<Record<BreakCause, number>> = {
	compaction: 0,
	model_switch: 1,
	ttl_expiry: 2,
	prefix_mutation: 3,
	unexplained: 4,
}
const SIGNAL_ORDER_INDEX: Readonly<Record<PrefixMutationSignal, number>> = {
	deferred_tools_delta: 0,
	mcp_instructions_delta: 1,
	agent_listing_delta: 2,
	skill_listing: 3,
}

function classifyThreadSource(source: string): CacheThreadClass {
	if (source === 'main' || source === 'subagent' || source === 'workflow') {
		return source
	}
	return 'other'
}

function ttlMsForTier(tier: WriteTier): number {
	return tier === '1h' ? TTL_1H_MS : TTL_5M_MS
}

function observedWriteTier(request: Request): WriteTier | null {
	const w5 = request.tokens.cacheWrite5m
	const w1 = request.tokens.cacheWrite1h
	if (w1 > 0 && w5 === 0) return '1h'
	if (w5 > 0 && w1 === 0) return '5m'
	if (w1 > 0 && w5 > 0) return w1 >= w5 ? '1h' : '5m'
	return null
}

function computeGapMs(prevAt: number, currAt: number): number | null {
	if (prevAt <= 0 || currAt <= 0) return null
	return currAt - prevAt
}

export function isCacheBreak(prevPromptTokens: number, cacheReadTokens: number): boolean {
	if (prevPromptTokens <= 0) return false
	const loss = prevPromptTokens - cacheReadTokens
	return loss > BREAK_MIN_LOSS_TOKENS && loss > prevPromptTokens * BREAK_MIN_LOSS_RATIO
}

export function classifyBreakCause(ctx: BreakCauseContext): {
	readonly cause: BreakCause
	readonly confidence: BreakConfidence
} {
	for (const rule of BREAK_CAUSE_RULES) {
		if (rule.match(ctx)) {
			return {
				cause: rule.cause,
				confidence: rule.confidence ? rule.confidence(ctx) : 'high',
			}
		}
	}
	return { cause: 'unexplained', confidence: 'high' }
}

function indexPrefixMutations(
	events: readonly PrefixMutationEvent[] | undefined,
): Map<ThreadId, readonly PrefixMutationEvent[]> {
	const byThread = new Map<ThreadId, PrefixMutationEvent[]>()
	if (!events || events.length === 0) return byThread

	for (const event of events) {
		const list = byThread.get(event.thread)
		if (list) {
			list.push(event)
		} else {
			byThread.set(event.thread, [event])
		}
	}
	for (const list of byThread.values()) {
		list.sort((a, b) => a.seq - b.seq || SIGNAL_ORDER_INDEX[a.signal] - SIGNAL_ORDER_INDEX[b.signal])
	}
	return byThread
}

function signalsBetween(
	threadEvents: readonly PrefixMutationEvent[] | undefined,
	prevSeq: number,
	currSeq: number,
): readonly PrefixMutationSignal[] {
	if (!threadEvents || threadEvents.length === 0) return []
	let lo = 0
	let hi = threadEvents.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		if (threadEvents[mid]!.seq <= prevSeq) {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	const seen = new Set<PrefixMutationSignal>()
	for (let i = lo; i < threadEvents.length; i += 1) {
		const event = threadEvents[i]!
		if (event.seq > currSeq) break
		seen.add(event.signal)
	}
	if (seen.size === 0) return []
	return PREFIX_MUTATION_SIGNALS.filter((signal) => seen.has(signal))
}

function priceBreakWaste(
	snapshots: readonly PriceSnapshot[],
	request: Request,
	rewriteTokens: number,
	usedSnapshots: Set<string>,
): {
	readonly wasteUsd: number | null
	readonly wasteBasis: MetricBasis
	readonly priceSnapshotId: string | null
	readonly currTier: BreakWriteTier
	readonly usedDerived: boolean
} {
	const w5 = request.tokens.cacheWrite5m
	const w1 = request.tokens.cacheWrite1h
	const wTotal = w5 + w1
	const currTier: BreakWriteTier =
		w1 > 0 && w5 === 0
			? '1h'
			: w5 > 0 && w1 === 0
				? '5m'
				: w1 > 0 && w5 > 0
					? 'mixed'
					: 'uncached'

	const resolved = resolveRequestTierPrices(snapshots, request.model, request.at, request.tokens)
	if (!resolved) {
		return {
			wasteUsd: null,
			wasteBasis: 'estimated',
			priceSnapshotId: null,
			currTier,
			usedDerived: false,
		}
	}

	const { prices, derived, snapshotId } = resolved
	const readPrice = prices.cacheRead
	if (readPrice === null) {
		return {
			wasteUsd: null,
			wasteBasis: 'estimated',
			priceSnapshotId: null,
			currTier,
			usedDerived: false,
		}
	}

	const derivedSet = derived.length > 0 ? new Set<PriceTier>(derived) : null
	let writePrice: number | null = null
	let usedDerived = derivedSet?.has('cacheRead') ?? false

	if (currTier === '1h') {
		writePrice = prices.cacheWrite1h
		if (derivedSet?.has('cacheWrite1h')) usedDerived = true
	} else if (currTier === '5m') {
		writePrice = prices.cacheWrite5m
		if (derivedSet?.has('cacheWrite5m')) usedDerived = true
	} else if (currTier === 'mixed') {
		if (prices.cacheWrite5m !== null && prices.cacheWrite1h !== null && wTotal > 0) {
			writePrice = (w5 * prices.cacheWrite5m + w1 * prices.cacheWrite1h) / wTotal
			if (derivedSet?.has('cacheWrite5m') || derivedSet?.has('cacheWrite1h')) {
				usedDerived = true
			}
		}
	} else {
		writePrice = prices.input
		if (derivedSet?.has('input')) usedDerived = true
	}

	if (writePrice === null) {
		return {
			wasteUsd: null,
			wasteBasis: 'estimated',
			priceSnapshotId: null,
			currTier,
			usedDerived: false,
		}
	}

	usedSnapshots.add(snapshotId)
	const wasteUsd = Math.max(0, (rewriteTokens * (writePrice - readPrice)) / TOKENS_PER_MILLION)
	return {
		wasteUsd,
		wasteBasis: usedDerived ? 'estimated' : 'exact',
		priceSnapshotId: snapshotId,
		currTier,
		usedDerived,
	}
}

function makeCauseBucket(cause: BreakCause): MutableCauseBucket {
	return {
		cause,
		breaks: 0,
		partialBreaks: 0,
		fullBreaks: 0,
		lowConfidenceBreaks: 0,
		rewriteTokens: 0,
		wasteUsdSum: 0,
		pricedBreaks: 0,
		unpricedBreaks: 0,
		derivedBreaks: 0,
	}
}

function makeClassBucket(threadClass: CacheThreadClass): MutableClassBucket {
	return {
		threadClass,
		pairs: 0,
		breaks: 0,
		partialBreaks: 0,
		fullBreaks: 0,
		rewriteTokens: 0,
		wasteUsdSum: 0,
		pricedBreaks: 0,
		unpricedBreaks: 0,
		derivedBreaks: 0,
	}
}

function makeCounterfactualBucket(): MutableCounterfactualBucket {
	return {
		write5mTokens: 0,
		write1hTokens: 0,
		gross5mTo1h: 0,
		premium5mTo1h: 0,
		eligible5mTo1h: 0,
		unpriced5mTo1h: 0,
		gross1hTo5m: 0,
		premium1hTo5m: 0,
		eligible1hTo5m: 0,
		unpriced1hTo5m: 0,
	}
}

function wasteBasisForAggregate(unpricedBreaks: number, derivedBreaks: number): MetricBasis {
	return unpricedBreaks > 0 || derivedBreaks > 0 ? 'estimated' : 'exact'
}

function compareBreakSeverity(a: CacheBreakEvent, b: CacheBreakEvent): number {
	const aWaste = a.wasteUsd ?? -1
	const bWaste = b.wasteUsd ?? -1
	if (bWaste !== aWaste) return bWaste - aWaste
	if (b.rewriteTokens !== a.rewriteTokens) return b.rewriteTokens - a.rewriteTokens
	if (b.at !== a.at) return b.at - a.at
	return a.requestId.localeCompare(b.requestId)
}

function finalizeCounterfactual(
	threadClass: 'main' | 'subagent',
	bucket: MutableCounterfactualBucket,
): TtlCounterfactualRow {
	const use1hTo5m = bucket.write1hTokens > bucket.write5mTokens
	const currentTier: WriteTier = use1hTo5m ? '1h' : '5m'
	const candidateTier: WriteTier = use1hTo5m ? '5m' : '1h'
	const grossSavingUsd = use1hTo5m ? bucket.gross1hTo5m : bucket.gross5mTo1h
	const premiumUsd = use1hTo5m ? bucket.premium1hTo5m : bucket.premium5mTo1h
	const eligibleEvents = use1hTo5m ? bucket.eligible1hTo5m : bucket.eligible5mTo1h
	const unpricedEvents = use1hTo5m ? bucket.unpriced1hTo5m : bucket.unpriced5mTo1h
	const netSavingUsd = grossSavingUsd - premiumUsd
	const incomplete = unpricedEvents > 0

	return {
		threadClass,
		currentTier,
		candidateTier,
		eligibleEvents,
		grossSavingUsd,
		premiumUsd,
		netSavingUsd,
		incomplete,
		recommendChange: !incomplete && netSavingUsd > 0,
		unpricedEvents,
		basis: 'estimated',
	}
}

function buildRecommendation(
	ttlCounterfactual: readonly TtlCounterfactualRow[],
	idleResume: IdleResumeSummary,
	spanWeeks: number | null,
): CacheRecommendation {
	const scalePerWeek = (usd: number): number | null => scaleUsdPerWeek(usd, spanWeeks)

	let bestTtl: TtlCounterfactualRow | null = null
	for (const row of ttlCounterfactual) {
		if (row.incomplete || !row.recommendChange) continue
		if (bestTtl === null || row.netSavingUsd > bestTtl.netSavingUsd) {
			bestTtl = row
		}
	}

	const idleGross = idleResume.wasteUsd ?? 0
	const hasIdleAction = idleResume.breaks > 0 && idleGross > 0

	if (bestTtl !== null && (!hasIdleAction || bestTtl.netSavingUsd >= idleGross)) {
		const netPerWeekUsd = scalePerWeek(bestTtl.netSavingUsd)
		const weeklySuffix =
			netPerWeekUsd !== null ? ` (~$${netPerWeekUsd.toFixed(2)}/week)` : ''
		return {
			kind: 'ttl_change',
			title: `Switch ${bestTtl.threadClass} cache TTL from ${bestTtl.currentTier} to ${bestTtl.candidateTier}`,
			action: `Switching ${bestTtl.threadClass} threads to ${bestTtl.candidateTier} cache TTL saves $${bestTtl.grossSavingUsd.toFixed(2)} gross minus $${bestTtl.premiumUsd.toFixed(2)} premium = $${bestTtl.netSavingUsd.toFixed(2)} net${weeklySuffix}.`,
			grossUsd: bestTtl.grossSavingUsd,
			premiumUsd: bestTtl.premiumUsd,
			netUsd: bestTtl.netSavingUsd,
			netPerWeekUsd,
			basis: 'estimated',
		}
	}

	if (hasIdleAction) {
		const netPerWeekUsd = scalePerWeek(idleGross)
		const weeklyPhrase =
			netPerWeekUsd !== null ? ` (~$${netPerWeekUsd.toFixed(2)}/week)` : ''
		return {
			kind: 'idle_resume',
			title: 'Compact or start fresh before resuming idle main threads',
			action: `${idleResume.breaks} main-thread resumes after >1h idle wasted $${idleGross.toFixed(2)}${weeklyPhrase} across ${idleResume.threads} thread(s). Compact or start a new thread before resuming a large idle session. Keep current TTL defaults.`,
			grossUsd: idleGross,
			premiumUsd: 0,
			netUsd: idleGross,
			netPerWeekUsd,
			basis: 'estimated',
		}
	}

	const hasIncompleteTtl = ttlCounterfactual.some((row) => row.incomplete)
	const hasUnpricedIdle = idleResume.breaks > 0 && !hasIdleAction
	if (hasUnpricedIdle || hasIncompleteTtl) {
		const parts: string[] = []
		if (hasUnpricedIdle) {
			parts.push(
				`${idleResume.breaks} idle main-thread resume break(s) detected across ${idleResume.threads} thread(s) with unpriced cost.`,
			)
		}
		if (hasIncompleteTtl) {
			parts.push('Pricing data is incomplete to determine net TTL savings.')
		}
		if (!hasUnpricedIdle) {
			parts.push('No idle main-thread resume breaks were detected.')
		}
		parts.push('Keep current TTL defaults.')
		return {
			kind: 'keep_defaults',
			title: 'Keep current cache TTL defaults',
			action: parts.join(' '),
			grossUsd: 0,
			premiumUsd: 0,
			netUsd: 0,
			netPerWeekUsd: scalePerWeek(0),
			basis: 'estimated',
		}
	}

	return {
		kind: 'keep_defaults',
		title: 'Keep current cache TTL defaults',
		action: 'No cache TTL change has positive net savings, and no idle main-thread resume breaks were detected.',
		grossUsd: 0,
		premiumUsd: 0,
		netUsd: 0,
		netPerWeekUsd: scalePerWeek(0),
		basis: 'exact',
	}
}

export function analyzeCacheBreaks(params: AnalyzeCacheBreaksParams): CacheBreaksAnalysis {
	const { threads, requests, prefixMutations, snapshots } = params

	const threadById = new Map<ThreadId, Thread>()
	for (const thread of threads) {
		threadById.set(thread.id, thread)
	}

	const mutationsByThread = indexPrefixMutations(prefixMutations)
	const requestsByThread = new Map<ThreadId, Request[]>()
	for (const request of requests) {
		const list = requestsByThread.get(request.thread)
		if (list) {
			list.push(request)
		} else {
			requestsByThread.set(request.thread, [request])
		}
	}

	const usedSnapshots = new Set<string>()
	const causeBuckets = new Map<BreakCause, MutableCauseBucket>(
		BREAK_CAUSES.map((cause) => [cause, makeCauseBucket(cause)]),
	)
	const classBuckets = new Map<CacheThreadClass, MutableClassBucket>([
		['main', makeClassBucket('main')],
		['subagent', makeClassBucket('subagent')],
		['workflow', makeClassBucket('workflow')],
	])
	const getClassBucket = (cls: CacheThreadClass): MutableClassBucket => {
		let bucket = classBuckets.get(cls)
		if (!bucket) {
			bucket = makeClassBucket(cls)
			classBuckets.set(cls, bucket)
		}
		return bucket
	}

	const cfBuckets: Record<'main' | 'subagent', MutableCounterfactualBucket> = {
		main: makeCounterfactualBucket(),
		subagent: makeCounterfactualBucket(),
	}
	const idleBuckets = new Map<ThreadId, MutableIdleResumeBucket>()

	let totalPairs = 0
	let totalBreaks = 0
	let totalPartialBreaks = 0
	let totalFullBreaks = 0
	let totalLowConfidence = 0
	let totalRewriteTokens = 0
	let totalWasteUsdSum = 0
	let partialWasteUsdSum = 0
	let pricedBreaks = 0
	let unpricedBreaks = 0
	let derivedBreaks = 0
	let skippedPartialUsageRequests = 0

	let coldStartWriteTokens = 0
	let growthWriteTokens = 0
	let rewriteWriteTokens = 0

	let earliestAt = Number.POSITIVE_INFINITY
	let latestAt = 0

	const breakEvents: CacheBreakEvent[] = []

	for (const [threadId, threadRequests] of requestsByThread.entries()) {
		threadRequests.sort((a, b) => a.seq - b.seq)
		const thread = threadById.get(threadId)
		const threadClass = classifyThreadSource(thread?.source ?? 'other')
		const sessionId = thread?.sessionId ?? threadId
		const clsBucket = getClassBucket(threadClass)
		const cfBucket = threadClass === 'main' || threadClass === 'subagent' ? cfBuckets[threadClass] : null
		const threadMutations = mutationsByThread.get(threadId)

		let lastObservedTier: WriteTier = '5m'
		let hasLive1hPrefix = false

		const advancePrefixState = (
			req: Request,
			reqTier: WriteTier | null,
			gapForReq: number | null,
		): void => {
			if (reqTier !== null) lastObservedTier = reqTier
			if (req.tokens.cacheWrite1h > 0) {
				hasLive1hPrefix = true
			} else if (req.tokens.cacheRead === 0 || (gapForReq !== null && gapForReq > TTL_1H_MS)) {
				hasLive1hPrefix = false
			}
		}

		for (let i = 0; i < threadRequests.length; i += 1) {
			const curr = threadRequests[i]!
			const prevForGap = i > 0 ? threadRequests[i - 1]! : null
			const stepGapMs = prevForGap !== null ? computeGapMs(prevForGap.at, curr.at) : null
			const currObservedTier = observedWriteTier(curr)
			const isReplay = curr.replayOf !== null
			const inRange = isInTimeRange(curr.at, params.range)
			const w5 = curr.tokens.cacheWrite5m
			const w1 = curr.tokens.cacheWrite1h
			const wTotal = w5 + w1

			if (isReplay || !inRange) {
				advancePrefixState(curr, currObservedTier, stepGapMs)
				continue
			}

			if (curr.usageTrust !== 'exact') {
				skippedPartialUsageRequests += 1
				advancePrefixState(curr, currObservedTier, stepGapMs)
				continue
			}

			if (curr.at > 0) {
				if (curr.at < earliestAt) earliestAt = curr.at
				if (curr.at > latestAt) latestAt = curr.at
			}

			const resolvedPrices =
				cfBucket !== null
					? resolveRequestTierPrices(snapshots, curr.model, curr.at, curr.tokens)
					: null
			if (resolvedPrices !== null) {
				usedSnapshots.add(resolvedPrices.snapshotId)
			}

			const accountCounterfactualWrites = (rewriteWrite: number): void => {
				if (cfBucket === null) return
				cfBucket.write5mTokens += w5
				cfBucket.write1hTokens += w1
				if (w5 > 0) {
					const rewrite5m =
						wTotal === w5
							? rewriteWrite
							: Math.min(w5, Math.round((rewriteWrite * w5) / wTotal))
					const nonRewrite5m = Math.max(0, w5 - rewrite5m)
					if (nonRewrite5m > 0) {
						const p5 = resolvedPrices?.prices.cacheWrite5m ?? null
						const p1 = resolvedPrices?.prices.cacheWrite1h ?? null
						if (p5 !== null && p1 !== null) {
							cfBucket.premium5mTo1h += (nonRewrite5m * (p1 - p5)) / TOKENS_PER_MILLION
						} else {
							cfBucket.unpriced5mTo1h += 1
						}
					}
				}
				if (w1 > 0) {
					const p5 = resolvedPrices?.prices.cacheWrite5m ?? null
					const p1 = resolvedPrices?.prices.cacheWrite1h ?? null
					if (p5 !== null && p1 !== null) {
						cfBucket.gross1hTo5m += (w1 * (p1 - p5)) / TOKENS_PER_MILLION
					} else {
						cfBucket.unpriced1hTo5m += 1
					}
				}
			}

			const accountDowngradeReadPenalty = (gapForReq: number | null): void => {
				// Surviving cacheRead in (5m, 1h] while a 1h prefix is live relied on the 1h TTL.
				if (
					cfBucket !== null &&
					hasLive1hPrefix &&
					gapForReq !== null &&
					gapForReq > TTL_5M_MS &&
					gapForReq <= TTL_1H_MS &&
					curr.tokens.cacheRead > 0
				) {
					cfBucket.eligible1hTo5m += 1
					const p5 = resolvedPrices?.prices.cacheWrite5m ?? null
					const pRead = resolvedPrices?.prices.cacheRead ?? null
					if (p5 !== null && pRead !== null) {
						cfBucket.premium1hTo5m += (curr.tokens.cacheRead * (p5 - pRead)) / TOKENS_PER_MILLION
					} else {
						cfBucket.unpriced1hTo5m += 1
					}
				}
			}

			if (i === 0) {
				coldStartWriteTokens += wTotal
				accountCounterfactualWrites(0)
				advancePrefixState(curr, currObservedTier, stepGapMs)
				continue
			}

			const prev = threadRequests[i - 1]!
			const prevTier: WriteTier = observedWriteTier(prev) ?? lastObservedTier
			const gapMs = stepGapMs
			if (prev.usageTrust !== 'exact') {
				growthWriteTokens += wTotal
				accountDowngradeReadPenalty(gapMs)
				accountCounterfactualWrites(0)
				advancePrefixState(curr, currObservedTier, stepGapMs)
				continue
			}

			totalPairs += 1
			clsBucket.pairs += 1

			const prevPrompt = promptTokens(prev.tokens)
			const loss = prevPrompt - curr.tokens.cacheRead
			const prevTtlMs = ttlMsForTier(prevTier)
			const broke = isCacheBreak(prevPrompt, curr.tokens.cacheRead)

			let rewriteWriteForCurr = 0
			if (broke) {
				const rewriteTokens = Math.min(loss, wTotal + curr.tokens.uncached)
				rewriteWriteForCurr = Math.min(loss, wTotal)
				rewriteWriteTokens += rewriteWriteForCurr
				growthWriteTokens += wTotal - rewriteWriteForCurr

				const signals = signalsBetween(threadMutations, prev.seq, curr.seq)
				const { cause, confidence } = classifyBreakCause({
					prev,
					curr,
					gapMs,
					prevTtlMs,
					signals,
				})
				const kind: BreakKind = curr.tokens.cacheRead > 0 ? 'partial' : 'full'
				const waste = priceBreakWaste(snapshots, curr, rewriteTokens, usedSnapshots)

				const event: CacheBreakEvent = {
					requestId: curr.id,
					prevRequestId: prev.id,
					thread: threadId,
					sessionId,
					threadClass,
					seq: curr.seq,
					prevSeq: prev.seq,
					at: curr.at,
					prevAt: prev.at,
					prevSegment: prev.segment,
					currSegment: curr.segment,
					prevModel: prev.model,
					currModel: curr.model,
					kind,
					cause,
					confidence,
					prevPromptTokens: prevPrompt,
					cacheReadTokens: curr.tokens.cacheRead,
					cacheWrite5mTokens: w5,
					cacheWrite1hTokens: w1,
					uncachedTokens: curr.tokens.uncached,
					lossTokens: loss,
					lossRatio: loss / prevPrompt,
					rewriteTokens,
					wasteUsd: waste.wasteUsd,
					wasteBasis: waste.wasteBasis,
					priceSnapshotId: waste.priceSnapshotId,
					gapMs,
					prevTier,
					prevTtlMs,
					currTier: waste.currTier,
					signals,
				}
				breakEvents.push(event)

				const causeBucket = causeBuckets.get(cause)!
				totalBreaks += 1
				causeBucket.breaks += 1
				clsBucket.breaks += 1
				totalRewriteTokens += rewriteTokens
				causeBucket.rewriteTokens += rewriteTokens
				clsBucket.rewriteTokens += rewriteTokens

				if (kind === 'partial') {
					totalPartialBreaks += 1
					causeBucket.partialBreaks += 1
					clsBucket.partialBreaks += 1
				} else {
					totalFullBreaks += 1
					causeBucket.fullBreaks += 1
					clsBucket.fullBreaks += 1
				}

				if (confidence === 'low') {
					totalLowConfidence += 1
					causeBucket.lowConfidenceBreaks += 1
				}

				if (waste.wasteUsd === null) {
					unpricedBreaks += 1
					causeBucket.unpricedBreaks += 1
					clsBucket.unpricedBreaks += 1
				} else {
					pricedBreaks += 1
					totalWasteUsdSum += waste.wasteUsd
					if (kind === 'partial') {
						partialWasteUsdSum += waste.wasteUsd
					}
					causeBucket.pricedBreaks += 1
					causeBucket.wasteUsdSum += waste.wasteUsd
					clsBucket.pricedBreaks += 1
					clsBucket.wasteUsdSum += waste.wasteUsd
					if (waste.usedDerived) {
						derivedBreaks += 1
						causeBucket.derivedBreaks += 1
						clsBucket.derivedBreaks += 1
					}
				}

				// 5m -> 1h counterfactual gross saving for ttl_expiry breaks in (5m, 1h].
				if (
					cfBucket !== null &&
					cause === 'ttl_expiry' &&
					prevTier === '5m' &&
					gapMs !== null &&
					gapMs > TTL_5M_MS &&
					gapMs <= TTL_1H_MS
				) {
					cfBucket.eligible5mTo1h += 1
					const p5 = resolvedPrices?.prices.cacheWrite5m ?? null
					const pRead = resolvedPrices?.prices.cacheRead ?? null
					if (p5 !== null && pRead !== null) {
						cfBucket.gross5mTo1h += (rewriteTokens * (p5 - pRead)) / TOKENS_PER_MILLION
					} else {
						cfBucket.unpriced5mTo1h += 1
					}
				}

				// Idle resume tracking: main threads resumed after > 1 h idle.
				if (
					threadClass === 'main' &&
					cause === 'ttl_expiry' &&
					gapMs !== null &&
					gapMs > IDLE_RESUME_MIN_GAP_MS
				) {
					let idle = idleBuckets.get(threadId)
					if (!idle) {
						idle = {
							thread: threadId,
							sessionId,
							breaks: 0,
							maxGapMs: gapMs,
							rewriteTokens: 0,
							wasteUsdSum: 0,
							pricedBreaks: 0,
							unpricedBreaks: 0,
							derivedBreaks: 0,
							worstRequestId: curr.id,
							worstWasteUsd: waste.wasteUsd ?? -1,
							worstRewriteTokens: rewriteTokens,
						}
						idleBuckets.set(threadId, idle)
					}
					idle.breaks += 1
					if (gapMs > idle.maxGapMs) idle.maxGapMs = gapMs
					idle.rewriteTokens += rewriteTokens
					if (waste.wasteUsd === null) {
						idle.unpricedBreaks += 1
					} else {
						idle.pricedBreaks += 1
						idle.wasteUsdSum += waste.wasteUsd
						if (waste.usedDerived) idle.derivedBreaks += 1
					}
					const candidateWaste = waste.wasteUsd ?? -1
					if (
						candidateWaste > idle.worstWasteUsd ||
						(candidateWaste === idle.worstWasteUsd && rewriteTokens > idle.worstRewriteTokens)
					) {
						idle.worstRequestId = curr.id
						idle.worstWasteUsd = candidateWaste
						idle.worstRewriteTokens = rewriteTokens
					}
				}
			} else {
				growthWriteTokens += wTotal
			}

			accountDowngradeReadPenalty(gapMs)
			accountCounterfactualWrites(rewriteWriteForCurr)

			advancePrefixState(curr, currObservedTier, stepGapMs)
		}
	}

	breakEvents.sort(compareBreakSeverity)

	const totalWasteUsd = pricedBreaks > 0 ? totalWasteUsdSum : unpricedBreaks > 0 ? null : 0
	const partialWasteShare =
		totalWasteUsd !== null && totalWasteUsd > 0 ? partialWasteUsdSum / totalWasteUsd : null

	const byCause: CacheCauseRow[] = [...causeBuckets.values()]
		.map((bucket): CacheCauseRow => {
			const wasteUsd =
				bucket.pricedBreaks > 0 ? bucket.wasteUsdSum : bucket.unpricedBreaks > 0 ? null : 0
			const wasteShare =
				wasteUsd !== null && totalWasteUsd !== null && totalWasteUsd > 0
					? wasteUsd / totalWasteUsd
					: null
			return {
				cause: bucket.cause,
				countsBasis: 'exact',
				breaks: bucket.breaks,
				partialBreaks: bucket.partialBreaks,
				fullBreaks: bucket.fullBreaks,
				lowConfidenceBreaks: bucket.lowConfidenceBreaks,
				rewriteTokens: bucket.rewriteTokens,
				wasteUsd,
				wasteShare,
				wasteBasis: wasteBasisForAggregate(bucket.unpricedBreaks, bucket.derivedBreaks),
				unpricedBreaks: bucket.unpricedBreaks,
			}
		})
		.sort((a, b) => {
			const aWaste = a.wasteUsd ?? -1
			const bWaste = b.wasteUsd ?? -1
			if (bWaste !== aWaste) return bWaste - aWaste
			if (b.breaks !== a.breaks) return b.breaks - a.breaks
			return CAUSE_ORDER_INDEX[a.cause] - CAUSE_ORDER_INDEX[b.cause]
		})

	const byThreadClass: CacheThreadClassRow[] = THREAD_CLASS_ORDER.filter((cls) =>
		classBuckets.has(cls),
	).map((cls): CacheThreadClassRow => {
		const bucket = classBuckets.get(cls)!
		const wasteUsd =
			bucket.pricedBreaks > 0 ? bucket.wasteUsdSum : bucket.unpricedBreaks > 0 ? null : 0
		return {
			threadClass: cls,
			countsBasis: 'exact',
			pairs: bucket.pairs,
			breaks: bucket.breaks,
			partialBreaks: bucket.partialBreaks,
			fullBreaks: bucket.fullBreaks,
			rewriteTokens: bucket.rewriteTokens,
			wasteUsd,
			wasteBasis: wasteBasisForAggregate(bucket.unpricedBreaks, bucket.derivedBreaks),
			unpricedBreaks: bucket.unpricedBreaks,
		}
	})

	const totalWriteTokens = coldStartWriteTokens + growthWriteTokens + rewriteWriteTokens
	const writeSplit: WriteSplitSummary = {
		coldStartTokens: coldStartWriteTokens,
		growthTokens: growthWriteTokens,
		rewriteTokens: rewriteWriteTokens,
		totalWriteTokens,
		coldStartShare: totalWriteTokens > 0 ? coldStartWriteTokens / totalWriteTokens : 0,
		growthShare: totalWriteTokens > 0 ? growthWriteTokens / totalWriteTokens : 0,
		rewriteShare: totalWriteTokens > 0 ? rewriteWriteTokens / totalWriteTokens : 0,
		basis: 'exact',
	}

	const ttlCounterfactual: readonly TtlCounterfactualRow[] = [
		finalizeCounterfactual('main', cfBuckets.main),
		finalizeCounterfactual('subagent', cfBuckets.subagent),
	]

	let idleBreaksTotal = 0
	let idleRewriteTotal = 0
	let idleWasteSum = 0
	let idlePriced = 0
	let idleUnpriced = 0
	let idleDerived = 0

	const idleResumeThreads: IdleResumeThread[] = [...idleBuckets.values()]
		.map((bucket): IdleResumeThread => {
			idleBreaksTotal += bucket.breaks
			idleRewriteTotal += bucket.rewriteTokens
			idleWasteSum += bucket.wasteUsdSum
			idlePriced += bucket.pricedBreaks
			idleUnpriced += bucket.unpricedBreaks
			idleDerived += bucket.derivedBreaks
			const wasteUsd =
				bucket.pricedBreaks > 0 ? bucket.wasteUsdSum : bucket.unpricedBreaks > 0 ? null : 0
			return {
				thread: bucket.thread,
				sessionId: bucket.sessionId,
				breaks: bucket.breaks,
				maxGapMs: bucket.maxGapMs,
				rewriteTokens: bucket.rewriteTokens,
				wasteUsd,
				wasteBasis: wasteBasisForAggregate(bucket.unpricedBreaks, bucket.derivedBreaks),
				worstRequestId: bucket.worstRequestId,
			}
		})
		.sort((a, b) => {
			const aWaste = a.wasteUsd ?? -1
			const bWaste = b.wasteUsd ?? -1
			if (bWaste !== aWaste) return bWaste - aWaste
			if (b.rewriteTokens !== a.rewriteTokens) return b.rewriteTokens - a.rewriteTokens
			return a.thread.localeCompare(b.thread)
		})

	const idleResumeTotals: IdleResumeSummary = {
		threads: idleResumeThreads.length,
		breaks: idleBreaksTotal,
		rewriteTokens: idleRewriteTotal,
		wasteUsd: idlePriced > 0 ? idleWasteSum : idleUnpriced > 0 ? null : 0,
		wasteBasis: wasteBasisForAggregate(idleUnpriced, idleDerived),
		unpricedBreaks: idleUnpriced,
		action: 'Compact or start a fresh thread before resuming a main thread idle for more than 1h.',
	}

	const span = computeEffectiveSpan({
		range: params.range,
		earliestObservedAt: Number.isFinite(earliestAt) ? earliestAt : null,
		latestObservedAt: latestAt > 0 ? latestAt : null,
		nowMs: params.nowMs,
	})

	const recommendation = buildRecommendation(ttlCounterfactual, idleResumeTotals, span.spanWeeks)

	return {
		priceSnapshotIdsUsed: [...usedSnapshots].sort((a, b) => a.localeCompare(b)),
		spanDays: span.spanDays,
		spanWeeks: span.spanWeeks,
		totals: {
			countsBasis: 'exact',
			pairs: totalPairs,
			breaks: totalBreaks,
			partialBreaks: totalPartialBreaks,
			fullBreaks: totalFullBreaks,
			partialCountShare: totalBreaks > 0 ? totalPartialBreaks / totalBreaks : 0,
			partialWasteShare,
			rewriteTokens: totalRewriteTokens,
			wasteUsd: totalWasteUsd,
			wasteBasis: wasteBasisForAggregate(unpricedBreaks, derivedBreaks),
			unpricedBreaks,
			lowConfidenceBreaks: totalLowConfidence,
			skippedPartialUsageRequests,
		},
		byCause,
		byThreadClass,
		writeSplit,
		ttlCounterfactual,
		idleResumeTotals,
		idleResumeThreads,
		recommendation,
		breaks: breakEvents,
	}
}

export function explainCacheBreak(
	params: AnalyzeCacheBreaksParams,
	requestId: RequestId,
): ExplainBreakResult {
	const analysis = analyzeCacheBreaks(params)
	const matchedBreak = analysis.breaks.find((event) => event.requestId === requestId)
	if (matchedBreak) {
		return { status: 'break', event: matchedBreak }
	}

	const candidates = params.requests.filter((request) => request.id === requestId)
	if (candidates.length === 0) {
		return { status: 'not_found', requestId }
	}

	const target = candidates.find((request) => request.replayOf === null) ?? candidates[0]!
	const thread = params.threads.find((entry) => entry.id === target.thread)
	const sessionId = thread?.sessionId ?? target.thread
	const threadRequests = params.requests
		.filter((request) => request.thread === target.thread)
		.sort((a, b) => a.seq - b.seq)
	const idx = threadRequests.findIndex((request) => request.seq === target.seq && request.id === target.id)
	const prev = idx > 0 ? threadRequests[idx - 1]! : null

	const mutationsByThread = indexPrefixMutations(params.prefixMutations)
	const signals =
		prev !== null ? signalsBetween(mutationsByThread.get(target.thread), prev.seq, target.seq) : []

	let prevTtlMs: number | null = null
	if (prev !== null) {
		let lastTier: WriteTier = '5m'
		for (let i = 0; i < idx; i += 1) {
			const tier = observedWriteTier(threadRequests[i]!)
			if (tier !== null) lastTier = tier
		}
		prevTtlMs = ttlMsForTier(observedWriteTier(prev) ?? lastTier)
	}

	const prevPrompt = prev !== null ? promptTokens(prev.tokens) : null
	const lossTokens = prevPrompt !== null ? prevPrompt - target.tokens.cacheRead : null
	const lossRatio =
		prevPrompt !== null && prevPrompt > 0 && lossTokens !== null ? lossTokens / prevPrompt : null
	const gapMs = prev !== null ? computeGapMs(prev.at, target.at) : null

	const reason: ExplainBreakNotBreakReason =
		target.replayOf !== null
			? 'replay'
			: target.usageTrust !== 'exact' || (prev !== null && prev.usageTrust !== 'exact')
				? 'partial_usage'
				: prev === null
					? 'cold_start'
					: 'cache_hit'

	return {
		status: 'not_a_break',
		requestId: target.id,
		thread: target.thread,
		sessionId,
		seq: target.seq,
		reason,
		prevRequestId: prev?.id ?? null,
		prevPromptTokens: prevPrompt,
		cacheReadTokens: target.tokens.cacheRead,
		lossTokens,
		lossRatio,
		gapMs,
		prevTtlMs,
		signals,
	}
}
