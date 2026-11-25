import {
	ADDITION_KINDS,
	type Addition,
	type AdditionKind,
	type MetricBasis,
	type ModelId,
	type Request,
	type RequestId,
	type Thread,
	type ThreadId,
	type TimeRange,
} from '../domain.ts'
import { promptTokens, resolveRequestTierPrices, type PriceSnapshot, type PriceTier } from './cost.ts'
import { ALL_TIME_RANGE, computeEffectiveSpan, isInTimeRange, timeRangesEqual } from './range.ts'

export type ModelFamily = 'claude' | 'gpt' | 'gemini' | 'other'

export const RATIO_FIT_MIN_CHARS = 2_000
export const LEDGER_CLOSURE_MIN_RATIO = 0.99

const TOKENS_PER_MILLION = 1_000_000
const IMAGE_FALLBACK_TOKENS = 1_600
const LEGACY_STRIPPED_THINKING_MODEL = /^claude-(?:haiku|sonnet|opus)-4-5\b/

const DEFAULT_CLAUDE_RATIOS: Readonly<Record<AdditionKind, number>> = {
	base: 3.0,
	user: 2.3,
	tool_result: 2.37,
	skill_body: 3.15,
	skill_catalog: 2.61,
	injected: 2.61,
	compaction_summary: 3.0,
}

const DEFAULT_NON_CLAUDE_RATIO = 4.0

export interface FittedRatio {
	readonly kind: AdditionKind
	readonly family: ModelFamily
	readonly medianRatio: number
	readonly p25Ratio: number
	readonly p75Ratio: number
	readonly samples: number
	readonly basis: MetricBasis
}

export interface AdditionLedgerEntry {
	readonly addition: Addition
	readonly segment: number
	readonly modelFamily: ModelFamily
	readonly introducedAt: number
	readonly introducedInRange: boolean
	readonly introducedOnReplay: boolean
	readonly ownTokens: number
	readonly ownBasis: MetricBasis
	readonly carriedTokens: number
	readonly carryRequests: number
	readonly carryCostUsd: number | null
	readonly carryCostBasis: MetricBasis
	readonly callTokens: number
	readonly callCostUsd: number | null
	readonly callCostBasis: MetricBasis
	readonly unpricedCarryRequests: number
	readonly derivedCarryRequests: number
}

export interface RequestBandSummary {
	readonly requestId: RequestId
	readonly thread: ThreadId
	readonly seq: number
	readonly segment: number
	readonly promptTokens: number
	readonly ownedPromptTokens: number
	readonly unownedPromptTokens: number
	readonly inputCostUsd: number | null
	readonly ownedInputCostUsd: number | null
	readonly unownedInputCostUsd: number | null
	readonly conservationErrorUsd: number
}

export interface LedgerClosureSummary {
	readonly ok: boolean
	readonly threshold: number
	readonly totalInputCostUsd: number
	readonly ownedInputCostUsd: number
	readonly unownedInputCostUsd: number
	readonly costClosureRatio: number
	readonly totalPromptTokens: number
	readonly ownedPromptTokens: number
	readonly unownedPromptTokens: number
	readonly tokenClosureRatio: number
	readonly pricedInputRequests: number
	readonly unpricedInputRequests: number
	readonly maxRequestConservationErrorUsd: number
	readonly basis: MetricBasis
}

export interface LedgerAnalysis {
	readonly range: TimeRange
	readonly effectiveNowMs: number | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly spanDays: number | null
	readonly spanWeeks: number | null
	readonly ratios: readonly FittedRatio[]
	readonly closure: LedgerClosureSummary
	readonly entries: readonly AdditionLedgerEntry[]
	readonly requestBands: readonly RequestBandSummary[]
}

export function canReuseLedger(
	ledger: LedgerAnalysis | undefined,
	range: TimeRange | undefined,
	nowMs: number | undefined,
): ledger is LedgerAnalysis {
	if (!ledger) return false
	if (!timeRangesEqual(ledger.range, range)) return false
	const targetRange = range ?? ALL_TIME_RANGE
	// Only open-ended `--since <ISO>` (without `--until`) depends on effectiveNowMs for its span.
	if (
		targetRange.kind === 'custom' &&
		targetRange.sinceMs !== null &&
		targetRange.untilMs === null &&
		targetRange.explicitDays === null
	) {
		return ledger.effectiveNowMs === (nowMs ?? null)
	}
	return true
}

export interface AnalyzeLedgerParams {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly range?: TimeRange
	readonly nowMs?: number
}

interface MutableEntryState {
	readonly addition: Addition
	readonly segment: number
	readonly modelFamily: ModelFamily
	readonly introducedAt: number
	readonly introducedInRange: boolean
	readonly introducedOnReplay: boolean
	readonly ownTokens: number
	readonly ownBasis: MetricBasis
	carriedTokens: number
	carryRequests: number
	carryCostUsdSum: number
	pricedCarryRequests: number
	unpricedCarryRequests: number
	derivedCarryRequests: number
	readonly callTokens: number
	readonly callCostUsd: number | null
	readonly callCostBasis: MetricBasis
}

type LiveSpan =
	| { readonly kind: 'addition'; tokens: number; readonly entry: MutableEntryState }
	| { readonly kind: 'assistant_output'; tokens: number }
	| { readonly kind: 'unowned'; tokens: number }

interface ResolvedInputBands {
	readonly snapshotId: string
	readonly readPrice: number
	readonly writePrice: number
	readonly inputPrice: number
	readonly inputCostUsd: number
	readonly usedDerived: boolean
}

interface StepTokenDelta {
	readonly exactDelta: boolean
	readonly rawDelta: number
	readonly retainedOutput: number
	readonly appended: number
}

const FAMILY_ORDER: readonly ModelFamily[] = ['claude', 'gpt', 'gemini', 'other']
const KIND_ORDER_INDEX: Readonly<Record<AdditionKind, number>> = Object.fromEntries(
	ADDITION_KINDS.map((kind, idx) => [kind, idx]),
) as Record<AdditionKind, number>

export function modelFamily(model: ModelId | string): ModelFamily {
	if (model.startsWith('claude-')) return 'claude'
	if (
		model.startsWith('gpt-') ||
		model.startsWith('o1') ||
		model.startsWith('o3') ||
		model.startsWith('o4')
	) {
		return 'gpt'
	}
	if (model.startsWith('gemini-')) return 'gemini'
	return 'other'
}

export function defaultRatioFor(kind: AdditionKind, family: ModelFamily): number {
	return family === 'claude' ? DEFAULT_CLAUDE_RATIOS[kind] : DEFAULT_NON_CLAUDE_RATIO
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0
	if (sorted.length === 1) return sorted[0]!
	const pos = (sorted.length - 1) * p
	const lo = Math.floor(pos)
	const hi = Math.ceil(pos)
	if (lo === hi) return sorted[lo]!
	const weight = pos - lo
	return sorted[lo]! * (1 - weight) + sorted[hi]! * weight
}

function groupRequestsByThread(requests: readonly Request[]): Map<ThreadId, Request[]> {
	const map = new Map<ThreadId, Request[]>()
	for (const req of requests) {
		const list = map.get(req.thread)
		if (list) {
			list.push(req)
		} else {
			map.set(req.thread, [req])
		}
	}
	for (const list of map.values()) {
		list.sort((a, b) => a.seq - b.seq)
	}
	return map
}

function indexAdditionsByThreadAndSeq(
	additions: readonly Addition[],
): Map<ThreadId, Map<number, Addition[]>> {
	const byThread = new Map<ThreadId, Map<number, Addition[]>>()
	for (const addition of additions) {
		let bySeq = byThread.get(addition.thread)
		if (!bySeq) {
			bySeq = new Map<number, Addition[]>()
			byThread.set(addition.thread, bySeq)
		}
		const list = bySeq.get(addition.seq)
		if (list) {
			list.push(addition)
		} else {
			bySeq.set(addition.seq, [addition])
		}
	}
	return byThread
}

function computeStepTokenDelta(
	prev: Request,
	curr: Request,
	stepAdditions: readonly Addition[],
	interveningStubs: readonly Request[] = [],
): StepTokenDelta {
	const rawDelta = promptTokens(curr.tokens) - promptTokens(prev.tokens)
	const exactTrust =
		curr.usageTrust === 'exact' &&
		prev.usageTrust === 'exact' &&
		interveningStubs.every((stub) => stub.usageTrust === 'exact')

	// Legacy Claude 4.5 models strip prior thinking on new user turns while retaining it on tool_result continuations.
	const hasToolContinuation = stepAdditions.some((add) => add.kind === 'tool_result')
	let stripsPriorThinking = false
	let expectedRetainedOutput = 0

	const retainedFrom = (source: Request) => {
		const strips =
			source.tokens.reasoning > 0 &&
			!hasToolContinuation &&
			LEGACY_STRIPPED_THINKING_MODEL.test(source.model)
		if (strips) stripsPriorThinking = true
		return strips
			? Math.max(0, source.tokens.output - source.tokens.reasoning)
			: Math.max(0, source.tokens.output)
	}

	expectedRetainedOutput += retainedFrom(prev)
	for (const stub of interveningStubs) {
		expectedRetainedOutput += retainedFrom(stub)
	}
	const appended = rawDelta - expectedRetainedOutput

	const retainedOutput = exactTrust
		? appended >= 0
			? expectedRetainedOutput
			: Math.max(0, Math.min(expectedRetainedOutput, rawDelta))
		: expectedRetainedOutput

	return {
		exactDelta: exactTrust && !stripsPriorThinking,
		rawDelta,
		retainedOutput,
		appended,
	}
}

export function fitCharsPerTokenRatios(
	requests: readonly Request[],
	additions: readonly Addition[],
): readonly FittedRatio[] {
	const requestsByThread = groupRequestsByThread(requests)
	const additionsByThread = indexAdditionsByThreadAndSeq(additions)
	const samplesByKey = new Map<string, { kind: AdditionKind; family: ModelFamily; values: number[] }>()

	for (const [threadId, threadReqs] of requestsByThread.entries()) {
		const bySeq = additionsByThread.get(threadId)
		if (!bySeq) continue

		let lastPopulated: Request | null = null
		let currentSegment = -1
		let hasPendingStubAdditions = false

		for (const curr of threadReqs) {
			if (curr.segment !== currentSegment) {
				currentSegment = curr.segment
				lastPopulated = null
				hasPendingStubAdditions = false
			}

			const stepAdditions = bySeq.get(curr.seq) ?? []
			const currPrompt = promptTokens(curr.tokens)
			if (currPrompt <= 0) {
				if (stepAdditions.length > 0 || curr.tokens.output > 0) hasPendingStubAdditions = true
				continue
			}

			const prev = lastPopulated
			const hadStubAdditions = hasPendingStubAdditions
			lastPopulated = curr
			hasPendingStubAdditions = false

			if (prev === null || hadStubAdditions || curr.replayOf !== null) continue
			if (stepAdditions.length !== 1) continue

			const single = stepAdditions[0]!
			if (single.image || single.chars < RATIO_FIT_MIN_CHARS) continue

			const delta = computeStepTokenDelta(prev, curr, stepAdditions)
			if (!delta.exactDelta || delta.appended <= 0) continue

			const ratio = single.chars / delta.appended
			if (!Number.isFinite(ratio) || ratio <= 0) continue

			const family = modelFamily(curr.model)
			const mapKey = `${family}:${single.kind}`
			let bucket = samplesByKey.get(mapKey)
			if (!bucket) {
				bucket = { kind: single.kind, family, values: [] }
				samplesByKey.set(mapKey, bucket)
			}
			bucket.values.push(ratio)
		}
	}

	const fitted: FittedRatio[] = []
	for (const bucket of samplesByKey.values()) {
		const sorted = bucket.values.slice().sort((a, b) => a - b)
		fitted.push({
			kind: bucket.kind,
			family: bucket.family,
			medianRatio: percentile(sorted, 0.5),
			p25Ratio: percentile(sorted, 0.25),
			p75Ratio: percentile(sorted, 0.75),
			samples: sorted.length,
			basis: 'exact',
		})
	}

	fitted.sort(
		(a, b) =>
			FAMILY_ORDER.indexOf(a.family) - FAMILY_ORDER.indexOf(b.family) ||
			KIND_ORDER_INDEX[a.kind] - KIND_ORDER_INDEX[b.kind],
	)

	return fitted
}

function buildRatioLookup(fitted: readonly FittedRatio[]): (kind: AdditionKind, family: ModelFamily) => number {
	const byKey = new Map<string, number>()
	for (const item of fitted) {
		byKey.set(`${item.family}:${item.kind}`, item.medianRatio)
	}
	return (kind, family) => byKey.get(`${family}:${kind}`) ?? defaultRatioFor(kind, family)
}

function estimateAdditionWeight(
	addition: Addition,
	family: ModelFamily,
	resolveRatio: (kind: AdditionKind, family: ModelFamily) => number,
): number {
	const textWeight = addition.chars > 0 ? addition.chars / resolveRatio(addition.kind, family) : 0
	const imageWeight = addition.image ? IMAGE_FALLBACK_TOKENS : 0
	return textWeight + imageWeight
}

function overlapLength(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
	const start = Math.max(aStart, bStart)
	const end = Math.min(aEnd, bEnd)
	return end > start ? end - start : 0
}

function resolveInputBands(
	snapshots: readonly PriceSnapshot[],
	request: Request,
): ResolvedInputBands | null {
	const resolved = resolveRequestTierPrices(snapshots, request.model, request.at, request.tokens)
	if (!resolved) return null

	const { prices, derived, snapshotId } = resolved
	const derivedSet = derived.length > 0 ? new Set<PriceTier>(derived) : null
	const r = request.tokens.cacheRead
	const w5 = request.tokens.cacheWrite5m
	const w1 = request.tokens.cacheWrite1h
	const w = w5 + w1
	const u = request.tokens.uncached

	if (r > 0 && prices.cacheRead === null) return null
	if (w5 > 0 && prices.cacheWrite5m === null) return null
	if (w1 > 0 && prices.cacheWrite1h === null) return null
	if (u > 0 && prices.input === null) return null

	const readPrice = prices.cacheRead ?? 0
	const inputPrice = prices.input ?? 0
	const writePrice =
		w === 0
			? 0
			: w5 > 0 && w1 === 0
				? prices.cacheWrite5m!
				: w1 > 0 && w5 === 0
					? prices.cacheWrite1h!
					: (w5 * prices.cacheWrite5m! + w1 * prices.cacheWrite1h!) / w

	let usedDerived = false
	if (r > 0 && derivedSet?.has('cacheRead')) usedDerived = true
	if (w5 > 0 && derivedSet?.has('cacheWrite5m')) usedDerived = true
	if (w1 > 0 && derivedSet?.has('cacheWrite1h')) usedDerived = true
	if (u > 0 && derivedSet?.has('input')) usedDerived = true

	const inputCostUsd =
		(r * readPrice + w5 * (prices.cacheWrite5m ?? 0) + w1 * (prices.cacheWrite1h ?? 0) + u * inputPrice) /
		TOKENS_PER_MILLION

	return {
		snapshotId,
		readPrice,
		writePrice,
		inputPrice,
		inputCostUsd,
		usedDerived,
	}
}

function computeCallAllocation(
	addition: Addition,
	prevRequest: Request | null,
	snapshots: readonly PriceSnapshot[],
	usedSnapshots?: Set<string>,
): {
	readonly callTokens: number
	readonly callCostUsd: number | null
	readonly callCostBasis: MetricBasis
} {
	if (
		addition.kind !== 'tool_result' ||
		addition.callChars <= 0 ||
		prevRequest === null ||
		prevRequest.replayOf !== null
	) {
		return { callTokens: 0, callCostUsd: 0, callCostBasis: 'allocated' }
	}

	const denom = prevRequest.nonThinkingOutputChars ?? 0
	// Reasoning tokens are a subset of tokens.output and are excluded from nonThinkingOutputChars.
	const nonThinkingOutputTokens = Math.max(0, prevRequest.tokens.output - prevRequest.tokens.reasoning)
	if (denom <= 0 || nonThinkingOutputTokens <= 0) {
		return { callTokens: 0, callCostUsd: 0, callCostBasis: 'estimated' }
	}

	const share = Math.min(1, addition.callChars / denom)
	const callTokens = nonThinkingOutputTokens * share

	const resolved = resolveRequestTierPrices(
		snapshots,
		prevRequest.model,
		prevRequest.at,
		prevRequest.tokens,
	)
	if (!resolved || resolved.prices.output === null) {
		return { callTokens, callCostUsd: null, callCostBasis: 'estimated' }
	}

	usedSnapshots?.add(resolved.snapshotId)
	const isDerived = resolved.derived.includes('output')
	const isPartial = prevRequest.usageTrust === 'partial'
	return {
		callTokens,
		callCostUsd: (callTokens * resolved.prices.output) / TOKENS_PER_MILLION,
		callCostBasis: isDerived || isPartial ? 'estimated' : 'allocated',
	}
}

function computeEntryCarryBasis(entry: MutableEntryState): MetricBasis {
	if (
		entry.ownBasis === 'estimated' ||
		entry.unpricedCarryRequests > 0 ||
		entry.derivedCarryRequests > 0
	) {
		return 'estimated'
	}
	return entry.ownBasis
}

function makeMutableEntry(params: {
	readonly addition: Addition
	readonly segment: number
	readonly modelFamily: ModelFamily
	readonly introducedAt: number
	readonly introducedInRange: boolean
	readonly introducedOnReplay: boolean
	readonly ownTokens: number
	readonly ownBasis: MetricBasis
	readonly callTokens: number
	readonly callCostUsd: number | null
	readonly callCostBasis: MetricBasis
}): MutableEntryState {
	return {
		addition: params.addition,
		segment: params.segment,
		modelFamily: params.modelFamily,
		introducedAt: params.introducedAt,
		introducedInRange: params.introducedInRange,
		introducedOnReplay: params.introducedOnReplay,
		ownTokens: params.ownTokens,
		ownBasis: params.ownBasis,
		carriedTokens: 0,
		carryRequests: 0,
		carryCostUsdSum: 0,
		pricedCarryRequests: 0,
		unpricedCarryRequests: 0,
		derivedCarryRequests: 0,
		callTokens: params.callTokens,
		callCostUsd: params.callCostUsd,
		callCostBasis: params.callCostBasis,
	}
}

function cloneSpanWithTokens(span: LiveSpan, tokens: number): LiveSpan {
	if (span.kind === 'addition') {
		return { kind: 'addition', tokens, entry: span.entry }
	}
	if (span.kind === 'assistant_output') {
		return { kind: 'assistant_output', tokens }
	}
	return { kind: 'unowned', tokens }
}

function reconcileLiveSpansToPrompt(
	liveSpans: LiveSpan[],
	currPrompt: number,
	confirmedCacheRead: number,
): LiveSpan[] {
	if (currPrompt <= 0) return []
	const liveSum = liveSpans.reduce((s, span) => s + span.tokens, 0)
	if (liveSum > currPrompt) {
		// Preserve spans inside the confirmed cache-read prefix unchanged; reconcile only the unconfirmed suffix.
		const confirmedPrefix = Math.max(0, Math.min(confirmedCacheRead, currPrompt, liveSum))
		const suffixBudget = Math.max(0, currPrompt - confirmedPrefix)
		const suffixSum = liveSum - confirmedPrefix
		const suffixScale = suffixSum > 0 && suffixBudget > 0 ? suffixBudget / suffixSum : 0

		const retained: LiveSpan[] = []
		let remainingPrefix = confirmedPrefix
		for (const span of liveSpans) {
			if (span.tokens <= 0) continue
			if (remainingPrefix >= span.tokens) {
				remainingPrefix -= span.tokens
				retained.push(span)
				continue
			}
			const keptFromPrefix = remainingPrefix
			const suffixPart = span.tokens - keptFromPrefix
			remainingPrefix = 0
			const nextTokens = keptFromPrefix + suffixPart * suffixScale
			if (nextTokens > 0) {
				retained.push(cloneSpanWithTokens(span, nextTokens))
			}
		}
		return retained
	}
	const gap = currPrompt - liveSum
	if (gap > 0) {
		liveSpans.push({ kind: 'unowned', tokens: gap })
	}
	return liveSpans
}

export function analyzeLedger(params: AnalyzeLedgerParams): LedgerAnalysis {
	const { requests, additions, snapshots } = params
	const ratios = fitCharsPerTokenRatios(requests, additions)
	const resolveRatio = buildRatioLookup(ratios)

	const requestsByThread = groupRequestsByThread(requests)
	const additionsByThread = indexAdditionsByThreadAndSeq(additions)

	const usedSnapshots = new Set<string>()
	const allEntries: MutableEntryState[] = []
	const requestBands: RequestBandSummary[] = []

	let totalInputCostUsd = 0
	let ownedInputCostUsd = 0
	let unownedInputCostUsd = 0
	let totalPromptTokens = 0
	let ownedPromptTokens = 0
	let unownedPromptTokens = 0
	let pricedInputRequests = 0
	let unpricedInputRequests = 0
	let derivedInputRequests = 0
	let maxRequestConservationErrorUsd = 0

	let earliestAt = Number.POSITIVE_INFINITY
	let latestAt = 0

	for (const [threadId, threadReqs] of requestsByThread.entries()) {
		const bySeq = additionsByThread.get(threadId)
		let liveSpans: LiveSpan[] = []
		let currentSegment = -1
		let prevReq: Request | null = null
		let prevChronologicalReq: Request | null = null
		let pendingStubAdditions: {
			readonly addition: Addition
			readonly introducedAt: number
			readonly introducedInRange: boolean
			readonly introducedOnReplay: boolean
			readonly producerReq: Request | null
		}[] = []
		let pendingStubRequests: Request[] = []

		for (const curr of threadReqs) {
			if (curr.segment !== currentSegment) {
				liveSpans = []
				currentSegment = curr.segment
				prevReq = null
				prevChronologicalReq = null
				pendingStubAdditions = []
				pendingStubRequests = []
			}

			const currPrompt = promptTokens(curr.tokens)
			const family = modelFamily(curr.model)
			const rawStepAdditions = bySeq?.get(curr.seq) ?? []
			const introducedOnReplay = curr.replayOf !== null
			const inRange = isInTimeRange(curr.at, params.range)
			const producerReq = prevChronologicalReq

			if (curr.replayOf === null && curr.at > 0 && inRange) {
				if (curr.at < earliestAt) earliestAt = curr.at
				if (curr.at > latestAt) latestAt = curr.at
			}

			// Keep additions and outputs from zero-prompt stubs pending until the next populated request.
			if (currPrompt <= 0) {
				for (const addition of rawStepAdditions) {
					pendingStubAdditions.push({
						addition,
						introducedAt: curr.at,
						introducedInRange: inRange,
						introducedOnReplay,
						producerReq,
					})
				}
				if (prevReq !== null) {
					pendingStubRequests.push(curr)
				}
				prevChronologicalReq = curr
				continue
			}

			const interveningStubs = pendingStubRequests
			pendingStubRequests = []

			const stepItems: readonly {
				readonly addition: Addition
				readonly introducedAt: number
				readonly introducedInRange: boolean
				readonly introducedOnReplay: boolean
				readonly producerReq: Request | null
			}[] =
				pendingStubAdditions.length > 0
					? [
							...pendingStubAdditions,
							...rawStepAdditions.map((addition) => ({
								addition,
								introducedAt: curr.at,
								introducedInRange: inRange,
								introducedOnReplay,
								producerReq,
							})),
						]
					: rawStepAdditions.map((addition) => ({
							addition,
							introducedAt: curr.at,
							introducedInRange: inRange,
							introducedOnReplay,
							producerReq,
						}))
			const stepAdditions = stepItems.map((item) => item.addition)
			pendingStubAdditions = []
			const isNewSegment = prevReq === null

			if (isNewSegment) {
				liveSpans = []

				const nonBaseItems: {
					readonly addition: Addition
					readonly introducedAt: number
					readonly introducedInRange: boolean
					readonly introducedOnReplay: boolean
					readonly producerReq: Request | null
				}[] = []
				const explicitBaseItems: {
					readonly addition: Addition
					readonly introducedAt: number
					readonly introducedInRange: boolean
					readonly introducedOnReplay: boolean
					readonly producerReq: Request | null
				}[] = []
				for (const item of stepItems) {
					if (item.addition.kind === 'base') {
						explicitBaseItems.push(item)
					} else {
						nonBaseItems.push(item)
					}
				}

				const nonBaseEst = nonBaseItems.map((item) =>
					estimateAdditionWeight(item.addition, family, resolveRatio),
				)
				const explicitBaseEst = explicitBaseItems.map((item) =>
					estimateAdditionWeight(item.addition, family, resolveRatio),
				)
				const nonBaseSum = nonBaseEst.reduce((s, v) => s + v, 0)
				const scale = nonBaseSum > currPrompt && currPrompt > 0 ? currPrompt / nonBaseSum : 1
				const scaledNonBaseSum = nonBaseSum * scale
				const baseRemainder = Math.max(0, currPrompt - scaledNonBaseSum)

				if (explicitBaseItems.length > 0) {
					const explicitSum = explicitBaseEst.reduce((s, v) => s + v, 0)
					for (let j = 0; j < explicitBaseItems.length; j += 1) {
						const item = explicitBaseItems[j]!
						const ownTokens =
							explicitSum > 0
								? baseRemainder * (explicitBaseEst[j]! / explicitSum)
								: baseRemainder / explicitBaseItems.length
						const entry = makeMutableEntry({
							addition: item.addition,
							segment: curr.segment,
							modelFamily: family,
							introducedAt: item.introducedAt,
							introducedInRange: item.introducedInRange,
							introducedOnReplay: item.introducedOnReplay,
							ownTokens,
							ownBasis: 'estimated',
							callTokens: 0,
							callCostUsd: 0,
							callCostBasis: 'allocated',
						})
						allEntries.push(entry)
						if (ownTokens > 0) {
							liveSpans.push({ kind: 'addition', tokens: ownTokens, entry })
						}
					}
				} else if (baseRemainder > 0) {
					const syntheticBase: Addition = {
						thread: curr.thread,
						seq: curr.seq,
						kind: 'base',
						name: null,
						key: null,
						toolUseId: null,
						chars: 0,
						callChars: 0,
						image: false,
						persisted: false,
					}
					const entry = makeMutableEntry({
						addition: syntheticBase,
						segment: curr.segment,
						modelFamily: family,
						introducedAt: curr.at,
						introducedInRange: inRange,
						introducedOnReplay,
						ownTokens: baseRemainder,
						ownBasis: 'estimated',
						callTokens: 0,
						callCostUsd: 0,
						callCostBasis: 'allocated',
					})
					allEntries.push(entry)
					liveSpans.push({ kind: 'addition', tokens: baseRemainder, entry })
				}

				for (let j = 0; j < nonBaseItems.length; j += 1) {
					const item = nonBaseItems[j]!
					const ownTokens = nonBaseEst[j]! * scale
					const callAlloc = computeCallAllocation(
						item.addition,
						item.producerReq,
						snapshots,
						item.introducedInRange ? usedSnapshots : undefined,
					)
					const entry = makeMutableEntry({
						addition: item.addition,
						segment: curr.segment,
						modelFamily: family,
						introducedAt: item.introducedAt,
						introducedInRange: item.introducedInRange,
						introducedOnReplay: item.introducedOnReplay,
						ownTokens,
						ownBasis: 'estimated',
						callTokens: callAlloc.callTokens,
						callCostUsd: callAlloc.callCostUsd,
						callCostBasis: callAlloc.callCostBasis,
					})
					allEntries.push(entry)
					if (ownTokens > 0) {
						liveSpans.push({ kind: 'addition', tokens: ownTokens, entry })
					}
				}
			} else {
				const prev = prevReq!
				const delta = computeStepTokenDelta(prev, curr, stepAdditions, interveningStubs)

				// Prior assistant output re-enters the prompt ahead of this step's new additions.
				if (delta.retainedOutput > 0) {
					liveSpans.push({ kind: 'assistant_output', tokens: delta.retainedOutput })
				}

				if (stepItems.length > 0) {
					let assignedTokens: number[]
					let ownBasis: MetricBasis

					if (!delta.exactDelta) {
						ownBasis = 'estimated'
						assignedTokens = stepAdditions.map((add) =>
							estimateAdditionWeight(add, family, resolveRatio),
						)
					} else if (delta.appended <= 0) {
						ownBasis = 'estimated'
						assignedTokens = stepAdditions.map(() => 0)
					} else if (stepAdditions.length === 1) {
						ownBasis = 'exact'
						assignedTokens = [delta.appended]
					} else {
						ownBasis = 'allocated'
						const weights = stepAdditions.map((add) =>
							estimateAdditionWeight(add, family, resolveRatio),
						)
						const totalWeight = weights.reduce((s, w) => s + w, 0)
						assignedTokens =
							totalWeight > 0
								? weights.map((w) => delta.appended * (w / totalWeight))
								: stepAdditions.map(() => delta.appended / stepAdditions.length)
					}

					for (let j = 0; j < stepItems.length; j += 1) {
						const item = stepItems[j]!
						const ownTokens = assignedTokens[j]!
						const callAlloc = computeCallAllocation(
							item.addition,
							item.producerReq,
							snapshots,
							item.introducedInRange ? usedSnapshots : undefined,
						)
						const entry = makeMutableEntry({
							addition: item.addition,
							segment: curr.segment,
							modelFamily: family,
							introducedAt: item.introducedAt,
							introducedInRange: item.introducedInRange,
							introducedOnReplay: item.introducedOnReplay,
							ownTokens,
							ownBasis,
							callTokens: callAlloc.callTokens,
							callCostUsd: callAlloc.callCostUsd,
							callCostBasis: callAlloc.callCostBasis,
						})
						allEntries.push(entry)
						if (ownTokens > 0) {
							liveSpans.push({ kind: 'addition', tokens: ownTokens, entry })
						}
					}
				}
			}

			// Reconcile layout to currPrompt for every request (including replays) so contractions and uncovered growth persist.
			liveSpans = reconcileLiveSpansToPrompt(liveSpans, currPrompt, curr.tokens.cacheRead)

			if (curr.replayOf === null && currPrompt > 0 && inRange) {
				const r = curr.tokens.cacheRead
				const w = curr.tokens.cacheWrite5m + curr.tokens.cacheWrite1h
				const bands = resolveInputBands(snapshots, curr)
				if (bands) {
					usedSnapshots.add(bands.snapshotId)
					pricedInputRequests += 1
					if (bands.usedDerived) derivedInputRequests += 1
				} else {
					unpricedInputRequests += 1
				}

				let cursor = 0
				let reqOwnedTokens = 0
				let reqUnownedTokens = 0
				let reqOwnedCostUsd = 0
				let reqUnownedCostUsd = 0

				for (const span of liveSpans) {
					const spanLen = span.tokens
					if (spanLen <= 0) continue

					const spanStart = cursor
					const spanEnd = cursor + spanLen
					cursor = spanEnd

					const overlapRead = overlapLength(spanStart, spanEnd, 0, r)
					const overlapWrite = overlapLength(spanStart, spanEnd, r, r + w)
					const overlapUncached = overlapLength(spanStart, spanEnd, r + w, currPrompt)
					const spanCost = bands
						? (overlapRead * bands.readPrice +
								overlapWrite * bands.writePrice +
								overlapUncached * bands.inputPrice) /
							TOKENS_PER_MILLION
						: 0

					if (span.kind === 'unowned') {
						reqUnownedTokens += spanLen
						if (bands) reqUnownedCostUsd += spanCost
						continue
					}

					reqOwnedTokens += spanLen
					if (bands) reqOwnedCostUsd += spanCost

					if (span.kind === 'addition') {
						span.entry.carriedTokens += spanLen
						span.entry.carryRequests += 1
						if (bands) {
							span.entry.carryCostUsdSum += spanCost
							span.entry.pricedCarryRequests += 1
							if (bands.usedDerived) span.entry.derivedCarryRequests += 1
						} else {
							span.entry.unpricedCarryRequests += 1
						}
					}
				}

				let conservationErrorUsd = 0
				if (bands) {
					conservationErrorUsd = Math.abs(reqOwnedCostUsd + reqUnownedCostUsd - bands.inputCostUsd)
					if (conservationErrorUsd > maxRequestConservationErrorUsd) {
						maxRequestConservationErrorUsd = conservationErrorUsd
					}

					totalInputCostUsd += bands.inputCostUsd
					ownedInputCostUsd += reqOwnedCostUsd
					unownedInputCostUsd += reqUnownedCostUsd
				}

				totalPromptTokens += currPrompt
				ownedPromptTokens += reqOwnedTokens
				unownedPromptTokens += reqUnownedTokens

				requestBands.push({
					requestId: curr.id,
					thread: curr.thread,
					seq: curr.seq,
					segment: curr.segment,
					promptTokens: currPrompt,
					ownedPromptTokens: reqOwnedTokens,
					unownedPromptTokens: reqUnownedTokens,
					inputCostUsd: bands ? bands.inputCostUsd : null,
					ownedInputCostUsd: bands ? reqOwnedCostUsd : null,
					unownedInputCostUsd: bands ? reqUnownedCostUsd : null,
					conservationErrorUsd,
				})
			}

			prevReq = curr
			prevChronologicalReq = curr
		}
	}

	const entries: AdditionLedgerEntry[] = allEntries.map((entry) => {
		const carryCostUsd =
			entry.pricedCarryRequests > 0
				? entry.carryCostUsdSum
				: entry.unpricedCarryRequests > 0
					? null
					: 0

		return {
			addition: entry.addition,
			segment: entry.segment,
			modelFamily: entry.modelFamily,
			introducedAt: entry.introducedAt,
			introducedInRange: entry.introducedInRange,
			introducedOnReplay: entry.introducedOnReplay,
			ownTokens: entry.ownTokens,
			ownBasis: entry.ownBasis,
			carriedTokens: entry.carriedTokens,
			carryRequests: entry.carryRequests,
			carryCostUsd,
			carryCostBasis: computeEntryCarryBasis(entry),
			callTokens: entry.callTokens,
			callCostUsd: entry.callCostUsd,
			callCostBasis: entry.callCostBasis,
			unpricedCarryRequests: entry.unpricedCarryRequests,
			derivedCarryRequests: entry.derivedCarryRequests,
		}
	})

	const costClosureRatio =
		totalInputCostUsd > 0 ? Math.min(1, ownedInputCostUsd / totalInputCostUsd) : 1
	const tokenClosureRatio =
		totalPromptTokens > 0 ? Math.min(1, ownedPromptTokens / totalPromptTokens) : 1
	const closureOk =
		totalInputCostUsd > 0
			? costClosureRatio >= LEDGER_CLOSURE_MIN_RATIO
			: tokenClosureRatio >= LEDGER_CLOSURE_MIN_RATIO
	const closureBasis: MetricBasis =
		unpricedInputRequests > 0 || derivedInputRequests > 0 ? 'estimated' : 'exact'

	const span = computeEffectiveSpan({
		range: params.range,
		earliestObservedAt: Number.isFinite(earliestAt) ? earliestAt : null,
		latestObservedAt: latestAt > 0 ? latestAt : null,
		nowMs: params.nowMs,
	})

	return {
		range: params.range ?? ALL_TIME_RANGE,
		effectiveNowMs: params.nowMs ?? null,
		priceSnapshotIdsUsed: [...usedSnapshots].sort((a, b) => a.localeCompare(b)),
		spanDays: span.spanDays,
		spanWeeks: span.spanWeeks,
		ratios,
		closure: {
			ok: closureOk,
			threshold: LEDGER_CLOSURE_MIN_RATIO,
			totalInputCostUsd,
			ownedInputCostUsd,
			unownedInputCostUsd,
			costClosureRatio,
			totalPromptTokens,
			ownedPromptTokens,
			unownedPromptTokens,
			tokenClosureRatio,
			pricedInputRequests,
			unpricedInputRequests,
			maxRequestConservationErrorUsd,
			basis: closureBasis,
		},
		entries,
		requestBands,
	}
}
