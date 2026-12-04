import { useCallback, useEffect, useRef, useState } from 'react'
import type { BudgetCap } from '../../../../src/engine/budget.ts'
import { host } from '@/orca'
import { budgetCap } from '../plan/model'
import { watchPlan } from '../plan/use-plan'

export type CapState = { readonly kind: 'loading' } | { readonly kind: 'error'; readonly errorName: string } | { readonly kind: 'ready'; readonly cap: BudgetCap | null }

export type CapSave = { readonly ok: true } | { readonly ok: false; readonly message: string }

/**
 * The saved cap, read from the same `plan` answer the Plan screen reads. A save is a `plan` request with `cap`, so the
 * worker writes the one `budget.cap` the CLI writes; its answer is the new plan, so the form and Plan agree at once.
 */
export function useCap(): { state: CapState; save: (cap: BudgetCap | null) => Promise<CapSave> } {
	const [state, setState] = useState<CapState>({ kind: 'loading' })
	const live = useRef(true)
	useEffect(() => {
		live.current = true
		const stop = watchPlan(host, (plan) => setState(plan.kind === 'ready' ? { kind: 'ready', cap: budgetCap(plan.plan.budget) } : plan.kind === 'error' ? plan : { kind: 'loading' }))
		return () => {
			live.current = false
			stop()
		}
	}, [])

	const save = useCallback(async (cap: BudgetCap | null): Promise<CapSave> => {
		try {
			await host.request('plan', { cap })
			if (live.current) setState({ kind: 'ready', cap })
			return { ok: true }
		} catch (error) {
			return { ok: false, message: error instanceof Error && error.message !== '' ? error.message : 'Not saved' }
		}
	}, [])
	return { state, save }
}
