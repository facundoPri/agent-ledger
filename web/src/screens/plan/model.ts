// What Plan shows, derived from its three inputs: the snapshot's `core` and `hourly` parts and the `plan` answer.
// Pure functions only; the components in this folder draw what these return.
import type { CorePart, HourlyPart, SnapshotSubscription } from '../../../../src/engine/snapshot.ts'
import type { FiveHourWindow, PlanView, WindowBurndown } from '../../../../src/engine/plan.ts'
import type { PlanData } from '../../../../src/plan-cli.ts'
import type { DayRange, IsoDay, RepoFilter, Unit } from '@/shell/filters'
import { inRange } from '@/shell/filters'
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

export const matches = (r: UsageRow, f: UsageFilter): boolean => f.harnesses.has(r.harness) && inRange(r.day, f.range) && repoMatches(r.repo, f.repo)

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

/** Where a window's reading came from. `codex`: Codex's own session logs. `estimated`: no reading, local spend only. */
export type ReadingSource = 'statusline' | 'claude_json' | 'codexbar' | 'codex' | 'estimated'

/**
 * A polled reading (CodexBar, Claude Code's cached usage) older than this is estimated as a whole: the account may have
 * been used elsewhere since. The statusline and Codex's logs write a reading with every request, so their age only
 * says no request ran since.
 */
export const STALE_MS = 20 * 60_000
const POLLED: ReadonlySet<ReadingSource> = new Set(['codexbar', 'claude_json'])
const staleOf = (source: ReadingSource, at: number | null, now: number): boolean => at === null || (POLLED.has(source) && now - at > STALE_MS)

export interface Reading {
	readonly source: ReadingSource
	/** Newest reading of either window, or null. */
	readonly at: number | null
	/** Older than `STALE_MS`: the whole meter is hatched and every number carries `~`. */
	readonly stale: boolean
}

/** One meter of a windows row. */
export interface Gauge {
	readonly minutes: 300 | 10080
	readonly window: WindowBurndown
	/** No window open (reset, no use since): the meter is empty. */
	readonly idle: boolean
	readonly used: number
	/** The part of `used` that a reading measured. The rest is estimated and hatched. */
	readonly measured: number
	readonly estimated: boolean
	/** Where an even burn would be now, 0 to 100. */
	readonly pace: number
	readonly tone: 'ok' | 'warn' | 'crit'
	readonly outcome: { kind: 'used-up'; resetsAt: number } | { kind: 'runs-out'; at: number } | { kind: 'at-reset'; percent: number } | { kind: 'resets'; at: number } | { kind: 'idle' }
}

export type Subscription = PlanData['subscriptions'][number]

export interface MonthState {
	readonly day: number
	readonly daysInMonth: number
	readonly spent: Agg
	readonly capUsd: number | null
	/** Last 7 days' dollars per day. */
	readonly cadenceUsd: number
	readonly projectedUsd: number
	/** Day of the month the cap runs out at that pace, when before the month ends. */
	readonly outDay: number | null
	/** Cumulative dollars at the end of each day so far, day 1 first. */
	readonly cumulative: readonly number[]
	readonly monthStart: IsoDay
}

export type LimitRow =
	| { readonly kind: 'windows'; readonly sub: Subscription; readonly gauges: readonly Gauge[]; readonly reading: Reading; readonly view: PlanView | null }
	| { readonly kind: 'monthly'; readonly sub: Subscription; readonly month: MonthState }
	| { readonly kind: 'payg'; readonly sub: Subscription; readonly month: Agg }

export interface Limits {
	readonly rows: readonly LimitRow[]
	/** Subscriptions of the chosen harnesses with no activity in 30 days. */
	readonly idle: readonly Subscription[]
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function gaugeOf(window: WindowBurndown, stale: boolean, now: number): Gauge {
	const minutes = window.windowMinutes
	const open = window.current !== null && window.startsAt !== null && window.resetsAt !== null && window.resetsAt > now && window.status !== 'idle'
	if (!open) return { minutes, window, idle: true, used: 0, measured: 0, estimated: false, pace: 0, tone: 'ok', outcome: { kind: 'idle' } }
	const current = window.current!
	const used = clamp(current.usedPercent, 0, 100)
	const lastExact = window.points.findLast((p) => p.basis === 'exact')
	const measured = stale ? 0 : current.basis === 'exact' ? used : clamp(lastExact?.usedPercent ?? 0, 0, used)
	const estimated = stale || current.basis === 'estimated'
	const pace = clamp(((now - window.startsAt!) / (window.resetsAt! - window.startsAt!)) * 100, 0, 100)
	const outcome: Gauge['outcome'] =
		window.status === 'exhausted' || used >= 100
			? { kind: 'used-up', resetsAt: window.resetsAt! }
			: window.status === 'runs_out' && window.exhaustsAt !== null
				? { kind: 'runs-out', at: window.exhaustsAt }
				: window.projectedAtResetPercent !== null
					? { kind: 'at-reset', percent: window.projectedAtResetPercent }
					: { kind: 'resets', at: window.resetsAt! }
	const tone = outcome.kind === 'used-up' ? 'crit' : outcome.kind === 'runs-out' ? 'warn' : 'ok'
	return { minutes, window, idle: false, used, measured, estimated, pace, tone, outcome }
}

function readingOf(sub: Subscription, plan: PlanData, view: PlanView | null, now: number): Reading {
	if (sub.harness === 'claude') {
		const ws = plan.windowsSource.claude
		const pick = ws.fiveHourAt === null ? 'weekly' : ws.weeklyAt === null ? 'fiveHour' : ws.fiveHourAt >= ws.weeklyAt ? 'fiveHour' : 'weekly'
		const at = pick === 'fiveHour' ? ws.fiveHourAt : ws.weeklyAt
		const source = pick === 'fiveHour' ? ws.fiveHour : ws.weekly
		return { source: at === null ? 'estimated' : source, at, stale: staleOf(source, at, now) }
	}
	const at = view === null ? sub.lastWindowAt : Math.max(view.fiveHour.lastSampleAt ?? 0, view.weekly.lastSampleAt ?? 0) || sub.lastWindowAt
	return { source: at === null ? 'estimated' : 'codex', at, stale: staleOf('codex', at, now) }
}

/** The plan view of a windows subscription: its harness's, for the bucket that harness's requests spend. */
function viewOf(sub: Subscription, plan: PlanData, spending: ReadonlySet<string>): PlanView | null {
	if (!spending.has(sub.id)) return null
	return sub.harness === 'claude' ? plan.claude : sub.harness === 'codex' ? plan.codex : null
}

export function monthOf(rows: readonly UsageRow[], subId: string, capUsd: number | null, today: IsoDay): MonthState {
	const t = parseDay(today)
	const monthStart = localDay(new Date(t.getFullYear(), t.getMonth(), 1).getTime())
	const daysInMonth = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate()
	const day = t.getDate()
	const own = rows.filter((r) => r.subscription === subId)
	const spent = aggOf(own.filter((r) => r.day >= monthStart && r.day <= today))
	const weekFrom = addDays(today, -6)
	const week = aggOf(own.filter((r) => r.day >= weekFrom && r.day <= today))
	const cadenceUsd = week.usd / 7
	const projectedUsd = spent.usd + cadenceUsd * (daysInMonth - day)
	const outDay = capUsd !== null && cadenceUsd > 0 && spent.usd < capUsd && projectedUsd > capUsd ? Math.min(daysInMonth, day + Math.ceil((capUsd - spent.usd) / cadenceUsd)) : null
	const byDay = aggBy(
		own.filter((r) => r.day >= monthStart && r.day <= today),
		(r) => r.day,
	)
	const cumulative: number[] = []
	let run = 0
	for (let d = 1; d <= day; d += 1) {
		run += byDay.get(`${today.slice(0, 8)}${pad(d)}` as IsoDay)?.usd ?? 0
		cumulative.push(run)
	}
	return { day, daysInMonth, spent, capUsd, cadenceUsd, projectedUsd, outDay, cumulative, monthStart }
}

/**
 * One row per active subscription of the chosen harnesses: windows first by how close they run to the limit, then
 * monthly, then pay per token. `spending` is the subscriptions requests are booked to (from `core`).
 */
export function limitsOf(plan: PlanData, rows: readonly UsageRow[], harnesses: ReadonlySet<string>, spending: ReadonlySet<string>, today: IsoDay, now: number): Limits {
	const mine = plan.subscriptions.filter((s) => harnesses.has(s.harness))
	const out: LimitRow[] = []
	for (const sub of mine.filter((s) => !s.inactive)) {
		if (sub.kind === 'windows') {
			const view = viewOf(sub, plan, spending)
			const reading = readingOf(sub, plan, view, now)
			const gauges = view === null ? [] : [gaugeOf(view.fiveHour, reading.stale, now), gaugeOf(view.weekly, reading.stale, now)]
			out.push({ kind: 'windows', sub, gauges, reading, view })
		} else if (sub.kind === 'monthly') out.push({ kind: 'monthly', sub, month: monthOf(rows, sub.id, sub.capUsd ?? plan.budget.capUsd, today) })
		else out.push({ kind: 'payg', sub, month: monthOf(rows, sub.id, null, today).spent })
	}
	const rank = (r: LimitRow) => (r.kind === 'windows' ? 0 : r.kind === 'monthly' ? 1 : 2)
	out.sort((a, b) => rank(a) - rank(b) || urgency(b) - urgency(a))
	return { rows: out, idle: mine.filter((s) => s.inactive) }
}

/** How close a row runs to its limit: the highest projected percent at reset or month end. */
export function urgency(row: LimitRow): number {
	if (row.kind === 'windows')
		return Math.max(
			-1,
			...row.gauges.map((g) => (g.idle ? -1 : g.outcome.kind === 'used-up' || g.outcome.kind === 'runs-out' ? 100 + g.used : g.outcome.kind === 'at-reset' ? g.outcome.percent : g.used)),
		)
	if (row.kind === 'monthly' && row.month.capUsd !== null && row.month.capUsd > 0) return (row.month.projectedUsd / row.month.capUsd) * 100
	return -1
}

/** Subscriptions the `core` rows book requests to. */
export const spendingSubscriptions = (core: CorePart): ReadonlySet<string> => new Set(core.dims.subscription.filter((s): s is string => s !== null))

/** `core.subscriptions` as Plan's rows before the `plan` answer lands: no windows yet, no cap. */
export function subscriptionsFromCore(subs: readonly SnapshotSubscription[]): Subscription[] {
	return subs.map((s) => ({ ...s, account: '', planType: null, windows: [], lastWindowAt: null, capUsd: null, ownCostUsd: null }) as Subscription)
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
	const previous = f.range.from === null ? emptyAgg() : aggOf(rows.filter((r) => matches(r, { ...f, range: { from: addDays(from, -days), to: addDays(from, -1) } })))
	const delta = measure(previous, unit) > 0 ? measure(total, unit) / measure(previous, unit) - 1 : null
	const t = parseDay(today)
	const monthStart = localDay(new Date(t.getFullYear(), t.getMonth(), 1).getTime())
	const daysInMonth = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate()
	let projection: UsageTotals['projection'] = null
	if (f.range.from === monthStart && f.range.to === today && t.getDate() < daysInMonth) {
		const perDay = measure(aggOf(rows.filter((r) => matches(r, { ...f, range: { from: addDays(today, -6), to: today } }))), unit) / 7
		projection = { value: measure(total, unit) + perDay * (daysInMonth - t.getDate()), perDay, monthEnd: localDay(new Date(t.getFullYear(), t.getMonth(), daysInMonth).getTime()) }
	}
	return { total, previous, delta, days, projection }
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
