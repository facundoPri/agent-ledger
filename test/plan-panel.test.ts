import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BudgetView } from '../src/engine/budget.ts'
import type { PlanView, WindowBurndown } from '../src/engine/plan.ts'
import { formatStatusBarPresentation, pickUrgentWindow, type TodaySpendSummary } from '../src/engine/status.ts'
import { readFileSync } from 'node:fs'
import {
	burndownGeometry,
	createLoadQueue,
	cumulativeStops,
	dollarTicks,
	fiveHourWindowRows,
	localMidnight,
	monthTicks,
	paceDelta,
	renderBurndownSvg,
	renderCumulativeSvg,
	renderDailySvg,
	renderPlan,
	statusLine,
	timeTicks,
	windowStops,
} from '../src/plugin/plan-chart.js'

const MIN = 60_000
const HOUR = 60 * MIN
const NOW = Date.UTC(2026, 10, 26, 15)
const TZ = 'UTC'
const NO_ERRORS = { codexbar: null, cap: null }

function windowOf(overrides: Partial<WindowBurndown> = {}): WindowBurndown {
	return {
		windowMinutes: 300,
		status: 'on_track',
		startsAt: NOW - 2 * HOUR,
		resetsAt: NOW + 3 * HOUR,
		resetKnown: true,
		current: { at: NOW, usedPercent: 40, basis: 'estimated' },
		lastSampleAt: NOW - 20 * MIN,
		points: [
			{ at: NOW - 2 * HOUR, usedPercent: 0, basis: 'exact' },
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

function planOf(fiveHour: WindowBurndown, weekly: WindowBurndown = windowOf({ windowMinutes: 10080, current: { at: NOW, usedPercent: 30, basis: 'exact' }, resetsAt: NOW + 3 * 24 * HOUR, startsAt: NOW - 4 * 24 * HOUR })): PlanView {
	return {
		provider: 'claude',
		generatedAt: NOW,
		fiveHour,
		weekly,
		fiveHourAllowance: { byTime: 15, byWeeklyBudget: 3.5, weeklyPercentPerFiveHour: 20 },
		outsideUseShare: null,
		calibrationIntervals: { fiveHour: 10, weekly: 10 },
		fiveHourWindows: [],
	}
}

const today: TodaySpendSummary = {
	dayStartMs: NOW - 15 * HOUR,
	dayEndMs: NOW + 9 * HOUR,
	requests: 10,
	claudeFamilyRequests: 10,
	pricedRequests: 10,
	unpricedRequests: 0,
	derivedPriceRequests: 0,
	partialUsageRequests: 0,
	costUsd: 38.2,
	basis: 'exact',
}

// ---------- status bar ----------

test('the status bar names a window that runs out, with its time, and warns', () => {
	const plan = planOf(windowOf({ status: 'runs_out', exhaustsAt: NOW + 2 * HOUR + 40 * MIN }))
	const bar = formatStatusBarPresentation({ synced: true, today, urgentWindow: pickUrgentWindow(plan, NOW, TZ), nowMs: NOW, timeZone: TZ })
	assert.equal(bar.text, '5h ~40% · out 17:40')
	assert.equal(bar.tone, 'warning')
	assert.equal(bar.icon, 'warning')
	assert.match(bar.tooltip, /5h 40% used \(est\.\), out 17:40 at 10\.0%\/h; weekly 30% used \(exact\)/)
	assert.match(bar.tooltip, /≈3\.5 full 5h windows left/)
})

test('a clamped tooltip keeps the refresh error and the waiting counts ahead of the window detail', () => {
	const plan = planOf(windowOf(), weekOf({ averageExhaustsAt: NOW + 40 * HOUR, averageProjectedAtResetPercent: null }))
	const bar = formatStatusBarPresentation({
		synced: true,
		today,
		urgentWindow: pickUrgentWindow(plan, NOW, TZ),
		waiting: { owner: 3, coordinator: 12, unknown: 7 },
		errorName: 'SomeVeryLongErrorNameThatKeepsGoing',
		nowMs: NOW,
		timeZone: TZ,
	})
	assert.ok(bar.tooltip.length <= 256)
	assert.match(bar.tooltip, /refresh failed \(SomeVeryLongErrorNameThatKeepsGoing\)/)
	assert.match(bar.tooltip, /12 waiting for the coordinator, 7 waiting, cause unknown/)
})

test('the tooltip stays within the 256 characters Orca accepts', () => {
	const plan = planOf(windowOf({ status: 'runs_out', exhaustsAt: NOW + HOUR }))
	const bar = formatStatusBarPresentation({
		synced: true,
		today,
		urgentWindow: pickUrgentWindow(plan, NOW, TZ),
		waiting: { owner: 3, coordinator: 12, unknown: 7 },
		errorName: 'SomeVeryLongErrorNameThatKeepsGoing',
		nowMs: NOW,
		timeZone: TZ,
	})
	assert.ok(bar.tooltip.length <= 256, `tooltip is ${bar.tooltip.length} characters`)
})

test('a run-out within 30 minutes is danger; an exhausted window shows its reset', () => {
	const soon = planOf(windowOf({ status: 'runs_out', exhaustsAt: NOW + 20 * MIN }))
	assert.equal(formatStatusBarPresentation({ synced: true, today, urgentWindow: pickUrgentWindow(soon, NOW, TZ), nowMs: NOW, timeZone: TZ }).tone, 'danger')
	const out = planOf(windowOf({ status: 'exhausted', current: { at: NOW, usedPercent: 100, basis: 'exact' } }))
	const bar = formatStatusBarPresentation({ synced: true, today, urgentWindow: pickUrgentWindow(out, NOW, TZ), nowMs: NOW, timeZone: TZ })
	assert.equal(bar.text, '5h out · resets 18:00')
	assert.equal(bar.tone, 'danger')
})

test('an exhausted weekly window outranks a 5 h run-out, and the earlier run-out wins between two', () => {
	const weeklyOut = windowOf({ windowMinutes: 10080, status: 'exhausted', current: { at: NOW, usedPercent: 100, basis: 'exact' }, resetsAt: NOW + 30 * HOUR })
	const plan = planOf(windowOf({ status: 'runs_out', exhaustsAt: NOW + HOUR }), weeklyOut)
	assert.equal(pickUrgentWindow(plan, NOW, TZ)?.label, 'wk')
	const weeklySoon = windowOf({ windowMinutes: 10080, status: 'runs_out', exhaustsAt: NOW + 30 * MIN, current: { at: NOW, usedPercent: 99, basis: 'exact' } })
	const both = planOf(windowOf({ status: 'runs_out', exhaustsAt: NOW + HOUR }), weeklySoon)
	const pick = pickUrgentWindow(both, NOW, TZ)
	assert.equal(pick?.label, 'wk')
	assert.equal(pick?.exhaustsAt, NOW + 30 * MIN)
	const weeklyLater = windowOf({ windowMinutes: 10080, status: 'runs_out', exhaustsAt: NOW + 2 * HOUR, current: { at: NOW, usedPercent: 99, basis: 'exact' } })
	const fiveFirst = pickUrgentWindow(planOf(windowOf({ status: 'runs_out', exhaustsAt: NOW + HOUR }), weeklyLater), NOW, TZ)
	assert.equal(fiveFirst?.label, '5h', 'the 5 h window wins when it runs out first, though the weekly one is fuller')
	assert.equal(fiveFirst?.exhaustsAt, NOW + HOUR)
})

test('an on-track window keeps today\'s spend, and no plan keeps the old text', () => {
	const bar = formatStatusBarPresentation({ synced: true, today, urgentWindow: pickUrgentWindow(planOf(windowOf()), NOW, TZ), nowMs: NOW, timeZone: TZ })
	assert.equal(bar.text, '5h ~40% · $38 today')
	assert.equal(bar.icon, 'gauge')
	assert.equal(formatStatusBarPresentation({ synced: true, today, urgentWindow: pickUrgentWindow(null, NOW, TZ) }).text, '$38 today')
	const idle = planOf(windowOf({ status: 'idle', current: null, startsAt: null, resetsAt: null, points: [] }), windowOf({ windowMinutes: 10080, current: null, status: 'idle', startsAt: null, resetsAt: null, points: [] }))
	assert.equal(pickUrgentWindow(idle, NOW, TZ), null)
})

// ---------- charts ----------

test('the projection runs from now at the current pace and stops at 100% used or the reset', () => {
	const g = burndownGeometry(windowOf({ status: 'runs_out', pace: { ...windowOf().pace, currentPctPerHour: 30 }, exhaustsAt: NOW + 2 * HOUR }))!
	assert.deepEqual(g.projection.at(-1), { at: NOW + 2 * HOUR, usedPercent: 100 })
	const slow = burndownGeometry(windowOf())!
	assert.deepEqual(slow.projection.at(-1), { at: NOW + 3 * HOUR, usedPercent: 70 })
	assert.equal(burndownGeometry(windowOf({ status: 'warming_up', pace: { ...windowOf().pace, currentPctPerHour: null } }))!.projection.length, 0)
	assert.equal(burndownGeometry(windowOf({ current: null })), null)
})

test('estimated readings draw their own dotted segment; exact ones do not', () => {
	const estimated = renderBurndownSvg(windowOf(), { nowMs: NOW, timeZone: TZ, title: 't' })
	assert.match(estimated, /class="estimated"/)
	assert.match(estimated, /class="dot current hollow"/)
	assert.match(estimated, /60% left est\./)
	const exact = renderBurndownSvg(windowOf({ current: { at: NOW, usedPercent: 40, basis: 'exact' } }), { nowMs: NOW, timeZone: TZ, title: 't' })
	assert.doesNotMatch(exact, /class="estimated"/)
	assert.match(exact, /60% left</)
})

test('a run-out draws the critical marker with its time, and the status names it', () => {
	const w = windowOf({ status: 'runs_out', exhaustsAt: NOW + 2 * HOUR })
	const svg = renderBurndownSvg(w, { nowMs: NOW, timeZone: TZ, title: 't' })
	assert.match(svg, /class="critical"/)
	assert.match(svg, /class="critical-label"[^>]*>⚠ 17:00</)
	assert.doesNotMatch(renderBurndownSvg(windowOf(), { nowMs: NOW, timeZone: TZ, title: 't' }), /critical/)
	const html = renderPlan({ status: 'ready', plan: { claude: planOf(w), codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW })
	assert.match(html, /⚠ Out ~17:00 · 1h 00m before reset/)
	assert.match(html, /15 fit · ≈3\.5 affordable/)
})

test('charts render at the measured pixel width, so text never scales with the panel', () => {
	for (const width of [220, 320, 1100]) {
		const svg = renderBurndownSvg(windowOf(), { nowMs: NOW, timeZone: TZ, title: 't', width })
		assert.match(svg, new RegExp(`width="${width}" height="184" viewBox="0 0 ${width} 184"`))
	}
	assert.match(renderBurndownSvg(windowOf(), { nowMs: NOW, timeZone: TZ, title: 't', width: 90 }), /width="220"/, 'clamped to the minimum')
	assert.match(renderDailySvg(budgetOf(), { nowMs: NOW, timeZone: TZ, width: 700 }), /width="700" height="132" viewBox="0 0 700 132"/)
	const html = readFileSync(new URL('../src/plugin/plan.html', import.meta.url), 'utf8')
	const svgRule = html.match(/svg\.chart \{[^}]*\}/)![0]
	assert.doesNotMatch(svgRule, /width: 100%|height: auto/)
	assert.match(html.match(/\.axis \{[^}]*\}/)![0], /font-size: 10px/)
})

test('x ticks sit on local hours and local midnight, and never crowd', () => {
	const at = Date.UTC(2026, 10, 26, 13, 10)
	const kolkata = timeTicks(at - 2 * HOUR, at + 3 * HOUR, 286, 'Asia/Kolkata', 'hours')
	assert.ok(kolkata.length > 0 && kolkata.every((t) => /^\d\d:00$/.test(t.label)))
	assert.equal(new Date(kolkata[0].at).getUTCMinutes(), 30, 'a +05:30 zone puts the hour on :30 UTC')
	const la = timeTicks(at - 4 * 24 * HOUR, at + 3 * 24 * HOUR, 286, 'America/Los_Angeles', 'days')
	assert.ok(la.every((t) => new Date(t.at).getUTCHours() === 8), 'Los Angeles midnight is 08:00 UTC in November')
	assert.equal(la[0].label, 'Mon')
	for (const plotWidth of [186, 274, 1054]) {
		const hours = timeTicks(at - 2 * HOUR, at + 3 * HOUR, plotWidth, TZ, 'hours')
		assert.ok(hours.length <= Math.floor(plotWidth / 44) + 1, `${hours.length} hour labels in ${plotWidth}px`)
		const days = timeTicks(at - 4 * 24 * HOUR, at + 3 * 24 * HOUR, plotWidth, TZ, 'days')
		assert.ok(days.length <= Math.floor(plotWidth / 40) + 1, `${days.length} day labels in ${plotWidth}px`)
		const month = monthTicks(30, plotWidth, 'Nov')
		assert.ok(month.length <= Math.floor(plotWidth / 28) + 1)
		assert.equal(month[0].label, 'Nov 1')
	}
})

test('dollar axes count from $0 in nice steps with one format', () => {
	assert.deepEqual(dollarTicks(674).map((t) => t.label), ['$0', '$250', '$500', '$750'])
	assert.deepEqual(dollarTicks(4200).map((t) => t.label), ['$0', '$2k', '$4k', '$6k'])
	assert.deepEqual(dollarTicks(0).map((t) => t.label), ['$0.00', '$0.50', '$1.00'])
})

function budgetOf(overrides: Partial<BudgetView> = {}): BudgetView {
	const start = Date.UTC(2026, 10, 1)
	return {
		generatedAt: NOW,
		timeZone: TZ,
		month: '2026-11',
		monthStartsAt: start,
		monthEndsAt: Date.UTC(2026, 11, 1),
		daysInMonth: 30,
		days: [
			{ date: '2026-11-01', startsAt: start, spentUsd: 10, cumulativeUsd: 10 },
			{ date: '2026-11-02', startsAt: start + 24 * HOUR, spentUsd: 5, cumulativeUsd: 15 },
		],
		capUsd: null,
		spentUsd: 15,
		remainingUsd: null,
		averageUsdPerDay: 7.5,
		cadenceUsdPerDay: 7.5,
		sustainableUsdPerDay: null,
		projectedMonthEndUsd: 225,
		status: 'no_cap',
		capReachedAt: null,
		capReachedProjected: false,
		...overrides,
	}
}

test('the budget chart draws the cap line only when a cap is set, and marks the crossing', () => {
	assert.doesNotMatch(renderCumulativeSvg(budgetOf(), { nowMs: NOW, timeZone: TZ }), /class="cap"/)
	const capped = renderCumulativeSvg(budgetOf({ capUsd: 100, status: 'crosses', capReachedAt: NOW + 5 * 24 * HOUR, capReachedProjected: true }), { nowMs: NOW, timeZone: TZ })
	assert.match(capped, /class="cap"/)
	assert.match(capped, /Cap \$100</)
	assert.match(capped, /class="critical"/)
})

test('daily bars: one per spending day, at most 24px wide, never thinner than 2px tall', () => {
	const tiny = budgetOf({ days: [...budgetOf().days, { date: '2026-11-03', startsAt: Date.UTC(2026, 10, 3), spentUsd: 0.01, cumulativeUsd: 15.01 }, { date: '2026-11-04', startsAt: Date.UTC(2026, 10, 4), spentUsd: 0, cumulativeUsd: 15.01 }] })
	const svg = renderDailySvg(tiny, { nowMs: NOW, timeZone: TZ, width: 1100 })
	const bars = [...svg.matchAll(/<path class="bar[^"]*" d="M([\d.]+),([\d.]+) V[\d.]+ Q[\d.]+,([\d.]+) [^"]*H([\d.]+) /g)]
	assert.equal(bars.length, 3, 'the zero day draws no bar')
	for (const [, left, , , rightInner] of bars) assert.ok(Number(rightInner) - Number(left) <= 24.05)
	const heights = bars.map(([, , base, top]) => Number(base) - Number(top))
	assert.ok(Math.min(...heights) >= 1.95, `heights ${heights.join(',')}`)
	const yLabels = [...svg.matchAll(/text-anchor="end">(\$[^<]+)</g)].map((m) => m[1])
	assert.ok(yLabels.length >= 3 && yLabels[0] === '$0', yLabels.join(','))
	const stops = JSON.parse(svg.match(/data-stops="([^"]*)"/)![1].replaceAll('&quot;', '"'))
	assert.equal(stops.length, 4)
	assert.deepEqual(stops[0].r, [['bar', '$10.00']])
	assert.equal(stops[0].h, 'Sun, Nov 1')
})

test('hover stops: readings, then the projection to the run-out; budget days carry the cadence after today', () => {
	const w = windowOf({ status: 'runs_out', pace: { ...windowOf().pace, currentPctPerHour: 30 }, exhaustsAt: NOW + 2 * HOUR })
	const stops = windowStops(w, NOW, TZ)
	const nowIndex = stops.findIndex((s) => s.at === NOW)
	assert.deepEqual(stops[nowIndex].rows[0], ['estimated', '~60% left · estimated'])
	assert.equal(stops[0].rows[0][1], '100% left · measured')
	assert.equal(stops[1].rows[0][1], '65% left · measured')
	assert.deepEqual(stops[1].rows[1], ['ideal', '67% even pace'])
	const future = stops.slice(nowIndex + 1)
	assert.ok(future.length > 0 && future.every((s) => s.rows[0][0] === 'projection'))
	assert.equal(future.at(-1)!.at, NOW + 2 * HOUR)
	assert.deepEqual(future.at(-1)!.rows.at(-1), ['critical', '⚠ Out'])
	assert.equal(future[0].header, '15:30')
	const slow = windowStops(windowOf(), NOW, TZ)
	assert.equal(slow.at(-1)!.at, NOW + 3 * HOUR, 'without a run-out the projection ends at the reset')
	assert.ok(!slow.some((s) => s.rows.some((r) => r[0] === 'critical')))

	const budget = budgetOf({ capUsd: 300 })
	const days = cumulativeStops(budget, NOW, TZ)
	assert.equal(days.length, 30)
	assert.deepEqual(days[1].rows, [['measured', '$15.00 total'], ['bar', '$5.00 that day'], ['cap', 'Cap $300']])
	assert.equal(days[1].header, 'Mon, Nov 2')
	assert.equal(days.at(-1)!.rows[0][1], '~$47.81 projected', '15 + 4.375 days x 7.50, in cents under 100 USD')
})

test('pace pills: red only over the sustainable pace, green under, neutral close to it', () => {
	assert.deepEqual(paceDelta(40, 20), { tone: 'bad', text: '▲ 100% over sustainable' })
	assert.deepEqual(paceDelta(16, 20), { tone: 'good', text: '▼ 20% under sustainable' })
	assert.equal(paceDelta(20.5, 20)!.tone, 'neutral')
	assert.equal(paceDelta(null, 20), null)
	assert.equal(paceDelta(10, 0), null)
	const noCap = renderPlan({ status: 'ready', plan: { claude: null, codex: null, budget: budgetOf({ cadenceUsdPerDay: 15 }), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW })
	assert.match(noCap, /class="pill neutral">▲ 100% vs month avg</)
})

test('every chart is focusable with a summary, and gradient ids do not collide', () => {
	const html = renderPlan({ status: 'ready', plan: { claude: planOf(windowOf()), codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW, widths: { five: 400 } })
	const plots = [...html.matchAll(/<div class="plot" data-chart="(\w+)"[^>]*tabindex="0"[^>]*aria-label="([^"]+)"/g)]
	assert.deepEqual(plots.map((m) => m[1]), ['five', 'weekly', 'cumulative', 'daily'])
	assert.match(plots[0][2], /Claude 5 h window burndown\. ~60% left, estimated\. Resets 18:00\./)
	const ids = [...html.matchAll(/linearGradient id="([^"]+)"/g)].map((m) => m[1])
	assert.equal(new Set(ids).size, ids.length)
	assert.match(html, /data-chart="five"[^>]*>[^]*?width="400"/)
	assert.ok([...html.matchAll(/data-stops="([^"]*)"/g)].every((m) => m[1].length > 2))
})

test('the panel explains missing data instead of drawing empty charts, and escapes text', () => {
	assert.match(renderPlan({ status: 'syncing', plan: null, timeZone: TZ }, { provider: 'claude', nowMs: NOW }), /Syncing/)
	assert.match(renderPlan(null, { provider: 'claude', nowMs: NOW }), /Loading…/, 'no answer yet is loading, not syncing')
	const failedFirst = renderPlan({ status: 'error', errorName: 'unavailable', plan: null, timeZone: TZ }, { provider: 'claude', nowMs: NOW })
	assert.match(failedFirst, /Plan refresh failed \(unavailable\)\. Refresh to retry\./, 'an error before the first plan is shown, not hidden behind "Syncing"')
	assert.match(renderPlan({ status: 'ready', plan: { claude: null, codex: null, budget: budgetOf({ capUsd: 100 }), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW, capNotice: 'Cap not saved: <busy>' }), /role="alert">Cap not saved: &lt;busy&gt;</)
	const noCodexbar = renderPlan({ status: 'ready', plan: { claude: null, codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW })
	assert.match(noCodexbar, /No CodexBar history found/)
	assert.match(noCodexbar, /Monthly cost/)
	const error = renderPlan({ status: 'error', errorName: '<b>x</b>', plan: { claude: null, codex: null, budget: budgetOf(), errors: { codexbar: 'CodexBar history claude.json is not valid JSON', cap: null } }, timeZone: TZ }, { provider: 'codex', nowMs: NOW })
	assert.match(error, /&lt;b&gt;x&lt;\/b&gt;/)
	assert.match(error, /claude\.json is not valid JSON/)
	const idle = planOf(windowOf({ status: 'idle', current: null, startsAt: null, resetsAt: null, points: [] }))
	assert.match(renderPlan({ status: 'ready', plan: { claude: idle, codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW }), /No active window\. Starts with your next message\./)
})

test('DST: a skipped hour is not labeled twice, and a day whose midnight DST skips starts at the transition', () => {
	// New York springs forward at 02:00 on 2026-03-08: 01:00 is followed by 03:00.
	const ny = timeTicks(Date.UTC(2026, 2, 8, 4), Date.UTC(2026, 2, 8, 9), 600, 'America/New_York', 'hours')
	assert.deepEqual(ny.map((t) => t.label), ['23:00', '00:00', '01:00', '03:00', '04:00', '05:00'])
	assert.equal(new Set(ny.map((t) => t.at)).size, ny.length)
	const nyWide = timeTicks(Date.UTC(2026, 2, 8, 4), Date.UTC(2026, 2, 8, 12), 200, 'America/New_York', 'hours')
	assert.ok(nyWide.every((t) => /^\d\d:00$/.test(t.label)) && new Set(nyWide.map((t) => t.label)).size === nyWide.length, nyWide.map((t) => t.label).join(','))
	// Santiago skips 2026-09-06 00:00 (clocks jump to 01:00): the day starts at 04:00Z, local 01:00.
	assert.equal(localMidnight(2026, 9, 6, 'America/Santiago'), Date.UTC(2026, 8, 6, 4))
	assert.equal(localMidnight(2026, 3, 8, 'America/Havana'), Date.UTC(2026, 2, 8, 5))
	assert.equal(localMidnight(2026, 11, 26, 'America/Los_Angeles'), Date.UTC(2026, 10, 26, 8))
	const days = timeTicks(Date.UTC(2026, 8, 3, 12), Date.UTC(2026, 8, 9, 12), 600, 'America/Santiago', 'days')
	assert.equal(new Set(days.map((t) => t.label)).size, days.length, days.map((t) => t.label).join(','))
})

test('a 25-hour day ends at the next local midnight, not 24 hours later', () => {
	// New York falls back on 2026-11-01: that day lasts 25 hours.
	const tz = 'America/New_York'
	const start = localMidnight(2026, 11, 1, tz)
	const next = localMidnight(2026, 11, 2, tz)
	assert.equal(next - start, 25 * HOUR)
	const budget = budgetOf({ timeZone: tz, monthStartsAt: start, monthEndsAt: localMidnight(2026, 12, 1, tz), days: [{ date: '2026-11-01', startsAt: start, spentUsd: 10, cumulativeUsd: 10 }, { date: '2026-11-02', startsAt: next, spentUsd: 5, cumulativeUsd: 15 }] })
	assert.equal(cumulativeStops(budget, NOW, tz)[0].at, next)
})

test('the load queue runs requests in order, coalesces queued reloads, and survives a failing step', async () => {
	const seen: string[] = []
	let fail = true
	let release: () => void = () => {}
	const queue = createLoadQueue(async (input: unknown) => {
		seen.push(input === undefined ? 'reload' : JSON.stringify(input))
		if (fail) {
			fail = false
			await new Promise<void>((resolve) => (release = resolve))
			throw new Error('render blew up')
		}
	})
	const errors: unknown[] = []
	queue.onError = (error: unknown) => errors.push(error)
	const first = queue.load()
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.deepEqual(seen, ['reload'], 'the first reload is running')
	const runs = [queue.load(), queue.load(), queue.load({ capUsd: 5 }), queue.load()]
	release()
	await Promise.all([first, ...runs])
	assert.deepEqual(seen, ['reload', 'reload', '{"capUsd":5}'], 'reloads asked for while one runs merge into one; the cap write runs in order')
	assert.equal(errors.length, 1)
	await queue.load()
	assert.equal(seen.length, 4, 'a failure does not jam later loads')
})

test('the load queue survives an error handler that throws', async () => {
	let calls = 0
	const queue = createLoadQueue(async () => {
		calls += 1
		if (calls === 1) throw new Error('render blew up')
	})
	queue.onError = () => {
		throw new Error('handler blew up')
	}
	await queue.load()
	await queue.load({ capUsd: 5 })
	assert.equal(calls, 2)
})

// ---------- weekly: two projections and the 5 h windows ----------

const WEEK_START = NOW - 4 * 24 * HOUR
const WEEK_RESET = NOW + 3 * 24 * HOUR
function weekOf(overrides: Partial<WindowBurndown> = {}): WindowBurndown {
	return windowOf({
		windowMinutes: 10080,
		startsAt: WEEK_START,
		resetsAt: WEEK_RESET,
		current: { at: NOW, usedPercent: 50, basis: 'exact' },
		points: [
			{ at: WEEK_START, usedPercent: 0, basis: 'exact' },
			{ at: NOW - 24 * HOUR, usedPercent: 10, basis: 'exact' },
			{ at: NOW, usedPercent: 50, basis: 'exact' },
		],
		pace: { currentPctPerHour: 50 / 30, averagePctPerHour: 50 / 96, sustainablePctPerHour: 50 / 72, currentUsdPerHour: null, averageUsdPerHour: null },
		status: 'runs_out',
		exhaustsAt: NOW + 30 * HOUR,
		projectedAtResetPercent: 170,
		averageExhaustsAt: null,
		averageProjectedAtResetPercent: 87.5,
		...overrides,
	})
}

type Win = PlanView['fiveHourWindows'][number]
const win = (start: number, hours: number, overrides: Partial<Win> = {}): Win => ({ startsAt: start, endsAt: start + hours * HOUR, basis: 'exact', open: false, weeklyUsedPercent: 4, peakFiveHourPercent: 60, ...overrides })
const WINDOWS: Win[] = [
	win(NOW - 30 * HOUR, 5),
	win(NOW - 25 * HOUR + 10 * MIN, 5, { basis: 'estimated', peakFiveHourPercent: null }),
	win(NOW - 2 * HOUR, 5, { open: true, weeklyUsedPercent: 0.3 }),
]

const weeklySvg = (w: WindowBurndown, windows: Win[] = WINDOWS, width = 600) => renderBurndownSvg(w, { nowMs: NOW, timeZone: TZ, title: 't', width, fiveHourWindows: windows })
const stopsOf = (svg: string) => JSON.parse(svg.match(/data-stops="([^"]*)"/)![1]!.replaceAll('&quot;', '"').replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&#39;', "'"))

test('the weekly chart draws one strip mark per 5 h window: solid when sampled, dotted when estimated, the open one to its reset', () => {
	for (const width of [286, 600, 1054]) {
		const svg = weeklySvg(weekOf(), WINDOWS, width)
		assert.match(svg, new RegExp(`width="${width}" height="194"`))
		const marks = [...svg.matchAll(/<(rect|line) class="(win[^"]*)" ([^>]*)data-start="(\d+)" data-end="(\d+)" data-basis="(\w+)" data-open="(\w+)"/g)]
		assert.deepEqual(marks.map((m) => [m[1], m[2], Number(m[4]), m[6], m[7]]), [
			['rect', 'win', WINDOWS[0]!.startsAt, 'exact', 'false'],
			['line', 'win est', WINDOWS[1]!.startsAt, 'estimated', 'false'],
			['rect', 'win open', WINDOWS[2]!.startsAt, 'exact', 'true'],
		])
		const box = (m: RegExpMatchArray) => (m[1] === 'rect' ? [Number(m[3]!.match(/x="([\d.]+)"/)![1]), Number(m[3]!.match(/width="([\d.]+)"/)![1])] : [Number(m[3]!.match(/x1="([\d.]+)"/)![1]) - 1, Number(m[3]!.match(/x2="([\d.]+)"/)![1]) - Number(m[3]!.match(/x1="([\d.]+)"/)![1]) + 2])
		const boxes = marks.map(box)
		for (let i = 1; i < boxes.length; i += 1) assert.ok(boxes[i - 1]![0]! + boxes[i - 1]![1]! + 1 <= boxes[i]![0]! + 0.05, `gap at ${width}px`)
		assert.ok(boxes.every(([, w]) => w! >= 2.95))
		const nowX = Number(svg.match(/<line class="now" x1="([\d.]+)"/)![1])
		assert.ok(boxes[2]![0]! + boxes[2]![1]! > nowX, 'the open window runs past now')
		assert.equal((svg.match(/class="win-col"/g) ?? []).length, 1)
	}
	assert.doesNotMatch(renderBurndownSvg(windowOf(), { nowMs: NOW, timeZone: TZ, title: 't', fiveHourWindows: WINDOWS }), /class="win/, 'the 5 h chart has no strip')
	const none = weeklySvg(weekOf(), [])
	assert.doesNotMatch(none, /class="win|class="band"/)
})

test('every 5 h window is reachable by a stop that carries its rows; stops outside a window carry none', () => {
	const stops = stopsOf(weeklySvg(weekOf()))
	for (const w of WINDOWS) {
		const when = fiveHourWindowRows(w, TZ)[0]![1]
		assert.ok(stops.some((s: { r: string[][]; band?: number }) => s.band !== undefined && s.r.some((r) => r[1] === when)), `a stop names ${when}`)
	}
	const named = stops.filter((s: { r: string[][] }) => s.r.some((r) => r[0]!.startsWith('win')))
	assert.ok(named.length >= WINDOWS.length)
	assert.ok(stops.filter((s: { band?: number }) => s.band === undefined).every((s: { r: string[][] }) => !s.r.some((r) => r[0]!.startsWith('win'))))
	const xs = stops.map((s: { x: number }) => s.x)
	assert.deepEqual(xs, [...xs].sort((a: number, b: number) => a - b), 'stops stay in time order')
})

test('5 h window rows name the span, the weekly share, the peak and the basis', () => {
	const at = Date.UTC(2026, 10, 26, 14, 5)
	assert.deepEqual(fiveHourWindowRows(win(at, 5, { weeklyUsedPercent: 12, peakFiveHourPercent: 87 }), TZ), [
		['win', '5 h window Thu 14:05 – 19:05'],
		['win', '~12% of weekly · 5 h peak 87% · exact'],
	])
	assert.deepEqual(fiveHourWindowRows(win(Date.UTC(2026, 10, 26, 22, 10), 5, { basis: 'estimated', peakFiveHourPercent: null, weeklyUsedPercent: 12, open: true }), TZ), [
		['win est open', '5 h window Thu 22:10 – Fri 03:10 · open'],
		['win est open', '~12% of weekly · estimated'],
	])
	assert.equal(fiveHourWindowRows(win(at, 5, { weeklyUsedPercent: 0.3 }), TZ)[1]![1], '<1% of weekly · 5 h peak 60% · exact')
	assert.equal(fiveHourWindowRows(win(at, 5, { weeklyUsedPercent: null, peakFiveHourPercent: null }), TZ)[1]![1], 'weekly use n/a · exact')
})

test('weekly projections: two dashed lines, and run-out rules by case', () => {
	const rules = (svg: string) => (svg.match(/class="critical-rule"/g) ?? []).length
	const only24 = weeklySvg(weekOf())
	assert.match(only24, /<path class="projection" /)
	assert.match(only24, /<path class="projection avg" /)
	assert.equal(rules(only24), 1)
	assert.match(only24, /class="critical-label"[^>]*>⚠ Fri 21:00 · 24 h</)
	assert.match(only24, /class="axis proj-label"[^>]*>avg</, 'the line that lasts to the reset is named at its end')
	const neither = weeklySvg(weekOf({ status: 'on_track', exhaustsAt: null, projectedAtResetPercent: 80 }))
	assert.equal(rules(neither), 0)
	const bothNear = weeklySvg(weekOf({ averageExhaustsAt: NOW + 60 * HOUR }))
	assert.equal(rules(bothNear), 2)
	assert.equal((bothNear.match(/class="critical-label"/g) ?? []).length, 1, 'under 120 px apart only the earlier is labelled')
	const bothFar = weeklySvg(weekOf({ averageExhaustsAt: NOW + 60 * HOUR }), WINDOWS, 1054)
	assert.match(bothFar, />⚠ Fri 21:00 · 24 h</)
	assert.match(bothFar, />⚠ Sun 03:00 · avg</)
	const bothClose = weeklySvg(weekOf({ averageExhaustsAt: NOW + 30 * HOUR + 40 * MIN }))
	assert.equal(rules(bothClose), 1, 'run-outs within the hour merge')
	assert.match(bothClose, /class="critical-label"[^>]*>⚠ Fri 21:00</)
	assert.doesNotMatch(renderBurndownSvg(windowOf(), { nowMs: NOW, timeZone: TZ, title: 't' }), /projection avg/, 'the 5 h window keeps one projection')
	const future = stopsOf(only24).filter((s: { r: string[][] }) => s.r[0]![0] === 'projection')
	assert.deepEqual(future[0].r.slice(0, 2).map((r: string[]) => r[1]!.replace(/^~\d+% left · /, '')), ['24 h pace', 'window average'])
	assert.ok(future.some((s: { r: string[][] }) => s.r.some((r) => r[1] === '⚠ Out · 24 h pace')))
	assert.ok(future.some((s: { r: string[][] }) => s.r[0]![1] === 'Out · 24 h pace'), 'after the 24 h line runs out its row says so')
})

test('weekly status wording: both, one, or neither projection running out', () => {
	assert.deepEqual(statusLine(weekOf(), NOW, TZ), { tone: 'warn', text: '⚠ Out ~Fri 21:00 (24 h) · on track (avg)' })
	assert.deepEqual(statusLine(weekOf({ status: 'on_track', exhaustsAt: null, projectedAtResetPercent: 80, averageExhaustsAt: NOW + 60 * HOUR, averageProjectedAtResetPercent: 120 }), NOW, TZ), {
		tone: 'warn',
		text: '⚠ Out ~Sun 03:00 (avg) · on track (24 h)',
	})
	assert.deepEqual(statusLine(weekOf({ averageExhaustsAt: NOW + 60 * HOUR }), NOW, TZ), { tone: 'critical', text: '⚠ Out ~Fri 21:00 (24 h) · ~Sun 03:00 (avg)' })
	assert.deepEqual(statusLine(weekOf({ averageExhaustsAt: NOW + 30 * HOUR + 20 * MIN }), NOW, TZ), { tone: 'critical', text: '⚠ Out ~Fri 21:00 · 42h 00m before reset' })
	assert.deepEqual(statusLine(weekOf({ status: 'on_track', exhaustsAt: null, projectedAtResetPercent: 80 }), NOW, TZ), { tone: 'ok', text: 'On track · ~13% left at reset' }, 'the lower of the two at the reset')
	const html = renderPlan({ status: 'ready', plan: { claude: { ...planOf(windowOf(), weekOf()), fiveHourWindows: WINDOWS }, codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW })
	assert.match(html, /class="status warn"/)
	assert.match(html, /<summary>5 h windows<\/summary>/)
	assert.match(html, /3 5 h windows\. Arrow keys/)
	assert.match(html, /<span class="key win est"><\/span>5 h window \(est\.\)/)
	assert.match(html, /At 60 min pace/)
	const plain = renderPlan({ status: 'ready', plan: { claude: planOf(windowOf(), weekOf()), codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW })
	assert.doesNotMatch(plain, /5 h windows<\/summary>|key win/)
})

test('a held weekly reading draws no average projection, matching the engine', () => {
	const held = weekOf({
		status: 'uncalibrated',
		current: { at: NOW, usedPercent: 50, basis: 'held' },
		exhaustsAt: null,
		projectedAtResetPercent: null,
		averageExhaustsAt: null,
		averageProjectedAtResetPercent: null,
	})
	assert.doesNotMatch(weeklySvg(held, []), /class="projection avg"/)
	assert.ok(stopsOf(weeklySvg(held, [])).every((s: { r: string[][] }) => s.r[0]?.[0] !== 'projection avg'))
	const bar = formatStatusBarPresentation({ synced: true, today, urgentWindow: pickUrgentWindow(planOf(windowOf(), held), NOW, TZ), nowMs: NOW, timeZone: TZ })
	assert.doesNotMatch(bar.tooltip, /avg \d/, 'the tooltip names no average pace the engine did not project')
})

test('a window whose only stop sits at its end still gets a stop of its own', () => {
	// The 24 h-ago reading sits exactly where the first window ends and the second begins.
	const windows = [win(NOW - 29 * HOUR, 5), win(NOW - 24 * HOUR, 5, { basis: 'estimated', peakFiveHourPercent: null })]
	const stops = stopsOf(weeklySvg(weekOf(), windows))
	for (const w of windows) {
		const when = fiveHourWindowRows(w, TZ)[0]![1]
		assert.ok(stops.some((s: { r: string[][] }) => s.r.some((r) => r[1] === when)), `a stop names ${when}`)
	}
})
