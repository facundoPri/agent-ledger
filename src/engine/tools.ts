import type { Addition, MetricBasis, Request, Thread, ThreadId } from '../domain.ts'
import type { PriceSnapshot } from './cost.ts'
import { analyzeLedger, type AdditionLedgerEntry, type LedgerAnalysis } from './ledger.ts'

export const TOOLS_GROUP_BY_VALUES = ['tool', 'program', 'mcp'] as const
export type ToolsGroupBy = (typeof TOOLS_GROUP_BY_VALUES)[number]

export const TOOLS_TOP_RESULTS_LIMIT = 20
export const LARGE_TOOL_RESULT_MIN_TOKENS = 10_000

export interface ToolGroupRow {
	readonly key: string
	readonly countsBasis: MetricBasis
	readonly calls: number
	readonly pipedCalls: number
	readonly imageCalls: number
	readonly persistedCalls: number
	readonly persistedFullBytes: number
	readonly callTokens: number
	readonly callCostUsd: number | null
	readonly callCostBasis: MetricBasis
	readonly ownTokens: number
	readonly ownTokensP50: number
	readonly ownTokensP90: number
	readonly carriedTokens: number
	readonly contextTokenShare: number
	readonly amplification: number
	readonly carryCostUsd: number | null
	readonly basis: MetricBasis
	readonly unpricedCalls: number
}

export interface TopToolResultRow {
	readonly id: string
	readonly thread: ThreadId
	readonly seq: number
	readonly tool: string
	readonly program: string | null
	readonly toolUseId: string | null
	readonly chars: number
	readonly ownTokens: number
	readonly carriedTokens: number
	readonly amplification: number
	readonly carryCostUsd: number | null
	readonly callCostUsd: number | null
	readonly basis: MetricBasis
	readonly image: boolean
	readonly persisted: boolean
	readonly persistedBytes: number | null
	readonly piped: boolean
}

export interface PersistedOutputsSummary {
	readonly count: number
	readonly previewChars: number
	readonly fullBytes: number
	readonly ownTokens: number
	readonly carriedTokens: number
	readonly carryCostUsd: number | null
	readonly basis: MetricBasis
}

export type ToolsRecommendationKind = 'filter_bash_output' | 'trim_tool_output' | 'none'

export interface ToolsRecommendation {
	readonly kind: ToolsRecommendationKind
	readonly title: string
	readonly action: string
	readonly affectedCalls: number
	readonly thresholdTokens: number
	readonly grossUsd: number
	readonly premiumUsd: number
	readonly netUsd: number
	readonly netPerWeekUsd: number | null
	readonly basis: MetricBasis
}

export interface ToolsTotals {
	readonly countsBasis: MetricBasis
	readonly calls: number
	readonly totalContextTokens: number
	readonly toolContextTokens: number
	readonly toolContextShare: number
	readonly ownTokens: number
	readonly carriedTokens: number
	readonly amplification: number
	readonly callTokens: number
	readonly callCostUsd: number | null
	readonly callCostBasis: MetricBasis
	readonly carryCostUsd: number | null
	readonly carryCostBasis: MetricBasis
	readonly unpricedCalls: number
	readonly imageCalls: number
	readonly persistedCalls: number
	readonly persistedFullBytes: number
	readonly bashCalls: number
	readonly bashOwnTokens: number
	readonly bashCarriedTokens: number
	readonly bashContextShare: number
	readonly bashAmplification: number
	readonly bashCarryCostUsd: number | null
	readonly bashCarryBasis: MetricBasis
}

export interface ToolsAnalysis {
	readonly by: ToolsGroupBy
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly spanDays: number | null
	readonly totals: ToolsTotals
	readonly rows: readonly ToolGroupRow[]
	readonly topResults: readonly TopToolResultRow[]
	readonly persisted: PersistedOutputsSummary
	readonly recommendation: ToolsRecommendation
}

export interface AnalyzeToolsParams {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly by?: ToolsGroupBy
	readonly ledger?: LedgerAnalysis
}

interface MutableGroupBucket {
	readonly key: string
	calls: number
	pipedCalls: number
	imageCalls: number
	persistedCalls: number
	persistedFullBytes: number
	callTokens: number
	callCostUsdSum: number
	pricedCallCosts: number
	unpricedCallCosts: number
	estimatedCallCosts: number
	ownTokens: number
	readonly ownSamples: number[]
	carriedTokens: number
	carryCostUsdSum: number
	pricedCarryCosts: number
	unpricedCarryCosts: number
	hasEstimatedCarry: boolean
	hasAllocatedCarry: boolean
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

function combineBasis(hasEstimated: boolean, hasAllocated: boolean): MetricBasis {
	if (hasEstimated) return 'estimated'
	if (hasAllocated) return 'allocated'
	return 'exact'
}

function groupKeyFor(entry: AdditionLedgerEntry, by: ToolsGroupBy): string | null {
	const { addition } = entry
	if (addition.kind !== 'tool_result') return null
	const toolName = addition.name ?? 'unknown'
	if (by === 'tool') {
		return toolName
	}
	if (by === 'program') {
		if (toolName !== 'Bash') return null
		return addition.key ?? 'other'
	}
	if (!toolName.startsWith('mcp__')) return null
	return addition.key ?? toolName
}

function makeGroupBucket(key: string): MutableGroupBucket {
	return {
		key,
		calls: 0,
		pipedCalls: 0,
		imageCalls: 0,
		persistedCalls: 0,
		persistedFullBytes: 0,
		callTokens: 0,
		callCostUsdSum: 0,
		pricedCallCosts: 0,
		unpricedCallCosts: 0,
		estimatedCallCosts: 0,
		ownTokens: 0,
		ownSamples: [],
		carriedTokens: 0,
		carryCostUsdSum: 0,
		pricedCarryCosts: 0,
		unpricedCarryCosts: 0,
		hasEstimatedCarry: false,
		hasAllocatedCarry: false,
	}
}

function buildRecommendation(
	toolEntries: readonly AdditionLedgerEntry[],
	spanDays: number | null,
): ToolsRecommendation {
	const scalePerWeek = (usd: number): number | null =>
		spanDays !== null && spanDays >= 1 ? (usd / spanDays) * 7 : null

	let largeBashCalls = 0
	let largeBashCarryUsd = 0
	let largeBashHasEstimated = false
	let largeBashHasAllocated = false

	const largeByTool = new Map<
		string,
		{ calls: number; carryUsd: number; hasEstimated: boolean; hasAllocated: boolean }
	>()

	for (const entry of toolEntries) {
		if (entry.ownTokens < LARGE_TOOL_RESULT_MIN_TOKENS) continue
		if (entry.introducedOnReplay && entry.carryRequests === 0) continue
		const toolName = entry.addition.name ?? 'unknown'
		const carry = entry.carryCostUsd ?? 0
		const isEst = entry.carryCostBasis === 'estimated' || entry.carryCostUsd === null
		const isAlloc = entry.carryCostBasis === 'allocated'
		const callIncrement = entry.introducedOnReplay ? 0 : 1

		if (toolName === 'Bash') {
			largeBashCalls += callIncrement
			largeBashCarryUsd += carry
			if (isEst) largeBashHasEstimated = true
			if (isAlloc) largeBashHasAllocated = true
		}

		let bucket = largeByTool.get(toolName)
		if (!bucket) {
			bucket = { calls: 0, carryUsd: 0, hasEstimated: false, hasAllocated: false }
			largeByTool.set(toolName, bucket)
		}
		bucket.calls += callIncrement
		bucket.carryUsd += carry
		if (isEst) bucket.hasEstimated = true
		if (isAlloc) bucket.hasAllocated = true
	}

	if (largeBashCalls > 0 && largeBashCarryUsd > 0) {
		const netPerWeekUsd = scalePerWeek(largeBashCarryUsd)
		const weeklySuffix =
			netPerWeekUsd !== null ? ` (~$${netPerWeekUsd.toFixed(2)}/week)` : ''
		return {
			kind: 'filter_bash_output',
			title: 'Filter large Bash outputs before returning them to context',
			action: `Bash results over 10k tokens (${largeBashCalls} calls) carry $${largeBashCarryUsd.toFixed(2)}${weeklySuffix}. Pipe test or command output through a filter or write it to a file.`,
			affectedCalls: largeBashCalls,
			thresholdTokens: LARGE_TOOL_RESULT_MIN_TOKENS,
			grossUsd: largeBashCarryUsd,
			premiumUsd: 0,
			netUsd: largeBashCarryUsd,
			netPerWeekUsd,
			basis: combineBasis(largeBashHasEstimated, largeBashHasAllocated),
		}
	}

	let topLargeTool: {
		tool: string
		calls: number
		carryUsd: number
		hasEstimated: boolean
		hasAllocated: boolean
	} | null = null
	for (const [tool, bucket] of largeByTool.entries()) {
		if (bucket.carryUsd <= 0) continue
		if (!topLargeTool || bucket.carryUsd > topLargeTool.carryUsd) {
			topLargeTool = { tool, ...bucket }
		}
	}

	if (topLargeTool) {
		const netPerWeekUsd = scalePerWeek(topLargeTool.carryUsd)
		const weeklySuffix =
			netPerWeekUsd !== null ? ` (~$${netPerWeekUsd.toFixed(2)}/week)` : ''
		return {
			kind: 'trim_tool_output',
			title: `Limit oversized ${topLargeTool.tool} outputs`,
			action: `${topLargeTool.tool} results over 10k tokens (${topLargeTool.calls} calls) carry $${topLargeTool.carryUsd.toFixed(2)}${weeklySuffix}. Request smaller ranges or filter output before returning it to context.`,
			affectedCalls: topLargeTool.calls,
			thresholdTokens: LARGE_TOOL_RESULT_MIN_TOKENS,
			grossUsd: topLargeTool.carryUsd,
			premiumUsd: 0,
			netUsd: topLargeTool.carryUsd,
			netPerWeekUsd,
			basis: combineBasis(topLargeTool.hasEstimated, topLargeTool.hasAllocated),
		}
	}

	return {
		kind: 'none',
		title: 'No oversized tool results detected',
		action: 'No tool results exceeded 10k tokens with priced carry cost in this range.',
		affectedCalls: 0,
		thresholdTokens: LARGE_TOOL_RESULT_MIN_TOKENS,
		grossUsd: 0,
		premiumUsd: 0,
		netUsd: 0,
		netPerWeekUsd: spanDays !== null && spanDays >= 1 ? 0 : null,
		basis: 'exact',
	}
}

export function analyzeTools(params: AnalyzeToolsParams): ToolsAnalysis {
	const by: ToolsGroupBy = params.by ?? 'tool'
	const ledger =
		params.ledger ??
		analyzeLedger({
			threads: params.threads,
			requests: params.requests,
			additions: params.additions,
			snapshots: params.snapshots,
		})

	const totalContextTokens = ledger.closure.totalPromptTokens
	const toolEntries = ledger.entries.filter((entry) => entry.addition.kind === 'tool_result')

	let totalCalls = 0
	let totalOwnTokens = 0
	let totalCarriedTokens = 0
	let totalCallTokens = 0
	let totalCallCostUsdSum = 0
	let totalPricedCallCosts = 0
	let totalUnpricedCallCosts = 0
	let totalEstimatedCallCosts = 0
	let totalCarryCostUsdSum = 0
	let totalPricedCarry = 0
	let totalUnpricedCarry = 0
	let totalHasEstimatedCarry = false
	let totalHasAllocatedCarry = false
	let totalImageCalls = 0
	let totalPersistedCalls = 0
	let totalPersistedPreviewChars = 0
	let totalPersistedFullBytes = 0
	let totalPersistedOwnTokens = 0
	let totalPersistedCarriedTokens = 0
	let totalPersistedCarryUsdSum = 0
	let totalPersistedPriced = 0
	let totalPersistedUnpriced = 0
	let totalPersistedHasEstimated = false
	let totalPersistedHasAllocated = false

	let bashCalls = 0
	let bashOwnTokens = 0
	let bashCarriedTokens = 0
	let bashCarryUsdSum = 0
	let bashPriced = 0
	let bashUnpriced = 0
	let bashHasEstimated = false
	let bashHasAllocated = false

	const buckets = new Map<string, MutableGroupBucket>()
	const topCandidates: TopToolResultRow[] = []

	for (let i = 0; i < toolEntries.length; i += 1) {
		const entry = toolEntries[i]!
		const { addition } = entry
		const toolName = addition.name ?? 'unknown'

		const isReplayCopy = entry.introducedOnReplay
		// Skip replay copies that never carried into any non-replay request in the forked thread.
		if (isReplayCopy && entry.carryRequests === 0) continue

		if (!isReplayCopy) {
			totalCalls += 1
			totalOwnTokens += entry.ownTokens
			totalCallTokens += entry.callTokens
		}
		totalCarriedTokens += entry.carriedTokens

		if (!isReplayCopy) {
			if (entry.callCostUsd === null) {
				totalUnpricedCallCosts += 1
			} else {
				totalCallCostUsdSum += entry.callCostUsd
				if (entry.callTokens > 0) totalPricedCallCosts += 1
				if (entry.callCostBasis === 'estimated') totalEstimatedCallCosts += 1
			}
		}

		if (entry.carryCostUsd === null) {
			totalUnpricedCarry += 1
			totalHasEstimatedCarry = true
		} else {
			totalCarryCostUsdSum += entry.carryCostUsd
			totalPricedCarry += 1
			if (entry.carryCostBasis === 'estimated') totalHasEstimatedCarry = true
			if (entry.carryCostBasis === 'allocated') totalHasAllocatedCarry = true
		}

		if (!isReplayCopy && addition.image) totalImageCalls += 1
		if (addition.persisted) {
			if (!isReplayCopy) {
				totalPersistedCalls += 1
				totalPersistedPreviewChars += addition.chars
				totalPersistedFullBytes += addition.persistedBytes ?? 0
				totalPersistedOwnTokens += entry.ownTokens
			}
			totalPersistedCarriedTokens += entry.carriedTokens
			if (entry.carryCostUsd === null) {
				totalPersistedUnpriced += 1
				totalPersistedHasEstimated = true
			} else {
				totalPersistedCarryUsdSum += entry.carryCostUsd
				totalPersistedPriced += 1
				if (entry.carryCostBasis === 'estimated') totalPersistedHasEstimated = true
				if (entry.carryCostBasis === 'allocated') totalPersistedHasAllocated = true
			}
		}

		if (toolName === 'Bash') {
			if (!isReplayCopy) {
				bashCalls += 1
				bashOwnTokens += entry.ownTokens
			}
			bashCarriedTokens += entry.carriedTokens
			if (entry.carryCostUsd === null) {
				bashUnpriced += 1
				bashHasEstimated = true
			} else {
				bashCarryUsdSum += entry.carryCostUsd
				bashPriced += 1
				if (entry.carryCostBasis === 'estimated') bashHasEstimated = true
				if (entry.carryCostBasis === 'allocated') bashHasAllocated = true
			}
		}

		const key = groupKeyFor(entry, by)
		if (key !== null) {
			let bucket = buckets.get(key)
			if (!bucket) {
				bucket = makeGroupBucket(key)
				buckets.set(key, bucket)
			}
			if (!isReplayCopy) {
				bucket.calls += 1
				if (addition.piped === true) bucket.pipedCalls += 1
				if (addition.image) bucket.imageCalls += 1
				if (addition.persisted) {
					bucket.persistedCalls += 1
					bucket.persistedFullBytes += addition.persistedBytes ?? 0
				}
				bucket.callTokens += entry.callTokens
				if (entry.callCostUsd === null) {
					bucket.unpricedCallCosts += 1
				} else {
					bucket.callCostUsdSum += entry.callCostUsd
					if (entry.callTokens > 0) bucket.pricedCallCosts += 1
					if (entry.callCostBasis === 'estimated') bucket.estimatedCallCosts += 1
				}
				bucket.ownTokens += entry.ownTokens
				bucket.ownSamples.push(entry.ownTokens)
			}
			bucket.carriedTokens += entry.carriedTokens
			if (entry.carryCostUsd === null) {
				bucket.unpricedCarryCosts += 1
				bucket.hasEstimatedCarry = true
			} else {
				bucket.carryCostUsdSum += entry.carryCostUsd
				bucket.pricedCarryCosts += 1
				if (entry.carryCostBasis === 'estimated') bucket.hasEstimatedCarry = true
				if (entry.carryCostBasis === 'allocated') bucket.hasAllocatedCarry = true
			}

			if (!isReplayCopy) {
				topCandidates.push({
					id: `${addition.thread}:${addition.seq}:${addition.toolUseId ?? i}`,
					thread: addition.thread,
					seq: addition.seq,
					tool: toolName,
					program: addition.key,
					toolUseId: addition.toolUseId,
					chars: addition.chars,
					ownTokens: entry.ownTokens,
					carriedTokens: entry.carriedTokens,
					amplification: entry.ownTokens > 0 ? entry.carriedTokens / entry.ownTokens : 0,
					carryCostUsd: entry.carryCostUsd,
					callCostUsd: entry.callCostUsd,
					basis: entry.carryCostBasis,
					image: addition.image,
					persisted: addition.persisted,
					persistedBytes: addition.persistedBytes ?? null,
					piped: addition.piped === true,
				})
			}
		}
	}

	const rows: ToolGroupRow[] = [...buckets.values()]
		.map((bucket): ToolGroupRow => {
			const sortedOwn = bucket.ownSamples.slice().sort((a, b) => a - b)
			const carryCostUsd =
				bucket.pricedCarryCosts > 0
					? bucket.carryCostUsdSum
					: bucket.unpricedCarryCosts > 0
						? null
						: 0
			const callCostUsd =
				bucket.pricedCallCosts > 0
					? bucket.callCostUsdSum
					: bucket.unpricedCallCosts > 0
						? null
						: 0
			const callCostBasis: MetricBasis =
				bucket.unpricedCallCosts > 0 || bucket.estimatedCallCosts > 0 ? 'estimated' : 'allocated'

			return {
				key: bucket.key,
				countsBasis: 'exact',
				calls: bucket.calls,
				pipedCalls: bucket.pipedCalls,
				imageCalls: bucket.imageCalls,
				persistedCalls: bucket.persistedCalls,
				persistedFullBytes: bucket.persistedFullBytes,
				callTokens: bucket.callTokens,
				callCostUsd,
				callCostBasis,
				ownTokens: bucket.ownTokens,
				ownTokensP50: percentile(sortedOwn, 0.5),
				ownTokensP90: percentile(sortedOwn, 0.9),
				carriedTokens: bucket.carriedTokens,
				contextTokenShare:
					totalContextTokens > 0 ? bucket.carriedTokens / totalContextTokens : 0,
				amplification: bucket.ownTokens > 0 ? bucket.carriedTokens / bucket.ownTokens : 0,
				carryCostUsd,
				basis: combineBasis(bucket.hasEstimatedCarry, bucket.hasAllocatedCarry),
				unpricedCalls: bucket.unpricedCarryCosts,
			}
		})
		.sort((a, b) => {
			const aCost = a.carryCostUsd ?? -1
			const bCost = b.carryCostUsd ?? -1
			if (bCost !== aCost) return bCost - aCost
			if (b.carriedTokens !== a.carriedTokens) return b.carriedTokens - a.carriedTokens
			if (b.calls !== a.calls) return b.calls - a.calls
			return a.key.localeCompare(b.key)
		})

	topCandidates.sort((a, b) => {
		const aCost = a.carryCostUsd ?? -1
		const bCost = b.carryCostUsd ?? -1
		if (bCost !== aCost) return bCost - aCost
		if (b.carriedTokens !== a.carriedTokens) return b.carriedTokens - a.carriedTokens
		if (b.ownTokens !== a.ownTokens) return b.ownTokens - a.ownTokens
		return a.id.localeCompare(b.id)
	})

	const totalCarryCostUsd =
		totalPricedCarry > 0 ? totalCarryCostUsdSum : totalUnpricedCarry > 0 ? null : 0
	const totalCallCostUsd =
		totalPricedCallCosts > 0 ? totalCallCostUsdSum : totalUnpricedCallCosts > 0 ? null : 0
	const totalCallCostBasis: MetricBasis =
		totalUnpricedCallCosts > 0 || totalEstimatedCallCosts > 0 ? 'estimated' : 'allocated'
	const bashCarryCostUsd = bashPriced > 0 ? bashCarryUsdSum : bashUnpriced > 0 ? null : 0
	const persistedCarryCostUsd =
		totalPersistedPriced > 0
			? totalPersistedCarryUsdSum
			: totalPersistedUnpriced > 0
				? null
				: 0

	return {
		by,
		priceSnapshotIdsUsed: ledger.priceSnapshotIdsUsed,
		spanDays: ledger.spanDays,
		totals: {
			countsBasis: 'exact',
			calls: totalCalls,
			totalContextTokens,
			toolContextTokens: totalCarriedTokens,
			toolContextShare: totalContextTokens > 0 ? totalCarriedTokens / totalContextTokens : 0,
			ownTokens: totalOwnTokens,
			carriedTokens: totalCarriedTokens,
			amplification: totalOwnTokens > 0 ? totalCarriedTokens / totalOwnTokens : 0,
			callTokens: totalCallTokens,
			callCostUsd: totalCallCostUsd,
			callCostBasis: totalCallCostBasis,
			carryCostUsd: totalCarryCostUsd,
			carryCostBasis: combineBasis(totalHasEstimatedCarry, totalHasAllocatedCarry),
			unpricedCalls: totalUnpricedCarry,
			imageCalls: totalImageCalls,
			persistedCalls: totalPersistedCalls,
			persistedFullBytes: totalPersistedFullBytes,
			bashCalls,
			bashOwnTokens,
			bashCarriedTokens,
			bashContextShare: totalContextTokens > 0 ? bashCarriedTokens / totalContextTokens : 0,
			bashAmplification: bashOwnTokens > 0 ? bashCarriedTokens / bashOwnTokens : 0,
			bashCarryCostUsd,
			bashCarryBasis: combineBasis(bashHasEstimated, bashHasAllocated),
		},
		rows,
		topResults: topCandidates.slice(0, TOOLS_TOP_RESULTS_LIMIT),
		persisted: {
			count: totalPersistedCalls,
			previewChars: totalPersistedPreviewChars,
			fullBytes: totalPersistedFullBytes,
			ownTokens: totalPersistedOwnTokens,
			carriedTokens: totalPersistedCarriedTokens,
			carryCostUsd: persistedCarryCostUsd,
			basis: combineBasis(totalPersistedHasEstimated, totalPersistedHasAllocated),
		},
		recommendation: buildRecommendation(toolEntries, ledger.spanDays),
	}
}
