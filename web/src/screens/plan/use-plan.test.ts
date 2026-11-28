import { describe, expect, test, vi } from 'vitest'
import type { PlanResponse } from '../../../../src/plugin/protocol.ts'
import { planFixture } from './fixtures'
import { watchPlan, type PlanState } from './use-plan'

vi.mock('@/orca', () => ({ host: {} }))

const plan = planFixture(Date.UTC(2026, 10, 26, 15)).plan

function source() {
	const pending: ((r: PlanResponse) => void)[] = []
	const handlers = new Map<string, () => void>()
	return {
		pending,
		fire: (event: string) => handlers.get(event)?.(),
		request: () => new Promise<PlanResponse>((resolve) => pending.push(resolve)) as never,
		on: (event: string, handler: () => void) => {
			handlers.set(event, handler)
			return { dispose: () => handlers.delete(event) }
		},
	}
}

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('watchPlan', () => {
	test('an older reply that lands after a newer one is dropped', async () => {
		const s = source()
		const states: PlanState[] = []
		watchPlan(s as never, (st) => states.push(st))
		s.fire('ledger.changed')
		const newer = { ...plan, subscriptions: [] }
		s.pending[1]!({ status: 'ready', plan: newer, timeZone: 'UTC' })
		await tick()
		s.pending[0]!({ status: 'ready', plan, timeZone: 'UTC' })
		await tick()
		expect(states).toHaveLength(1)
		expect(states[0]!.kind === 'ready' && states[0]!.plan).toBe(newer)
	})

	test('an error keeps the plan held and names the error; syncing with no plan changes nothing', async () => {
		const s = source()
		const states: PlanState[] = []
		watchPlan(s as never, (st) => states.push(st))
		s.pending[0]!({ status: 'ready', plan, timeZone: 'UTC' })
		await tick()
		s.fire('plan.changed')
		s.pending[1]!({ status: 'syncing', plan: null, timeZone: 'UTC' })
		await tick()
		s.fire('plan.changed')
		s.pending[2]!({ status: 'error', errorName: 'Boom', plan: null, timeZone: 'UTC' })
		await tick()
		expect(states.map((st) => (st.kind === 'ready' ? [st.plan === plan, st.errorName] : st.kind))).toEqual([
			[true, null],
			[true, 'Boom'],
		])
	})

	test('with nothing held an error reads as an error', async () => {
		const s = source()
		const states: PlanState[] = []
		watchPlan(s as never, (st) => states.push(st))
		s.pending[0]!({ status: 'error', errorName: 'Boom', plan: null, timeZone: 'UTC' })
		await tick()
		expect(states).toEqual([{ kind: 'error', errorName: 'Boom' }])
	})
})

describe('watchPlan after a reset', () => {
	test('asks again just after the next window reset, so a window that is over is not shown as current', async () => {
		vi.useFakeTimers()
		try {
			const t = Date.UTC(2026, 10, 26, 15)
			const reset = t + 30 * 60_000
			const window = { ...plan.codex!.fiveHour, resetsAt: reset }
			const withReset = { ...plan, claude: null, codex: { ...plan.codex!, fiveHour: window, weekly: { ...window, resetsAt: t + 3 * 86_400_000 } } }
			const s = source()
			const stop = watchPlan(s as never, () => {}, () => t)
			s.pending[0]!({ status: 'ready', plan: withReset, timeZone: 'UTC' })
			await vi.advanceTimersByTimeAsync(0)
			await vi.advanceTimersByTimeAsync(reset - t - 1)
			expect(s.pending).toHaveLength(1)
			await vi.advanceTimersByTimeAsync(10_000)
			expect(s.pending).toHaveLength(2)
			stop()
		} finally {
			vi.useRealTimers()
		}
	})
})
