import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PlanView, WindowBurndown } from '../src/engine/plan.ts'
import { formatStatusBarPresentation, pickUrgentWindow, type TodaySpendSummary } from '../src/engine/status.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const NOW = Date.UTC(2026, 10, 26, 15)
const TZ = 'UTC'

function windowOf(overrides: Partial<WindowBurndown> = {}): WindowBurndown {
	const w: Omit<WindowBurndown, 'reading'> & { reading?: WindowBurndown['reading'] } = {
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
		spentUsd: 180,
		...overrides,
	}
	const reading = w.current === null ? null : { usedPercent: w.current.usedPercent, at: w.current.at, source: 'statusline' as const }
	return { ...w, reading: 'reading' in overrides ? overrides.reading! : reading }
}

function planOf(fiveHour: WindowBurndown, weekly: WindowBurndown = windowOf({ windowMinutes: 10080, current: { at: NOW, usedPercent: 30, basis: 'exact' }, resetsAt: NOW + 3 * 24 * HOUR, startsAt: NOW - 4 * 24 * HOUR })): PlanView {
	return {
		provider: 'claude',
		generatedAt: NOW,
		fiveHour,
		weekly,
		fiveHourAllowance: { byTime: 15, byWeeklyBudget: 3.5, weeklyPercentPerFiveHour: 20, weeklyRunsOut: null },
		outsideUseShare: null,
		calibrationIntervals: { fiveHour: 10, weekly: 10 },
		fiveHourWindows: [],
	}
}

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
	assert.equal(bar.text, '5h 40% · out 17:40')
	assert.equal(bar.tone, 'warning')
	assert.equal(bar.icon, 'warning')
	assert.match(bar.tooltip, /5h 40% used, out 17:40 at 10\.0%\/h; weekly 30% used, /)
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
	assert.equal(bar.text, '5h 40% · $38 today')
	assert.equal(bar.icon, 'gauge')
	assert.equal(formatStatusBarPresentation({ synced: true, today, urgentWindow: pickUrgentWindow(null, NOW, TZ) }).text, '$38 today')
	const idle = planOf(windowOf({ status: 'idle', current: null, startsAt: null, resetsAt: null, points: [] }), windowOf({ windowMinutes: 10080, current: null, status: 'idle', startsAt: null, resetsAt: null, points: [] }))
	assert.equal(pickUrgentWindow(idle, NOW, TZ), null)
})

test('a window with no current reading is never named, and the tooltip says so instead of a percent', () => {
	const plan = planOf(windowOf({ reading: null, status: 'uncalibrated', current: { at: NOW, usedPercent: 0, basis: 'held' } }), weekOf({ reading: null }))
	assert.equal(pickUrgentWindow(plan, NOW, TZ), null)
	const one = pickUrgentWindow(planOf(windowOf({ reading: null }), weekOf()), NOW, TZ)!
	assert.equal(one.label, 'wk')
	assert.match(one.detail, /^5h no current reading, resets 18:00; weekly 50% used/)
})

