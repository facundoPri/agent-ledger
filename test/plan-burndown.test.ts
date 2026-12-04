import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readBudgetCap, writeBudgetCap } from '../src/budget-config.ts'
import { readPlanSources } from '../src/plan-cli.ts'
import { CacheStore } from '../src/store.ts'
import { parseArgs, runCli } from '../src/cli.ts'
import type { WindowSample } from '../src/domain.ts'
import { applyCap, buildBudgetView, periodBounds, zonedMidnight, type BudgetCap } from '../src/engine/budget.ts'
import { buildPlanView, buildWindowBurndown as burndownOf, calibrate as calibrateOn, indexSpend, weeklyRunsOutOf, type SpendPoint, type WindowMinutes } from '../src/engine/plan.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 10, 26, 12, 0)

function sample(windowMinutes: 300 | 10080, at: number, usedPercent: number, resetsAt: number): WindowSample {
	return { provider: 'claude', account: 'acct', windowMinutes, at, usedPercent, resetsAt, source: 'statusline' }
}

const spendEvery = (from: number, to: number, stepMs: number, usd: number): SpendPoint[] => {
	const out: SpendPoint[] = []
	for (let at = from + stepMs; at <= to; at += stepMs) out.push({ at, costUsd: usd })
	return out
}

// ---------- plan windows ----------

const buildWindowBurndown = (minutes: WindowMinutes, samples: WindowSample[], spend: SpendPoint[], nowMs: number, rate: number | null) =>
	burndownOf(minutes, samples, indexSpend(spend), nowMs, rate)
const calibrate = (samples: WindowSample[], spend: SpendPoint[], nowMs: number) => calibrateOn(samples, indexSpend(spend), nowMs)

test('calibration is the median of %/$ over same-window intervals with spend, and needs three intervals', () => {
	const reset = T0 + 5 * HOUR
	const samples = [sample(300, T0, 0, reset), sample(300, T0 + HOUR, 10, reset), sample(300, T0 + 2 * HOUR, 30, reset), sample(300, T0 + 3 * HOUR, 33, reset)]
	const spend = [{ at: T0 + 30 * MIN, costUsd: 10 }, { at: T0 + 90 * MIN, costUsd: 10 }, { at: T0 + 150 * MIN, costUsd: 10 }]
	assert.equal(calibrate(samples, spend, T0 + 3 * HOUR).pctPerUsd, 1)
	assert.equal(calibrate(samples.slice(0, 3), spend, T0 + 3 * HOUR).pctPerUsd, null)
})

test('a window opened minutes ago warms up: no pace, no projection', () => {
	const now = T0 + 5 * MIN
	const w = buildWindowBurndown(300, [sample(300, T0 + MIN, 4, T0 + 5 * HOUR)], [], now, null)
	assert.equal(w.status, 'warming_up')
	assert.equal(w.pace.currentPctPerHour, null)
	assert.equal(w.exhaustsAt, null)
	assert.equal(w.projectedAtResetPercent, null)
})

test('zero consumption stays on track with a flat projection', () => {
	const reset = T0 + 5 * HOUR
	const now = T0 + 2 * HOUR
	const w = buildWindowBurndown(300, [sample(300, T0 + HOUR, 20, reset), sample(300, T0 + 90 * MIN, 20, reset)], [], now, 1)
	assert.equal(w.status, 'on_track')
	assert.equal(w.pace.currentPctPerHour, 0)
	assert.equal(w.exhaustsAt, null)
	assert.equal(w.projectedAtResetPercent, 20)
	assert.equal(w.current?.basis, 'exact')
	assert.equal(w.pace.sustainablePctPerHour, 80 / 3)
})

test('the current pace projects the exhaustion time before the reset', () => {
	const reset = T0 + 5 * HOUR
	const now = T0 + 2 * HOUR
	const w = buildWindowBurndown(300, [sample(300, T0 + HOUR, 30, reset), sample(300, now, 60, reset)], [], now, null)
	assert.equal(w.status, 'runs_out')
	assert.equal(w.pace.currentPctPerHour, 30)
	assert.equal(w.exhaustsAt, now + (40 / 30) * HOUR)
	assert.equal(w.projectedAtResetPercent, 150)
	assert.equal(w.pace.averagePctPerHour, 30)
})

test('a pace that would reach 100% only after the reset is on track', () => {
	const reset = T0 + 3 * HOUR
	const now = T0 + 2 * HOUR
	const w = buildWindowBurndown(300, [sample(300, T0 + HOUR, 10, reset), sample(300, now, 20, reset)], [], now, null)
	assert.equal(w.status, 'on_track')
	assert.equal(w.exhaustsAt, null)
	assert.equal(w.projectedAtResetPercent, 30)
})

test('spend since the last sample is estimated with the rate, or held when there is no rate', () => {
	const reset = T0 + 5 * HOUR
	const now = T0 + 2 * HOUR
	const samples = [sample(300, T0 + HOUR, 20, reset)]
	const spend = [{ at: T0 + 90 * MIN, costUsd: 5 }]
	const estimated = buildWindowBurndown(300, samples, spend, now, 2)
	assert.deepEqual(estimated.current, { at: now, usedPercent: 30, basis: 'estimated' })
	const held = buildWindowBurndown(300, samples, spend, now, null)
	assert.deepEqual(held.current, { at: now, usedPercent: 20, basis: 'held' })
	assert.equal(held.status, 'uncalibrated')
	const capped = buildWindowBurndown(300, samples, [{ at: T0 + 90 * MIN, costUsd: 500 }], now, 2)
	assert.equal(capped.current?.usedPercent, 100)
	assert.equal(capped.status, 'exhausted')
})

test('a quota rejection after the last sample pins the window whose reset it names at 100%', () => {
	const reset = T0 + 5 * HOUR
	const now = T0 + 2 * HOUR
	const samples = [sample(300, T0 + HOUR, 70, reset)]
	const pinned = burndownOf(300, samples, indexSpend([]), now, null, [{ at: T0 + 90 * MIN, resetsAt: reset + 20 * MIN }])
	assert.equal(pinned.status, 'exhausted')
	assert.deepEqual(pinned.current, { at: now, usedPercent: 100, basis: 'exact' })
	const otherWindow = burndownOf(300, samples, indexSpend([]), now, null, [{ at: T0 + 90 * MIN, resetsAt: reset + 3 * DAY }])
	assert.equal(otherWindow.current?.usedPercent, 70)
	const beforeSample = burndownOf(300, samples, indexSpend([]), now, null, [{ at: T0 + 30 * MIN, resetsAt: reset }])
	assert.equal(beforeSample.current?.usedPercent, 70)
})

test('a window shows a reading only while it holds: fresh, or per request with no spend since; never an estimate', () => {
	const reset = T0 + 5 * HOUR
	const at = T0 + HOUR
	const samples = [sample(300, at, 20, reset)]
	const spend = [{ at: at + 20 * MIN, costUsd: 5 }]
	assert.deepEqual(buildWindowBurndown(300, samples, spend, at + 14 * MIN, 2).reading, { usedPercent: 20, at, source: 'statusline' })
	assert.equal(buildWindowBurndown(300, samples, spend, at + 30 * MIN, 2).reading, null, 'spend after a reading over 15 minutes old: no current reading')
	assert.deepEqual(buildWindowBurndown(300, samples, [], at + 3 * HOUR, 2).reading, { usedPercent: 20, at, source: 'statusline' }, 'a statusline reading with no spend since still holds')
	const polled = [{ ...samples[0]!, source: 'claude_json' as const }]
	assert.equal(buildWindowBurndown(300, polled, [], at + 3 * HOUR, 2).reading, null, 'a polled reading never holds past 15 minutes')
	const pinned = burndownOf(300, samples, indexSpend(spend), at + 3 * HOUR, null, [{ at: at + 2 * HOUR, resetsAt: reset }])
	assert.deepEqual(pinned.reading, { usedPercent: 100, at: at + 2 * HOUR, source: 'quota_rejected' })
})

test('a reading that holds is the window state: status and projections follow it, not an estimate on top', () => {
	const reset = T0 + 5 * HOUR
	const at = T0 + HOUR
	const w = buildWindowBurndown(300, [sample(300, at, 40, reset)], [{ at: at + 5 * MIN, costUsd: 15 }], at + 10 * MIN, 4)
	assert.deepEqual(w.reading, { usedPercent: 40, at, source: 'statusline' })
	assert.deepEqual(w.current, { at: at + 10 * MIN, usedPercent: 40, basis: 'exact' })
	assert.notEqual(w.status, 'exhausted')
	assert.equal(w.spentUsd, 15)
})

test('a Codex reading holds through Codex use: a sample is stored only when the value changes', () => {
	const reset = T0 + 3 * DAY
	const codex = { ...sample(10080, T0, 71, reset), provider: 'codex' as const, source: 'codex_rollout' as const }
	const w = buildWindowBurndown(10080, [codex], spendEvery(T0, T0 + 3 * HOUR, 10 * MIN, 2), T0 + 3 * HOUR, 0.1)
	assert.deepEqual(w.reading, { usedPercent: 71, at: T0, source: 'codex_rollout' })
	assert.equal(w.current?.usedPercent, 71)
})

test('the case of #155: a three-day-old Claude app reading and heavy use since show no reading, and the 5 h window opens with the first use after its reset', () => {
	const now = T0 + 3 * DAY
	const weekReset = now + 2 * DAY
	const old = [sample(300, T0, 0, T0 + 4 * HOUR), sample(10080, T0, 1, weekReset)].map((s) => ({ ...s, source: 'claude_json' as const }))
	const spend = spendEvery(now - 3 * HOUR, now, 5 * MIN, 20)
	const view = buildPlanView({ provider: 'claude', samples: old, spend: indexSpend(spend), nowMs: now })
	assert.deepEqual([view.fiveHour.reading, view.weekly.reading], [null, null])
	assert.deepEqual([view.fiveHour.startsAt, view.fiveHour.resetsAt], [now - 3 * HOUR + 5 * MIN, now + 2 * HOUR + 5 * MIN])
	assert.equal(view.weekly.resetsAt, weekReset)
})

test('a 5 h rejection near the weekly reset pins only the 5 h window', () => {
	const now = T0
	const samples = [sample(300, now - 10 * MIN, 60, now + 20 * MIN), sample(10080, now - 10 * MIN, 55, now + 40 * MIN)]
	const view = buildPlanView({ provider: 'claude', samples, spend: indexSpend([]), rejections: [{ at: now - 5 * MIN, resetsAt: now + 20 * MIN }], nowMs: now })
	assert.equal(view.fiveHour.status, 'exhausted')
	assert.equal(view.weekly.current?.usedPercent, 55)
	const weeklyHit = buildPlanView({ provider: 'claude', samples, spend: indexSpend([]), rejections: [{ at: now - 5 * MIN, resetsAt: now + 40 * MIN }], nowMs: now })
	assert.equal(weeklyHit.weekly.status, 'exhausted')
	assert.equal(weeklyHit.fiveHour.current?.usedPercent, 60)
})

test('a held reading with heavy spend has no pace and is uncalibrated, not on track', () => {
	const reset = T0 + 5 * HOUR
	const w = buildWindowBurndown(300, [sample(300, T0 + HOUR, 90, reset)], [{ at: T0 + 2 * HOUR, costUsd: 50 }, { at: T0 + 170 * MIN, costUsd: 50 }], T0 + 3 * HOUR, null)
	assert.equal(w.status, 'uncalibrated')
	assert.equal(w.pace.currentPctPerHour, null)
	assert.equal(w.exhaustsAt, null)
	assert.equal(w.pace.currentUsdPerHour, 50)
})

test('after a 5 h reset with no new use the window is idle; the first use after it opens an estimated window', () => {
	const samples = [sample(300, T0, 80, T0 + HOUR)]
	assert.equal(buildWindowBurndown(300, samples, [], T0 + 2 * HOUR, 1).status, 'idle')
	const firstUse = T0 + 90 * MIN
	const w = buildWindowBurndown(300, samples, [{ at: firstUse, costUsd: 3 }], T0 + 2 * HOUR, 1)
	assert.equal(w.startsAt, firstUse)
	assert.equal(w.resetsAt, firstUse + 5 * HOUR)
	assert.equal(w.resetKnown, false)
	assert.equal(w.current?.usedPercent, 3, 'the request that opens the window counts toward it')
	const later = buildWindowBurndown(300, samples, [{ at: firstUse, costUsd: 3 }, { at: firstUse + MIN, costUsd: 3 }], T0 + 2 * HOUR, 1)
	assert.equal(later.current?.usedPercent, 6)
	assert.equal(later.current?.basis, 'estimated')
	assert.equal(buildWindowBurndown(300, samples, [{ at: T0 + HOUR, costUsd: 1 }], T0 + 2 * HOUR, 1).startsAt, T0 + HOUR)
})

test('use older than one 5 h window does not hold a window open', () => {
	const samples = [sample(300, T0, 80, T0 + HOUR)]
	const w = buildWindowBurndown(300, samples, [{ at: T0 + 2 * HOUR, costUsd: 3 }], T0 + 8 * HOUR, 1)
	assert.equal(w.status, 'idle')
})

test('a burst after a long sample gap sets the pace at full strength', () => {
	const reset = T0 + 5 * HOUR
	const now = T0 + 4 * HOUR
	const w = buildWindowBurndown(300, [sample(300, T0 + HOUR, 60, reset)], [{ at: now - MIN, costUsd: 30 }], now, 1)
	assert.equal(w.current?.usedPercent, 90)
	assert.equal(w.pace.currentPctPerHour, 30)
	assert.equal(w.status, 'runs_out')
	assert.equal(w.exhaustsAt, now + 20 * MIN)
})

test('a sample taken exactly at the window start keeps its reading', () => {
	const reset = T0 + 5 * HOUR
	const w = buildWindowBurndown(300, [sample(300, T0, 50, reset)], [], T0 + HOUR, null)
	assert.equal(w.points[0]?.usedPercent, 50)
	assert.equal(w.current?.usedPercent, 50)
})

test('calibration keeps an interval of exactly the minimum spend despite float sums', () => {
	const reset = T0 + 5 * HOUR
	const samples = [0, 1, 2, 3].map((h) => sample(300, T0 + h * HOUR, h * 10, reset))
	const spend = [{ at: T0 - MIN, costUsd: 0.2 }, ...[1, 2, 3].map((h) => ({ at: T0 + h * HOUR - MIN, costUsd: 0.5 }))]
	assert.equal(calibrate(samples, spend, T0 + 3 * HOUR).intervals.length, 3)
})

test('a rolling 0% sample is no window', () => {
	const w = buildWindowBurndown(300, [sample(300, T0, 0, T0 + 5 * HOUR)], [], T0 + HOUR, 1)
	assert.equal(w.status, 'idle')
})

test('a weekly reset between the last sample and now rolls the window forward by whole weeks', () => {
	const samples = [sample(10080, T0, 90, T0 + DAY)]
	const now = T0 + 2 * DAY
	const w = buildWindowBurndown(10080, samples, [{ at: T0 + 30 * HOUR, costUsd: 10 }, { at: T0 + 20 * HOUR, costUsd: 99 }], now, 0.1)
	assert.equal(w.resetsAt, T0 + 8 * DAY)
	assert.equal(w.startsAt, T0 + DAY)
	assert.equal(w.resetKnown, false)
	assert.ok(Math.abs(w.current!.usedPercent - 1) < 1e-9)
	assert.equal(w.points[0]!.basis, 'estimated')
})

test('the weekly pace looks back 24 hours', () => {
	const reset = T0 + 3 * DAY
	const now = T0
	const samples = [sample(10080, now - 24 * HOUR, 20, reset), sample(10080, now - HOUR, 44, reset), sample(10080, now, 44, reset)]
	const w = buildWindowBurndown(10080, samples, [], now, null)
	assert.ok(Math.abs(w.pace.currentPctPerHour! - 1) < 1e-9)
})

test('5 h windows left counts windows by time and by the weekly percentage a full one costs', () => {
	const now = T0
	const five = [sample(300, now - 2 * HOUR, 0, now + 3 * HOUR)]
	const reset = now + 3 * HOUR
	const fiveSeries = [...five, sample(300, now - 90 * MIN, 10, reset), sample(300, now - 60 * MIN, 20, reset), sample(300, now - 30 * MIN, 30, reset), sample(300, now, 40, reset)]
	const weekSeries = [
		sample(10080, now - 90 * MIN, 37, now + 20 * HOUR),
		sample(10080, now - 60 * MIN, 38, now + 20 * HOUR),
		sample(10080, now - 30 * MIN, 39, now + 20 * HOUR),
		sample(10080, now, 40, now + 20 * HOUR),
	]
	const spend = [now - 75 * MIN, now - 45 * MIN, now - 15 * MIN].map((at) => ({ at, costUsd: 10 }))
	const view = buildPlanView({ provider: 'claude', samples: [...fiveSeries, ...weekSeries], spend: indexSpend(spend), nowMs: now })
	assert.equal(view.fiveHourAllowance?.weeklyPercentPerFiveHour, 10)
	assert.equal(view.fiveHourAllowance?.byWeeklyBudget, 6)
	assert.equal(view.fiveHourAllowance?.byTime, 1 + Math.ceil(17 / 5))
	const later = now + 20 * MIN
	const lateView = buildPlanView({ provider: 'claude', samples: [...fiveSeries, ...weekSeries], spend: indexSpend([...spend, { at: now + 5 * MIN, costUsd: 10 }]), nowMs: later })
	assert.equal(lateView.weekly.reading, null)
	assert.equal(lateView.fiveHourAllowance?.byWeeklyBudget, null, 'with no weekly reading, what is left of the week is unknown')
})

test('what is left of the weekly window reads as a level of the 5 h window, and when the current pace reaches it', () => {
	const now = T0
	const reset = now + 3 * HOUR
	const five = (start: number) => buildWindowBurndown(300, [sample(300, now - HOUR, start, reset), sample(300, now, 8, reset)], [], now, 0.196)
	const week = (used: number) => buildWindowBurndown(10080, [sample(10080, now, used, now + 2 * DAY)], [], now, 0.039)
	// 2% of the week is $51.28 at 0.039 %/$, which is 10.05 points of the 5 h window at 0.196 %/$.
	const out = weeklyRunsOutOf(five(0), week(98), 0.196, 0.039, now)!
	assert.ok(Math.abs(out.usd - 2 / 0.039) < 1e-9)
	assert.ok(Math.abs(out.pointsLeft - (2 / 0.039) * 0.196) < 1e-9)
	assert.ok(Math.abs(out.fiveHourPercent - (8 + (2 / 0.039) * 0.196)) < 1e-9)
	assert.ok(Math.abs(out.at! - (now + (out.pointsLeft / 8) * HOUR)) < 1, 'at 8 pts/h the 5 h window reaches the level in about 1.26 h')
	assert.equal(weeklyRunsOutOf(five(7), week(98), 0.196, 0.039, now)!.at, null, 'at 1 pt/h the level comes after the 5 h reset')
	assert.equal(weeklyRunsOutOf(five(0), week(50), 0.196, 0.039, now), null, 'the 5 h window runs out first')
	assert.equal(weeklyRunsOutOf(five(0), week(100), 0.196, 0.039, now), null, 'a used-up week has nothing left to convert')
	const soon = buildWindowBurndown(10080, [sample(10080, now, 98, now + HOUR)], [], now, 0.039)
	assert.equal(weeklyRunsOutOf(five(0), soon, 0.196, 0.039, now)!.at, null, 'the week resets before the 5 h window reaches the level')
	assert.equal(weeklyRunsOutOf(five(0), week(98), null, 0.039, now), null, 'no 5 h rate, no level')
	assert.equal(weeklyRunsOutOf(five(0), week(98), 0.196, null, now), null, 'no weekly rate, no level')
})

test('the outside-use share counts only intervals that have a rate', () => {
	const now = T0 + 6 * HOUR
	const reset5 = now + HOUR
	const resetWk = now + 3 * DAY
	const five = [0, 1].map((h) => sample(300, T0 + h * HOUR, h, reset5))
	const week = [0, 1, 2, 3].map((h) => sample(10080, T0 + h * HOUR, h === 3 ? 30 : h, resetWk))
	const spend = [1, 2, 3].map((h) => ({ at: T0 + h * HOUR - MIN, costUsd: 1 }))
	const view = buildPlanView({ provider: 'claude', samples: [...five, ...week], spend: indexSpend(spend), nowMs: now })
	assert.equal(view.calibrationIntervals.fiveHour, 1)
	assert.equal(view.outsideUseShare, 1 / 3)
})

// ---------- monthly budget ----------

const TZ = 'America/Buenos_Aires'
const usd = (amount: number | null): BudgetCap | null => (amount === null ? null : { unit: 'usd', amount, resetDay: 1 })

test('daily spend buckets follow the time zone; last month stays out of the spend but feeds the 7-day cadence', () => {
	const now = Date.UTC(2026, 10, 3, 15)
	const spend = [
		{ at: Date.UTC(2026, 10, 1, 2), costUsd: 7 },
		{ at: Date.UTC(2026, 10, 1, 4), costUsd: 5 },
		{ at: Date.UTC(2026, 10, 2, 12), costUsd: 3 },
	]
	const view = buildBudgetView({ spend, cap: usd(null), nowMs: now, timeZone: TZ })
	assert.equal(view.periodStart, '2026-11-01')
	assert.equal(view.periodStartsAt, Date.UTC(2026, 10, 1, 3))
	assert.deepEqual(view.days.map((d) => [d.date, d.spent, d.cumulative]), [['2026-11-01', 5, 5], ['2026-11-02', 3, 8], ['2026-11-03', 0, 8]])
	assert.equal(view.status, 'no_cap')
	assert.equal(view.remaining, null)
	assert.equal(view.spent, 8)
	assert.ok(Math.abs(view.cadencePerDay! - 15 / ((now - Date.UTC(2026, 10, 1, 2)) / DAY)) < 1e-9, 'the history is shorter than 7 days')
})

test('a cap already passed reports the moment spend crossed it', () => {
	const now = Date.UTC(2026, 10, 10, 15)
	const spend = spendEvery(Date.UTC(2026, 10, 1, 3), now, DAY, 20)
	const view = buildBudgetView({ spend, cap: usd(50), nowMs: now, timeZone: TZ })
	assert.equal(view.status, 'over')
	assert.equal(view.capReachedAt, Date.UTC(2026, 10, 4, 3))
	assert.equal(view.capReachedProjected, false)
	assert.equal(view.remaining, 50 - view.spent)
	assert.equal(view.sustainablePerDay, 0)
})

test('the trailing 7-day cadence projects the cap crossing', () => {
	const now = Date.UTC(2026, 10, 15, 3)
	const spend = [{ at: now - 10 * DAY, costUsd: 1000 }, ...spendEvery(now - 7 * DAY, now, DAY, 10)]
	const view = buildBudgetView({ spend, cap: usd(1200), nowMs: now, timeZone: TZ })
	assert.equal(view.cadencePerDay, 10)
	assert.equal(view.status, 'crosses')
	assert.equal(view.capReachedAt, now + 13 * DAY)
	assert.equal(view.capReachedProjected, true)
	const under = buildBudgetView({ spend, cap: usd(2000), nowMs: now, timeZone: TZ })
	assert.equal(under.status, 'under')
	assert.equal(under.capReachedAt, null)
})

test('applyCap matches a fresh build under the new cap, with a reached cap at day resolution', () => {
	const now = Date.UTC(2026, 10, 10, 15)
	const spend = spendEvery(Date.UTC(2026, 10, 1, 3), now, DAY, 20)
	const base = buildBudgetView({ spend, cap: usd(null), nowMs: now, timeZone: TZ })
	for (const cap of [null, 50, 300, 100_000]) {
		const fresh = buildBudgetView({ spend, cap: usd(cap), nowMs: now, timeZone: TZ })
		const applied = applyCap(base, usd(cap))
		assert.equal(applied.status, fresh.status, `status under cap ${cap}`)
		if (fresh.status === 'over') {
			const day = base.days.find((d) => d.startsAt <= fresh.capReachedAt! && fresh.capReachedAt! < d.startsAt + DAY)
			assert.equal(applied.capReachedAt, day?.startsAt, 'the start of the day spend crossed the cap')
			assert.deepEqual({ ...applied, capReachedAt: null }, { ...fresh, capReachedAt: null })
		} else {
			assert.deepEqual(applied, fresh)
		}
	}
	assert.deepEqual(new Set([null, 50, 300, 100_000].map((cap) => applyCap(base, usd(cap)).status)), new Set(['no_cap', 'over', 'crosses', 'under']))
})

test('a projected crossing that lands on or after the month end is under', () => {
	const now = Date.UTC(2026, 10, 15, 3)
	const view = buildBudgetView({ spend: [{ at: now - 20 * DAY, costUsd: 0.01 }, ...spendEvery(now - 7 * DAY, now, DAY, 1)], cap: usd(7 + 16), nowMs: now, timeZone: TZ })
	assert.equal(view.status, 'under')
	assert.equal(view.capReachedAt, null)
})

test('spend at the very start of the month counts toward the cadence, and cents summing to the cap reach it', () => {
	const start = Date.UTC(2026, 10, 1, 3)
	const view = buildBudgetView({ spend: [{ at: start, costUsd: 10 }], cap: usd(50), nowMs: start + DAY, timeZone: TZ })
	assert.equal(view.cadencePerDay, 10)
	const cents = buildBudgetView({ spend: [{ at: start + HOUR, costUsd: 0.09 }, { at: start + 2 * HOUR, costUsd: 0.01 }], cap: usd(0.1), nowMs: start + 20 * DAY, timeZone: TZ })
	assert.equal(cents.status, 'over')
	assert.equal(cents.capReachedAt, start + 2 * HOUR)
})

test('a new month starts from zero spend; December rolls into January; the cadence carries over', () => {
	const now = Date.UTC(2027, 0, 1, 3, 30)
	const view = buildBudgetView({ spend: [{ at: Date.UTC(2026, 11, 31, 12), costUsd: 70 }], cap: usd(100), nowMs: now, timeZone: TZ })
	assert.equal(view.periodStart, '2027-01-01')
	assert.equal(view.spent, 0)
	assert.equal(view.averagePerDay, null, 'no month average in the first day')
	assert.equal(view.cadencePerDay, 70, 'under a day of history divides by one day')
	assert.equal(view.status, 'crosses')
	assert.equal(view.capReachedAt, now + (100 / 70) * DAY)
	const fresh = buildBudgetView({ spend: [{ at: now - 2 * DAY, costUsd: 20 }, { at: now - HOUR, costUsd: 20 }], cap: usd(null), nowMs: now, timeZone: TZ })
	assert.equal(fresh.cadencePerDay, 20, 'two days of history divide by two days, not seven')
	const burst = buildBudgetView({ spend: [{ at: now - 3 * DAY, costUsd: 0.01 }, { at: now - 30 * MIN, costUsd: 20 }], cap: usd(400), nowMs: now, timeZone: TZ })
	assert.equal(burst.status, 'under', 'one burst after midnight on the 1st does not project a blown cap')
	const dec = buildBudgetView({ spend: [], cap: usd(100), nowMs: Date.UTC(2026, 11, 20), timeZone: TZ })
	assert.equal(dec.periodEndsAt, Date.UTC(2027, 0, 1, 3))
	assert.equal(dec.daysInPeriod, 31)
})

test('the period opens on the reset day, clamped to the month, and closes on the next one', () => {
	const day = (year: number, month: number, d: number) => ({ year, month, day: d })
	const span = (today: ReturnType<typeof day>, resetDay: number) => {
		const { start, end } = periodBounds(today, resetDay)
		return [`${start.year}-${start.month}-${start.day}`, `${end.year}-${end.month}-${end.day}`]
	}
	assert.deepEqual(span(day(2026, 11, 20), 1), ['2026-11-1', '2026-12-1'])
	assert.deepEqual(span(day(2026, 12, 3), 15), ['2026-11-15', '2026-12-15'], 'before the reset day, the period began last month')
	assert.deepEqual(span(day(2026, 12, 15), 15), ['2026-12-15', '2027-1-15'], 'on the reset day a new period opens')
	assert.deepEqual(span(day(2026, 12, 20), 31), ['2026-11-30', '2026-12-31'], 'day 31 in a 30-day month is the 30th')
	assert.deepEqual(span(day(2027, 1, 10), 15), ['2026-12-15', '2027-1-15'], 'across a year end')
	assert.deepEqual(span(day(2027, 1, 31), 31), ['2027-1-31', '2027-2-28'], 'February has no 31st')
	assert.deepEqual(span(day(2027, 3, 1), 31), ['2027-2-28', '2027-3-31'])
	assert.deepEqual(span(day(2028, 2, 29), 30), ['2028-2-29', '2028-3-30'], 'a leap February ends on the 29th')
})

test('a cap with a reset day counts from the reset, in the zone, and reports where it resets', () => {
	const now = Date.UTC(2026, 11, 3, 15)
	const spend = [
		{ at: Date.UTC(2026, 10, 14, 12), costUsd: 100 },
		{ at: Date.UTC(2026, 10, 15, 12), costUsd: 40 },
		{ at: Date.UTC(2026, 11, 2, 12), costUsd: 60 },
	]
	const view = buildBudgetView({ spend, cap: { unit: 'usd', amount: 600, resetDay: 15 }, nowMs: now, timeZone: TZ })
	assert.deepEqual([view.periodStart, view.periodEnd, view.resetDay, view.daysInPeriod], ['2026-11-15', '2026-12-15', 15, 30])
	assert.equal(view.periodStartsAt, Date.UTC(2026, 10, 15, 3))
	assert.equal(view.periodEndsAt, Date.UTC(2026, 11, 15, 3))
	assert.equal(view.days.length, 19)
	assert.equal(view.spent, 100, 'the 14th is the last period; the 15th at noon UTC and the 2nd are in this one')
	assert.equal(view.remaining, 500)
})

test('a cap in tokens counts every token of every request, priced or not, and projects the crossing in tokens', () => {
	const now = Date.UTC(2026, 10, 15, 3)
	const spend = [
		{ at: now - 10 * DAY, costUsd: 0, tokens: 500 },
		...spendEvery(now - 7 * DAY, now, DAY, 1).map((p) => ({ ...p, costUsd: 0, tokens: 10 })),
	]
	const view = buildBudgetView({ spend, cap: { unit: 'tokens', amount: 700, resetDay: 1 }, nowMs: now, timeZone: TZ })
	assert.equal(view.unit, 'tokens')
	assert.equal(view.spent, 570)
	assert.equal(view.cadencePerDay, 10)
	assert.equal(view.projectedAtEnd, 570 + 10 * (view.periodEndsAt - now) / DAY)
	assert.equal(view.status, 'crosses')
	assert.equal(view.capReachedAt, now + 13 * DAY)
	assert.equal(view.capReachedProjected, true)
	const dollars = buildBudgetView({ spend, cap: null, nowMs: now, timeZone: TZ })
	assert.equal(dollars.spent, 0, 'the same points hold no dollars')
	assert.equal(applyCap(view, usd(100)), view, 'a cap in another unit needs the points, so the view stays')
})

test('local midnight survives a DST change', () => {
	assert.equal(zonedMidnight(2026, 3, 8, 'America/New_York'), Date.UTC(2026, 2, 8, 5))
	assert.equal(zonedMidnight(2026, 3, 9, 'America/New_York'), Date.UTC(2026, 2, 9, 4))
	assert.equal(zonedMidnight(2026, 11, 1, 'UTC'), Date.UTC(2026, 10, 1))
	assert.equal(zonedMidnight(2026, 4, 5, 'Australia/Sydney'), Date.UTC(2026, 3, 4, 13))
	assert.equal(zonedMidnight(2023, 10, 1, 'America/Asuncion'), Date.UTC(2023, 9, 1, 4), 'midnight skipped by DST: the day starts at 01:00')
})

// ---------- adapters and config ----------

test('a bad cap fails only the budget, and Claude windows with no reading are null', async () => {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-sources-'))
	const store = new CacheStore({ ledgerHome: join(root, 'home') })
	try {
		await store.rebuildWith(() => {})
		mkdirSync(join(root, 'home'), { recursive: true })
		writeFileSync(join(root, 'home', 'config.json'), JSON.stringify({ budget: { monthlyUsd: 250 } }))
		const options = { claudeDir: join(root, 'claude'), ledgerHome: join(root, 'home') }
		const sources = readPlanSources(store, options)
		assert.equal(sources.claudeSamples, null)
		assert.deepEqual(sources.cap, { unit: 'usd', amount: 250, resetDay: 1 })
		assert.deepEqual(sources.errors, { cap: null, subscriptions: null })
		writeFileSync(join(root, 'home', 'config.json'), JSON.stringify({ budget: { monthlyUsd: -1 } }))
		const badCap = readPlanSources(store, options)
		assert.match(badCap.errors.cap ?? '', /positive number/)
	} finally {
		store.close()
		rmSync(root, { recursive: true, force: true })
	}
})

test('windows with no Claude reading says how to install the statusline, and budget fails only on a bad cap', async () => {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-plan-cli-'))
	try {
		for (const dir of ['claude', 'codex', 'home', 'orca']) mkdirSync(join(root, dir))
		const options = { ledgerHome: join(root, 'home'), claudeDir: join(root, 'claude'), orcaDir: join(root, 'orca'), codexHome: join(root, 'codex'), nowMs: T0 }
		const out: string[] = []
		const err: string[] = []
		const io = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) }
		assert.equal(await runCli(['windows'], io, options), 0)
		assert.match(out.join('\n'), /no statusline reading and no cached usage .*agent-ledger statusline install/)
		assert.equal(await runCli(['budget', '--summary'], io, options), 0)
		assert.match(out.join('\n'), /budget period=2026-11-01\.\.2026-12-01 reset_day=1 unit=usd /)
		writeFileSync(join(root, 'home', 'config.json'), JSON.stringify({ budget: { monthlyUsd: 0 } }))
		err.length = 0
		assert.equal(await runCli(['budget'], io, options), 1)
		assert.match(err.join('\n'), /positive number/)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('budget set keeps other config keys, writes 0600, and clear removes the cap', async () => {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-budget-'))
	try {
		writeFileSync(join(home, 'config.json'), JSON.stringify({ github: { repos: ['o/r'] } }))
		await writeBudgetCap(home, usd(400))
		assert.deepEqual(readBudgetCap(home), usd(400))
		const written = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
		assert.deepEqual(written, { github: { repos: ['o/r'] }, budget: { monthlyUsd: 400 } })
		assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600)
		await writeBudgetCap(home, null)
		assert.equal(readBudgetCap(home), null)
		assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), { github: { repos: ['o/r'] } })
		await assert.rejects(writeBudgetCap(home, usd(-1)), /positive/)
		writeFileSync(join(home, 'config.json'), JSON.stringify({ budget: { monthlyUsd: 'lots' } }))
		assert.throws(() => readBudgetCap(home), /positive number/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('a cap in tokens or with a reset day is written as budget.cap, read back, and replaces the monthly form', async () => {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-budget-'))
	try {
		writeFileSync(join(home, 'config.json'), JSON.stringify({ budget: { monthlyUsd: 400 } }))
		const tokens: BudgetCap = { unit: 'tokens', amount: 600_000_000, resetDay: 15 }
		await writeBudgetCap(home, tokens)
		assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), { budget: { cap: tokens } })
		assert.deepEqual(readBudgetCap(home), tokens)
		await writeBudgetCap(home, { unit: 'usd', amount: 900, resetDay: 31 })
		assert.deepEqual(readBudgetCap(home), { unit: 'usd', amount: 900, resetDay: 31 })
		await writeBudgetCap(home, usd(300))
		assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), { budget: { monthlyUsd: 300 } })
		writeFileSync(join(home, 'config.json'), JSON.stringify({ budget: { monthlyUsd: 300, cap: tokens } }))
		assert.deepEqual(readBudgetCap(home), tokens, 'budget.cap wins over the older monthlyUsd')
		for (const bad of [{ unit: 'credits', amount: 5, resetDay: 1 }, { unit: 'usd', amount: 0, resetDay: 1 }, { unit: 'usd', amount: 5, resetDay: 32 }, { unit: 'usd', amount: 5, resetDay: 1.5 }, 'lots']) {
			writeFileSync(join(home, 'config.json'), JSON.stringify({ budget: { cap: bad } }))
			assert.throws(() => readBudgetCap(home), /budget\.cap/)
		}
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('the CLI parses windows and budget commands and refuses a bad cap', () => {
	assert.deepEqual(parseArgs(['windows', '--provider', 'codex', '--json'], T0), { kind: 'windows', provider: 'codex', format: 'json' })
	assert.deepEqual(parseArgs(['budget', 'set', '250'], T0), { kind: 'budget-set', cap: usd(250) })
	assert.deepEqual(parseArgs(['budget', 'clear'], T0), { kind: 'budget-set', cap: null })
	assert.deepEqual(parseArgs(['budget', 'set', '600M', '--tokens', '--reset-day', '15'], T0), { kind: 'budget-set', cap: { unit: 'tokens', amount: 600_000_000, resetDay: 15 } })
	assert.deepEqual(parseArgs(['budget', 'set', '--reset-day=31', '1.5B', '--tokens'], T0), { kind: 'budget-set', cap: { unit: 'tokens', amount: 1_500_000_000, resetDay: 31 } })
	assert.deepEqual(parseArgs(['budget', 'set', '500', '--reset-day', '10'], T0), { kind: 'budget-set', cap: { unit: 'usd', amount: 500, resetDay: 10 } })
	for (const bad of [['0'], ['abc'], [], ['5', '6'], ['5', '--reset-day', '0'], ['5', '--reset-day', '32'], ['5', '--reset-day'], ['5', '--months']]) assert.equal(parseArgs(['budget', 'set', ...bad], T0).kind, 'error', bad.join(' '))
	assert.equal(parseArgs(['windows', '--provider', 'gemini'], T0).kind, 'error')
})
