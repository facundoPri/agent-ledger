// What Plan shows, derived from its three inputs: the snapshot's `core` and `hourly` parts and the `plan` answer.
// Pure functions only; the components in this folder draw what these return.
import type { CorePart, HourlyPart, SnapshotSubscription } from '../../../../src/engine/snapshot.ts'
import { periodBounds, type BudgetCap } from '../../../../src/engine/budget.ts'
import { READING_FRESH_MS, type FiveHourWindow, type PlanView, type WindowBurndown } from '../../../../src/engine/plan.ts'
import type { PlanData } from '../../../../src/plan-cli.ts'
import type { DayRange, IsoDay, RepoFilter, Unit } from '@/shell/filters'
import { hourInRange, inRange } from '@/shell/filters'
import { HOUR_MS } from './time'

// ---------- usage rows ----------

/**
 * One row of `daily` or `hourly`, decoded. `usd` sums the priced requests and is null when none has a price;
 * `unpriced` is the share of the row's requests without a price, and its tokens count as no price.
 */
export interface UsageRow {
	readonly day: IsoDay
	readonly harness: string
	readonly subscription: string | null
	readonly model: string
	readonly repo: string | null
	readonly input: number
	readonly output: number
	readonly cacheRead: number
	readonly cacheWrite: number
	readonly usd: number | null
	readonly unpriced: number
}

/** The share of a row's requests that have no price: all of it when nothing is priced. */
export const unpricedShare = (requests: number, unpriced: number, usd: number | null): number => (usd === null ? 1 : requests > 0 ? Math.min(1, unpriced / requests) : 0)

export interface HourRow extends UsageRow {
	/** UTC hour start, epoch ms. */
	readonly at: number
}

const pad = (n: number) => String(n).padStart(2, '0')
const localDay = (ms: number): IsoDay => {
	const d = new Date(ms)
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` as IsoDay
}

export function coreRows(core: CorePart): UsageRow[] {
	const { daily: c, dims } = core
	return c.day.map((dayIndex, i) => ({
		day: dims.day[dayIndex]! as IsoDay,
		harness: dims.harness[c.harness[i]!]!,
		subscription: dims.subscription[c.subscription[i]!] ?? null,
		model: dims.model[c.model[i]!]!,
		repo: dims.repo[c.repo[i]!] ?? null,
		input: c.uncached[i]!,
		output: c.output[i]!,
		cacheRead: c.cacheRead[i]!,
		cacheWrite: c.cacheWrite[i]!,
		usd: c.usd[i] ?? null,
		unpriced: unpricedShare(c.requests[i]!, c.unpriced[i]!, c.usd[i] ?? null),
	}))
}

export function hourRows(part: HourlyPart): HourRow[] {
	const { hourly: c, dims } = part
	return c.hour.map((hour, i) => {
		const at = hour * HOUR_MS
		return {
			at,
			day: localDay(at),
			harness: dims.harness[c.harness[i]!]!,
			subscription: dims.subscription[c.subscription[i]!] ?? null,
			model: dims.model[c.model[i]!]!,
			repo: dims.repo[c.repo[i]!] ?? null,
			input: c.uncached[i]!,
			output: c.output[i]!,
			cacheRead: c.cacheRead[i]!,
			cacheWrite: c.cacheWrite[i]!,
			usd: c.usd[i] ?? null,
			unpriced: unpricedShare(c.requests[i]!, c.unpriced[i]!, c.usd[i] ?? null),
		}
	})
}

export interface UsageFilter {
	readonly range: DayRange
	readonly harnesses: ReadonlySet<string>
	readonly repo: RepoFilter
}

const repoMatches = (repo: string | null, filter: RepoFilter): boolean => (filter.kind === 'all' ? true : filter.kind === 'others' ? repo === null : repo === filter.id)

/** With a window preset, an hour row counts only inside the window; a day row by its day. */
export const matches = (r: UsageRow | HourRow, f: UsageFilter): boolean =>
	f.harnesses.has(r.harness) && (f.range.window !== undefined && 'at' in r ? hourInRange(r.at, f.range) : inRange(r.day, f.range)) && repoMatches(r.repo, f.repo)

// ---------- sums ----------

/** Dollars of the priced rows, and tokens split by priced and not, so a dollar sum never hides unpriced tokens. */
export interface Agg {
	usd: number
	tokens: number
	unpricedTokens: number
	input: number
	output: number
	cacheRead: number
	cacheWrite: number
}

export const emptyAgg = (): Agg => ({ usd: 0, tokens: 0, unpricedTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
export const rowTokens = (r: UsageRow): number => r.input + r.output + r.cacheRead + r.cacheWrite

export function addRow(a: Agg, r: UsageRow): Agg {
	const t = rowTokens(r)
	a.tokens += t
	a.input += r.input
	a.output += r.output
	a.cacheRead += r.cacheRead
	a.cacheWrite += r.cacheWrite
	a.unpricedTokens += t * r.unpriced
	if (r.usd !== null) a.usd += r.usd
	return a
}

/** Some row has both priced and unpriced requests: only then is a rate's denominator an estimate. */
export const partlyPriced = (rows: readonly UsageRow[]): boolean => rows.some(isPartlyPriced)
export const isPartlyPriced = (r: UsageRow): boolean => r.usd !== null && r.unpriced > 0 && r.unpriced < 1

export const aggOf = (rows: readonly UsageRow[]): Agg => rows.reduce(addRow, emptyAgg())

export function aggBy<K>(rows: readonly UsageRow[], key: (r: UsageRow) => K): Map<K, Agg> {
	const out = new Map<K, Agg>()
	for (const r of rows) {
		const k = key(r)
		let a = out.get(k)
		if (a === undefined) out.set(k, (a = emptyAgg()))
		addRow(a, r)
	}
	return out
}

/** Anything with a price in it. */
export const priced = (a: Agg): boolean => a.tokens > a.unpricedTokens
/** Some tokens have no price; under half a token reads as none. */
export const hasUnpriced = (a: Pick<Agg, 'unpricedTokens'>): boolean => a.unpricedTokens >= 0.5
export const measure = (a: Agg, unit: Unit): number => (unit === 'usd' ? a.usd : a.tokens)

// ---------- days ----------

export const parseDay = (day: IsoDay): Date => {
	const [y, m, d] = day.split('-').map(Number) as [number, number, number]
	return new Date(y, m - 1, d)
}
export const addDays = (day: IsoDay, n: number): IsoDay => {
	const d = parseDay(day)
	d.setDate(d.getDate() + n)
	return localDay(d.getTime())
}
export const daysBetween = (from: IsoDay, to: IsoDay): number => Math.round((parseDay(to).getTime() - parseDay(from).getTime()) / 86_400_000) + 1
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const monthName = (day: IsoDay): string => MONTHS[parseDay(day).getMonth()]!
export const shortDay = (day: IsoDay): string => `${monthName(day)} ${parseDay(day).getDate()}`
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export const weekdayOf = (day: IsoDay): string => WEEKDAYS[parseDay(day).getDay()]!
/** Monday of the week `day` is in. */
export const weekStart = (day: IsoDay): IsoDay => addDays(day, -((parseDay(day).getDay() + 6) % 7))

// ---------- limits ----------

/** Where a window's reading came from. `codex`: Codex's own session logs. `estimated`: no reading at all. */
export type ReadingSource = 'statusline' | 'usage_api' | 'claude_json' | 'codex' | 'estimated'

export interface Reading {
	readonly source: ReadingSource
	/** Newest reading of either window, or null. */
	readonly at: number | null
}

/**
 * One meter of a windows row. `reading`: the provider's own reading of the open window still holds
 * (`WindowBurndown.reading`), shown as is. `none`: the window is open but no reading holds, so it shows no percent,
 * only this machine's spend in it. `idle`: no window open (reset, no use since).
 */
export type Gauge =
	| { readonly kind: 'idle'; readonly minutes: 300 | 10080; readonly window: WindowBurndown }
	| {
			readonly kind: 'reading'
			readonly minutes: 300 | 10080
			readonly window: WindowBurndown
			readonly used: number
			/** Where an even burn would be now, 0 to 100. */
			readonly pace: number
			readonly tone: 'ok' | 'warn' | 'crit'
			readonly outcome: { kind: 'used-up'; resetsAt: number } | { kind: 'runs-out'; at: number } | { kind: 'at-reset'; percent: number } | { kind: 'resets'; at: number }
	  }
	| { readonly kind: 'none'; readonly minutes: 300 | 10080; readonly window: WindowBurndown; readonly resetsAt: number; readonly spentUsd: number | null }

export type ReadingGauge = Extract<Gauge, { kind: 'reading' }>

export type Subscription = PlanData['subscriptions'][number]

/** The open period of a capped plan, in the cap's own unit. */
export interface PeriodState {
	readonly unit: Unit
	readonly resetDay: number
	/** First day of the open period. */
	readonly start: IsoDay
	/** The day it resets: the first day of the next period. */
	readonly resetsOn: IsoDay
	/** Day of the period today is, from 1. */
	readonly day: number
	readonly daysInPeriod: number
	readonly spent: Agg
	/** What the cap counts so far: dollars or tokens. */
	readonly used: number
	/** The cap in `unit`, or null. */
	readonly cap: number | null
	/** Last 7 days' consumption per day, in `unit`. */
	readonly perDay: number
	/** Consumption at the reset at that pace. */
	readonly projected: number
	/** The day the cap runs out at that pace, when before the period resets. */
	readonly outOn: IsoDay | null
	/** Cumulative consumption at the end of each day so far, the period's first day first. */
	readonly cumulative: readonly number[]
}

export type LimitRow =
	| {
			readonly kind: 'windows'
			readonly sub: Subscription
			readonly gauges: readonly Gauge[]
			readonly reading: Reading
			readonly view: PlanView | null
			/** The plan has a 5 h window: false when its readings name only the weekly one (Enterprise, some Ultra plans). */
			readonly fiveHour: boolean
			/** Weekly caps on one model (Claude's Fable cap): the provider's last reading, shown as is, with no estimate. */
			readonly modelCaps: readonly ModelCapGauge[]
	  }
	| { readonly kind: 'monthly'; readonly sub: Subscription; readonly month: PeriodState }
	| { readonly kind: 'payg'; readonly sub: Subscription; readonly month: Agg }

/** A weekly cap on one model: `used` 0 to 100, `pace` the even-pace tick of the week that ends at its reset. */
export interface ModelCapGauge {
	readonly model: string
	readonly used: number
	readonly pace: number
	readonly resetsAt: number
	readonly tone: 'ok' | 'crit'
	/** When the provider read it. */
	readonly at: number
	/**
	 * The reading is still the cap's state: under 15 minutes old, or as new as the weekly window's reading that holds.
	 * An older one is a floor, since a cap only fills until its reset.
	 */
	readonly holds: boolean
}

const WEEK_MS = 7 * 24 * 3_600_000

/** The caps of the reading that still hold now; a cap past its reset says nothing about the new week. */
export function modelCapGauges(reading: PlanData['claudeModelCaps'], weekly: WindowBurndown | null, now: number): ModelCapGauge[] {
	if (reading === undefined || reading === null) return []
	const weeklyAt = weekly?.reading?.at ?? null
	const holds = now - reading.at < READING_FRESH_MS || (weeklyAt !== null && reading.at >= weeklyAt)
	return reading.caps
		.filter((c) => c.resetsAt > now)
		.map((c) => {
			const used = clamp(c.usedPercent, 0, 100)
			return { model: c.model, used, pace: clamp(((now - (c.resetsAt - WEEK_MS)) / WEEK_MS) * 100, 0, 100), resetsAt: c.resetsAt, tone: used >= 100 ? 'crit' : 'ok', at: reading.at, holds }
		})
}

export interface Limits {
	readonly rows: readonly LimitRow[]
	/** Subscriptions of the chosen harnesses with no activity in 30 days. */
	readonly idle: readonly Subscription[]
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function gaugeOf(window: WindowBurndown, now: number): Gauge {
	const minutes = window.windowMinutes
	const open = window.current !== null && window.startsAt !== null && window.resetsAt !== null && window.resetsAt > now && window.status !== 'idle'
	if (!open) return { kind: 'idle', minutes, window }
	const startsAt = window.startsAt!
	const resetsAt = window.resetsAt!
	if (window.reading === null) return { kind: 'none', minutes, window, resetsAt, spentUsd: window.spentUsd }
	const used = clamp(window.reading.usedPercent, 0, 100)
	const pace = clamp(((now - startsAt) / (resetsAt - startsAt)) * 100, 0, 100)
	const outcome: ReadingGauge['outcome'] =
		window.status === 'exhausted' || used >= 100
			? { kind: 'used-up', resetsAt }
			: window.status === 'runs_out' && window.exhaustsAt !== null
				? { kind: 'runs-out', at: window.exhaustsAt }
				: window.projectedAtResetPercent !== null
					? { kind: 'at-reset', percent: window.projectedAtResetPercent }
					: { kind: 'resets', at: resetsAt }
	const tone = outcome.kind === 'used-up' ? 'crit' : outcome.kind === 'runs-out' ? 'warn' : 'ok'
	return { kind: 'reading', minutes, window, used, pace, tone, outcome }
}

function readingOf(sub: Subscription, plan: PlanData, view: PlanView | null): Reading {
	if (sub.harness === 'claude') {
		const ws = plan.windowsSource.claude
		const pick = ws.fiveHourAt === null ? 'weekly' : ws.weeklyAt === null ? 'fiveHour' : ws.fiveHourAt >= ws.weeklyAt ? 'fiveHour' : 'weekly'
		const at = pick === 'fiveHour' ? ws.fiveHourAt : ws.weeklyAt
		const source = pick === 'fiveHour' ? ws.fiveHour : ws.weekly
		return { source: at === null ? 'estimated' : source, at }
	}
	const at = view === null ? sub.lastWindowAt : Math.max(view.fiveHour.lastSampleAt ?? 0, view.weekly.lastSampleAt ?? 0) || sub.lastWindowAt
	return { source: at === null ? 'estimated' : 'codex', at }
}

/** The plan view of a windows subscription: its harness's, for the bucket that harness's requests spend. */
function viewOf(sub: Subscription, plan: PlanData, spending: ReadonlySet<string>): PlanView | null {
	if (!spending.has(sub.id)) return null
	return sub.harness === 'claude' ? plan.claude : sub.harness === 'codex' ? plan.codex : null
}

export function periodOf(rows: readonly UsageRow[], subId: string, cap: BudgetCap | null, today: IsoDay): PeriodState {
	const unit: Unit = cap?.unit ?? 'usd'
	const resetDay = cap?.resetDay ?? 1
	const t = parseDay(today)
	const bounds = periodBounds({ year: t.getFullYear(), month: t.getMonth() + 1, day: t.getDate() }, resetDay)
	const isoOf = (d: { year: number; month: number; day: number }) => localDay(new Date(d.year, d.month - 1, d.day).getTime())
	const start = isoOf(bounds.start)
	const resetsOn = isoOf(bounds.end)
	const daysInPeriod = daysBetween(start, resetsOn) - 1
	const day = daysBetween(start, today)
	const own = rows.filter((r) => r.subscription === subId)
	const inPeriod = own.filter((r) => r.day >= start && r.day <= today)
	const spent = aggOf(inPeriod)
	const used = measure(spent, unit)
	const weekFrom = addDays(today, -6)
	const perDay = measure(aggOf(own.filter((r) => r.day >= weekFrom && r.day <= today)), unit) / 7
	const projected = used + perDay * (daysInPeriod - day)
	const amount = cap?.amount ?? null
	const outOn = amount !== null && perDay > 0 && used < amount && projected > amount ? minDay(addDays(today, Math.ceil((amount - used) / perDay)), addDays(resetsOn, -1)) : null
	const byDay = aggBy(inPeriod, (r) => r.day)
	const cumulative: number[] = []
	let run = 0
	for (let i = 0; i < day; i += 1) {
		const a = byDay.get(addDays(start, i))
		run += a === undefined ? 0 : measure(a, unit)
		cumulative.push(run)
	}
	return { unit, resetDay, start, resetsOn, day, daysInPeriod, spent, used, cap: amount, perDay, projected, outOn, cumulative }
}

const minDay = (a: IsoDay, b: IsoDay): IsoDay => (a < b ? a : b)

/**
 * One row per active subscription of the chosen harnesses: windows first by how close they run to the limit, then
 * monthly, then pay per token. `spending` is the subscriptions requests are booked to (from `core`).
 */
/** The cap the plan's budget view was built under, for a period row whose subscription holds none. */
export const budgetCap = (budget: PlanData['budget']): BudgetCap | null => (budget.cap === null ? null : { unit: budget.unit, amount: budget.cap, resetDay: budget.resetDay })

export function limitsOf(plan: PlanData, rows: readonly UsageRow[], harnesses: ReadonlySet<string>, spending: ReadonlySet<string>, today: IsoDay, now: number): Limits {
	const mine = plan.subscriptions.filter((s) => harnesses.has(s.harness))
	const out: LimitRow[] = []
	for (const sub of mine.filter((s) => !s.inactive)) {
		if (sub.kind === 'windows') {
			const view = viewOf(sub, plan, spending)
			const reading = readingOf(sub, plan, view)
			const fiveHour = hasFiveHour(sub)
			const gauges = view === null ? [] : fiveHour ? [gaugeOf(view.fiveHour, now), gaugeOf(view.weekly, now)] : [gaugeOf(view.weekly, now)]
			// The caps belong to the current Claude login, the one its requests spend: the row with a view.
			const modelCaps = sub.harness === 'claude' && view !== null ? modelCapGauges(plan.claudeModelCaps, view.weekly, now) : []
			out.push({ kind: 'windows', sub, gauges, reading, view, fiveHour, modelCaps })
		} else if (sub.kind === 'monthly') out.push({ kind: 'monthly', sub, month: periodOf(rows, sub.id, sub.cap ?? budgetCap(plan.budget), today) })
		else out.push({ kind: 'payg', sub, month: periodOf(rows, sub.id, null, today).spent })
	}
	const rank = (r: LimitRow) => (r.kind === 'windows' ? 0 : r.kind === 'monthly' ? 1 : 2)
	out.sort((a, b) => rank(a) - rank(b) || urgency(b) - urgency(a))
	return { rows: out, idle: mine.filter((s) => s.inactive) }
}

/** Readings in the last 14 days decide: a plan read only in its weekly window has no 5 h window. With no reading, both stay. */
export const hasFiveHour = (sub: Subscription): boolean => sub.windows.length === 0 || sub.windows.includes(300)

/** How close a row runs to its limit: the highest projected percent at reset or period end. */
export function urgency(row: LimitRow): number {
	if (row.kind === 'windows')
		return Math.max(
			-1,
			...row.gauges.map((g) => (g.kind !== 'reading' ? -1 : g.outcome.kind === 'used-up' || g.outcome.kind === 'runs-out' ? 100 + g.used : g.outcome.kind === 'at-reset' ? g.outcome.percent : g.used)),
			...row.modelCaps.map((c) => (c.used >= 100 ? 100 + c.used : c.used)),
		)
	if (row.kind === 'monthly' && row.month.cap !== null && row.month.cap > 0) return (row.month.projected / row.month.cap) * 100
	return -1
}

/** Subscriptions the `core` rows book requests to. */
export const spendingSubscriptions = (core: CorePart): ReadonlySet<string> => new Set(core.dims.subscription.filter((s): s is string => s !== null))

/** `core.subscriptions` as Plan's rows before the `plan` answer lands: no windows yet, no cap. */
export function subscriptionsFromCore(subs: readonly SnapshotSubscription[]): Subscription[] {
	return subs.map((s) => ({ ...s, account: '', planType: null, windows: [], lastWindowAt: null, cap: null, ownCostUsd: null }) as Subscription)
}

// ---------- burndown ----------

export interface Pt {
	x: number
	y: number
}

/** The lines of one window's burndown, in percent left: measured, the estimated stretch, the projection, even pace. */
export interface Burndown {
	readonly x0: number
	readonly x1: number
	readonly measured: readonly Pt[]
	readonly estimated: readonly Pt[]
	readonly projection: readonly Pt[]
	readonly even: readonly [Pt, Pt]
	readonly now: number
	readonly left: number
	/** What an even burn would leave now. */
	readonly evenLeft: number
	/** Points ahead of the even line (positive: more left than an even burn). */
	readonly ahead: number
}

export function burndownOf(window: WindowBurndown, now: number): Burndown | null {
	if (window.current === null || window.startsAt === null || window.resetsAt === null || window.resetsAt <= now) return null
	const x0 = window.startsAt
	const x1 = window.resetsAt
	const current = window.current
	const at = Math.min(Math.max(current.at, x0), x1)
	const left = 100 - clamp(current.usedPercent, 0, 100)
	const exact = window.points.filter((p) => (p.basis === 'exact' || p === window.points[0]) && p.at >= x0 && p.at <= at).map((p) => ({ x: p.at, y: 100 - clamp(p.usedPercent, 0, 100) }))
	const measured = exact.length > 0 && exact[0]!.x > x0 ? [{ x: x0, y: 100 }, ...exact] : exact.length > 0 ? exact : [{ x: x0, y: 100 }]
	const last = measured.at(-1)!
	const estimated = current.basis === 'exact' ? [] : [last, { x: at, y: left }]
	if (current.basis === 'exact' && last.x < at) measured.push({ x: at, y: left })
	const pace = window.pace.currentPctPerHour
	let projection: Pt[] = []
	if (window.status !== 'exhausted' && pace !== null) {
		const endAt = pace > 0 ? Math.min(x1, at + (left / pace) * HOUR_MS) : x1
		projection = [
			{ x: at, y: left },
			{ x: endAt, y: Math.max(0, left - Math.max(0, pace) * ((endAt - at) / HOUR_MS)) },
		]
	}
	const evenLeft = 100 * (1 - (at - x0) / Math.max(1, x1 - x0))
	return { x0, x1, measured, estimated, projection, even: [{ x: x0, y: 100 }, { x: x1, y: 0 }], now: at, left, evenLeft, ahead: Math.round(left - evenLeft) }
}

// ---------- by model in a window ----------

/** Tokens of one subscription by model in [from, to), from the hourly rows matched by UTC hour start. */
export function tokensByModel(rows: readonly HourRow[], subId: string, from: number, to: number): Map<string, number> {
	const out = new Map<string, number>()
	for (const r of rows) {
		if (r.subscription !== subId || r.at + HOUR_MS <= from || r.at >= to) continue
		out.set(r.model, (out.get(r.model) ?? 0) + rowTokens(r))
	}
	return out
}

/** Each model's share of a window's used percent, allocated by its tokens. Largest first. */
export function allocate(tokens: ReadonlyMap<string, number>, usedPercent: number): { model: string; percent: number }[] {
	const total = [...tokens.values()].reduce((a, b) => a + b, 0)
	if (!(total > 0)) return []
	return [...tokens]
		.filter(([, t]) => t > 0)
		.map(([model, t]) => ({ model, percent: (t / total) * usedPercent }))
		.sort((a, b) => b.percent - a.percent || a.model.localeCompare(b.model))
}

/** "~12%", or "<1%" rather than a "~0%" that reads as nothing. No decimals: the split is an allocation. */
export const allocatedText = (percent: number): string => (percent > 0 && percent < 1 ? '<1%' : `~${Math.round(percent)}%`)

/** Bar height of each 5 h window under the weekly chart: its weekly share against the largest one. */
export function stripShares(windows: readonly FiveHourWindow[]): number[] {
	const max = Math.max(0, ...windows.map((w) => w.weeklyUsedPercent ?? 0))
	return windows.map((w) => (max > 0 && w.weeklyUsedPercent !== null ? w.weeklyUsedPercent / max : 0))
}

// ---------- usage ----------

export interface UsageTotals {
	readonly total: Agg
	readonly previous: Agg
	/** The range has a partly priced row, so its rate is an estimate; `previousPartial` says the same of the previous period. */
	readonly partial: boolean
	readonly previousPartial: boolean
	/** Change against the previous period of the same length, or null with nothing to compare. */
	readonly delta: number | null
	readonly days: number
	/** Month-end figure at the last 7 days' pace, only when the range is this month so far. */
	readonly projection: { value: number; perDay: number; monthEnd: IsoDay } | null
}

export function usageTotals(rows: readonly UsageRow[], f: UsageFilter, unit: Unit, today: IsoDay): UsageTotals {
	const inFilter = rows.filter((r) => matches(r, f))
	const total = aggOf(inFilter)
	const from = f.range.from ?? inFilter.reduce<IsoDay>((m, r) => (r.day < m ? r.day : m), f.range.to)
	const days = daysBetween(from, f.range.to)
	const previousRows = f.range.from === null ? [] : rows.filter((r) => matches(r, { ...f, range: { from: addDays(from, -days), to: addDays(from, -1) } }))
	const previous = aggOf(previousRows)
	const delta = measure(previous, unit) > 0 ? measure(total, unit) / measure(previous, unit) - 1 : null
	const t = parseDay(today)
	const monthStart = localDay(new Date(t.getFullYear(), t.getMonth(), 1).getTime())
	const daysInMonth = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate()
	let projection: UsageTotals['projection'] = null
	if (f.range.window === undefined && f.range.from === monthStart && f.range.to === today && t.getDate() < daysInMonth) {
		const perDay = measure(aggOf(rows.filter((r) => matches(r, { ...f, range: { from: addDays(today, -6), to: today } }))), unit) / 7
		projection = { value: measure(total, unit) + perDay * (daysInMonth - t.getDate()), perDay, monthEnd: localDay(new Date(t.getFullYear(), t.getMonth(), daysInMonth).getTime()) }
	}
	return { total, previous, partial: partlyPriced(inFilter), previousPartial: partlyPriced(previousRows), delta, days, projection }
}

/** Weekday (Mon first) × local hour, in the unit; unpriced rows count only in tokens. */
export function heatCells(rows: readonly HourRow[], f: UsageFilter, unit: Unit): number[][] {
	const cells = Array.from({ length: 7 }, () => Array<number>(24).fill(0))
	for (const r of rows) {
		if (!matches(r, f)) continue
		if (unit === 'usd' && r.usd === null) continue
		const d = new Date(r.at)
		cells[(d.getDay() + 6) % 7]![d.getHours()]! += unit === 'usd' ? r.usd! : rowTokens(r)
	}
	return cells
}

/** Local hour of day × series key (a model or its group), in the unit; unpriced rows count only in tokens. */
export function hourCells(rows: readonly HourRow[], f: UsageFilter, unit: Unit, key: (model: string) => string): Record<string, number>[] {
	const cells = Array.from({ length: 24 }, (): Record<string, number> => ({}))
	for (const r of rows) {
		if (!matches(r, f)) continue
		if (unit === 'usd' && r.usd === null) continue
		const cell = cells[new Date(r.at).getHours()]!
		const k = key(r.model)
		cell[k] = (cell[k] ?? 0) + (unit === 'usd' ? r.usd! : rowTokens(r))
	}
	return cells
}
