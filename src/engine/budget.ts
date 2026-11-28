import { USD_EPSILON, type SpendPoint } from './plan.ts'

export interface BudgetDay {
	/** `YYYY-MM-DD` in the view's time zone. */
	readonly date: string
	readonly startsAt: number
	readonly spentUsd: number
	readonly cumulativeUsd: number
}

/** `no_cap`: nothing configured. `under`: the projection stays under the cap. `crosses`: it reaches the cap this month. `over`: spend already reached it. */
export type BudgetStatus = 'no_cap' | 'under' | 'crosses' | 'over'

export interface BudgetView {
	readonly generatedAt: number
	readonly timeZone: string
	/** `YYYY-MM`. */
	readonly month: string
	readonly monthStartsAt: number
	readonly monthEndsAt: number
	readonly daysInMonth: number
	/** One row per day from the first of the month through today, zero-filled. */
	readonly days: readonly BudgetDay[]
	readonly capUsd: number | null
	readonly spentUsd: number
	readonly remainingUsd: number | null
	/** Month-to-date spend per elapsed day. */
	readonly averageUsdPerDay: number | null
	/** Spend over the trailing 7 days per day, reaching into last month, so the first hours of a month do not swing it. */
	readonly cadenceUsdPerDay: number
	/** Remaining cap per day left, the pace that lands exactly on the cap. */
	readonly sustainableUsdPerDay: number | null
	readonly projectedMonthEndUsd: number
	readonly status: BudgetStatus
	/** When cumulative spend reaches the cap: the day it did, or when the cadence projects it. */
	readonly capReachedAt: number | null
	readonly capReachedProjected: boolean
}

const DAY_MS = 86_400_000
const CADENCE_DAYS = 7
/** A month-to-date average over less than a day swings on one request. */
const MIN_AVERAGE_ELAPSED_MS = DAY_MS

export interface BuildBudgetInput {
	readonly spend: readonly SpendPoint[]
	readonly capUsd: number | null
	readonly nowMs: number
	/** IANA zone; month and day boundaries follow it, across DST. */
	readonly timeZone: string
}

export function buildBudgetView(input: BuildBudgetInput): BudgetView {
	const { nowMs, timeZone } = input
	const today = zonedDate(nowMs, timeZone)
	const monthStartsAt = zonedMidnight(today.year, today.month, 1, timeZone)
	const monthEndsAt = zonedMidnight(today.month === 12 ? today.year + 1 : today.year, today.month === 12 ? 1 : today.month + 1, 1, timeZone)
	const daysInMonth = new Date(Date.UTC(today.year, today.month, 0)).getUTCDate()

	const inMonth = input.spend.filter((p) => p.at >= monthStartsAt && p.at <= nowMs)
	const days: BudgetDay[] = []
	let cumulative = 0
	let capReachedAt: number | null = null
	const sorted = [...inMonth].sort((a, b) => a.at - b.at)
	for (let day = 1; day <= today.day; day += 1) {
		const startsAt = zonedMidnight(today.year, today.month, day, timeZone)
		const endsAt = day === daysInMonth ? monthEndsAt : zonedMidnight(today.year, today.month, day + 1, timeZone)
		let spent = 0
		for (const p of sorted) {
			if (p.at < startsAt || p.at >= endsAt) continue
			spent += p.costUsd
			if (input.capUsd !== null && capReachedAt === null && cumulative + spent >= input.capUsd - USD_EPSILON) capReachedAt = p.at
		}
		cumulative += spent
		days.push({ date: `${today.year}-${pad(today.month)}-${pad(day)}`, startsAt, spentUsd: spent, cumulativeUsd: cumulative })
	}

	const spentUsd = cumulative
	const elapsed = nowMs - monthStartsAt
	const left = monthEndsAt - nowMs
	const averageUsdPerDay = elapsed < MIN_AVERAGE_ELAPSED_MS ? null : (spentUsd / elapsed) * DAY_MS
	const cadenceFrom = nowMs - CADENCE_DAYS * DAY_MS
	// A history shorter than the 7 days (a fresh cache) divides by the span it has, so the cadence is not diluted.
	let firstAt = Infinity
	for (const p of input.spend) if (p.at < firstAt) firstAt = p.at
	const cadenceSpan = Math.min(CADENCE_DAYS * DAY_MS, Math.max(MIN_AVERAGE_ELAPSED_MS, nowMs - firstAt))
	const cadenceUsdPerDay = (sum(input.spend.filter((p) => p.at > cadenceFrom && p.at <= nowMs)) / cadenceSpan) * DAY_MS
	const projectedMonthEndUsd = spentUsd + cadenceUsdPerDay * (left / DAY_MS)

	return withCap(
		{
			generatedAt: nowMs,
			timeZone,
			month: `${today.year}-${pad(today.month)}`,
			monthStartsAt,
			monthEndsAt,
			daysInMonth,
			days,
			spentUsd,
			averageUsdPerDay,
			cadenceUsdPerDay,
			projectedMonthEndUsd,
		},
		input.capUsd,
		capReachedAt,
	)
}

type UncappedBudget = Omit<BudgetView, 'capUsd' | 'remainingUsd' | 'sustainableUsdPerDay' | 'status' | 'capReachedAt' | 'capReachedProjected'>

/** The cap-dependent fields, from the spend and cadence the view already holds. `reachedAt` is when spend reached the cap, if it did. */
function withCap(base: UncappedBudget, cap: number | null, reachedAt: number | null): BudgetView {
	const nowMs = base.generatedAt
	const left = base.monthEndsAt - nowMs
	let status: BudgetStatus = 'no_cap'
	let capReachedAt: number | null = null
	let capReachedProjected = false
	if (cap !== null) {
		if (reachedAt !== null) {
			status = 'over'
			capReachedAt = reachedAt
		} else {
			const at = base.cadenceUsdPerDay > 0 ? nowMs + ((cap - base.spentUsd) / base.cadenceUsdPerDay) * DAY_MS : null
			if (at !== null && at < base.monthEndsAt) {
				status = 'crosses'
				capReachedAt = at
				capReachedProjected = true
			} else status = 'under'
		}
	}
	return {
		...base,
		capUsd: cap,
		remainingUsd: cap === null ? null : cap - base.spentUsd,
		sustainableUsdPerDay: cap === null || left <= 0 ? null : Math.max(0, cap - base.spentUsd) / (left / DAY_MS),
		status,
		capReachedAt,
		capReachedProjected,
	}
}

/**
 * The same view under another cap, without the spend points: for answering at once after the cap changes.
 * A cap already reached resolves to the start of the day spend crossed it, not the request that did.
 */
export function applyCap(view: BudgetView, cap: number | null): BudgetView {
	// Spend reaches a cap only through a priced request, so a day with no spend yet never does, however small the cap.
	const day = cap === null ? undefined : view.days.find((d) => d.cumulativeUsd > 0 && d.cumulativeUsd >= cap - USD_EPSILON)
	return withCap(view, cap, day === undefined ? null : day.startsAt)
}

// ---------- time zone ----------

interface ZonedDate {
	readonly year: number
	readonly month: number
	readonly day: number
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string): Intl.DateTimeFormat {
	let f = FORMATTERS.get(timeZone)
	if (f === undefined) {
		f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
		FORMATTERS.set(timeZone, f)
	}
	return f
}

function zonedParts(ms: number, timeZone: string): Record<string, number> {
	const out: Record<string, number> = {}
	for (const part of formatter(timeZone).formatToParts(new Date(ms))) if (part.type !== 'literal') out[part.type] = Number(part.value)
	return out
}

export function zonedDate(ms: number, timeZone: string): ZonedDate {
	const p = zonedParts(ms, timeZone)
	return { year: p.year!, month: p.month!, day: p.day! }
}

/** Offset of `timeZone` from UTC at instant `ms`, in milliseconds. */
function offsetAt(ms: number, timeZone: string): number {
	const p = zonedParts(ms, timeZone)
	return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(ms / 1000) * 1000
}

/**
 * The first instant of that local date. Re-checks the offset once, so a DST change near midnight lands right. Where a DST
 * change skips midnight itself, the day starts at the transition, found by bisection.
 */
export function zonedMidnight(year: number, month: number, day: number, timeZone: string): number {
	const wall = Date.UTC(year, month - 1, day)
	const guess = wall - offsetAt(wall, timeZone)
	const candidate = wall - offsetAt(guess, timeZone)
	const key = dateKey({ year, month, day })
	if (dateKey(zonedDate(candidate, timeZone)) === key && dateKey(zonedDate(candidate - 1000, timeZone)) !== key) return candidate
	let lo = candidate - 3 * 3_600_000
	let hi = candidate + 3 * 3_600_000
	while (hi - lo > 1000) {
		const mid = Math.floor((lo + hi) / 2000) * 1000
		if (dateKey(zonedDate(mid, timeZone)) < key) lo = mid
		else hi = mid
	}
	return hi
}

function dateKey(d: ZonedDate): string {
	return `${d.year}-${pad(d.month)}-${pad(d.day)}`
}

function pad(n: number): string {
	return String(n).padStart(2, '0')
}

function sum(points: readonly SpendPoint[]): number {
	let total = 0
	for (const p of points) total += p.costUsd
	return total
}
