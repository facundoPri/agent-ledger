import { useEffect, useState } from 'react'
import type { PlanData } from '../../../../src/plan-cli.ts'
import { host, type PanelHost } from '@/orca'

/** The `plan` answer as Limits reads it. `error` keeps the last plan held, so a failed reload never blanks the meters. */
export type PlanState =
	| { readonly kind: 'loading' }
	| { readonly kind: 'ready'; readonly plan: PlanData; readonly timeZone: string; readonly errorName: string | null }
	| { readonly kind: 'error'; readonly errorName: string }

/**
 * Asks for `plan` now and again on `plan.changed` and `ledger.changed`. A reply older than the last one asked for is
 * dropped; `syncing` with no plan keeps what is held. Returns the stop.
 */
export function watchPlan(source: Pick<PanelHost, 'request' | 'on'>, onState: (state: PlanState) => void): () => void {
	let live = true
	let asked = 0
	let held: { plan: PlanData; timeZone: string } | null = null
	const fail = (errorName: string) => onState(held === null ? { kind: 'error', errorName } : { kind: 'ready', ...held, errorName })
	const load = async () => {
		const ask = ++asked
		try {
			const answer = await source.request('plan', {})
			if (!live || ask !== asked) return
			if (answer.plan !== null) {
				held = { plan: answer.plan, timeZone: answer.timeZone }
				onState({ kind: 'ready', ...held, errorName: answer.status === 'error' ? answer.errorName : null })
			} else if (answer.status === 'error') fail(answer.errorName)
		} catch (error) {
			if (live && ask === asked) fail(error instanceof Error ? error.name : 'Error')
		}
	}
	void load()
	const plan = source.on('plan.changed', () => void load())
	const ledger = source.on('ledger.changed', () => void load())
	return () => {
		live = false
		plan.dispose()
		ledger.dispose()
	}
}

export function usePlan(): PlanState {
	const [state, setState] = useState<PlanState>({ kind: 'loading' })
	useEffect(() => watchPlan(host, setState), [])
	return state
}
