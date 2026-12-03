import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import { clock, shortDate } from './list-model'

/** A request covers the time up to the next one of its thread, but no further than this: a longer idle belongs to no request (the timeline folds it too). */
export const REACH_MS = 3 * 60_000

/**
 * A stretch of the session on the clock, both ends included, in epoch ms. The detail holds one (or none) and every
 * section reads it; the timeline draws it, the context chart draws it as a range of request rows.
 */
export interface Stretch {
	readonly start: number
	readonly end: number
}

/** A stretch from two times in any order. Null when they are the same instant or not finite. */
export function stretchBetween(a: number, b: number): Stretch | null {
	if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return null
	return { start: Math.min(a, b), end: Math.max(a, b) }
}

/** A mark (a tool call, a bar) that touches the stretch at all. */
export const overlapsStretch = (s: Stretch | null, start: number, end: number): boolean => s === null || (end >= s.start && start <= s.end)

/**
 * Which request rows a stretch covers, by row index; null when there is no stretch (every row counts). A request covers
 * the time from its own start to just before the next request of its thread (the last one, to the thread's last activity):
 * a stretch inside one request is that request, one in a long idle or before the first request covers none.
 */
export function stretchMask(d: SessionDetail, s: Stretch | null): readonly boolean[] | null {
	if (s === null) return null
	const cached = masks.get(d)
	if (cached !== undefined && cached.start === s.start && cached.end === s.end) return cached.mask
	const r = d.requests.rows
	if (!r.at.some((v) => v !== null)) return null
	const mask: boolean[] = new Array<boolean>(r.id.length).fill(false)
	const byThread = new Map<number, number[]>()
	r.thread.forEach((t, i) => {
		if (r.at[i] === null) return
		const list = byThread.get(t) ?? []
		list.push(i)
		byThread.set(t, list)
	})
	const ends = threadEnds(d)
	for (const [t, list] of byThread) {
		const finish = ends.get(d.requests.dims.thread[t]!)!
		list.sort((a, b) => r.at[a]! - r.at[b]!)
		list.forEach((i, k) => {
			const next = list[k + 1]
			const to = reach(r.at[i]!, next === undefined ? undefined : r.at[next]!, finish)
			mask[i] = r.at[i]! <= s.end && to >= s.start
		})
	}
	masks.set(d, { start: s.start, end: s.end, mask })
	return mask
}
const masks = new WeakMap<object, { start: number; end: number; mask: boolean[] }>()

/** Where a request at `at` stops covering: just before the next of its thread, or the thread's end, but no later than `REACH_MS` on. */
const reach = (at: number, next: number | undefined, finish: number): number => Math.max(at, Math.min(next === undefined ? finish : next - 1, at + REACH_MS))

/** The request rows of `rows` the stretch covers, in order. */
export function stretchRows(d: SessionDetail, rows: readonly number[], s: Stretch | null): readonly number[] {
	const mask = stretchMask(d, s)
	return mask === null ? rows : rows.filter((i) => mask[i])
}

/**
 * The first and last request row of `rows` in the stretch, for the context chart (whose x axis is the request, not the
 * clock). Null when the thread has no request in it: the chart then selects nothing.
 */
export function stretchToRowRange(d: SessionDetail, rows: readonly number[], s: Stretch | null): readonly [number, number] | null {
	if (s === null || stretchMask(d, s) === null) return null
	const inside = stretchRows(d, rows, s)
	return inside.length === 0 ? null : [inside[0]!, inside.at(-1)!]
}

/** The last moment each thread has any record of: its last request, tool call or activity. */
function threadEnds(d: SessionDetail): Map<string, number> {
	const ends = new Map<string, number>()
	const note = (thread: string, v: number | null | undefined) => {
		if (v !== null && v !== undefined && v > (ends.get(thread) ?? -Infinity)) ends.set(thread, v)
	}
	d.requests.rows.at.forEach((v, i) => note(d.requests.dims.thread[d.requests.rows.thread[i]!]!, v))
	d.spans.rows.end.forEach((v, i) => note(d.spans.dims.thread[d.spans.rows.thread[i]!]!, v))
	d.activity.rows.end.forEach((v, i) => note(d.activity.dims.thread[d.activity.rows.thread[i]!]!, v))
	return ends
}

/**
 * The stretch a drag over request rows `a` to `b` of `rows` selects: from the first request's time to just before the
 * next request of the thread, or `REACH_MS` after the last picked one when that is sooner (the last request of a thread
 * runs to its last activity, within the same reach), so the tool calls it made are in it and
 * `stretchToRowRange` gives the same rows back.
 */
export function rowRangeToStretch(d: SessionDetail, rows: readonly number[], a: number, b: number): Stretch | null {
	const lo = Math.min(rows.indexOf(a), rows.indexOf(b))
	const hi = Math.max(rows.indexOf(a), rows.indexOf(b))
	if (lo < 0) return null
	const at = d.requests.rows.at
	const start = rows.slice(lo, hi + 1).map((i) => at[i]).find((v) => v !== null && v !== undefined)
	if (start === null || start === undefined) return null
	const next = rows.slice(hi + 1).map((i) => at[i]).find((v) => v !== null && v !== undefined)
	const last = rows.slice(lo, hi + 1).map((i) => at[i]).filter((v): v is number => v !== null && v !== undefined).at(-1)!
	const end = reach(last, next, threadEnds(d).get(d.requests.dims.thread[d.requests.rows.thread[rows[hi]!]!]!) ?? last)
	return { start, end }
}

/** "14:10 – 14:32", with the day on each end when they differ. */
export function stretchLabel(s: Stretch): string {
	const same = new Date(s.start).toDateString() === new Date(s.end).toDateString()
	return same ? `${clock(s.start)} – ${clock(s.end)}` : `${shortDate(s.start)} ${clock(s.start)} – ${shortDate(s.end)} ${clock(s.end)}`
}

/** The session totals over the request rows in the stretch; the whole totals when there is none. */
export function stretchTotals(d: SessionDetail, s: Stretch | null): SessionDetail['totals'] {
	const keep = stretchMask(d, s)
	if (keep === null) return d.totals
	const r = d.requests.rows
	const cause = { ttl_expiry: 'afterIdle', compaction: 'afterCompaction', model_switch: 'modelSwitch', prefix_mutation: 'prefixChange', unexplained: 'unexplained' } as const
	const count = { afterIdle: 0, afterCompaction: 0, modelSwitch: 0, prefixChange: 0, unexplained: 0 }
	const usd: Record<keyof typeof count, number | null> = { afterIdle: null, afterCompaction: null, modelSwitch: null, prefixChange: null, unexplained: null }
	let requests = 0
	let uncached = 0
	let cacheRead = 0
	let cacheWrite = 0
	let output = 0
	let compactions = 0
	let total: number | null = null
	let unpriced = 0
	for (let i = 0; i < r.id.length; i += 1) {
		if (!keep[i]) continue
		requests += r.n[i]!
		uncached += r.uncached[i]!
		cacheRead += r.cacheRead[i]!
		cacheWrite += r.cacheWrite[i]!
		output += r.output[i]!
		compactions += r.compactions[i]!
		if (r.usd[i] === null) unpriced += r.n[i]!
		else total = (total ?? 0) + r.usd[i]!
		const c = r.breakCause[i]!
		if (c < 0) continue
		const key = cause[d.requests.dims.cause[c] as keyof typeof cause]
		if (key === undefined) continue
		count[key] += 1
		if (r.wasteUsd[i] !== null) usd[key] = (usd[key] ?? 0) + r.wasteUsd[i]!
	}
	const part = (key: keyof typeof count) => ({ count: count[key], usd: usd[key] })
	return {
		...d.totals,
		requests,
		uncached,
		cacheRead,
		cacheWrite,
		output,
		usd: total,
		unpriced,
		compactions,
		breaks: { rebuilds: count.afterIdle + count.modelSwitch + count.prefixChange + count.unexplained, afterIdle: part('afterIdle'), afterCompaction: part('afterCompaction'), modelSwitch: part('modelSwitch'), prefixChange: part('prefixChange'), unexplained: part('unexplained') },
	}
}
