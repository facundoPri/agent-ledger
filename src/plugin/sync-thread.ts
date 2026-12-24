// The sync thread: owns the cache, the loaded corpus, and every view build, so the request thread never runs them.
import { randomUUID } from 'node:crypto'
import { isMainThread, parentPort, workerData, type MessagePort } from 'node:worker_threads'
import { detectSubscriptions } from '../adapters/subscriptions.ts'
import { syncCodexCache } from '../codex-sync.ts'
import type { ThreadId, TimeRange } from '../domain.ts'
import { analyzeLedger } from '../engine/ledger.ts'
import { ALL_TIME_RANGE, resolveTimeRange } from '../engine/range.ts'
import type { SessionAnswer, SessionQuery } from '../engine/session-detail.ts'
import { pageSessions } from '../engine/sessions-pages.ts'
import { localDayKeyer, type SessionsPart, type SnapshotPart, type SnapshotPartName } from '../engine/snapshot.ts'
import { computeTodaySpend, getLocalDayBounds, type TodaySpendSummary, type WaitingSummary } from '../engine/status.ts'
import type { ToolsGroupBy } from '../engine/tools.ts'
import { waitingNow, type WaitingFacts } from '../engine/waiting.ts'
import { filterCorpusByWorkspace, type WorkspaceCorpus } from '../engine/workspace.ts'
import { buildPlanData, localTimeZone, planSpend, readPlanSources, type PlanData, type PlanSpend } from '../plan-cli.ts'
import { loadPriceTable } from '../prices/load.ts'
import { PRICE_RETRY_INTERVAL_MS, priceRefreshEnabled, refreshPrices } from '../prices/refresh.ts'
import { CacheStore, resolveLedgerHome, watchLocks } from '../store.ts'
import { refreshClaudeUsageApi } from '../adapters/claude-usage-api.ts'
import { loadClaudeFromCache, syncCache, syncOrca, type ClaudeSyncResult } from '../sync.ts'
import {
	buildSkillsView,
	buildSummaryView,
	buildToolsView,
	type SkillsView,
	type SummaryView,
	type ToolsView,
} from '../views.ts'
import { loadWaitingFacts } from '../waiting.ts'
import type { LedgerView, ViewName } from './protocol.ts'
import { buildPanelSnapshot, indexSessions, snapshotContext, oversizeParts, prepareCorpus, locateSpan, sessionAnswer, type SessionIndex, type SpanSource, type SessionModels, type ThreadSnapshot } from './snapshot-handler.ts'

export const SYNC_THREAD_ROLE = 'agent-ledger-sync'

/** The all-time, all-workspace views the panel opens on, built once per data generation. */
export interface DefaultViews {
	readonly summary: SummaryView
	readonly tools: Readonly<Record<ToolsGroupBy, ToolsView>>
	readonly skills: { readonly all: SkillsView; readonly unused: SkillsView }
}

export interface ViewQuery {
	readonly name: ViewName
	readonly by: ToolsGroupBy
	readonly unusedOnly: boolean
	readonly range: TimeRange
	/** `null` is every workspace; `missing` is a workspace id the host does not list, which matches nothing. */
	readonly workspacePath: string | null | 'missing'
	/** The clock the view is built against: the same anchor the range was resolved with. */
	readonly nowMs: number
}

export interface PlanOutcome {
	readonly plan: PlanData | null
	readonly errorName: string | null
}

export type ThreadJob =
	| { readonly type: 'tick'; readonly force: boolean }
	| { readonly type: 'orca' }
	| { readonly type: 'view'; readonly query: ViewQuery }
	| { readonly type: 'plan' }
	| { readonly type: 'snapshot'; readonly part: SnapshotPartName; readonly known: string | null; readonly page?: number }
	| { readonly type: 'session'; readonly query: SessionQuery; readonly known: string | null }
	/** Not `id`: a job is posted as `{ id, ...job }`, and a field of that name would replace the message id. */
	| { readonly type: 'span-source'; readonly sessionId: string; readonly spanId: string }
	| { readonly type: 'close' }

export type ThreadMessage = ({ readonly id: number } & ThreadJob) | { readonly type: 'abort' }

export interface TickReply {
	readonly type: 'tick'
	/** Bumps when a tick loads a new corpus. Every view carries the generation it was built from. */
	readonly generation: number
	readonly changed: boolean
	/** When the current corpus was loaded: the anchor for rolling ranges and each view's `generatedAt`. */
	readonly dataAt: number | null
	readonly defaults: DefaultViews | null
	readonly planReady: boolean
	readonly plan: PlanOutcome | null
	readonly waiting: WaitingSummary | null
	readonly today: TodaySpendSummary | null
	readonly errorName: string | null
	readonly logs: readonly string[]
}

export type ThreadReply =
	| TickReply
	| { readonly type: 'orca'; readonly logs: readonly string[] }
	| {
			readonly type: 'view'
			readonly generation: number
			/** The query as built: a rolling range resolved against the thread's anchor. */
			readonly query: ViewQuery
			readonly view: LedgerView | null
	  }
	| { readonly type: 'plan'; readonly outcome: PlanOutcome | null }
	/** `part` is null when there is no snapshot yet (`version` null) or `known` is still current. */
	| { readonly type: 'snapshot'; readonly version: string | null; readonly part: SnapshotPart | null; readonly errorName: string | null }
	/** `answer` is null when `known` is still current, or `found` is false. */
	| { readonly type: 'session'; readonly version: string | null; readonly found: boolean; readonly answer: SessionAnswer | null }
	/** Where one call's transcript is: the file path the ledger indexed, never the call's content. `ready` is false before the first snapshot. */
	| { readonly type: 'span-source'; readonly ready: boolean; readonly source: SpanSource | null }
	| { readonly type: 'close' }

/** Every reply carries `seq`, the order the thread finished jobs in, so the request thread can drop an older write. */
export type ThreadResponse =
	| { readonly id: number; readonly seq: number; readonly ok: true; readonly reply: ThreadReply }
	| { readonly id: number; readonly seq: number; readonly ok: false; readonly errorName: string }

/**
 * A lock file the thread may hold (`held`) or no longer holds. The request thread keeps the held ones and releases
 * them if the thread dies: their token carries the PID the two threads share, so no stale-lock reclaim takes them.
 */
export interface ThreadLockNotice {
	readonly type: 'lock'
	readonly held: boolean
	readonly lockPath: string
	readonly token: string
}

/** Posted once the thread's module loaded and it listens for jobs. A thread that exits before it never loaded. */
export interface ThreadReadyNotice {
	readonly type: 'ready'
}

/** Everything the thread posts to the request thread. */
export type ThreadOutbound = ThreadResponse | ThreadLockNotice | ThreadReadyNotice

const EMPTY_WORKSPACE_CORPUS: WorkspaceCorpus = {
	threads: [],
	requests: [],
	additions: [],
	catalogs: [],
	skillInvocations: [],
	prefixMutations: [],
	evidence: [],
	dispatches: [],
}

function toErrorName(error: unknown): string {
	return error instanceof Error && error.name.length > 0 ? error.name : 'Error'
}

function formatCacheIdentity(store: CacheStore): string | null {
	const id = store.getHandleIdentity()
	if (!id) return null
	return `${id.dev}:${id.ino}:${id.dataVersion}:${id.writeGeneration}:${id.schemaVersion}`
}

/** The background price check: a tick starts it and a later tick picks up what it brought. */
interface PriceRefreshState {
	running: AbortController | null
	/** No check before this, after a failure. */
	retryAt: number
	log: string | null
}

interface ThreadState {
	readonly store: CacheStore
	/** What the Ledger views read: the Claude corpus. */
	corpus: ClaudeSyncResult | null
	/** Every harness, with tool spans: what the snapshot and session details read. */
	full: ClaudeSyncResult | null
	snapshot: ThreadSnapshot | null
	/** Built on the first `session` job after a snapshot built, from that snapshot's corpus. */
	sessions: SessionIndex | null
	/** The `sessions` part in pages, built with each snapshot. */
	sessionPages: SessionsPart[] | null
	sessionModels: SessionModels
	/** Differs per thread, so a respawned thread never repeats a version an older one handed out. */
	readonly epoch: string
	/** Why the last snapshot build failed, until one succeeds. */
	snapshotError: string | null
	/** The version whose build failed: retried only once the version moves on. */
	failedVersion: string | null
	spend: PlanSpend | null
	generation: number
	dataAt: number | null
	cacheIdentity: string | null
	/** The price table the corpus was loaded with. */
	priceVersion: string | null
	lastTickFailed: boolean
	waitingFacts: WaitingFacts | null
	waitingFactsStale: boolean
	abort: AbortController | null
	readonly priceRefresh: PriceRefreshState
	/** Set by the first abort: the request thread is shutting down, so queued syncs and builds must not start. */
	closing: boolean
}

function buildDefaults(corpus: ClaudeSyncResult, generatedAt: number): DefaultViews {
	const base = { threads: corpus.threads, requests: corpus.requests, snapshots: corpus.snapshots, range: ALL_TIME_RANGE, generatedAt }
	const ledger = analyzeLedger({ ...base, additions: corpus.additions, nowMs: generatedAt })
	const tools = (by: ToolsGroupBy) =>
		buildToolsView({ ...base, additions: corpus.additions, by, ledger, nowMs: generatedAt, maxRows: Number.POSITIVE_INFINITY })
	const skills = (unusedOnly: boolean) =>
		buildSkillsView({
			...base,
			additions: corpus.additions,
			catalogs: corpus.catalogs,
			invocations: corpus.skillInvocations,
			unusedOnly,
			ledger,
			nowMs: generatedAt,
			maxRows: Number.POSITIVE_INFINITY,
		})
	return {
		summary: buildSummaryView(base),
		tools: { tool: tools('tool'), program: tools('program'), mcp: tools('mcp') },
		skills: { all: skills(false), unused: skills(true) },
	}
}

export function buildView(corpus: ClaudeSyncResult, query: ViewQuery): LedgerView {
	const { range, workspacePath, nowMs: generatedAt } = query
	const scoped: WorkspaceCorpus =
		workspacePath === null ? corpus : workspacePath === 'missing' ? EMPTY_WORKSPACE_CORPUS : filterCorpusByWorkspace(corpus, workspacePath)
	const common = { threads: scoped.threads, requests: scoped.requests, snapshots: corpus.snapshots, range, generatedAt }
	switch (query.name) {
		case 'summary':
			return buildSummaryView(common)
		case 'tools':
			return buildToolsView({ ...common, additions: scoped.additions, by: query.by, nowMs: generatedAt, maxRows: Number.POSITIVE_INFINITY })
		case 'skills':
			return buildSkillsView({
				...common,
				additions: scoped.additions,
				catalogs: scoped.catalogs,
				invocations: scoped.skillInvocations,
				unusedOnly: query.unusedOnly,
				nowMs: generatedAt,
				maxRows: Number.POSITIVE_INFINITY,
			})
	}
}

function refreshPlan(state: ThreadState, nowMs: number, logs: string[]): PlanOutcome | null {
	if (state.spend === null) return null
	try {
		return { plan: buildPlanData(state.spend, readPlanSources(state.store, undefined), nowMs, localTimeZone()), errorName: null }
	} catch (error) {
		const errorName = toErrorName(error)
		logs.push(`plan refresh failed (${errorName})`)
		return { plan: null, errorName }
	}
}

/** P5: reload the facts when a sync changed them, and re-evaluate against the clock on every tick. */
async function refreshWaiting(state: ThreadState, reload: boolean, nowMs: number, logs: string[]): Promise<WaitingSummary | null> {
	try {
		if (reload || state.waitingFacts === null || state.waitingFactsStale) {
			state.waitingFactsStale = false
			state.waitingFacts = await loadWaitingFacts({ store: state.store })
		}
		const { rows } = waitingNow(state.waitingFacts, nowMs)
		const count = (waitingFor: string) => rows.filter((row) => row.waitingFor === waitingFor).length
		return { owner: count('owner'), coordinator: count('coordinator'), unknown: count('unknown') }
	} catch (error) {
		state.waitingFactsStale = true
		logs.push(`waiting refresh failed (${toErrorName(error)})`)
		return null
	}
}

/** Starts the daily price check without holding the tick. A synthetic Claude source (tests, fixtures) never uses the network. */
function startPriceRefresh(state: ThreadState): void {
	const refresh = state.priceRefresh
	if (refresh.running !== null || Date.now() < refresh.retryAt || process.env.AGENT_LEDGER_CLAUDE_DIR !== undefined) return
	try {
		if (!priceRefreshEnabled()) return
	} catch {
		return // config.json is not JSON: what it says about the refresh is unknown.
	}
	const controller = new AbortController()
	refresh.running = controller
	void refreshPrices({ signal: controller.signal }).then((result) => {
		refresh.running = null
		if (result.kind === 'failed') {
			refresh.retryAt = Date.now() + PRICE_RETRY_INTERVAL_MS
			refresh.log = `price refresh failed (${result.code})`
		} else if (result.kind === 'checked') {
			refresh.log = `prices checked: ${result.models.length} new or changed`
		}
	})
}

async function runTick(state: ThreadState, forced: boolean): Promise<TickReply> {
	const logs: string[] = []
	if (state.priceRefresh.log !== null) logs.push(state.priceRefresh.log)
	state.priceRefresh.log = null
	startPriceRefresh(state)
	// Plan's spend, the status bar and the Ledger views are priced when the corpus loads, so any price change reloads it:
	// a daily check, `agent-ledger prices refresh`, or a hand edit of prices.local.json.
	const priceVersion = loadPriceTable().version
	const force = forced || priceVersion !== state.priceVersion
	const controller = new AbortController()
	state.abort = controller
	try {
		const cacheSync = await syncCache({ store: state.store, signal: controller.signal, includeJournal: true })
		const codexSync = await syncCodex(state, controller.signal, logs)
		// Off: one config read. Throttled: one state read, no lock. Due: at most 5 s on the Keychain and 10 s on the request.
		const usageApi = process.env.AGENT_LEDGER_CLAUDE_DIR !== undefined && process.env.AGENT_LEDGER_HOME === undefined ? null : await refreshClaudeUsageApi({ ledgerHome: resolveLedgerHome(), signal: controller.signal })
		if (usageApi?.kind === 'failed') logs.push(`claude usage api failed (${usageApi.code})`)
		const nextIdentity = formatCacheIdentity(state.store)
		const unchanged =
			!force &&
			state.corpus !== null &&
			!state.lastTickFailed &&
			cacheSync.mode === 'incremental' &&
			cacheSync.filesChanged === 0 &&
			cacheSync.filesRemoved === 0 &&
			codexSync.filesChanged === 0 &&
			codexSync.filesRemoved === 0 &&
			nextIdentity !== null &&
			nextIdentity === state.cacheIdentity

		let defaults: DefaultViews | null = null
		if (!unchanged) {
			const loaded = await loadClaudeFromCache({
				store: state.store,
				skipSync: true,
				signal: controller.signal,
				includeCodex: true,
				includeTimeline: true,
				includeCostStates: false,
				includeParseErrors: false,
				includeEvidence: true,
				includeDispatches: true,
			})
			const full = prepareCorpus(state.store, loaded)
			const corpus = claudeOnly(full)
			const generatedAt = Date.now()
			defaults = buildDefaults(corpus, generatedAt)
			state.corpus = corpus
			state.full = full
			// The last snapshot, with its own corpus, keeps answering parts and sessions until the new one builds.
			// Claude and Codex, as `agent-ledger windows` reads them.
			state.spend = planSpend(loaded.threads, loaded.requests, loaded.snapshots)
			state.generation += 1
			state.dataAt = generatedAt
			state.cacheIdentity = nextIdentity
			state.priceVersion = priceVersion
			logs.push(
				`claude synced: ${defaults.summary.totals.threads} threads, ${defaults.summary.totals.requests} requests, ${defaults.summary.totals.replays} replays, ${defaults.tools.tool.totals.calls} tool results, ${defaults.skills.all.totals.distinctCatalogs} catalogs (cache=${cacheSync.mode}, changed=${cacheSync.filesChanged}, unchanged=${cacheSync.filesUnchanged}, removed=${cacheSync.filesRemoved}, ${cacheSync.durationMs}ms, build=${Date.now() - generatedAt}ms)`,
			)
		}
		const snapshotBuilt = refreshSnapshot(state, nextIdentity, logs)
		state.lastTickFailed = false
		const nowMs = Date.now()
		const waiting = await refreshWaiting(state, !unchanged, nowMs, logs)
		return {
			type: 'tick',
			generation: state.generation,
			// A price change rebuilds the snapshot with the same corpus: the panel still has to refetch.
			changed: !unchanged || snapshotBuilt,
			dataAt: state.dataAt,
			defaults,
			planReady: state.spend !== null,
			plan: refreshPlan(state, nowMs, logs),
			waiting,
			today: state.corpus === null ? null : computeTodaySpend(state.corpus.requests, state.corpus.snapshots, nowMs),
			errorName: null,
			logs,
		}
	} catch (error) {
		state.lastTickFailed = true
		const errorName = toErrorName(error)
		logs.push(`claude sync failed (${errorName})`)
		const nowMs = Date.now()
		return {
			type: 'tick',
			generation: state.generation,
			changed: false,
			dataAt: state.dataAt,
			defaults: null,
			planReady: state.spend !== null,
			plan: null,
			waiting: null,
			today: state.corpus === null ? null : computeTodaySpend(state.corpus.requests, state.corpus.snapshots, nowMs),
			errorName,
			logs,
		}
	} finally {
		if (state.abort === controller) state.abort = null
	}
}

/** Harnesses loaded for the snapshot only: the Ledger views never read them. */
const SNAPSHOT_ONLY_PROVIDERS: ReadonlySet<string> = new Set(['codex', 'opencode', 'omp'])

/** The Ledger views and the status bar stay on Claude data, as before the snapshot read every harness. */
function claudeOnly(full: ClaudeSyncResult): ClaudeSyncResult {
	const ids = new Set(full.threads.filter((thread) => !SNAPSHOT_ONLY_PROVIDERS.has(thread.provider)).map((thread) => thread.id))
	const keep = <T extends { readonly thread: ThreadId }>(rows: readonly T[]) => rows.filter((row) => ids.has(row.thread))
	return {
		...full,
		threads: full.threads.filter((thread) => ids.has(thread.id)),
		requests: keep(full.requests),
		additions: keep(full.additions),
		skillInvocations: keep(full.skillInvocations),
		prefixMutations: keep(full.prefixMutations),
		timeline: { toolSpans: [], wakes: [], compactions: [], errors: [], outOfOrder: 0 },
	}
}

/**
 * Builds the snapshot when anything a part reads changed since the last build: the corpus, the price table (one read),
 * the local day and time zone, or the subscriptions found on this machine. Returns whether it built one.
 */
function refreshSnapshot(state: ThreadState, identity: string | null, logs: string[]): boolean {
	const full = state.full
	if (full === null) return false
	const started = Date.now()
	const prices = loadPriceTable()
	const timeZone = localTimeZone()
	let version: string
	let subscriptions: ReturnType<typeof detectSubscriptions>
	try {
		const sources = readPlanSources(state.store, undefined)
		const spend = state.spend ?? planSpend(full.threads, full.requests, prices.snapshots)
		subscriptions = detectSubscriptions({ nowMs: started, sources: sources.subscriptionSources, codexSamples: sources.codexSamples, lastRequestAt: spend.lastRequestAt, cap: sources.cap })
		const context = snapshotContext(localDayKeyer()(started), timeZone, subscriptions)
		version = `${state.epoch}:${identity ?? `g${state.generation}`}|${prices.version}|${context}`
	} catch (error) {
		return snapshotFailed(state, null, error, logs)
	}
	if (state.snapshot?.version === version || state.failedVersion === version) return false
	try {
		state.snapshot = buildPanelSnapshot(state.store, full, { version, prices, subscriptions, builtAt: started, timeZone })
	} catch (error) {
		return snapshotFailed(state, version, error, logs)
	}
	state.snapshotError = null
	state.failedVersion = null
	state.sessions = null
	state.sessionModels.clear()
	// Built here, once per snapshot, for the size check and for every page request that follows; the old snapshot's pages go.
	state.sessionPages = pageSessions(state.snapshot.parts.sessions)
	const oversize = oversizeParts(state.snapshot, state.sessionPages)
	if (oversize.length > 0) logs.push(`snapshot parts over the part budget: ${oversize.join(', ')}`)
	logs.push(`snapshot built: ${version} (${Date.now() - started}ms${prices.warnings.length > 0 ? `, price warnings: ${prices.warnings.map((w) => w.code).join(',')}` : ''})`)
	return true
}

/** The Ledger views still publish; the last snapshot keeps answering, or the error when there is none. */
function snapshotFailed(state: ThreadState, version: string | null, error: unknown, logs: string[]): false {
	const errorName = toErrorName(error)
	// A failure before the version is known repeats every tick: log it once, until it changes or a build succeeds.
	if (version !== null || errorName !== state.snapshotError || state.failedVersion !== null) logs.push(`snapshot build failed (${errorName})`)
	state.snapshotError = errorName
	state.failedVersion = version
	return false
}

const NO_CODEX_CHANGES = { filesChanged: 0, filesRemoved: 0 } as const

/** Codex is read beside Claude: a Codex sync that fails is logged and leaves the Claude tick standing. */
async function syncCodex(state: ThreadState, signal: AbortSignal, logs: string[]): Promise<{ readonly filesChanged: number; readonly filesRemoved: number }> {
	try {
		return await syncCodexCache(state.store, { signal })
	} catch (error) {
		if (signal.aborted) throw error
		logs.push(`codex sync failed (${toErrorName(error)})`)
		return NO_CODEX_CHANGES
	}
}

async function runOrca(state: ThreadState): Promise<readonly string[]> {
	const controller = new AbortController()
	state.abort = controller
	try {
		const result = await syncOrca({ signal: controller.signal })
		state.waitingFactsStale = true
		return [`orca journal synced: ${result.appended} appended, ${result.stats.dispatches} dispatches (${result.stats.dispatchesJoined} joined)`]
	} catch (error) {
		return [`orca journal sync failed (${toErrorName(error)})`]
	} finally {
		if (state.abort === controller) state.abort = null
	}
}

/**
 * The clock rolling ranges resolve against: the later of the last data change and the start of the local day.
 * The request thread resolves a preset against its own copy of this anchor; a sync that lands while the job waits
 * moves the anchor, so the thread resolves it again against the corpus it builds from.
 */
export function rangeAnchor(dataAt: number | null, nowMs: number): number {
	if (dataAt === null) return nowMs
	return Math.max(dataAt, getLocalDayBounds(nowMs).startMs)
}

function anchorQuery(state: ThreadState, query: ViewQuery): ViewQuery {
	const nowMs = rangeAnchor(state.dataAt, Date.now())
	if (query.range.kind !== 'preset') return { ...query, nowMs }
	const resolved = resolveTimeRange({ since: query.range.preset }, nowMs)
	return resolved.ok ? { ...query, range: resolved.range, nowMs } : { ...query, nowMs }
}

function abortError(): Error {
	const error = new Error('the request thread is shutting down')
	error.name = 'AbortError'
	return error
}

async function runJob(state: ThreadState, job: ThreadJob): Promise<ThreadReply> {
	if (state.closing && job.type !== 'close') throw abortError()
	switch (job.type) {
		case 'tick':
			return runTick(state, job.force)
		case 'orca':
			return { type: 'orca', logs: await runOrca(state) }
		case 'view': {
			const query = anchorQuery(state, job.query)
			return { type: 'view', generation: state.generation, query, view: state.corpus === null ? null : buildView(state.corpus, query) }
		}
		case 'plan':
			return { type: 'plan', outcome: refreshPlan(state, Date.now(), []) }
		case 'snapshot': {
			const snapshot = state.snapshot
			if (snapshot === null) return { type: 'snapshot', version: null, part: null, errorName: state.snapshotError }
			if (job.known === snapshot.version) return { type: 'snapshot', version: snapshot.version, part: null, errorName: null }
			if (job.part !== 'sessions') return { type: 'snapshot', version: snapshot.version, part: snapshot.parts[job.part], errorName: null }
			const pages = (state.sessionPages ??= pageSessions(snapshot.parts.sessions))
			return { type: 'snapshot', version: snapshot.version, part: pages[Math.min(job.page ?? 0, pages.length - 1)]!, errorName: null }
		}
		case 'session': {
			const snapshot = state.snapshot
			if (snapshot === null) return { type: 'session', version: null, found: false, answer: null }
			if (job.known === snapshot.version) return { type: 'session', version: snapshot.version, found: true, answer: null }
			const built = sessionAnswer(snapshot.full, (state.sessions ??= indexSessions(snapshot.full)), state.sessionModels, snapshot, job.query)
			return { type: 'session', version: snapshot.version, found: built !== null, answer: built }
		}
		case 'span-source': {
			const snapshot = state.snapshot
			if (snapshot === null) return { type: 'span-source', ready: false, source: null }
			return { type: 'span-source', ready: true, source: locateSpan((state.sessions ??= indexSessions(snapshot.full)), job.sessionId, job.spanId) }
		}
		case 'close':
			state.store.close()
			return { type: 'close' }
	}
}

/** Runs jobs from `port`: in the sync thread, or in the request thread itself when the thread cannot load (#104). */
export function serve(port: MessagePort, start: { readonly generation: number; readonly seq: number }): void {
	const state: ThreadState = {
		store: new CacheStore(),
		corpus: null,
		full: null,
		snapshot: null,
		sessions: null,
		sessionPages: null,
		sessionModels: new Map(),
		epoch: randomUUID().slice(0, 8),
		snapshotError: null,
		failedVersion: null,
		spend: null,
		// A respawned thread continues the request thread's counters, so an old view or plan never looks current.
		generation: start.generation,
		dataAt: null,
		cacheIdentity: null,
		priceVersion: null,
		lastTickFailed: false,
		waitingFacts: null,
		waitingFactsStale: true,
		abort: null,
		priceRefresh: { running: null, retryAt: 0, log: null },
		closing: false,
	}
	let seq = start.seq
	let chain: Promise<void> = Promise.resolve()
	port.on('message', (message: ThreadMessage) => {
		// Abort skips the queue: it must reach the sync that is running now.
		if (message.type === 'abort') {
			state.closing = true
			state.abort?.abort()
			state.priceRefresh.running?.abort()
			return
		}
		const { id, ...job } = message
		// Yield first, so an abort already in the port is seen before the job starts.
		chain = chain.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(async () => {
			let response: ThreadResponse
			try {
				response = { id, seq: ++seq, ok: true, reply: await runJob(state, job as ThreadJob) }
			} catch (error) {
				response = { id, seq: ++seq, ok: false, errorName: toErrorName(error) }
			}
			try {
				port.postMessage(response)
			} catch (error) {
				// A reply that cannot be cloned must still settle its call, or the thread dies on every tick.
				// A lost tick reply leaves the request thread a corpus behind, so the next tick must reload and resend.
				if (job.type === 'tick') state.lastTickFailed = true
				port.postMessage({ id, seq: response.seq, ok: false, errorName: toErrorName(error) } satisfies ThreadResponse)
			}
		})
	})
}

export interface SyncThreadData {
	readonly role: typeof SYNC_THREAD_ROLE
	readonly generation: number
	readonly seq: number
}

const data = workerData as Partial<SyncThreadData> | null
if (!isMainThread && parentPort !== null && data?.role === SYNC_THREAD_ROLE) {
	const port = parentPort
	const notice = (held: boolean) => (lockPath: string, token: string) => port.postMessage({ type: 'lock', held, lockPath, token } satisfies ThreadLockNotice)
	watchLocks({ held: notice(true), freed: notice(false) })
	serve(port, { generation: data.generation ?? 0, seq: data.seq ?? 0 })
	port.postMessage({ type: 'ready' } satisfies ThreadReadyNotice)
}
