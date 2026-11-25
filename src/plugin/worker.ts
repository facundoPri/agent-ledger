import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { probe } from '../runtime.ts'
import { syncOrca, type OrcaSyncResult, type SyncOrcaOptions } from '../sync.ts'
import { LEDGER_SUMMARY_COMMAND } from './protocol.ts'

export const ORCA_SYNC_INTERVAL_MS = 10 * 60 * 1000

const SUMMARY_PLACEHOLDER = 'Agent Ledger: ready (no data synced yet)'

interface WorkerRuntime {
	disposed: boolean
	lastSync: OrcaSyncResult | null
	inFlight: Promise<void> | null
	initialTimer: ReturnType<typeof setTimeout> | null
	intervalTimer: ReturnType<typeof setInterval> | null
	disposables: Disposable[]
}

let activeRuntime: WorkerRuntime | null = null

function toErrorName(error: unknown): string {
	if (error instanceof Error && error.name.length > 0) {
		return error.name
	}
	return 'Error'
}

function formatWorkerSummary(result: OrcaSyncResult | null): string {
	if (!result) return SUMMARY_PLACEHOLDER
	return `Agent Ledger: ${result.stats.dispatches} Orca dispatches (${result.stats.dispatchesJoined} joined)`
}

function runBackgroundSync(
	runtime: WorkerRuntime,
	orca: OrcaWorkerApi,
	syncOptions?: SyncOrcaOptions,
): void {
	if (runtime.disposed || runtime.inFlight !== null) return

	const execute = async (): Promise<void> => {
		try {
			const result = await syncOrca(syncOptions)
			if (runtime.disposed) return
			runtime.lastSync = result
			orca.log(
				`orca journal synced: ${result.appended} appended, ${result.stats.dispatches} dispatches (${result.stats.dispatchesJoined} joined)`,
			)
		} catch (error) {
			if (runtime.disposed) return
			orca.log(`orca journal sync failed (${toErrorName(error)})`)
		} finally {
			if (runtime.inFlight === job) {
				runtime.inFlight = null
			}
		}
	}

	const job = execute()
	runtime.inFlight = job
}

export default function activate(orca: OrcaWorkerApi): void {
	if (activeRuntime) {
		void deactivate()
	}

	const runtime: WorkerRuntime = {
		disposed: false,
		lastSync: null,
		inFlight: null,
		initialTimer: null,
		intervalTimer: null,
		disposables: [],
	}
	activeRuntime = runtime

	runtime.disposables = [
		orca.panels.handle('ledger.ping', () => probe()),
		orca.commands.register(LEDGER_SUMMARY_COMMAND, () => formatWorkerSummary(runtime.lastSync)),
	]

	runtime.initialTimer = setTimeout(() => {
		runtime.initialTimer = null
		runBackgroundSync(runtime, orca)
	}, 0)
	runtime.initialTimer.unref?.()

	runtime.intervalTimer = setInterval(() => {
		runBackgroundSync(runtime, orca)
	}, ORCA_SYNC_INTERVAL_MS)
	runtime.intervalTimer.unref?.()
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
	if (runtime.intervalTimer !== null) {
		clearInterval(runtime.intervalTimer)
		runtime.intervalTimer = null
	}

	for (const disposable of runtime.disposables) {
		disposable.dispose()
	}
	runtime.disposables = []

	if (runtime.inFlight !== null) {
		await runtime.inFlight
	}
}
