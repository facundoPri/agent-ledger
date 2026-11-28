import { addHistogram, DURATION_BUCKETS, histogramQuantile, type ToolFamily, type ToolsPart } from '../../../../src/engine/snapshot.ts'
import { inRange, isoDay, type DayRange, type IsoDay, type RepoFilter, type Unit } from '@/shell/filters'

/** Tools that wait on the person, not the machine: their time is reported apart and never summed into tool time. */
const HUMAN_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode', 'request_user_input', 'ask_user'])
/** A shell call the classifier did not reach keeps its tool name as its class. */
const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(['Bash', 'exec', 'exec_command', 'shell', 'local_shell', 'unified_exec'])

export const ACTIVITY_DAYS = 14
export const SLOWEST_SHOWN = 5

export type SortKey = 'time' | 'calls' | 'context'

export interface SlowCall {
	readonly ms: number
	readonly day: IsoDay
	readonly harness: string
	readonly repo: string | null
	readonly session: string
	readonly span: string
	readonly shape: string | null
}

export interface ToolRow {
	readonly cls: string
	readonly label: string
	readonly family: ToolFamily
	/** `other`, and shell calls that kept their tool name: listed last. */
	readonly unclassified: boolean
	readonly calls: number
	readonly timed: number
	readonly ms: number
	readonly errors: number
	readonly chained: number
	readonly background: number
	/** Summed over days, so a session that spans days counts once per day: a ceiling unless the range is one day. */
	readonly sessions: number
	readonly contextTokens: number
	/** Estimated dollars of the priced part; `unpricedTokens` is the rest, never priced as 0. */
	readonly contextUsd: number
	readonly contextUnpricedTokens: number
	readonly p50: number | null
	readonly p90: number | null
	/** Tool time per day for the last `ACTIVITY_DAYS` days of the range; `null` for a day outside it. */
	readonly activity: readonly (number | null)[]
	readonly shapes: readonly string[]
	readonly slowest: readonly SlowCall[]
}

export interface FamilyTime {
	readonly family: ToolFamily
	readonly ms: number
	readonly calls: number
}

export interface ToolsModel {
	readonly calls: number
	readonly ms: number
	readonly families: readonly FamilyTime[]
	/** Time spent waiting on the person's answers, left out of `ms`. */
	readonly human: { readonly ms: number; readonly calls: number; readonly p50: number | null } | null
	readonly shellCalls: number
	readonly shellChained: number
	readonly rows: readonly ToolRow[]
	/** Whether a row's session count can hold a session twice (the range has more than one day). */
	readonly sessionsCeiling: boolean
}

export interface ToolsFilter {
	readonly range: DayRange
	readonly harnesses: ReadonlySet<string>
	readonly repo: RepoFilter
}

const repoMatches = (repo: string | null, filter: RepoFilter): boolean => (filter.kind === 'all' ? true : filter.kind === 'others' ? repo === null : repo === filter.id)

/** `mcp:claude_ai_Linear.save_issue` reads `mcp linear.save_issue`; Codex's unclassified shell wrapper reads as such. */
export function classLabel(cls: string, family: ToolFamily): string {
	if (family === 'mcp') {
		const name = cls.replace(/^mcp:/, '').replace(/^claude_ai_/, '')
		const dot = name.indexOf('.')
		return dot < 0 ? `mcp ${name.toLowerCase()}` : `mcp ${name.slice(0, dot).toLowerCase()}${name.slice(dot)}`
	}
	if (family === 'shell' && cls === 'exec') return 'codex shell (unclassified)'
	if (family === 'shell' && SHELL_TOOL_NAMES.has(cls)) return `${cls} (unclassified)`
	return cls
}

const isUnclassified = (cls: string, family: ToolFamily) => family === 'shell' && (cls === 'other' || SHELL_TOOL_NAMES.has(cls))

function addDays(day: IsoDay, n: number): IsoDay {
	const [y, m, d] = day.split('-').map(Number) as [number, number, number]
	return isoDay(new Date(y, m - 1, d + n))
}

interface Acc {
	calls: number
	timed: number
	ms: number
	errors: number
	chained: number
	background: number
	sessions: number
	contextTokens: number
	contextUsd: number
	contextUnpricedTokens: number
	hist: number[]
	activity: Map<IsoDay, number>
}

const emptyAcc = (): Acc => ({ calls: 0, timed: 0, ms: 0, errors: 0, chained: 0, background: 0, sessions: 0, contextTokens: 0, contextUsd: 0, contextUnpricedTokens: 0, hist: new Array<number>(DURATION_BUCKETS).fill(0), activity: new Map() })

/** Every number on the screen, for one filter. Pure: the same part and filter give the same model. */
export function toolsModel(part: ToolsPart, filter: ToolsFilter): ToolsModel {
	const { dims, toolDaily: t } = part
	const dayOk = dims.day.map((d) => inRange(d as IsoDay, filter.range))
	const harnessOk = dims.harness.map((h) => filter.harnesses.has(h))
	const repoOk = dims.repo.map((r) => repoMatches(r, filter.repo))
	const activityFrom = addDays(filter.range.to, -(ACTIVITY_DAYS - 1))
	const byCls = new Map<number, Acc>()
	for (let i = 0; i < t.day.length; i += 1) {
		if (!dayOk[t.day[i]!] || !harnessOk[t.harness[i]!] || !repoOk[t.repo[i]!]) continue
		const cls = t.cls[i]!
		let acc = byCls.get(cls)
		if (acc === undefined) byCls.set(cls, (acc = emptyAcc()))
		acc.calls += t.calls[i]!
		acc.timed += t.timed[i]!
		acc.ms += t.ms[i]!
		acc.errors += t.errors[i]!
		acc.chained += t.chained[i]!
		acc.background += t.background[i]!
		acc.sessions += t.sessions[i]!
		acc.contextTokens += t.contextTokens[i]!
		const usd = t.contextUsd[i]!
		if (usd === null) acc.contextUnpricedTokens += t.contextTokens[i]!
		else acc.contextUsd += usd
		addHistogram(acc.hist, t.hist[i]!)
		const day = dims.day[t.day[i]!]! as IsoDay
		if (day >= activityFrom) acc.activity.set(day, (acc.activity.get(day) ?? 0) + t.ms[i]!)
	}

	const slowByCls = new Map<number, SlowCall[]>()
	const s = part.slowest
	for (let i = 0; i < s.day.length; i += 1) {
		if (!dayOk[s.day[i]!] || !harnessOk[s.harness[i]!] || !repoOk[s.repo[i]!]) continue
		const list = slowByCls.get(s.cls[i]!) ?? []
		if (list.length >= SLOWEST_SHOWN) continue
		const shape = s.shape[i]!
		list.push({
			ms: s.ms[i]!,
			day: dims.day[s.day[i]!]! as IsoDay,
			harness: dims.harness[s.harness[i]!]!,
			repo: dims.repo[s.repo[i]!]!,
			session: dims.session[s.session[i]!]!,
			span: s.span[i]!,
			shape: shape < 0 ? null : dims.shape[shape]!,
		})
		slowByCls.set(s.cls[i]!, list)
	}

	const activityDays = Array.from({ length: ACTIVITY_DAYS }, (_, i) => addDays(activityFrom, i))
	const families = new Map<ToolFamily, FamilyTime>()
	let human: { ms: number; calls: number; hist: number[] } | null = null
	let shellCalls = 0
	let shellChained = 0
	const rows: ToolRow[] = []
	for (const [cls, acc] of byCls) {
		const name = dims.cls[cls]!
		const family = dims.family[cls]!
		if (HUMAN_TOOLS.has(name)) {
			human ??= { ms: 0, calls: 0, hist: new Array<number>(DURATION_BUCKETS).fill(0) }
			human.ms += acc.ms
			human.calls += acc.calls
			for (let b = 0; b < DURATION_BUCKETS; b += 1) human.hist[b]! += acc.hist[b]!
			continue
		}
		const f = families.get(family) ?? { family, ms: 0, calls: 0 }
		families.set(family, { family, ms: f.ms + acc.ms, calls: f.calls + acc.calls })
		if (family === 'shell') {
			shellCalls += acc.calls
			shellChained += acc.chained
		}
		rows.push({
			cls: name,
			label: classLabel(name, family),
			family,
			unclassified: isUnclassified(name, family),
			calls: acc.calls,
			timed: acc.timed,
			ms: acc.ms,
			errors: acc.errors,
			chained: acc.chained,
			background: acc.background,
			sessions: acc.sessions,
			contextTokens: acc.contextTokens,
			contextUsd: acc.contextUsd,
			contextUnpricedTokens: acc.contextUnpricedTokens,
			p50: histogramQuantile(acc.hist, 0.5),
			p90: histogramQuantile(acc.hist, 0.9),
			activity: activityDays.map((day) => (inRange(day, filter.range) ? (acc.activity.get(day) ?? 0) : null)),
			shapes: (dims.clsShapes[cls] ?? []).map((i) => dims.shape[i]!),
			slowest: slowByCls.get(cls) ?? [],
		})
	}
	const familyOrder: ToolFamily[] = ['shell', 'mcp', 'builtin', 'subagent']
	return {
		calls: rows.reduce((sum, r) => sum + r.calls, 0),
		ms: rows.reduce((sum, r) => sum + r.ms, 0),
		families: familyOrder.map((f) => families.get(f)).filter((f): f is FamilyTime => f !== undefined && f.ms > 0),
		human: human === null ? null : { ms: human.ms, calls: human.calls, p50: histogramQuantile(human.hist, 0.5) },
		shellCalls,
		shellChained,
		rows,
		sessionsCeiling: filter.range.from !== filter.range.to,
	}
}

/** The context cost a row sorts by: dollars in `$` (unpriced tokens after), tokens in Tokens. */
const contextKey = (row: ToolRow, unit: Unit): [number, number] => (unit === 'usd' ? [row.contextUsd, row.contextUnpricedTokens] : [row.contextTokens, 0])

/** Rows by the chosen key, largest first; `other` and unclassified shell calls always last. */
export function sortRows(rows: readonly ToolRow[], key: SortKey, unit: Unit): ToolRow[] {
	const primary = (r: ToolRow): [number, number] => (key === 'time' ? [r.ms, r.calls] : key === 'calls' ? [r.calls, r.ms] : contextKey(r, unit))
	return [...rows].sort((a, b) => {
		if (a.unclassified !== b.unclassified) return a.unclassified ? 1 : -1
		const [a1, a2] = primary(a)
		const [b1, b2] = primary(b)
		return b1 - a1 || b2 - a2 || b.ms - a.ms || a.cls.localeCompare(b.cls)
	})
}
