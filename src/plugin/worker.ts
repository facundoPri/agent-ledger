import { MessageChannel, Worker } from 'node:worker_threads'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { TimeRange } from '../domain.ts'
import {
	ALL_TIME_RANGE,
	isBoundedTimeRange,
	isTimeRangePreset,
	resolveTimeRange,
} from '../engine/range.ts'
import {
	formatStatusBarPresentation,
	pickUrgentWindow,
	type StatusBarPresentation,
	type TodaySpendSummary,
	type WaitingSummary,
} from '../engine/status.ts'
import { TOOLS_GROUP_BY_VALUES, type ToolsGroupBy } from '../engine/tools.ts'
import {
	formatWorkspaceOption,
	type WorkspaceDescriptor,
	type WorkspaceOption,
} from '../engine/workspace.ts'
import { probe, type RuntimeProbe } from '../runtime.ts'
import { writeBudgetCap } from '../budget-config.ts'
import { applyCap, isValidCap, isValidResetDay, type BudgetCap } from '../engine/budget.ts'
import { localTimeZone, type PlanData } from '../plan-cli.ts'
import { priceOverridesPath } from '../prices/load.ts'
import { releaseAbandonedLock, resolveLedgerHome } from '../store.ts'
import {
	DEFAULT_VIEW_PAGE_LIMIT,
	MAX_VIEW_PAGE_LIMIT,
	paginateViewResponse,
} from './paging.ts'
import {
	ALL_WORKSPACES_ID,
	LEDGER_SUMMARY_COMMAND,
	STATUS_BAR_ITEM_ID,
	type LedgerView,
	type ViewName,
	type ViewRequestInput,
	type PlanResponse,
	type ViewResponse,
} from './protocol.ts'
import {
	SYNC_THREAD_ROLE,
	rangeAnchor,
	serve,
	type DefaultViews,
	type SyncThreadData,
	type PlanOutcome,
	type ThreadJob,
	type ThreadMessage,
	type ThreadOutbound,
	type ThreadReply,
	type TickReply,
	type ViewQuery,
} from './sync-thread.ts'
import { registerPricesHandler } from './prices-handler.ts'
import { registerSnapshotHandlers } from './snapshot-handler.ts'
import { registerSpanTextHandler } from './span-text-handler.ts'

export const ORCA_SYNC_INTERVAL_MS = 10 * 60 * 1000
export const CLAUDE_SYNC_INTERVAL_MS = 60 * 1000
export const AGENT_DONE_DEBOUNCE_MS = 5 * 1000

const WORKSPACES_REFRESH_TTL_MS = 10 * 1000
const MAX_WORKSPACE_OPTIONS = 200
const RANGE_VIEW_CACHE_MAX = 32

type SyncTriggerReason = 'initial' | 'interval' | 'event' | 'refresh'

type ReplyOf<T extends ThreadJob['type']> = Extract<ThreadReply, { type: T }>

interface ThreadCall {
	/** Kept so a call can be sent again to the in-process sync when the thread never loaded. */
	readonly job: ThreadJob
	readonly resolve: (response: { seq: number; reply: ThreadReply }) => void
	readonly reject: (error: Error) => void
}

interface SyncThread {
	/** Where jobs go: the thread, or the in-process sync's channel. */
	readonly port: { postMessage(message: ThreadMessage): void }
	readonly stop: () => Promise<unknown>
	readonly calls: Map<number, ThreadCall>
	nextId: number
	/** Whether the thread's module loaded. The in-process sync is always ready. */
	ready: boolean
	/** Why the thread failed, from its `error` event: the code when there is one. */
	failure: string | null
	/** Whether this thread answered a job: only a thread that worked once is replaced with a tick when it dies. */
	answered: boolean
}

interface CachedView {
	readonly generation: number
	/** The key without a rolling range's bounds, so a view from an older anchor can stand in while the new one builds. */
	readonly staleKey: string
	readonly view: LedgerView
}

/**
 * The request thread's state. Everything the sync thread computed is an immutable result published here;
 * handlers read it and never wait on a tick (see `threadBusy`).
 */
interface WorkerRuntime {
	disposed: boolean
	thread: SyncThread | null
	/** Set once a sync thread cannot load: every sync from then on runs in this thread (#104). */
	inProcessSync: boolean
	/** Threads in a row that exited before they were ready. */
	unreadyExits: number
	/** Lock releases of threads that exited, so `deactivate()` waits for them. */
	lockReleases: Set<Promise<number>>
	/** Tick and Orca jobs in flight. While above zero, a job sent now would queue behind a sync. */
	threadBusy: number
	/** Highest `seq` seen, so a respawned thread keeps counting up. */
	lastSeq: number
	/** Data generation of `defaults` and of the views in `viewCache` that are current. */
	generation: number
	/** When the current corpus was loaded: the anchor for rolling ranges. Unchanged ticks keep it. */
	dataAt: number | null
	defaults: DefaultViews | null
	today: TodaySpendSummary | null
	// P5
	waiting: WaitingSummary | null
	lastStatusBar: StatusBarPresentation
	lastPushedStatusBar: StatusBarPresentation | null
	statusBarPushSeq: number
	planReady: boolean
	lastPlan: PlanData | null
	planErrorName: string | null
	/** `seq` of the reply `lastPlan` came from: a tick and a plan job both write it. */
	planSeq: number
	/**
	 * The last cap saved, laid over every plan answer until the refresh sent after the write settles.
	 * A tick reply that read the config before the write would otherwise publish the old cap.
	 */
	capOverlay: { readonly cap: BudgetCap | null } | null
	/** Plan requests still running, so `deactivate()` waits for them. */
	planInFlight: Set<Promise<unknown>>
	viewCache: Map<string, CachedView>
	viewBuilds: Map<string, Promise<LedgerView | null>>
	/** Builds that failed since the last tick was sent, by build key, so a refetch answers the error instead of retrying. */
	viewErrors: Map<string, string>
	/** Ticks sent to the thread. A view job queued now builds against the corpus of the last tick sent before it. */
	ticksSent: number
	probe: Promise<RuntimeProbe> | null
	workspacesLoaded: boolean
	workspacesLoadedAt: number
	workspacesById: Map<string, WorkspaceDescriptor>
	workspaceOptions: readonly WorkspaceOption[]
	workspacesInFlight: Promise<void> | null
	claudeErrorName: string | null
	orcaInFlight: Promise<void> | null
	claudeInFlight: Promise<void> | null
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

function namedError(name: string): Error {
	const error = new Error(name)
	error.name = name
	return error
}

/**
 * Keeps the lock files a sync thread may hold, from its lock notices. `release` removes the ones still held once the
 * thread has exited: Node delivers a thread's last messages before its `exit` event.
 */
export function watchThreadLocks(worker: Worker): { readonly release: () => Promise<number> } {
	const held = new Map<string, string>()
	worker.on('message', (message: ThreadOutbound) => {
		if (!('type' in message) || message.type !== 'lock') return
		if (message.held) held.set(message.token, message.lockPath)
		else held.delete(message.token)
	})
	return {
		release: async () => {
			let released = 0
			for (const [token, lockPath] of held) {
				if (await releaseAbandonedLock(lockPath, token).catch(() => false)) released += 1
			}
			held.clear()
			return released
		},
	}
}

let syncThreadUrl = new URL('./sync-thread.ts', import.meta.url)

/** How a thread fails when Node cannot load `sync-thread.ts` at all: type stripping off or refused, or a path it cannot import. */
const LOAD_FAILURES: ReadonlySet<string> = new Set([
	'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
	'ERR_UNKNOWN_FILE_EXTENSION',
	'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
	'ERR_INVALID_TYPESCRIPT_SYNTAX',
	'ERR_MODULE_NOT_FOUND',
	'ERR_UNSUPPORTED_ESM_URL_SCHEME',
	'SyntaxError',
])

/** Tests only: the module the sync thread loads, to make it fail; `null` restores the real one. */
export function useSyncThreadUrl(url: URL | null): void {
	syncThreadUrl = url ?? new URL('./sync-thread.ts', import.meta.url)
}

function onThreadMessage(runtime: WorkerRuntime, thread: SyncThread, message: ThreadOutbound): void {
	if ('type' in message) {
		if (message.type === 'ready') {
			thread.ready = true
			runtime.unreadyExits = 0
		}
		return
	}
	thread.answered = true
	const call = thread.calls.get(message.id)
	if (call === undefined) return
	thread.calls.delete(message.id)
	runtime.lastSeq = Math.max(runtime.lastSeq, message.seq)
	if (message.ok) call.resolve({ seq: message.seq, reply: message.reply })
	else call.reject(namedError(message.errorName))
}

/**
 * The sync without a thread, as before #77: `serve` runs in this thread over a channel. Used once a thread exits before
 * it loads (#104), say when Node cannot strip the types of a plugin installed under `node_modules`.
 */
function startInProcessSync(runtime: WorkerRuntime): SyncThread {
	const { port1, port2 } = new MessageChannel()
	serve(port2, { generation: runtime.generation, seq: runtime.lastSeq })
	const thread: SyncThread = {
		port: port1,
		stop: async () => {
			port1.close()
			port2.close()
			// No exit event follows a closed channel: settle what is left here, as a thread's exit does.
			for (const call of thread.calls.values()) call.reject(namedError('SyncThreadExit'))
			thread.calls.clear()
		},
		calls: new Map(),
		nextId: 1,
		ready: true,
		failure: null,
		answered: false,
	}
	port1.on('message', (message: ThreadOutbound) => onThreadMessage(runtime, thread, message))
	// Like the sync timers, the channel alone does not keep the process alive.
	port1.unref()
	port2.unref()
	return thread
}

function spawnThread(runtime: WorkerRuntime, orca: OrcaWorkerApi): SyncThread {
	if (runtime.inProcessSync) return startInProcessSync(runtime)
	const worker = new Worker(syncThreadUrl, {
		workerData: { role: SYNC_THREAD_ROLE, generation: runtime.generation, seq: runtime.lastSeq } satisfies SyncThreadData,
	})
	const thread: SyncThread = { port: worker, stop: () => worker.terminate(), calls: new Map(), nextId: 1, ready: false, failure: null, answered: false }
	const locks = watchThreadLocks(worker)
	worker.on('message', (message: ThreadOutbound) => onThreadMessage(runtime, thread, message))
	worker.on('error', (error) => {
		const code = (error as { code?: unknown }).code
		thread.failure = typeof code === 'string' ? code : toErrorName(error)
		if (!runtime.disposed) orca.log(`sync thread failed (${toErrorName(error)}${typeof code === 'string' ? ` ${code}` : ''})`)
	})
	worker.on('exit', (exitCode) => {
		if (runtime.thread === thread) runtime.thread = null
		if (!thread.ready && !runtime.disposed) runtime.unreadyExits += 1
		// A module that cannot load fails the same way every time; any other early exit (out of memory or file handles
		// at spawn) gets one more thread before the sync moves into this thread for good.
		const cannotLoad = !thread.ready && (LOAD_FAILURES.has(thread.failure ?? '') || runtime.unreadyExits >= 2)
		if (cannotLoad && !runtime.disposed) {
			// Sync in this thread from now on, starting with the calls the thread had: it never ran them.
			runtime.inProcessSync = true
			orca.log(`sync thread could not load (${thread.failure ?? `exit ${exitCode}`}); syncing in the worker instead`)
			const fallback = (runtime.thread ??= startInProcessSync(runtime))
			for (const call of thread.calls.values()) postCall(fallback, call)
			thread.calls.clear()
			return
		}
		for (const call of thread.calls.values()) call.reject(namedError('SyncThreadExit'))
		thread.calls.clear()
		const releasing = locks.release().then((released) => {
			if (released > 0 && !runtime.disposed) orca.log(`released ${released} lock file(s) the sync thread left`)
			return released
		})
		runtime.lockReleases.add(releasing)
		void releasing.finally(() => runtime.lockReleases.delete(releasing))
		// A thread that worked and then died (out of memory, say) is replaced now, not on the next interval.
		if (!runtime.disposed && thread.answered) runBackgroundClaudeSync(runtime, orca, 'interval')
	})
	return thread
}

/** Sends one job to the sync thread. The thread runs jobs one at a time, in send order. */
function sendJob<T extends ThreadJob['type']>(
	thread: SyncThread,
	job: Extract<ThreadJob, { type: T }>,
): Promise<{ seq: number; reply: ReplyOf<T> }> {
	return new Promise((resolve, reject) => postCall(thread, { job, resolve: resolve as ThreadCall['resolve'], reject }))
}

function postCall(thread: SyncThread, call: ThreadCall): void {
	const id = thread.nextId++
	thread.calls.set(id, call)
	thread.port.postMessage({ id, ...call.job } satisfies ThreadMessage)
}

function callThread<T extends ThreadJob['type']>(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	job: Extract<ThreadJob, { type: T }>,
): Promise<{ seq: number; reply: ReplyOf<T> }> {
	// After deactivate, a late caller must not start a thread nobody will close.
	if (runtime.thread === null && runtime.disposed) return Promise.reject(namedError('SyncThreadClosed'))
	try {
		runtime.thread ??= spawnThread(runtime, orca)
	} catch (error) {
		// A synchronous spawn failure must reach the caller as a rejection, like every other thread failure.
		return Promise.reject(error instanceof Error ? error : namedError('SyncThreadSpawn'))
	}
	return sendJob(runtime.thread, job)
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
	const push = ++runtime.statusBarPushSeq
	try {
		await orca.host.call('statusBar.update', {
			id: STATUS_BAR_ITEM_ID,
			text: presentation.text,
			icon: presentation.icon,
			tone: presentation.tone,
			tooltip: presentation.tooltip,
		})
		// An older push that resolves late must not record its text as the one on screen.
		if (!runtime.disposed && push === runtime.statusBarPushSeq) {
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
	if (runtime.today === null) {
		return formatStatusBarPresentation({
			synced: false,
			today: null,
			errorName: runtime.claudeErrorName,
		})
	}
	return formatStatusBarPresentation({
		synced: true,
		today: runtime.today,
		errorName: runtime.claudeErrorName,
		waiting: runtime.waiting,
		urgentWindow: pickUrgentWindow(runtime.lastPlan?.claude ?? null, nowMs, localTimeZone()),
		nowMs,
	})
}

function applyPlan(runtime: WorkerRuntime, seq: number, outcome: PlanOutcome | null): void {
	if (outcome === null || runtime.disposed || seq <= runtime.planSeq) return
	runtime.planSeq = seq
	runtime.planErrorName = outcome.errorName
	if (outcome.plan !== null) runtime.lastPlan = outcome.plan
}

/** Asks the thread for a plan built against the clock now. */
async function refreshPlan(runtime: WorkerRuntime, orca: OrcaWorkerApi): Promise<void> {
	try {
		const { seq, reply } = await callThread(runtime, orca, { type: 'plan' })
		applyPlan(runtime, seq, reply.outcome)
	} catch (error) {
		if (runtime.disposed) return
		runtime.planErrorName = toErrorName(error)
		orca.log(`plan refresh failed (${runtime.planErrorName})`)
	}
}

/** A cap the panel may write: the same rules `budget set` applies. */
function isValidCapInput(value: unknown): value is BudgetCap {
	return isRecord(value) && (value.unit === 'usd' || value.unit === 'tokens') && isValidCap(value.amount) && isValidResetDay(value.resetDay)
}

function planAnswer(runtime: WorkerRuntime): PlanResponse {
	const timeZone = localTimeZone()
	const overlay = runtime.capOverlay
	const last = runtime.lastPlan
	const plan = last === null || overlay === null ? last : { ...last, budget: applyCap(last.budget, overlay.cap) }
	if (runtime.planErrorName !== null) return { status: 'error', errorName: runtime.planErrorName, plan, timeZone }
	if (plan === null) return { status: 'syncing', plan: null, timeZone }
	return { status: 'ready', plan, timeZone }
}

async function handlePlanRequest(runtime: WorkerRuntime, orca: OrcaWorkerApi, input: unknown): Promise<PlanResponse> {
	// A request the host delivers after deactivate collected its pending work must not write the config either.
	if (runtime.disposed) throw makeHostError('unavailable', 'the plugin is shutting down')
	let cap: BudgetCap | null | undefined
	if (isRecord(input) && Object.hasOwn(input, 'cap')) {
		const requested = input.cap
		if (requested !== null && !isValidCapInput(requested)) throw makeHostError('invalid_params', 'cap must be { unit: "usd" | "tokens", amount: a positive number, resetDay: 1 to 31 } or null')
		cap = requested === null ? null : { unit: requested.unit, amount: requested.amount, resetDay: requested.resetDay }
		await writeBudgetCap(resolveLedgerHome(), cap)
	}
	// A deactivate that ran during the cap write closed the sync thread: do not send it more work.
	if (runtime.disposed) throw makeHostError('unavailable', 'the plugin is shutting down')
	if (!runtime.planReady) return { status: 'syncing', plan: null, timeZone: localTimeZone() }
	// The cap just written is laid over every answer until the refresh sent after the write lands, so the field
	// does not snap back and a tick that read the config before the write cannot publish the old cap.
	const overlay = cap === undefined ? null : { cap }
	if (overlay !== null) runtime.capOverlay = overlay
	const refreshed = refreshPlan(runtime, orca).then(() => {
		if (overlay === null || runtime.capOverlay !== overlay) return
		// A refresh that failed left the plan from before the write: keep the saved cap on it.
		const last = runtime.lastPlan
		if (last !== null && last.budget.cap !== (overlay.cap?.amount ?? null)) runtime.lastPlan = { ...last, budget: applyCap(last.budget, overlay.cap) }
		runtime.capOverlay = null
	})
	if (runtime.threadBusy > 0) {
		// The refresh queues behind the sync; plan.changed tells the panel when it lands.
		void refreshed.then(() => {
			if (!runtime.disposed && runtime.lastPlan !== null) orca.panels.post('plan.changed', { updatedAt: runtime.lastPlan.budget.generatedAt })
		})
		return planAnswer(runtime)
	}
	await refreshed
	if (runtime.disposed) throw makeHostError('unavailable', 'the plugin is shutting down')
	return planAnswer(runtime)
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

function runBackgroundOrcaSync(runtime: WorkerRuntime, orca: OrcaWorkerApi): void {
	if (runtime.disposed || runtime.orcaInFlight !== null) return

	const execute = async (): Promise<void> => {
		runtime.threadBusy += 1
		try {
			const { reply } = await callThread(runtime, orca, { type: 'orca' })
			if (runtime.disposed) return
			for (const line of reply.logs) orca.log(line)
		} catch (error) {
			if (runtime.disposed) return
			orca.log(`orca journal sync failed (${toErrorName(error)})`)
		} finally {
			runtime.threadBusy -= 1
			if (runtime.orcaInFlight === job) {
				runtime.orcaInFlight = null
			}
		}
	}

	const job = execute()
	runtime.orcaInFlight = job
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
		// P5: item moves reach the status bar only through the journal. The thread runs jobs in order, so the journal sync lands before the Claude sync reads it.
		runBackgroundOrcaSync(runtime, orca)
		runBackgroundClaudeSync(runtime, orca, 'event')
	}, AGENT_DONE_DEBOUNCE_MS)
	runtime.agentDoneDebounceTimer.unref?.()
}

/** Publishes one tick's results. Returns whether open panels should reload their views. */
async function applyTick(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	seq: number,
	tick: TickReply,
	reason: SyncTriggerReason,
): Promise<boolean> {
	for (const line of tick.logs) orca.log(line)
	runtime.today = tick.today
	runtime.planReady = tick.planReady
	const nowMs = Date.now()
	if (tick.errorName !== null) {
		runtime.claudeErrorName = tick.errorName
		await pushStatusBarUpdate(runtime, orca, computeStatusBarForRuntime(runtime, nowMs), false)
		return true
	}
	runtime.claudeErrorName = null
	runtime.generation = tick.generation
	runtime.dataAt = tick.dataAt
	if (tick.defaults !== null) runtime.defaults = tick.defaults
	runtime.waiting = tick.waiting
	applyPlan(runtime, seq, tick.plan)
	const presentation = computeStatusBarForRuntime(runtime, nowMs)
	if (tick.changed) {
		await pushStatusBarUpdate(runtime, orca, presentation, true)
		return true
	}
	const asked = reason === 'event' || reason === 'refresh'
	if (asked || !statusBarsEqual(runtime.lastPushedStatusBar, presentation)) {
		await pushStatusBarUpdate(runtime, orca, presentation, asked)
	}
	return asked
}

function runBackgroundClaudeSync(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	reason: SyncTriggerReason,
	forceReload = false,
): void {
	if (runtime.disposed) return
	if (runtime.claudeInFlight !== null) {
		runtime.pendingClaudeSync = true
		runtime.pendingClaudeReason = mergeTriggerReason(runtime.pendingClaudeReason, reason)
		runtime.pendingClaudeForceReload = runtime.pendingClaudeForceReload || forceReload
		return
	}

	const execute = async (): Promise<void> => {
		let shouldNotify = false
		runtime.threadBusy += 1
		try {
			let response: { seq: number; reply: TickReply }
			try {
				runtime.ticksSent += 1
				runtime.viewErrors.clear()
				response = await callThread(runtime, orca, { type: 'tick', force: forceReload })
			} finally {
				// Before the notify below, so a panel that reloads on it finds the thread idle.
				runtime.threadBusy -= 1
			}
			if (runtime.disposed) return
			shouldNotify = await applyTick(runtime, orca, response.seq, response.reply, reason)
			if (runtime.disposed) return
		} catch (error) {
			if (runtime.disposed) return
			runtime.claudeErrorName = toErrorName(error)
			shouldNotify = true
			await pushStatusBarUpdate(runtime, orca, computeStatusBarForRuntime(runtime, Date.now()), false)
			orca.log(`claude sync failed (${runtime.claudeErrorName})`)
		} finally {
			if (runtime.claudeInFlight === job) {
				runtime.claudeInFlight = null
			}
		}

		// Notify after clearing claudeInFlight so panel refetch immediately observes the settled state.
		if (shouldNotify && !runtime.disposed) {
			orca.panels.post('ledger.changed', { updatedAt: runtime.dataAt ?? Date.now() })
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
			runBackgroundClaudeSync(runtime, orca, nextReason, nextForceReload)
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


function viewCacheKeys(query: ViewQuery): { readonly key: string; readonly staleKey: string } {
	const variant = query.name === 'tools' ? query.by : query.name === 'skills' ? String(query.unusedOnly) : ''
	const { range } = query
	const identity = [query.name, variant, query.workspacePath, range.kind, range.preset, range.explicitDays, range.label]
	const bounds = [range.sinceMs, range.untilMs]
	return {
		key: JSON.stringify([...identity, ...bounds]),
		staleKey: JSON.stringify(range.kind === 'preset' ? identity : [...identity, ...bounds]),
	}
}


function staleView(runtime: WorkerRuntime, staleKey: string): LedgerView | null {
	let found: LedgerView | null = null
	for (const entry of runtime.viewCache.values()) {
		if (entry.staleKey === staleKey) found = entry.view
	}
	return found
}

/** The view for `query` built from the current generation, or null when it has not been built yet. */
function currentView(runtime: WorkerRuntime, query: ViewQuery, key: string): LedgerView | null {
	const defaults = runtime.defaults
	if (defaults !== null && query.workspacePath === null && !isBoundedTimeRange(query.range)) {
		if (query.name === 'summary') return defaults.summary
		if (query.name === 'tools') return defaults.tools[query.by]
		if (query.name === 'skills') return query.unusedOnly ? defaults.skills.unused : defaults.skills.all
	}
	const hit = runtime.viewCache.get(key)
	return hit !== undefined && hit.generation === runtime.generation ? hit.view : null
}

function rememberView(runtime: WorkerRuntime, key: string, entry: CachedView): void {
	runtime.viewCache.delete(key)
	if (runtime.viewCache.size >= RANGE_VIEW_CACHE_MAX) {
		const oldestKey = runtime.viewCache.keys().next().value
		if (oldestKey !== undefined) runtime.viewCache.delete(oldestKey)
	}
	runtime.viewCache.set(key, entry)
}

/** Builds one view in the sync thread, once per key and tick sent however many requests ask. */
function buildView(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	query: ViewQuery,
	keys: { readonly key: string; readonly staleKey: string },
): Promise<LedgerView | null> {
	// A rolling range is keyed without its bounds: the thread resolves them against the corpus it builds from.
	const buildKey = `${runtime.ticksSent}|${keys.staleKey}`
	const existing = runtime.viewBuilds.get(buildKey)
	if (existing !== undefined) return existing
	const build = callThread(runtime, orca, { type: 'view', query })
		.then(
			({ reply }) => {
				// A tick that loaded a newer corpus while this view was built makes it stale: keep it out of the cache.
				if (!runtime.disposed && reply.view !== null && reply.generation === runtime.generation) {
					rememberView(runtime, viewCacheKeys(reply.query).key, { generation: reply.generation, staleKey: keys.staleKey, view: reply.view })
				}
				return reply.view
			},
			(error: unknown) => {
				const errorName = toErrorName(error)
				// A thread that exited is respawned on the next job, so its exit is not this view's error to remember.
				if (!runtime.disposed && errorName !== 'SyncThreadExit' && buildKey.startsWith(`${runtime.ticksSent}|`)) {
					runtime.viewErrors.set(buildKey, errorName)
				}
				throw error
			},
		)
		.finally(() => runtime.viewBuilds.delete(buildKey))
	runtime.viewBuilds.set(buildKey, build)
	return build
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
	const nowMs = Date.now()
	// Moves only when the data changes or a new local day starts, so a tick that changed nothing keeps every cached view.
	const anchorMs = rangeAnchor(runtime.dataAt, nowMs)
	const range = parseViewRangeParam(raw.range, anchorMs)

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
	const query: ViewQuery = {
		name: input.name,
		by: input.name === 'tools' ? (input.by ?? 'tool') : 'tool',
		unusedOnly: input.name === 'skills' && input.unusedOnly === true,
		range,
		workspacePath: workspaceId === null ? null : (workspace?.path ?? 'missing'),
		nowMs: anchorMs,
	}
	const keys = viewCacheKeys(query)
	const { key } = keys
	const meta = { workspaces: runtime.workspaceOptions, workspaceId, workspaceNotFound, offset, limit }
	let view = currentView(runtime, query, key)
	// A view from an older generation or anchor, shown while the current one is built.
	const stale = () => view ?? staleView(runtime, keys.staleKey)
	let buildErrorName = runtime.viewErrors.get(`${runtime.ticksSent}|${keys.staleKey}`) ?? null

	if (input.refresh === true && !runtime.disposed) {
		runtime.claudeErrorName = null
		runBackgroundClaudeSync(runtime, orca, 'refresh', true)
		return paginateViewResponse({ status: 'syncing', view: stale(), ...meta })
	}

	if (view === null && buildErrorName === null && runtime.dataAt !== null && !runtime.disposed) {
		if (runtime.threadBusy === 0) {
			try {
				view = await buildView(runtime, orca, query, keys)
			} catch (error) {
				buildErrorName = toErrorName(error)
			}
		} else {
			// Never wait on a sync: answer now, build behind it, and tell the panel when the view or its error lands.
			const notify = () => {
				if (!runtime.disposed) orca.panels.post('ledger.changed', { updatedAt: runtime.dataAt ?? Date.now() })
			}
			void buildView(runtime, orca, query, keys).then(
				(built) => {
					if (built !== null) notify()
				},
				notify,
			)
		}
	}

	if (runtime.claudeErrorName !== null && runtime.claudeInFlight === null) {
		return paginateViewResponse({ status: 'error', errorName: runtime.claudeErrorName, view: stale(), ...meta })
	}
	if (buildErrorName !== null) {
		return paginateViewResponse({ status: 'error', errorName: buildErrorName, view: stale(), ...meta })
	}
	if (view !== null) {
		return paginateViewResponse({ status: 'ready', view, ...meta })
	}
	return paginateViewResponse({ status: 'syncing', view: stale(), ...meta })
}

export default function activate(orca: OrcaWorkerApi): void {
	if (activeRuntime) {
		void deactivate()
	}

	const runtime: WorkerRuntime = {
		disposed: false,
		thread: null,
		inProcessSync: false,
		unreadyExits: 0,
		lockReleases: new Set(),
		threadBusy: 0,
		lastSeq: 0,
		generation: 0,
		dataAt: null,
		defaults: null,
		today: null,
		waiting: null,
		lastStatusBar: formatStatusBarPresentation({ synced: false, today: null }),
		lastPushedStatusBar: null,
		statusBarPushSeq: 0,
		planReady: false,
		lastPlan: null,
		planErrorName: null,
		planSeq: 0,
		capOverlay: null,
		planInFlight: new Set(),
		viewCache: new Map(),
		viewBuilds: new Map(),
		viewErrors: new Map(),
		ticksSent: 0,
		probe: null,
		workspacesLoaded: false,
		workspacesLoadedAt: 0,
		workspacesById: new Map(),
		workspaceOptions: [],
		workspacesInFlight: null,
		claudeErrorName: null,
		orcaInFlight: null,
		claudeInFlight: null,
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
		// The probe's facts do not change while the worker runs; answering from the first one keeps ping a measure of this thread's responsiveness.
		orca.panels.handle('ledger.ping', () => {
			const pending = (runtime.probe ??= probe())
			// Keep only a passing probe: a first one that failed, say on a cold-start timeout, runs again next time.
			// A Node too old never passes, so it keeps its first answer instead of spawning a probe thread per ping.
			const forget = () => {
				if (runtime.probe === pending) runtime.probe = null
			}
			void pending.then((result) => {
				if (!result.ok && result.nodeSupported) forget()
			}, forget)
			return pending
		}),
		orca.panels.handle('view', (input) => handleViewRequest(runtime, orca, input)),
		orca.panels.handle('plan', (input) => trackPlanRequest(runtime, handlePlanRequest(runtime, orca, input))),
		...registerSnapshotHandlers(orca, { call: (job) => callThread(runtime, orca, job), busy: () => runtime.threadBusy > 0, disposed: () => runtime.disposed, notify: () => orca.panels.post('ledger.changed', { updatedAt: runtime.dataAt ?? Date.now() }) }),
		registerSpanTextHandler(orca, { call: (job) => callThread(runtime, orca, job), busy: () => runtime.threadBusy > 0, disposed: () => runtime.disposed }),
		// A price edit reloads the corpus too: the Plan windows, the status bar and the views priced it at load time.
		registerPricesHandler(orca, { overridesPath: priceOverridesPath, disposed: () => runtime.disposed, changed: () => runBackgroundClaudeSync(runtime, orca, 'refresh', true), track: (work) => trackPlanRequest(runtime, work) }),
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

	// Stop the running sync at its next check. Terminating the thread instead could leave the cache's write lock held under this live PID.
	runtime.thread?.port.postMessage({ type: 'abort' } satisfies ThreadMessage)

	for (const disposable of runtime.disposables) {
		disposable.dispose()
	}
	runtime.disposables = []

	const pending: Promise<unknown>[] = [...runtime.planInFlight, ...runtime.viewBuilds.values()]
	if (runtime.orcaInFlight !== null) pending.push(runtime.orcaInFlight)
	if (runtime.claudeInFlight !== null) pending.push(runtime.claudeInFlight)
	if (runtime.workspacesInFlight !== null) pending.push(runtime.workspacesInFlight)
	if (pending.length > 0) {
		await Promise.allSettled(pending)
	}
	const thread = runtime.thread
	if (thread !== null) {
		await sendJob(thread, { type: 'close' }).catch(() => undefined)
		await thread.stop()
		runtime.thread = null
	}
	// Also the threads that died earlier: their lock files are gone before the plugin stops.
	await Promise.allSettled([...runtime.lockReleases])
	runtime.defaults = null
	runtime.viewCache.clear()
	runtime.workspacesById.clear()
	runtime.workspaceOptions = []
}
