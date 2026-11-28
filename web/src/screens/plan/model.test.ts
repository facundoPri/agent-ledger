import { describe, expect, test } from 'vitest'
import type { WindowBurndown } from '../../../../src/engine/plan.ts'
import type { IsoDay } from '@/shell/filters'
import { planFixture } from './fixtures'
import { topSessions } from './where'
import { allocate, allocatedText, tokensByModel, aggOf, burndownOf, coreRows, gaugeOf, heatCells, hourRows, limitsOf, monthOf, spendingSubscriptions, usageTotals, type UsageRow } from './model'
import { HOUR_MS } from './time'

const MIN = 60_000
const NOW = Date.UTC(2026, 10, 26, 15)

function windowOf(overrides: Partial<WindowBurndown> = {}): WindowBurndown {
	return {
		windowMinutes: 300,
		status: 'on_track',
		startsAt: NOW - 2 * HOUR_MS,
		resetsAt: NOW + 3 * HOUR_MS,
		resetKnown: true,
		current: { at: NOW, usedPercent: 40, basis: 'estimated' },
		lastSampleAt: NOW - 20 * MIN,
		points: [
			{ at: NOW - 2 * HOUR_MS, usedPercent: 0, basis: 'exact' },
			{ at: NOW - 20 * MIN, usedPercent: 35, basis: 'exact' },
			{ at: NOW, usedPercent: 40, basis: 'estimated' },
		],
		pace: { currentPctPerHour: 10, averagePctPerHour: 20, sustainablePctPerHour: 20, currentUsdPerHour: 45, averageUsdPerHour: 90 },
		exhaustsAt: null,
		projectedAtResetPercent: 70,
		averageExhaustsAt: null,
		averageProjectedAtResetPercent: null,
		pctPerUsd: 0.22,
		...overrides,
	}
}

const row = (day: string, sub: string, usd: number | null, tokens = 1000): UsageRow => ({ day: day as IsoDay, harness: 'claude', subscription: sub, model: 'claude-opus-5-5', repo: null, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, usd, unpriced: usd === null ? 1 : 0 })

describe('burndown', () => {
	test('the projection runs from now at the current pace and stops at 0% left or the reset', () => {
		const out = burndownOf(windowOf({ status: 'runs_out', pace: { ...windowOf().pace, currentPctPerHour: 30 }, exhaustsAt: NOW + 2 * HOUR_MS }), NOW)!
		expect(out.projection.at(-1)).toEqual({ x: NOW + 2 * HOUR_MS, y: 0 })
		expect(burndownOf(windowOf(), NOW)!.projection.at(-1)).toEqual({ x: NOW + 3 * HOUR_MS, y: 30 })
		expect(burndownOf(windowOf({ status: 'warming_up', pace: { ...windowOf().pace, currentPctPerHour: null } }), NOW)!.projection).toHaveLength(0)
		expect(burndownOf(windowOf({ current: null }), NOW)).toBeNull()
	})

	test('estimated readings get their own dotted stretch; exact ones do not', () => {
		const est = burndownOf(windowOf(), NOW)!
		expect(est.estimated).toEqual([
			{ x: NOW - 20 * MIN, y: 65 },
			{ x: NOW, y: 60 },
		])
		expect(burndownOf(windowOf({ current: { at: NOW, usedPercent: 40, basis: 'exact' } }), NOW)!.estimated).toHaveLength(0)
	})

	test('the gap to the even pace is in points left: positive is ahead', () => {
		const b = burndownOf(windowOf(), NOW)!
		expect(b.evenLeft).toBe(60)
		expect(b.ahead).toBe(0)
		expect(burndownOf(windowOf({ current: { at: NOW, usedPercent: 20, basis: 'exact' } }), NOW)!.ahead).toBe(20)
	})
})

describe('gauges', () => {
	test('outcome by status: used up, runs out, at reset, or idle', () => {
		expect(gaugeOf(windowOf({ status: 'exhausted', current: { at: NOW, usedPercent: 100, basis: 'exact' } }), false, NOW).outcome).toEqual({ kind: 'used-up', resetsAt: NOW + 3 * HOUR_MS })
		const out = gaugeOf(windowOf({ status: 'runs_out', exhaustsAt: NOW + HOUR_MS }), false, NOW)
		expect(out.outcome).toEqual({ kind: 'runs-out', at: NOW + HOUR_MS })
		expect(out.tone).toBe('warn')
		expect(gaugeOf(windowOf(), false, NOW).outcome).toEqual({ kind: 'at-reset', percent: 70 })
		expect(gaugeOf(windowOf({ status: 'idle', current: null, startsAt: null, resetsAt: null }), false, NOW).idle).toBe(true)
	})

	test('the measured part ends at the last exact reading; a stale account hatches the whole meter', () => {
		const g = gaugeOf(windowOf(), false, NOW)
		expect([g.used, g.measured, g.estimated]).toEqual([40, 35, true])
		expect(gaugeOf(windowOf(), true, NOW).measured).toBe(0)
		expect(gaugeOf(windowOf({ current: { at: NOW, usedPercent: 40, basis: 'exact' } }), false, NOW).estimated).toBe(false)
	})
})

describe('limits', () => {
	test('one row per active subscription of the chosen harnesses; idle ones listed apart', () => {
		const f = planFixture(NOW, 'full')
		const rows = coreRows(f.core)
		const today = '2026-11-26' as IsoDay
		const all = limitsOf(f.plan, rows, new Set(['claude', 'codex', 'opencode']), spendingSubscriptions(f.core), today, NOW)
		expect(all.rows.map((r) => r.kind)).toEqual(['windows', 'windows', 'monthly'])
		expect(all.idle.map((s) => s.harness)).toEqual(['opencode'])
		const codex = limitsOf(f.plan, rows, new Set(['codex']), spendingSubscriptions(f.core), today, NOW)
		expect(codex.rows.map((r) => r.sub.harness)).toEqual(['codex'])
	})

	test('a polled Claude reading over 20 minutes old is stale; Codex readings never are', () => {
		const f = planFixture(NOW, 'full')
		const l = limitsOf(f.plan, coreRows(f.core), new Set(['claude', 'codex']), spendingSubscriptions(f.core), '2026-11-26' as IsoDay, NOW)
		const claude = l.rows.find((r) => r.sub.harness === 'claude' && r.kind === 'windows')!
		const codex = l.rows.find((r) => r.sub.harness === 'codex')!
		expect(claude.kind === 'windows' && claude.reading).toMatchObject({ source: 'claude_json', stale: true })
		expect(codex.kind === 'windows' && codex.reading).toMatchObject({ source: 'codex', stale: false })
		const fresh = planFixture(NOW, 'statusline')
		const s = limitsOf(fresh.plan, coreRows(fresh.core), new Set(['claude']), spendingSubscriptions(fresh.core), '2026-11-26' as IsoDay, NOW)
		expect(s.rows[0]!.kind === 'windows' && s.rows[0]!.reading).toMatchObject({ source: 'statusline', stale: false })
	})

	test('a month: spend of its own subscription, the 7-day pace to month end, and the day the cap runs out', () => {
		const rows = [row('2026-11-01', 'team', 100), ...Array.from({ length: 7 }, (_, i) => row(`2026-11-${20 + i}`, 'team', 70)), row('2026-11-25', 'other', 999)]
		const m = monthOf(rows, 'team', 800, '2026-11-26' as IsoDay)
		expect(m.spent.usd).toBe(590)
		expect(m.cadenceUsd).toBe(70)
		expect(m.projectedUsd).toBe(590 + 70 * 4)
		expect(m.outDay).toBe(29)
		expect(m.cumulative).toHaveLength(26)
		expect(monthOf(rows, 'team', 2000, '2026-11-26' as IsoDay).outDay).toBeNull()
	})
})

describe('by model in a window', () => {
	test('shares follow tokens, never show decimals, and a sliver reads <1%', () => {
		const split = allocate(new Map([['a', 750], ['b', 245], ['c', 5]]), 40)
		expect(split.map((s) => [s.model, allocatedText(s.percent)])).toEqual([
			['a', '~30%'],
			['b', '~10%'],
			['c', '<1%'],
		])
		expect(allocate(new Map(), 40)).toEqual([])
	})

	test('hourly rows match a window by their UTC hour start: an hour counts when it overlaps the window', () => {
		expect(hourRows(planFixture(NOW, 'full').hourly).every((h) => h.at % HOUR_MS === 0)).toBe(true)
		const from = NOW - 2 * HOUR_MS + 30 * MIN
		const to = NOW
		const at = (ms: number, model: string) => ({ ...row('2026-11-26', 's', 1, 100), model, at: ms })
		const rows = [at(from - 90 * MIN, 'before'), at(from - 30 * MIN, 'straddles'), at(NOW - HOUR_MS, 'inside'), at(to, 'at-end'), { ...at(NOW - HOUR_MS, 'other-sub'), subscription: 'x' }]
		expect([...tokensByModel(rows, 's', from, to).keys()]).toEqual(['straddles', 'inside'])
	})
})

describe('usage', () => {
	const filter = (from: string, to: string) => ({ range: { from: from as IsoDay, to: to as IsoDay }, harnesses: new Set(['claude']), repo: { kind: 'all' as const } })

	test('a row with any unpriced request counts as no price: tokens, never $0', () => {
		const rows = [row('2026-11-02', 's', 10), row('2026-11-03', 's', null, 500)]
		const t = usageTotals(rows, filter('2026-11-01', '2026-11-26'), 'usd', '2026-11-26' as IsoDay)
		expect(t.total.usd).toBe(10)
		expect(t.total.unpricedTokens).toBe(500)
	})

	test('change against the previous period of the same length; month-end figure only for this month', () => {
		const rows = [row('2026-10-10', 's', 50), row('2026-11-10', 's', 100), ...Array.from({ length: 7 }, (_, i) => row(`2026-11-${20 + i}`, 's', 10))]
		const t = usageTotals(rows, filter('2026-11-01', '2026-11-26'), 'usd', '2026-11-26' as IsoDay)
		expect(t.delta).toBeCloseTo(170 / 50 - 1)
		expect(t.projection).toEqual({ value: 170 + 10 * 4, perDay: 10, monthEnd: '2026-11-30' })
		expect(usageTotals(rows, filter('2026-11-05', '2026-11-26'), 'usd', '2026-11-26' as IsoDay).projection).toBeNull()
	})

	test('decoding a core row with some unpriced requests keeps its dollars and the unpriced share of its requests', () => {
		const core = planFixture(NOW, 'full').core
		const i = core.daily.usd.findIndex((u) => u !== null && u > 0)
		const daily = { ...core.daily, requests: core.daily.requests.map((r, j) => (j === i ? 4 : r)), unpriced: core.daily.unpriced.map((u, j) => (j === i ? 1 : u)) }
		const r = coreRows({ ...core, daily })[i]!
		expect(r.usd).toBe(core.daily.usd[i])
		expect(r.unpriced).toBe(0.25)
	})

	test('a row with some unpriced requests keeps its priced dollars and marks the rest as no price', () => {
		const mixed: UsageRow = { ...row('2026-11-02', 's', 40, 1000), unpriced: 0.25 }
		const a = aggOf([mixed])
		expect(a.usd).toBe(40)
		expect(a.unpricedTokens).toBe(250)
	})

	test('the heatmap skips unpriced rows in dollars and counts them in tokens', () => {
		const at = new Date(2026, 10, 23, 14).getTime()
		const hours = [{ ...row('2026-11-23', 's', null, 800), at }]
		const f = filter('2026-11-01', '2026-11-26')
		expect(heatCells(hours, f, 'usd').flat().reduce((a, b) => a + b, 0)).toBe(0)
		expect(heatCells(hours, f, 'tokens')[0]![14]).toBe(800)
	})
})

describe('where it went', () => {
	test('in dollars, sessions with no price are left out rather than shown as $0', () => {
		const f = planFixture(NOW, 'full')
		const filter = (h: string) => ({ range: { from: '2026-11-01' as IsoDay, to: '2026-11-26' as IsoDay }, harnesses: new Set([h]), repo: { kind: 'all' as const } })
		expect(topSessions(f.sessions, filter('codex'), 'tokens', 3).length).toBeGreaterThan(0)
		expect(topSessions(f.sessions, filter('codex'), 'usd', 3)).toEqual([])
	})
})
