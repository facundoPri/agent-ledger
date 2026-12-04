import { USD_EPSILON, type SpendPoint } from './plan.ts'

export type CapUnit = 'usd' | 'tokens'

/** What a capped plan allows in one period: `amount` of `unit`, the period opening on `resetDay` of each month (a day past the month's end is its last day). */
export interface BudgetCap {
	readonly unit: CapUnit
	readonly amount: number
	/** 1 to 31. */
	readonly resetDay: number
}

export function isValidCap(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function isValidResetDay(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 31
}

const AMOUNT_SUFFIX: Readonly<Record<string, number>> = { k: 1e3, m: 1e6, b: 1e9 }

/** `400`, `600M`, `1.5B`: a number with an optional K, M or B. Anything else is read by `Number`, so it may be NaN. */
export function parseCapAmount(text: string): number {
	const match = /^(\d+(?:\.\d+)?)([kmb])?$/i.exec(text)
	return match === null ? Number(text) : Number(match[1]) * (match[2] === undefined ? 1 : AMOUNT_SUFFIX[match[2].toLowerCase()]!)
}

export interface BudgetDay {
	/** `YYYY-MM-DD` in the view's time zone. */
	readonly date: string
	readonly startsAt: number
	/** In the view's unit. */
	readonly spent: number
	readonly cumulative: number
}

/** `no_cap`: nothing configured. `under`: the projection stays under the cap. `crosses`: it reaches the cap before the period closes. `over`: consumption already reached it. */
export type BudgetStatus = 'no_cap' | 'under' | 'crosses' | 'over'

/** Every figure is in `unit`: dollars (API-equivalent) or tokens of every kind. */
export interface BudgetView {
	readonly generatedAt: number
	readonly timeZone: string
	readonly unit: CapUnit
	readonly resetDay: number
	/** `YYYY-MM-DD`, the day the open period began. */
	readonly periodStart: string
	/** `YYYY-MM-DD`, the day it resets: the first day of the next period. */
	readonly periodEnd: string
	readonly periodStartsAt: number
	readonly periodEndsAt: number
	readonly daysInPeriod: number
	/** One row per day from the period's first day through today, zero-filled. */
	readonly days: readonly BudgetDay[]
	readonly cap: number | null
	readonly spent: number
	readonly remaining: number | null
	/** Period-to-date consumption per elapsed day. */
	readonly averagePerDay: number | null
	/** Consumption over the trailing 7 days per day, reaching into the last period, so the first hours of a period do not swing it. */
	readonly cadencePerDay: number
	/** Remaining cap per day left, the pace that lands exactly on the cap. */
	readonly sustainablePerDay: number | null
	readonly projectedAtEnd: number
	readonly status: BudgetStatus
	/** When cumulative consumption reaches the cap: the day it did, or when the cadence projects it. */
	readonly capReachedAt: number | null
	readonly capReachedProjected: boolean
}

const DAY_MS = 86_400_000
const CADENCE_DAYS = 7
/** A period-to-date average over less than a day swings on one request. */
const MIN_AVERAGE_ELAPSED_MS = DAY_MS

export interface BuildBudgetInput {
	readonly spend: readonly SpendPoint[]
	/** `null` reads as no cap: dollars, periods from the 1st. */
	readonly cap: BudgetCap | null
	readonly nowMs: number
	/** IANA zone; period and day boundaries follow it, across DST. */
	readonly timeZone: string
}

const valueOf = (p: SpendPoint, unit: CapUnit): number => (unit === 'usd' ? p.costUsd : (p.tokens ?? 0))

/** The period `today` falls in: it opens on the latest `resetDay` (clamped to the month's length) not after today and closes on the next one. */
export function periodBounds(today: ZonedDate, resetDay: number): { readonly start: ZonedDate; readonly end: ZonedDate } {
	const on = (year: number, month: number): ZonedDate => ({ year, month, day: Math.min(resetDay, new Date(Date.UTC(year, month, 0)).getUTCDate()) })
	const prev = today.month === 1 ? { year: today.year - 1, month: 12 } : { year: today.year, month: today.month - 1 }
	const thisMonth = on(today.year, today.month)
	const start = thisMonth.day <= today.day ? thisMonth : on(prev.year, prev.month)
	return { start, end: start.month === 12 ? on(start.year + 1, 1) : on(start.year, start.month + 1) }
}

export function buildBudgetView(input: BuildBudgetInput): BudgetView {
	const { nowMs, timeZone } = input
	const unit = input.cap?.unit ?? 'usd'
	const resetDay = input.cap?.resetDay ?? 1
	const today = zonedDate(nowMs, timeZone)
	const { start, end } = periodBounds(today, resetDay)
	const periodStartsAt = zonedMidnight(start.year, start.month, start.day, timeZone)
	const periodEndsAt = zonedMidnight(end.year, end.month, end.day, timeZone)
	const daysInPeriod = daysBetween(start, end)
	const elapsedDays = daysBetween(start, today) + 1

	const points = input.spend.map((p) => ({ at: p.at, value: valueOf(p, unit) })).filter((p) => p.value > 0)
	const epsilon = unit === 'usd' ? USD_EPSILON : 0
	const cap = input.cap?.amount ?? null
	const sorted = points.filter((p) => p.at >= periodStartsAt && p.at <= nowMs).sort((a, b) => a.at - b.at)
	const days: BudgetDay[] = []
	let cumulative = 0
	let capReachedAt: number | null = null
	for (let i = 0; i < elapsedDays; i += 1) {
		const day = addDays(start, i)
		const next = addDays(start, i + 1)
		const startsAt = zonedMidnight(day.year, day.month, day.day, timeZone)
		const endsAt = i + 1 === daysInPeriod ? periodEndsAt : zonedMidnight(next.year, next.month, next.day, timeZone)
		let spent = 0
		for (const p of sorted) {
			if (p.at < startsAt || p.at >= endsAt) continue
			spent += p.value
			if (cap !== null && capReachedAt === null && cumulative + spent >= cap - epsilon) capReachedAt = p.at
		}
		cumulative += spent
		days.push({ date: dateKey(day), startsAt, spent, cumulative })
	}

	const spent = cumulative
	const elapsed = nowMs - periodStartsAt
	const left = periodEndsAt - nowMs
	const averagePerDay = elapsed < MIN_AVERAGE_ELAPSED_MS ? null : (spent / elapsed) * DAY_MS
	const cadenceFrom = nowMs - CADENCE_DAYS * DAY_MS
	// A history shorter than the 7 days (a fresh cache) divides by the span it has, so the cadence is not diluted.
	let firstAt = Infinity
	for (const p of points) if (p.at < firstAt) firstAt = p.at
	const cadenceSpan = Math.min(CADENCE_DAYS * DAY_MS, Math.max(MIN_AVERAGE_ELAPSED_MS, nowMs - firstAt))
	let recent = 0
	for (const p of points) if (p.at > cadenceFrom && p.at <= nowMs) recent += p.value
	const cadencePerDay = (recent / cadenceSpan) * DAY_MS
	const projectedAtEnd = spent + cadencePerDay * (left / DAY_MS)

	return withCap(
		{
			generatedAt: nowMs,
			timeZone,
			unit,
			resetDay,
			periodStart: dateKey(start),
			periodEnd: dateKey(end),
			periodStartsAt,
			periodEndsAt,
			daysInPeriod,
			days,
			spent,
			averagePerDay,
			cadencePerDay,
			projectedAtEnd,
		},
		cap,
		capReachedAt,
	)
}

type UncappedBudget = Omit<BudgetView, 'cap' | 'remaining' | 'sustainablePerDay' | 'status' | 'capReachedAt' | 'capReachedProjected'>

/** The cap-dependent fields, from the consumption and cadence the view already holds. `reachedAt` is when consumption reached the cap, if it did. */
function withCap(base: UncappedBudget, cap: number | null, reachedAt: number | null): BudgetView {
	const nowMs = base.generatedAt
	const left = base.periodEndsAt - nowMs
	let status: BudgetStatus = 'no_cap'
	let capReachedAt: number | null = null
	let capReachedProjected = false
	if (cap !== null) {
		if (reachedAt !== null) {
			status = 'over'
			capReachedAt = reachedAt
		} else {
			const at = base.cadencePerDay > 0 ? nowMs + ((cap - base.spent) / base.cadencePerDay) * DAY_MS : null
			if (at !== null && at < base.periodEndsAt) {
				status = 'crosses'
				capReachedAt = at
				capReachedProjected = true
			} else status = 'under'
		}
	}
	return {
		...base,
		cap,
		remaining: cap === null ? null : cap - base.spent,
		sustainablePerDay: cap === null || left <= 0 ? null : Math.max(0, cap - base.spent) / (left / DAY_MS),
		status,
		capReachedAt,
		capReachedProjected,
	}
}

/**
 * The same view under another cap, without the points: for answering at once after the cap changes. A cap in another unit or
 * with another reset day needs the points, so the view stays as it is until the next build. A cap already reached resolves to
 * the start of the day consumption crossed it, not the request that did.
 */
export function applyCap(view: BudgetView, cap: BudgetCap | null): BudgetView {
	if (cap !== null && (cap.unit !== view.unit || cap.resetDay !== view.resetDay)) return view
	// Consumption reaches a cap only through a counted request, so a day with none yet never does, however small the cap.
	const epsilon = view.unit === 'usd' ? USD_EPSILON : 0
	const day = cap === null ? undefined : view.days.find((d) => d.cumulative > 0 && d.cumulative >= cap.amount - epsilon)
	return withCap(view, cap?.amount ?? null, day === undefined ? null : day.startsAt)
}

// ---------- time zone ----------

export interface ZonedDate {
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

/** Calendar days from `a` to `b`, whole days of the civil calendar. */
function daysBetween(a: ZonedDate, b: ZonedDate): number {
	return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY_MS)
}

function addDays(d: ZonedDate, days: number): ZonedDate {
	const t = new Date(Date.UTC(d.year, d.month - 1, d.day + days))
	return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() }
}
