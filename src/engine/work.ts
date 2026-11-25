import {
	EVIDENCE_SOURCES,
	type Addition,
	type Dispatch,
	type Evidence,
	type EvidenceSource,
	type MetricBasis,
	type PrefixMutationEvent,
	type Request,
	type Thread,
	type ThreadId,
	type TimeRange,
	type WorkRef,
} from '../domain.ts'
import { analyzeCacheBreaks, type CacheBreaksAnalysis } from './breaks.ts'
import { priceRequest, type PriceSnapshot } from './cost.ts'
import { ALL_TIME_RANGE, computeEffectiveSpan, isInTimeRange } from './range.ts'

export type EvidenceBasis = 'exact' | 'inferred'
export type WorkRowKey = WorkRef | 'unattributed'

export interface EvidenceRankSpec {
	readonly source: EvidenceSource
	readonly rank: 1 | 2 | 3 | 4 | 5 | 6
	readonly basis: EvidenceBasis
	readonly weak: boolean
}

export const EVIDENCE_RANK: Readonly<Record<EvidenceSource, EvidenceRankSpec>> = {
	orca_item_link: { source: 'orca_item_link', rank: 1, basis: 'exact', weak: false },
	dispatch_origin: { source: 'dispatch_origin', rank: 2, basis: 'exact', weak: false },
	worktree_meta: { source: 'worktree_meta', rank: 3, basis: 'exact', weak: false },
	pr_link: { source: 'pr_link', rank: 4, basis: 'exact', weak: false },
	branch: { source: 'branch', rank: 5, basis: 'inferred', weak: false },
	commit_trailer: { source: 'commit_trailer', rank: 6, basis: 'inferred', weak: true },
}

const BRANCH_TICKET_PATTERN = /\b([a-z]{2,6})-(\d+)\b/i
const LINEAR_ISSUE_PATTERN = /^([a-z]{2,10})-(\d+)$/i
const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const PR_URL_PATTERN = /\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#]|$)/i
const PR_REF_SLUG_PATTERN = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/
const PR_NUMBER_ONLY_PATTERN = /^#?(\d+)$/
const SAFE_ITEM_UID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const TRAILER_LINE_PATTERN =
	/^(?:ticket|issue|linear|fixes|closes|resolves|refs|ref|part-of|related|story|task)\s*:\s*(.+)$/i
const GLOBAL_TICKET_PATTERN = /\b([a-z]{2,6})-(\d+)\b/gi
const UPPER_TICKET_PATTERN = /\b([A-Z]{2,6})-(\d+)\b/g

const TECHNICAL_KEY_PREFIXES: ReadonlySet<string> = new Set([
	'UTF',
	'ISO',
	'SHA',
	'RFC',
	'HTTP',
	'HTTPS',
	'TLS',
	'SSL',
	'AES',
	'RSA',
	'MD',
	'ASCII',
	'BASE',
	'TCP',
	'UDP',
	'IP',
	'DNS',
	'ES',
	'ECMA',
	'PR',
	'MR',
	'ID',
	'UUID',
	'JSON',
	'YAML',
	'TOML',
	'SQL',
	'CLI',
	'API',
	'SDK',
	'CPU',
	'GPU',
	'RAM',
	'SSD',
	'USB',
	'POSIX',
	'CVE',
	'CWE',
	'NODE',
	'NPM',
	'EXIT',
	'ERR',
	'HTTP2',
])

export function extractTicketKeyFromBranch(branch: string | null | undefined): WorkRef | null {
	if (!branch) return null
	const match = BRANCH_TICKET_PATTERN.exec(branch)
	if (!match) return null
	return `ticket:${match[1]!.toUpperCase()}-${match[2]!}`
}

export function normalizeLinearIssueRef(raw: string | null | undefined): WorkRef | null {
	if (!raw) return null
	const trimmed = raw.trim()
	const match = LINEAR_ISSUE_PATTERN.exec(trimmed)
	if (!match) return null
	return `ticket:${match[1]!.toUpperCase()}-${match[2]!}`
}

export function normalizeRepoSlug(raw: string | null | undefined): string | null {
	if (!raw) return null
	const trimmed = raw.trim().replace(/\.git$/i, '')
	if (REPO_SLUG_PATTERN.test(trimmed)) {
		return trimmed
	}
	const parts = trimmed.split('/').filter((p) => p.length > 0)
	if (parts.length >= 2) {
		const candidate = `${parts[parts.length - 2]!}/${parts[parts.length - 1]!}`
		if (REPO_SLUG_PATTERN.test(candidate)) {
			return candidate
		}
	}
	return null
}

export function normalizePrRef(prNumber: number, repoSlug?: string | null): WorkRef | null {
	if (!Number.isInteger(prNumber) || prNumber <= 0) return null
	const slug = normalizeRepoSlug(repoSlug)
	return slug ? `pr:${slug}#${prNumber}` : `pr:#${prNumber}`
}

export function parsePrUrlRef(url: string | null | undefined): WorkRef | null {
	if (!url) return null
	const match = PR_URL_PATTERN.exec(url.trim())
	if (!match) return null
	const prNumber = Number.parseInt(match[2]!, 10)
	return normalizePrRef(prNumber, match[1]!)
}

export function normalizePrRefString(
	raw: string | number | null | undefined,
	repoSlug?: string | null,
): WorkRef | null {
	if (typeof raw === 'number') {
		return normalizePrRef(raw, repoSlug)
	}
	if (typeof raw !== 'string') return null
	const trimmed = raw.trim()
	if (trimmed.length === 0) return null
	const slugMatch = PR_REF_SLUG_PATTERN.exec(trimmed)
	if (slugMatch) {
		const prNumber = Number.parseInt(slugMatch[2]!, 10)
		return normalizePrRef(prNumber, slugMatch[1]!)
	}
	const fromUrl = parsePrUrlRef(trimmed)
	if (fromUrl) return fromUrl
	const numMatch = PR_NUMBER_ONLY_PATTERN.exec(trimmed)
	if (numMatch) {
		const prNumber = Number.parseInt(numMatch[1]!, 10)
		return normalizePrRef(prNumber, repoSlug)
	}
	return null
}

export function normalizeItemRef(rawUid: string | null | undefined): WorkRef | null {
	if (!rawUid) return null
	const trimmed = rawUid.trim()
	if (!SAFE_ITEM_UID_PATTERN.test(trimmed)) return null
	return `item:${trimmed}`
}

export function normalizeOriginRef(originRef: string | null | undefined): WorkRef | null {
	if (!originRef) return null
	const trimmed = originRef.trim()
	if (trimmed.startsWith('bot-item:')) {
		return normalizeItemRef(trimmed.slice('bot-item:'.length))
	}
	if (trimmed.startsWith('item:')) {
		return normalizeItemRef(trimmed.slice('item:'.length))
	}
	if (trimmed.startsWith('ticket:')) {
		return normalizeLinearIssueRef(trimmed.slice('ticket:'.length))
	}
	if (trimmed.startsWith('pr:')) {
		return normalizePrRefString(trimmed.slice('pr:'.length))
	}
	return null
}

export function extractTicketRefsFromCommitMessage(message: string): readonly WorkRef[] {
	const found: WorkRef[] = []
	const seen = new Set<WorkRef>()

	const addCandidate = (prefix: string, num: string, allowTechnical: boolean) => {
		const upper = prefix.toUpperCase()
		if (!allowTechnical && TECHNICAL_KEY_PREFIXES.has(upper)) return
		const ref: WorkRef = `ticket:${upper}-${num}`
		if (!seen.has(ref)) {
			seen.add(ref)
			found.push(ref)
		}
	}

	const lines = message.split(/\r?\n/)
	for (const line of lines) {
		const trailerMatch = TRAILER_LINE_PATTERN.exec(line.trim())
		if (!trailerMatch) continue
		const rhs = trailerMatch[1]!
		GLOBAL_TICKET_PATTERN.lastIndex = 0
		for (const match of rhs.matchAll(GLOBAL_TICKET_PATTERN)) {
			addCandidate(match[1]!, match[2]!, true)
		}
	}

	UPPER_TICKET_PATTERN.lastIndex = 0
	for (const match of message.matchAll(UPPER_TICKET_PATTERN)) {
		addCandidate(match[1]!, match[2]!, false)
	}

	return found
}

export function normalizeCliWorkRef(raw: string): WorkRowKey | null {
	const trimmed = raw.trim()
	if (trimmed.length === 0) return null
	if (trimmed.toLowerCase() === 'unattributed') return 'unattributed'
	if (trimmed.startsWith('ticket:')) {
		return normalizeLinearIssueRef(trimmed.slice('ticket:'.length))
	}
	if (trimmed.startsWith('pr:')) {
		return normalizePrRefString(trimmed.slice('pr:'.length))
	}
	if (trimmed.startsWith('item:')) {
		return normalizeItemRef(trimmed.slice('item:'.length))
	}
	return normalizeLinearIssueRef(trimmed)
}

export interface WorkRow {
	readonly ref: WorkRowKey
	readonly isUnattributed: boolean
	readonly countsBasis: MetricBasis
	readonly totalCostUsd: number | null
	readonly exactCostUsd: number
	readonly inferredCostUsd: number
	readonly unattributedCostUsd: number
	readonly costShare: number | null
	readonly requests: number
	readonly exactRequests: number
	readonly inferredRequests: number
	readonly unpricedRequests: number
	readonly threads: number
	readonly subagentThreads: number
	readonly coordinationThreads: number
	readonly subagentCostUsd: number
	readonly subagentShare: number
	readonly coordinationCostUsd: number
	readonly coordinationShare: number
	readonly cacheWasteUsd: number | null
	readonly cacheWasteBasis: MetricBasis
	readonly cacheBreaks: number
	readonly sources: readonly EvidenceSource[]
	readonly conflict: boolean
	readonly conflictingRefs: readonly WorkRef[]
	readonly basis: MetricBasis
}

export interface WorkTotals {
	readonly countsBasis: MetricBasis
	readonly totalRefs: number
	readonly exactRefs: number
	readonly inferredRefs: number
	readonly mixedRefs: number
	readonly conflictRefs: number
	readonly threads: number
	readonly requests: number
	readonly pricedRequests: number
	readonly unpricedRequests: number
	readonly totalCostUsd: number | null
	readonly totalCostBasis: MetricBasis
	readonly exactCostUsd: number
	readonly inferredCostUsd: number
	readonly unattributedCostUsd: number
	readonly exactShare: number | null
	readonly inferredShare: number | null
	readonly unattributedShare: number | null
	readonly exactRequests: number
	readonly inferredRequests: number
	readonly unattributedRequests: number
	readonly cacheWasteUsd: number | null
	readonly cacheWasteBasis: MetricBasis
	readonly cacheBreaks: number
}

export type WorkRecommendationKind = 'link_evidence' | 'resolve_conflicts' | 'none'

export interface WorkRecommendation {
	readonly kind: WorkRecommendationKind
	readonly title: string
	readonly action: string
	readonly nonExactShare: number
	readonly unattributedShare: number
	readonly unattributedCostUsd: number
	readonly nonExactCostUsd: number
	readonly conflictRefs: number
	readonly basis: MetricBasis
}

export interface WorkAnalysis {
	readonly range: TimeRange
	readonly filterRef: WorkRowKey | null
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly spanDays: number | null
	readonly spanWeeks: number | null
	readonly totals: WorkTotals
	readonly recommendation: WorkRecommendation
	readonly unattributed: WorkRow
	readonly rows: readonly WorkRow[]
}

export interface ExplainRefEvidenceItem {
	readonly thread: ThreadId
	readonly threadClass: string
	readonly fromSeq: number
	readonly ref: WorkRef
	readonly source: EvidenceSource
	readonly rank: 1 | 2 | 3 | 4 | 5 | 6
	readonly basis: EvidenceBasis
	readonly inheritedFrom: ThreadId | null
	readonly spawnSeq: number | null
	readonly active: boolean
	readonly conflicting: boolean
}

export interface ExplainRefThreadSummary {
	readonly thread: ThreadId
	readonly sessionId: string
	readonly threadClass: string
	readonly isCoordination: boolean
	readonly requests: number
	readonly totalCostUsd: number | null
	readonly exactCostUsd: number
	readonly inferredCostUsd: number
	readonly cacheWasteUsd: number | null
	readonly sources: readonly EvidenceSource[]
	readonly conflict: boolean
	readonly conflictingRefs: readonly WorkRef[]
	readonly basis: MetricBasis
}

export interface ExplainRefConflictDetail {
	readonly thread: ThreadId
	readonly seq: number
	readonly winnerRef: WorkRef
	readonly winnerSource: EvidenceSource
	readonly otherRef: WorkRef
	readonly otherSource: EvidenceSource
}

export type ExplainRefResult =
	| { readonly status: 'not_found'; readonly ref: WorkRowKey }
	| {
			readonly status: 'found'
			readonly ref: WorkRowKey
			readonly row: WorkRow
			readonly priceSnapshotIdsUsed: readonly string[]
			readonly threads: readonly ExplainRefThreadSummary[]
			readonly evidenceChain: readonly ExplainRefEvidenceItem[]
			readonly conflicts: readonly ExplainRefConflictDetail[]
	  }

export interface AnalyzeWorkParams {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions?: readonly Addition[]
	readonly evidence: readonly Evidence[]
	readonly dispatches?: readonly Dispatch[]
	readonly prefixMutations?: readonly PrefixMutationEvent[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly cache?: CacheBreaksAnalysis
	readonly filterRef?: WorkRowKey | null
	/** Optional subset of threads whose spend is included while full parent context resolves inheritance. */
	readonly scopeThreadIds?: ReadonlySet<ThreadId> | null
	readonly range?: TimeRange
	readonly nowMs?: number
}

interface ActiveEvidenceCandidate {
	readonly ref: WorkRef
	readonly source: EvidenceSource
	readonly rank: 1 | 2 | 3 | 4 | 5 | 6
	readonly basis: EvidenceBasis
	readonly fromSeq: number
	readonly inheritedFrom: ThreadId | null
	readonly spawnSeq: number | null
}

interface ResolvedRequestAttribution {
	readonly key: WorkRowKey
	readonly winner: ActiveEvidenceCandidate | null
	readonly conflict: boolean
	readonly conflictingRefs: readonly WorkRef[]
	readonly conflictingExactCandidates: readonly ActiveEvidenceCandidate[]
	readonly activeCandidates: readonly ActiveEvidenceCandidate[]
}

const SOURCE_ORDER_INDEX: Readonly<Record<EvidenceSource, number>> = {
	orca_item_link: 0,
	dispatch_origin: 1,
	worktree_meta: 2,
	pr_link: 3,
	branch: 4,
	commit_trailer: 5,
}

function compareSources(a: EvidenceSource, b: EvidenceSource): number {
	return SOURCE_ORDER_INDEX[a] - SOURCE_ORDER_INDEX[b]
}

function computeCostBasis(
	unpricedRequests: number,
	derivedPriceRequests: number,
	partialUsageRequests: number,
): MetricBasis {
	if (unpricedRequests > 0 || derivedPriceRequests > 0 || partialUsageRequests > 0) {
		return 'estimated'
	}
	return 'exact'
}

function isSubagentThread(thread: Thread | undefined): boolean {
	if (!thread) return false
	return thread.source === 'subagent' || thread.source === 'workflow' || thread.parent !== null
}

function buildCoordinationThreadSet(
	threads: readonly Thread[],
	dispatches: readonly Dispatch[] | undefined,
): Set<ThreadId> {
	const coordThreads = new Set<ThreadId>()
	if (!dispatches || dispatches.length === 0) return coordThreads

	const mainBySessionId = new Map<string, ThreadId[]>()
	const threadIds = new Set<ThreadId>()
	for (const t of threads) {
		threadIds.add(t.id)
		if (t.source === 'main') {
			const list = mainBySessionId.get(t.sessionId)
			if (list) list.push(t.id)
			else mainBySessionId.set(t.sessionId, [t.id])
		}
	}

	for (const d of dispatches) {
		if (!d.coordinator) continue
		if (threadIds.has(d.coordinator)) {
			coordThreads.add(d.coordinator)
		} else {
			const matched = mainBySessionId.get(d.coordinator)
			if (matched) {
				for (const id of matched) coordThreads.add(id)
			}
		}
	}

	return coordThreads
}

interface SpawnLookup {
	resolveSpawnSeq(parentThread: ThreadId, toolUseId: string, childStartedAt: number): number
}

function createSpawnLookup(
	requestsByThread: ReadonlyMap<ThreadId, readonly Request[]>,
	additions: readonly Addition[] | undefined,
): SpawnLookup {
	// Map `${parentThread}\0${toolUseId}` -> earliest tool_result addition seq
	const toolResultSeqByKey = new Map<string, number>()
	if (additions) {
		for (const add of additions) {
			if (add.kind !== 'tool_result' || !add.toolUseId) continue
			const key = `${add.thread}\0${add.toolUseId}`
			const existing = toolResultSeqByKey.get(key)
			if (existing === undefined || add.seq < existing) {
				toolResultSeqByKey.set(key, add.seq)
			}
		}
	}

	return {
		resolveSpawnSeq(parentThread: ThreadId, toolUseId: string, childStartedAt: number): number {
			const parentReqs = requestsByThread.get(parentThread)
			if (!parentReqs || parentReqs.length === 0) return 0

			const resultSeq = toolResultSeqByKey.get(`${parentThread}\0${toolUseId}`)
			if (resultSeq !== undefined) {
				if (childStartedAt > 0) {
					let bestBeforeStart: number | null = null
					for (const req of parentReqs) {
						if (req.seq >= resultSeq) break
						if (req.at > 0 && req.at <= childStartedAt) {
							bestBeforeStart = req.seq
						}
					}
					if (bestBeforeStart !== null) return bestBeforeStart
				}
				let bestBeforeResult: number | null = null
				for (const req of parentReqs) {
					if (req.seq < resultSeq) {
						bestBeforeResult = req.seq
					} else {
						break
					}
				}
				if (bestBeforeResult !== null) return bestBeforeResult
				return parentReqs[0]!.seq
			}

			if (childStartedAt > 0) {
				let bestSeq: number | null = null
				for (const req of parentReqs) {
					if (req.at > 0 && req.at <= childStartedAt) {
						bestSeq = req.seq
					}
				}
				if (bestSeq !== null) return bestSeq
			}

			return parentReqs[0]!.seq
		},
	}
}

interface AttributionResolver {
	resolve(threadId: ThreadId, seq: number): ResolvedRequestAttribution
}

function createAttributionResolver(params: {
	readonly threads: readonly Thread[]
	readonly requestsByThread: ReadonlyMap<ThreadId, readonly Request[]>
	readonly additions?: readonly Addition[]
	readonly evidence: readonly Evidence[]
}): AttributionResolver {
	const threadById = new Map<ThreadId, Thread>()
	for (const thread of params.threads) {
		threadById.set(thread.id, thread)
	}

	const directByThread = new Map<ThreadId, Evidence[]>()
	for (const ev of params.evidence) {
		const list = directByThread.get(ev.thread)
		if (list) list.push(ev)
		else directByThread.set(ev.thread, [ev])
	}
	for (const list of directByThread.values()) {
		list.sort(
			(a, b) =>
				a.fromSeq - b.fromSeq ||
				EVIDENCE_RANK[a.source].rank - EVIDENCE_RANK[b.source].rank ||
				a.ref.localeCompare(b.ref),
		)
	}

	const spawnLookup = createSpawnLookup(params.requestsByThread, params.additions)
	const inheritedCache = new Map<ThreadId, readonly ActiveEvidenceCandidate[]>()

	function collectDirectCandidates(
		threadId: ThreadId,
		seq: number,
	): readonly ActiveEvidenceCandidate[] {
		const direct = directByThread.get(threadId)
		if (!direct || direct.length === 0) return []

		const maxSeqBySource = new Map<EvidenceSource, number>()
		for (const ev of direct) {
			if (ev.fromSeq > seq) break
			if (ev.untilSeq !== undefined && ev.untilSeq !== null && seq > ev.untilSeq) continue
			const prev = maxSeqBySource.get(ev.source)
			if (prev === undefined || ev.fromSeq > prev) {
				maxSeqBySource.set(ev.source, ev.fromSeq)
			}
		}

		const out: ActiveEvidenceCandidate[] = []
		const seen = new Set<string>()
		for (const ev of direct) {
			if (ev.fromSeq > seq) break
			if (ev.untilSeq !== undefined && ev.untilSeq !== null && seq > ev.untilSeq) continue
			if (ev.fromSeq !== maxSeqBySource.get(ev.source)) continue
			const key = `${ev.source}\0${ev.ref}`
			if (seen.has(key)) continue
			seen.add(key)
			const spec = EVIDENCE_RANK[ev.source]
			out.push({
				ref: ev.ref,
				source: ev.source,
				rank: spec.rank,
				basis: spec.basis,
				fromSeq: ev.fromSeq,
				inheritedFrom: null,
				spawnSeq: null,
			})
		}
		return out
	}

	function resolveActiveCandidates(
		threadId: ThreadId,
		seq: number,
		visiting: Set<ThreadId>,
	): readonly ActiveEvidenceCandidate[] {
		const direct = collectDirectCandidates(threadId, seq)
		const inherited = getInheritedCandidates(threadId, visiting)

		if (inherited.length === 0) return direct
		if (direct.length === 0) return inherited

		// Direct evidence of a source on the child thread supersedes inherited evidence of the same source.
		const directSources = new Set<EvidenceSource>()
		for (const item of direct) {
			directSources.add(item.source)
		}

		const merged: ActiveEvidenceCandidate[] = [...direct]
		for (const item of inherited) {
			if (!directSources.has(item.source)) {
				merged.push(item)
			}
		}
		return merged
	}

	function getInheritedCandidates(
		threadId: ThreadId,
		visiting: Set<ThreadId>,
	): readonly ActiveEvidenceCandidate[] {
		const cached = inheritedCache.get(threadId)
		if (cached !== undefined) return cached

		const thread = threadById.get(threadId)
		if (!thread || !thread.parent) {
			inheritedCache.set(threadId, [])
			return []
		}
		if (visiting.has(threadId)) {
			return []
		}

		visiting.add(threadId)
		try {
			const parentId = thread.parent.thread
			const spawnSeq = spawnLookup.resolveSpawnSeq(
				parentId,
				thread.parent.toolUseId,
				thread.startedAt,
			)
			const parentActive = resolveActiveCandidates(parentId, spawnSeq, visiting)
			const projected = parentActive.map((item): ActiveEvidenceCandidate => ({
				...item,
				inheritedFrom: item.inheritedFrom ?? parentId,
				spawnSeq: item.spawnSeq ?? spawnSeq,
			}))
			inheritedCache.set(threadId, projected)
			return projected
		} finally {
			visiting.delete(threadId)
		}
	}

	function resolve(threadId: ThreadId, seq: number): ResolvedRequestAttribution {
		const candidates = resolveActiveCandidates(threadId, seq, new Set())
		if (candidates.length === 0) {
			return {
				key: 'unattributed',
				winner: null,
				conflict: false,
				conflictingRefs: [],
				conflictingExactCandidates: [],
				activeCandidates: [],
			}
		}

		const sorted = candidates
			.slice()
			.sort((a, b) => a.rank - b.rank || b.fromSeq - a.fromSeq || a.ref.localeCompare(b.ref))
		const winner = sorted[0]!

		const exactCandidates = sorted.filter((c) => c.basis === 'exact')
		const distinctExactRefs: WorkRef[] = []
		const seenExactRefs = new Set<WorkRef>()
		for (const c of exactCandidates) {
			if (!seenExactRefs.has(c.ref)) {
				seenExactRefs.add(c.ref)
				distinctExactRefs.push(c.ref)
			}
		}

		const conflict = distinctExactRefs.length > 1
		const conflictingRefs = conflict ? distinctExactRefs.filter((r) => r !== winner.ref) : []
		const conflictingExactCandidates = conflict
			? exactCandidates.filter((c) => c.ref !== winner.ref)
			: []

		return {
			key: winner.ref,
			winner,
			conflict,
			conflictingRefs,
			conflictingExactCandidates,
			activeCandidates: sorted,
		}
	}

	return { resolve }
}

interface MutableWorkBucket {
	readonly ref: WorkRowKey
	readonly isUnattributed: boolean
	costUsdSum: number
	exactCostUsd: number
	inferredCostUsd: number
	unattributedCostUsd: number
	requests: number
	exactRequests: number
	inferredRequests: number
	pricedRequests: number
	unpricedRequests: number
	derivedPriceRequests: number
	partialUsageRequests: number
	readonly threadIds: Set<ThreadId>
	readonly subagentThreadIds: Set<ThreadId>
	readonly coordinationThreadIds: Set<ThreadId>
	subagentCostUsd: number
	coordinationCostUsd: number
	cacheWasteUsdSum: number
	cacheBreaks: number
	pricedCacheBreaks: number
	unpricedCacheBreaks: number
	derivedCacheBreaks: number
	readonly sources: Set<EvidenceSource>
	conflict: boolean
	readonly conflictingRefs: Set<WorkRef>
}

function makeWorkBucket(ref: WorkRowKey): MutableWorkBucket {
	return {
		ref,
		isUnattributed: ref === 'unattributed',
		costUsdSum: 0,
		exactCostUsd: 0,
		inferredCostUsd: 0,
		unattributedCostUsd: 0,
		requests: 0,
		exactRequests: 0,
		inferredRequests: 0,
		pricedRequests: 0,
		unpricedRequests: 0,
		derivedPriceRequests: 0,
		partialUsageRequests: 0,
		threadIds: new Set(),
		subagentThreadIds: new Set(),
		coordinationThreadIds: new Set(),
		subagentCostUsd: 0,
		coordinationCostUsd: 0,
		cacheWasteUsdSum: 0,
		cacheBreaks: 0,
		pricedCacheBreaks: 0,
		unpricedCacheBreaks: 0,
		derivedCacheBreaks: 0,
		sources: new Set(),
		conflict: false,
		conflictingRefs: new Set(),
	}
}

function finalizeWorkBucket(bucket: MutableWorkBucket, grandTotalCostUsd: number | null): WorkRow {
	const totalCostUsd =
		bucket.pricedRequests > 0 ? bucket.costUsdSum : bucket.unpricedRequests > 0 ? null : 0
	const costShare =
		totalCostUsd !== null && grandTotalCostUsd !== null && grandTotalCostUsd > 0
			? totalCostUsd / grandTotalCostUsd
			: null
	const subagentShare =
		totalCostUsd !== null && totalCostUsd > 0 ? bucket.subagentCostUsd / totalCostUsd : 0
	const coordinationShare =
		totalCostUsd !== null && totalCostUsd > 0 ? bucket.coordinationCostUsd / totalCostUsd : 0
	const cacheWasteUsd =
		bucket.pricedCacheBreaks > 0
			? bucket.cacheWasteUsdSum
			: bucket.unpricedCacheBreaks > 0
				? null
				: 0
	const cacheWasteBasis: MetricBasis =
		bucket.unpricedCacheBreaks > 0 || bucket.derivedCacheBreaks > 0 ? 'estimated' : 'exact'

	const pricingBasis = computeCostBasis(
		bucket.unpricedRequests,
		bucket.derivedPriceRequests,
		bucket.partialUsageRequests,
	)
	const basis: MetricBasis = bucket.isUnattributed
		? pricingBasis
		: bucket.inferredRequests > 0
			? 'estimated'
			: pricingBasis

	return {
		ref: bucket.ref,
		isUnattributed: bucket.isUnattributed,
		countsBasis: 'exact',
		totalCostUsd,
		exactCostUsd: bucket.exactCostUsd,
		inferredCostUsd: bucket.inferredCostUsd,
		unattributedCostUsd: bucket.unattributedCostUsd,
		costShare,
		requests: bucket.requests,
		exactRequests: bucket.exactRequests,
		inferredRequests: bucket.inferredRequests,
		unpricedRequests: bucket.unpricedRequests,
		threads: bucket.threadIds.size,
		subagentThreads: bucket.subagentThreadIds.size,
		coordinationThreads: bucket.coordinationThreadIds.size,
		subagentCostUsd: bucket.subagentCostUsd,
		subagentShare,
		coordinationCostUsd: bucket.coordinationCostUsd,
		coordinationShare,
		cacheWasteUsd,
		cacheWasteBasis,
		cacheBreaks: bucket.cacheBreaks,
		sources: [...bucket.sources].sort(compareSources),
		conflict: bucket.conflict,
		conflictingRefs: [...bucket.conflictingRefs].sort((a, b) => a.localeCompare(b)),
		basis,
	}
}

function compareWorkRows(a: WorkRow, b: WorkRow): number {
	// Keep unattributed as a visible trailing row in default ranking while sorting refs by cost desc.
	if (a.isUnattributed !== b.isUnattributed) return a.isUnattributed ? 1 : -1
	const aCost = a.totalCostUsd ?? -1
	const bCost = b.totalCostUsd ?? -1
	if (bCost !== aCost) return bCost - aCost
	if (b.requests !== a.requests) return b.requests - a.requests
	return a.ref.localeCompare(b.ref)
}

function buildWorkRecommendation(params: {
	readonly totalCostUsd: number | null
	readonly inferredCostUsd: number
	readonly unattributedCostUsd: number
	readonly conflictRefs: number
	readonly totalCostBasis: MetricBasis
}): WorkRecommendation {
	const { totalCostUsd, inferredCostUsd, unattributedCostUsd, conflictRefs, totalCostBasis } = params
	const nonExactCostUsd = inferredCostUsd + unattributedCostUsd
	const nonExactShare =
		totalCostUsd !== null && totalCostUsd > 0 ? nonExactCostUsd / totalCostUsd : 0
	const unattributedShare =
		totalCostUsd !== null && totalCostUsd > 0 ? unattributedCostUsd / totalCostUsd : 0
	const inferredShare =
		totalCostUsd !== null && totalCostUsd > 0 ? inferredCostUsd / totalCostUsd : 0

	if (totalCostUsd !== null && totalCostUsd > 0 && nonExactCostUsd > 0) {
		const nonExactPct = (nonExactShare * 100).toFixed(1)
		const unattrPct = (unattributedShare * 100).toFixed(1)
		const infPct = (inferredShare * 100).toFixed(1)
		const conflictSuffix =
			conflictRefs > 0
				? ` ${conflictRefs} ref(s) also have conflicting exact evidence.`
				: ''
		return {
			kind: 'link_evidence',
			title: 'Link worktrees and dispatches to issues or PRs',
			action: `${nonExactPct}% of spend ($${nonExactCostUsd.toFixed(2)}) has no exact evidence (${unattrPct}% unattributed, ${infPct}% inferred). Link worktrees to their Linear issues or PRs to raise exact attribution.${conflictSuffix}`,
			nonExactShare,
			unattributedShare,
			unattributedCostUsd,
			nonExactCostUsd,
			conflictRefs,
			basis: totalCostBasis,
		}
	}

	if (conflictRefs > 0) {
		return {
			kind: 'resolve_conflicts',
			title: 'Review conflicting exact evidence',
			action: `${conflictRefs} ref(s) have conflicting exact evidence sources. The higher-ranked source won; verify worktree and PR links.`,
			nonExactShare,
			unattributedShare,
			unattributedCostUsd,
			nonExactCostUsd,
			conflictRefs,
			basis: totalCostBasis,
		}
	}

	if (totalCostUsd === null || totalCostUsd <= 0) {
		return {
			kind: 'none',
			title: 'No priced spend to assess',
			action: 'No priced spend in range to evaluate exact versus inferred attribution.',
			nonExactShare: 0,
			unattributedShare: 0,
			unattributedCostUsd: 0,
			nonExactCostUsd: 0,
			conflictRefs: 0,
			basis: totalCostBasis,
		}
	}

	return {
		kind: 'none',
		title: 'All spend in range has exact evidence',
		action: '100% of priced spend in range resolved to exact evidence with no conflicts.',
		nonExactShare: 0,
		unattributedShare: 0,
		unattributedCostUsd: 0,
		nonExactCostUsd: 0,
		conflictRefs: 0,
		basis: totalCostBasis,
	}
}

export function analyzeWork(params: AnalyzeWorkParams): WorkAnalysis {
	const range = params.range ?? ALL_TIME_RANGE
	const filterRef = params.filterRef ?? null
	const nowMs = params.nowMs

	const threadById = new Map<ThreadId, Thread>()
	for (const thread of params.threads) {
		threadById.set(thread.id, thread)
	}

	const requestsByThread = new Map<ThreadId, Request[]>()
	for (const req of params.requests) {
		const list = requestsByThread.get(req.thread)
		if (list) list.push(req)
		else requestsByThread.set(req.thread, [req])
	}
	for (const list of requestsByThread.values()) {
		list.sort((a, b) => a.seq - b.seq)
	}

	const resolver = createAttributionResolver({
		threads: params.threads,
		requestsByThread,
		additions: params.additions,
		evidence: params.evidence,
	})
	const coordThreadIds = buildCoordinationThreadSet(params.threads, params.dispatches)

	const cacheAnalysis =
		params.cache && !params.scopeThreadIds
			? params.cache
			: analyzeCacheBreaks({
					threads: params.scopeThreadIds
						? params.threads.filter((t) => params.scopeThreadIds!.has(t.id))
						: params.threads,
					requests: params.scopeThreadIds
						? params.requests.filter((r) => params.scopeThreadIds!.has(r.thread))
						: params.requests,
					prefixMutations:
						params.scopeThreadIds && params.prefixMutations
							? params.prefixMutations.filter((pm) => params.scopeThreadIds!.has(pm.thread))
							: params.prefixMutations,
					snapshots: params.snapshots,
					range,
					nowMs,
				})

	const usedSnapshots = new Set<string>(cacheAnalysis.priceSnapshotIdsUsed)
	const buckets = new Map<WorkRowKey, MutableWorkBucket>()
	const unattributedBucket = makeWorkBucket('unattributed')
	buckets.set('unattributed', unattributedBucket)

	const getBucket = (key: WorkRowKey): MutableWorkBucket => {
		let bucket = buckets.get(key)
		if (!bucket) {
			bucket = makeWorkBucket(key)
			buckets.set(key, bucket)
		}
		return bucket
	}

	const resolutionByRequestKey = new Map<string, ResolvedRequestAttribution>()
	const activeThreadIds = new Set<ThreadId>()
	let totalRequests = 0
	let pricedRequests = 0
	let unpricedRequests = 0
	let derivedRequests = 0
	let partialRequests = 0
	let totalCostSum = 0
	let totalExactCost = 0
	let totalInferredCost = 0
	let totalUnattributedCost = 0
	let totalExactRequests = 0
	let totalInferredRequests = 0
	let totalUnattributedRequests = 0
	let earliestAt = Number.POSITIVE_INFINITY
	let latestAt = 0

	for (const req of params.requests) {
		if (params.scopeThreadIds && !params.scopeThreadIds.has(req.thread)) continue
		if (!isInTimeRange(req.at, range)) continue
		if (req.replayOf !== null) continue

		activeThreadIds.add(req.thread)
		totalRequests += 1
		if (req.at > 0) {
			if (req.at < earliestAt) earliestAt = req.at
			if (req.at > latestAt) latestAt = req.at
		}

		const resolution = resolver.resolve(req.thread, req.seq)
		resolutionByRequestKey.set(`${req.thread}\0${req.seq}`, resolution)

		const bucket = getBucket(resolution.key)
		const thread = threadById.get(req.thread)
		const subagent = isSubagentThread(thread)
		const coordination = coordThreadIds.has(req.thread)

		bucket.requests += 1
		bucket.threadIds.add(req.thread)
		if (subagent) bucket.subagentThreadIds.add(req.thread)
		if (coordination) bucket.coordinationThreadIds.add(req.thread)

		if (resolution.winner === null) {
			totalUnattributedRequests += 1
		} else {
			bucket.sources.add(resolution.winner.source)
			if (resolution.winner.basis === 'exact') {
				bucket.exactRequests += 1
				totalExactRequests += 1
			} else {
				bucket.inferredRequests += 1
				totalInferredRequests += 1
			}
			if (resolution.conflict) {
				bucket.conflict = true
				for (const otherRef of resolution.conflictingRefs) {
					bucket.conflictingRefs.add(otherRef)
				}
			}
		}

		if (req.usageTrust === 'partial') {
			partialRequests += 1
			bucket.partialUsageRequests += 1
		}

		const priced = priceRequest(params.snapshots, req)
		if (priced.kind === 'unpriced') {
			unpricedRequests += 1
			bucket.unpricedRequests += 1
		} else {
			usedSnapshots.add(priced.snapshotId)
			pricedRequests += 1
			totalCostSum += priced.costUsd
			bucket.pricedRequests += 1
			bucket.costUsdSum += priced.costUsd

			if (priced.usedDerivedPrice) {
				derivedRequests += 1
				bucket.derivedPriceRequests += 1
			}

			if (subagent) bucket.subagentCostUsd += priced.costUsd
			if (coordination) bucket.coordinationCostUsd += priced.costUsd

			if (resolution.winner === null) {
				bucket.unattributedCostUsd += priced.costUsd
				totalUnattributedCost += priced.costUsd
			} else if (resolution.winner.basis === 'exact') {
				bucket.exactCostUsd += priced.costUsd
				totalExactCost += priced.costUsd
			} else {
				bucket.inferredCostUsd += priced.costUsd
				totalInferredCost += priced.costUsd
			}
		}
	}

	let totalCacheBreaks = 0
	let pricedCacheBreaks = 0
	let unpricedCacheBreaks = 0
	let derivedCacheBreaks = 0
	let totalCacheWasteSum = 0

	for (const ev of cacheAnalysis.breaks) {
		if (params.scopeThreadIds && !params.scopeThreadIds.has(ev.thread)) continue
		const res =
			resolutionByRequestKey.get(`${ev.thread}\0${ev.seq}`) ??
			resolver.resolve(ev.thread, ev.seq)
		const bucket = getBucket(res.key)
		bucket.cacheBreaks += 1
		totalCacheBreaks += 1
		if (ev.wasteUsd === null) {
			bucket.unpricedCacheBreaks += 1
			unpricedCacheBreaks += 1
		} else {
			bucket.pricedCacheBreaks += 1
			bucket.cacheWasteUsdSum += ev.wasteUsd
			pricedCacheBreaks += 1
			totalCacheWasteSum += ev.wasteUsd
			if (ev.wasteBasis === 'estimated') {
				bucket.derivedCacheBreaks += 1
				derivedCacheBreaks += 1
			}
		}
	}

	const totalCostUsd = pricedRequests > 0 ? totalCostSum : unpricedRequests > 0 ? null : 0
	const totalCostBasis = computeCostBasis(unpricedRequests, derivedRequests, partialRequests)
	const totalCacheWasteUsd =
		pricedCacheBreaks > 0 ? totalCacheWasteSum : unpricedCacheBreaks > 0 ? null : 0
	const totalCacheWasteBasis: MetricBasis =
		unpricedCacheBreaks > 0 || derivedCacheBreaks > 0 ? 'estimated' : 'exact'

	const finalizedUnattributed = finalizeWorkBucket(unattributedBucket, totalCostUsd)
	const refRows: WorkRow[] = []
	let exactRefs = 0
	let inferredRefs = 0
	let mixedRefs = 0
	let conflictRefs = 0

	for (const bucket of buckets.values()) {
		if (bucket.isUnattributed) continue
		const row = finalizeWorkBucket(bucket, totalCostUsd)
		refRows.push(row)
		if (row.exactRequests > 0 && row.inferredRequests > 0) mixedRefs += 1
		else if (row.exactRequests > 0) exactRefs += 1
		else inferredRefs += 1
		if (row.conflict) conflictRefs += 1
	}

	const allRows = [...refRows, finalizedUnattributed].sort(compareWorkRows)
	const filteredRows =
		filterRef === null ? allRows : allRows.filter((row) => row.ref === filterRef)

	const span = computeEffectiveSpan({
		range,
		earliestObservedAt: Number.isFinite(earliestAt) ? earliestAt : null,
		latestObservedAt: latestAt > 0 ? latestAt : null,
		nowMs,
	})

	const exactShare =
		totalCostUsd !== null && totalCostUsd > 0 ? totalExactCost / totalCostUsd : null
	const inferredShare =
		totalCostUsd !== null && totalCostUsd > 0 ? totalInferredCost / totalCostUsd : null
	const unattributedShare =
		totalCostUsd !== null && totalCostUsd > 0 ? totalUnattributedCost / totalCostUsd : null

	const recommendation = buildWorkRecommendation({
		totalCostUsd,
		inferredCostUsd: totalInferredCost,
		unattributedCostUsd: totalUnattributedCost,
		conflictRefs,
		totalCostBasis,
	})

	return {
		range,
		filterRef,
		priceSnapshotIdsUsed: [...usedSnapshots].sort((a, b) => a.localeCompare(b)),
		spanDays: span.spanDays,
		spanWeeks: span.spanWeeks,
		totals: {
			countsBasis: 'exact',
			totalRefs: refRows.length,
			exactRefs,
			inferredRefs,
			mixedRefs,
			conflictRefs,
			threads: activeThreadIds.size,
			requests: totalRequests,
			pricedRequests,
			unpricedRequests,
			totalCostUsd,
			totalCostBasis,
			exactCostUsd: totalExactCost,
			inferredCostUsd: totalInferredCost,
			unattributedCostUsd: totalUnattributedCost,
			exactShare,
			inferredShare,
			unattributedShare,
			exactRequests: totalExactRequests,
			inferredRequests: totalInferredRequests,
			unattributedRequests: totalUnattributedRequests,
			cacheWasteUsd: totalCacheWasteUsd,
			cacheWasteBasis: totalCacheWasteBasis,
			cacheBreaks: totalCacheBreaks,
		},
		recommendation,
		unattributed: finalizedUnattributed,
		rows: filteredRows,
	}
}

export function explainRef(
	params: Omit<AnalyzeWorkParams, 'filterRef'>,
	targetRef: WorkRowKey,
): ExplainRefResult {
	const range = params.range ?? ALL_TIME_RANGE
	const cacheAnalysis =
		params.cache ??
		analyzeCacheBreaks({
			threads: params.threads,
			requests: params.requests,
			prefixMutations: params.prefixMutations,
			snapshots: params.snapshots,
			range,
			nowMs: params.nowMs,
		})
	const analysis = analyzeWork({ ...params, cache: cacheAnalysis, filterRef: null })
	const row = analysis.rows.find((r) => r.ref === targetRef)
	if (!row || (targetRef === 'unattributed' && row.requests === 0)) {
		return { status: 'not_found', ref: targetRef }
	}

	const threadById = new Map<ThreadId, Thread>()
	for (const t of params.threads) threadById.set(t.id, t)

	const requestsByThread = new Map<ThreadId, Request[]>()
	for (const req of params.requests) {
		const list = requestsByThread.get(req.thread)
		if (list) list.push(req)
		else requestsByThread.set(req.thread, [req])
	}
	for (const list of requestsByThread.values()) {
		list.sort((a, b) => a.seq - b.seq)
	}

	const resolver = createAttributionResolver({
		threads: params.threads,
		requestsByThread,
		additions: params.additions,
		evidence: params.evidence,
	})
	const coordThreadIds = buildCoordinationThreadSet(params.threads, params.dispatches)

	interface MutableThreadAcc {
		readonly thread: ThreadId
		readonly sessionId: string
		readonly threadClass: string
		readonly isCoordination: boolean
		requests: number
		costUsdSum: number
		exactCostUsd: number
		inferredCostUsd: number
		exactRequests: number
		inferredRequests: number
		pricedRequests: number
		unpricedRequests: number
		derivedRequests: number
		partialRequests: number
		cacheWasteUsdSum: number
		pricedBreaks: number
		unpricedBreaks: number
		readonly sources: Set<EvidenceSource>
		conflict: boolean
		readonly conflictingRefs: Set<WorkRef>
	}

	const threadAccs = new Map<ThreadId, MutableThreadAcc>()
	const evidenceItems = new Map<string, ExplainRefEvidenceItem>()
	const conflicts: ExplainRefConflictDetail[] = []
	const seenConflicts = new Set<string>()
	const usedSnapshots = new Set<string>()

	const getThreadAcc = (threadId: ThreadId): MutableThreadAcc => {
		let acc = threadAccs.get(threadId)
		if (!acc) {
			const t = threadById.get(threadId)
			acc = {
				thread: threadId,
				sessionId: t?.sessionId ?? '',
				threadClass: t?.source ?? 'other',
				isCoordination: coordThreadIds.has(threadId),
				requests: 0,
				costUsdSum: 0,
				exactCostUsd: 0,
				inferredCostUsd: 0,
				exactRequests: 0,
				inferredRequests: 0,
				pricedRequests: 0,
				unpricedRequests: 0,
				derivedRequests: 0,
				partialRequests: 0,
				cacheWasteUsdSum: 0,
				pricedBreaks: 0,
				unpricedBreaks: 0,
				sources: new Set(),
				conflict: false,
				conflictingRefs: new Set(),
			}
			threadAccs.set(threadId, acc)
		}
		return acc
	}

	for (const req of params.requests) {
		if (params.scopeThreadIds && !params.scopeThreadIds.has(req.thread)) continue
		if (!isInTimeRange(req.at, range)) continue
		if (req.replayOf !== null) continue
		const res = resolver.resolve(req.thread, req.seq)
		if (res.key !== targetRef) continue

		const acc = getThreadAcc(req.thread)
		acc.requests += 1
		if (req.usageTrust === 'partial') acc.partialRequests += 1

		const priced = priceRequest(params.snapshots, req)
		if (priced.kind === 'unpriced') {
			acc.unpricedRequests += 1
		} else {
			usedSnapshots.add(priced.snapshotId)
			acc.pricedRequests += 1
			acc.costUsdSum += priced.costUsd
			if (priced.usedDerivedPrice) acc.derivedRequests += 1
			if (res.winner !== null) {
				if (res.winner.basis === 'exact') acc.exactCostUsd += priced.costUsd
				else acc.inferredCostUsd += priced.costUsd
			}
		}

		if (res.winner !== null) {
			acc.sources.add(res.winner.source)
			if (res.winner.basis === 'exact') acc.exactRequests += 1
			else acc.inferredRequests += 1
			if (res.conflict) {
				acc.conflict = true
				for (const otherRef of res.conflictingRefs) {
					acc.conflictingRefs.add(otherRef)
				}
				for (const other of res.conflictingExactCandidates) {
					const conflictKey = `${req.thread}\0${res.winner.source}\0${res.winner.ref}\0${other.source}\0${other.ref}`
					if (!seenConflicts.has(conflictKey)) {
						seenConflicts.add(conflictKey)
						conflicts.push({
							thread: req.thread,
							seq: req.seq,
							winnerRef: res.winner.ref,
							winnerSource: res.winner.source,
							otherRef: other.ref,
							otherSource: other.source,
						})
					}
				}
			}

			for (const candidate of res.activeCandidates) {
				const isWinner =
					candidate.source === res.winner.source &&
					candidate.ref === res.winner.ref &&
					candidate.fromSeq === res.winner.fromSeq
				const isConflictingExact =
					res.conflict && candidate.basis === 'exact' && candidate.ref !== res.winner.ref
				const itemKey = `${req.thread}\0${candidate.source}\0${candidate.fromSeq}\0${candidate.ref}\0${candidate.inheritedFrom ?? ''}`
				const prev = evidenceItems.get(itemKey)
				evidenceItems.set(itemKey, {
					thread: req.thread,
					threadClass: acc.threadClass,
					fromSeq: candidate.fromSeq,
					ref: candidate.ref,
					source: candidate.source,
					rank: candidate.rank,
					basis: candidate.basis,
					inheritedFrom: candidate.inheritedFrom,
					spawnSeq: candidate.spawnSeq,
					active: (prev?.active ?? false) || isWinner,
					conflicting: (prev?.conflicting ?? false) || isConflictingExact,
				})
			}
		}
	}

	for (const ev of cacheAnalysis.breaks) {
		if (params.scopeThreadIds && !params.scopeThreadIds.has(ev.thread)) continue
		const res = resolver.resolve(ev.thread, ev.seq)
		if (res.key !== targetRef) continue
		const acc = threadAccs.get(ev.thread)
		if (!acc) continue
		if (ev.wasteUsd === null) {
			acc.unpricedBreaks += 1
		} else {
			acc.pricedBreaks += 1
			acc.cacheWasteUsdSum += ev.wasteUsd
		}
	}

	const threads: ExplainRefThreadSummary[] = [...threadAccs.values()]
		.map((acc): ExplainRefThreadSummary => {
			const totalCostUsd =
				acc.pricedRequests > 0 ? acc.costUsdSum : acc.unpricedRequests > 0 ? null : 0
			const cacheWasteUsd =
				acc.pricedBreaks > 0 ? acc.cacheWasteUsdSum : acc.unpricedBreaks > 0 ? null : 0
			const pricingBasis = computeCostBasis(
				acc.unpricedRequests,
				acc.derivedRequests,
				acc.partialRequests,
			)
			const basis: MetricBasis =
				targetRef === 'unattributed'
					? pricingBasis
					: acc.inferredRequests > 0
						? 'estimated'
						: pricingBasis
			return {
				thread: acc.thread,
				sessionId: acc.sessionId,
				threadClass: acc.threadClass,
				isCoordination: acc.isCoordination,
				requests: acc.requests,
				totalCostUsd,
				exactCostUsd: acc.exactCostUsd,
				inferredCostUsd: acc.inferredCostUsd,
				cacheWasteUsd,
				sources: [...acc.sources].sort(compareSources),
				conflict: acc.conflict,
				conflictingRefs: [...acc.conflictingRefs].sort((a, b) => a.localeCompare(b)),
				basis,
			}
		})
		.sort((a, b) => (b.totalCostUsd ?? -1) - (a.totalCostUsd ?? -1) || a.thread.localeCompare(b.thread))

	const evidenceChain = [...evidenceItems.values()].sort(
		(a, b) =>
			a.rank - b.rank ||
			a.thread.localeCompare(b.thread) ||
			a.fromSeq - b.fromSeq ||
			a.ref.localeCompare(b.ref),
	)

	return {
		status: 'found',
		ref: targetRef,
		row,
		priceSnapshotIdsUsed: [...usedSnapshots].sort((a, b) => a.localeCompare(b)),
		threads,
		evidenceChain,
		conflicts,
	}
}

export { EVIDENCE_SOURCES }
