import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { host } from '@/orca'
import { isoDay, parseFilters, type Filters } from '@/shell/filters'
import { useRoute } from '@/shell/route'
import { Shell } from '@/shell/shell'
import { fixtureSnapshot } from '@/shell/snapshot'

const FILTERS_KEY = 'ui:filters'

export function App() {
	const [filters, setFilters] = useState<Filters | null>(null)
	useEffect(() => {
		let live = true
		host.storage.get(FILTERS_KEY).then(
			(raw) => live && setFilters(parseFilters(raw)),
			() => live && setFilters(parseFilters(null)),
		)
		return () => {
			live = false
		}
	}, [])
	if (filters === null) return null
	return <Ledger initial={filters} />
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
	// The snapshot endpoint (W1-f) replaces this sample.
	const snapshot = useMemo(() => fixtureSnapshot(Date.now()), [])
	const onFilters = useCallback((patch: Partial<Filters>) => setFilters((prev) => ({ ...prev, ...patch })), [])
	const saved = useRef(initial)
	useEffect(() => {
		if (saved.current === filters) return
		saved.current = filters
		void host.storage.set(FILTERS_KEY, filters as never).catch(() => undefined)
	}, [filters])
	return <Shell route={route} filters={filters} today={today} snapshot={snapshot} sample onFilters={onFilters} />
}
