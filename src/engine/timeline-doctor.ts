import { WAKE_SOURCES, type MetricBasis, type TimeRange, type TimelineFacts, type WakeSource } from '../domain.ts'
import { isInTimeRange } from './range.ts'

// P3: health of the timeline facts. The unknown Wake share and the torn spans say whether the classification rules still fit the transcripts.

export interface TimelineDoctor {
	readonly basis: MetricBasis
	readonly wakes: number
	readonly wakesBySource: Readonly<Record<WakeSource, number>>
	readonly unknownWakes: number
	/** Null when the range holds no Wake. */
	readonly unknownWakeShare: number | null
	readonly toolSpans: number
	readonly tornSpans: number
	/** Counted over the whole cache, because the count is kept per transcript file, not per time. */
	readonly outOfOrderTimestamps: number
}

export function buildTimelineDoctor(timeline: TimelineFacts, range: TimeRange): TimelineDoctor {
	const wakesBySource = Object.fromEntries(WAKE_SOURCES.map((source) => [source, 0])) as Record<WakeSource, number>
	let wakes = 0
	for (const wake of timeline.wakes) {
		if (!isInTimeRange(wake.at, range)) continue
		wakes += 1
		wakesBySource[wake.source] += 1
	}
	let toolSpans = 0
	let tornSpans = 0
	for (const span of timeline.toolSpans) {
		if (!isInTimeRange(span.start, range)) continue
		toolSpans += 1
		if (span.end === null) tornSpans += 1
	}
	return {
		basis: 'exact',
		wakes,
		wakesBySource,
		unknownWakes: wakesBySource.unknown,
		unknownWakeShare: wakes === 0 ? null : wakesBySource.unknown / wakes,
		toolSpans,
		tornSpans,
		outOfOrderTimestamps: timeline.outOfOrder,
	}
}
