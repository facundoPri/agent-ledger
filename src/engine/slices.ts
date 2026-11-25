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

		// A turn ends at its last activity. A span with no end contributes only its start.
		let turnEnd = wake.at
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
