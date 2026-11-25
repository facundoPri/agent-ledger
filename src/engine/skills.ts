import type {
	Addition,
	Catalog,
	ClaudeThreadClass,
	MetricBasis,
	Request,
	SkillInvocation,
	Thread,
	ThreadId,
	TimeRange,
} from '../domain.ts'
import { priceRequest, type PriceSnapshot } from './cost.ts'
import { analyzeLedger, canReuseLedger, type LedgerAnalysis } from './ledger.ts'
import { isBoundedTimeRange, isInTimeRange, scaleUsdPerWeek } from './range.ts'

export const DEAD_WEIGHT_MIN_THREADS = 20

export type SkillThreadClass = ClaudeThreadClass | 'other'
export type SkillsRecommendationKind =
	| 'prune_dead_weight_skills'
	| 'trim_unused_skill_catalog'
	| 'none'

export interface SkillRow {
	readonly name: string
	readonly countsBasis: MetricBasis
	readonly listedThreads: number
	readonly mainThreads: number
	readonly subagentThreads: number
	readonly workflowThreads: number
	readonly invokedThreads: number
	readonly unusedThreads: number
	readonly invocations: number
	readonly deadWeight: boolean
	readonly entryCharsMedian: number
	readonly workRequests: number
	readonly workCostUsd: number | null
	readonly workBasis: MetricBasis
	readonly bodyCarryOwnTokens: number
	readonly bodyCarryTokens: number
	readonly bodyCarryCostUsd: number | null
	readonly bodyCarryBasis: MetricBasis
	readonly taxTokens: number
	readonly mainTaxTokens: number
	readonly subagentTaxTokens: number
	readonly workflowTaxTokens: number
	readonly taxCostUsd: number | null
	readonly mainTaxCostUsd: number | null
	readonly subagentTaxCostUsd: number | null
	readonly workflowTaxCostUsd: number | null
	readonly taxBasis: MetricBasis
	readonly basis: MetricBasis
}

export interface SkillsThreadClassSplit {
	readonly threadClass: SkillThreadClass
	readonly threadsWithCatalog: number
	readonly catalogCarriedTokens: number
	readonly catalogShareOfCatalog: number
	readonly catalogContextShare: number
	readonly catalogCarryCostUsd: number | null
	readonly taxTokens: number
	readonly taxCostUsd: number | null
	readonly basis: MetricBasis
}

export interface SkillNameMatchSummary {
	readonly invokedPairs: number
	readonly matchedPairs: number
	readonly unlistedThreadPairs: number
	readonly unmatchedPairs: number
	readonly matchRatio: number
	readonly basis: MetricBasis
}

export interface SkillsRecommendation {
	readonly kind: SkillsRecommendationKind
	readonly title: string
	readonly action: string
	readonly deadWeightSkills: number
	readonly unusedSkills: number
	readonly affectedThreads: number
	readonly grossUsd: number
	readonly premiumUsd: number
	readonly netUsd: number
	readonly netPerWeekUsd: number | null
	readonly basis: MetricBasis
}

export interface SkillsTotals {
	readonly countsBasis: MetricBasis
	readonly distinctCatalogs: number
	readonly threadsWithCatalog: number
	readonly mainThreadsWithCatalog: number
	readonly subagentThreadsWithCatalog: number
	readonly workflowThreadsWithCatalog: number
	readonly totalSkills: number
	readonly listedSkills: number
	readonly invokedSkills: number
	readonly unusedSkills: number
	readonly deadWeightSkills: number
	readonly invocations: number
	readonly totalContextTokens: number
	readonly catalogCarriedTokens: number
	readonly catalogContextShare: number
	readonly catalogMainShare: number
	readonly catalogSubagentShare: number
	readonly catalogCarryCostUsd: number | null
	readonly catalogCarryBasis: MetricBasis
	readonly taxTokens: number
	readonly mainTaxTokens: number
	readonly subagentTaxTokens: number
	readonly workflowTaxTokens: number
	readonly taxCostUsd: number | null
	readonly mainTaxCostUsd: number | null
	readonly subagentTaxCostUsd: number | null
	readonly workflowTaxCostUsd: number | null
	readonly taxBasis: MetricBasis
	readonly deadWeightTaxTokens: number
	readonly deadWeightTaxCostUsd: number | null
	readonly deadWeightTaxBasis: MetricBasis
	readonly bodyCarryOwnTokens: number
	readonly bodyCarryTokens: number
	readonly bodyCarryCostUsd: number | null
	readonly bodyCarryBasis: MetricBasis
	readonly workRequests: number
	readonly workCostUsd: number | null
	readonly workBasis: MetricBasis
	readonly entryCharsP10: number
	readonly entryCharsP50: number
	readonly entryCharsP90: number
}

export interface SkillsAnalysis {
	readonly unusedOnly: boolean
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly spanDays: number | null
	readonly spanWeeks: number | null
	readonly totals: SkillsTotals
	readonly byThreadClass: readonly SkillsThreadClassSplit[]
	readonly nameMatch: SkillNameMatchSummary
	readonly recommendation: SkillsRecommendation
	readonly totalRows: number
	readonly rows: readonly SkillRow[]
}

export interface AnalyzeSkillsParams {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly invocations?: readonly SkillInvocation[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly ledger?: LedgerAnalysis
	readonly unusedOnly?: boolean
	readonly range?: TimeRange
	readonly nowMs?: number
}

interface MutableClassTaxBucket {
	tokens: number
	costUsdSum: number
	hasPriced: boolean
	hasUnpriced: boolean
}

interface MutableSkillBucket {
	readonly name: string
	readonly listedThreads: Set<ThreadId>
	readonly mainThreads: Set<ThreadId>
	readonly subagentThreads: Set<ThreadId>
	readonly workflowThreads: Set<ThreadId>
	readonly invokedThreads: Set<ThreadId>
	readonly unusedThreads: Set<ThreadId>
	invocations: number
	readonly entryCharsSamples: number[]
	workRequests: number
	workCostUsdSum: number
	workPriced: number
	workUnpriced: number
	workDerived: number
	workPartial: number
	bodyCarryOwnTokens: number
	bodyCarryTokens: number
	bodyCarryCostUsdSum: number
	bodyCarryPriced: number
	bodyCarryUnpriced: number
	bodyCarryHasEstimated: boolean
	bodyCarryHasAllocated: boolean
	taxTokens: number
	taxCostUsdSum: number
	taxPriced: number
	taxUnpriced: number
	taxHasEstimated: boolean
	taxHasAllocated: boolean
	readonly mainTax: MutableClassTaxBucket
	readonly subagentTax: MutableClassTaxBucket
	readonly workflowTax: MutableClassTaxBucket
}

interface MutableThreadClassCatalogBucket {
	readonly threadClass: SkillThreadClass
	readonly threads: Set<ThreadId>
	catalogCarriedTokens: number
	catalogCostUsdSum: number
	catalogPriced: number
	catalogUnpriced: number
	taxTokens: number
	taxCostUsdSum: number
	taxPriced: number
	taxUnpriced: number
	hasEstimated: boolean
	hasAllocated: boolean
}

const THREAD_CLASS_ORDER: readonly SkillThreadClass[] = ['main', 'subagent', 'workflow', 'other']
const FALLBACK_INVOKED_SKILLS_NAME = 'invoked_skills'

function classifyThreadSource(source: string | undefined): SkillThreadClass {
	if (source === 'main' || source === 'subagent' || source === 'workflow') {
		return source
	}
	return 'other'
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

function mergeMetricBasis(...bases: readonly MetricBasis[]): MetricBasis {
	let hasEstimated = false
	let hasAllocated = false
	for (const b of bases) {
		if (b === 'estimated') hasEstimated = true
		else if (b === 'allocated') hasAllocated = true
	}
	return combineBasis(hasEstimated, hasAllocated)
}

function makeClassTaxBucket(): MutableClassTaxBucket {
	return { tokens: 0, costUsdSum: 0, hasPriced: false, hasUnpriced: false }
}

function resolveClassTaxUsd(bucket: MutableClassTaxBucket): number | null {
	if (bucket.hasPriced) return bucket.costUsdSum
	if (bucket.hasUnpriced) return null
	return 0
}

function makeSkillBucket(name: string): MutableSkillBucket {
	return {
		name,
		listedThreads: new Set(),
		mainThreads: new Set(),
		subagentThreads: new Set(),
		workflowThreads: new Set(),
		invokedThreads: new Set(),
		unusedThreads: new Set(),
		invocations: 0,
		entryCharsSamples: [],
		workRequests: 0,
		workCostUsdSum: 0,
		workPriced: 0,
		workUnpriced: 0,
		workDerived: 0,
		workPartial: 0,
		bodyCarryOwnTokens: 0,
		bodyCarryTokens: 0,
		bodyCarryCostUsdSum: 0,
		bodyCarryPriced: 0,
		bodyCarryUnpriced: 0,
		bodyCarryHasEstimated: false,
		bodyCarryHasAllocated: false,
		taxTokens: 0,
		taxCostUsdSum: 0,
		taxPriced: 0,
		taxUnpriced: 0,
		taxHasEstimated: false,
		taxHasAllocated: false,
		mainTax: makeClassTaxBucket(),
		subagentTax: makeClassTaxBucket(),
		workflowTax: makeClassTaxBucket(),
	}
}

function makeThreadClassCatalogBucket(
	threadClass: SkillThreadClass,
): MutableThreadClassCatalogBucket {
	return {
		threadClass,
		threads: new Set(),
		catalogCarriedTokens: 0,
		catalogCostUsdSum: 0,
		catalogPriced: 0,
		catalogUnpriced: 0,
		taxTokens: 0,
		taxCostUsdSum: 0,
		taxPriced: 0,
		taxUnpriced: 0,
		hasEstimated: false,
		hasAllocated: false,
	}
}

function addToThreadSetMap(
	map: Map<ThreadId, Set<string>>,
	thread: ThreadId,
	skillName: string,
): void {
	let set = map.get(thread)
	if (!set) {
		set = new Set<string>()
		map.set(thread, set)
	}
	set.add(skillName)
}

function buildRecommendation(params: {
	readonly deadWeightSkills: number
	readonly deadWeightTaxCostUsd: number | null
	readonly deadWeightTaxBasis: MetricBasis
	readonly deadWeightThreads: number
	readonly unusedSkills: number
	readonly unusedTaxCostUsd: number | null
	readonly unusedTaxBasis: MetricBasis
	readonly unusedThreads: number
	readonly spanWeeks: number | null
}): SkillsRecommendation {
	const scalePerWeek = (usd: number): number | null => scaleUsdPerWeek(usd, params.spanWeeks)

	if (
		params.deadWeightSkills > 0 &&
		params.deadWeightTaxCostUsd !== null &&
		params.deadWeightTaxCostUsd > 0
	) {
		const netPerWeekUsd = scalePerWeek(params.deadWeightTaxCostUsd)
		const weeklySuffix =
			netPerWeekUsd !== null ? ` (~$${netPerWeekUsd.toFixed(2)}/week)` : ''
		return {
			kind: 'prune_dead_weight_skills',
			title: 'Remove or shorten dead-weight skills',
			action: `${params.deadWeightSkills} dead-weight skills were listed in ${params.deadWeightThreads} threads and never invoked, costing $${params.deadWeightTaxCostUsd.toFixed(2)}${weeklySuffix} in Unused Skill Context Tax. Remove them or shorten their descriptions.`,
			deadWeightSkills: params.deadWeightSkills,
			unusedSkills: params.unusedSkills,
			affectedThreads: params.deadWeightThreads,
			grossUsd: params.deadWeightTaxCostUsd,
			premiumUsd: 0,
			netUsd: params.deadWeightTaxCostUsd,
			netPerWeekUsd,
			basis: params.deadWeightTaxBasis,
		}
	}

	if (params.unusedSkills > 0 && params.unusedTaxCostUsd !== null && params.unusedTaxCostUsd > 0) {
		const netPerWeekUsd = scalePerWeek(params.unusedTaxCostUsd)
		const weeklySuffix =
			netPerWeekUsd !== null ? ` (~$${netPerWeekUsd.toFixed(2)}/week)` : ''
		return {
			kind: 'trim_unused_skill_catalog',
			title: 'Trim unused skills from the skill catalog',
			action: `${params.unusedSkills} listed skills were never invoked across ${params.unusedThreads} threads, costing $${params.unusedTaxCostUsd.toFixed(2)}${weeklySuffix} in Unused Skill Context Tax. Remove unused entries or shorten their descriptions.`,
			deadWeightSkills: params.deadWeightSkills,
			unusedSkills: params.unusedSkills,
			affectedThreads: params.unusedThreads,
			grossUsd: params.unusedTaxCostUsd,
			premiumUsd: 0,
			netUsd: params.unusedTaxCostUsd,
			netPerWeekUsd,
			basis: params.unusedTaxBasis,
		}
	}

	return {
		kind: 'none',
		title: 'No unused skill catalog tax detected',
		action:
			'No unused skill catalog entries incurred priced context tax in this range.',
		deadWeightSkills: params.deadWeightSkills,
		unusedSkills: params.unusedSkills,
		affectedThreads: 0,
		grossUsd: 0,
		premiumUsd: 0,
		netUsd: 0,
		netPerWeekUsd: scalePerWeek(0),
		basis: 'exact',
	}
}

export function analyzeSkills(params: AnalyzeSkillsParams): SkillsAnalysis {
	const unusedOnly = params.unusedOnly === true
	const boundedRange = isBoundedTimeRange(params.range)
	const untilMs = params.range?.untilMs ?? null
	const invocations = params.invocations ?? []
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

	const threadById = new Map<ThreadId, Thread>()
	for (const thread of params.threads) {
		threadById.set(thread.id, thread)
	}

	const catalogByHash = new Map<string, Catalog>()
	for (const catalog of params.catalogs) {
		catalogByHash.set(catalog.hash, catalog)
	}

	const usedSnapshots = new Set<string>(ledger.priceSnapshotIdsUsed)
	const replaySeqsByThread = new Map<ThreadId, Set<number>>()
	const requestAtByThreadSeq = new Map<string, number>()
	const activeThreadIds = new Set<ThreadId>()
	// All skills invoked in a thread (including replayed prefix) suppress Unused Skill Context Tax on forked continuations.
	const invokedSkillsByThread = new Map<ThreadId, Set<string>>()
	// Only non-replay invocation evidence increments invokedThreads and fallback invocation counts.
	const nonReplayInvokedSkillsByThread = new Map<ThreadId, Set<string>>()
	const listedSkillsByThread = new Map<ThreadId, Set<string>>()

	const buckets = new Map<string, MutableSkillBucket>()
	const getBucket = (name: string): MutableSkillBucket => {
		let bucket = buckets.get(name)
		if (!bucket) {
			bucket = makeSkillBucket(name)
			buckets.set(name, bucket)
		}
		return bucket
	}

	// Pass 1: Work under a skill (Request.skill) and replay tracking.
	let totalWorkRequests = 0
	let totalWorkCostUsdSum = 0
	let totalWorkPriced = 0
	let totalWorkUnpriced = 0
	let totalWorkDerived = 0
	let totalWorkPartial = 0

	for (const request of params.requests) {
		requestAtByThreadSeq.set(`${request.thread}\u0000${request.seq}`, request.at)
		if (request.skill !== null && (untilMs === null || !(request.at > untilMs))) {
			addToThreadSetMap(invokedSkillsByThread, request.thread, request.skill)
		}
		if (request.replayOf !== null) {
			let seqs = replaySeqsByThread.get(request.thread)
			if (!seqs) {
				seqs = new Set<number>()
				replaySeqsByThread.set(request.thread, seqs)
			}
			seqs.add(request.seq)
			continue
		}

		if (!isInTimeRange(request.at, params.range)) {
			continue
		}

		activeThreadIds.add(request.thread)

		if (request.skill !== null) {
			addToThreadSetMap(nonReplayInvokedSkillsByThread, request.thread, request.skill)
			const bucket = getBucket(request.skill)
			bucket.workRequests += 1
			totalWorkRequests += 1
			const isPartial = request.usageTrust === 'partial'
			if (isPartial) {
				bucket.workPartial += 1
				totalWorkPartial += 1
			}
			const priced = priceRequest(params.snapshots, request)
			if (priced.kind === 'unpriced') {
				bucket.workUnpriced += 1
				totalWorkUnpriced += 1
			} else {
				usedSnapshots.add(priced.snapshotId)
				bucket.workPriced += 1
				bucket.workCostUsdSum += priced.costUsd
				totalWorkPriced += 1
				totalWorkCostUsdSum += priced.costUsd
				if (priced.usedDerivedPrice) {
					bucket.workDerived += 1
					totalWorkDerived += 1
				}
			}
		}
	}

	// Pass 2: Explicit Skill tool_use invocations (deduped by toolUseId across replays).
	const countedToolUseIds = new Set<string>()
	const explicitInvocationsByThreadSkill = new Map<string, number>()

	for (const inv of invocations) {
		const invAt = requestAtByThreadSeq.get(`${inv.thread}\u0000${inv.seq}`)
		if (untilMs === null || invAt === undefined || invAt <= untilMs) {
			addToThreadSetMap(invokedSkillsByThread, inv.thread, inv.name)
		}
		const isReplay = replaySeqsByThread.get(inv.thread)?.has(inv.seq) === true
		if (isReplay) continue
		// Reserve explicit Skill tool_use IDs before range filtering so a same-ID skill_body
		// arriving after `since` is never miscounted as a brand-new invocation.
		if (inv.toolUseId !== null) {
			if (countedToolUseIds.has(inv.toolUseId)) continue
			countedToolUseIds.add(inv.toolUseId)
		}
		if (boundedRange) {
			if (invAt === undefined || !isInTimeRange(invAt, params.range)) {
				continue
			}
		}
		addToThreadSetMap(nonReplayInvokedSkillsByThread, inv.thread, inv.name)
		const bucket = getBucket(inv.name)
		bucket.invocations += 1
		const pairKey = `${inv.thread}\u0000${inv.name}`
		explicitInvocationsByThreadSkill.set(
			pairKey,
			(explicitInvocationsByThreadSkill.get(pairKey) ?? 0) + 1,
		)
	}

	// Pass 3: Skill body carry cost (including post-compaction invoked_skills re-injections).
	let totalBodyOwnTokens = 0
	let totalBodyCarryTokens = 0
	let totalBodyCarryCostUsdSum = 0
	let totalBodyCarryPriced = 0
	let totalBodyCarryUnpriced = 0
	let totalBodyCarryHasEstimated = false
	let totalBodyCarryHasAllocated = false

	for (const entry of ledger.entries) {
		if (entry.addition.kind !== 'skill_body') continue

		const skillName =
			entry.addition.name !== null && entry.addition.name !== FALLBACK_INVOKED_SKILLS_NAME
				? entry.addition.name
				: null

		if (skillName !== null) {
			const bodyAt =
				requestAtByThreadSeq.get(`${entry.addition.thread}\u0000${entry.addition.seq}`) ??
				(entry.introducedAt > 0 ? entry.introducedAt : undefined)
			if (untilMs === null || bodyAt === undefined || bodyAt <= untilMs) {
				addToThreadSetMap(invokedSkillsByThread, entry.addition.thread, skillName)
			}
			const alreadyAccountedExplicitCall =
				entry.addition.toolUseId !== null && countedToolUseIds.has(entry.addition.toolUseId)
			if (!entry.introducedOnReplay && entry.introducedInRange && !alreadyAccountedExplicitCall) {
				addToThreadSetMap(nonReplayInvokedSkillsByThread, entry.addition.thread, skillName)
			}
			if (
				!entry.introducedOnReplay &&
				entry.introducedInRange &&
				entry.addition.toolUseId !== null &&
				!alreadyAccountedExplicitCall
			) {
				countedToolUseIds.add(entry.addition.toolUseId)
				const bucket = getBucket(skillName)
				bucket.invocations += 1
				const pairKey = `${entry.addition.thread}\u0000${skillName}`
				explicitInvocationsByThreadSkill.set(
					pairKey,
					(explicitInvocationsByThreadSkill.get(pairKey) ?? 0) + 1,
				)
			}
		}

		if (!entry.introducedInRange && entry.carryRequests === 0) continue

		if (!entry.introducedOnReplay && entry.introducedInRange) {
			totalBodyOwnTokens += entry.ownTokens
		}
		totalBodyCarryTokens += entry.carriedTokens
		if (entry.carryCostUsd !== null) {
			totalBodyCarryCostUsdSum += entry.carryCostUsd
			if (entry.carryRequests > 0) totalBodyCarryPriced += 1
		}
		if (entry.unpricedCarryRequests > 0 || entry.carryCostUsd === null) {
			totalBodyCarryUnpriced += 1
			totalBodyCarryHasEstimated = true
		}
		if (entry.carryCostBasis === 'estimated') totalBodyCarryHasEstimated = true
		if (entry.carryCostBasis === 'allocated') totalBodyCarryHasAllocated = true

		if (skillName !== null) {
			const bucket = getBucket(skillName)
			if (!entry.introducedOnReplay && entry.introducedInRange) {
				bucket.bodyCarryOwnTokens += entry.ownTokens
			}
			bucket.bodyCarryTokens += entry.carriedTokens
			if (entry.carryCostUsd !== null) {
				bucket.bodyCarryCostUsdSum += entry.carryCostUsd
				if (entry.carryRequests > 0) bucket.bodyCarryPriced += 1
			}
			if (entry.unpricedCarryRequests > 0 || entry.carryCostUsd === null) {
				bucket.bodyCarryUnpriced += 1
				bucket.bodyCarryHasEstimated = true
			}
			if (entry.carryCostBasis === 'estimated') bucket.bodyCarryHasEstimated = true
			if (entry.carryCostBasis === 'allocated') bucket.bodyCarryHasAllocated = true
		}
	}

	// Count invokedThreads and infer one fallback invocation only from non-replay evidence so forked replays never double-count.
	const hasRequests = params.requests.length > 0
	for (const [threadId, skills] of nonReplayInvokedSkillsByThread.entries()) {
		if (hasRequests && !activeThreadIds.has(threadId)) continue
		for (const skillName of skills) {
			const bucket = getBucket(skillName)
			bucket.invokedThreads.add(threadId)
			const pairKey = `${threadId}\u0000${skillName}`
			if (!explicitInvocationsByThreadSkill.has(pairKey)) {
				bucket.invocations += 1
			}
		}
	}

	// Pass 4: Skill catalog membership (from all emitted catalog additions in active threads) and Unused Skill Context Tax (from carried entries).
	const classBuckets = new Map<SkillThreadClass, MutableThreadClassCatalogBucket>([
		['main', makeThreadClassCatalogBucket('main')],
		['subagent', makeThreadClassCatalogBucket('subagent')],
		['workflow', makeThreadClassCatalogBucket('workflow')],
	])
	const getClassBucket = (cls: SkillThreadClass): MutableThreadClassCatalogBucket => {
		let b = classBuckets.get(cls)
		if (!b) {
			b = makeThreadClassCatalogBucket(cls)
			classBuckets.set(cls, b)
		}
		return b
	}

	const threadsWithCatalog = new Set<ThreadId>()
	const seenCatalogHashes = new Set<string>()
	const allEntryCharsSamples: number[] = []

	for (const addition of params.additions) {
		if (addition.kind !== 'skill_catalog') continue
		const threadId = addition.thread
		const addAt = requestAtByThreadSeq.get(`${threadId}\u0000${addition.seq}`)
		// Exclude catalogs introduced after the report's upper bound while keeping pre-range catalogs carried into range.
		if (untilMs !== null && addAt !== undefined && addAt > untilMs) continue
		const isActiveThread = !hasRequests || activeThreadIds.has(threadId)
		const catalog = addition.key !== null ? catalogByHash.get(addition.key) : undefined

		if (catalog && catalog.entries.length > 0) {
			for (const ce of catalog.entries) {
				addToThreadSetMap(listedSkillsByThread, threadId, ce.name)
			}
		}

		if (!isActiveThread) continue

		const threadClass = classifyThreadSource(threadById.get(threadId)?.source)
		const clsBucket = getClassBucket(threadClass)
		threadsWithCatalog.add(threadId)
		clsBucket.threads.add(threadId)

		if (!catalog || catalog.entries.length === 0) continue
		seenCatalogHashes.add(catalog.hash)
		const invokedInThread = invokedSkillsByThread.get(threadId)
		for (const ce of catalog.entries) {
			allEntryCharsSamples.push(ce.chars)
			const bucket = getBucket(ce.name)
			bucket.listedThreads.add(threadId)
			if (threadClass === 'main') bucket.mainThreads.add(threadId)
			else if (threadClass === 'subagent') bucket.subagentThreads.add(threadId)
			else if (threadClass === 'workflow') bucket.workflowThreads.add(threadId)
			bucket.entryCharsSamples.push(ce.chars)
			if (!invokedInThread?.has(ce.name)) {
				bucket.unusedThreads.add(threadId)
			}
		}
	}

	let totalCatalogCarriedTokens = 0
	let totalCatalogCostUsdSum = 0
	let totalCatalogPriced = 0
	let totalCatalogUnpriced = 0
	let totalCatalogHasEstimated = false
	let totalCatalogHasAllocated = false

	let totalTaxTokens = 0
	let totalTaxCostUsdSum = 0
	let totalTaxPriced = 0
	let totalTaxUnpriced = 0
	let totalTaxHasEstimated = false
	let totalTaxHasAllocated = false

	for (const entry of ledger.entries) {
		if (entry.addition.kind !== 'skill_catalog') continue
		// Keep the carryRequests guard strictly for token and cost allocation so zero-prompt stubs add no tax.
		if (entry.carryRequests === 0) continue

		const threadId = entry.addition.thread
		const thread = threadById.get(threadId)
		const threadClass = classifyThreadSource(thread?.source)
		const clsBucket = getClassBucket(threadClass)

		threadsWithCatalog.add(threadId)
		clsBucket.threads.add(threadId)
		totalCatalogCarriedTokens += entry.carriedTokens
		clsBucket.catalogCarriedTokens += entry.carriedTokens

		const entryHasUnpriced = entry.unpricedCarryRequests > 0 || entry.carryCostUsd === null
		if (entry.carryCostUsd !== null) {
			totalCatalogCostUsdSum += entry.carryCostUsd
			totalCatalogPriced += 1
			clsBucket.catalogCostUsdSum += entry.carryCostUsd
			clsBucket.catalogPriced += 1
		}
		if (entryHasUnpriced) {
			totalCatalogUnpriced += 1
			clsBucket.catalogUnpriced += 1
			totalCatalogHasEstimated = true
			clsBucket.hasEstimated = true
		}
		if (entry.carryCostBasis === 'estimated') {
			totalCatalogHasEstimated = true
			clsBucket.hasEstimated = true
		} else if (entry.carryCostBasis === 'allocated') {
			totalCatalogHasAllocated = true
			clsBucket.hasAllocated = true
		}

		const hash = entry.addition.key
		const catalog = hash !== null ? catalogByHash.get(hash) : undefined
		if (!catalog || catalog.entries.length === 0) continue

		seenCatalogHashes.add(catalog.hash)
		let totalEntryChars = 0
		for (const ce of catalog.entries) {
			totalEntryChars += ce.chars
		}
		if (totalEntryChars <= 0) continue

		const invokedInThread = invokedSkillsByThread.get(threadId)
		// Splitting a catalog addition across its entries by entry.chars is always at most 'allocated'.
		const taxEntryIsEstimated = entry.carryCostBasis === 'estimated' || entryHasUnpriced

		for (const ce of catalog.entries) {
			const bucket = getBucket(ce.name)
			if (invokedInThread?.has(ce.name)) {
				continue
			}

			const weight = ce.chars / totalEntryChars
			const shareTokens = entry.carriedTokens * weight
			const shareCost = entry.carryCostUsd !== null ? entry.carryCostUsd * weight : null

			bucket.taxTokens += shareTokens
			totalTaxTokens += shareTokens
			clsBucket.taxTokens += shareTokens

			if (taxEntryIsEstimated) {
				bucket.taxHasEstimated = true
				totalTaxHasEstimated = true
				clsBucket.hasEstimated = true
			} else {
				bucket.taxHasAllocated = true
				totalTaxHasAllocated = true
				clsBucket.hasAllocated = true
			}

			if (shareCost !== null) {
				bucket.taxCostUsdSum += shareCost
				bucket.taxPriced += 1
				totalTaxCostUsdSum += shareCost
				totalTaxPriced += 1
				clsBucket.taxCostUsdSum += shareCost
				clsBucket.taxPriced += 1
			}
			if (entryHasUnpriced) {
				bucket.taxUnpriced += 1
				totalTaxUnpriced += 1
				clsBucket.taxUnpriced += 1
			}

			const classTarget =
				threadClass === 'main'
					? bucket.mainTax
					: threadClass === 'subagent'
						? bucket.subagentTax
						: threadClass === 'workflow'
							? bucket.workflowTax
							: null
			if (classTarget) {
				classTarget.tokens += shareTokens
				if (shareCost !== null) {
					classTarget.costUsdSum += shareCost
					classTarget.hasPriced = true
				}
				if (entryHasUnpriced) {
					classTarget.hasUnpriced = true
				}
			}
		}
	}

	// Pass 5: Name match rate (invoked skill names appearing in their own thread's skill_listing).
	let invokedPairs = 0
	let matchedPairs = 0
	let unlistedThreadPairs = 0
	let unmatchedPairs = 0

	for (const [threadId, invokedSet] of nonReplayInvokedSkillsByThread.entries()) {
		if (hasRequests && !activeThreadIds.has(threadId)) continue
		const listedSet = listedSkillsByThread.get(threadId)
		for (const skillName of invokedSet) {
			invokedPairs += 1
			if (!listedSet || listedSet.size === 0) {
				unlistedThreadPairs += 1
			} else if (listedSet.has(skillName)) {
				matchedPairs += 1
			} else {
				unmatchedPairs += 1
			}
		}
	}

	// Build rows and aggregate dead-weight / unused totals.
	let listedSkills = 0
	let invokedSkills = 0
	let unusedSkills = 0
	let deadWeightSkills = 0
	let totalInvocations = 0

	let deadWeightTaxTokens = 0
	let deadWeightTaxCostSum = 0
	let deadWeightTaxPriced = 0
	let deadWeightTaxUnpriced = 0
	let deadWeightTaxHasEstimated = false
	let deadWeightTaxHasAllocated = false
	const deadWeightThreadSet = new Set<ThreadId>()

	let unusedTaxCostSum = 0
	let unusedTaxPriced = 0
	let unusedTaxUnpriced = 0
	let unusedTaxHasEstimated = false
	let unusedTaxHasAllocated = false
	const unusedThreadSet = new Set<ThreadId>()

	const allRows: SkillRow[] = [...buckets.values()].map((bucket): SkillRow => {
		const listedCount = bucket.listedThreads.size
		const invokedThreadCount = bucket.invokedThreads.size
		const unusedThreadCount = bucket.unusedThreads.size
		// Use the same historical thread-level invocation evidence that suppresses Unused Skill Context Tax:
		// a skill is unused across active threads only if it was never invoked in any of them (not even pre-`since`).
		const neverInvokedInListedThreads =
			listedCount > 0 && invokedThreadCount === 0 && unusedThreadCount === listedCount
		const isDeadWeight = listedCount >= DEAD_WEIGHT_MIN_THREADS && neverInvokedInListedThreads
		const isUnused = neverInvokedInListedThreads

		if (listedCount > 0) listedSkills += 1
		if (invokedThreadCount > 0) invokedSkills += 1
		if (isUnused) unusedSkills += 1
		if (isDeadWeight) deadWeightSkills += 1
		totalInvocations += bucket.invocations

		const workCostUsd =
			bucket.workPriced > 0
				? bucket.workCostUsdSum
				: bucket.workUnpriced > 0
					? null
					: 0
		const workBasis: MetricBasis =
			bucket.workUnpriced > 0 || bucket.workDerived > 0 || bucket.workPartial > 0
				? 'estimated'
				: 'exact'

		const bodyCarryCostUsd =
			bucket.bodyCarryPriced > 0
				? bucket.bodyCarryCostUsdSum
				: bucket.bodyCarryUnpriced > 0
					? null
					: 0
		const bodyCarryBasis = combineBasis(
			bucket.bodyCarryHasEstimated || bucket.bodyCarryUnpriced > 0,
			bucket.bodyCarryHasAllocated,
		)

		const taxCostUsd =
			bucket.taxPriced > 0
				? bucket.taxCostUsdSum
				: bucket.taxUnpriced > 0
					? null
					: 0
		const taxBasis = combineBasis(
			bucket.taxHasEstimated || bucket.taxUnpriced > 0,
			bucket.taxHasAllocated,
		)

		if (isDeadWeight) {
			deadWeightTaxTokens += bucket.taxTokens
			if (taxCostUsd !== null && bucket.taxPriced > 0) {
				deadWeightTaxCostSum += taxCostUsd
				deadWeightTaxPriced += 1
			}
			if (bucket.taxUnpriced > 0 || taxCostUsd === null) {
				deadWeightTaxUnpriced += 1
				deadWeightTaxHasEstimated = true
			}
			if (taxBasis === 'estimated') deadWeightTaxHasEstimated = true
			if (taxBasis === 'allocated') deadWeightTaxHasAllocated = true
			for (const tid of bucket.unusedThreads) deadWeightThreadSet.add(tid)
		}

		if (isUnused) {
			if (taxCostUsd !== null && bucket.taxPriced > 0) {
				unusedTaxCostSum += taxCostUsd
				unusedTaxPriced += 1
			}
			if (bucket.taxUnpriced > 0 || taxCostUsd === null) {
				unusedTaxUnpriced += 1
				unusedTaxHasEstimated = true
			}
			if (taxBasis === 'estimated') unusedTaxHasEstimated = true
			if (taxBasis === 'allocated') unusedTaxHasAllocated = true
			for (const tid of bucket.unusedThreads) unusedThreadSet.add(tid)
		}

		const sortedEntryChars = bucket.entryCharsSamples.slice().sort((a, b) => a - b)
		const contributingBases: MetricBasis[] = []
		if (bucket.workRequests > 0) contributingBases.push(workBasis)
		if (bucket.bodyCarryTokens > 0 || bucket.bodyCarryUnpriced > 0) {
			contributingBases.push(bodyCarryBasis)
		}
		if (unusedThreadCount > 0) contributingBases.push(taxBasis)
		const rowBasis = contributingBases.length > 0 ? mergeMetricBasis(...contributingBases) : 'exact'

		return {
			name: bucket.name,
			countsBasis: 'exact',
			listedThreads: listedCount,
			mainThreads: bucket.mainThreads.size,
			subagentThreads: bucket.subagentThreads.size,
			workflowThreads: bucket.workflowThreads.size,
			invokedThreads: invokedThreadCount,
			unusedThreads: unusedThreadCount,
			invocations: bucket.invocations,
			deadWeight: isDeadWeight,
			entryCharsMedian: percentile(sortedEntryChars, 0.5),
			workRequests: bucket.workRequests,
			workCostUsd,
			workBasis,
			bodyCarryOwnTokens: bucket.bodyCarryOwnTokens,
			bodyCarryTokens: bucket.bodyCarryTokens,
			bodyCarryCostUsd,
			bodyCarryBasis,
			taxTokens: bucket.taxTokens,
			mainTaxTokens: bucket.mainTax.tokens,
			subagentTaxTokens: bucket.subagentTax.tokens,
			workflowTaxTokens: bucket.workflowTax.tokens,
			taxCostUsd,
			mainTaxCostUsd: resolveClassTaxUsd(bucket.mainTax),
			subagentTaxCostUsd: resolveClassTaxUsd(bucket.subagentTax),
			workflowTaxCostUsd: resolveClassTaxUsd(bucket.workflowTax),
			taxBasis,
			basis: rowBasis,
		}
	})

	allRows.sort((a, b) => {
		const aTax = a.taxCostUsd ?? -1
		const bTax = b.taxCostUsd ?? -1
		if (bTax !== aTax) return bTax - aTax
		const aBody = a.bodyCarryCostUsd ?? -1
		const bBody = b.bodyCarryCostUsd ?? -1
		if (bBody !== aBody) return bBody - aBody
		const aWork = a.workCostUsd ?? -1
		const bWork = b.workCostUsd ?? -1
		if (bWork !== aWork) return bWork - aWork
		if (b.listedThreads !== a.listedThreads) return b.listedThreads - a.listedThreads
		return a.name.localeCompare(b.name)
	})

	const filteredRows = unusedOnly
		? allRows.filter(
				(row) =>
					row.listedThreads > 0 &&
					row.invocations === 0 &&
					row.unusedThreads === row.listedThreads,
			)
		: allRows

	const totalContextTokens = ledger.closure.totalPromptTokens
	const byThreadClass: SkillsThreadClassSplit[] = THREAD_CLASS_ORDER.filter((cls) =>
		classBuckets.has(cls),
	).map((cls): SkillsThreadClassSplit => {
		const b = classBuckets.get(cls)!
		return {
			threadClass: cls,
			threadsWithCatalog: b.threads.size,
			catalogCarriedTokens: b.catalogCarriedTokens,
			catalogShareOfCatalog:
				totalCatalogCarriedTokens > 0 ? b.catalogCarriedTokens / totalCatalogCarriedTokens : 0,
			catalogContextShare:
				totalContextTokens > 0 ? b.catalogCarriedTokens / totalContextTokens : 0,
			catalogCarryCostUsd:
				b.catalogPriced > 0 ? b.catalogCostUsdSum : b.catalogUnpriced > 0 ? null : 0,
			taxTokens: b.taxTokens,
			taxCostUsd: b.taxPriced > 0 ? b.taxCostUsdSum : b.taxUnpriced > 0 ? null : 0,
			basis: combineBasis(b.hasEstimated || b.catalogUnpriced > 0 || b.taxUnpriced > 0, b.hasAllocated),
		}
	})

	const mainCls = classBuckets.get('main')!
	const subCls = classBuckets.get('subagent')!
	const wfCls = classBuckets.get('workflow')!

	const deadWeightTaxCostUsd =
		deadWeightTaxPriced > 0
			? deadWeightTaxCostSum
			: deadWeightTaxUnpriced > 0
				? null
				: 0
	const deadWeightTaxBasis = combineBasis(
		deadWeightTaxHasEstimated || deadWeightTaxUnpriced > 0,
		deadWeightTaxHasAllocated,
	)

	const unusedTaxCostUsd =
		unusedTaxPriced > 0 ? unusedTaxCostSum : unusedTaxUnpriced > 0 ? null : 0
	const unusedTaxBasis = combineBasis(
		unusedTaxHasEstimated || unusedTaxUnpriced > 0,
		unusedTaxHasAllocated,
	)

	const sortedAllEntryChars = allEntryCharsSamples.slice().sort((a, b) => a - b)

	const recommendation = buildRecommendation({
		deadWeightSkills,
		deadWeightTaxCostUsd,
		deadWeightTaxBasis,
		deadWeightThreads: deadWeightThreadSet.size,
		unusedSkills,
		unusedTaxCostUsd,
		unusedTaxBasis,
		unusedThreads: unusedThreadSet.size,
		spanWeeks: ledger.spanWeeks,
	})

	return {
		unusedOnly,
		priceSnapshotIdsUsed: [...usedSnapshots].sort((a, b) => a.localeCompare(b)),
		spanDays: ledger.spanDays,
		spanWeeks: ledger.spanWeeks,
		totals: {
			countsBasis: 'exact',
			distinctCatalogs: boundedRange
				? seenCatalogHashes.size
				: Math.max(params.catalogs.length, seenCatalogHashes.size),
			threadsWithCatalog: threadsWithCatalog.size,
			mainThreadsWithCatalog: mainCls.threads.size,
			subagentThreadsWithCatalog: subCls.threads.size,
			workflowThreadsWithCatalog: wfCls.threads.size,
			totalSkills: allRows.length,
			listedSkills,
			invokedSkills,
			unusedSkills,
			deadWeightSkills,
			invocations: totalInvocations,
			totalContextTokens,
			catalogCarriedTokens: totalCatalogCarriedTokens,
			catalogContextShare:
				totalContextTokens > 0 ? totalCatalogCarriedTokens / totalContextTokens : 0,
			catalogMainShare:
				totalCatalogCarriedTokens > 0
					? mainCls.catalogCarriedTokens / totalCatalogCarriedTokens
					: 0,
			catalogSubagentShare:
				totalCatalogCarriedTokens > 0
					? subCls.catalogCarriedTokens / totalCatalogCarriedTokens
					: 0,
			catalogCarryCostUsd:
				totalCatalogPriced > 0
					? totalCatalogCostUsdSum
					: totalCatalogUnpriced > 0
						? null
						: 0,
			catalogCarryBasis: combineBasis(
				totalCatalogHasEstimated || totalCatalogUnpriced > 0,
				totalCatalogHasAllocated,
			),
			taxTokens: totalTaxTokens,
			mainTaxTokens: mainCls.taxTokens,
			subagentTaxTokens: subCls.taxTokens,
			workflowTaxTokens: wfCls.taxTokens,
			taxCostUsd: totalTaxPriced > 0 ? totalTaxCostUsdSum : totalTaxUnpriced > 0 ? null : 0,
			mainTaxCostUsd:
				mainCls.taxPriced > 0 ? mainCls.taxCostUsdSum : mainCls.taxUnpriced > 0 ? null : 0,
			subagentTaxCostUsd:
				subCls.taxPriced > 0 ? subCls.taxCostUsdSum : subCls.taxUnpriced > 0 ? null : 0,
			workflowTaxCostUsd:
				wfCls.taxPriced > 0 ? wfCls.taxCostUsdSum : wfCls.taxUnpriced > 0 ? null : 0,
			taxBasis: combineBasis(
				totalTaxHasEstimated || totalTaxUnpriced > 0,
				totalTaxHasAllocated,
			),
			deadWeightTaxTokens,
			deadWeightTaxCostUsd,
			deadWeightTaxBasis,
			bodyCarryOwnTokens: totalBodyOwnTokens,
			bodyCarryTokens: totalBodyCarryTokens,
			bodyCarryCostUsd:
				totalBodyCarryPriced > 0
					? totalBodyCarryCostUsdSum
					: totalBodyCarryUnpriced > 0
						? null
						: 0,
			bodyCarryBasis: combineBasis(
				totalBodyCarryHasEstimated || totalBodyCarryUnpriced > 0,
				totalBodyCarryHasAllocated,
			),
			workRequests: totalWorkRequests,
			workCostUsd:
				totalWorkPriced > 0 ? totalWorkCostUsdSum : totalWorkUnpriced > 0 ? null : 0,
			workBasis:
				totalWorkUnpriced > 0 || totalWorkDerived > 0 || totalWorkPartial > 0
					? 'estimated'
					: 'exact',
			entryCharsP10: percentile(sortedAllEntryChars, 0.1),
			entryCharsP50: percentile(sortedAllEntryChars, 0.5),
			entryCharsP90: percentile(sortedAllEntryChars, 0.9),
		},
		byThreadClass,
		nameMatch: {
			invokedPairs,
			matchedPairs,
			unlistedThreadPairs,
			unmatchedPairs,
			matchRatio: invokedPairs > 0 ? matchedPairs / invokedPairs : 1,
			basis: 'exact',
		},
		recommendation,
		totalRows: filteredRows.length,
		rows: filteredRows,
	}
}
