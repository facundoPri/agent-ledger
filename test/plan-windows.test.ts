import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NO_SUBSCRIPTION_SOURCES } from '../src/adapters/subscriptions.ts'
import type { Request, Thread, WindowSample } from '../src/domain.ts'
import { buildPlanView, buildWindowBurndown, deriveFiveHourWindows, indexSpend, type SpendPoint } from '../src/engine/plan.ts'
import { formatStatusBarPresentation, pickUrgentWindow, type TodaySpendSummary } from '../src/engine/status.ts'
import type { PlanView } from '../src/engine/plan.ts'
import { buildPlanData, formatPlanView, planSpend, type PlanSources } from '../src/plan-cli.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 10, 26, 12, 0)
const TZ = 'UTC'
const today: TodaySpendSummary = { dayStartMs: NOW - 12 * HOUR, dayEndMs: NOW + 12 * HOUR, requests: 1, claudeFamilyRequests: 1, pricedRequests: 1, unpricedRequests: 0, derivedPriceRequests: 0, partialUsageRequests: 0, costUsd: 5, basis: 'exact' }

function sample(windowMinutes: 300 | 10080, at: number, usedPercent: number, resetsAt: number): WindowSample {
	return { provider: 'claude', account: 'acct', windowMinutes, at, usedPercent, resetsAt, source: 'statusline' }
}

// ---------- two weekly projections ----------

// The weekly window opened 96 h ago and resets in 72 h. Two exact readings: 24 h ago and now.
const WEEK_RESET = NOW + 3 * DAY
function weeklyAt(dayAgo: number, now: number) {
	return buildWindowBurndown(10080, [sample(10080, NOW - DAY, dayAgo, WEEK_RESET), sample(10080, NOW, now, WEEK_RESET)], indexSpend([]), NOW, null)
}

function planWith(weekly: ReturnType<typeof weeklyAt>): PlanView {
	const fiveHour = buildWindowBurndown(300, [], indexSpend([]), NOW, null)
	return {
		provider: 'claude' as const,
		generatedAt: NOW,
		fiveHour,
		weekly,
		fiveHourAllowance: null,
		outsideUseShare: null,
		calibrationIntervals: { fiveHour: 0, weekly: 0 },
		fiveHourWindows: [],
	}
}

test('weekly projections: neither pace runs out', () => {
	const w = weeklyAt(15, 20)
	assert.equal(w.exhaustsAt, null)
	assert.equal(w.averageExhaustsAt, null)
	assert.ok(Math.abs(w.averageProjectedAtResetPercent! - (20 + (20 / 96) * 72)) < 1e-9)
	const pick = pickUrgentWindow(planWith(w), NOW, TZ)!
	assert.equal(pick.state, 'ok')
	assert.equal(pick.pace, null)
})

test('weekly projections: only the 24 h pace runs out, a warning that names it', () => {
	const w = weeklyAt(10, 50)
	assert.equal(w.status, 'runs_out')
	assert.ok(Math.abs(w.exhaustsAt! - (NOW + 30 * HOUR)) < 1000)
	assert.equal(w.averageExhaustsAt, null, 'at 50% over 96 h the average pace lasts past the reset')
	const pick = pickUrgentWindow(planWith(w), NOW, TZ)!
	assert.deepEqual([pick.state, pick.pace], ['runs_out', '24 h'])
	const bar = formatStatusBarPresentation({ synced: true, today, urgentWindow: pick, nowMs: NOW, timeZone: TZ })
	assert.equal(bar.text, 'wk 50% · out Fri 18:00 (24 h)')
	assert.equal(bar.tone, 'warning')
	assert.match(bar.tooltip, /24 h pace 1\.7%\/h out Fri 18:00, avg 0\.5%\/h 13% left at reset/)
})

test('weekly projections: only the window average runs out after a quiet day', () => {
	const w = weeklyAt(70, 70)
	assert.equal(w.status, 'on_track', 'the status follows the 24 h pace')
	assert.equal(w.exhaustsAt, null)
	const expected = NOW + (30 / (70 / 96)) * HOUR
	assert.ok(Math.abs(w.averageExhaustsAt! - expected) < 1000)
	const pick = pickUrgentWindow(planWith(w), NOW, TZ)!
	assert.deepEqual([pick.state, pick.pace], ['runs_out', 'avg'])
	assert.equal(pick.exhaustsAt, w.averageExhaustsAt)
	const bar = formatStatusBarPresentation({ synced: true, today, urgentWindow: pick, nowMs: NOW, timeZone: TZ })
	assert.match(bar.text, / \(avg\)$/)
	assert.equal(bar.tone, 'warning')
})

test('weekly projections: both run out; the earlier one counts and no pace is named', () => {
	const w = weeklyAt(40, 80)
	assert.ok(w.exhaustsAt !== null && w.averageExhaustsAt !== null)
	assert.ok(w.exhaustsAt < w.averageExhaustsAt)
	const pick = pickUrgentWindow(planWith(w), NOW, TZ)!
	assert.deepEqual([pick.state, pick.pace, pick.exhaustsAt], ['runs_out', null, w.exhaustsAt])
	// 40% in the last 24 h leaves 20% for 12 h: Fri 00:00.
	assert.equal(formatStatusBarPresentation({ synced: true, today, urgentWindow: pick, nowMs: NOW, timeZone: TZ }).text, 'wk 80% · out Fri 00:00')
})

test('weekly projections: the two paces agree when the window ran evenly', () => {
	// 60% over 72 h before, 20 more in the last 24 h: both paces are 80% / 96 h.
	const w = weeklyAt(60, 80)
	assert.ok(Math.abs(w.pace.currentPctPerHour! - w.pace.averagePctPerHour!) < 1e-9)
	assert.ok(w.exhaustsAt !== null && Math.abs(w.exhaustsAt - w.averageExhaustsAt!) < 1000)
	assert.equal(pickUrgentWindow(planWith(w), NOW, TZ)!.pace, null)
})

test('the 5 h window keeps a single projection: its average never names a pace', () => {
	const reset = NOW + 3 * HOUR
	const five = buildWindowBurndown(300, [sample(300, NOW - HOUR, 20, reset), sample(300, NOW, 80, reset)], indexSpend([]), NOW, null)
	assert.ok(five.exhaustsAt !== null)
	const pick = pickUrgentWindow({ ...planWith(weeklyAt(15, 20)), fiveHour: five }, NOW, TZ)!
	assert.deepEqual([pick.label, pick.pace], ['5h', null])
})

// ---------- 5 h windows inside the weekly window ----------

const WEEK_START = NOW - 4 * DAY
function weeklyWith(spend: SpendPoint[], rate: number | null = null) {
	return buildWindowBurndown(10080, [sample(10080, NOW - HOUR, 30, WEEK_RESET)], indexSpend(spend), NOW, rate)
}
const derive = (five: WindowSample[], spend: SpendPoint[], rate: number | null = null) => deriveFiveHourWindows(five, indexSpend(spend), weeklyWith(spend, rate), NOW)

test('5 h windows without samples start at the first use after the previous one ended, and are estimated', () => {
	const t = WEEK_START + 10 * HOUR
	const spend = [{ at: t, costUsd: 1 }, { at: t + 2 * HOUR, costUsd: 1 }, { at: t + 5 * HOUR + 30 * MIN, costUsd: 1 }]
	const windows = derive([], spend)
	assert.deepEqual(
		windows.map((w) => [w.startsAt - WEEK_START, w.endsAt - WEEK_START, w.basis, w.peakFiveHourPercent]),
		[
			[10 * HOUR, 15 * HOUR, 'estimated', null],
			[15 * HOUR + 30 * MIN, 20 * HOUR + 30 * MIN, 'estimated', null],
		],
	)
	assert.ok(windows.every((w) => !w.open))
})

test('two back-to-back sampled windows stay separate and keep their peak readings', () => {
	const r1 = NOW - 20 * HOUR
	const r2 = r1 + 5 * HOUR + 10 * MIN
	const five = [sample(300, r1 - 4 * HOUR, 30, r1), sample(300, r1 - HOUR, 72, r1), sample(300, r2 - 3 * HOUR, 55, r2)]
	const windows = derive(five, [{ at: r1 - 4 * HOUR, costUsd: 2 }])
	assert.deepEqual(
		windows.map((w) => [w.startsAt, w.endsAt, w.basis, w.peakFiveHourPercent]),
		[
			[r1 - 5 * HOUR, r1, 'exact', 72],
			[r2 - 5 * HOUR, r2, 'exact', 55],
		],
	)
})

test('a long gap without use has no window, and the open window runs to its reset', () => {
	const early = WEEK_START + 2 * HOUR
	const late = NOW - HOUR
	const windows = derive([], [{ at: early, costUsd: 1 }, { at: late, costUsd: 1 }])
	assert.equal(windows.length, 2)
	assert.equal(windows[0]!.endsAt, early + 5 * HOUR)
	assert.equal(windows[1]!.startsAt, late)
	assert.equal(windows[1]!.endsAt, late + 5 * HOUR, 'past now')
	assert.deepEqual(windows.map((w) => w.open), [false, true])
})

test('a 5 h reset mid-week: the sampled window ends there, and the next use after it opens an estimated one', () => {
	const reset = NOW - 30 * HOUR
	const five = [sample(300, reset - 2 * HOUR, 64, reset)]
	// Use inside the sampled window, then 3 h after its reset.
	const spend = [{ at: reset - 3 * HOUR, costUsd: 4 }, { at: reset + 3 * HOUR, costUsd: 1 }]
	const windows = derive(five, spend)
	assert.deepEqual(
		windows.map((w) => [w.startsAt, w.endsAt, w.basis]),
		[
			[reset - 5 * HOUR, reset, 'exact'],
			[reset + 3 * HOUR, reset + 8 * HOUR, 'estimated'],
		],
	)
})

test('an estimated window stops where the next sampled one starts', () => {
	const reset = NOW - 10 * HOUR
	const windows = derive([sample(300, reset - HOUR, 40, reset)], [{ at: reset - 7 * HOUR, costUsd: 1 }])
	assert.deepEqual(windows.map((w) => [w.startsAt, w.endsAt, w.basis]), [
		[reset - 7 * HOUR, reset - 5 * HOUR, 'estimated'],
		[reset - 5 * HOUR, reset, 'exact'],
	])
})

test('the weekly reset bounds the list: last week, rolling zeros and future windows stay out', () => {
	const lastWeek = WEEK_START - HOUR
	const five = [sample(300, lastWeek - HOUR, 50, lastWeek), sample(300, NOW - MIN, 0, NOW - MIN + 5 * HOUR)]
	const windows = derive(five, [{ at: WEEK_START - 3 * HOUR, costUsd: 5 }])
	assert.deepEqual(windows, [], 'use before the weekly start and a rolling 0% sample open no window')
	const idle = deriveFiveHourWindows([], indexSpend([]), buildWindowBurndown(10080, [], indexSpend([]), NOW, null), NOW)
	assert.deepEqual(idle, [])
})

test('weekly use per window is its spend times the weekly rate, else the weekly readings across it', () => {
	const t = WEEK_START + 10 * HOUR
	const spend = [{ at: t, costUsd: 10 }, { at: t + HOUR, costUsd: 30 }]
	assert.equal(derive([], spend, 0.05)[0]!.weeklyUsedPercent, 2)
	const unrated = derive([], spend)[0]!.weeklyUsedPercent!
	// Without a rate: the weekly line from 0% at the start to 30% an hour ago, across this 5 h window.
	const perHour = 30 / (4 * DAY - HOUR) * HOUR
	assert.ok(Math.abs(unrated - 5 * perHour) < 1e-6, String(unrated))
})

test('buildPlanView lists the 5 h windows of the open weekly window', () => {
	const reset = NOW + 2 * HOUR
	const view = buildPlanView({
		provider: 'claude',
		samples: [sample(300, NOW - HOUR, 40, reset), sample(10080, NOW - HOUR, 30, WEEK_RESET)],
		spend: indexSpend([{ at: NOW - 2 * HOUR, costUsd: 1 }]),
		nowMs: NOW,
	})
	assert.deepEqual(view.fiveHourWindows.map((w) => [w.startsAt, w.endsAt, w.basis, w.open]), [[reset - 5 * HOUR, reset, 'exact', true]])
})

test('only one weekly projection running out stays a warning even in its last 30 minutes', () => {
	// 99.5% after a flat day: the 24 h pace never runs out, the window average does in about 29 minutes.
	const w = weeklyAt(99.5, 99.5)
	assert.equal(w.exhaustsAt, null)
	assert.ok(w.averageExhaustsAt !== null && w.averageExhaustsAt - NOW < 30 * MIN)
	const pick = pickUrgentWindow(planWith(w), NOW, TZ)!
	assert.equal(pick.pace, 'avg')
	assert.equal(formatStatusBarPresentation({ synced: true, today, urgentWindow: pick, nowMs: NOW, timeZone: TZ }).tone, 'warning')
})

test('a window that resets early ends where the next sampled one starts, never before its own last reading', () => {
	// 100% at 03:03 with reset 04:50, then 32% at 03:57 with reset 07:59: the first window ended between the two readings.
	const day = NOW - 30 * HOUR
	const r1 = day + 4 * HOUR + 50 * MIN
	const r2 = day + 8 * HOUR
	const lastOfFirst = day + 3 * HOUR + 3 * MIN
	const five = [sample(300, day + HOUR, 20, r1), sample(300, lastOfFirst, 100, r1), sample(300, day + 3 * HOUR + 57 * MIN, 32, r2)]
	const windows = derive(five, [])
	assert.deepEqual(
		windows.map((w) => [w.startsAt, w.endsAt, w.peakFiveHourPercent]),
		[
			[r1 - 5 * HOUR, lastOfFirst, 100],
			[lastOfFirst, r2, 32],
		],
	)
	// When the next window's nominal start falls after the earlier window's last reading, the boundary is that start.
	const r3 = day + 10 * HOUR
	const late = derive([sample(300, day + HOUR, 20, r1), sample(300, day + 6 * HOUR, 40, r3)], [])
	assert.deepEqual(late.map((w) => [w.startsAt, w.endsAt]), [
		[r1 - 5 * HOUR, r1],
		[r3 - 5 * HOUR, r3],
	])
	const cut = derive([sample(300, day + HOUR, 20, r1), sample(300, day + 2 * HOUR, 30, r1), sample(300, day + 4 * HOUR, 5, day + 8 * HOUR + 30 * MIN)], [])
	assert.deepEqual(cut.map((w) => [w.startsAt, w.endsAt]), [
		[r1 - 5 * HOUR, day + 3 * HOUR + 30 * MIN],
		[day + 3 * HOUR + 30 * MIN, day + 8 * HOUR + 30 * MIN],
	])
})

test('the windows CLI prints both projections and the 5 h windows', () => {
	const reset = NOW + 2 * HOUR
	const view = buildPlanView({
		provider: 'claude',
		samples: [sample(300, NOW - HOUR, 40, reset), sample(10080, NOW - DAY, 10, WEEK_RESET), sample(10080, NOW - HOUR, 50, WEEK_RESET)],
		spend: indexSpend([{ at: NOW - 2 * HOUR, costUsd: 1 }]),
		nowMs: NOW,
	})
	const text = formatPlanView(view, 'claude', 'text')
	assert.match(text, /weekly status=runs_out[^]*exhausts_at=2026-[^ ]+ projected_at_reset=[\d.]+% avg_exhausts_at=null avg_projected_at_reset=[\d.]+%/)
	assert.match(text, /five_hour_windows count=1\n {2}2026-11-26T09:00:00\.000Z \.\. 2026-11-26T14:00:00\.000Z basis=exact open weekly_used=[\d.]+% peak_5h=40\.0%/)
	assert.match(formatPlanView(view, 'claude', 'json'), /"averageExhaustsAt"/)
})

test('a sampled window that opened before the weekly start counts only its weekly part', () => {
	const reset = WEEK_START + 3 * HOUR
	const spend = [{ at: WEEK_START - HOUR, costUsd: 10 }, { at: WEEK_START + HOUR, costUsd: 1 }]
	const [w, ...rest] = derive([sample(300, WEEK_START + 2 * HOUR, 40, reset)], spend, 1)
	assert.deepEqual(rest, [])
	assert.deepEqual([w!.startsAt, w!.endsAt, w!.basis], [WEEK_START, reset, 'exact'])
	assert.equal(w!.weeklyUsedPercent, 1, "last week's spend stays out")
})

test('spend exactly at a window end counts in the next window only', () => {
	const t = WEEK_START + 10 * HOUR
	// Estimated: $1 opens a window, $5 lands exactly at its end and opens the next.
	const estimated = derive([], [{ at: t, costUsd: 1 }, { at: t + 5 * HOUR, costUsd: 5 }], 1)
	assert.deepEqual(estimated.map((w) => [w.startsAt - t, w.weeklyUsedPercent]), [[0, 1], [5 * HOUR, 5]])
	// Sampled: $2 exactly at the reset of a sampled window.
	const reset = t + 3 * HOUR
	const sampled = derive([sample(300, t + HOUR, 30, reset)], [{ at: t, costUsd: 1 }, { at: reset, costUsd: 2 }], 1)
	assert.deepEqual(sampled.map((w) => [w.startsAt - t, w.basis, w.weeklyUsedPercent]), [[-2 * HOUR, 'exact', 1], [3 * HOUR, 'estimated', 2]])
})

test('a 5 h run-out at its own pace outranks a weekly run-out at one pace only', () => {
	const reset = NOW + 3 * HOUR
	const five = buildWindowBurndown(300, [sample(300, NOW - HOUR, 60, reset), sample(300, NOW, 90, reset)], indexSpend([]), NOW, null)
	assert.ok(five.exhaustsAt !== null && five.exhaustsAt - NOW < 30 * MIN)
	const weekly = weeklyAt(99.9, 99.9)
	assert.ok(weekly.averageExhaustsAt !== null && weekly.averageExhaustsAt < five.exhaustsAt, 'the weekly average runs out first')
	const pick = pickUrgentWindow({ ...planWith(weekly), fiveHour: five }, NOW, TZ)!
	assert.deepEqual([pick.label, pick.pace], ['5h', null])
	assert.equal(formatStatusBarPresentation({ synced: true, today, urgentWindow: pick, nowMs: NOW, timeZone: TZ }).tone, 'danger')
})

test('5 h samples in any order give the same windows', () => {
	const r1 = NOW - 20 * HOUR
	const r2 = r1 + 6 * HOUR
	const five = [sample(300, r1 - 4 * HOUR, 30, r1), sample(300, r1 - HOUR, 72, r1), sample(300, r2 - 3 * HOUR, 55, r2)]
	assert.deepEqual(derive([...five].reverse(), []), derive(five, []))
	assert.equal(derive(five, []).length, 2)
})

test('a sampled window never runs past the weekly reset', () => {
	const weekReset = NOW + 2 * HOUR
	const weekly = buildWindowBurndown(10080, [sample(10080, NOW - HOUR, 30, weekReset)], indexSpend([]), NOW, null)
	const [w] = deriveFiveHourWindows([sample(300, NOW - HOUR, 40, NOW + 3 * HOUR)], indexSpend([]), weekly, NOW)
	assert.deepEqual([w!.startsAt, w!.endsAt, w!.open], [NOW - 2 * HOUR, weekReset, true])
})

test('a chain of early resets with readings that contradict each other leaves no overlap', () => {
	const h = (x: number) => WEEK_START + Math.round(x * HOUR)
	const five = [sample(300, h(91.83), 40, h(92.75)), sample(300, h(91.04), 30, h(93.17)), sample(300, h(91.5), 20, h(93.48))]
	const windows = derive(five, [])
	assert.ok(windows.length > 0)
	for (const w of windows) assert.ok(w.endsAt > w.startsAt, 'no empty or negative window')
	for (let i = 1; i < windows.length; i += 1) assert.ok(windows[i]!.startsAt >= windows[i - 1]!.endsAt, 'windows do not overlap')
})

// ---------- subscriptions in the plan data ----------

function thread(id: string, provider: Thread['provider']): Thread {
	return { id: id as Thread['id'], provider, sessionId: id, parent: null, agentType: null, source: 'cli', startedAt: NOW - DAY, file: `${id}.jsonl` }
}

function request(thread: Thread, at: number): Request {
	const tokens = { uncached: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 1, reasoning: 0 }
	return { id: `${thread.id}-${at}` as Request['id'], thread: thread.id, seq: 0, segment: 0, at, model: 'unlisted-model' as Request['model'], tokens, usageTrust: 'exact', skill: null, branch: null, cwd: null, replayOf: null, window: null }
}

test('plan data lists the subscriptions, with each harness\'s newest request as its activity even when no price exists', () => {
	const claude = thread('c', 'claude')
	const codex = thread('x', 'codex')
	const spend = planSpend([claude, codex], [request(claude, NOW - 3 * HOUR), request(claude, NOW - 2 * HOUR), request(codex, NOW - HOUR)], [])
	assert.deepEqual([...spend.lastRequestAt], [['claude', NOW - 2 * HOUR], ['codex', NOW - HOUR]])
	const sources: PlanSources = {
		claudeSamples: null,
		codexSamples: [{ provider: 'codex', account: 'codex', windowMinutes: 300, at: NOW - HOUR, usedPercent: 4, resetsAt: NOW + 4 * HOUR, source: 'codex_rollout', limitId: 'codex', planType: 'pro' }],
		claudeRejections: [],
		cap: { unit: 'usd', amount: 1500, resetDay: 1 },
		subscriptionSources: { ...NO_SUBSCRIPTION_SOURCES, opencode: { lastActivityAt: NOW - 40 * DAY, costUsd: 18.3, requests: 2 } },
		errors: { cap: null, subscriptions: null },
	}
	const data = buildPlanData(spend, sources, NOW, TZ)
	assert.deepEqual(
		data.subscriptions.map((s) => [s.harness, s.label, s.kind, s.inactive]),
		[['claude', 'Claude', 'monthly', false], ['codex', 'Pro', 'windows', false], ['opencode', 'opencode', 'payg', true]],
	)
	assert.equal(data.subscriptions[0]?.cap?.amount, 1500)
})
