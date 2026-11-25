import type {
	Addition,
	Catalog,
	MetricBasis,
	PrefixMutationEvent,
	Request,
	SkillInvocation,
	Thread,
	ThreadId,
	TimeRange,
} from '../domain.ts'
import { analyzeCacheBreaks, type CacheBreaksAnalysis } from './breaks.ts'
import { priceRequest, type PriceSnapshot } from './cost.ts'
import { analyzeLedger, canReuseLedger, type LedgerAnalysis } from './ledger.ts'
import {
	ALL_TIME_RANGE,
	computeEffectiveSpan,
	isBoundedTimeRange,
	isInTimeRange,
	scaleUsdPerWeek,
} from './range.ts'
import { analyzeSkills, type SkillsAnalysis } from './skills.ts'
import { analyzeTools, type ToolsAnalysis } from './tools.ts'

export const WASTE_SOURCE_VIEWS = ['cache', 'tools', 'skills'] as const
export type WasteSourceView = (typeof WASTE_SOURCE_VIEWS)[number]

export type WasteDriverKind =
	| 'idle_resume'
	| 'ttl_change'
	| 'filter_bash_output'
	| 'trim_tool_output'
	| 'prune_dead_weight_skills'
	| 'trim_unused_skill_catalog'

export interface WasteDriver {
	readonly id: string
	readonly sourceView: WasteSourceView
	readonly kind: WasteDriverKind
	readonly title: string
	readonly action: string
	readonly evidence: string
	readonly grossUsd: number
	readonly premiumUsd: number
	readonly netUsd: number
	readonly netPerWeekUsd: number | null
	readonly basis: MetricBasis
}

export interface WasteTotals {
	readonly countsBasis: MetricBasis
	readonly driverCount: number
	readonly ttlSwitchesRecommended: number
	/** True when multiple independent drivers are present whose token savings may partially overlap (non-additive sum). */
	readonly driversMayOverlap: boolean
	readonly totalGrossUsd: number
	readonly totalPremiumUsd: number
	readonly totalNetUsd: number
	readonly totalNetPerWeekUsd: number | null
	readonly basis: MetricBasis
	readonly totalApiEquivalentUsd: number | null
	readonly totalApiEquivalentBasis: MetricBasis
	readonly requestsInRange: number
	readonly threadsInRange: number
}

export interface WasteAnalysis {
	readonly range: TimeRange
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly spanDays: number | null
	readonly spanWeeks: number | null
	readonly totals: WasteTotals
	readonly topDriver: WasteDriver | null
	readonly drivers: readonly WasteDriver[]
}

export interface AnalyzeWasteParams {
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
	readonly cache?: CacheBreaksAnalysis
	readonly tools?: ToolsAnalysis
	readonly skills?: SkillsAnalysis
}

function mergeMetricBasis(bases: readonly MetricBasis[]): MetricBasis {
	let hasEstimated = false
	let hasAllocated = false
	for (const b of bases) {
		if (b === 'estimated') hasEstimated = true
		else if (b === 'allocated') hasAllocated = true
	}
	if (hasEstimated) return 'estimated'
	if (hasAllocated) return 'allocated'
	return 'exact'
}

function formatWeeklySuffix(netPerWeekUsd: number | null): string {
	return netPerWeekUsd !== null ? ` (~$${netPerWeekUsd.toFixed(2)}/week)` : ''
}

function compareWasteDrivers(a: WasteDriver, b: WasteDriver): number {
	const aRate = a.netPerWeekUsd ?? a.netUsd
	const bRate = b.netPerWeekUsd ?? b.netUsd
	if (bRate !== aRate) return bRate - aRate
	if (b.netUsd !== a.netUsd) return b.netUsd - a.netUsd
	if (b.grossUsd !== a.grossUsd) return b.grossUsd - a.grossUsd
	return a.id.localeCompare(b.id)
}

export function analyzeWaste(params: AnalyzeWasteParams): WasteAnalysis {
	const range = params.range ?? ALL_TIME_RANGE
	const boundedRange = isBoundedTimeRange(range)
	const nowMs = params.nowMs

	const usedSnapshots = new Set<string>()
	const activeThreadIds = new Set<ThreadId>()
	let requestsInRange = 0
	let pricedRequests = 0
	let unpricedRequests = 0
	let derivedRequests = 0
	let partialRequests = 0
	let totalCostSum = 0
	let earliestAt = Number.POSITIVE_INFINITY
	let latestAt = 0

	for (const request of params.requests) {
		if (!isInTimeRange(request.at, range)) continue
		activeThreadIds.add(request.thread)
		if (request.replayOf !== null) continue

		requestsInRange += 1
		if (request.at > 0) {
			if (request.at < earliestAt) earliestAt = request.at
			if (request.at > latestAt) latestAt = request.at
		}
		if (request.usageTrust === 'partial') {
			partialRequests += 1
		}
		const priced = priceRequest(params.snapshots, request)
		if (priced.kind === 'unpriced') {
			unpricedRequests += 1
		} else {
			usedSnapshots.add(priced.snapshotId)
			pricedRequests += 1
			totalCostSum += priced.costUsd
			if (priced.usedDerivedPrice) {
				derivedRequests += 1
			}
		}
	}

	const span = computeEffectiveSpan({
		range,
		earliestObservedAt: Number.isFinite(earliestAt) ? earliestAt : null,
		latestObservedAt: latestAt > 0 ? latestAt : null,
		nowMs,
	})

	const ledger = canReuseLedger(params.ledger, range, nowMs)
		? params.ledger
		: analyzeLedger({
				threads: params.threads,
				requests: params.requests,
				additions: params.additions,
				snapshots: params.snapshots,
				range,
				nowMs,
			})

	const cache =
		params.cache ??
		analyzeCacheBreaks({
			threads: params.threads,
			requests: params.requests,
			prefixMutations: params.prefixMutations,
			snapshots: params.snapshots,
			range,
			nowMs,
		})

	const tools =
		params.tools ??
		analyzeTools({
			threads: params.threads,
			requests: params.requests,
			additions: params.additions,
			snapshots: params.snapshots,
			by: 'tool',
			ledger,
			range,
			nowMs,
		})

	const skills =
		params.skills ??
		analyzeSkills({
			threads: params.threads,
			requests: params.requests,
			additions: params.additions,
			catalogs: params.catalogs,
			invocations: params.invocations,
			snapshots: params.snapshots,
			ledger,
			unusedOnly: false,
			range,
			nowMs,
		})

	for (const id of cache.priceSnapshotIdsUsed) usedSnapshots.add(id)
	for (const id of tools.priceSnapshotIdsUsed) usedSnapshots.add(id)
	for (const id of skills.priceSnapshotIdsUsed) usedSnapshots.add(id)

	const drivers: WasteDriver[] = []

	// 1. Cache: idle main-thread resumes (>1h gap).
	const idle = cache.idleResumeTotals
	if (idle.breaks > 0 && idle.wasteUsd !== null && idle.wasteUsd > 0) {
		const grossUsd = idle.wasteUsd
		const premiumUsd = 0
		const netUsd = grossUsd - premiumUsd
		const netPerWeekUsd = scaleUsdPerWeek(netUsd, span.spanWeeks)
		drivers.push({
			id: 'cache:idle_resume',
			sourceView: 'cache',
			kind: 'idle_resume',
			title: 'Compact or start fresh before resuming idle main threads',
			action: `${idle.breaks} main-thread resumes after >1h idle wasted $${grossUsd.toFixed(2)}${formatWeeklySuffix(netPerWeekUsd)} across ${idle.threads} thread(s). Compact or start a new thread before resuming a large idle session.`,
			evidence: `${idle.breaks} break(s) >1h idle across ${idle.threads} main thread(s)`,
			grossUsd,
			premiumUsd,
			netUsd,
			netPerWeekUsd,
			basis: 'estimated',
		})
	}

	// 2. Cache: TTL counterfactuals ONLY when net > 0 and pricing is complete (design 5.4).
	let ttlSwitchesRecommended = 0
	for (const cf of cache.ttlCounterfactual) {
		if (cf.incomplete || !cf.recommendChange) continue
		const netUsd = cf.grossSavingUsd - cf.premiumUsd
		if (!(netUsd > 0)) continue
		const netPerWeekUsd = scaleUsdPerWeek(netUsd, span.spanWeeks)
		ttlSwitchesRecommended += 1
		drivers.push({
			id: `cache:ttl_${cf.threadClass}_${cf.currentTier}_to_${cf.candidateTier}`,
			sourceView: 'cache',
			kind: 'ttl_change',
			title: `Switch ${cf.threadClass} cache TTL from ${cf.currentTier} to ${cf.candidateTier}`,
			action: `Switching ${cf.threadClass} threads to ${cf.candidateTier} cache TTL saves $${cf.grossSavingUsd.toFixed(2)} gross minus $${cf.premiumUsd.toFixed(2)} premium = $${netUsd.toFixed(2)} net${formatWeeklySuffix(netPerWeekUsd)}.`,
			evidence: `${cf.eligibleEvents} eligible event(s) (${cf.threadClass} ${cf.currentTier}->${cf.candidateTier})`,
			grossUsd: cf.grossSavingUsd,
			premiumUsd: cf.premiumUsd,
			netUsd,
			netPerWeekUsd,
			basis: cf.basis,
		})
	}

	// 3. Tools: Bash result amplification (>10k tokens) or largest oversized tool output.
	const toolsRec = tools.recommendation
	if (toolsRec.kind === 'filter_bash_output' && toolsRec.netUsd > 0) {
		const netUsd = toolsRec.grossUsd - toolsRec.premiumUsd
		if (netUsd > 0) {
			const netPerWeekUsd = scaleUsdPerWeek(netUsd, span.spanWeeks)
			drivers.push({
				id: 'tools:bash_amplification',
				sourceView: 'tools',
				kind: 'filter_bash_output',
				title: toolsRec.title,
				action: `Bash results over 10k tokens (${toolsRec.affectedCalls} calls) carry $${toolsRec.grossUsd.toFixed(2)}${formatWeeklySuffix(netPerWeekUsd)}. Pipe test or command output through a filter or write it to a file.`,
				evidence: `${toolsRec.affectedCalls} Bash call(s) >10k tokens`,
				grossUsd: toolsRec.grossUsd,
				premiumUsd: toolsRec.premiumUsd,
				netUsd,
				netPerWeekUsd,
				basis: toolsRec.basis,
			})
		}
	} else if (toolsRec.kind === 'trim_tool_output' && toolsRec.netUsd > 0) {
		const netUsd = toolsRec.grossUsd - toolsRec.premiumUsd
		if (netUsd > 0) {
			const netPerWeekUsd = scaleUsdPerWeek(netUsd, span.spanWeeks)
			drivers.push({
				id: 'tools:large_tool_output',
				sourceView: 'tools',
				kind: 'trim_tool_output',
				title: toolsRec.title,
				action: toolsRec.action,
				evidence: `${toolsRec.affectedCalls} oversized tool call(s) >10k tokens`,
				grossUsd: toolsRec.grossUsd,
				premiumUsd: toolsRec.premiumUsd,
				netUsd,
				netPerWeekUsd,
				basis: toolsRec.basis,
			})
		}
	}

	// 4. Skills: Dead weight or Unused Skill Context Tax.
	const skillsRec = skills.recommendation
	if (
		(skillsRec.kind === 'prune_dead_weight_skills' ||
			skillsRec.kind === 'trim_unused_skill_catalog') &&
		skillsRec.netUsd > 0
	) {
		const netUsd = skillsRec.grossUsd - skillsRec.premiumUsd
		if (netUsd > 0) {
			const netPerWeekUsd = scaleUsdPerWeek(netUsd, span.spanWeeks)
			const isDeadWeight = skillsRec.kind === 'prune_dead_weight_skills'
			const action = isDeadWeight
				? `${skillsRec.deadWeightSkills} dead-weight skills were listed in ${skillsRec.affectedThreads} threads and never invoked, costing $${skillsRec.grossUsd.toFixed(2)}${formatWeeklySuffix(netPerWeekUsd)} in Unused Skill Context Tax. Remove them or shorten their descriptions.`
				: `${skillsRec.unusedSkills} listed skills were never invoked across ${skillsRec.affectedThreads} threads, costing $${skillsRec.grossUsd.toFixed(2)}${formatWeeklySuffix(netPerWeekUsd)} in Unused Skill Context Tax. Remove unused entries or shorten their descriptions.`
			const evidence = isDeadWeight
				? `${skillsRec.deadWeightSkills} dead-weight skill(s) across ${skillsRec.affectedThreads} thread(s)`
				: `${skillsRec.unusedSkills} unused skill(s) across ${skillsRec.affectedThreads} thread(s)`
			drivers.push({
				id: isDeadWeight ? 'skills:dead_weight' : 'skills:unused_tax',
				sourceView: 'skills',
				kind: skillsRec.kind,
				title: skillsRec.title,
				action,
				evidence,
				grossUsd: skillsRec.grossUsd,
				premiumUsd: skillsRec.premiumUsd,
				netUsd,
				netPerWeekUsd,
				basis: skillsRec.basis,
			})
		}
	}

	drivers.sort(compareWasteDrivers)

	let totalGrossUsd = 0
	let totalPremiumUsd = 0
	for (const d of drivers) {
		totalGrossUsd += d.grossUsd
		totalPremiumUsd += d.premiumUsd
	}
	const totalNetUsd = totalGrossUsd - totalPremiumUsd
	const totalNetPerWeekUsd = scaleUsdPerWeek(totalNetUsd, span.spanWeeks)
	const basis: MetricBasis =
		drivers.length > 0 ? mergeMetricBasis(drivers.map((d) => d.basis)) : 'exact'

	const totalApiEquivalentUsd =
		pricedRequests > 0 ? totalCostSum : unpricedRequests > 0 ? null : 0
	const totalApiEquivalentBasis: MetricBasis =
		unpricedRequests > 0 || derivedRequests > 0 || partialRequests > 0 ? 'estimated' : 'exact'

	return {
		range,
		priceSnapshotIdsUsed: [...usedSnapshots].sort((a, b) => a.localeCompare(b)),
		spanDays: span.spanDays,
		spanWeeks: span.spanWeeks,
		totals: {
			countsBasis: 'exact',
			driverCount: drivers.length,
			ttlSwitchesRecommended,
			driversMayOverlap: drivers.length > 1,
			totalGrossUsd,
			totalPremiumUsd,
			totalNetUsd,
			totalNetPerWeekUsd,
			basis,
			totalApiEquivalentUsd,
			totalApiEquivalentBasis,
			requestsInRange,
			threadsInRange: boundedRange ? activeThreadIds.size : params.threads.length,
		},
		topDriver: drivers[0] ?? null,
		drivers,
	}
}
