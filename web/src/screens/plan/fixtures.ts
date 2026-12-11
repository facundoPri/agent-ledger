// Synthetic Plan inputs for the tests and the dev page (demo.html). Every number is made up; same output for the same `now`.
import type { CorePart, HourlyPart, SessionsPart, SnapshotSubscription } from '../../../../src/engine/snapshot.ts'
import { periodBounds, type BudgetCap } from '../../../../src/engine/budget.ts'
import { READING_FRESH_MS, weeklyRunsOutOf, type FiveHourWindow, type PlanView, type WindowBurndown } from '../../../../src/engine/plan.ts'
import type { WindowSampleSource } from '../../../../src/domain.ts'
import type { PlanData } from '../../../../src/plan-cli.ts'
import type { Subscription } from './model'
import { DAY_MS, HOUR_MS } from './time'

/**
 * `weekly-short`: a live reading where the weekly window runs out inside the open 5 h window (2% and 98% used).
 * `enterprise-usd` and `enterprise-tokens`: a company plan with no windows and a cap that resets mid-month, in dollars or in tokens.
 */
export type Scenario = 'full' | 'statusline' | 'monthly' | 'enterprise-usd' | 'enterprise-tokens' | 'no-readings' | 'weekly-short' | 'weekly-only'

/** A company plan: every Claude request books to it, no Codex, one Period row. */
const isCapped = (scenario: Scenario): boolean => scenario === 'monthly' || scenario.startsWith('enterprise-')

export interface PlanFixture {
	core: CorePart
	hourly: HourlyPart
	sessions: SessionsPart
	plan: PlanData
	timeZone: string
}

const MODELS = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5'], codex: ['gpt-6.2-sol', 'gpt-6.2-mini'], opencode: ['kimi-k3'] } as const
const MODEL_WEIGHT = [0.42, 0.33, 0.15, 0.1]
const REPOS = ['agent-ledger', 'notes-app', 'website', null] as const
const REPO_WEIGHT = [0.5, 0.25, 0.15, 0.1]

const SUBS = {
	max: 'claude:aa11:default',
	team: 'claude:bb22:default',
	codex: 'codex:cc33:codex',
	opencode: 'opencode:dd44:default',
}

function subscription(id: string, harness: string, label: string, kind: Subscription['kind'], extra: Partial<Subscription> = {}): Subscription {
	return { id, harness, account: id.split(':')[1]!, limitBucket: id.split(':')[2]!, label, planType: null, kind, windows: kind === 'windows' ? [300, 10080] : [], lastWindowAt: null, lastActivityAt: null, inactive: false, cap: null, ownCostUsd: null, ...extra } as Subscription
}

class Dict {
	values: (string | null)[] = []
	private index = new Map<string | null, number>()
	id(v: string | null): number {
		let i = this.index.get(v)
		if (i === undefined) {
			i = this.values.length
			this.values.push(v)
			this.index.set(v, i)
		}
		return i
	}
}

let seed = 7
const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
const pad = (n: number) => String(n).padStart(2, '0')
const localDay = (ms: number) => {
	const d = new Date(ms)
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const PRICE: Readonly<Record<string, number>> = { 'claude-opus-5-5': 9e-6, 'claude-sonnet-5-5': 3.2e-6, 'claude-fable-5-2': 6e-6, 'claude-haiku-5-5': 1e-6 }

interface Cell {
	at: number
	harness: string
	sub: string
	model: string
	repo: string | null
	tokens: number
}

/** Hourly usage for 75 days up to `now`: Claude busy on weekday afternoons, Codex lighter, opencode rare. */
function cells(now: number, scenario: Scenario): Cell[] {
	seed = 7
	const out: Cell[] = []
	const startHour = Math.floor((now - 75 * DAY_MS) / HOUR_MS)
	for (let h = startHour; h * HOUR_MS <= now - HOUR_MS; h += 1) {
		const at = h * HOUR_MS
		const d = new Date(at)
		const hour = d.getHours()
		const weekend = d.getDay() === 0 || d.getDay() === 6
		// The last three hours are busy whatever the clock says, so the open 5 h window has rows to split by model.
		const busy = at > now - 3 * HOUR_MS ? 1 : (hour >= 9 && hour <= 19 ? 1 : hour >= 20 && hour <= 23 ? 0.35 : 0.04) * (weekend ? 0.25 : 1)
		if (rand() > busy) continue
		const r = rand()
		const repo = REPOS[REPO_WEIGHT.findIndex((_, i) => r < REPO_WEIGHT.slice(0, i + 1).reduce((a, b) => a + b, 0))] ?? null
		const claudeSub = isCapped(scenario) || (scenario === 'full' && hour === 13) ? SUBS.team : SUBS.max
		MODELS.claude.forEach((model, i) => {
			const tokens = Math.round(rand() * MODEL_WEIGHT[i]! * 2_400_000)
			if (tokens > 0) out.push({ at, harness: 'claude', sub: claudeSub, model, repo, tokens })
		})
		if (!isCapped(scenario) && rand() < 0.5) MODELS.codex.forEach((model, i) => out.push({ at, harness: 'codex', sub: SUBS.codex, model, repo, tokens: Math.round(rand() * (i === 0 ? 1_500_000 : 200_000)) }))
		if (scenario === 'full' && rand() < 0.01) out.push({ at, harness: 'opencode', sub: SUBS.opencode, model: MODELS.opencode[0], repo: 'notes-app', tokens: Math.round(rand() * 300_000) })
	}
	return out
}

/** A cap whose period opened 20 days ago, sized so the plan has used about `share` of it. */
function enterpriseCap(now: number, source: readonly Cell[], unit: BudgetCap['unit'], share: number): BudgetCap {
	const resetDay = new Date(now - 20 * DAY_MS).getDate()
	const t = new Date(now)
	const { start } = periodBounds({ year: t.getFullYear(), month: t.getMonth() + 1, day: t.getDate() }, resetDay)
	const from = new Date(start.year, start.month - 1, start.day).getTime()
	let used = 0
	for (const c of source) if (c.sub === SUBS.team && c.at >= from) used += unit === 'tokens' ? c.tokens : c.tokens * (PRICE[c.model] ?? 0)
	const step = unit === 'tokens' ? 50e6 : 100
	return { unit, resetDay, amount: Math.max(step, Math.ceil(used / share / step) * step) }
}

function columns(rows: readonly { key: string; c: Cell }[]) {
	const dims = { harness: new Dict(), subscription: new Dict(), model: new Dict(), effort: new Dict(), role: new Dict(), repo: new Dict() }
	const cols = { harness: [] as number[], subscription: [] as number[], model: [] as number[], effort: [] as number[], role: [] as number[], repo: [] as number[], requests: [] as number[], uncached: [] as number[], cacheRead: [] as number[], cacheWrite: [] as number[], output: [] as number[], usd: [] as (number | null)[], unpriced: [] as number[], usdUncached: [] as (number | null)[], usdCacheRead: [] as (number | null)[], usdCacheWrite: [] as (number | null)[] }
	for (const { c } of rows) {
		cols.harness.push(dims.harness.id(c.harness))
		cols.subscription.push(dims.subscription.id(c.sub))
		cols.model.push(dims.model.id(c.model))
		cols.effort.push(dims.effort.id('high'))
		cols.role.push(dims.role.id('main'))
		cols.repo.push(dims.repo.id(c.repo))
		cols.requests.push(Math.max(1, Math.round(c.tokens / 90_000)))
		cols.uncached.push(Math.round(c.tokens * 0.04))
		cols.output.push(Math.round(c.tokens * 0.03))
		cols.cacheRead.push(Math.round(c.tokens * 0.86))
		cols.cacheWrite.push(c.tokens - Math.round(c.tokens * 0.04) - Math.round(c.tokens * 0.03) - Math.round(c.tokens * 0.86))
		const price = PRICE[c.model]
		const usd = price === undefined ? null : Math.round(c.tokens * price * 100) / 100
		cols.usd.push(usd)
		cols.usdUncached.push(usd === null ? null : Math.round(usd * 0.1 * 100) / 100)
		cols.usdCacheRead.push(usd === null ? null : Math.round(usd * 0.2 * 100) / 100)
		cols.usdCacheWrite.push(usd === null ? null : Math.round(usd * 0.25 * 100) / 100)
		cols.unpriced.push(price === undefined ? cols.requests.at(-1)! : 0)
	}
	return { dims: { harness: dims.harness.values as string[], subscription: dims.subscription.values, model: dims.model.values as string[], effort: dims.effort.values as string[], role: dims.role.values as string[], repo: dims.repo.values }, cols }
}

function sumBy(source: readonly Cell[], key: (c: Cell) => string, at: (c: Cell) => number): { key: string; c: Cell }[] {
	const out = new Map<string, Cell>()
	for (const c of source) {
		const k = `${key(c)}|${c.harness}|${c.sub}|${c.model}|${c.repo}`
		const prev = out.get(k)
		out.set(k, prev === undefined ? { ...c, at: at(c) } : { ...prev, tokens: prev.tokens + c.tokens })
	}
	return [...out].map(([k, c]) => ({ key: k.split('|')[0]!, c }))
}

function burndown(minutes: 300 | 10080, now: number, source: WindowSampleSource, opts: { used: number; elapsed: number; exactUntil: number; perHour: number; resetIn: number; status?: WindowBurndown['status'] }): WindowBurndown {
	const span = minutes * 60_000
	const startsAt = now - opts.elapsed
	const resetsAt = startsAt + span
	const points = []
	const steps = minutes === 300 ? 12 : 40
	for (let i = 0; i <= steps; i += 1) {
		const at = startsAt + (opts.exactUntil - startsAt) * (i / steps)
		const frac = (at - startsAt) / Math.max(1, now - startsAt)
		points.push({ at, usedPercent: Math.round(opts.used * frac ** 1.1 * 0.94 * 10) / 10, basis: 'exact' as const })
	}
	const current = { at: now, usedPercent: opts.used, basis: opts.exactUntil >= now ? ('exact' as const) : ('estimated' as const) }
	if (current.basis !== 'exact') points.push(current)
	const hoursLeft = (resetsAt - now) / HOUR_MS
	const projected = opts.used + opts.perHour * hoursLeft
	const runsOut = projected >= 100
	return {
		windowMinutes: minutes,
		status: opts.status ?? (runsOut ? 'runs_out' : 'on_track'),
		startsAt,
		resetsAt,
		resetKnown: true,
		current,
		lastSampleAt: opts.exactUntil,
		points,
		pace: { currentPctPerHour: opts.perHour, averagePctPerHour: opts.used / ((now - startsAt) / HOUR_MS), sustainablePctPerHour: (100 - opts.used) / hoursLeft, currentUsdPerHour: null, averageUsdPerHour: minutes === 300 ? 30 : 12 },
		exhaustsAt: runsOut ? now + ((100 - opts.used) / opts.perHour) * HOUR_MS : null,
		projectedAtResetPercent: runsOut ? null : Math.round(projected),
		averageExhaustsAt: null,
		averageProjectedAtResetPercent: null,
		pctPerUsd: 0.2,
		spentUsd: (minutes === 300 ? 30 : 12) * (opts.elapsed / HOUR_MS),
		reading: now - opts.exactUntil < READING_FRESH_MS ? { usedPercent: current.basis === 'exact' ? opts.used : points.findLast((p) => p.basis === 'exact')!.usedPercent, at: opts.exactUntil, source } : null,
	}
}

function fiveHourWindows(weekly: WindowBurndown, now: number): FiveHourWindow[] {
	const out: FiveHourWindow[] = []
	for (let day = 0; day < 6; day += 1) {
		const startsAt = weekly.startsAt! + day * DAY_MS + 9 * HOUR_MS
		if (startsAt > now) break
		for (const offset of [0, 5.5 * HOUR_MS]) {
			const s = startsAt + offset
			if (s > now) break
			out.push({ startsAt: s, endsAt: s + 5 * HOUR_MS, basis: day % 3 === 1 ? 'estimated' : 'exact', open: s + 5 * HOUR_MS > now, weeklyUsedPercent: 2 + ((day * 7 + offset / HOUR_MS) % 9), peakFiveHourPercent: day % 3 === 1 ? null : 40 + ((day * 13) % 50) })
		}
	}
	return out
}

function view(provider: 'claude' | 'codex', source: WindowSampleSource, now: number, fiveExactUntil: number, weeklyExactUntil: number, five: { used: number; perHour: number }, week: { used: number; perHour: number }): PlanView {
	const fiveHour = burndown(300, now, source, { ...five, elapsed: 2.6 * HOUR_MS, exactUntil: fiveExactUntil, resetIn: 2.4 * HOUR_MS })
	const weekly = burndown(10080, now, source, { ...week, elapsed: 4.6 * DAY_MS, exactUntil: weeklyExactUntil, resetIn: 2.4 * DAY_MS })
	return { provider, generatedAt: now, fiveHour, weekly, fiveHourAllowance: null, outsideUseShare: null, calibrationIntervals: { fiveHour: 10, weekly: 10 }, fiveHourWindows: fiveHourWindows(weekly, now) }
}

function capOf(scenario: Scenario, now: number, source: readonly Cell[]): BudgetCap {
	if (scenario === 'enterprise-usd') return enterpriseCap(now, source, 'usd', 0.55)
	if (scenario === 'enterprise-tokens') return enterpriseCap(now, source, 'tokens', 0.69)
	return { unit: 'usd', amount: 2000, resetDay: 1 }
}

export function planFixture(now: number, scenario: Scenario = 'full'): PlanFixture {
	const all = cells(now, scenario)
	const dayStart = (at: number) => {
		const d = new Date(at)
		return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
	}
	const daily = sumBy(all, (c) => localDay(c.at), (c) => dayStart(c.at))
	const dayDict = new Dict()
	const dayIds = daily.map((r) => dayDict.id(r.key))
	const d = columns(daily)
	const subscriptions: SnapshotSubscription[] = []
	const core: CorePart = { part: 'core', version: `fixture-${scenario}`, builtAt: now, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, dims: { ...d.dims, day: dayDict.values as string[] }, daily: { ...d.cols, day: dayIds }, subscriptions, coverage: [], priceWarnings: [] }
	const hourlyRows = sumBy(all, (c) => String(Math.floor(c.at / HOUR_MS)), (c) => c.at)
	const h = columns(hourlyRows)
	const hourly: HourlyPart = { part: 'hourly', version: `fixture-${scenario}`, builtAt: now, dims: h.dims, hourly: { ...h.cols, hour: hourlyRows.map((r) => Number(r.key)) } }

	const stale = now - 40 * 60_000
	const live = scenario === 'statusline' || scenario === 'weekly-short' || scenario === 'weekly-only'
	const subs: Subscription[] =
		isCapped(scenario)
			? [subscription(SUBS.team, 'claude', 'Acme Enterprise (Claude Team)', 'monthly', { cap: capOf(scenario, now, all), lastActivityAt: now })]
			: [
					subscription(SUBS.max, 'claude', scenario === 'weekly-only' ? 'Enterprise' : 'Max 20x', 'windows', { lastWindowAt: live ? now - 3 * 60_000 : stale, lastActivityAt: now, ...(scenario === 'weekly-only' ? { windows: [10080] } : {}) }),
					subscription(SUBS.codex, 'codex', 'Plus', 'windows', { lastWindowAt: now - 5 * 60_000, lastActivityAt: now }),
					...(scenario === 'full' ? [subscription(SUBS.team, 'claude', 'Acme Enterprise (Claude Team)', 'monthly', { cap: { unit: 'usd', amount: 300, resetDay: 1 }, lastActivityAt: now })] : []),
					subscription(SUBS.opencode, 'opencode', 'opencode', 'payg', { lastActivityAt: now - 40 * DAY_MS, inactive: true, ownCostUsd: 18.3 }),
				]
	subscriptions.push(...subs.map(({ id, harness, label, limitBucket, kind, lastActivityAt, inactive }): SnapshotSubscription => ({ id, harness, label, limitBucket, kind, lastActivityAt, inactive })))
	const claudeAt = live ? now - 3 * 60_000 : scenario === 'no-readings' ? null : stale
	const claudeView = isCapped(scenario) || claudeAt === null ? null : view('claude', live ? 'statusline' : 'claude_json', now, live ? now : stale, live ? now : stale, scenario === 'weekly-short' ? { used: 2, perHour: 5 } : { used: 12, perHour: 14 }, scenario === 'weekly-short' ? { used: 98, perHour: 1.2 } : { used: 66, perHour: 0.9 })
	// Made-up calibrated rates: 0.18 %/$ for 5 h, 0.04 %/$ for the week, so a full 5 h window costs 22% of the week.
	const [fiveRate, weekRate] = [0.18, 0.04]
	const claude =
		claudeView === null || scenario !== 'weekly-short'
			? claudeView
			: { ...claudeView, fiveHourAllowance: { byTime: 6, byWeeklyBudget: 2 / ((100 * weekRate) / fiveRate), weeklyPercentPerFiveHour: (100 * weekRate) / fiveRate, weeklyRunsOut: weeklyRunsOutOf(claudeView.fiveHour, claudeView.weekly, fiveRate, weekRate, now) } }
	const codex = isCapped(scenario) ? null : view('codex', 'codex_rollout', now, now - 5 * 60_000, now - 5 * 60_000, { used: 37, perHour: 6 }, { used: 54, perHour: 0.15 })
	const source = live ? 'statusline' : claudeAt === null ? 'estimated' : 'claude_json'
	const plan: PlanData = {
		claude,
		codex,
		budget: { cap: null } as PlanData['budget'],
		subscriptions: subs as PlanData['subscriptions'],
		windowsSource: { claude: { fiveHour: source, weekly: source, fiveHourAt: claudeAt, weeklyAt: claudeAt } },
		// A weekly cap on Fable that resets with the week (Max plans).
		claudeModelCaps: claude === null || claudeAt === null ? null : { at: claudeAt, source: live ? 'usage_api' : 'claude_json', caps: [{ model: 'Fable', usedPercent: 41, resetsAt: claude.weekly.resetsAt ?? now + 3 * DAY_MS }] },
		errors: { cap: null, subscriptions: null },
	}

	const sessionCells = sumBy(all, (c) => `${localDay(c.at)}-${c.repo ?? 'x'}-${new Date(c.at).getHours() < 14 ? 'am' : 'pm'}`, (c) => c.at)
	const sessionDims = { harness: new Dict(), repo: new Dict(), worktree: new Dict(), folder: new Dict(), model: new Dict(), cls: new Dict(), pr: new Dict() }
	const byId = new Map<string, Cell & { tokens: number }>()
	for (const { key, c } of sessionCells) {
		const id = `${key}-${c.harness}`
		const prev = byId.get(id)
		byId.set(id, prev === undefined ? { ...c } : { ...prev, tokens: prev.tokens + c.tokens })
	}
	const ss = [...byId]
	const s = {
		id: ss.map(([id]) => id),
		harness: ss.map(([, c]) => sessionDims.harness.id(c.harness)),
		repo: ss.map(([, c]) => sessionDims.repo.id(c.repo)),
		worktree: ss.map(([id, c]) => sessionDims.worktree.id(c.repo === null ? null : `${c.repo}-${id.slice(8, 10)}`)),
		folder: ss.map(([, c]) => sessionDims.folder.id(c.repo === null ? '~/notes' : null)),
		prs: ss.map(() => []),
		start: ss.map(([, c]) => c.at),
		end: ss.map(([, c]) => c.at + HOUR_MS),
		requests: ss.map(([, c]) => Math.round(c.tokens / 90_000)),
		uncached: ss.map(([, c]) => Math.round(c.tokens * 0.04)),
		output: ss.map(([, c]) => Math.round(c.tokens * 0.03)),
		cacheRead: ss.map(([, c]) => Math.round(c.tokens * 0.86)),
		cacheWrite: ss.map(([, c]) => Math.round(c.tokens * 0.07)),
		usd: ss.map(([, c]) => (c.harness === 'claude' ? Math.round(c.tokens * 5e-6 * 100) / 100 : null)),
		unpriced: ss.map(([, c]) => (c.harness === 'claude' ? 0 : 1)),
		unpricedTokens: ss.map(([, c]) => (c.harness === 'claude' ? 0 : Math.round(c.tokens * 0.04) + Math.round(c.tokens * 0.03) + Math.round(c.tokens * 0.86) + Math.round(c.tokens * 0.07))),
	}
	const sessions = { part: 'sessions', version: `fixture-${scenario}`, builtAt: now, dims: Object.fromEntries(Object.entries(sessionDims).map(([k, v]) => [k, v.values])), sessions: s } as unknown as SessionsPart
	return { core, hourly, sessions, plan, timeZone: core.timeZone }
}
