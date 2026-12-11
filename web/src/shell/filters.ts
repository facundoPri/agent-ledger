export const RANGE_PRESETS = [
	{ id: 'five-hour-window', label: '5 h window' },
	{ id: 'weekly-window', label: 'Weekly window' },
	{ id: 'today', label: 'Today' },
	{ id: 'this-month', label: 'This month' },
	{ id: 'last-month', label: 'Last month' },
	{ id: 'last-2-months', label: 'Last 2 months' },
	{ id: 'previous-2-months', label: 'Previous 2 months' },
	{ id: '7d', label: 'Last 7 days' },
	{ id: '30d', label: 'Last 30 days' },
	{ id: '90d', label: 'Last 90 days' },
	{ id: 'all', label: 'All time' },
] as const

export type RangePreset = (typeof RANGE_PRESETS)[number]['id']

/** The presets that follow a plan's open window: offered only while a plan of the chosen harnesses has that window open. */
export type WindowPreset = Extract<RangePreset, 'five-hour-window' | 'weekly-window'>
export const isWindowPreset = (preset: RangePreset): preset is WindowPreset => preset === 'five-hour-window' || preset === 'weekly-window'

/** An open window: `fromMs` when it opened, `toMs` when it resets. */
export interface WindowSpan {
	readonly fromMs: number
	readonly toMs: number
}

/** The open windows of the plan the range presets follow; `null` when no plan of the chosen harnesses has that window open. */
export interface OpenWindows {
	readonly 'five-hour-window': WindowSpan | null
	readonly 'weekly-window': WindowSpan | null
}

export const NO_WINDOWS: OpenWindows = { 'five-hour-window': null, 'weekly-window': null }

/** A local calendar day, `YYYY-MM-DD`. */
export type IsoDay = string & { readonly __isoDay: true }

export type RangeFilter = { readonly kind: 'preset'; readonly preset: RangePreset } | { readonly kind: 'exact'; readonly from: IsoDay; readonly to: IsoDay }

export type RepoFilter = { readonly kind: 'all' } | { readonly kind: 'others' } | { readonly kind: 'repo'; readonly id: string }

export type Unit = 'usd' | 'tokens'

export interface Filters {
	readonly range: RangeFilter
	readonly repo: RepoFilter
	/** `null` until the reader picks: then the harnesses active in the last 30 days. */
	readonly harnesses: readonly string[] | null
	readonly unit: Unit
}

export const DEFAULT_FILTERS: Filters = { range: { kind: 'preset', preset: 'this-month' }, repo: { kind: 'all' }, harnesses: null, unit: 'usd' }

/** Both ends inclusive. `from` is null for All time. */
export interface DayRange {
	readonly from: IsoDay | null
	readonly to: IsoDay
	/**
	 * A window preset: the window's instants, inside the days `from`–`to`. Data with an hour or a time keeps only what
	 * falls in it; data kept by day counts the whole days.
	 */
	readonly window?: WindowSpan & { readonly label: string }
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

export function parseIsoDay(value: unknown): IsoDay | null {
	if (typeof value !== 'string' || !ISO_DAY.test(value)) return null
	const [y, m, d] = value.split('-').map(Number) as [number, number, number]
	if (y < 1970) return null
	const date = new Date(y, m - 1, d)
	return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? (value as IsoDay) : null
}

export function isoDay(date: Date): IsoDay {
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` as IsoDay
}

function dateOf(day: IsoDay): Date {
	const [y, m, d] = day.split('-').map(Number) as [number, number, number]
	return new Date(y, m - 1, d)
}

const addDays = (day: IsoDay, n: number): IsoDay => {
	const date = dateOf(day)
	date.setDate(date.getDate() + n)
	return isoDay(date)
}

/** First day of the month `offset` months from `day`'s month. */
const monthStart = (day: IsoDay, offset: number): IsoDay => {
	const date = dateOf(day)
	return isoDay(new Date(date.getFullYear(), date.getMonth() + offset, 1))
}

export function resolveRange(range: RangeFilter, today: IsoDay, windows: OpenWindows = NO_WINDOWS): DayRange {
	if (range.kind === 'exact') return range.from <= range.to ? { from: range.from, to: range.to } : { from: range.to, to: range.from }
	switch (range.preset) {
		case 'five-hour-window':
		case 'weekly-window': {
			const span = windows[range.preset]
			// The window closed or the plan has none (a saved choice): the days it would most likely cover.
			if (span === null) return range.preset === 'weekly-window' ? { from: addDays(today, -6), to: today } : { from: today, to: today }
			const label = RANGE_PRESETS.find((p) => p.id === range.preset)!.label
			const from = isoDay(new Date(span.fromMs))
			return { from: from > today ? today : from, to: today, window: { ...span, label } }
		}
		case 'today':
			return { from: today, to: today }
		case 'this-month':
			return { from: monthStart(today, 0), to: today }
		case 'last-month':
			return { from: monthStart(today, -1), to: addDays(monthStart(today, 0), -1) }
		case 'last-2-months':
			return { from: monthStart(today, -1), to: today }
		case 'previous-2-months':
			return { from: monthStart(today, -2), to: addDays(monthStart(today, 0), -1) }
		case '7d':
			return { from: addDays(today, -6), to: today }
		case '30d':
			return { from: addDays(today, -29), to: today }
		case '90d':
			return { from: addDays(today, -89), to: today }
		case 'all':
			return { from: null, to: today }
	}
}

export const inRange = (day: IsoDay, range: DayRange): boolean => (range.from === null || day >= range.from) && day <= range.to

const HOUR_MS = 3_600_000

/** An hour row (its UTC hour start) in the range: by day, and inside the window when the range is one. */
export const hourInRange = (hourStartMs: number, range: DayRange): boolean =>
	range.window === undefined ? inRange(isoDay(new Date(hourStartMs)), range) : hourStartMs + HOUR_MS > range.window.fromMs && hourStartMs < range.window.toMs

/** Something that ran from `start` to `end` (epoch ms) and overlaps the range. */
export const spanInRange = (start: number, end: number, range: DayRange): boolean =>
	range.window === undefined ? (range.from === null || isoDay(new Date(end)) >= range.from) && isoDay(new Date(start)) <= range.to : end >= range.window.fromMs && start < range.window.toMs

/** "Nov 1 – 27", "Oct 1 – Nov 30", "Dec 20, 2025 – Jan 5"; the year shows only when it is not this year. */
export function rangeLabel(range: DayRange, today: IsoDay): string {
	if (range.window !== undefined) return range.window.label
	if (range.from === null) return 'All time'
	const from = dateOf(range.from)
	const to = dateOf(range.to)
	const year = dateOf(today).getFullYear()
	const month = (d: Date) => d.toLocaleString('en-US', { month: 'short' })
	const withYear = (d: Date) => (d.getFullYear() === year ? '' : `, ${d.getFullYear()}`)
	if (range.from === range.to) return `${month(from)} ${from.getDate()}${withYear(from)}`
	const sameMonth = from.getFullYear() === to.getFullYear() && from.getMonth() === to.getMonth()
	const end = sameMonth ? `${to.getDate()}` : `${month(to)} ${to.getDate()}`
	const fromYear = from.getFullYear() === to.getFullYear() ? '' : withYear(from)
	return `${month(from)} ${from.getDate()}${fromYear} – ${end}${withYear(to)}`
}

const PRESET_IDS: readonly string[] = RANGE_PRESETS.map((p) => p.id)

/** Parses saved filters; a bad or old value falls back to its default. */
export function parseFilters(raw: unknown): Filters {
	const v = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
	return { range: parseRange(v.range), repo: parseRepo(v.repo), harnesses: parseHarnesses(v.harnesses), unit: v.unit === 'tokens' ? 'tokens' : 'usd' }
}

function parseRange(raw: unknown): RangeFilter {
	const v = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
	if (v.kind === 'preset' && typeof v.preset === 'string' && PRESET_IDS.includes(v.preset)) return { kind: 'preset', preset: v.preset as RangePreset }
	if (v.kind === 'exact') {
		const from = parseIsoDay(v.from)
		const to = parseIsoDay(v.to)
		if (from !== null && to !== null) return { kind: 'exact', from, to }
	}
	return DEFAULT_FILTERS.range
}

function parseRepo(raw: unknown): RepoFilter {
	const v = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
	if (v.kind === 'others') return { kind: 'others' }
	if (v.kind === 'repo' && typeof v.id === 'string' && v.id !== '') return { kind: 'repo', id: v.id }
	return { kind: 'all' }
}

function parseHarnesses(raw: unknown): readonly string[] | null {
	if (!Array.isArray(raw)) return null
	const ids = raw.filter((x): x is string => typeof x === 'string' && x !== '')
	return ids.length === 0 ? null : [...new Set(ids)]
}
