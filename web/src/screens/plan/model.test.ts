import { describe, expect, test } from 'vitest'
import type { WindowBurndown } from '../../../../src/engine/plan.ts'
import type { IsoDay } from '@/shell/filters'
import { planFixture } from './fixtures'
import { topSessions } from './where'
import { allocate, allocatedText, tokensByModel, aggOf, burndownOf, coreRows, gaugeOf, heatCells, hourCells, hourRows, limitsOf, modelCapGauges, periodOf, spendingSubscriptions, usageTotals, type UsageRow } from './model'
import { ratePer1M, rateChange } from '@/shell/rate'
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
		spentUsd: 180,
		reading: { usedPercent: 35, at: NOW - 10 * MIN, source: 'statusline' },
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
	const reading = (g: ReturnType<typeof gaugeOf>) => {
		if (g.kind !== 'reading') throw new Error(`expected a reading gauge, got ${g.kind}`)
		return g
	}
	test('outcome by status: used up, runs out, at reset, or idle', () => {
		expect(reading(gaugeOf(windowOf({ status: 'exhausted', current: { at: NOW, usedPercent: 100, basis: 'exact' }, reading: { usedPercent: 100, at: NOW, source: 'statusline' } }), NOW)).outcome).toEqual({ kind: 'used-up', resetsAt: NOW + 3 * HOUR_MS })
		const out = reading(gaugeOf(windowOf({ status: 'runs_out', exhaustsAt: NOW + HOUR_MS }), NOW))
		expect(out.outcome).toEqual({ kind: 'runs-out', at: NOW + HOUR_MS })
		expect(out.tone).toBe('warn')
		expect(reading(gaugeOf(windowOf(), NOW)).outcome).toEqual({ kind: 'at-reset', percent: 70 })
		expect(gaugeOf(windowOf({ status: 'idle', current: null, startsAt: null, resetsAt: null }), NOW).kind).toBe('idle')
	})

	test('a gauge shows the reading itself, never the estimate', () => {
		expect(reading(gaugeOf(windowOf(), NOW)).used).toBe(35)
	})

	test('with no reading that holds, a gauge has no percent: only the spend in the window and its reset', () => {
		const g = gaugeOf(windowOf({ reading: null }), NOW)
		expect(g).toMatchObject({ kind: 'none', resetsAt: NOW + 3 * HOUR_MS, spentUsd: 180 })
		expect('used' in g).toBe(false)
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

	test('a plan whose readings name only the weekly window gets one gauge; with no reading at all, both stay', () => {
		const today = '2026-11-26' as IsoDay
		const rowOf = (f: ReturnType<typeof planFixture>) => limitsOf(f.plan, coreRows(f.core), new Set(['claude']), spendingSubscriptions(f.core), today, NOW).rows.find((r) => r.kind === 'windows')!
		const weekly = rowOf(planFixture(NOW, 'weekly-only'))
		expect(weekly.kind === 'windows' && { fiveHour: weekly.fiveHour, gauges: weekly.gauges.map((g) => g.minutes) }).toEqual({ fiveHour: false, gauges: [10080] })
		const f = planFixture(NOW, 'statusline')
		const unread = rowOf({ ...f, plan: { ...f.plan, subscriptions: f.plan.subscriptions.map((s) => ({ ...s, windows: [] })) } })
		expect(unread.kind === 'windows' && unread.gauges.map((g) => g.minutes)).toEqual([300, 10080])
	})

	test('a 40-minute-old Claude app reading gives gauges with no percent; fresh Codex and statusline readings give percents', () => {
		const kinds = (scenario: 'full' | 'statusline', harness: string) => {
			const f = planFixture(NOW, scenario)
			const l = limitsOf(f.plan, coreRows(f.core), new Set(['claude', 'codex']), spendingSubscriptions(f.core), '2026-11-26' as IsoDay, NOW)
			const r = l.rows.find((x) => x.sub.harness === harness && x.kind === 'windows')!
			return r.kind === 'windows' ? { source: r.reading.source, gauges: r.gauges.map((g) => g.kind) } : null
		}
		expect(kinds('full', 'claude')).toEqual({ source: 'claude_json', gauges: ['none', 'none'] })
		expect(kinds('full', 'codex')).toEqual({ source: 'codex', gauges: ['reading', 'reading'] })
		expect(kinds('statusline', 'claude')).toEqual({ source: 'statusline', gauges: ['reading', 'reading'] })
	})

	test('a month: spend of its own subscription, the 7-day pace to the reset, and the day the cap runs out', () => {
		const rows = [row('2026-11-01', 'team', 100), ...Array.from({ length: 7 }, (_, i) => row(`2026-11-${20 + i}`, 'team', 70)), row('2026-11-25', 'other', 999)]
		const m = periodOf(rows, 'team', { unit: 'usd', amount: 800, resetDay: 1 }, '2026-11-26' as IsoDay)
		expect(m.spent.usd).toBe(590)
		expect(m.perDay).toBe(70)
		expect(m.projected).toBe(590 + 70 * 4)
		expect(m.outOn).toBe('2026-11-29')
		expect(m.resetsOn).toBe('2026-12-01')
		expect(m.cumulative).toHaveLength(26)
		expect(periodOf(rows, 'team', { unit: 'usd', amount: 2000, resetDay: 1 }, '2026-11-26' as IsoDay).outOn).toBeNull()
	})

	test('a token cap counts every token kind from its reset day, and the last day of a short month stands for a later reset day', () => {
		const rows = [row('2026-11-14', 'team', 5, 900), row('2026-11-15', 'team', 5, 100), ...Array.from({ length: 7 }, (_, i) => row(`2026-11-${20 + i}`, 'team', null, 70))]
		const m = periodOf(rows, 'team', { unit: 'tokens', amount: 1000, resetDay: 15 }, '2026-11-26' as IsoDay)
		expect([m.unit, m.start, m.resetsOn, m.day, m.daysInPeriod]).toEqual(['tokens', '2026-11-15', '2026-12-15', 12, 30])
		expect(m.used).toBe(100 + 7 * 70)
		expect(m.perDay).toBe(70)
		expect(m.projected).toBe(590 + 70 * 18)
		expect(m.outOn).toBe('2026-12-02')
		expect(m.cumulative.at(-1)).toBe(m.used)
		const short = periodOf(rows, 'team', { unit: 'tokens', amount: 1000, resetDay: 31 }, '2026-11-26' as IsoDay)
		expect([short.start, short.resetsOn]).toEqual(['2026-10-31', '2026-11-30'])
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

	describe('rate per 1M', () => {
		const tok = (r: Partial<UsageRow> & Pick<UsageRow, 'day'>): UsageRow => ({ harness: 'claude', subscription: null, model: 'm', repo: null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: null, unpriced: 0, ...r })
		// opus: 100k input + 800k cache read + 50k write + 50k output = 1.0M tokens, $5, wholly priced.
		const opus = (day: string) => tok({ day: day as IsoDay, model: 'opus', input: 100_000, cacheRead: 800_000, cacheWrite: 50_000, output: 50_000, usd: 5 })
		// no-price model: 1.0M tokens, wholly unpriced.
		const none = (day: string) => tok({ day: day as IsoDay, model: 'x', input: 1_000_000, usd: null, unpriced: 1 })
		// sonnet: 2.0M tokens, $4 for the priced 75 % of its requests, so 0.5M tokens are unpriced.
		const sonnet = (day: string) => tok({ day: day as IsoDay, model: 'sonnet', cacheRead: 2_000_000, usd: 4, unpriced: 0.25 })
		const today = '2026-11-26' as IsoDay

		test('hand-computed: mixed models, cache reads, an unpriced model and a partly priced row', () => {
			const t = usageTotals([opus('2026-11-10'), none('2026-11-10'), sonnet('2026-11-11')], filter('2026-11-01', '2026-11-26'), 'usd', today)
			expect(t.total.tokens).toBe(4_000_000)
			expect(t.total.unpricedTokens).toBe(1_500_000)
			expect(ratePer1M(t.total)).toBeCloseTo(9 / 2.5)
			expect(t.partial).toBe(true)
		})

		test('wholly priced and wholly unpriced rows give an exact figure', () => {
			const t = usageTotals([opus('2026-11-10'), none('2026-11-10')], filter('2026-11-01', '2026-11-26'), 'usd', today)
			expect(ratePer1M(t.total)).toBe(5)
			expect(t.partial).toBe(false)
		})

		test('no change when the previous period has no priced tokens', () => {
			const t = usageTotals([none('2026-11-05'), opus('2026-11-20')], filter('2026-11-16', '2026-11-26'), 'usd', today)
			expect(ratePer1M(t.previous)).toBeNull()
			expect(rateChange(t.total, t.previous)).toBeNull()
		})

		test('a one-day range compares with the day before', () => {
			const t = usageTotals([{ ...opus('2026-11-25'), usd: 10 }, opus('2026-11-26')], filter('2026-11-26', '2026-11-26'), 'usd', today)
			expect(t.days).toBe(1)
			expect(rateChange(t.total, t.previous)).toBeCloseTo(-0.5)
		})
	})

	test('the heatmap skips unpriced rows in dollars and counts them in tokens', () => {
		const at = new Date(2026, 10, 23, 14).getTime()
		const hours = [{ ...row('2026-11-23', 's', null, 800), at }]
		const f = filter('2026-11-01', '2026-11-26')
		expect(heatCells(hours, f, 'usd').flat().reduce((a, b) => a + b, 0)).toBe(0)
		expect(heatCells(hours, f, 'tokens')[0]![14]).toBe(800)
	})

	test('by hour of day, each model sums in its local hour, in the unit, under the group key', () => {
		const at = new Date(2026, 10, 23, 14).getTime()
		const hours = [
			{ ...row('2026-11-23', 's', 2, 800), at, model: 'opus' },
			{ ...row('2026-11-24', 's', 3, 200), at: at + 24 * HOUR_MS, model: 'opus' },
			{ ...row('2026-11-24', 's', null, 100), at: at + 24 * HOUR_MS, model: 'gemini' },
		]
		const f = filter('2026-11-01', '2026-11-26')
		const group = (m: string) => (m === 'gemini' ? 'other models' : m)
		expect(hourCells(hours, f, 'usd', group)[14]).toEqual({ opus: 5 })
		expect(hourCells(hours, f, 'tokens', group)[14]).toEqual({ opus: 1000, 'other models': 100 })
		expect(hourCells(hours, f, 'tokens', group)[13]).toEqual({})
	})
})

describe('where it went', () => {
	test('in dollars, sessions with no price are left out rather than shown as $0', () => {
		const f = planFixture(NOW, 'full')
		const filter = (h: string) => ({ range: { from: '2026-11-01' as IsoDay, to: '2026-11-26' as IsoDay }, harnesses: new Set([h]), repo: { kind: 'all' as const } })
		expect(topSessions(f.sessions, filter('codex'), 'tokens', 3).length).toBeGreaterThan(0)
		expect(topSessions(f.sessions, filter('codex'), 'usd', 3)).toEqual([])
	})

	test('a session with no repo is titled by its folder, as in the Sessions list', () => {
		const f = planFixture(NOW, 'full')
		const labels = topSessions(f.sessions, { range: { from: '2026-11-01' as IsoDay, to: '2026-11-26' as IsoDay }, harnesses: new Set(['claude', 'codex']), repo: { kind: 'others' } }, 'tokens', 50).map((x) => x.label)
		expect(labels.length).toBeGreaterThan(0)
		expect(labels.every((l) => l === '~/notes')).toBe(true)
	})
})

describe('model caps', () => {
	const DAY = 24 * HOUR_MS
	const reading = (at: number) => ({ at, source: 'usage_api' as const, caps: [{ model: 'Fable', usedPercent: 41, resetsAt: NOW + 2 * DAY }, { model: 'Old', usedPercent: 90, resetsAt: NOW - MIN }] })

	test('a cap past its reset is dropped, and the tick is the even pace of the week that ends at the reset', () => {
		const [cap, ...rest] = modelCapGauges(reading(NOW - MIN), null, NOW)
		expect(rest).toEqual([])
		expect(cap).toMatchObject({ model: 'Fable', used: 41, holds: true, tone: 'ok' })
		expect(cap!.pace).toBeCloseTo((5 / 7) * 100)
	})

	test('an old reading holds only when it is as new as the weekly reading that holds; else it is a floor', () => {
		const old = NOW - 3 * HOUR_MS
		expect(modelCapGauges(reading(old), null, NOW)[0]!.holds).toBe(false)
		const weekly = windowOf({ windowMinutes: 10080, reading: { usedPercent: 50, at: old, source: 'statusline' } })
		expect(modelCapGauges(reading(old), weekly, NOW)[0]!.holds).toBe(true)
		const newerWeekly = windowOf({ windowMinutes: 10080, reading: { usedPercent: 50, at: old + MIN, source: 'statusline' } })
		expect(modelCapGauges(reading(old), newerWeekly, NOW)[0]!.holds).toBe(false)
		expect(modelCapGauges(undefined, null, NOW)).toEqual([])
	})

	test('the Claude row of the full fixture carries the Fable cap; Codex rows carry none', () => {
		const f = planFixture(NOW, 'statusline')
		const limits = limitsOf(f.plan, coreRows(f.core), new Set(['claude', 'codex']), spendingSubscriptions(f.core), '2026-11-26' as IsoDay, NOW)
		const caps = limits.rows.flatMap((r) => (r.kind === 'windows' ? [[r.sub.harness, r.modelCaps.map((c) => c.model)]] : []))
		expect(caps).toContainEqual(['claude', ['Fable']])
		expect(caps).toContainEqual(['codex', []])
	})
})
