import { useEffect, useState } from 'react'
import type { PlanData } from '../../../../src/plan-cli.ts'
import { host, type PanelHost } from '@/orca'

/** A reset lands a moment after its clock time; asking right then could still see the old window. */
const RESET_SLACK_MS = 5_000
/** setTimeout's ceiling (about 24.8 days); a weekly reset is always under it. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** The `plan` answer as Limits reads it. `error` keeps the last plan held, so a failed reload never blanks the meters. */
export type PlanState =
	| { readonly kind: 'loading' }
	| { readonly kind: 'ready'; readonly plan: PlanData; readonly timeZone: string; readonly errorName: string | null }
	| { readonly kind: 'error'; readonly errorName: string }

/**
 * Asks for `plan` now, again on `plan.changed` and `ledger.changed`, and again just after the next window reset: past
 * it the held answer describes a window that is over, and only the worker knows whether a new one opened. A reply older
 * than the last one asked for is dropped; `syncing` with no plan keeps what is held. Returns the stop.
 */
export function watchPlan(source: Pick<PanelHost, 'request' | 'on'>, onState: (state: PlanState) => void, now: () => number = Date.now): () => void {
	let live = true
	let asked = 0
	let held: { plan: PlanData; timeZone: string } | null = null
	let atReset: ReturnType<typeof setTimeout> | undefined
	const reloadAfterReset = (plan: PlanData) => {
		clearTimeout(atReset)
		const t = now()
		const next = Math.min(...[plan.claude, plan.codex].flatMap((v) => (v === null ? [] : [v.fiveHour.resetsAt, v.weekly.resetsAt])).filter((r): r is number => r !== null && r > t))
		if (Number.isFinite(next)) atReset = setTimeout(() => void load(), Math.min(next - t + RESET_SLACK_MS, MAX_TIMER_MS))
	}
	const fail = (errorName: string) => onState(held === null ? { kind: 'error', errorName } : { kind: 'ready', ...held, errorName })
	const load = async () => {
		const ask = ++asked
		try {
			const answer = await source.request('plan', {})
			if (!live || ask !== asked) return
			if (answer.plan !== null) {
				held = { plan: answer.plan, timeZone: answer.timeZone }
				reloadAfterReset(answer.plan)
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
		clearTimeout(atReset)
		plan.dispose()
		ledger.dispose()
	}
}

export function usePlan(): PlanState {
	const [state, setState] = useState<PlanState>({ kind: 'loading' })
	useEffect(() => watchPlan(host, setState), [])
	return state
}
