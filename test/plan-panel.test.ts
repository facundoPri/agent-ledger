import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BudgetView } from '../src/engine/budget.ts'
import type { PlanView, WindowBurndown } from '../src/engine/plan.ts'
import { formatStatusBarPresentation, pickUrgentWindow, type TodaySpendSummary } from '../src/engine/status.ts'
import { burndownGeometry, renderBudgetSvg, renderBurndownSvg, renderPlan } from '../src/plugin/plan-chart.js'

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
	assert.match(estimated, /60% left est\./)
	const exact = renderBurndownSvg(windowOf({ current: { at: NOW, usedPercent: 40, basis: 'exact' } }), { nowMs: NOW, timeZone: TZ, title: 't' })
	assert.doesNotMatch(exact, /class="estimated"/)
	assert.match(exact, /60% left</)
})

test('a run-out draws the critical marker and the badge names the time', () => {
	const w = windowOf({ status: 'runs_out', exhaustsAt: NOW + 2 * HOUR })
	assert.match(renderBurndownSvg(w, { nowMs: NOW, timeZone: TZ, title: 't' }), /class="critical"/)
	const html = renderPlan({ status: 'ready', plan: { claude: planOf(w), codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW })
	assert.match(html, /⚠ Out ~17:00 · 1h 00m before reset/)
	assert.match(html, /15 fit · ≈3\.5 affordable/)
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
	assert.doesNotMatch(renderBudgetSvg(budgetOf(), { nowMs: NOW }).cumulative, /class="cap"/)
	const capped = renderBudgetSvg(budgetOf({ capUsd: 100, status: 'crosses', capReachedAt: NOW + 5 * 24 * HOUR, capReachedProjected: true }), { nowMs: NOW }).cumulative
	assert.match(capped, /class="cap"/)
	assert.match(capped, /Cap \$100</)
	assert.match(capped, /class="critical"/)
	const daily = renderBudgetSvg(budgetOf(), { nowMs: NOW }).daily
	assert.equal((daily.match(/<rect/g) ?? []).length, 2)
})

test('the panel explains missing data instead of drawing empty charts, and escapes text', () => {
	assert.match(renderPlan({ status: 'syncing', plan: null, timeZone: TZ }, { provider: 'claude', nowMs: NOW }), /Syncing/)
	const noCodexbar = renderPlan({ status: 'ready', plan: { claude: null, codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW })
	assert.match(noCodexbar, /No CodexBar history found/)
	assert.match(noCodexbar, /Monthly cost/)
	const error = renderPlan({ status: 'error', errorName: '<b>x</b>', plan: { claude: null, codex: null, budget: budgetOf(), errors: { codexbar: 'CodexBar history claude.json is not valid JSON', cap: null } }, timeZone: TZ }, { provider: 'codex', nowMs: NOW })
	assert.match(error, /&lt;b&gt;x&lt;\/b&gt;/)
	assert.match(error, /claude\.json is not valid JSON/)
	const idle = planOf(windowOf({ status: 'idle', current: null, startsAt: null, resetsAt: null, points: [] }))
	assert.match(renderPlan({ status: 'ready', plan: { claude: idle, codex: null, budget: budgetOf(), errors: NO_ERRORS }, timeZone: TZ }, { provider: 'claude', nowMs: NOW }), /No active window\. Starts with your next message\./)
})
