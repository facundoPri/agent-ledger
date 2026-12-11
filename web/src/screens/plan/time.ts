// Clock labels and time-axis ticks in the ledger's time zone. Ported from the v1 plan-chart.js with its DST handling.

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS

const FORMATS = new Map<string, Intl.DateTimeFormat>()
function fmt(timeZone: string, key: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
	const id = `${timeZone}|${key}`
	let f = FORMATS.get(id)
	if (f === undefined) FORMATS.set(id, (f = new Intl.DateTimeFormat(key.startsWith('gb') ? 'en-GB' : 'en-US', { timeZone, ...options })))
	return f
}

interface Parts {
	year: number
	month: number
	day: number
	hour: number
	minute: number
	second: number
}

function zonedParts(ms: number, timeZone: string): Parts {
	const out: Record<string, number> = {}
	const parts = fmt(timeZone, 'us-parts', { hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(ms))
	for (const part of parts) if (part.type !== 'literal') out[part.type] = Number(part.value)
	return out as unknown as Parts
}

/** Local wall clock minus UTC at instant `ms`. */
export function offsetAt(ms: number, timeZone: string): number {
	const p = zonedParts(ms, timeZone)
	return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
}

const dateNum = (p: Parts) => p.year * 10_000 + p.month * 100 + p.day

/**
 * The first instant of local date `year-month-day` (month 1 to 12; the day may overflow). Where a DST change skips
 * midnight itself, the day starts at the transition, found by bisection.
 */
export function localMidnight(year: number, month: number, day: number, timeZone: string): number {
	const wall = Date.UTC(year, month - 1, day)
	const n = new Date(wall)
	const target = n.getUTCFullYear() * 10_000 + (n.getUTCMonth() + 1) * 100 + n.getUTCDate()
	const candidates = [wall - offsetAt(wall - DAY_MS, timeZone), wall - offsetAt(wall + DAY_MS, timeZone)]
	const starts = candidates.filter((c) => dateNum(zonedParts(c, timeZone)) === target && dateNum(zonedParts(c - 1000, timeZone)) < target)
	if (starts.length > 0) return Math.min(...starts)
	let lo = Math.min(...candidates) - 3 * HOUR_MS
	let hi = Math.max(...candidates) + 3 * HOUR_MS
	while (hi - lo > 1000) {
		const mid = Math.floor((lo + hi) / 2000) * 1000
		if (dateNum(zonedParts(mid, timeZone)) < target) lo = mid
		else hi = mid
	}
	return hi
}

/** The start of each local day that [x0, x1) touches, x0 first in place of its own day's midnight. */
export function dayStarts(x0: number, x1: number, timeZone: string): number[] {
	const p = zonedParts(x0, timeZone)
	const out = [x0]
	for (let i = 1; ; i += 1) {
		const t = localMidnight(p.year, p.month, p.day + i, timeZone)
		if (t >= x1) return out
		out.push(t)
	}
}

const dayKey = (ms: number, timeZone: string) => fmt(timeZone, 'ca-day', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))
const hhmm = (ms: number, timeZone: string) => fmt(timeZone, 'gb-time', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms))
const weekday = (ms: number, timeZone: string) => fmt(timeZone, 'us-weekday', { weekday: 'short' }).format(new Date(ms))

/** "17:00" today, "Sun 20:45" on another day. */
export function clock(ms: number, nowMs: number, timeZone: string): string {
	return dayKey(ms, timeZone) === dayKey(nowMs, timeZone) ? hhmm(ms, timeZone) : `${weekday(ms, timeZone)} ${hhmm(ms, timeZone)}`
}

/** "Tue 8": a weekly window touches 8 local days, so its first and last can share a weekday. */
export const dayLabel = (ms: number, timeZone: string): string => `${weekday(ms, timeZone)} ${zonedParts(ms, timeZone).day}`
/** "Mon 09:12", always with the day. */
export const dayClock = (ms: number, timeZone: string): string => `${weekday(ms, timeZone)} ${hhmm(ms, timeZone)}`

/** "5m", "6h 05m", "3d 4h". */
export function duration(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / MINUTE_MS))
	if (minutes < 60) return `${minutes}m`
	const hours = Math.floor(minutes / 60)
	if (hours < 48) return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
	return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

export interface TimeTick {
	at: number
	label: string
}

/**
 * Local-time x ticks: the smallest step whose labels sit at least `minPx` apart. Hour steps align to local hours
 * (half-hour zones included), day steps to local midnight.
 */
export function timeTicks(x0: number, x1: number, plotWidth: number, timeZone: string, kind: 'hours' | 'days'): TimeTick[] {
	const span = x1 - x0
	if (!(span > 0)) return []
	const options = kind === 'hours' ? { steps: [1, 2, 3, 6], unit: HOUR_MS, minPx: 44 } : { steps: [1, 2, 3, 7], unit: DAY_MS, minPx: 40 }
	const stepN = options.steps.find((s) => (plotWidth * s * options.unit) / span >= options.minPx) ?? options.steps.at(-1)!
	const ticks: TimeTick[] = []
	if (kind === 'hours') {
		const step = stepN * HOUR_MS
		let wall = Math.ceil((x0 + offsetAt(x0, timeZone)) / step) * step
		for (let guard = 0; guard < 200; guard += 1, wall += step) {
			const at = wall - offsetAt(wall - offsetAt(x0, timeZone), timeZone)
			if (at > x1) break
			// A wall hour that a DST change skips maps onto another hour: leave it out rather than label it twice.
			if (at < x0 || zonedParts(at, timeZone).hour !== new Date(wall).getUTCHours() || at === ticks.at(-1)?.at) continue
			ticks.push({ at, label: hhmm(at, timeZone) })
		}
		return ticks
	}
	const start = zonedParts(x0, timeZone)
	for (let i = 0, n = 0; n < 400; n += 1) {
		const at = localMidnight(start.year, start.month, start.day + n, timeZone)
		if (at > x1) break
		if (at < x0) continue
		if (i % stepN === 0) ticks.push({ at, label: weekday(at, timeZone) })
		i += 1
	}
	return ticks
}
