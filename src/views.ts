import type {
	Addition,
	Catalog,
	ClaudeThreadClass,
	CostStateObservation,
	Dispatch,
	Evidence,
	MetricBasis,
	ModelId,
	ParseErrorRecord,
	PrefixMutationEvent,
	Provider,
	Request,
	RequestId,
	SessionFacts,
	SkillCatalogStats,
	SkillInvocation,
	Thread,
	ThreadId,
	TimeRange,
	TimelineFacts,
	TokenCounts,
} from './domain.ts'
import {
	analyzeCacheBreaks,
	explainCacheBreak,
	type CacheBreakEvent,
	type CacheCauseRow,
	type CacheRecommendation,
	type CacheThreadClassRow,
	type ExplainBreakResult,
	type IdleResumeSummary,
	type IdleResumeThread,
	type TtlCounterfactualRow,
	type WriteSplitSummary,
} from './engine/breaks.ts'
import {
	checkCostStatePrices,
	priceRequest,
	promptTokens,
	type CostStateCheckResult,
	type PriceSnapshot,
} from './engine/cost.ts'
import {
	analyzeLedger,
	canReuseLedger,
	type FittedRatio,
	type LedgerAnalysis,
	type LedgerClosureSummary,
} from './engine/ledger.ts'
import { ALL_TIME_RANGE, isBoundedTimeRange, isInTimeRange } from './engine/range.ts'
import {
	analyzeSkills,
	type SkillNameMatchSummary,
	type SkillRow,
	type SkillsRecommendation,
	type SkillsThreadClassSplit,
	type SkillsTotals,
} from './engine/skills.ts'
import { buildSessionRow, buildSessionView as buildSessionModel, costOf, type CostFigure, type SessionRow, type SessionViewModel } from './engine/session-view.ts'
import type { RepoRoot } from './engine/project.ts'
import type { PriceWarning } from './prices/load.ts'
import { buildTimelineDoctor, type TimelineDoctor } from './engine/timeline-doctor.ts'
import {
	analyzeTools,
	type PersistedOutputsSummary,
	type ToolGroupRow,
	type ToolsGroupBy,
	type ToolsRecommendation,
	type ToolsTotals,
	type ToolSummaryRow,
	type TopToolResultRow,
} from './engine/tools.ts'
import {
	analyzeWaste,
	type WasteDriver,
	type WasteTotals,
} from './engine/waste.ts'
import {
	analyzeWork,
	explainRef,
	type ExplainRefResult,
	type WorkRecommendation,
	type WorkRow,
	type WorkRowKey,
	type WorkTotals,
} from './engine/work.ts'

export type SummaryThreadClass = ClaudeThreadClass | 'other'

export interface SummaryTokenTotals {
	readonly uncached: number
	readonly cacheRead: number
	readonly cacheWrite5m: number
	readonly cacheWrite1h: number
	readonly output: number
	readonly reasoning: number
	readonly prompt: number
	readonly total: number
	readonly basis: MetricBasis
}

export interface SummaryModelRow {
	readonly model: ModelId
	readonly provider: Provider
	readonly isClaudeFamily: boolean
	readonly countsBasis: MetricBasis
	readonly requests: number
	readonly replays: number
	readonly tokens: SummaryTokenTotals
	readonly costUsd: number | null
	readonly costBasis: MetricBasis
	readonly pricedRequests: number
	readonly unpricedRequests: number
	readonly derivedPriceRequests: number
	readonly largePromptRequests: number
	readonly partialUsageRequests: number
}

export interface SummaryThreadClassRow {
	readonly threadClass: SummaryThreadClass
	readonly countsBasis: MetricBasis
	readonly threads: number
	readonly requests: number
	readonly replays: number
	readonly tokens: SummaryTokenTotals
	readonly costUsd: number | null
	readonly costBasis: MetricBasis
	readonly claudeFamilyCostUsd: number | null
	readonly claudeFamilyCostBasis: MetricBasis
	readonly unpricedRequests: number
	readonly derivedPriceRequests: number
}

export interface SummaryView {
	readonly view: 'summary'
	readonly generatedAt: number
	readonly range?: TimeRange
	readonly priceSnapshotId: string | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly latestAvailableSnapshotId: string | null
	readonly totals: {
		readonly countsBasis: MetricBasis
		readonly threads: number
		readonly requests: number
		readonly claudeFamilyRequests: number
		readonly replays: number
		readonly tokens: SummaryTokenTotals
		readonly costUsd: number | null
		readonly costBasis: MetricBasis
		readonly claudeFamilyCostUsd: number | null
		readonly claudeFamilyCostBasis: MetricBasis
		readonly pricedRequests: number
		readonly unpricedRequests: number
		readonly derivedPriceRequests: number
		readonly partialUsageRequests: number
	}
	readonly byModel: readonly SummaryModelRow[]
	readonly byThreadClass: readonly SummaryThreadClassRow[]
}

export interface DoctorSkillsSummary {
	readonly basis: MetricBasis
	readonly distinctCatalogs: number
	readonly listingsSeen: number
	readonly comparedListings: number
	readonly parsedEntries: number
	readonly expectedNames: number
	readonly comparedEntries: number
	readonly mismatchedListings: number
	readonly mismatchedEntries: number
	readonly entryMatchRatio: number | null
	readonly nameMatch: SkillNameMatchSummary
}

export interface DoctorView {
	readonly view: 'doctor'
	readonly generatedAt: number
	readonly range?: TimeRange
	readonly ok: boolean
	readonly priceSnapshotId: string | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly latestAvailableSnapshotId: string | null
	/** Problems with the owner's `prices.local.json`. The file is ignored while any is listed. */
	readonly priceWarnings: readonly PriceWarning[]
	readonly coverage: {
		readonly countsBasis: MetricBasis
		readonly threads: number
		readonly mainThreads: number
		readonly subagentThreads: number
		readonly workflowThreads: number
		readonly unlinkedSubagents: number
		readonly requests: number
		readonly claudeFamilyRequests: number
		readonly nonClaudeRequests: number
		readonly replays: number
		readonly partialUsageRequests: number
		readonly pricedRequests: number
		readonly unpricedRequests: number
		readonly derivedPriceRequests: number
		readonly unpricedByModel: readonly { readonly model: ModelId; readonly requests: number }[]
		readonly derivedByModel: readonly { readonly model: ModelId; readonly requests: number }[]
	}
	readonly priceCheck: CostStateCheckResult
	readonly ledgerClosure: LedgerClosureSummary
	readonly ratios: readonly FittedRatio[]
	readonly skills: DoctorSkillsSummary
	readonly parseErrors: {
		readonly basis: MetricBasis
		readonly count: number
		readonly records: readonly ParseErrorRecord[]
	}
	readonly timeline: TimelineDoctor
}

interface MutableTokenBucket {
	uncached: number
	cacheRead: number
	cacheWrite5m: number
	cacheWrite1h: number
	output: number
	reasoning: number
	hasPartial: boolean
}

interface MutableModelBucket {
	readonly model: ModelId
	readonly provider: Provider
	readonly isClaudeFamily: boolean
	requests: number
	replays: number
	readonly tokens: MutableTokenBucket
	costUsdSum: number
	pricedRequests: number
	unpricedRequests: number
	derivedPriceRequests: number
	largePromptRequests: number
	partialUsageRequests: number
}

interface MutableClassBucket {
	readonly threadClass: SummaryThreadClass
	threads: number
	requests: number
	replays: number
	readonly tokens: MutableTokenBucket
	costUsdSum: number
	pricedRequests: number
	unpricedRequests: number
	derivedPriceRequests: number
	partialUsageRequests: number
	claudeCostUsdSum: number
	claudePricedRequests: number
	claudeUnpricedRequests: number
	claudeDerivedRequests: number
	claudePartialRequests: number
}

const THREAD_CLASS_ORDER: readonly SummaryThreadClass[] = ['main', 'subagent', 'workflow', 'other']

function makeTokenBucket(): MutableTokenBucket {
	return {
		uncached: 0,
		cacheRead: 0,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output: 0,
		reasoning: 0,
		hasPartial: false,
	}
}

function makeClassBucket(threadClass: SummaryThreadClass): MutableClassBucket {
	return {
		threadClass,
		threads: 0,
		requests: 0,
		replays: 0,
		tokens: makeTokenBucket(),
		costUsdSum: 0,
		pricedRequests: 0,
		unpricedRequests: 0,
		derivedPriceRequests: 0,
		partialUsageRequests: 0,
		claudeCostUsdSum: 0,
		claudePricedRequests: 0,
		claudeUnpricedRequests: 0,
		claudeDerivedRequests: 0,
		claudePartialRequests: 0,
	}
}

function addTokens(bucket: MutableTokenBucket, tokens: TokenCounts, partial: boolean): void {
	bucket.uncached += tokens.uncached
	bucket.cacheRead += tokens.cacheRead
	bucket.cacheWrite5m += tokens.cacheWrite5m
	bucket.cacheWrite1h += tokens.cacheWrite1h
	bucket.output += tokens.output
	bucket.reasoning += tokens.reasoning
	if (partial) {
		bucket.hasPartial = true
	}
}

function finalizeTokens(bucket: MutableTokenBucket): SummaryTokenTotals {
	const prompt = promptTokens(bucket)
	return {
		uncached: bucket.uncached,
		cacheRead: bucket.cacheRead,
		cacheWrite5m: bucket.cacheWrite5m,
		cacheWrite1h: bucket.cacheWrite1h,
		output: bucket.output,
		reasoning: bucket.reasoning,
		prompt,
		total: prompt + bucket.output,
		basis: bucket.hasPartial ? 'estimated' : 'exact',
	}
}

function classifyThreadSource(source: string): SummaryThreadClass {
	if (source === 'main' || source === 'subagent' || source === 'workflow') {
		return source
	}
	return 'other'
}

function isClaudeModel(model: string): boolean {
	return model.startsWith('claude-')
}

function computeCostBasis(
	unpricedRequests: number,
	derivedPriceRequests: number,
	partialUsageRequests: number,
): MetricBasis {
	// Any unpriced request makes the sum a partial subtotal rather than an exact total.
	if (unpricedRequests > 0 || derivedPriceRequests > 0 || partialUsageRequests > 0) {
		return 'estimated'
	}
	return 'exact'
}

function latestSnapshotId(snapshots: readonly PriceSnapshot[]): string | null {
	if (snapshots.length === 0) return null
	let latest = snapshots[0]!
	for (let i = 1; i < snapshots.length; i += 1) {
		if (snapshots[i]!.asOfMs > latest.asOfMs) {
			latest = snapshots[i]!
		}
	}
	return latest.asOf
}

export function buildSummaryView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly range?: TimeRange
	readonly generatedAt?: number
}): SummaryView {
	const { threads, requests, snapshots } = params
	const range = params.range ?? ALL_TIME_RANGE
	const boundedRange = isBoundedTimeRange(range)
	const generatedAt = params.generatedAt ?? Date.now()
	const latestAvailableSnapshotId = latestSnapshotId(snapshots)
	const usedSnapshots = new Set<string>()

	const threadById = new Map<ThreadId, Thread>()
	const classBuckets = new Map<SummaryThreadClass, MutableClassBucket>([
		['main', makeClassBucket('main')],
		['subagent', makeClassBucket('subagent')],
		['workflow', makeClassBucket('workflow')],
	])

	const getClassBucket = (cls: SummaryThreadClass): MutableClassBucket => {
		let bucket = classBuckets.get(cls)
		if (!bucket) {
			bucket = makeClassBucket(cls)
			classBuckets.set(cls, bucket)
		}
		return bucket
	}

	for (const thread of threads) {
		threadById.set(thread.id, thread)
		if (!boundedRange) {
			getClassBucket(classifyThreadSource(thread.source)).threads += 1
		}
	}

	const activeThreadsInRange = new Set<ThreadId>()
	const modelBuckets = new Map<ModelId, MutableModelBucket>()
	const totalTokens = makeTokenBucket()
	let totalRequests = 0
	let totalClaudeRequests = 0
	let totalReplays = 0
	let totalCostSum = 0
	let totalClaudeCostSum = 0
	let totalPriced = 0
	let totalUnpriced = 0
	let totalDerived = 0
	let totalPartial = 0
	let totalClaudePriced = 0
	let totalClaudeUnpriced = 0
	let totalClaudeDerived = 0
	let totalClaudePartial = 0

	for (const request of requests) {
		if (!isInTimeRange(request.at, range)) {
			continue
		}
		const thread = threadById.get(request.thread)
		const provider: Provider = thread?.provider ?? 'claude'
		const threadClass = classifyThreadSource(thread?.source ?? 'other')
		const clsBucket = getClassBucket(threadClass)
		if (boundedRange && !activeThreadsInRange.has(request.thread)) {
			activeThreadsInRange.add(request.thread)
			clsBucket.threads += 1
		}
		const claudeFamily = isClaudeModel(request.model)

		let modelBucket = modelBuckets.get(request.model)
		if (!modelBucket) {
			modelBucket = {
				model: request.model,
				provider,
				isClaudeFamily: claudeFamily,
				requests: 0,
				replays: 0,
				tokens: makeTokenBucket(),
				costUsdSum: 0,
				pricedRequests: 0,
				unpricedRequests: 0,
				derivedPriceRequests: 0,
				largePromptRequests: 0,
				partialUsageRequests: 0,
			}
			modelBuckets.set(request.model, modelBucket)
		}

		if (request.replayOf !== null) {
			totalReplays += 1
			modelBucket.replays += 1
			clsBucket.replays += 1
			continue
		}

		const isPartial = request.usageTrust === 'partial'
		totalRequests += 1
		if (claudeFamily) totalClaudeRequests += 1
		modelBucket.requests += 1
		clsBucket.requests += 1

		addTokens(totalTokens, request.tokens, isPartial)
		addTokens(modelBucket.tokens, request.tokens, isPartial)
		addTokens(clsBucket.tokens, request.tokens, isPartial)

		if (isPartial) {
			totalPartial += 1
			modelBucket.partialUsageRequests += 1
			clsBucket.partialUsageRequests += 1
			if (claudeFamily) {
				totalClaudePartial += 1
				clsBucket.claudePartialRequests += 1
			}
		}

		const priced = priceRequest(snapshots, request)
		if (priced.usedLargePrompt) {
			modelBucket.largePromptRequests += 1
		}

		if (priced.kind === 'unpriced') {
			totalUnpriced += 1
			modelBucket.unpricedRequests += 1
			clsBucket.unpricedRequests += 1
			if (claudeFamily) {
				totalClaudeUnpriced += 1
				clsBucket.claudeUnpricedRequests += 1
			}
		} else {
			usedSnapshots.add(priced.snapshotId)
			totalPriced += 1
			totalCostSum += priced.costUsd
			modelBucket.pricedRequests += 1
			modelBucket.costUsdSum += priced.costUsd
			clsBucket.pricedRequests += 1
			clsBucket.costUsdSum += priced.costUsd

			if (priced.usedDerivedPrice) {
				totalDerived += 1
				modelBucket.derivedPriceRequests += 1
				clsBucket.derivedPriceRequests += 1
			}

			if (claudeFamily) {
				totalClaudePriced += 1
				totalClaudeCostSum += priced.costUsd
				clsBucket.claudePricedRequests += 1
				clsBucket.claudeCostUsdSum += priced.costUsd
				if (priced.usedDerivedPrice) {
					totalClaudeDerived += 1
					clsBucket.claudeDerivedRequests += 1
				}
			}
		}
	}

	const byModel: SummaryModelRow[] = [...modelBuckets.values()]
		.map((bucket): SummaryModelRow => {
			const costUsd = bucket.pricedRequests > 0 ? bucket.costUsdSum : bucket.requests === 0 ? 0 : null
			return {
				model: bucket.model,
				provider: bucket.provider,
				isClaudeFamily: bucket.isClaudeFamily,
				countsBasis: 'exact',
				requests: bucket.requests,
				replays: bucket.replays,
				tokens: finalizeTokens(bucket.tokens),
				costUsd,
				costBasis: computeCostBasis(
					bucket.unpricedRequests,
					bucket.derivedPriceRequests,
					bucket.partialUsageRequests,
				),
				pricedRequests: bucket.pricedRequests,
				unpricedRequests: bucket.unpricedRequests,
				derivedPriceRequests: bucket.derivedPriceRequests,
				largePromptRequests: bucket.largePromptRequests,
				partialUsageRequests: bucket.partialUsageRequests,
			}
		})
		.sort((a, b) => {
			const aCost = a.costUsd ?? -1
			const bCost = b.costUsd ?? -1
			if (bCost !== aCost) return bCost - aCost
			if (b.requests !== a.requests) return b.requests - a.requests
			return a.model.localeCompare(b.model)
		})

	const byThreadClass: SummaryThreadClassRow[] = THREAD_CLASS_ORDER.filter((cls) =>
		classBuckets.has(cls),
	).map((cls): SummaryThreadClassRow => {
		const bucket = classBuckets.get(cls)!
		const costUsd =
			bucket.pricedRequests > 0 ? bucket.costUsdSum : bucket.unpricedRequests > 0 ? null : 0
		const claudeFamilyCostUsd =
			bucket.claudePricedRequests > 0
				? bucket.claudeCostUsdSum
				: bucket.claudeUnpricedRequests > 0
					? null
					: 0

		return {
			threadClass: cls,
			countsBasis: 'exact',
			threads: bucket.threads,
			requests: bucket.requests,
			replays: bucket.replays,
			tokens: finalizeTokens(bucket.tokens),
			costUsd,
			costBasis: computeCostBasis(
				bucket.unpricedRequests,
				bucket.derivedPriceRequests,
				bucket.partialUsageRequests,
			),
			claudeFamilyCostUsd,
			claudeFamilyCostBasis: computeCostBasis(
				bucket.claudeUnpricedRequests,
				bucket.claudeDerivedRequests,
				bucket.claudePartialRequests,
			),
			unpricedRequests: bucket.unpricedRequests,
			derivedPriceRequests: bucket.derivedPriceRequests,
		}
	})

	const totalCostUsd = totalPriced > 0 ? totalCostSum : totalUnpriced > 0 ? null : 0
	const totalClaudeCostUsd =
		totalClaudePriced > 0 ? totalClaudeCostSum : totalClaudeUnpriced > 0 ? null : 0
	const priceSnapshotIdsUsed = [...usedSnapshots].sort((a, b) => a.localeCompare(b))
	const priceSnapshotId = priceSnapshotIdsUsed.at(-1) ?? latestAvailableSnapshotId

	return {
		view: 'summary',
		generatedAt,
		range,
		priceSnapshotId,
		priceSnapshotIdsUsed,
		latestAvailableSnapshotId,
		totals: {
			countsBasis: 'exact',
			threads: boundedRange ? activeThreadsInRange.size : threads.length,
			requests: totalRequests,
			claudeFamilyRequests: totalClaudeRequests,
			replays: totalReplays,
			tokens: finalizeTokens(totalTokens),
			costUsd: totalCostUsd,
			costBasis: computeCostBasis(totalUnpriced, totalDerived, totalPartial),
			claudeFamilyCostUsd: totalClaudeCostUsd,
			claudeFamilyCostBasis: computeCostBasis(
				totalClaudeUnpriced,
				totalClaudeDerived,
				totalClaudePartial,
			),
			pricedRequests: totalPriced,
			unpricedRequests: totalUnpriced,
			derivedPriceRequests: totalDerived,
			partialUsageRequests: totalPartial,
		},
		byModel,
		byThreadClass,
	}
}

export function buildDoctorView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions?: readonly Addition[]
	readonly catalogs?: readonly Catalog[]
	readonly skillInvocations?: readonly SkillInvocation[]
	readonly skillCatalogStats?: SkillCatalogStats
	readonly ledger?: LedgerAnalysis
	readonly costStates: readonly CostStateObservation[]
	readonly timeline?: TimelineFacts
	readonly parseErrors: readonly ParseErrorRecord[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly priceWarnings?: readonly PriceWarning[]
	readonly range?: TimeRange
	readonly nowMs?: number
	readonly generatedAt?: number
}): DoctorView {
	const { threads, requests, costStates, parseErrors, snapshots } = params
	const range = params.range ?? ALL_TIME_RANGE
	const boundedRange = isBoundedTimeRange(range)
	const generatedAt = params.generatedAt ?? Date.now()
	const nowMs = params.nowMs ?? generatedAt
	const latestAvailableSnapshotId = latestSnapshotId(snapshots)
	const usedSnapshots = new Set<string>()
	const additions = params.additions ?? []
	const catalogs = params.catalogs ?? []
	const skillInvocations = params.skillInvocations ?? []
	const ledger = canReuseLedger(params.ledger, range, nowMs)
		? params.ledger
		: analyzeLedger({
				threads,
				requests,
				additions,
				snapshots,
				range,
				nowMs,
			})
	const skillsAnalysis = analyzeSkills({
		threads,
		requests,
		additions,
		catalogs,
		invocations: skillInvocations,
		snapshots,
		ledger,
		range,
		nowMs,
	})
	const catalogStats: SkillCatalogStats = params.skillCatalogStats ?? {
		listingsSeen: 0,
		comparedListings: 0,
		distinctCatalogs: catalogs.length,
		parsedEntries: catalogs.reduce((sum, c) => sum + c.entries.length, 0),
		expectedNames: 0,
		comparedEntries: 0,
		mismatchedListings: 0,
		mismatchedEntries: 0,
	}
	const entryMatchRatio =
		catalogStats.comparedEntries > 0
			? Math.max(0, catalogStats.comparedEntries - catalogStats.mismatchedEntries) /
				catalogStats.comparedEntries
			: null

	const activeThreadIds = new Set<ThreadId>()
	for (const request of requests) {
		if (isInTimeRange(request.at, range)) {
			activeThreadIds.add(request.thread)
		}
	}

	const scopedThreads = boundedRange
		? threads.filter((thread) => activeThreadIds.has(thread.id))
		: threads

	let mainThreads = 0
	let subagentThreads = 0
	let workflowThreads = 0
	let unlinkedSubagents = 0

	for (const thread of scopedThreads) {
		if (thread.source === 'main') {
			mainThreads += 1
		} else if (thread.source === 'subagent') {
			subagentThreads += 1
			if (thread.parent === null) {
				unlinkedSubagents += 1
			}
		} else if (thread.source === 'workflow') {
			workflowThreads += 1
		}
	}

	let totalRequests = 0
	let claudeFamilyRequests = 0
	let nonClaudeRequests = 0
	let replays = 0
	let partialUsageRequests = 0
	let pricedRequests = 0
	let unpricedRequests = 0
	let derivedPriceRequests = 0

	const unpricedByModelMap = new Map<ModelId, number>()
	const derivedByModelMap = new Map<ModelId, number>()

	for (const request of requests) {
		if (!isInTimeRange(request.at, range)) {
			continue
		}
		if (request.replayOf !== null) {
			replays += 1
			continue
		}

		totalRequests += 1
		if (isClaudeModel(request.model)) {
			claudeFamilyRequests += 1
		} else {
			nonClaudeRequests += 1
		}

		if (request.usageTrust === 'partial') {
			partialUsageRequests += 1
		}

		const priced = priceRequest(snapshots, request)
		if (priced.kind === 'unpriced') {
			unpricedRequests += 1
			unpricedByModelMap.set(request.model, (unpricedByModelMap.get(request.model) ?? 0) + 1)
		} else {
			usedSnapshots.add(priced.snapshotId)
			pricedRequests += 1
			if (priced.usedDerivedPrice) {
				derivedPriceRequests += 1
				derivedByModelMap.set(request.model, (derivedByModelMap.get(request.model) ?? 0) + 1)
			}
		}
	}

	const sortCounts = (map: ReadonlyMap<ModelId, number>) =>
		[...map.entries()]
			.map(([model, count]) => ({ model, requests: count }))
			.sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model))

	const scopedCostStates = boundedRange
		? costStates.filter((obs) => isInTimeRange(obs.at, range))
		: costStates
	const priceCheck = checkCostStatePrices(snapshots, scopedCostStates)
	const priceSnapshotIdsUsed = [...usedSnapshots].sort((a, b) => a.localeCompare(b))
	const priceSnapshotId =
		priceSnapshotIdsUsed.at(-1) ??
		priceCheck.priceSnapshotIdsUsed.at(-1) ??
		latestAvailableSnapshotId

	return {
		view: 'doctor',
		generatedAt,
		range,
		ok: priceCheck.status !== 'failed' && ledger.closure.ok,
		priceSnapshotId,
		priceSnapshotIdsUsed,
		latestAvailableSnapshotId,
		priceWarnings: params.priceWarnings ?? [],
		coverage: {
			countsBasis: 'exact',
			threads: scopedThreads.length,
			mainThreads,
			subagentThreads,
			workflowThreads,
			unlinkedSubagents,
			requests: totalRequests,
			claudeFamilyRequests,
			nonClaudeRequests,
			replays,
			partialUsageRequests,
			pricedRequests,
			unpricedRequests,
			derivedPriceRequests,
			unpricedByModel: sortCounts(unpricedByModelMap),
			derivedByModel: sortCounts(derivedByModelMap),
		},
		priceCheck,
		ledgerClosure: ledger.closure,
		ratios: ledger.ratios,
		skills: {
			basis: 'exact',
			distinctCatalogs: Math.max(catalogStats.distinctCatalogs, catalogs.length),
			listingsSeen: catalogStats.listingsSeen,
			comparedListings: catalogStats.comparedListings,
			parsedEntries: catalogStats.parsedEntries,
			expectedNames: catalogStats.expectedNames,
			comparedEntries: catalogStats.comparedEntries,
			mismatchedListings: catalogStats.mismatchedListings,
			mismatchedEntries: catalogStats.mismatchedEntries,
			entryMatchRatio,
			nameMatch: skillsAnalysis.nameMatch,
		},
		parseErrors: {
			basis: 'exact',
			count: parseErrors.length,
			records: parseErrors,
		},
		timeline: buildTimelineDoctor(
			params.timeline ?? { toolSpans: [], wakes: [], compactions: [], errors: [], outOfOrder: 0 },
			range,
		),
	}
}

export const CACHE_VIEW_WORST_LIMIT = 20
export const CACHE_VIEW_IDLE_RESUME_LIMIT = 20

export interface CacheView {
	readonly view: 'cache'
	readonly generatedAt: number
	readonly range?: TimeRange
	readonly priceSnapshotId: string | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly latestAvailableSnapshotId: string | null
	readonly spanDays: number | null
	readonly spanWeeks?: number | null
	readonly recommendation: CacheRecommendation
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
	readonly idleResume: {
		readonly totals: IdleResumeSummary
		readonly threads: readonly IdleResumeThread[]
	}
	readonly worstBreaks: readonly CacheBreakEvent[]
}

export interface ExplainBreakView {
	readonly view: 'explain_break'
	readonly generatedAt: number
	readonly priceSnapshotId: string | null
	readonly latestAvailableSnapshotId: string | null
	readonly result: ExplainBreakResult
}

export function buildCacheView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly prefixMutations?: readonly PrefixMutationEvent[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly range?: TimeRange
	readonly nowMs?: number
	readonly generatedAt?: number
	readonly maxWorstBreaks?: number
	readonly maxIdleResumeThreads?: number
}): CacheView {
	const range = params.range ?? ALL_TIME_RANGE
	const generatedAt = params.generatedAt ?? Date.now()
	const nowMs = params.nowMs ?? generatedAt
	const maxWorstBreaks = params.maxWorstBreaks ?? CACHE_VIEW_WORST_LIMIT
	const maxIdleResumeThreads = params.maxIdleResumeThreads ?? CACHE_VIEW_IDLE_RESUME_LIMIT
	const latestAvailableSnapshotId = latestSnapshotId(params.snapshots)
	const analysis = analyzeCacheBreaks({
		threads: params.threads,
		requests: params.requests,
		prefixMutations: params.prefixMutations,
		snapshots: params.snapshots,
		range,
		nowMs,
	})
	const priceSnapshotId = analysis.priceSnapshotIdsUsed.at(-1) ?? latestAvailableSnapshotId

	return {
		view: 'cache',
		generatedAt,
		range,
		priceSnapshotId,
		priceSnapshotIdsUsed: analysis.priceSnapshotIdsUsed,
		latestAvailableSnapshotId,
		spanDays: analysis.spanDays,
		spanWeeks: analysis.spanWeeks,
		recommendation: analysis.recommendation,
		totals: analysis.totals,
		byCause: analysis.byCause,
		byThreadClass: analysis.byThreadClass,
		writeSplit: analysis.writeSplit,
		ttlCounterfactual: analysis.ttlCounterfactual,
		idleResume: {
			totals: analysis.idleResumeTotals,
			threads: analysis.idleResumeThreads.slice(0, maxIdleResumeThreads),
		},
		worstBreaks: analysis.breaks.slice(0, maxWorstBreaks),
	}
}

export function buildExplainBreakView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly prefixMutations?: readonly PrefixMutationEvent[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly requestId: RequestId
	readonly generatedAt?: number
}): ExplainBreakView {
	const generatedAt = params.generatedAt ?? Date.now()
	const latestAvailableSnapshotId = latestSnapshotId(params.snapshots)
	const result = explainCacheBreak(
		{
			threads: params.threads,
			requests: params.requests,
			prefixMutations: params.prefixMutations,
			snapshots: params.snapshots,
		},
		params.requestId,
	)

	const priceSnapshotId = result.status === 'break' ? result.event.priceSnapshotId : null

	return {
		view: 'explain_break',
		generatedAt,
		priceSnapshotId,
		latestAvailableSnapshotId,
		result,
	}
}

export const TOOLS_VIEW_MAX_ROWS = 200

export interface ToolsView {
	readonly view: 'tools'
	readonly by: ToolsGroupBy
	readonly generatedAt: number
	readonly range?: TimeRange
	readonly priceSnapshotId: string | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly latestAvailableSnapshotId: string | null
	readonly spanDays: number | null
	readonly spanWeeks?: number | null
	readonly totalGroups: number
	readonly recommendation: ToolsRecommendation
	readonly totals: ToolsTotals
	readonly rows: readonly ToolGroupRow[]
	readonly toolSummary: readonly ToolSummaryRow[]
	readonly topResults: readonly TopToolResultRow[]
	readonly persisted: PersistedOutputsSummary
}

export function buildToolsView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly by?: ToolsGroupBy
	readonly ledger?: LedgerAnalysis
	readonly range?: TimeRange
	readonly nowMs?: number
	readonly generatedAt?: number
	readonly maxRows?: number
}): ToolsView {
	const range = params.range ?? ALL_TIME_RANGE
	const generatedAt = params.generatedAt ?? Date.now()
	const nowMs = params.nowMs ?? generatedAt
	const maxRows = params.maxRows ?? TOOLS_VIEW_MAX_ROWS
	const latestAvailableSnapshotId = latestSnapshotId(params.snapshots)
	const analysis = analyzeTools({
		threads: params.threads,
		requests: params.requests,
		additions: params.additions,
		snapshots: params.snapshots,
		by: params.by,
		ledger: params.ledger,
		range,
		nowMs,
	})
	const priceSnapshotId = analysis.priceSnapshotIdsUsed.at(-1) ?? latestAvailableSnapshotId

	return {
		view: 'tools',
		by: analysis.by,
		generatedAt,
		range,
		priceSnapshotId,
		priceSnapshotIdsUsed: analysis.priceSnapshotIdsUsed,
		latestAvailableSnapshotId,
		spanDays: analysis.spanDays,
		spanWeeks: analysis.spanWeeks,
		totalGroups: analysis.rows.length,
		recommendation: analysis.recommendation,
		totals: analysis.totals,
		rows: analysis.rows.slice(0, maxRows),
		toolSummary: analysis.toolSummary,
		topResults: analysis.topResults,
		persisted: analysis.persisted,
	}
}

export const SKILLS_VIEW_MAX_ROWS = 200

export interface SkillsView {
	readonly view: 'skills'
	readonly unusedOnly: boolean
	readonly generatedAt: number
	readonly range?: TimeRange
	readonly priceSnapshotId: string | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly latestAvailableSnapshotId: string | null
	readonly spanDays: number | null
	readonly spanWeeks?: number | null
	readonly totalRows: number
	readonly recommendation: SkillsRecommendation
	readonly totals: SkillsTotals
	readonly byThreadClass: readonly SkillsThreadClassSplit[]
	readonly nameMatch: SkillNameMatchSummary
	readonly rows: readonly SkillRow[]
}

export function buildSkillsView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly invocations?: readonly SkillInvocation[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly unusedOnly?: boolean
	readonly ledger?: LedgerAnalysis
	readonly range?: TimeRange
	readonly nowMs?: number
	readonly generatedAt?: number
	readonly maxRows?: number
}): SkillsView {
	const range = params.range ?? ALL_TIME_RANGE
	const generatedAt = params.generatedAt ?? Date.now()
	const nowMs = params.nowMs ?? generatedAt
	const maxRows = params.maxRows ?? SKILLS_VIEW_MAX_ROWS
	const latestAvailableSnapshotId = latestSnapshotId(params.snapshots)
	const analysis = analyzeSkills({
		threads: params.threads,
		requests: params.requests,
		additions: params.additions,
		catalogs: params.catalogs,
		invocations: params.invocations,
		snapshots: params.snapshots,
		unusedOnly: params.unusedOnly,
		ledger: params.ledger,
		range,
		nowMs,
	})
	const priceSnapshotId = analysis.priceSnapshotIdsUsed.at(-1) ?? latestAvailableSnapshotId

	return {
		view: 'skills',
		unusedOnly: analysis.unusedOnly,
		generatedAt,
		range,
		priceSnapshotId,
		priceSnapshotIdsUsed: analysis.priceSnapshotIdsUsed,
		latestAvailableSnapshotId,
		spanDays: analysis.spanDays,
		spanWeeks: analysis.spanWeeks,
		totalRows: analysis.totalRows,
		recommendation: analysis.recommendation,
		totals: analysis.totals,
		byThreadClass: analysis.byThreadClass,
		nameMatch: analysis.nameMatch,
		rows: analysis.rows.slice(0, maxRows),
	}
}

export interface WasteView {
	readonly view: 'waste'
	readonly generatedAt: number
	readonly range: TimeRange
	readonly priceSnapshotId: string | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly latestAvailableSnapshotId: string | null
	readonly spanDays: number | null
	readonly spanWeeks: number | null
	readonly totals: WasteTotals
	readonly topDriver: WasteDriver | null
	readonly drivers: readonly WasteDriver[]
}

export function buildWasteView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly invocations?: readonly SkillInvocation[]
	readonly prefixMutations?: readonly PrefixMutationEvent[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly range?: TimeRange
	readonly nowMs?: number
	readonly ledger?: LedgerAnalysis
	readonly generatedAt?: number
}): WasteView {
	const range = params.range ?? ALL_TIME_RANGE
	const generatedAt = params.generatedAt ?? Date.now()
	const nowMs = params.nowMs ?? generatedAt
	const latestAvailableSnapshotId = latestSnapshotId(params.snapshots)
	const analysis = analyzeWaste({
		threads: params.threads,
		requests: params.requests,
		additions: params.additions,
		catalogs: params.catalogs,
		invocations: params.invocations,
		prefixMutations: params.prefixMutations,
		snapshots: params.snapshots,
		range,
		nowMs,
		ledger: params.ledger,
	})
	const priceSnapshotId = analysis.priceSnapshotIdsUsed.at(-1) ?? latestAvailableSnapshotId

	return {
		view: 'waste',
		generatedAt,
		range: analysis.range,
		priceSnapshotId,
		priceSnapshotIdsUsed: analysis.priceSnapshotIdsUsed,
		latestAvailableSnapshotId,
		spanDays: analysis.spanDays,
		spanWeeks: analysis.spanWeeks,
		totals: analysis.totals,
		topDriver: analysis.topDriver,
		drivers: analysis.drivers,
	}
}

// P4: sessions list and session view.

const MODEL_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'] as const

export function modelFamilyOf(model: string): string {
	return MODEL_FAMILIES.find((family) => model.includes(family)) ?? 'other'
}

export interface SessionsView {
	readonly view: 'sessions'
	readonly generatedAt: number
	readonly range?: TimeRange
	readonly project: string | null
	readonly totals: {
		readonly sessions: number
		readonly requests: number
		readonly cost: CostFigure
		readonly byFamily: readonly {
			readonly family: string
			readonly requests: number
			readonly costUsd: number
			readonly costShare: number | null
		}[]
	}
	readonly sessions: readonly SessionRow[]
}

export function buildSessionsView(params: {
	readonly sessions: readonly SessionFacts[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly roots?: readonly RepoRoot[]
	readonly range?: TimeRange
	readonly project?: string | null
	readonly generatedAt?: number
}): SessionsView {
	const range = params.range ?? ALL_TIME_RANGE
	const project = params.project ?? null
	const roots = params.roots ?? []
	const rows: SessionRow[] = []
	const inRangeRequests: Request[] = []
	for (const facts of params.sessions) {
		const built = buildSessionRow(facts, params.snapshots, roots, { contains: (atMs) => isInTimeRange(atMs, range), sinceMs: range.sinceMs, untilMs: range.untilMs })
		if (built === null || (project !== null && built.row.project !== project)) continue
		rows.push(built.row)
		for (const request of built.requests) inRangeRequests.push(request)
	}
	rows.sort((a, b) => (a.firstAt ?? 0) - (b.firstAt ?? 0) || a.sessionId.localeCompare(b.sessionId))

	const families = new Map<string, { requests: number; costUsd: number }>()
	for (const request of inRangeRequests) {
		if (request.replayOf !== null) continue
		const priced = priceRequest(params.snapshots, request)
		const entry = families.get(modelFamilyOf(request.model)) ?? { requests: 0, costUsd: 0 }
		entry.requests += 1
		entry.costUsd += priced.kind === 'priced' ? priced.costUsd : 0
		families.set(modelFamilyOf(request.model), entry)
	}
	const cost = costOf(inRangeRequests, params.snapshots)
	return {
		view: 'sessions',
		generatedAt: params.generatedAt ?? Date.now(),
		range,
		project,
		totals: {
			sessions: rows.length,
			requests: rows.reduce((sum, row) => sum + row.requests, 0),
			cost,
			byFamily: [...families.entries()]
				.map(([family, entry]) => ({
					family,
					requests: entry.requests,
					costUsd: entry.costUsd,
					costShare: cost.usd !== null && cost.usd > 0 ? entry.costUsd / cost.usd : null,
				}))
				.sort((a, b) => b.costUsd - a.costUsd || a.family.localeCompare(b.family)),
		},
		sessions: rows,
	}
}

export interface SessionView {
	readonly view: 'session'
	readonly generatedAt: number
	readonly session: SessionViewModel
}

export function buildSessionView(params: {
	readonly facts: SessionFacts
	readonly snapshots: readonly PriceSnapshot[]
	readonly roots?: readonly RepoRoot[]
	readonly generatedAt?: number
}): SessionView {
	return {
		view: 'session',
		generatedAt: params.generatedAt ?? Date.now(),
		session: buildSessionModel(params.facts, params.snapshots, params.roots ?? []),
	}
}

// P5: waiting now
import type { WaitingFor, WaitingNow, WaitingRow } from './domain.ts'

export interface WaitingView {
	readonly view: 'waiting'
	readonly at: number
	readonly generatedAt: number
	readonly counts: Readonly<Record<WaitingFor, number>> & { readonly stale: number; readonly idleDone: number }
	readonly rows: readonly WaitingRow[]
}

export function buildWaitingView(params: { readonly waiting: WaitingNow; readonly generatedAt?: number }): WaitingView {
	const { waiting } = params
	const count = (waitingFor: WaitingFor) => waiting.rows.filter((row) => row.waitingFor === waitingFor).length
	return {
		view: 'waiting',
		at: waiting.at,
		generatedAt: params.generatedAt ?? Date.now(),
		counts: {
			owner: count('owner'),
			coordinator: count('coordinator'),
			unknown: count('unknown'),
			stale: waiting.rows.filter((row) => row.stale).length,
			idleDone: waiting.idleDone,
		},
		rows: waiting.rows,
	}
}

export const WORK_VIEW_MAX_ROWS = 200

export interface WorkView {
	readonly view: 'work'
	readonly filterRef: WorkRowKey | null
	readonly generatedAt: number
	readonly range: TimeRange
	readonly priceSnapshotId: string | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly latestAvailableSnapshotId: string | null
	readonly spanDays: number | null
	readonly spanWeeks: number | null
	readonly totalRows: number
	readonly recommendation: WorkRecommendation
	readonly totals: WorkTotals
	readonly unattributed: WorkRow
	readonly rows: readonly WorkRow[]
}

export interface ExplainRefView {
	readonly view: 'explain_ref'
	readonly generatedAt: number
	readonly range: TimeRange
	readonly priceSnapshotId: string | null
	readonly latestAvailableSnapshotId: string | null
	readonly result: ExplainRefResult
}

export function buildWorkView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions?: readonly Addition[]
	readonly evidence: readonly Evidence[]
	readonly dispatches?: readonly Dispatch[]
	readonly prefixMutations?: readonly PrefixMutationEvent[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly filterRef?: WorkRowKey | null
	readonly scopeThreadIds?: ReadonlySet<ThreadId> | null
	readonly range?: TimeRange
	readonly nowMs?: number
	readonly generatedAt?: number
	readonly maxRows?: number
}): WorkView {
	const range = params.range ?? ALL_TIME_RANGE
	const generatedAt = params.generatedAt ?? Date.now()
	const nowMs = params.nowMs ?? generatedAt
	const maxRows = params.maxRows ?? WORK_VIEW_MAX_ROWS
	const latestAvailableSnapshotId = latestSnapshotId(params.snapshots)
	const analysis = analyzeWork({
		threads: params.threads,
		requests: params.requests,
		additions: params.additions,
		evidence: params.evidence,
		dispatches: params.dispatches,
		prefixMutations: params.prefixMutations,
		snapshots: params.snapshots,
		filterRef: params.filterRef ?? null,
		scopeThreadIds: params.scopeThreadIds ?? null,
		range,
		nowMs,
	})
	const priceSnapshotId = analysis.priceSnapshotIdsUsed.at(-1) ?? latestAvailableSnapshotId

	let rows: readonly WorkRow[] = analysis.rows
	if (Number.isFinite(maxRows) && analysis.rows.length > maxRows) {
		if (analysis.filterRef === null && maxRows >= 1) {
			const attributed = analysis.rows.filter((r) => !r.isUnattributed).slice(0, maxRows - 1)
			rows = [...attributed, analysis.unattributed]
		} else {
			rows = analysis.rows.slice(0, maxRows)
		}
	}

	return {
		view: 'work',
		filterRef: analysis.filterRef,
		generatedAt,
		range: analysis.range,
		priceSnapshotId,
		priceSnapshotIdsUsed: analysis.priceSnapshotIdsUsed,
		latestAvailableSnapshotId,
		spanDays: analysis.spanDays,
		spanWeeks: analysis.spanWeeks,
		totalRows: analysis.rows.length,
		recommendation: analysis.recommendation,
		totals: analysis.totals,
		unattributed: analysis.unattributed,
		rows,
	}
}

export function buildExplainRefView(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions?: readonly Addition[]
	readonly evidence: readonly Evidence[]
	readonly dispatches?: readonly Dispatch[]
	readonly prefixMutations?: readonly PrefixMutationEvent[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly ref: WorkRowKey
	readonly range?: TimeRange
	readonly nowMs?: number
	readonly generatedAt?: number
}): ExplainRefView {
	const range = params.range ?? ALL_TIME_RANGE
	const generatedAt = params.generatedAt ?? Date.now()
	const nowMs = params.nowMs ?? generatedAt
	const latestAvailableSnapshotId = latestSnapshotId(params.snapshots)
	const result = explainRef(
		{
			threads: params.threads,
			requests: params.requests,
			additions: params.additions,
			evidence: params.evidence,
			dispatches: params.dispatches,
			prefixMutations: params.prefixMutations,
			snapshots: params.snapshots,
			range,
			nowMs,
		},
		params.ref,
	)
	const priceSnapshotId =
		result.status === 'found'
			? (result.priceSnapshotIdsUsed.at(-1) ?? latestAvailableSnapshotId)
			: null

	return {
		view: 'explain_ref',
		generatedAt,
		range,
		priceSnapshotId,
		latestAvailableSnapshotId,
		result,
	}
}
