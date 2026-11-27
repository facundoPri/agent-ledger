import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { TimeRange } from '../domain.ts'
import { analyzeLedger } from '../engine/ledger.ts'
import {
	ALL_TIME_RANGE,
	isBoundedTimeRange,
	isTimeRangePreset,
	resolveTimeRange,
} from '../engine/range.ts'
import {
	computeTodaySpend,
	formatStatusBarPresentation,
	pickUrgentWindow,
	STATUS_BAR_ITEM_ID,
	type StatusBarPresentation,
	type WaitingSummary,
} from '../engine/status.ts'
import { waitingNow, type WaitingFacts } from '../engine/waiting.ts'
import { TOOLS_GROUP_BY_VALUES, type ToolsGroupBy } from '../engine/tools.ts'
import {
	filterCorpusByWorkspace,
	formatWorkspaceOption,
	type WorkspaceCorpus,
	type WorkspaceDescriptor,
	type WorkspaceOption,
} from '../engine/workspace.ts'
import { probe } from '../runtime.ts'
import { isValidCap, writeMonthlyCap } from '../budget-config.ts'
import { buildPlanData, localTimeZone, planSpend, readPlanSources, type PlanCliOptions, type PlanData, type PlanSpend } from '../plan-cli.ts'
import { CacheStore, resolveLedgerHome } from '../store.ts'
import { loadWaitingFacts } from '../waiting.ts'
import {
	loadClaudeFromCache,
	syncCache,
	syncOrca,
	type ClaudeSyncResult,
	type OrcaSyncResult,
	type SyncCacheOptions,
	type SyncOrcaOptions,
} from '../sync.ts'
import {
	buildCacheView,
	buildSkillsView,
	buildSummaryView,
	buildToolsView,
	buildWasteView,
	buildWorkView,
	type CacheView,
	type SkillsView,
	type SummaryView,
	type ToolsView,
	type WasteView,
	type WorkView,
} from '../views.ts'
import {
	DEFAULT_VIEW_PAGE_LIMIT,
	MAX_VIEW_PAGE_LIMIT,
	paginateViewResponse,
} from './paging.ts'
import {
	ALL_WORKSPACES_ID,
	LEDGER_SUMMARY_COMMAND,
	type LedgerView,
	type ViewName,
	type ViewRequestInput,
	type PlanResponse,
	type ViewResponse,
} from './protocol.ts'

export const ORCA_SYNC_INTERVAL_MS = 10 * 60 * 1000
export const CLAUDE_SYNC_INTERVAL_MS = 60 * 1000
export const AGENT_DONE_DEBOUNCE_MS = 5 * 1000

const WORKSPACES_REFRESH_TTL_MS = 10 * 1000
const MAX_WORKSPACE_OPTIONS = 200
const RANGE_VIEW_CACHE_MAX = 32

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

type SyncTriggerReason = 'initial' | 'interval' | 'event' | 'refresh'

interface WorkerRuntime {
	disposed: boolean
	cacheStore: CacheStore
	lastCacheIdentity: string | null
	lastOrcaSync: OrcaSyncResult | null
	lastSynced: ClaudeSyncResult | null
	lastSyncedAt: number | null
	// P5
	waitingFacts: WaitingFacts | null
	waitingFactsStale: boolean
	waiting: WaitingSummary | null
	lastStatusBar: StatusBarPresentation
	lastPushedStatusBar: StatusBarPresentation | null
	lastWaste: WasteView | null
	lastSummary: SummaryView | null
	lastCache: CacheView | null
	lastTools: Readonly<Record<ToolsGroupBy, ToolsView>> | null
	lastSkills: { readonly all: SkillsView; readonly unused: SkillsView } | null
	lastWork: WorkView | null
	/** Priced spend of `lastSynced`, kept so the per-tick plan rebuild skips pricing. */
	planSpend: PlanSpend | null
	lastPlan: PlanData | null
	planErrorName: string | null
	/** Plan requests still running, so `deactivate()` waits for them before closing the cache. */
	planInFlight: Set<Promise<unknown>>
	rangeViewCache: Map<string, LedgerView>
	workspacesLoaded: boolean
	workspacesLoadedAt: number
	workspacesById: Map<string, WorkspaceDescriptor>
	workspaceOptions: readonly WorkspaceOption[]
	workspacesInFlight: Promise<void> | null
	claudeErrorName: string | null
	orcaInFlight: Promise<void> | null
	claudeInFlight: Promise<void> | null
	claudeAbort: AbortController | null
	pendingClaudeSync: boolean
	pendingClaudeReason: SyncTriggerReason
	pendingClaudeForceReload: boolean
	initialTimer: ReturnType<typeof setTimeout> | null
	agentDoneDebounceTimer: ReturnType<typeof setTimeout> | null
	orcaIntervalTimer: ReturnType<typeof setInterval> | null
	claudeIntervalTimer: ReturnType<typeof setInterval> | null
	disposables: Disposable[]
}

let activeRuntime: WorkerRuntime | null = null

function toErrorName(error: unknown): string {
	if (error instanceof Error && error.name.length > 0) {
		return error.name
	}
	return 'Error'
}

function makeHostError(code: string, message: string): Error & { code: string } {
	const error = new Error(message) as Error & { code: string }
	error.code = code
	return error
}

function statusBarsEqual(
	a: StatusBarPresentation | null,
	b: StatusBarPresentation | null,
): boolean {
	if (a === null || b === null) return a === b
	return a.text === b.text && a.tone === b.tone && a.icon === b.icon && a.tooltip === b.tooltip
}

async function pushStatusBarUpdate(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	presentation: StatusBarPresentation,
	force = false,
): Promise<void> {
	runtime.lastStatusBar = presentation
	if (runtime.disposed) return
	if (!force && statusBarsEqual(runtime.lastPushedStatusBar, presentation)) {
		return
	}
	if (!orca.host.has('statusBar.update')) {
		return
	}
	try {
		await orca.host.call('statusBar.update', {
			id: STATUS_BAR_ITEM_ID,
			text: presentation.text,
			icon: presentation.icon,
			tone: presentation.tone,
			tooltip: presentation.tooltip,
		})
		if (!runtime.disposed) {
			runtime.lastPushedStatusBar = presentation
		}
	} catch (error) {
		if (!runtime.disposed) {
			orca.log(`statusBar.update failed (${toErrorName(error)})`)
		}
	}
}

function computeStatusBarForRuntime(
	runtime: WorkerRuntime,
	nowMs: number,
): StatusBarPresentation {
	if (runtime.lastSynced === null) {
		return formatStatusBarPresentation({
			synced: false,
			today: null,
			errorName: runtime.claudeErrorName,
		})
	}
	const today = computeTodaySpend(
		runtime.lastSynced.requests,
		runtime.lastSynced.snapshots,
		nowMs,
	)
	return formatStatusBarPresentation({
		synced: true,
		today,
		errorName: runtime.claudeErrorName,
		waiting: runtime.waiting,
		urgentWindow: pickUrgentWindow(runtime.lastPlan?.claude ?? null, nowMs, localTimeZone()),
		nowMs,
	})
}

/** Rebuilds the plan views against the clock. CodexBar and the cap change outside the transcripts, so they are re-read each time. */
function refreshPlan(runtime: WorkerRuntime, orca: OrcaWorkerApi, nowMs: number, syncOptions?: PlanCliOptions): void {
	if (runtime.planSpend === null) return
	try {
		runtime.lastPlan = buildPlanData(runtime.planSpend, readPlanSources(runtime.cacheStore, syncOptions), nowMs, localTimeZone())
		runtime.planErrorName = null
	} catch (error) {
		runtime.planErrorName = toErrorName(error)
		orca.log(`plan refresh failed (${runtime.planErrorName})`)
	}
}

async function handlePlanRequest(runtime: WorkerRuntime, orca: OrcaWorkerApi, input: unknown): Promise<PlanResponse> {
	// A request the host delivers after deactivate collected its pending work must not write the config either.
	if (runtime.disposed) throw makeHostError('unavailable', 'the plugin is shutting down')
	if (isRecord(input) && Object.hasOwn(input, 'capUsd')) {
		const cap = input.capUsd
		if (cap !== null && !isValidCap(cap)) throw makeHostError('invalid_params', 'capUsd must be a positive number or null')
		await writeMonthlyCap(resolveLedgerHome(), cap)
	}
	// A deactivate that ran during the cap write closed the cache: do not reopen it.
	if (runtime.disposed) throw makeHostError('unavailable', 'the plugin is shutting down')
	if (runtime.planSpend === null) return { status: 'syncing', plan: null, timeZone: localTimeZone() }
	refreshPlan(runtime, orca, Date.now())
	if (runtime.planErrorName !== null) return { status: 'error', errorName: runtime.planErrorName, plan: runtime.lastPlan, timeZone: localTimeZone() }
	return { status: 'ready', plan: runtime.lastPlan!, timeZone: localTimeZone() }
}

function trackPlanRequest<T>(runtime: WorkerRuntime, request: Promise<T>): Promise<T> {
	runtime.planInFlight.add(request)
	const forget = () => runtime.planInFlight.delete(request)
	request.then(forget, forget)
	return request
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** P5: reload the facts when a sync changed them, and re-evaluate against the clock on every tick. */
async function refreshWaiting(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	reload: boolean,
	nowMs: number,
	syncOptions?: SyncCacheOptions,
): Promise<void> {
	try {
		if (reload || runtime.waitingFacts === null || runtime.waitingFactsStale) {
			// Clear first: a journal sync that lands during the load sets the flag again.
			runtime.waitingFactsStale = false
			runtime.waitingFacts = await loadWaitingFacts({ ...syncOptions, store: runtime.cacheStore })
		}
		const { rows } = waitingNow(runtime.waitingFacts, nowMs)
		const count = (waitingFor: string) => rows.filter((row) => row.waitingFor === waitingFor).length
		runtime.waiting = { owner: count('owner'), coordinator: count('coordinator'), unknown: count('unknown') }
	} catch (error) {
		runtime.waitingFactsStale = true
		runtime.waiting = null
		orca.log(`waiting refresh failed (${toErrorName(error)})`)
	}
}

async function refreshWorkspaces(runtime: WorkerRuntime, orca: OrcaWorkerApi): Promise<void> {
	if (runtime.disposed) return
	if (runtime.workspacesInFlight !== null) {
		await runtime.workspacesInFlight
		return
	}
	if (!orca.host.has('workspace.list')) {
		runtime.workspacesLoaded = true
		runtime.workspacesLoadedAt = Date.now()
		return
	}

	const execute = async (): Promise<void> => {
		try {
			const response = await orca.host.call('workspace.list')
			if (runtime.disposed) return

			const byId = new Map<string, WorkspaceDescriptor>()
			const options: WorkspaceOption[] = []

			for (const row of response.workspaces) {
				if (row.hostId !== null && row.hostId !== undefined && row.hostId !== 'local') {
					continue
				}
				if (typeof row.id !== 'string' || row.id.length === 0) continue
				if (typeof row.path !== 'string' || row.path.trim().length === 0) continue
				if (byId.has(row.id)) continue

				const descriptor: WorkspaceDescriptor = {
					id: row.id,
					name: row.name,
					path: row.path,
					kind: row.kind,
					branch: row.branch,
					project: row.project ?? null,
				}
				byId.set(row.id, descriptor)
				options.push(formatWorkspaceOption(descriptor))
			}

			options.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
			const cappedOptions = options.slice(0, MAX_WORKSPACE_OPTIONS)
			const cappedIds = new Set(cappedOptions.map((o) => o.id))
			for (const id of byId.keys()) {
				if (!cappedIds.has(id)) {
					byId.delete(id)
				}
			}

			runtime.workspacesById = byId
			runtime.workspaceOptions = cappedOptions
			runtime.workspacesLoaded = true
			runtime.workspacesLoadedAt = Date.now()
		} catch (error) {
			if (!runtime.disposed) {
				orca.log(`workspace.list failed (${toErrorName(error)})`)
			}
		} finally {
			if (runtime.workspacesInFlight === job) {
				runtime.workspacesInFlight = null
			}
		}
	}

	const job = execute()
	runtime.workspacesInFlight = job
	await job
}

function runBackgroundOrcaSync(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	syncOptions?: SyncOrcaOptions,
): void {
	if (runtime.disposed || runtime.orcaInFlight !== null) return

	const execute = async (): Promise<void> => {
		try {
			const result = await syncOrca(syncOptions)
			if (runtime.disposed) return
			runtime.lastOrcaSync = result
			runtime.waitingFactsStale = true
			orca.log(
				`orca journal synced: ${result.appended} appended, ${result.stats.dispatches} dispatches (${result.stats.dispatchesJoined} joined)`,
			)
		} catch (error) {
			if (runtime.disposed) return
			orca.log(`orca journal sync failed (${toErrorName(error)})`)
		} finally {
			if (runtime.orcaInFlight === job) {
				runtime.orcaInFlight = null
			}
		}
	}

	const job = execute()
	runtime.orcaInFlight = job
}

function formatCacheIdentity(store: CacheStore): string | null {
	const id = store.getHandleIdentity()
	if (!id) return null
	return `${id.dev}:${id.ino}:${id.dataVersion}:${id.writeGeneration}:${id.schemaVersion}`
}

function mergeTriggerReason(
	existing: SyncTriggerReason,
	incoming: SyncTriggerReason,
): SyncTriggerReason {
	if (existing === 'refresh' || incoming === 'refresh') return 'refresh'
	if (existing === 'event' || incoming === 'event') return 'event'
	if (existing === 'initial' || incoming === 'initial') return 'initial'
	return 'interval'
}

function scheduleAgentDoneSync(runtime: WorkerRuntime, orca: OrcaWorkerApi): void {
	if (runtime.disposed) return
	if (runtime.agentDoneDebounceTimer !== null) {
		clearTimeout(runtime.agentDoneDebounceTimer)
	}
	runtime.agentDoneDebounceTimer = setTimeout(() => {
		runtime.agentDoneDebounceTimer = null
		// P5: item moves reach the status bar only through the journal, so sync it before the Claude sync reads it.
		runBackgroundOrcaSync(runtime, orca)
		void (runtime.orcaInFlight ?? Promise.resolve()).then(() => {
			if (!runtime.disposed) runBackgroundClaudeSync(runtime, orca, 'event')
		})
	}, AGENT_DONE_DEBOUNCE_MS)
	runtime.agentDoneDebounceTimer.unref?.()
}

function runBackgroundClaudeSync(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	reason: SyncTriggerReason,
	syncOptions?: SyncCacheOptions,
	forceReload = false,
): void {
	if (runtime.disposed) return
	if (runtime.claudeInFlight !== null) {
		runtime.pendingClaudeSync = true
		runtime.pendingClaudeReason = mergeTriggerReason(runtime.pendingClaudeReason, reason)
		runtime.pendingClaudeForceReload = runtime.pendingClaudeForceReload || forceReload
		return
	}

	const controller = new AbortController()
	runtime.claudeAbort = controller

	const execute = async (): Promise<void> => {
		let shouldNotify = false
		let updatedAt = Date.now()
		try {
			const cacheSync = await syncCache({
				...syncOptions,
				store: runtime.cacheStore,
				signal: controller.signal,
				includeJournal: true,
			})
			if (runtime.disposed || controller.signal.aborted) return

			const nextIdentity = formatCacheIdentity(runtime.cacheStore)
			const unchanged =
				!forceReload &&
				runtime.lastSummary !== null &&
				runtime.lastWork !== null &&
				runtime.claudeErrorName === null &&
				cacheSync.mode === 'incremental' &&
				cacheSync.filesChanged === 0 &&
				cacheSync.filesRemoved === 0 &&
				nextIdentity !== null &&
				nextIdentity === runtime.lastCacheIdentity

			if (unchanged) {
				// Advance the preset-window anchor on no-change syncs and drop stale preset cache entries.
				const nowMs = Date.now()
				runtime.lastSyncedAt = nowMs
				if (runtime.rangeViewCache.size > 0) {
					runtime.rangeViewCache.clear()
				}
				await refreshWaiting(runtime, orca, false, nowMs, syncOptions)
				if (runtime.disposed || controller.signal.aborted) return
				refreshPlan(runtime, orca, nowMs, syncOptions)
				const presentation = computeStatusBarForRuntime(runtime, nowMs)
				const statusChanged = !statusBarsEqual(runtime.lastPushedStatusBar, presentation)
				if (statusChanged || reason === 'event' || reason === 'refresh') {
					await pushStatusBarUpdate(
						runtime,
						orca,
						presentation,
						reason === 'event' || reason === 'refresh',
					)
				}
				if (reason === 'event' || reason === 'refresh') {
					updatedAt = nowMs
					shouldNotify = true
				}
			} else {
				const synced = await loadClaudeFromCache({
					...syncOptions,
					store: runtime.cacheStore,
					skipSync: true,
					signal: controller.signal,
					includeCostStates: false,
					includeParseErrors: false,
					includeEvidence: true,
					includeDispatches: true,
				})
				if (runtime.disposed || controller.signal.aborted) return

				const generatedAt = Date.now()
				const summary = buildSummaryView({
					threads: synced.threads,
					requests: synced.requests,
					snapshots: synced.snapshots,
					range: ALL_TIME_RANGE,
					generatedAt,
				})
				const cache = buildCacheView({
					threads: synced.threads,
					requests: synced.requests,
					prefixMutations: synced.prefixMutations,
					snapshots: synced.snapshots,
					range: ALL_TIME_RANGE,
					nowMs: generatedAt,
					generatedAt,
					maxWorstBreaks: Number.POSITIVE_INFINITY,
				})
				const ledger = analyzeLedger({
					threads: synced.threads,
					requests: synced.requests,
					additions: synced.additions,
					snapshots: synced.snapshots,
					range: ALL_TIME_RANGE,
					nowMs: generatedAt,
				})
				const toolsByMode: Record<ToolsGroupBy, ToolsView> = {
					tool: buildToolsView({
						threads: synced.threads,
						requests: synced.requests,
						additions: synced.additions,
						snapshots: synced.snapshots,
						by: 'tool',
						ledger,
						range: ALL_TIME_RANGE,
						nowMs: generatedAt,
						generatedAt,
						maxRows: Number.POSITIVE_INFINITY,
					}),
					program: buildToolsView({
						threads: synced.threads,
						requests: synced.requests,
						additions: synced.additions,
						snapshots: synced.snapshots,
						by: 'program',
						ledger,
						range: ALL_TIME_RANGE,
						nowMs: generatedAt,
						generatedAt,
						maxRows: Number.POSITIVE_INFINITY,
					}),
					mcp: buildToolsView({
						threads: synced.threads,
						requests: synced.requests,
						additions: synced.additions,
						snapshots: synced.snapshots,
						by: 'mcp',
						ledger,
						range: ALL_TIME_RANGE,
						nowMs: generatedAt,
						generatedAt,
						maxRows: Number.POSITIVE_INFINITY,
					}),
				}
				const skillsAll = buildSkillsView({
					threads: synced.threads,
					requests: synced.requests,
					additions: synced.additions,
					catalogs: synced.catalogs,
					invocations: synced.skillInvocations,
					snapshots: synced.snapshots,
					unusedOnly: false,
					ledger,
					range: ALL_TIME_RANGE,
					nowMs: generatedAt,
					generatedAt,
					maxRows: Number.POSITIVE_INFINITY,
				})
				const skillsUnused = buildSkillsView({
					threads: synced.threads,
					requests: synced.requests,
					additions: synced.additions,
					catalogs: synced.catalogs,
					invocations: synced.skillInvocations,
					snapshots: synced.snapshots,
					unusedOnly: true,
					ledger,
					range: ALL_TIME_RANGE,
					nowMs: generatedAt,
					generatedAt,
					maxRows: Number.POSITIVE_INFINITY,
				})
				const waste = buildWasteView({
					threads: synced.threads,
					requests: synced.requests,
					additions: synced.additions,
					catalogs: synced.catalogs,
					invocations: synced.skillInvocations,
					prefixMutations: synced.prefixMutations,
					snapshots: synced.snapshots,
					ledger,
					range: ALL_TIME_RANGE,
					nowMs: generatedAt,
					generatedAt,
				})
				const work = buildWorkView({
					threads: synced.threads,
					requests: synced.requests,
					additions: synced.additions,
					evidence: synced.evidence,
					dispatches: synced.dispatches,
					prefixMutations: synced.prefixMutations,
					snapshots: synced.snapshots,
					range: ALL_TIME_RANGE,
					nowMs: generatedAt,
					generatedAt,
					maxRows: Number.POSITIVE_INFINITY,
				})

				runtime.lastSynced = synced
				runtime.planSpend = planSpend(synced.threads, synced.requests, synced.snapshots)
				runtime.lastSyncedAt = generatedAt
				runtime.lastWaste = waste
				runtime.lastSummary = summary
				runtime.lastCache = cache
				runtime.lastTools = toolsByMode
				runtime.lastSkills = { all: skillsAll, unused: skillsUnused }
				runtime.lastWork = work
				runtime.rangeViewCache.clear()
				runtime.lastCacheIdentity = nextIdentity
				runtime.claudeErrorName = null
				updatedAt = generatedAt
				shouldNotify = true

				await refreshWaiting(runtime, orca, true, generatedAt, syncOptions)
				if (runtime.disposed || controller.signal.aborted) return
				refreshPlan(runtime, orca, generatedAt, syncOptions)
				const presentation = computeStatusBarForRuntime(runtime, generatedAt)
				await pushStatusBarUpdate(runtime, orca, presentation, true)

				orca.log(
					`claude synced: ${summary.totals.threads} threads, ${summary.totals.requests} requests, ${summary.totals.replays} replays, ${cache.totals.breaks} breaks, ${toolsByMode.tool.totals.calls} tool results, ${skillsAll.totals.distinctCatalogs} catalogs, ${work.totals.totalRefs} work refs, ${waste.totals.driverCount} waste drivers (cache=${cacheSync.mode}, changed=${cacheSync.filesChanged}, unchanged=${cacheSync.filesUnchanged}, removed=${cacheSync.filesRemoved}, ${cacheSync.durationMs}ms)`,
				)
			}
		} catch (error) {
			if (runtime.disposed || controller.signal.aborted) return
			const errorName = toErrorName(error)
			runtime.claudeErrorName = errorName
			updatedAt = Date.now()
			shouldNotify = true
			const presentation = computeStatusBarForRuntime(runtime, updatedAt)
			await pushStatusBarUpdate(runtime, orca, presentation, false)
			orca.log(`claude sync failed (${errorName})`)
		} finally {
			if (runtime.claudeAbort === controller) {
				runtime.claudeAbort = null
			}
			if (runtime.claudeInFlight === job) {
				runtime.claudeInFlight = null
			}
		}

		// Notify after clearing claudeInFlight so panel refetch immediately observes the settled state.
		if (shouldNotify && !runtime.disposed) {
			orca.panels.post('ledger.changed', { updatedAt })
		}
		// Every tick moves the plan's estimated reading, so the panel's Plan section hears each one; the Ledger views wait for ledger.changed.
		if (runtime.lastPlan !== null && !runtime.disposed) {
			orca.panels.post('plan.changed', { updatedAt: runtime.lastPlan.budget.generatedAt })
		}

		if (!runtime.disposed && runtime.pendingClaudeSync) {
			const nextReason = runtime.pendingClaudeReason
			const nextForceReload = runtime.pendingClaudeForceReload
			runtime.pendingClaudeSync = false
			runtime.pendingClaudeReason = 'interval'
			runtime.pendingClaudeForceReload = false
			runBackgroundClaudeSync(runtime, orca, nextReason, syncOptions, nextForceReload)
		}
	}

	const job = execute()
	runtime.claudeInFlight = job
}

function isSupportedViewName(value: unknown): value is ViewName {
	return (
		value === 'waste' ||
		value === 'summary' ||
		value === 'cache' ||
		value === 'tools' ||
		value === 'skills' ||
		value === 'work'
	)
}

function isSupportedToolsGroupBy(value: unknown): value is ToolsGroupBy {
	return typeof value === 'string' && TOOLS_GROUP_BY_VALUES.includes(value as ToolsGroupBy)
}

function parseViewRangeParam(raw: unknown, nowMs: number): TimeRange {
	if (raw === undefined || raw === null) {
		return ALL_TIME_RANGE
	}
	if (typeof raw === 'string') {
		if (!isTimeRangePreset(raw)) {
			throw makeHostError('invalid_params', 'Unsupported range preset')
		}
		const resolved = resolveTimeRange({ since: raw }, nowMs)
		if (!resolved.ok) {
			throw makeHostError('invalid_params', resolved.message)
		}
		return resolved.range
	}
	if (typeof raw === 'object' && !Array.isArray(raw)) {
		const obj = raw as Record<string, unknown>
		for (const key of Object.keys(obj)) {
			if (key !== 'since' && key !== 'until') {
				throw makeHostError('invalid_params', `Unsupported range field: ${key}`)
			}
		}
		const since = obj.since
		const until = obj.until
		if (since !== undefined && since !== null && typeof since !== 'string') {
			throw makeHostError('invalid_params', 'Range since must be a string or null')
		}
		if (until !== undefined && until !== null && typeof until !== 'string') {
			throw makeHostError('invalid_params', 'Range until must be a string or null')
		}
		const resolved = resolveTimeRange({ since, until }, nowMs)
		if (!resolved.ok) {
			throw makeHostError('invalid_params', resolved.message)
		}
		return resolved.range
	}
	throw makeHostError('invalid_params', 'Unsupported range parameter')
}

function parseWorkspaceIdParam(raw: unknown): string | null {
	if (raw === undefined || raw === null) return null
	if (typeof raw !== 'string') {
		throw makeHostError('invalid_params', 'workspaceId must be a string or null')
	}
	const trimmed = raw.trim()
	if (trimmed.length === 0 || trimmed === ALL_WORKSPACES_ID) {
		return null
	}
	return trimmed
}

function parsePageParams(raw: Record<string, unknown>): {
	readonly offset: number
	readonly limit: number
} {
	let offset = 0
	if (raw.offset !== undefined) {
		if (typeof raw.offset !== 'number' || !Number.isInteger(raw.offset) || raw.offset < 0) {
			throw makeHostError('invalid_params', 'offset must be a non-negative integer')
		}
		offset = raw.offset
	}
	let limit = DEFAULT_VIEW_PAGE_LIMIT
	if (raw.limit !== undefined) {
		if (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 1) {
			throw makeHostError('invalid_params', 'limit must be a positive integer')
		}
		limit = Math.min(raw.limit, MAX_VIEW_PAGE_LIMIT)
	}
	return { offset, limit }
}

function buildViewForQuery(
	runtime: WorkerRuntime,
	input: ViewRequestInput,
	range: TimeRange,
	workspace: WorkspaceDescriptor | null,
	workspaceId: string | null,
	nowMs: number,
): LedgerView | null {
	if (workspaceId === null && !isBoundedTimeRange(range)) {
		if (input.name === 'waste') return runtime.lastWaste
		if (input.name === 'summary') return runtime.lastSummary
		if (input.name === 'cache') return runtime.lastCache
		if (input.name === 'skills') {
			if (!runtime.lastSkills) return null
			return input.unusedOnly === true ? runtime.lastSkills.unused : runtime.lastSkills.all
		}
		if (input.name === 'work') return runtime.lastWork
		const by: ToolsGroupBy = input.by ?? 'tool'
		return runtime.lastTools ? runtime.lastTools[by] : null
	}

	const synced = runtime.lastSynced
	if (!synced) return null

	const generatedAt = runtime.lastSyncedAt ?? nowMs
	const variantKey =
		input.name === 'tools'
			? (input.by ?? 'tool')
			: input.name === 'skills'
				? String(input.unusedOnly === true)
				: ''
	const workspaceCacheKey =
		workspaceId === null ? 'all' : `${workspaceId}:${workspace?.path ?? '<missing>'}`
	const cacheKey = `${input.name}|${variantKey}|${workspaceCacheKey}|${range.kind}|${range.preset}|${range.sinceMs ?? ''}|${range.untilMs ?? ''}|${range.explicitDays ?? ''}|${range.label}`
	const hit = runtime.rangeViewCache.get(cacheKey)
	if (hit) return hit

	const scoped: WorkspaceCorpus =
		workspaceId === null
			? synced
			: workspace !== null
				? filterCorpusByWorkspace(synced, workspace.path)
				: EMPTY_WORKSPACE_CORPUS

	let computed: LedgerView
	if (input.name === 'waste') {
		computed = buildWasteView({
			threads: scoped.threads,
			requests: scoped.requests,
			additions: scoped.additions,
			catalogs: scoped.catalogs,
			invocations: scoped.skillInvocations,
			prefixMutations: scoped.prefixMutations,
			snapshots: synced.snapshots,
			range,
			nowMs: generatedAt,
			generatedAt,
		})
	} else if (input.name === 'summary') {
		computed = buildSummaryView({
			threads: scoped.threads,
			requests: scoped.requests,
			snapshots: synced.snapshots,
			range,
			generatedAt,
		})
	} else if (input.name === 'cache') {
		computed = buildCacheView({
			threads: scoped.threads,
			requests: scoped.requests,
			prefixMutations: scoped.prefixMutations,
			snapshots: synced.snapshots,
			range,
			nowMs: generatedAt,
			generatedAt,
			maxWorstBreaks: Number.POSITIVE_INFINITY,
		})
	} else if (input.name === 'tools') {
		computed = buildToolsView({
			threads: scoped.threads,
			requests: scoped.requests,
			additions: scoped.additions,
			snapshots: synced.snapshots,
			by: input.by ?? 'tool',
			range,
			nowMs: generatedAt,
			generatedAt,
			maxRows: Number.POSITIVE_INFINITY,
		})
	} else if (input.name === 'skills') {
		computed = buildSkillsView({
			threads: scoped.threads,
			requests: scoped.requests,
			additions: scoped.additions,
			catalogs: scoped.catalogs,
			invocations: scoped.skillInvocations,
			snapshots: synced.snapshots,
			unusedOnly: input.unusedOnly === true,
			range,
			nowMs: generatedAt,
			generatedAt,
			maxRows: Number.POSITIVE_INFINITY,
		})
	} else {
		// Pass the full corpus with scopeThreadIds so children in this workspace still inherit parent evidence.
		const scopeThreadIds =
			workspaceId === null ? null : new Set(scoped.threads.map((thread) => thread.id))
		computed = buildWorkView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			evidence: synced.evidence,
			dispatches: synced.dispatches,
			prefixMutations: synced.prefixMutations,
			snapshots: synced.snapshots,
			scopeThreadIds,
			range,
			nowMs: generatedAt,
			generatedAt,
			maxRows: Number.POSITIVE_INFINITY,
		})
	}

	if (runtime.rangeViewCache.size >= RANGE_VIEW_CACHE_MAX) {
		const oldestKey = runtime.rangeViewCache.keys().next().value
		if (oldestKey !== undefined) {
			runtime.rangeViewCache.delete(oldestKey)
		}
	}
	runtime.rangeViewCache.set(cacheKey, computed)
	return computed
}

async function handleViewRequest(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	input: ViewRequestInput,
): Promise<ViewResponse> {
	if (typeof input !== 'object' || input === null || !isSupportedViewName(input.name)) {
		throw makeHostError('invalid_params', 'Unsupported view name')
	}
	const raw = input as unknown as Record<string, unknown>
	if (raw.by !== undefined) {
		if (input.name !== 'tools' || !isSupportedToolsGroupBy(raw.by)) {
			throw makeHostError('invalid_params', 'Unsupported tools grouping')
		}
	}
	if (raw.unusedOnly !== undefined) {
		if (input.name !== 'skills' || typeof raw.unusedOnly !== 'boolean') {
			throw makeHostError('invalid_params', 'Unsupported unusedOnly filter')
		}
	}
	if (raw.refresh !== undefined && typeof raw.refresh !== 'boolean') {
		throw makeHostError('invalid_params', 'refresh must be a boolean')
	}

	const workspaceId = parseWorkspaceIdParam(raw.workspaceId)
	const { offset, limit } = parsePageParams(raw)
	const anchorNowMs = runtime.lastSyncedAt ?? Date.now()
	const range = parseViewRangeParam(raw.range, anchorNowMs)

	const nowMs = Date.now()
	const shouldRefreshWorkspaces =
		!runtime.workspacesLoaded ||
		nowMs - runtime.workspacesLoadedAt >= WORKSPACES_REFRESH_TTL_MS ||
		(workspaceId !== null && !runtime.workspacesById.has(workspaceId))
	if (shouldRefreshWorkspaces) {
		await refreshWorkspaces(runtime, orca)
	}

	const workspace = workspaceId !== null ? (runtime.workspacesById.get(workspaceId) ?? null) : null
	const workspaceNotFound =
		workspaceId !== null && runtime.workspacesLoaded && workspace === null
	const cached = buildViewForQuery(runtime, input, range, workspace, workspaceId, anchorNowMs)

	if (input.refresh === true && !runtime.disposed) {
		runtime.claudeErrorName = null
		runBackgroundClaudeSync(runtime, orca, 'refresh', undefined, true)
		return paginateViewResponse({
			status: 'syncing',
			view: cached,
			workspaces: runtime.workspaceOptions,
			workspaceId,
			workspaceNotFound,
			offset,
			limit,
		})
	}

	if (runtime.claudeErrorName !== null && runtime.claudeInFlight === null) {
		return paginateViewResponse({
			status: 'error',
			errorName: runtime.claudeErrorName,
			view: cached,
			workspaces: runtime.workspaceOptions,
			workspaceId,
			workspaceNotFound,
			offset,
			limit,
		})
	}
	if (cached !== null) {
		return paginateViewResponse({
			status: 'ready',
			view: cached,
			workspaces: runtime.workspaceOptions,
			workspaceId,
			workspaceNotFound,
			offset,
			limit,
		})
	}
	return paginateViewResponse({
		status: 'syncing',
		view: null,
		workspaces: runtime.workspaceOptions,
		workspaceId,
		workspaceNotFound,
		offset,
		limit,
	})
}

export default function activate(orca: OrcaWorkerApi): void {
	if (activeRuntime) {
		void deactivate()
	}

	const runtime: WorkerRuntime = {
		disposed: false,
		cacheStore: new CacheStore(),
		lastCacheIdentity: null,
		lastOrcaSync: null,
		lastSynced: null,
		lastSyncedAt: null,
		waitingFacts: null,
		waitingFactsStale: true,
		waiting: null,
		lastStatusBar: formatStatusBarPresentation({ synced: false, today: null }),
		lastPushedStatusBar: null,
		lastWaste: null,
		lastSummary: null,
		lastCache: null,
		lastTools: null,
		lastSkills: null,
		lastWork: null,
		planSpend: null,
		lastPlan: null,
		planErrorName: null,
		planInFlight: new Set(),
		rangeViewCache: new Map(),
		workspacesLoaded: false,
		workspacesLoadedAt: 0,
		workspacesById: new Map(),
		workspaceOptions: [],
		workspacesInFlight: null,
		claudeErrorName: null,
		orcaInFlight: null,
		claudeInFlight: null,
		claudeAbort: null,
		pendingClaudeSync: false,
		pendingClaudeReason: 'interval',
		pendingClaudeForceReload: false,
		initialTimer: null,
		agentDoneDebounceTimer: null,
		orcaIntervalTimer: null,
		claudeIntervalTimer: null,
		disposables: [],
	}
	activeRuntime = runtime

	runtime.disposables = [
		orca.panels.handle('ledger.ping', () => probe()),
		orca.panels.handle('view', (input) => handleViewRequest(runtime, orca, input)),
		orca.panels.handle('plan', (input) => trackPlanRequest(runtime, handlePlanRequest(runtime, orca, input))),
		orca.commands.register(LEDGER_SUMMARY_COMMAND, () => runtime.lastStatusBar.text),
		orca.events.on('agent.status.changed', (payload) => {
			if (payload.state === 'done') {
				scheduleAgentDoneSync(runtime, orca)
			}
		}),
	]

	runtime.initialTimer = setTimeout(() => {
		runtime.initialTimer = null
		void refreshWorkspaces(runtime, orca)
		runBackgroundOrcaSync(runtime, orca)
		runBackgroundClaudeSync(runtime, orca, 'initial')
	}, 0)
	runtime.initialTimer.unref?.()

	runtime.orcaIntervalTimer = setInterval(() => {
		runBackgroundOrcaSync(runtime, orca)
	}, ORCA_SYNC_INTERVAL_MS)
	runtime.orcaIntervalTimer.unref?.()

	runtime.claudeIntervalTimer = setInterval(() => {
		runBackgroundClaudeSync(runtime, orca, 'interval')
	}, CLAUDE_SYNC_INTERVAL_MS)
	runtime.claudeIntervalTimer.unref?.()
}

export async function deactivate(): Promise<void> {
	const runtime = activeRuntime
	if (!runtime) return
	activeRuntime = null
	runtime.disposed = true
	runtime.pendingClaudeSync = false

	if (runtime.initialTimer !== null) {
		clearTimeout(runtime.initialTimer)
		runtime.initialTimer = null
	}
	if (runtime.agentDoneDebounceTimer !== null) {
		clearTimeout(runtime.agentDoneDebounceTimer)
		runtime.agentDoneDebounceTimer = null
	}
	if (runtime.orcaIntervalTimer !== null) {
		clearInterval(runtime.orcaIntervalTimer)
		runtime.orcaIntervalTimer = null
	}
	if (runtime.claudeIntervalTimer !== null) {
		clearInterval(runtime.claudeIntervalTimer)
		runtime.claudeIntervalTimer = null
	}

	runtime.claudeAbort?.abort()
	runtime.claudeAbort = null

	for (const disposable of runtime.disposables) {
		disposable.dispose()
	}
	runtime.disposables = []

	const pending: Promise<unknown>[] = [...runtime.planInFlight]
	if (runtime.orcaInFlight !== null) pending.push(runtime.orcaInFlight)
	if (runtime.claudeInFlight !== null) pending.push(runtime.claudeInFlight)
	if (runtime.workspacesInFlight !== null) pending.push(runtime.workspacesInFlight)
	if (pending.length > 0) {
		await Promise.allSettled(pending)
	}
	runtime.lastSynced = null
	runtime.rangeViewCache.clear()
	runtime.workspacesById.clear()
	runtime.workspaceOptions = []
	runtime.cacheStore.close()
}
