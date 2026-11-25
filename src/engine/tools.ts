import type { Addition, MetricBasis, Request, Thread, ThreadId, TimeRange } from '../domain.ts'
import type { PriceSnapshot } from './cost.ts'
import {
	analyzeLedger,
	canReuseLedger,
	type AdditionLedgerEntry,
	type LedgerAnalysis,
} from './ledger.ts'
import { scaleUsdPerWeek } from './range.ts'

export const TOOLS_GROUP_BY_VALUES = ['tool', 'program', 'mcp'] as const
export type ToolsGroupBy = (typeof TOOLS_GROUP_BY_VALUES)[number]

export const TOOLS_TOP_RESULTS_LIMIT = 20
export const LARGE_TOOL_RESULT_MIN_TOKENS = 10_000

const BUILTIN_SUMMARY_TOOL_NAMES: ReadonlySet<string> = new Set([
	'Bash',
	'Read',
	'Edit',
	'Write',
	'MultiEdit',
	'Grep',
	'Glob',
	'Agent',
	'Skill',
	'WebFetch',
	'WebSearch',
	'NotebookEdit',
	'ToolSearch',
	'TodoWrite',
	'TaskCreate',
	'TaskUpdate',
	'TaskGet',
	'TaskList',
	'TaskOutput',
	'TaskStop',
	'AskUserQuestion',
	'EnterPlanMode',
	'ExitPlanMode',
	'LSP',
])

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

export interface ToolSummaryRow {
	readonly label: string
	readonly calls: number
	readonly ownTokens: number
	readonly carriedTokens: number
	readonly contextTokenShare: number
	readonly amplification: number
	readonly carryCostUsd: number | null
	readonly basis: MetricBasis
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
	readonly spanWeeks: number | null
	readonly totals: ToolsTotals
	readonly rows: readonly ToolGroupRow[]
	readonly toolSummary: readonly ToolSummaryRow[]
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
	readonly range?: TimeRange
	readonly nowMs?: number
}

interface LogicalToolResult {
	readonly index: number
	readonly addition: Addition
	readonly isReplayOnly: boolean
	readonly ownTokens: number
	readonly callTokens: number
	readonly callCostUsd: number | null
	readonly callCostBasis: MetricBasis
	carriedTokens: number
	carryRequests: number
	carryCostUsdSum: number
	hasPricedCarry: boolean
	hasUnpricedCarry: boolean
	hasEstimatedCarry: boolean
	hasAllocatedCarry: boolean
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
	hasUnpricedCarry: boolean
	unpricedCalls: number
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

function groupKeyFor(addition: Addition, by: ToolsGroupBy): string | null {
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

function sanitizedToolLabel(toolName: string): string {
	if (BUILTIN_SUMMARY_TOOL_NAMES.has(toolName)) return toolName
	if (toolName.startsWith('mcp__')) return 'mcp'
	return 'other'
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
		hasUnpricedCarry: false,
		unpricedCalls: 0,
		hasEstimatedCarry: false,
		hasAllocatedCarry: false,
	}
}

function mergeLogicalToolResults(entries: readonly AdditionLedgerEntry[]): LogicalToolResult[] {
	const results: LogicalToolResult[] = []
	const primaryByToolUseId = new Map<string, LogicalToolResult>()

	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i]!
		if (entry.addition.kind !== 'tool_result') continue
		if (entry.introducedOnReplay) continue
		if (!entry.introducedInRange) continue

		const logical: LogicalToolResult = {
			index: i,
			addition: entry.addition,
			isReplayOnly: false,
			ownTokens: entry.ownTokens,
			callTokens: entry.callTokens,
			callCostUsd: entry.callCostUsd,
			callCostBasis: entry.callCostBasis,
			carriedTokens: entry.carriedTokens,
			carryRequests: entry.carryRequests,
			carryCostUsdSum: entry.carryCostUsd ?? 0,
			hasPricedCarry: entry.carryCostUsd !== null && entry.carryRequests > 0,
			hasUnpricedCarry: entry.unpricedCarryRequests > 0,
			hasEstimatedCarry: entry.carryCostBasis === 'estimated' || entry.carryCostUsd === null,
			hasAllocatedCarry: entry.carryCostBasis === 'allocated',
		}
		results.push(logical)
		if (entry.addition.toolUseId !== null && !primaryByToolUseId.has(entry.addition.toolUseId)) {
			primaryByToolUseId.set(entry.addition.toolUseId, logical)
		}
	}

	// Credit fork-replay and pre-range carried results to their logical original (or as carry-only) so in-range carry stays exact.
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i]!
		if (entry.addition.kind !== 'tool_result') continue
		const isCarryOnly = entry.introducedOnReplay || !entry.introducedInRange
		if (!isCarryOnly || entry.carryRequests === 0) continue

		const target =
			entry.addition.toolUseId !== null ? primaryByToolUseId.get(entry.addition.toolUseId) : undefined
		if (target) {
			target.carriedTokens += entry.carriedTokens
			target.carryRequests += entry.carryRequests
			if (entry.carryCostUsd !== null) {
				target.carryCostUsdSum += entry.carryCostUsd
				target.hasPricedCarry = true
			}
			if (entry.unpricedCarryRequests > 0) target.hasUnpricedCarry = true
			if (entry.carryCostBasis === 'estimated' || entry.carryCostUsd === null) {
				target.hasEstimatedCarry = true
			}
			if (entry.carryCostBasis === 'allocated') target.hasAllocatedCarry = true
			continue
		}

		results.push({
			index: i,
			addition: entry.addition,
			isReplayOnly: true,
			ownTokens: 0,
			callTokens: 0,
			callCostUsd: 0,
			callCostBasis: 'allocated',
			carriedTokens: entry.carriedTokens,
			carryRequests: entry.carryRequests,
			carryCostUsdSum: entry.carryCostUsd ?? 0,
			hasPricedCarry: entry.carryCostUsd !== null,
			hasUnpricedCarry: entry.unpricedCarryRequests > 0,
			hasEstimatedCarry: entry.carryCostBasis === 'estimated' || entry.carryCostUsd === null,
			hasAllocatedCarry: entry.carryCostBasis === 'allocated',
		})
	}

	return results
}

function logicalCarryCostUsd(item: LogicalToolResult): number | null {
	if (item.hasPricedCarry) return item.carryCostUsdSum
	if (item.hasUnpricedCarry) return null
	return 0
}

function logicalCarryBasis(item: LogicalToolResult): MetricBasis {
	return combineBasis(item.hasEstimatedCarry || item.hasUnpricedCarry, item.hasAllocatedCarry)
}

function buildRecommendation(
	logicalResults: readonly LogicalToolResult[],
	spanWeeks: number | null,
): ToolsRecommendation {
	const scalePerWeek = (usd: number): number | null => scaleUsdPerWeek(usd, spanWeeks)

	let largeBashCalls = 0
	let largeBashCarryUsd = 0
	let largeBashHasEstimated = false
	let largeBashHasAllocated = false

	const largeByTool = new Map<
		string,
		{ calls: number; carryUsd: number; hasEstimated: boolean; hasAllocated: boolean }
	>()

	for (const item of logicalResults) {
		if (item.isReplayOnly || item.ownTokens < LARGE_TOOL_RESULT_MIN_TOKENS) continue
		const toolName = item.addition.name ?? 'unknown'
		const carry = logicalCarryCostUsd(item) ?? 0
		const basis = logicalCarryBasis(item)
		const isEst = basis === 'estimated' || logicalCarryCostUsd(item) === null
		const isAlloc = basis === 'allocated'

		if (toolName === 'Bash') {
			largeBashCalls += 1
			largeBashCarryUsd += carry
			if (isEst) largeBashHasEstimated = true
			if (isAlloc) largeBashHasAllocated = true
		}

		let bucket = largeByTool.get(toolName)
		if (!bucket) {
			bucket = { calls: 0, carryUsd: 0, hasEstimated: false, hasAllocated: false }
			largeByTool.set(toolName, bucket)
		}
		bucket.calls += 1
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
		if (bucket.carryUsd <= 0 || bucket.calls <= 0) continue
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
		action: 'No tool calls introduced in this range exceeded 10k tokens with priced carry cost.',
		affectedCalls: 0,
		thresholdTokens: LARGE_TOOL_RESULT_MIN_TOKENS,
		grossUsd: 0,
		premiumUsd: 0,
		netUsd: 0,
		netPerWeekUsd: scalePerWeek(0),
		basis: 'exact',
	}
}

export function analyzeTools(params: AnalyzeToolsParams): ToolsAnalysis {
	const by: ToolsGroupBy = params.by ?? 'tool'
	const ledger = canReuseLedger(params.ledger, params.range, params.nowMs)
		? params.ledger
		: analyzeLedger({
				threads: params.threads,
				requests: params.requests,
				additions: params.additions,
				snapshots: params.snapshots,
				range: params.range,
				nowMs: params.nowMs,
			})

	const totalContextTokens = ledger.closure.totalPromptTokens
	const logicalResults = mergeLogicalToolResults(ledger.entries)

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
	let totalHasUnpricedCarry = false
	let totalUnpricedCalls = 0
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
	const summaryBuckets = new Map<
		string,
		{
			calls: number
			ownTokens: number
			carriedTokens: number
			carryUsdSum: number
			priced: number
			unpriced: number
			hasEstimated: boolean
			hasAllocated: boolean
		}
	>()
	const topCandidates: TopToolResultRow[] = []

	for (const item of logicalResults) {
		const { addition } = item
		const toolName = addition.name ?? 'unknown'
		const carryCostUsd = logicalCarryCostUsd(item)
		const carryBasis = logicalCarryBasis(item)

		if (!item.isReplayOnly) {
			totalCalls += 1
			totalOwnTokens += item.ownTokens
			totalCallTokens += item.callTokens
			if (item.callCostUsd === null) {
				totalUnpricedCallCosts += 1
			} else {
				totalCallCostUsdSum += item.callCostUsd
				if (item.callTokens > 0) totalPricedCallCosts += 1
				if (item.callCostBasis === 'estimated') totalEstimatedCallCosts += 1
			}
			if (item.hasUnpricedCarry) totalUnpricedCalls += 1
		}
		totalCarriedTokens += item.carriedTokens

		if (carryCostUsd !== null) {
			totalCarryCostUsdSum += carryCostUsd
			if (item.hasPricedCarry) totalPricedCarry += 1
		}
		if (item.hasUnpricedCarry || carryCostUsd === null) totalHasUnpricedCarry = true
		if (carryBasis === 'estimated') totalHasEstimatedCarry = true
		if (carryBasis === 'allocated') totalHasAllocatedCarry = true

		if (!item.isReplayOnly && addition.image) totalImageCalls += 1
		if (addition.persisted) {
			if (!item.isReplayOnly) {
				totalPersistedCalls += 1
				totalPersistedPreviewChars += addition.chars
				totalPersistedFullBytes += addition.persistedBytes ?? 0
				totalPersistedOwnTokens += item.ownTokens
			}
			totalPersistedCarriedTokens += item.carriedTokens
			if (carryCostUsd !== null) {
				totalPersistedCarryUsdSum += carryCostUsd
				if (item.hasPricedCarry) totalPersistedPriced += 1
			} else {
				totalPersistedUnpriced += 1
			}
			if (carryBasis === 'estimated') totalPersistedHasEstimated = true
			if (carryBasis === 'allocated') totalPersistedHasAllocated = true
		}

		if (toolName === 'Bash') {
			if (!item.isReplayOnly) {
				bashCalls += 1
				bashOwnTokens += item.ownTokens
			}
			bashCarriedTokens += item.carriedTokens
			if (carryCostUsd !== null) {
				bashCarryUsdSum += carryCostUsd
				if (item.hasPricedCarry) bashPriced += 1
			} else {
				bashUnpriced += 1
			}
			if (carryBasis === 'estimated') bashHasEstimated = true
			if (carryBasis === 'allocated') bashHasAllocated = true
		}

		// Always build the full sanitized built-in tool summary before any row cap truncation.
		const sLabel = sanitizedToolLabel(toolName)
		let sBucket = summaryBuckets.get(sLabel)
		if (!sBucket) {
			sBucket = {
				calls: 0,
				ownTokens: 0,
				carriedTokens: 0,
				carryUsdSum: 0,
				priced: 0,
				unpriced: 0,
				hasEstimated: false,
				hasAllocated: false,
			}
			summaryBuckets.set(sLabel, sBucket)
		}
		if (!item.isReplayOnly) {
			sBucket.calls += 1
			sBucket.ownTokens += item.ownTokens
		}
		sBucket.carriedTokens += item.carriedTokens
		if (carryCostUsd !== null) {
			sBucket.carryUsdSum += carryCostUsd
			if (item.hasPricedCarry) sBucket.priced += 1
		} else {
			sBucket.unpriced += 1
		}
		if (carryBasis === 'estimated') sBucket.hasEstimated = true
		if (carryBasis === 'allocated') sBucket.hasAllocated = true

		const key = groupKeyFor(addition, by)
		if (key !== null) {
			let bucket = buckets.get(key)
			if (!bucket) {
				bucket = makeGroupBucket(key)
				buckets.set(key, bucket)
			}
			if (!item.isReplayOnly) {
				bucket.calls += 1
				if (addition.piped === true) bucket.pipedCalls += 1
				if (addition.image) bucket.imageCalls += 1
				if (addition.persisted) {
					bucket.persistedCalls += 1
					bucket.persistedFullBytes += addition.persistedBytes ?? 0
				}
				bucket.callTokens += item.callTokens
				if (item.callCostUsd === null) {
					bucket.unpricedCallCosts += 1
				} else {
					bucket.callCostUsdSum += item.callCostUsd
					if (item.callTokens > 0) bucket.pricedCallCosts += 1
					if (item.callCostBasis === 'estimated') bucket.estimatedCallCosts += 1
				}
				bucket.ownTokens += item.ownTokens
				bucket.ownSamples.push(item.ownTokens)
				if (item.hasUnpricedCarry) bucket.unpricedCalls += 1
			}
			bucket.carriedTokens += item.carriedTokens
			if (carryCostUsd !== null) {
				bucket.carryCostUsdSum += carryCostUsd
				if (item.hasPricedCarry) bucket.pricedCarryCosts += 1
			}
			if (item.hasUnpricedCarry || carryCostUsd === null) bucket.hasUnpricedCarry = true
			if (carryBasis === 'estimated') bucket.hasEstimatedCarry = true
			if (carryBasis === 'allocated') bucket.hasAllocatedCarry = true

			if (!item.isReplayOnly) {
				topCandidates.push({
					id: `${addition.thread}:${addition.seq}:${addition.toolUseId ?? item.index}`,
					thread: addition.thread,
					seq: addition.seq,
					tool: toolName,
					program: addition.key,
					toolUseId: addition.toolUseId,
					chars: addition.chars,
					ownTokens: item.ownTokens,
					carriedTokens: item.carriedTokens,
					amplification: item.ownTokens > 0 ? item.carriedTokens / item.ownTokens : 0,
					carryCostUsd,
					callCostUsd: item.callCostUsd,
					basis: carryBasis,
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
					: bucket.hasUnpricedCarry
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
				unpricedCalls: bucket.unpricedCalls,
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

	const toolSummary: ToolSummaryRow[] = [...summaryBuckets.entries()]
		.map(([label, b]): ToolSummaryRow => ({
			label,
			calls: b.calls,
			ownTokens: b.ownTokens,
			carriedTokens: b.carriedTokens,
			contextTokenShare: totalContextTokens > 0 ? b.carriedTokens / totalContextTokens : 0,
			amplification: b.ownTokens > 0 ? b.carriedTokens / b.ownTokens : 0,
			carryCostUsd: b.priced > 0 ? b.carryUsdSum : b.unpriced > 0 ? null : 0,
			basis: combineBasis(b.hasEstimated, b.hasAllocated),
		}))
		.sort((a, b) => {
			const aCost = a.carryCostUsd ?? -1
			const bCost = b.carryCostUsd ?? -1
			if (bCost !== aCost) return bCost - aCost
			if (b.carriedTokens !== a.carriedTokens) return b.carriedTokens - a.carriedTokens
			return a.label.localeCompare(b.label)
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
		totalPricedCarry > 0 ? totalCarryCostUsdSum : totalHasUnpricedCarry ? null : 0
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
		spanWeeks: ledger.spanWeeks,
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
			unpricedCalls: totalUnpricedCalls,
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
		toolSummary,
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
		recommendation: buildRecommendation(logicalResults, ledger.spanWeeks),
	}
}
