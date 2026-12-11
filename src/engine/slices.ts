import type { Request, Slice, ThreadId, ToolSpan, Wake } from '../domain.ts'

// P3: Slices are derived on read, never stored, so a change to the precedence rule cannot leave stale rows behind.
// Precedence inside a turn is `tool`, then `model`. Between turns the thread is `wait_input`.

interface Interval {
	readonly start: number
	readonly end: number
}

function groupByThread<T extends { readonly thread: ThreadId }>(items: readonly T[]): Map<ThreadId, T[]> {
	const groups = new Map<ThreadId, T[]>()
	for (const item of items) {
		const group = groups.get(item.thread)
		if (group === undefined) groups.set(item.thread, [item])
		else group.push(item)
	}
	return groups
}

/** Merges overlapping intervals, so parallel tool calls become one interval that ends at the last end. */
function mergeIntervals(intervals: Interval[]): Interval[] {
	const sorted = intervals.sort((a, b) => a.start - b.start || a.end - b.end)
	const merged: Interval[] = []
	for (const interval of sorted) {
		const last = merged.at(-1)
		if (last !== undefined && interval.start <= last.end) merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, interval.end) }
		else merged.push(interval)
	}
	return merged
}

function threadSlices(
	thread: ThreadId,
	requests: readonly Request[],
	spans: readonly ToolSpan[],
	wakes: readonly Wake[],
): Slice[] {
	const ordered = [...wakes].sort((a, b) => a.at - b.at)
	const spansByStart = [...spans].sort((a, b) => a.start - b.start)
	const requestTimes = requests.map((request) => request.at).sort((a, b) => a - b)
	const slices: Slice[] = []
	const push = (state: 'model' | 'tool', start: number, end: number) => {
		if (end > start) slices.push({ thread, state, start, end, wake: null })
	}

	let spanIndex = 0
	let requestIndex = 0
	let previousEnd: number | null = null
	for (let i = 0; i < ordered.length; i += 1) {
		const wake = ordered[i]!
		const limit = ordered[i + 1]?.at ?? Number.POSITIVE_INFINITY
		if (previousEnd !== null && wake.at > previousEnd) slices.push({ thread, state: 'wait_input', start: previousEnd, end: wake.at, wake })

		// A turn ends at its last activity: its last timed record when the harness gives one, its last span end or request.
		// A span with no end contributes only its start.
		let turnEnd = wake.end === null ? wake.at : Math.max(wake.at, Math.min(wake.end, limit))
		const tools: Interval[] = []
		while (spanIndex < spansByStart.length && spansByStart[spanIndex]!.start < limit) {
			const span = spansByStart[spanIndex]!
			spanIndex += 1
			if (span.start < wake.at) continue
			const end = Math.min(span.end ?? span.start, limit)
			turnEnd = Math.max(turnEnd, end)
			tools.push({ start: span.start, end })
		}
		while (requestIndex < requestTimes.length && requestTimes[requestIndex]! < limit) {
			const at = requestTimes[requestIndex]!
			requestIndex += 1
			if (at >= wake.at) turnEnd = Math.max(turnEnd, at)
		}

		let cursor = wake.at
		for (const tool of mergeIntervals(tools)) {
			const start = Math.max(tool.start, cursor)
			const end = Math.min(tool.end, turnEnd)
			if (end <= start) continue
			push('model', cursor, start)
			push('tool', start, end)
			cursor = end
		}
		push('model', cursor, turnEnd)
		previousEnd = turnEnd
	}
	return slices
}

export function buildSlices(
	requests: readonly Request[],
	spans: readonly ToolSpan[],
	wakes: readonly Wake[],
): Slice[] {
	const requestsByThread = groupByThread(requests)
	const spansByThread = groupByThread(spans)
	const slices: Slice[] = []
	for (const [thread, threadWakes] of groupByThread(wakes)) {
		slices.push(...threadSlices(thread, requestsByThread.get(thread) ?? [], spansByThread.get(thread) ?? [], threadWakes))
	}
	return slices
}

/** A `wait_input` longer than this is idle between turns, not waiting on you. */
export const IDLE_AFTER_MS = 30 * 60_000

/** Wall-clock time of one session. Parallel threads count once: `tool` wins over `model`, and either over a wait. */
export interface TimeSplit {
	/** `modelMs + toolMs`. */
	readonly activeMs: number
	readonly modelMs: number
	readonly toolMs: number
	/** Main-thread waits up to `IDLE_AFTER_MS` while nothing else ran. */
	readonly waitMs: number
	/** Main-thread waits over `IDLE_AFTER_MS` (measured after taking out other threads' work) while nothing else ran. */
	readonly idleMs: number
}

function lengthOf(intervals: readonly Interval[]): number {
	return intervals.reduce((acc, interval) => acc + interval.end - interval.start, 0)
}

/** `a` minus `b`, both merged and sorted. */
function subtract(a: readonly Interval[], b: readonly Interval[]): Interval[] {
	const out: Interval[] = []
	let j = 0
	for (const interval of a) {
		let start = interval.start
		while (j < b.length && b[j]!.end <= start) j += 1
		let k = j
		while (k < b.length && b[k]!.start < interval.end) {
			if (b[k]!.start > start) out.push({ start, end: b[k]!.start })
			start = Math.max(start, b[k]!.end)
			k += 1
		}
		if (start < interval.end) out.push({ start, end: interval.end })
	}
	return out
}

export function timeSplit(slices: readonly Slice[], mainThreads: ReadonlySet<ThreadId>): TimeSplit {
	const of = (pick: (slice: Slice) => boolean) => mergeIntervals(slices.filter(pick).map((slice) => ({ start: slice.start, end: slice.end })))
	const tool = of((slice) => slice.state === 'tool')
	const active = of((slice) => slice.state !== 'wait_input')
	// A wait is idle by what is left of it once other threads' work is taken out.
	const waits = { short: [] as Interval[], idle: [] as Interval[] }
	for (const slice of slices) {
		if (slice.state !== 'wait_input' || !mainThreads.has(slice.thread)) continue
		const left = subtract([{ start: slice.start, end: slice.end }], active)
		;(lengthOf(left) > IDLE_AFTER_MS ? waits.idle : waits.short).push(...left)
	}
	const toolMs = lengthOf(tool)
	const activeMs = lengthOf(active)
	const idle = mergeIntervals(waits.idle)
	return { activeMs, modelMs: activeMs - toolMs, toolMs, waitMs: lengthOf(subtract(mergeIntervals(waits.short), idle)), idleMs: lengthOf(idle) }
}
