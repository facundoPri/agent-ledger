import { describe, expect, test } from 'vitest'
import { coreRows, hourRows } from '@/screens/plan/model'
import { planFixture } from '@/screens/plan/fixtures'
import { isoDay, NO_WINDOWS, resolveRange } from './filters'
import { openWindows, windowCore } from './windows'

const NOW = Date.UTC(2026, 10, 26, 15)
const HOUR = 3_600_000

describe('open windows', () => {
	test('a plan with both windows open offers both, from its own window bounds', () => {
		const f = planFixture(NOW, 'statusline')
		const w = openWindows(f.plan, null, NOW)
		expect(w['weekly-window']).toEqual({ fromMs: f.plan.claude!.weekly.startsAt, toMs: f.plan.claude!.weekly.resetsAt })
		expect(w['five-hour-window']).toEqual({ fromMs: f.plan.claude!.fiveHour.startsAt, toMs: f.plan.claude!.fiveHour.resetsAt })
	})

	test('Codex stands in when Claude is not chosen; no plan answer or no windows plan offers none', () => {
		const f = planFixture(NOW, 'statusline')
		expect(openWindows(f.plan, ['codex'], NOW)['weekly-window']).toEqual({ fromMs: f.plan.codex!.weekly.startsAt, toMs: f.plan.codex!.weekly.resetsAt })
		expect(openWindows(f.plan, ['opencode'], NOW)).toEqual(NO_WINDOWS)
		expect(openWindows(null, null, NOW)).toEqual(NO_WINDOWS)
	})

	test('a plan read only in its weekly window offers no 5 h preset, as it shows no 5 h meter', () => {
		const f = planFixture(NOW, 'weekly-only')
		const w = openWindows(f.plan, ['claude'], NOW)
		expect(w['five-hour-window']).toBeNull()
		expect(w['weekly-window']).not.toBeNull()
	})
})

describe('window core', () => {
	const f = planFixture(NOW, 'statusline')
	const today = isoDay(new Date(NOW))
	const fromMs = NOW - 30 * HOUR
	const range = resolveRange({ kind: 'preset', preset: 'weekly-window' }, today, { 'five-hour-window': null, 'weekly-window': { fromMs, toMs: NOW + 100 * HOUR } })

	test('holds exactly the hourly rows inside the window, with the same totals', () => {
		const cut = windowCore(f.core, f.hourly, range)
		const inside = hourRows(f.hourly).filter((r) => r.at + HOUR > fromMs)
		const sum = (rows: readonly { usd: number | null; tokens?: number }[]) => rows.reduce((s, r) => s + (r.usd ?? 0), 0)
		expect(sum(coreRows(cut))).toBeCloseTo(sum(inside))
		expect(coreRows(cut).every((r) => r.day >= range.from!)).toBe(true)
		expect(cut.version).not.toBe(f.core.version)
	})

	test('keeps core dimension lists as a prefix, so model colors and spending subscriptions do not move', () => {
		const cut = windowCore(f.core, f.hourly, range)
		expect(cut.dims.model.slice(0, f.core.dims.model.length)).toEqual(f.core.dims.model)
		expect(cut.dims.subscription.slice(0, f.core.dims.subscription.length)).toEqual(f.core.dims.subscription)
		expect(cut.subscriptions).toBe(f.core.subscriptions)
	})

	test('a range without a window is core itself', () => {
		expect(windowCore(f.core, f.hourly, resolveRange({ kind: 'preset', preset: '7d' }, today))).toBe(f.core)
	})
})
