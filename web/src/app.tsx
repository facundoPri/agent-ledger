import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { unsupportedRuntimeMessage } from '../../src/runtime-floor.ts'
import type { RuntimeResponse } from '../../src/plugin/protocol.ts'
import { host } from '@/orca'
import { isoDay, parseFilters, type Filters } from '@/shell/filters'
import { useRoute } from '@/shell/route'
import { Shell } from '@/shell/shell'
import { shellSnapshotFromCore } from '@/shell/snapshot'
import { useCorePart } from '@/shell/use-core'

const FILTERS_KEY = 'ui:filters'

export function App() {
	const [filters, setFilters] = useState<Filters | null>(null)
	const [runtime, setRuntime] = useState<RuntimeResponse | null>(null)
	useEffect(() => {
		let live = true
		host.storage.get(FILTERS_KEY).then(
			(raw) => live && setFilters(parseFilters(raw)),
			() => live && setFilters(parseFilters(null)),
		)
		// A failed answer is not a verdict on the runtime: the ledger's own requests then show what went wrong.
		host.request('runtime', undefined).then(
			(answer) => live && setRuntime(answer),
			() => live && setRuntime({ status: 'supported' }),
		)
		return () => {
			live = false
		}
	}, [])
	if (runtime?.status === 'unsupported_runtime') return <UnsupportedRuntime nodeVersion={runtime.nodeVersion} missing={runtime.missing} />
	if (filters === null || runtime === null) return null
	return <Ledger initial={filters} />
}

export function UnsupportedRuntime({ nodeVersion, missing }: Omit<Extract<RuntimeResponse, { status: 'unsupported_runtime' }>, 'status'>) {
	return (
		<main className="flex min-h-screen items-center justify-center p-6">
			<div className="max-w-md space-y-2">
				<h1 className="text-base font-semibold">Update Orca to use Agent Ledger</h1>
				<p className="text-sm text-muted-foreground">{unsupportedRuntimeMessage(nodeVersion, missing)}</p>
			</div>
		</main>
	)
}

function Ledger({ initial }: { initial: Filters }) {
	const route = useRoute()
	// A panel left open past midnight moves "This month" and "Last 7 days" with the clock.
	const [today, setToday] = useState(() => isoDay(new Date()))
	useEffect(() => {
		const tick = () => setToday(isoDay(new Date()))
		const timer = setInterval(tick, 60_000)
		document.addEventListener('visibilitychange', tick)
		return () => {
			clearInterval(timer)
			document.removeEventListener('visibilitychange', tick)
		}
	}, [])
	const [filters, setFilters] = useState(initial)
	const core = useCorePart()
	const snapshot = useMemo(() => (core.kind === 'ready' ? shellSnapshotFromCore(core.core) : null), [core])
	const onFilters = useCallback((patch: Partial<Filters>) => setFilters((prev) => ({ ...prev, ...patch })), [])
	const saved = useRef(initial)
	useEffect(() => {
		if (saved.current === filters) return
		saved.current = filters
		void host.storage.set(FILTERS_KEY, filters as never).catch(() => undefined)
	}, [filters])
	if (snapshot === null || core.kind !== 'ready') {
		return <p className="p-4 text-sm text-muted-foreground">{core.kind === 'error' ? `The ledger could not be read (${core.errorName}).` : 'Reading the ledger…'}</p>
	}
	return <Shell route={route} filters={filters} today={today} snapshot={snapshot} core={core.core} onFilters={onFilters} />
}
