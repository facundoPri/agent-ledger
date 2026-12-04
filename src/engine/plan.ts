import type { WindowSample, WindowSampleSource } from '../domain.ts'

/** API-equivalent spend of one request. Unpriced requests and replays never reach the engine. */
export interface SpendPoint {
	readonly at: number
	readonly costUsd: number
	/** Tokens of every kind, for a cap counted in tokens. Absent reads as 0. */
	readonly tokens?: number
}

/** Spend sorted by time with running totals, so any interval's spend is two binary searches. */
export interface SpendIndex {
	readonly at: Float64Array
	/** `cumulative[i]` is the spend of points `0..i-1`; one longer than `at`. */
	readonly cumulative: Float64Array
}

export function indexSpend(points: readonly SpendPoint[]): SpendIndex {
	const sorted = points.filter((p) => p.costUsd > 0).sort((a, b) => a.at - b.at)
	const at = new Float64Array(sorted.length)
	const cumulative = new Float64Array(sorted.length + 1)
	for (let i = 0; i < sorted.length; i += 1) {
		at[i] = sorted[i]!.at
		cumulative[i + 1] = cumulative[i]! + sorted[i]!.costUsd
	}
	return { at, cumulative }
}

/** Index of the first point with `at > t`. */
function upperBound(index: SpendIndex, t: number): number {
	let lo = 0
	let hi = index.at.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		if (index.at[mid]! <= t) lo = mid + 1
		else hi = mid
	}
	return lo
}

/** Index of the first point with `at >= t`. */
function lowerBound(index: SpendIndex, t: number): number {
	let lo = 0
	let hi = index.at.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		if (index.at[mid]! < t) lo = mid + 1
		else hi = mid
	}
	return lo
}

/** Spend in `(from, to]`, or `[from, to]` with `includeFrom`: the request that opens an inferred window counts toward it. */
export function spendBetween(index: SpendIndex, from: number, to: number, includeFrom = false): number {
	if (to < from) return 0
	const start = includeFrom ? lowerBound(index, from) : upperBound(index, from)
	return Math.max(0, index.cumulative[upperBound(index, to)]! - index.cumulative[start]!)
}

/** Spend in `[from, to)` when `excludeTo`, else `[from, to]`. */
function spendInWindow(index: SpendIndex, from: number, to: number, excludeTo: boolean): number {
	if (to < from) return 0
	const end = excludeTo ? lowerBound(index, to) : upperBound(index, to)
	return Math.max(0, index.cumulative[end]! - index.cumulative[lowerBound(index, from)]!)
}

/** The first spend at or after `t`, or null. */
function firstSpendAtOrAfter(index: SpendIndex, t: number): number | null {
	const i = lowerBound(index, t)
	return i < index.at.length ? index.at[i]! : null
}

export type WindowMinutes = 300 | 10080

/** A provider usage-limit rejection with the reset time it announced. */
export interface QuotaRejection {
	readonly at: number
	readonly resetsAt: number
}

/**
 * `exact`: the provider's own reading. `estimated`: the last reading plus local spend times the calibrated rate.
 * `held`: the last reading, with spend since then that no rate can convert.
 */
export type ReadingBasis = 'exact' | 'estimated' | 'held'

export interface BurnPoint {
	readonly at: number
	readonly usedPercent: number
	readonly basis: ReadingBasis
}

/**
 * `idle`: no window is open (no use since the last reset). `warming_up`: too little of the window has passed for a pace.
 * `uncalibrated`: local spend since the last reading has no rate to convert it, so no pace can be trusted.
 * `on_track`: at the current pace the window lasts until its reset. `runs_out`: it reaches 100% before the reset.
 */
export type WindowStatus = 'idle' | 'warming_up' | 'uncalibrated' | 'on_track' | 'runs_out' | 'exhausted'

export interface WindowPace {
	/** Percentage points per hour over the trailing 60 minutes (24 hours for the weekly window), or since the window opened when shorter. */
	readonly currentPctPerHour: number | null
	/** Percentage points per hour since the window opened. */
	readonly averagePctPerHour: number | null
	/** The pace that reaches exactly 100% at the reset. */
	readonly sustainablePctPerHour: number | null
	readonly currentUsdPerHour: number | null
	readonly averageUsdPerHour: number | null
}

export interface WindowBurndown {
	readonly windowMinutes: WindowMinutes
	readonly status: WindowStatus
	readonly startsAt: number | null
	readonly resetsAt: number | null
	/** False when no sample has reported this window yet and its reset is inferred from local use. */
	readonly resetKnown: boolean
	readonly current: BurnPoint | null
	readonly lastSampleAt: number | null
	/** Readings inside the open window, oldest first, ending at `current`. */
	readonly points: readonly BurnPoint[]
	readonly pace: WindowPace
	/** When the window reaches 100% at the current pace, if that comes before the reset. */
	readonly exhaustsAt: number | null
	/** Used percentage at the reset at the current pace, uncapped so overshoot stays visible. */
	readonly projectedAtResetPercent: number | null
	/** When the window reaches 100% at its average pace since it opened, if that comes before the reset. */
	readonly averageExhaustsAt: number | null
	/** Used percentage at the reset at the average pace, uncapped. */
	readonly averageProjectedAtResetPercent: number | null
	/** Calibrated window percentage per API-equivalent dollar; null without enough intervals. */
	readonly pctPerUsd: number | null
	/** The provider's own reading of the open window when it still holds now, `null` when there is none (see `liveReading`). */
	readonly reading: WindowReading | null
	/** Local spend in the open window, `null` with no window open. */
	readonly spentUsd: number | null
}

/** A reading of the open window that a view can show as the window's state, with no estimate added. */
export interface WindowReading {
	readonly usedPercent: number
	readonly at: number
	readonly source: WindowSampleSource
}

/** A reading younger than this is the window's state whatever was spent since. */
export const READING_FRESH_MS = 15 * 60_000

export interface FiveHourAllowance {
	/** 5 h windows that can still open before the weekly reset, counting the open one. */
	readonly byTime: number
	/** Full 5 h windows the remaining weekly percentage pays for. */
	readonly byWeeklyBudget: number | null
	/** Weekly percentage one full 5 h window spends. */
	readonly weeklyPercentPerFiveHour: number | null
	/** Where the weekly window runs out inside the open 5 h window, when that comes before the 5 h window's own 100%. */
	readonly weeklyRunsOut: WeeklyRunsOut | null
}

/** What is left of the weekly window, in points of the open 5 h window, through the two calibrated rates. */
export interface WeeklyRunsOut {
	/** 5 h used percentage at which the weekly window reaches 100%. */
	readonly fiveHourPercent: number
	/** 5 h points left before that level. */
	readonly pointsLeft: number
	/** API-equivalent dollars left in the weekly window. */
	readonly usd: number
	/** When the 5 h window reaches that level at its current pace, if before its reset. */
	readonly at: number | null
}

export interface PlanView {
	readonly provider: 'claude' | 'codex'
	readonly generatedAt: number
	readonly fiveHour: WindowBurndown
	readonly weekly: WindowBurndown
	readonly fiveHourAllowance: FiveHourAllowance | null
	/** Share of calibration intervals whose rise exceeds 1.5 times rate times local spend: use this machine cannot see. */
	readonly outsideUseShare: number | null
	readonly calibrationIntervals: { readonly fiveHour: number; readonly weekly: number }
	/** The 5 h windows inside the open weekly window, oldest first; empty when the weekly window is idle. */
	readonly fiveHourWindows: readonly FiveHourWindow[]
}

/**
 * One 5 h window inside the weekly window. A 5 h window opens with the first use after the previous one expired, so its
 * start is not on a fixed clock. `exact`: a window reading named its reset (start = reset - 5 h). `estimated`: no sample
 * did, so it starts at the first local use after the previous window ended. Time without use has no window.
 */
export interface FiveHourWindow {
	readonly startsAt: number
	readonly endsAt: number
	readonly basis: 'exact' | 'estimated'
	/** Still running at `nowMs`. */
	readonly open: boolean
	/** Weekly percentage this window consumed: local spend times the weekly rate, else the weekly readings across it. */
	readonly weeklyUsedPercent: number | null
	/** Highest 5 h reading a sample reported for this window; null without a sample. */
	readonly peakFiveHourPercent: number | null
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
export const RATE_LOOKBACK_MS = 7 * 24 * HOUR_MS
/** The weekly pace looks back a day: an hour of a weekly window is noise across sleep and work hours. */
export const PACE_LOOKBACK_MS: Readonly<Record<WindowMinutes, number>> = { 300: HOUR_MS, 10080: 24 * HOUR_MS }
/** A pace measured over less than this is noise: one burst in a fresh window would project an exhaustion within minutes. */
export const MIN_PACE_SPAN_MS = 15 * MINUTE_MS
/** A rejection names its reset to the minute or the hour; it pins the window whose reset lies this close. */
const REJECTION_RESET_TOLERANCE_MS = HOUR_MS
/** A reading of one window can name a `resetsAt` a little off from the next reading of the same window. */
const RESET_TOLERANCE_MS = 2 * MINUTE_MS
const MIN_CALIBRATION_INTERVALS = 3
const MIN_INTERVAL_USD = 0.5
/** Prefix-sum differences and dollar sums carry float error; comparisons against a threshold allow this much. */
export const USD_EPSILON = 1e-9
const OUTSIDE_USE_FACTOR = 1.5

export interface BuildPlanInput {
	readonly provider: 'claude' | 'codex'
	readonly samples: readonly WindowSample[]
	/** Local spend for the same provider. */
	readonly spend: SpendIndex
	readonly rejections?: readonly QuotaRejection[]
	readonly nowMs: number
}

export function buildPlanView(input: BuildPlanInput): PlanView {
	const spend = input.spend
	const samples = input.samples.filter((s) => s.at <= input.nowMs).sort((a, b) => a.at - b.at)
	const byWindow = (minutes: WindowMinutes) => samples.filter((s) => s.windowMinutes === minutes)
	const fiveSamples = byWindow(300)
	const weekSamples = byWindow(10080)
	const fiveCal = calibrate(fiveSamples, spend, input.nowMs)
	const weekCal = calibrate(weekSamples, spend, input.nowMs)
	// A rejection does not say which window refused, so it pins only the open window whose reset it names most closely.
	const unpinnedFive = buildWindowBurndown(300, fiveSamples, spend, input.nowMs, fiveCal.pctPerUsd)
	const unpinnedWeek = buildWindowBurndown(10080, weekSamples, spend, input.nowMs, weekCal.pctPerUsd)
	const toFive: QuotaRejection[] = []
	const toWeek: QuotaRejection[] = []
	for (const r of input.rejections ?? []) {
		const gap = (w: WindowBurndown) => (w.resetsAt === null ? Infinity : Math.abs(r.resetsAt - w.resetsAt))
		if (gap(unpinnedFive) <= gap(unpinnedWeek)) toFive.push(r)
		else toWeek.push(r)
	}
	const fiveHour = toFive.length === 0 ? unpinnedFive : buildWindowBurndown(300, fiveSamples, spend, input.nowMs, fiveCal.pctPerUsd, toFive)
	const weekly = toWeek.length === 0 ? unpinnedWeek : buildWindowBurndown(10080, weekSamples, spend, input.nowMs, weekCal.pctPerUsd, toWeek)
	const rated = [
		...(fiveCal.pctPerUsd === null ? [] : fiveCal.intervals.map((i) => [i, fiveCal.pctPerUsd!] as const)),
		...(weekCal.pctPerUsd === null ? [] : weekCal.intervals.map((i) => [i, weekCal.pctPerUsd!] as const)),
	]
	const outside = rated.filter(([interval, rate]) => interval.deltaPct > OUTSIDE_USE_FACTOR * rate * interval.usd).length
	return {
		provider: input.provider,
		generatedAt: input.nowMs,
		fiveHour,
		weekly,
		fiveHourAllowance: buildAllowance(fiveHour, weekly, fiveCal.pctPerUsd, weekCal.pctPerUsd, input.nowMs),
		outsideUseShare: rated.length === 0 ? null : outside / rated.length,
		calibrationIntervals: { fiveHour: fiveCal.intervals.length, weekly: weekCal.intervals.length },
		fiveHourWindows: deriveFiveHourWindows(fiveSamples, spend, weekly, input.nowMs),
	}
}

// ---------- calibration ----------

interface Interval {
	readonly deltaPct: number
	readonly usd: number
}

/** `median(delta% / $)` over consecutive same-window samples in the trailing 7 days with real local spend (design 5.9). */
export function calibrate(samples: readonly WindowSample[], spend: SpendIndex, nowMs: number): { pctPerUsd: number | null; intervals: readonly Interval[] } {
	const intervals: Interval[] = []
	for (let i = 1; i < samples.length; i += 1) {
		const a = samples[i - 1]!
		const b = samples[i]!
		if (b.at < nowMs - RATE_LOOKBACK_MS || !sameReset(a.resetsAt, b.resetsAt)) continue
		const deltaPct = b.usedPercent - a.usedPercent
		if (deltaPct < 0) continue
		const usd = spendBetween(spend, a.at, b.at)
		if (usd < MIN_INTERVAL_USD - USD_EPSILON) continue
		intervals.push({ deltaPct, usd })
	}
	if (intervals.length < MIN_CALIBRATION_INTERVALS) return { pctPerUsd: null, intervals }
	return { pctPerUsd: median(intervals.map((i) => i.deltaPct / i.usd)), intervals }
}

// ---------- one window ----------

interface OpenWindow {
	readonly startsAt: number
	readonly resetsAt: number
	readonly resetKnown: boolean
	/** Samples of this window, oldest first. */
	readonly samples: readonly WindowSample[]
}

/**
 * The window open at `nowMs`. A sample whose reset is still ahead names it. Past the last sample's reset, the weekly
 * window rolls forward by whole weeks; a 5 h window opens only with the first local use after the reset.
 */
function findOpenWindow(minutes: WindowMinutes, samples: readonly WindowSample[], spend: SpendIndex, nowMs: number): OpenWindow | null {
	const length = minutes * MINUTE_MS
	const last = samples.at(-1)
	if (last === undefined) return null
	if (last.resetsAt > nowMs && !isRollingZero(last)) {
		return { startsAt: last.resetsAt - length, resetsAt: last.resetsAt, resetKnown: true, samples: samples.filter((s) => sameReset(s.resetsAt, last.resetsAt)) }
	}
	if (minutes === 10080) {
		const weeks = Math.floor((nowMs - last.resetsAt) / length) + 1
		const resetsAt = last.resetsAt + weeks * length
		return { startsAt: resetsAt - length, resetsAt, resetKnown: false, samples: [] }
	}
	let from = isRollingZero(last) ? last.at : last.resetsAt
	for (;;) {
		const first = firstSpendAtOrAfter(spend, from)
		if (first === null || first > nowMs) return null
		if (first + length > nowMs) return { startsAt: first, resetsAt: first + length, resetKnown: false, samples: [] }
		from = first + length
	}
}

export function buildWindowBurndown(
	minutes: WindowMinutes,
	samples: readonly WindowSample[],
	spend: SpendIndex,
	nowMs: number,
	pctPerUsd: number | null,
	rejections: readonly QuotaRejection[] = [],
): WindowBurndown {
	const open = findOpenWindow(minutes, samples, spend, nowMs)
	if (open === null) {
		return {
			windowMinutes: minutes,
			status: 'idle',
			startsAt: null,
			resetsAt: null,
			resetKnown: false,
			current: null,
			lastSampleAt: samples.at(-1)?.at ?? null,
			points: [],
			pace: { currentPctPerHour: null, averagePctPerHour: null, sustainablePctPerHour: null, currentUsdPerHour: null, averageUsdPerHour: null },
			exhaustsAt: null,
			projectedAtResetPercent: null,
			averageExhaustsAt: null,
			averageProjectedAtResetPercent: null,
			pctPerUsd,
			reading: null,
			spentUsd: null,
		}
	}
	const points: BurnPoint[] = []
	if (!open.samples.some((s) => s.at === open.startsAt)) points.push({ at: open.startsAt, usedPercent: 0, basis: open.resetKnown ? 'exact' : 'estimated' })
	for (const s of open.samples) {
		if (s.at < open.startsAt) continue
		points.push({ at: s.at, usedPercent: s.usedPercent, basis: 'exact' })
	}
	const rejection = rejections
		.filter((r) => r.at > points.at(-1)!.at && r.at <= nowMs && Math.abs(r.resetsAt - open.resetsAt) <= REJECTION_RESET_TOLERANCE_MS)
		.sort((a, b) => a.at - b.at)[0]
	if (rejection !== undefined) points.push({ at: rejection.at, usedPercent: 100, basis: 'exact' })
	const anchor = points.at(-1)!
	const opensWindow = !open.resetKnown && anchor === points[0]
	const spendSince = spendBetween(spend, anchor.at, nowMs, opensWindow)
	const reading = liveReading(open, rejection, spend, nowMs)
	let current: BurnPoint
	// A reading that holds is the window's state now: no estimate is added on top, so the status and the projections match it.
	if (reading !== null || spendSince <= USD_EPSILON) current = { at: nowMs, usedPercent: anchor.usedPercent, basis: reading !== null ? 'exact' : anchor.basis }
	else if (pctPerUsd === null) current = { at: nowMs, usedPercent: anchor.usedPercent, basis: 'held' }
	else current = { at: nowMs, usedPercent: Math.min(100, anchor.usedPercent + pctPerUsd * spendSince), basis: 'estimated' }
	if (current.at > anchor.at) points.push(current)
	/** Past the anchor an estimated reading follows the spend itself, so a burst just before now is not smeared across the sample gap. */
	const usedAtTime = (t: number): number =>
		current.basis === 'estimated' && t >= anchor.at
			? Math.min(100, anchor.usedPercent + pctPerUsd! * spendBetween(spend, anchor.at, t, opensWindow))
			: usedAt(points, t)

	const elapsed = nowMs - open.startsAt
	const hoursLeft = (open.resetsAt - nowMs) / HOUR_MS
	const paceFrom = Math.max(open.startsAt, nowMs - PACE_LOOKBACK_MS[minutes])
	const paceSpan = nowMs - paceFrom
	const currentPctPerHour = paceSpan < MIN_PACE_SPAN_MS || current.basis === 'held' ? null : ((current.usedPercent - usedAtTime(paceFrom)) / paceSpan) * HOUR_MS
	const averagePctPerHour = elapsed < MIN_PACE_SPAN_MS ? null : (current.usedPercent / elapsed) * HOUR_MS
	const pace: WindowPace = {
		currentPctPerHour,
		averagePctPerHour,
		sustainablePctPerHour: hoursLeft > 0 ? Math.max(0, 100 - current.usedPercent) / hoursLeft : null,
		currentUsdPerHour: paceSpan < MIN_PACE_SPAN_MS ? null : (spendBetween(spend, paceFrom, nowMs, paceFrom === open.startsAt) / paceSpan) * HOUR_MS,
		averageUsdPerHour: elapsed < MIN_PACE_SPAN_MS ? null : (spendBetween(spend, open.startsAt, nowMs, true) / elapsed) * HOUR_MS,
	}

	let status: WindowStatus
	let exhaustsAt: number | null = null
	let projectedAtResetPercent: number | null = null
	if (current.usedPercent >= 100) {
		status = 'exhausted'
		projectedAtResetPercent = current.usedPercent
	} else if (current.basis === 'held') {
		status = 'uncalibrated'
	} else if (currentPctPerHour === null) {
		status = 'warming_up'
	} else {
		projectedAtResetPercent = current.usedPercent + Math.max(0, currentPctPerHour) * hoursLeft
		if (currentPctPerHour > 0) {
			const at = nowMs + ((100 - current.usedPercent) / currentPctPerHour) * HOUR_MS
			if (at < open.resetsAt) exhaustsAt = at
		}
		status = exhaustsAt === null ? 'on_track' : 'runs_out'
	}
	// The second projection: the same reading carried forward at the window's average pace.
	let averageExhaustsAt: number | null = null
	let averageProjectedAtResetPercent: number | null = null
	if (current.usedPercent < 100 && current.basis !== 'held' && averagePctPerHour !== null) {
		averageProjectedAtResetPercent = current.usedPercent + Math.max(0, averagePctPerHour) * hoursLeft
		if (averagePctPerHour > 0) {
			const at = nowMs + ((100 - current.usedPercent) / averagePctPerHour) * HOUR_MS
			if (at < open.resetsAt) averageExhaustsAt = at
		}
	}

	return {
		windowMinutes: minutes,
		status,
		startsAt: open.startsAt,
		resetsAt: open.resetsAt,
		resetKnown: open.resetKnown,
		current,
		lastSampleAt: samples.at(-1)?.at ?? null,
		points,
		pace,
		exhaustsAt,
		projectedAtResetPercent,
		averageExhaustsAt,
		averageProjectedAtResetPercent,
		pctPerUsd,
		reading,
		spentUsd: spendBetween(spend, open.startsAt, nowMs, true),
	}
}

/**
 * The newest reading of the open window, when it is still the window's state: a refusal (the window is full until it
 * resets), a reading under 15 minutes old, a Codex reading (every Codex request reports the windows, and a sample is
 * stored only when the value changes, so local spend after it re-reported the same value), or a statusline reading with
 * no local spend after it (Orca and SDK sessions spend without drawing the statusline). Claude Code's cached usage is
 * polled, so an old one may miss use elsewhere and never holds past 15 minutes.
 */
function liveReading(open: OpenWindow, rejection: QuotaRejection | undefined, spend: SpendIndex, nowMs: number): WindowReading | null {
	if (rejection !== undefined) return { usedPercent: 100, at: rejection.at, source: 'quota_rejected' }
	// The newest sample decides, whatever its source: an older reading that would still hold is superseded by a newer value.
	const last = open.samples.filter((s) => s.at >= open.startsAt).at(-1)
	if (last === undefined) return null
	const reading = { usedPercent: last.usedPercent, at: last.at, source: last.source }
	if (nowMs - last.at < READING_FRESH_MS) return reading
	if (last.source === 'codex_rollout') return reading
	if (last.source === 'statusline' && spendBetween(spend, last.at, nowMs) <= USD_EPSILON) return reading
	return null
}

const FIVE_HOUR_MS = 300 * MINUTE_MS

/**
 * The 5 h windows inside the open weekly window. Windows a sample names come first; the time between them is walked with
 * local spend, opening an estimated window at each first use after the previous one ended. An estimated window stops
 * where the next sampled one starts. A sampled window that resets early (the next one's start comes before its reset)
 * ends at the next one's start, or at its own last reading when that comes later.
 */
export function deriveFiveHourWindows(fiveSamples: readonly WindowSample[], spend: SpendIndex, weekly: WindowBurndown, nowMs: number): FiveHourWindow[] {
	if (weekly.startsAt === null || weekly.resetsAt === null) return []
	const from = weekly.startsAt
	const sampled: { startsAt: number; endsAt: number; peak: number; lastAt: number }[] = []
	for (const s of fiveSamples) {
		if (isRollingZero(s) || s.at > nowMs) continue
		const startsAt = s.resetsAt - FIVE_HOUR_MS
		if (s.resetsAt <= from || startsAt > nowMs || startsAt >= weekly.resetsAt) continue
		const same = sampled.find((w) => sameReset(w.endsAt, s.resetsAt))
		if (same !== undefined) {
			same.peak = Math.max(same.peak, s.usedPercent)
			same.lastAt = Math.max(same.lastAt, s.at)
		} else sampled.push({ startsAt, endsAt: s.resetsAt, peak: s.usedPercent, lastAt: s.at })
	}
	sampled.sort((a, b) => a.startsAt - b.startsAt)
	// A window can reset early: when the next sampled window starts before this one's reset, this one ended between its
	// last reading and the next window's start. The boundary is the later of the two.
	// Readings that contradict each other can chain several early resets; each window starts after every earlier end.
	let floor = -Infinity
	for (let i = 0; i < sampled.length; i += 1) {
		const w = sampled[i]!
		w.startsAt = Math.max(w.startsAt, floor)
		const next = sampled[i + 1]
		if (next !== undefined && next.startsAt < w.endsAt) w.endsAt = Math.max(w.startsAt, Math.min(w.endsAt, Math.max(next.startsAt, w.lastAt)))
		floor = Math.max(floor, w.endsAt)
	}

	const spans: { startsAt: number; endsAt: number; basis: 'exact' | 'estimated'; peak: number | null }[] = []
	const fill = (gapFrom: number, gapTo: number) => {
		let t = gapFrom
		for (;;) {
			const first = firstSpendAtOrAfter(spend, t)
			if (first === null || first >= gapTo || first > nowMs) return
			spans.push({ startsAt: first, endsAt: Math.min(first + FIVE_HOUR_MS, gapTo), basis: 'estimated', peak: null })
			t = first + FIVE_HOUR_MS
		}
	}
	let cursor = from
	for (const w of sampled) {
		fill(cursor, w.startsAt)
		// A window that opened before the weekly window counts only its weekly part, and none ends past the weekly reset.
		const startsAt = Math.max(w.startsAt, from)
		const endsAt = Math.min(w.endsAt, weekly.resetsAt)
		if (endsAt <= startsAt) continue
		spans.push({ startsAt, endsAt, basis: 'exact', peak: w.peak })
		cursor = Math.max(cursor, w.endsAt)
	}
	fill(cursor, weekly.resetsAt)

	return spans.map((w) => {
		const until = Math.min(w.endsAt, nowMs)
		let weeklyUsedPercent: number | null = null
		// A window is [startsAt, endsAt): spend exactly at its end opens the next one and counts there only.
		if (weekly.pctPerUsd !== null) weeklyUsedPercent = spendInWindow(spend, w.startsAt, until, until === w.endsAt) * weekly.pctPerUsd
		else if (weekly.points.length > 1) weeklyUsedPercent = Math.max(0, usedAt(weekly.points, until) - usedAt(weekly.points, w.startsAt))
		return { startsAt: w.startsAt, endsAt: w.endsAt, basis: w.basis, open: w.startsAt <= nowMs && nowMs < w.endsAt, weeklyUsedPercent, peakFiveHourPercent: w.peak }
	})
}

function buildAllowance(
	fiveHour: WindowBurndown,
	weekly: WindowBurndown,
	fiveRate: number | null,
	weekRate: number | null,
	nowMs: number,
): FiveHourAllowance | null {
	if (weekly.resetsAt === null || weekly.current === null) return null
	const fiveLength = 300 * MINUTE_MS
	const openFiveEnd = fiveHour.resetsAt !== null && fiveHour.resetsAt > nowMs ? Math.min(fiveHour.resetsAt, weekly.resetsAt) : nowMs
	const byTime = (fiveHour.resetsAt !== null ? 1 : 0) + Math.max(0, Math.ceil((weekly.resetsAt - openFiveEnd) / fiveLength))
	const weeklyPercentPerFiveHour = fiveRate !== null && weekRate !== null && fiveRate > 0 ? (100 * weekRate) / fiveRate : null
	// Only from a weekly reading that holds: with none, what is left of the week is unknown.
	const byWeeklyBudget = weekly.reading === null || weeklyPercentPerFiveHour === null || weeklyPercentPerFiveHour <= 0 ? null : Math.max(0, 100 - weekly.reading.usedPercent) / weeklyPercentPerFiveHour
	return { byTime, byWeeklyBudget, weeklyPercentPerFiveHour, weeklyRunsOut: weeklyRunsOutOf(fiveHour, weekly, fiveRate, weekRate, nowMs) }
}

/** Only from a reading of both windows that holds: with none, neither level is known. `at` falls before both resets. */
export function weeklyRunsOutOf(fiveHour: WindowBurndown, weekly: WindowBurndown, fiveRate: number | null, weekRate: number | null, nowMs: number): WeeklyRunsOut | null {
	if (fiveRate === null || weekRate === null || !(fiveRate > 0) || !(weekRate > 0)) return null
	if (fiveHour.reading === null || weekly.reading === null || fiveHour.resetsAt === null || fiveHour.resetsAt <= nowMs) return null
	const usd = Math.max(0, 100 - weekly.reading.usedPercent) / weekRate
	const pointsLeft = usd * fiveRate
	const fiveHourPercent = fiveHour.reading.usedPercent + pointsLeft
	// Under half a point reads as 0%: the weekly gauge already says it is used up.
	if (pointsLeft < 0.5 || fiveHourPercent >= 100) return null
	const pace = fiveHour.pace.currentPctPerHour
	const crossAt = pace !== null && pace > 0 ? nowMs + (pointsLeft / pace) * HOUR_MS : null
	// Past either reset the crossing never happens: the 5 h window or the week has refilled by then.
	const until = weekly.resetsAt === null ? fiveHour.resetsAt : Math.min(fiveHour.resetsAt, weekly.resetsAt)
	return { fiveHourPercent, pointsLeft, usd, at: crossAt !== null && crossAt < until ? crossAt : null }
}

// ---------- helpers ----------

/** The provider rolls an idle 5 h window's reset forward on every poll, so 0% with reset = capture + 5 h is no real window. */
export function isRollingZero(sample: WindowSample): boolean {
	return sample.windowMinutes === 300 && sample.usedPercent === 0 && Math.abs(sample.resetsAt - sample.at - 300 * MINUTE_MS) <= RESET_TOLERANCE_MS
}

function sameReset(a: number, b: number): boolean {
	return Math.abs(a - b) <= RESET_TOLERANCE_MS
}

/** Linear interpolation on the burn line; before the first point the window had not opened, so 0. */
function usedAt(points: readonly BurnPoint[], at: number): number {
	let prev: BurnPoint | null = null
	for (const p of points) {
		if (p.at >= at) {
			if (prev === null) return p.at === at ? p.usedPercent : 0
			const t = (at - prev.at) / (p.at - prev.at)
			return prev.usedPercent + t * (p.usedPercent - prev.usedPercent)
		}
		prev = p
	}
	return prev?.usedPercent ?? 0
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b)
	const mid = Math.floor(sorted.length / 2)
	return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}
