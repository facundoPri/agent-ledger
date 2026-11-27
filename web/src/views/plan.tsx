import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import { mountPlan, type PlanMount, type PlanProvider } from './plan-mount'

export interface PlanHandle {
	refresh(): void
}

export const PlanPanel = forwardRef<PlanHandle, { provider: PlanProvider }>(function PlanPanel({ provider }, ref) {
	const root = useRef<HTMLDivElement>(null)
	const live = useRef<HTMLDivElement>(null)
	const mount = useRef<PlanMount | null>(null)

	useEffect(() => {
		const m = mountPlan(root.current!, live.current!, provider)
		mount.current = m
		return () => {
			m.dispose()
			mount.current = null
		}
		// The mount reads `provider` once; later changes go through setProvider below.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [])

	useEffect(() => mount.current?.setProvider(provider), [provider])
	useImperativeHandle(ref, () => ({ refresh: () => mount.current?.refresh() }), [])

	return (
		<>
			<div ref={root} className="plan-root min-w-0" />
			<div ref={live} className="sr-only" aria-live="polite" />
		</>
	)
})
