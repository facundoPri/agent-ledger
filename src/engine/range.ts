import {
	TIME_RANGE_PRESETS,
	type TimeRange,
	type TimeRangeInput,
	type TimeRangePreset,
} from '../domain.ts'

export const MS_PER_DAY = 24 * 60 * 60 * 1_000
export const DAYS_PER_WEEK = 7
export const MIN_WEEKLY_SPAN_DAYS = 1

export const ALL_TIME_RANGE: TimeRange = {
	kind: 'all',
	preset: 'all',
	sinceMs: null,
	untilMs: null,
	explicitDays: null,
	label: 'all',
}

export type ResolveTimeRangeResult =
	| { readonly ok: true; readonly range: TimeRange }
	| { readonly ok: false; readonly message: string }

export interface EffectiveSpan {
	readonly earliestAt: number | null
	readonly latestAt: number | null
	readonly spanDays: number | null
	readonly spanWeeks: number | null
}

const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATETIME_PATTERN =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/

interface ParsedIsoTimestamp {
	readonly ms: number
	readonly dateOnly: boolean
}

function makeUtcDate(
	year: number,
	month: number,
	day: number,
	hour = 0,
	minute = 0,
	second = 0,
	ms = 0,
): Date {
	// Use setUTCFullYear so years < 0100 are not mapped to 1900 + year by Date.UTC.
	const date = new Date(0)
	date.setUTCFullYear(year, month - 1, day)
	date.setUTCHours(hour, minute, second, ms)
	return date
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12 || day < 1 || day > 31) return false
	const probe = makeUtcDate(year, month, day)
	return (
		probe.getUTCFullYear() === year &&
		probe.getUTCMonth() === month - 1 &&
		probe.getUTCDate() === day
	)
}

function parseStrictIsoTimestamp(raw: string, bound: 'since' | 'until'): ParsedIsoTimestamp | null {
	const trimmed = raw.trim()
	if (trimmed.length === 0) return null

	const dateOnlyMatch = ISO_DATE_ONLY_PATTERN.exec(trimmed)
	if (dateOnlyMatch) {
		const year = Number(dateOnlyMatch[1])
		const month = Number(dateOnlyMatch[2])
		const day = Number(dateOnlyMatch[3])
		if (!isValidCalendarDate(year, month, day)) return null
		const date =
			bound === 'since'
				? makeUtcDate(year, month, day, 0, 0, 0, 0)
				: makeUtcDate(year, month, day, 23, 59, 59, 999)
		const ms = date.getTime()
		return Number.isFinite(ms) ? { ms, dateOnly: true } : null
	}

	const dtMatch = ISO_DATETIME_PATTERN.exec(trimmed)
	if (!dtMatch) return null

	const year = Number(dtMatch[1])
	const month = Number(dtMatch[2])
	const day = Number(dtMatch[3])
	const hour = Number(dtMatch[4])
	const minute = Number(dtMatch[5])
	const second = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0
	const msPart = dtMatch[7] !== undefined ? Number(dtMatch[7].padEnd(3, '0')) : 0
	const tz = dtMatch[8]!

	if (!isValidCalendarDate(year, month, day)) return null
	if (hour > 23 || minute > 59 || second > 59) return null

	let offsetMinutes = 0
	if (tz !== 'Z') {
		const sign = tz[0] === '-' ? -1 : 1
		const tzHours = Number(tz.slice(1, 3))
		const tzMinutes = Number(tz.slice(4, 6))
		if (tzHours > 23 || tzMinutes > 59) return null
		offsetMinutes = sign * (tzHours * 60 + tzMinutes)
	}

	const utcMs =
		makeUtcDate(year, month, day, hour, minute, second, msPart).getTime() - offsetMinutes * 60_000
	return Number.isFinite(utcMs) ? { ms: utcMs, dateOnly: false } : null
}

export function isTimeRangePreset(value: string): value is TimeRangePreset {
	return (TIME_RANGE_PRESETS as readonly string[]).includes(value)
}

export function isBoundedTimeRange(range: TimeRange | undefined | null): boolean {
	return range !== undefined && range !== null && range.kind !== 'all'
}

export function timeRangesEqual(
	a: TimeRange | undefined | null,
	b: TimeRange | undefined | null,
): boolean {
	const left = a ?? ALL_TIME_RANGE
	const right = b ?? ALL_TIME_RANGE
	return (
		left.kind === right.kind &&
		left.preset === right.preset &&
		left.sinceMs === right.sinceMs &&
		left.untilMs === right.untilMs &&
		left.explicitDays === right.explicitDays &&
		left.label === right.label
	)
}

export function isInTimeRange(atMs: number, range: TimeRange | undefined | null): boolean {
	if (!isBoundedTimeRange(range)) return true
	if (!Number.isFinite(atMs) || atMs <= 0) return false
	if (range!.sinceMs !== null && atMs < range!.sinceMs) return false
	if (range!.untilMs !== null && atMs > range!.untilMs) return false
	return true
}

export function resolveTimeRange(
	input: TimeRangeInput | undefined | null,
	nowMs = Date.now(),
): ResolveTimeRangeResult {
	const rawSince = input?.since ?? null
	const rawUntil = input?.until ?? null

	let untilMs: number | null = null
	let untilDateOnly = false
	let untilLabel: string | null = null

	if (rawUntil !== null) {
		const trimmedUntil = rawUntil.trim()
		const parsedUntil = parseStrictIsoTimestamp(trimmedUntil, 'until')
		if (parsedUntil === null) {
			return {
				ok: false,
				message: `Invalid value for --until: ${rawUntil} (expected ISO-8601 date or timestamp, e.g. 2026-11-25 or 2026-11-25T12:00:00Z)`,
			}
		}
		untilMs = parsedUntil.ms
		untilDateOnly = parsedUntil.dateOnly
		untilLabel = trimmedUntil
	}

	if (rawSince === null || rawSince.trim() === 'all') {
		if (untilMs === null) {
			return { ok: true, range: ALL_TIME_RANGE }
		}
		return {
			ok: true,
			range: {
				kind: 'custom',
				preset: 'custom',
				sinceMs: null,
				untilMs,
				explicitDays: null,
				label: `until ${untilLabel}`,
			},
		}
	}

	const trimmedSince = rawSince.trim()
	if (trimmedSince === '7d' || trimmedSince === '30d') {
		const days: 7 | 30 = trimmedSince === '7d' ? 7 : 30
		if (untilMs === null) {
			return {
				ok: true,
				range: {
					kind: 'preset',
					preset: trimmedSince,
					sinceMs: nowMs - days * MS_PER_DAY,
					untilMs: null,
					explicitDays: days,
					label: trimmedSince,
				},
			}
		}
		const anchorMs = untilDateOnly ? untilMs + 1 : untilMs
		return {
			ok: true,
			range: {
				kind: 'custom',
				preset: 'custom',
				sinceMs: anchorMs - days * MS_PER_DAY,
				untilMs,
				explicitDays: days,
				label: `${trimmedSince} until ${untilLabel}`,
			},
		}
	}

	const parsedSince = parseStrictIsoTimestamp(trimmedSince, 'since')
	if (parsedSince === null) {
		return {
			ok: false,
			message: `Invalid value for --since: ${rawSince} (expected: 7d|30d|all|<ISO-8601>)`,
		}
	}

	if (untilMs !== null && parsedSince.ms > untilMs) {
		return {
			ok: false,
			message: `Invalid time range: --since (${trimmedSince}) must be less than or equal to --until (${untilLabel})`,
		}
	}

	return {
		ok: true,
		range: {
			kind: 'custom',
			preset: 'custom',
			sinceMs: parsedSince.ms,
			untilMs,
			explicitDays: null,
			label: untilLabel === null ? `since ${trimmedSince}` : `${trimmedSince}..${untilLabel}`,
		},
	}
}

export function computeEffectiveSpan(params: {
	readonly range?: TimeRange | null
	readonly earliestObservedAt: number | null
	readonly latestObservedAt: number | null
	readonly nowMs?: number
}): EffectiveSpan {
	const range = params.range ?? ALL_TIME_RANGE
	const earliest =
		params.earliestObservedAt !== null &&
		Number.isFinite(params.earliestObservedAt) &&
		params.earliestObservedAt > 0
			? params.earliestObservedAt
			: null
	const latest =
		params.latestObservedAt !== null &&
		Number.isFinite(params.latestObservedAt) &&
		params.latestObservedAt > 0
			? params.latestObservedAt
			: null

	const finalizeDays = (rawDays: number | null): EffectiveSpan => {
		if (rawDays === null || !Number.isFinite(rawDays) || rawDays <= 0) {
			return { earliestAt: earliest, latestAt: latest, spanDays: null, spanWeeks: null }
		}
		return {
			earliestAt: earliest,
			latestAt: latest,
			spanDays: rawDays,
			spanWeeks: rawDays >= MIN_WEEKLY_SPAN_DAYS ? rawDays / DAYS_PER_WEEK : null,
		}
	}

	if (range.kind === 'preset') {
		// Preset windows are open-ended at the top; extend the denominator if observations occur past the anchor.
		const anchorEnd = range.sinceMs + range.explicitDays * MS_PER_DAY
		if (latest !== null && latest > anchorEnd) {
			return finalizeDays((latest - range.sinceMs + 1) / MS_PER_DAY)
		}
		return finalizeDays(range.explicitDays)
	}

	if (range.kind === 'all') {
		if (earliest !== null && latest !== null && latest > earliest) {
			return finalizeDays((latest - earliest) / MS_PER_DAY)
		}
		return finalizeDays(null)
	}

	// Custom range:
	if (range.explicitDays !== null) {
		return finalizeDays(range.explicitDays)
	}

	if (range.sinceMs !== null && range.untilMs !== null) {
		// Normalized inclusive millisecond bounds [sinceMs, untilMs] contain (untilMs - sinceMs + 1) ms.
		const widthMs = range.untilMs - range.sinceMs + 1
		return finalizeDays(widthMs > 0 ? widthMs / MS_PER_DAY : null)
	}

	if (range.sinceMs !== null && range.untilMs === null) {
		const endCandidates: number[] = []
		if (params.nowMs !== undefined && Number.isFinite(params.nowMs) && params.nowMs > 0) {
			endCandidates.push(params.nowMs)
		}
		if (latest !== null) {
			endCandidates.push(latest)
		}
		const endMs = endCandidates.length > 0 ? Math.max(...endCandidates) : null
		if (endMs === null || endMs <= range.sinceMs) {
			return finalizeDays(null)
		}
		return finalizeDays((endMs - range.sinceMs) / MS_PER_DAY)
	}

	if (range.sinceMs === null && range.untilMs !== null) {
		if (earliest === null) return finalizeDays(null)
		const widthMs = Math.max(range.untilMs, latest ?? range.untilMs) - earliest + 1
		return finalizeDays(widthMs > 0 ? widthMs / MS_PER_DAY : null)
	}

	return finalizeDays(null)
}

export function scaleUsdPerWeek(usd: number, spanWeeks: number | null): number | null {
	if (!Number.isFinite(usd)) return null
	if (spanWeeks === null || !Number.isFinite(spanWeeks) || spanWeeks <= 0) return null
	return usd / spanWeeks
}
