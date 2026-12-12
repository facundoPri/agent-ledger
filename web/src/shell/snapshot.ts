import type { CorePart } from '../../../src/engine/snapshot.ts'
import { inRange, isoDay, resolveRange, type DayRange, type Filters, type IsoDay, type OpenWindows, type RepoFilter, type Unit } from './filters'

export interface Harness {
	readonly id: string
	readonly label: string
	readonly subscriptions: readonly string[]
}

/** One day of one harness in one repo. `repo` null is Others (no repo). `usd` null means no price. */
export interface RepoDay {
	readonly day: IsoDay
	readonly harness: string
	readonly repo: string | null
	readonly usd: number | null
	readonly tokens: number
}

/** What the shell reads: the harness list, spend by repo and day, and when the data was read. */
export interface ShellSnapshot {
	readonly asOf: number
	readonly harnesses: readonly Harness[]
	readonly repoDays: readonly RepoDay[]
}

/** Fixed hues that hold in light and dark (v2-screens.md, "Colors"). */
export const HARNESS_COLOR: Readonly<Record<string, string>> = {
	claude: '#e2682f',
	codex: '#3d7ff5',
	gemini: '#14a3a0',
	opencode: '#8c8a1c',
	omp: '#7d52b4',
	pi: '#d9467a',
}

export const harnessColor = (id: string): string => HARNESS_COLOR[id] ?? 'var(--muted-foreground)'

/** Harnesses with any request in the 30 days up to `today`. */
export function activeHarnesses(snapshot: ShellSnapshot, today: IsoDay): ReadonlySet<string> {
	const window = resolveRange({ kind: 'preset', preset: '30d' }, today)
	return new Set(snapshot.repoDays.filter((r) => r.tokens > 0 && inRange(r.day, window)).map((r) => r.harness))
}

/**
 * The filters as the screens apply them. A saved harness or repo the data no longer has falls back (harnesses to
 * those active in 30 days, else all; a repo to All), and with nothing priced the unit is tokens.
 */
export interface ResolvedFilters {
	readonly range: DayRange
	readonly harnesses: ReadonlySet<string>
	readonly repo: RepoFilter
	readonly unit: Unit
	readonly priced: boolean
}

export function resolveFilters(snapshot: ShellSnapshot, filters: Filters, today: IsoDay, windows?: OpenWindows): ResolvedFilters {
	const resolved = resolveRange(filters.range, today, windows)
	const range = resolved.to > today ? { from: resolved.from !== null && resolved.from > today ? today : resolved.from, to: today } : resolved
	const known = snapshot.harnesses.map((h) => h.id)
	const saved = filters.harnesses === null ? [] : known.filter((id) => filters.harnesses!.includes(id))
	const active = activeHarnesses(snapshot, today)
	const harnesses = new Set(saved.length > 0 ? saved : active.size > 0 ? active : known)
	const savedRepo = filters.repo
	const repo: RepoFilter = savedRepo.kind === 'repo' && !snapshot.repoDays.some((r) => r.repo === savedRepo.id) ? { kind: 'all' } : savedRepo
	const priced = hasPrice(snapshot, range, harnesses, repo)
	return { range, harnesses, repo, unit: priced ? filters.unit : 'tokens', priced }
}

/** The first day with data, so an exact range opened from All time starts there. */
export function firstDay(snapshot: ShellSnapshot): IsoDay | null {
	let first: IsoDay | null = null
	for (const r of snapshot.repoDays) if (first === null || r.day < first) first = r.day
	return first
}

export interface RepoSpend {
	readonly repo: RepoFilter
	readonly label: string
	readonly usd: number
	readonly unpricedTokens: number
	readonly tokens: number
}

/** Spend per repo in the range for the chosen harnesses, largest first, Others last. Repos with no tokens drop out. */
export function repoSpend(snapshot: ShellSnapshot, range: DayRange, harnesses: ReadonlySet<string>, unit: Unit): readonly RepoSpend[] {
	const by = new Map<string | null, { usd: number; unpricedTokens: number; tokens: number }>()
	for (const r of snapshot.repoDays) {
		if (!harnesses.has(r.harness) || !inRange(r.day, range)) continue
		const acc = by.get(r.repo) ?? { usd: 0, unpricedTokens: 0, tokens: 0 }
		acc.tokens += r.tokens
		if (r.usd === null) acc.unpricedTokens += r.tokens
		else acc.usd += r.usd
		by.set(r.repo, acc)
	}
	const key = (s: { usd: number; tokens: number }) => (unit === 'usd' ? s.usd : s.tokens)
	const repos = [...by]
		.filter((entry): entry is [string, { usd: number; unpricedTokens: number; tokens: number }] => entry[0] !== null && entry[1].tokens > 0)
		.sort((a, b) => key(b[1]) - key(a[1]) || b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]))
		.map(([id, s]): RepoSpend => ({ repo: { kind: 'repo', id }, label: id, ...s }))
	const others = by.get(null)
	return others !== undefined && others.tokens > 0 ? [...repos, { repo: { kind: 'others' }, label: 'Others outside any repo', ...others }] : repos
}

/** Whether anything in the range, harnesses and repo carries a price. When nothing does, `$` is off. */
export function hasPrice(snapshot: ShellSnapshot, range: DayRange, harnesses: ReadonlySet<string>, repo: RepoFilter): boolean {
	return snapshot.repoDays.some((r) => r.usd !== null && r.usd > 0 && harnesses.has(r.harness) && inRange(r.day, range) && repoMatches(r.repo, repo))
}

const repoMatches = (repo: string | null, filter: RepoFilter): boolean => (filter.kind === 'all' ? true : filter.kind === 'others' ? repo === null : repo === filter.id)

export function repoLabel(filter: RepoFilter): string {
	return filter.kind === 'all' ? 'All repos' : filter.kind === 'others' ? 'Others' : filter.id
}

const HARNESS_LABEL: Readonly<Record<string, string>> = { claude: 'Claude', codex: 'Codex', gemini: 'Antigravity', opencode: 'opencode', omp: 'OMP', pi: 'Pi' }

/**
 * What the shell reads, from the snapshot's `core` part: days summed over model, effort, role and subscription.
 * Rows with any unpriced request stay apart as their own `usd: null` cell, so a dollar sum never hides unpriced tokens.
 */
export function shellSnapshotFromCore(core: CorePart): ShellSnapshot {
	const { daily, dims } = core
	const cells = new Map<string, { day: IsoDay; harness: string; repo: string | null; usd: number | null; tokens: number }>()
	for (let i = 0; i < daily.day.length; i += 1) {
		const day = dims.day[daily.day[i]!]! as IsoDay
		const harness = dims.harness[daily.harness[i]!]!
		const repo = dims.repo[daily.repo[i]!]!
		// A row with any unpriced request counts as unpriced: its partial sum would read as the whole.
		const usd = daily.unpriced[i]! > 0 ? null : daily.usd[i]!
		const key = `${day}|${harness}|${repo ?? ''}|${usd === null ? 'unpriced' : 'priced'}`
		const cell = cells.get(key) ?? { day, harness, repo, usd: usd === null ? null : 0, tokens: 0 }
		cell.tokens += daily.uncached[i]! + daily.cacheRead[i]! + daily.cacheWrite[i]! + daily.output[i]!
		if (usd !== null) cell.usd = (cell.usd ?? 0) + usd
		cells.set(key, cell)
	}
	const harnesses: Harness[] = dims.harness.map((id) => ({
		id,
		label: Object.hasOwn(HARNESS_LABEL, id) ? HARNESS_LABEL[id]! : id,
		subscriptions: core.subscriptions.filter((s) => s.harness === id).map((s) => s.label),
	}))
	return { asOf: core.builtAt, harnesses, repoDays: [...cells.values()] }
}

/** Synthetic data for the shell's tests. Same numbers for the same day. */
export function fixtureSnapshot(now: number): ShellSnapshot {
	const today = isoDay(new Date(now))
	const harnesses: Harness[] = [
		{ id: 'claude', label: 'Claude', subscriptions: ['Claude Max 20x', 'Example Team (Claude Team)'] },
		{ id: 'codex', label: 'Codex', subscriptions: ['Codex Plus'] },
		{ id: 'opencode', label: 'opencode', subscriptions: [] },
	]
	const repos: (string | null)[] = ['agent-ledger', 'notes-app', 'website', 'infra-scripts', null]
	const weight = [1, 0.55, 0.3, 0.12, 0.1]
	let seed = 7
	const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
	const repoDays: RepoDay[] = []
	const start = new Date(now)
	for (let back = 120; back >= 0; back -= 1) {
		const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() - back)
		const day = isoDay(date)
		const busy = date.getDay() === 0 || date.getDay() === 6 ? 0.2 : 1
		repos.forEach((repo, i) => {
			const claude = Math.round(rand() * busy * weight[i]! * 3_000_000)
			if (claude > 0) repoDays.push({ day, harness: 'claude', repo, usd: Math.round(claude * 0.000_045 * 100) / 100, tokens: claude })
			const codex = Math.round(rand() * busy * weight[i]! * 1_500_000)
			if (codex > 0 && i !== 3) repoDays.push({ day, harness: 'codex', repo, usd: null, tokens: codex })
		})
		if (back > 60 && back % 9 === 0) repoDays.push({ day, harness: 'opencode', repo: 'notes-app', usd: null, tokens: Math.round(rand() * 400_000) })
	}
	return { asOf: now, harnesses, repoDays: repoDays.filter((r) => r.day <= today) }
}
