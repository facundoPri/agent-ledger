import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { TimeRange } from '../domain.ts'
import { analyzeLedger } from '../engine/ledger.ts'
import {
	ALL_TIME_RANGE,
	isBoundedTimeRange,
	isTimeRangePreset,
	resolveTimeRange,
} from '../engine/range.ts'
import { TOOLS_GROUP_BY_VALUES, type ToolsGroupBy } from '../engine/tools.ts'
import { probe } from '../runtime.ts'
import { CacheStore } from '../store.ts'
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
	type CacheView,
	type SkillsView,
	type SummaryView,
	type ToolsView,
	type WasteView,
} from '../views.ts'
import {
	LEDGER_SUMMARY_COMMAND,
	type LedgerView,
	type ViewName,
	type ViewRequestInput,
	type ViewResponse,
} from './protocol.ts'

export const ORCA_SYNC_INTERVAL_MS = 10 * 60 * 1000
export const CLAUDE_SYNC_INTERVAL_MS = 60 * 1000

const SUMMARY_PLACEHOLDER = 'Agent Ledger: ready (no data synced yet)'
const RANGE_VIEW_CACHE_MAX = 32

interface WorkerRuntime {
	disposed: boolean
	cacheStore: CacheStore
	lastCacheIdentity: string | null
	lastOrcaSync: OrcaSyncResult | null
	lastSynced: ClaudeSyncResult | null
	lastSyncedAt: number | null
	lastWaste: WasteView | null
	lastSummary: SummaryView | null
	lastCache: CacheView | null
	lastTools: Readonly<Record<ToolsGroupBy, ToolsView>> | null
	lastSkills: { readonly all: SkillsView; readonly unused: SkillsView } | null
	rangeViewCache: Map<string, LedgerView>
	claudeErrorName: string | null
	orcaInFlight: Promise<void> | null
	claudeInFlight: Promise<void> | null
	claudeAbort: AbortController | null
	initialTimer: ReturnType<typeof setTimeout> | null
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

function formatUsd(value: number | null): string {
	if (value === null) return 'n/a'
	return `$${value.toFixed(2)}`
}

function formatWorkerSummary(runtime: WorkerRuntime): string {
	const parts: string[] = []
	if (runtime.lastSummary) {
		const totals = runtime.lastSummary.totals
		parts.push(
			`${formatUsd(totals.claudeFamilyCostUsd)} API-equiv (${totals.claudeFamilyRequests} Claude requests)`,
		)
	}
	if (runtime.lastOrcaSync) {
		const stats = runtime.lastOrcaSync.stats
		parts.push(`${stats.dispatches} Orca dispatches (${stats.dispatchesJoined} joined)`)
	}
	if (parts.length === 0) return SUMMARY_PLACEHOLDER
	return `Agent Ledger: ${parts.join(' · ')}`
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

function runBackgroundClaudeSync(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	syncOptions?: SyncCacheOptions,
	forceReload = false,
): void {
	if (runtime.disposed || runtime.claudeInFlight !== null) return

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
				runtime.claudeErrorName === null &&
				cacheSync.mode === 'incremental' &&
				cacheSync.filesChanged === 0 &&
				cacheSync.filesRemoved === 0 &&
				nextIdentity !== null &&
				nextIdentity === runtime.lastCacheIdentity

			if (unchanged) {
				// Advance the preset-window anchor on no-change syncs and drop stale preset cache entries.
				runtime.lastSyncedAt = Date.now()
				if (runtime.rangeViewCache.size > 0) {
					runtime.rangeViewCache.clear()
				}
				return
			}

			const synced = await loadClaudeFromCache({
				...syncOptions,
				store: runtime.cacheStore,
				skipSync: true,
				signal: controller.signal,
				includeCostStates: false,
				includeParseErrors: false,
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

			runtime.lastSynced = synced
			runtime.lastSyncedAt = generatedAt
			runtime.lastWaste = waste
			runtime.lastSummary = summary
			runtime.lastCache = cache
			runtime.lastTools = toolsByMode
			runtime.lastSkills = { all: skillsAll, unused: skillsUnused }
			runtime.rangeViewCache.clear()
			runtime.lastCacheIdentity = nextIdentity
			runtime.claudeErrorName = null
			updatedAt = generatedAt
			shouldNotify = true
			orca.log(
				`claude synced: ${summary.totals.threads} threads, ${summary.totals.requests} requests, ${summary.totals.replays} replays, ${cache.totals.breaks} breaks, ${toolsByMode.tool.totals.calls} tool results, ${skillsAll.totals.distinctCatalogs} catalogs, ${waste.totals.driverCount} waste drivers (cache=${cacheSync.mode}, changed=${cacheSync.filesChanged}, unchanged=${cacheSync.filesUnchanged}, removed=${cacheSync.filesRemoved}, ${cacheSync.durationMs}ms)`,
			)
		} catch (error) {
			if (runtime.disposed || controller.signal.aborted) return
			const errorName = toErrorName(error)
			runtime.claudeErrorName = errorName
			updatedAt = Date.now()
			shouldNotify = true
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
		value === 'skills'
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

function buildViewForRange(
	runtime: WorkerRuntime,
	input: ViewRequestInput,
	range: TimeRange,
	nowMs: number,
): LedgerView | null {
	if (!isBoundedTimeRange(range)) {
		if (input.name === 'waste') return runtime.lastWaste
		if (input.name === 'summary') return runtime.lastSummary
		if (input.name === 'cache') return runtime.lastCache
		if (input.name === 'skills') {
			if (!runtime.lastSkills) return null
			return input.unusedOnly === true ? runtime.lastSkills.unused : runtime.lastSkills.all
		}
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
	const cacheKey = `${input.name}|${variantKey}|${range.kind}|${range.preset}|${range.sinceMs ?? ''}|${range.untilMs ?? ''}|${range.explicitDays ?? ''}|${range.label}`
	const hit = runtime.rangeViewCache.get(cacheKey)
	if (hit) return hit

	let computed: LedgerView
	if (input.name === 'waste') {
		computed = buildWasteView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			catalogs: synced.catalogs,
			invocations: synced.skillInvocations,
			prefixMutations: synced.prefixMutations,
			snapshots: synced.snapshots,
			range,
			nowMs: generatedAt,
			generatedAt,
		})
	} else if (input.name === 'summary') {
		computed = buildSummaryView({
			threads: synced.threads,
			requests: synced.requests,
			snapshots: synced.snapshots,
			range,
			generatedAt,
		})
	} else if (input.name === 'cache') {
		computed = buildCacheView({
			threads: synced.threads,
			requests: synced.requests,
			prefixMutations: synced.prefixMutations,
			snapshots: synced.snapshots,
			range,
			nowMs: generatedAt,
			generatedAt,
		})
	} else if (input.name === 'tools') {
		computed = buildToolsView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			snapshots: synced.snapshots,
			by: input.by ?? 'tool',
			range,
			nowMs: generatedAt,
			generatedAt,
		})
	} else {
		computed = buildSkillsView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			catalogs: synced.catalogs,
			invocations: synced.skillInvocations,
			snapshots: synced.snapshots,
			unusedOnly: input.unusedOnly === true,
			range,
			nowMs: generatedAt,
			generatedAt,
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

function handleViewRequest(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	input: ViewRequestInput,
): ViewResponse {
	if (typeof input !== 'object' || input === null || !isSupportedViewName(input.name)) {
		throw makeHostError('invalid_params', 'Unsupported view name')
	}
	const raw = input as Record<string, unknown>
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
	const anchorNowMs = runtime.lastSyncedAt ?? Date.now()
	const range = parseViewRangeParam(raw.range, anchorNowMs)

	const cached = buildViewForRange(runtime, input, range, anchorNowMs)

	if (input.refresh === true && !runtime.disposed && runtime.claudeInFlight === null) {
		runtime.claudeErrorName = null
		runBackgroundClaudeSync(runtime, orca, undefined, true)
		return { status: 'syncing', view: cached }
	}

	if (runtime.claudeErrorName !== null && runtime.claudeInFlight === null) {
		return {
			status: 'error',
			errorName: runtime.claudeErrorName,
			view: cached,
		}
	}
	if (cached !== null) {
		return { status: 'ready', view: cached }
	}
	return { status: 'syncing', view: null }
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
		lastWaste: null,
		lastSummary: null,
		lastCache: null,
		lastTools: null,
		lastSkills: null,
		rangeViewCache: new Map(),
		claudeErrorName: null,
		orcaInFlight: null,
		claudeInFlight: null,
		claudeAbort: null,
		initialTimer: null,
		orcaIntervalTimer: null,
		claudeIntervalTimer: null,
		disposables: [],
	}
	activeRuntime = runtime

	runtime.disposables = [
		orca.panels.handle('ledger.ping', () => probe()),
		orca.panels.handle('view', (input) => handleViewRequest(runtime, orca, input)),
		orca.commands.register(LEDGER_SUMMARY_COMMAND, () => formatWorkerSummary(runtime)),
	]

	runtime.initialTimer = setTimeout(() => {
		runtime.initialTimer = null
		runBackgroundOrcaSync(runtime, orca)
		runBackgroundClaudeSync(runtime, orca)
	}, 0)
	runtime.initialTimer.unref?.()

	runtime.orcaIntervalTimer = setInterval(() => {
		runBackgroundOrcaSync(runtime, orca)
	}, ORCA_SYNC_INTERVAL_MS)
	runtime.orcaIntervalTimer.unref?.()

	runtime.claudeIntervalTimer = setInterval(() => {
		runBackgroundClaudeSync(runtime, orca)
	}, CLAUDE_SYNC_INTERVAL_MS)
	runtime.claudeIntervalTimer.unref?.()
}

export async function deactivate(): Promise<void> {
	const runtime = activeRuntime
	if (!runtime) return
	activeRuntime = null
	runtime.disposed = true

	if (runtime.initialTimer !== null) {
		clearTimeout(runtime.initialTimer)
		runtime.initialTimer = null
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

	const pending: Promise<void>[] = []
	if (runtime.orcaInFlight !== null) pending.push(runtime.orcaInFlight)
	if (runtime.claudeInFlight !== null) pending.push(runtime.claudeInFlight)
	if (pending.length > 0) {
		await Promise.allSettled(pending)
	}
	runtime.lastSynced = null
	runtime.rangeViewCache.clear()
	runtime.cacheStore.close()
}
