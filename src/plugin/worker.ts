import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { analyzeLedger } from '../engine/ledger.ts'
import { TOOLS_GROUP_BY_VALUES, type ToolsGroupBy } from '../engine/tools.ts'
import { probe } from '../runtime.ts'
import { CacheStore } from '../store.ts'
import {
	loadClaudeFromCache,
	syncCache,
	syncOrca,
	type OrcaSyncResult,
	type SyncCacheOptions,
	type SyncOrcaOptions,
} from '../sync.ts'
import {
	buildCacheView,
	buildSkillsView,
	buildSummaryView,
	buildToolsView,
	type CacheView,
	type SkillsView,
	type SummaryView,
	type ToolsView,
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

interface WorkerRuntime {
	disposed: boolean
	cacheStore: CacheStore
	lastCacheIdentity: string | null
	lastOrcaSync: OrcaSyncResult | null
	lastSummary: SummaryView | null
	lastCache: CacheView | null
	lastTools: Readonly<Record<ToolsGroupBy, ToolsView>> | null
	lastSkills: { readonly all: SkillsView; readonly unused: SkillsView } | null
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
				generatedAt,
			})
			const cache = buildCacheView({
				threads: synced.threads,
				requests: synced.requests,
				prefixMutations: synced.prefixMutations,
				snapshots: synced.snapshots,
				generatedAt,
			})
			const ledger = analyzeLedger({
				threads: synced.threads,
				requests: synced.requests,
				additions: synced.additions,
				snapshots: synced.snapshots,
			})
			const toolsByMode: Record<ToolsGroupBy, ToolsView> = {
				tool: buildToolsView({
					threads: synced.threads,
					requests: synced.requests,
					additions: synced.additions,
					snapshots: synced.snapshots,
					by: 'tool',
					ledger,
					generatedAt,
				}),
				program: buildToolsView({
					threads: synced.threads,
					requests: synced.requests,
					additions: synced.additions,
					snapshots: synced.snapshots,
					by: 'program',
					ledger,
					generatedAt,
				}),
				mcp: buildToolsView({
					threads: synced.threads,
					requests: synced.requests,
					additions: synced.additions,
					snapshots: synced.snapshots,
					by: 'mcp',
					ledger,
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
				generatedAt,
			})
			runtime.lastSummary = summary
			runtime.lastCache = cache
			runtime.lastTools = toolsByMode
			runtime.lastSkills = { all: skillsAll, unused: skillsUnused }
			runtime.lastCacheIdentity = formatCacheIdentity(runtime.cacheStore)
			runtime.claudeErrorName = null
			updatedAt = generatedAt
			shouldNotify = true
			orca.log(
				`claude synced: ${summary.totals.threads} threads, ${summary.totals.requests} requests, ${summary.totals.replays} replays, ${cache.totals.breaks} breaks, ${toolsByMode.tool.totals.calls} tool results, ${skillsAll.totals.distinctCatalogs} catalogs (cache=${cacheSync.mode}, changed=${cacheSync.filesChanged}, unchanged=${cacheSync.filesUnchanged}, removed=${cacheSync.filesRemoved}, ${cacheSync.durationMs}ms)`,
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
	return value === 'summary' || value === 'cache' || value === 'tools' || value === 'skills'
}

function isSupportedToolsGroupBy(value: unknown): value is ToolsGroupBy {
	return typeof value === 'string' && TOOLS_GROUP_BY_VALUES.includes(value as ToolsGroupBy)
}

function getCachedView(runtime: WorkerRuntime, input: ViewRequestInput): LedgerView | null {
	if (input.name === 'summary') return runtime.lastSummary
	if (input.name === 'cache') return runtime.lastCache
	if (input.name === 'skills') {
		if (!runtime.lastSkills) return null
		return input.unusedOnly === true ? runtime.lastSkills.unused : runtime.lastSkills.all
	}
	const by: ToolsGroupBy = input.by ?? 'tool'
	return runtime.lastTools ? runtime.lastTools[by] : null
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

	const cached = getCachedView(runtime, input)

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
		lastSummary: null,
		lastCache: null,
		lastTools: null,
		lastSkills: null,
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
	runtime.cacheStore.close()
}
