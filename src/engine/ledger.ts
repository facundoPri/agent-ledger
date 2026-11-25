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
} from '../domain.ts'
import { promptTokens, resolveRequestTierPrices, type PriceSnapshot, type PriceTier } from './cost.ts'

export type ModelFamily = 'claude' | 'gpt' | 'gemini' | 'other'

export const RATIO_FIT_MIN_CHARS = 2_000
export const LEDGER_CLOSURE_MIN_RATIO = 0.99

const TOKENS_PER_MILLION = 1_000_000
const MS_PER_DAY = 24 * 60 * 60 * 1_000
const IMAGE_FALLBACK_TOKENS = 1_600

const DEFAULT_CLAUDE_RATIOS: Readonly<Record<AdditionKind, number>> = {
	base: 3.0,
	user: 2.3,
	tool_result: 2.37,
	skill_body: 3.15,
	skill_catalog: 3.15,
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
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly spanDays: number | null
	readonly ratios: readonly FittedRatio[]
	readonly closure: LedgerClosureSummary
	readonly entries: readonly AdditionLedgerEntry[]
	readonly requestBands: readonly RequestBandSummary[]
}

export interface AnalyzeLedgerParams {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly snapshots: readonly PriceSnapshot[]
}

interface MutableEntryState {
	readonly addition: Addition
	readonly segment: number
	readonly modelFamily: ModelFamily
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

interface LiveSpan {
	readonly tokens: number
	readonly entry: MutableEntryState | null
}

interface ResolvedInputBands {
	readonly snapshotId: string
	readonly readPrice: number
	readonly writePrice: number
	readonly inputPrice: number
	readonly inputCostUsd: number
	readonly usedDerived: boolean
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

		for (let i = 1; i < threadReqs.length; i += 1) {
			const prev = threadReqs[i - 1]!
			const curr = threadReqs[i]!
			if (curr.segment !== prev.segment) continue
			if (curr.replayOf !== null) continue
			if (curr.usageTrust !== 'exact' || prev.usageTrust !== 'exact') continue

			const stepAdditions = bySeq.get(curr.seq)
			if (!stepAdditions || stepAdditions.length !== 1) continue

			const single = stepAdditions[0]!
			if (single.image || single.chars < RATIO_FIT_MIN_CHARS) continue

			const appended = promptTokens(curr.tokens) - promptTokens(prev.tokens) - prev.tokens.output
			if (appended <= 0) continue

			const ratio = single.chars / appended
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
	if (addition.chars > 0) {
		return addition.chars / resolveRatio(addition.kind, family)
	}
	return addition.image ? IMAGE_FALLBACK_TOKENS : 0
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
	usedSnapshots: Set<string>,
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
	if (denom <= 0 || prevRequest.tokens.output <= 0) {
		return { callTokens: 0, callCostUsd: 0, callCostBasis: 'estimated' }
	}

	const share = Math.min(1, addition.callChars / denom)
	const callTokens = prevRequest.tokens.output * share

	const resolved = resolveRequestTierPrices(
		snapshots,
		prevRequest.model,
		prevRequest.at,
		prevRequest.tokens,
	)
	if (!resolved || resolved.prices.output === null) {
		return { callTokens, callCostUsd: null, callCostBasis: 'estimated' }
	}

	usedSnapshots.add(resolved.snapshotId)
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

		for (const curr of threadReqs) {
			const isNewSegment = prevReq === null || curr.segment !== currentSegment
			const currPrompt = promptTokens(curr.tokens)
			const family = modelFamily(curr.model)
			const stepAdditions = bySeq?.get(curr.seq) ?? []

			if (curr.replayOf === null && curr.at > 0) {
				if (curr.at < earliestAt) earliestAt = curr.at
				if (curr.at > latestAt) latestAt = curr.at
			}

			if (isNewSegment) {
				liveSpans = []
				currentSegment = curr.segment

				const nonBaseAdditions: Addition[] = []
				const explicitBaseAdditions: Addition[] = []
				for (const add of stepAdditions) {
					if (add.kind === 'base') {
						explicitBaseAdditions.push(add)
					} else {
						nonBaseAdditions.push(add)
					}
				}

				const nonBaseEst = nonBaseAdditions.map((add) =>
					estimateAdditionWeight(add, family, resolveRatio),
				)
				const explicitBaseEst = explicitBaseAdditions.map((add) =>
					estimateAdditionWeight(add, family, resolveRatio),
				)
				const nonBaseSum = nonBaseEst.reduce((s, v) => s + v, 0)
				const scale = nonBaseSum > currPrompt && currPrompt > 0 ? currPrompt / nonBaseSum : 1
				const scaledNonBaseSum = nonBaseSum * scale
				const baseRemainder = Math.max(0, currPrompt - scaledNonBaseSum)

				if (explicitBaseAdditions.length > 0) {
					const explicitSum = explicitBaseEst.reduce((s, v) => s + v, 0)
					for (let j = 0; j < explicitBaseAdditions.length; j += 1) {
						const add = explicitBaseAdditions[j]!
						const ownTokens =
							explicitSum > 0
								? baseRemainder * (explicitBaseEst[j]! / explicitSum)
								: baseRemainder / explicitBaseAdditions.length
						const entry: MutableEntryState = {
							addition: add,
							segment: curr.segment,
							modelFamily: family,
							introducedOnReplay: curr.replayOf !== null,
							ownTokens,
							ownBasis: 'estimated',
							carriedTokens: 0,
							carryRequests: 0,
							carryCostUsdSum: 0,
							pricedCarryRequests: 0,
							unpricedCarryRequests: 0,
							derivedCarryRequests: 0,
							callTokens: 0,
							callCostUsd: 0,
							callCostBasis: 'allocated',
						}
						allEntries.push(entry)
						if (ownTokens > 0) {
							liveSpans.push({ tokens: ownTokens, entry })
						}
					}
				} else if (baseRemainder > 0) {
					liveSpans.push({ tokens: baseRemainder, entry: null })
				}

				for (let j = 0; j < nonBaseAdditions.length; j += 1) {
					const add = nonBaseAdditions[j]!
					const ownTokens = nonBaseEst[j]! * scale
					const callAlloc = computeCallAllocation(add, null, snapshots, usedSnapshots)
					const entry: MutableEntryState = {
						addition: add,
						segment: curr.segment,
						modelFamily: family,
						introducedOnReplay: curr.replayOf !== null,
						ownTokens,
						ownBasis: 'estimated',
						carriedTokens: 0,
						carryRequests: 0,
						carryCostUsdSum: 0,
						pricedCarryRequests: 0,
						unpricedCarryRequests: 0,
						derivedCarryRequests: 0,
						callTokens: callAlloc.callTokens,
						callCostUsd: callAlloc.callCostUsd,
						callCostBasis: callAlloc.callCostBasis,
					}
					allEntries.push(entry)
					if (ownTokens > 0) {
						liveSpans.push({ tokens: ownTokens, entry })
					}
				}
			} else {
				const prev = prevReq!
				const prevPrompt = promptTokens(prev.tokens)
				const exactStep = curr.usageTrust === 'exact' && prev.usageTrust === 'exact'
				const rawDelta = currPrompt - prevPrompt
				const appended = rawDelta - prev.tokens.output

				// Prior assistant output re-enters the prompt ahead of this step's new additions.
				const assistantReentryTokens = exactStep
					? appended >= 0
						? prev.tokens.output
						: Math.max(0, Math.min(prev.tokens.output, rawDelta))
					: Math.max(0, prev.tokens.output)
				if (assistantReentryTokens > 0) {
					liveSpans.push({ tokens: assistantReentryTokens, entry: null })
				}

				if (stepAdditions.length > 0) {
					let assignedTokens: number[]
					let ownBasis: MetricBasis

					if (!exactStep) {
						ownBasis = 'estimated'
						assignedTokens = stepAdditions.map((add) =>
							estimateAdditionWeight(add, family, resolveRatio),
						)
					} else if (appended <= 0) {
						ownBasis = 'estimated'
						assignedTokens = stepAdditions.map(() => 0)
					} else if (stepAdditions.length === 1) {
						ownBasis = 'exact'
						assignedTokens = [appended]
					} else {
						ownBasis = 'allocated'
						const weights = stepAdditions.map((add) =>
							estimateAdditionWeight(add, family, resolveRatio),
						)
						const totalWeight = weights.reduce((s, w) => s + w, 0)
						assignedTokens =
							totalWeight > 0
								? weights.map((w) => appended * (w / totalWeight))
								: stepAdditions.map(() => appended / stepAdditions.length)
					}

					for (let j = 0; j < stepAdditions.length; j += 1) {
						const add = stepAdditions[j]!
						const ownTokens = assignedTokens[j]!
						const callAlloc = computeCallAllocation(add, prev, snapshots, usedSnapshots)
						const entry: MutableEntryState = {
							addition: add,
							segment: curr.segment,
							modelFamily: family,
							introducedOnReplay: curr.replayOf !== null,
							ownTokens,
							ownBasis,
							carriedTokens: 0,
							carryRequests: 0,
							carryCostUsdSum: 0,
							pricedCarryRequests: 0,
							unpricedCarryRequests: 0,
							derivedCarryRequests: 0,
							callTokens: callAlloc.callTokens,
							callCostUsd: callAlloc.callCostUsd,
							callCostBasis: callAlloc.callCostBasis,
						}
						allEntries.push(entry)
						if (ownTokens > 0) {
							liveSpans.push({ tokens: ownTokens, entry })
						}
					}
				}
			}

			if (curr.replayOf === null && currPrompt > 0) {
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

				const liveSum = liveSpans.reduce((s, span) => s + span.tokens, 0)
				const spanScale = liveSum > currPrompt ? currPrompt / liveSum : 1

				let cursor = 0
				let reqOwnedTokens = 0
				let reqOwnedCostUsd = 0

				for (const span of liveSpans) {
					const spanLen = span.tokens * spanScale
					if (spanLen <= 0) continue

					const spanStart = cursor
					const spanEnd = cursor + spanLen
					cursor = spanEnd
					reqOwnedTokens += spanLen

					const overlapRead = overlapLength(spanStart, spanEnd, 0, r)
					const overlapWrite = overlapLength(spanStart, spanEnd, r, r + w)
					const overlapUncached = overlapLength(spanStart, spanEnd, r + w, currPrompt)

					if (bands) {
						const spanCost =
							(overlapRead * bands.readPrice +
								overlapWrite * bands.writePrice +
								overlapUncached * bands.inputPrice) /
							TOKENS_PER_MILLION
						reqOwnedCostUsd += spanCost

						if (span.entry) {
							span.entry.carriedTokens += spanLen
							span.entry.carryRequests += 1
							span.entry.carryCostUsdSum += spanCost
							span.entry.pricedCarryRequests += 1
							if (bands.usedDerived) span.entry.derivedCarryRequests += 1
						}
					} else if (span.entry) {
						span.entry.carriedTokens += spanLen
						span.entry.carryRequests += 1
						span.entry.unpricedCarryRequests += 1
					}
				}

				const reqUnownedTokens = Math.max(0, currPrompt - cursor)
				let reqUnownedCostUsd: number | null = null
				let conservationErrorUsd = 0

				if (bands) {
					const unownedRead = overlapLength(cursor, currPrompt, 0, r)
					const unownedWrite = overlapLength(cursor, currPrompt, r, r + w)
					const unownedUncached = overlapLength(cursor, currPrompt, r + w, currPrompt)
					reqUnownedCostUsd =
						(unownedRead * bands.readPrice +
							unownedWrite * bands.writePrice +
							unownedUncached * bands.inputPrice) /
						TOKENS_PER_MILLION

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
					unownedInputCostUsd: reqUnownedCostUsd,
					conservationErrorUsd,
				})
			}

			prevReq = curr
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

	const spanDays =
		Number.isFinite(earliestAt) && latestAt > earliestAt
			? Math.max(1, (latestAt - earliestAt) / MS_PER_DAY)
			: null

	return {
		priceSnapshotIdsUsed: [...usedSnapshots].sort((a, b) => a.localeCompare(b)),
		spanDays,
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
