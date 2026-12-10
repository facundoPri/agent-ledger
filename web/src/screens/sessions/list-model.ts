import type { SessionsPart, SkillsPart } from '../../../../src/engine/snapshot.ts'
import { modelLabel } from '@/shell/format'
import type { SessionsFilter } from '@/shell/route'
import { inRange, isoDay, type DayRange, type IsoDay, type RepoFilter, type Unit } from '@/shell/filters'
import type { ResolvedFilters } from '@/shell/snapshot'

/** One session as the list reads it, decoded from the `sessions` part. `usd` null: none of its requests has a price. */
export interface SessionRow {
	readonly id: string
	readonly harness: string
	readonly repo: string | null
	readonly worktree: string | null
	/** Working directory of the session's first request, the home directory as `~`. */
	readonly folder: string | null
	readonly start: number
	readonly end: number
	readonly activeMs: number
	readonly subagents: number
	readonly requests: number
	readonly tokens: number
	/** Cache reads as a share of the input side (uncached, read, written); null when there was no input. */
	readonly cacheShare: number | null
	readonly usd: number | null
	readonly unpriced: number
	/** Tokens of the requests with no price, shown next to the dollars. */
	readonly unpricedTokens: number
	readonly rebuilds: number
	readonly topModel: string
	readonly topClass: string | null
	readonly classes: readonly string[]
	readonly skills: readonly string[]
	/** `repo#number` of every PR the session links to, the first linked first. */
	readonly prs: readonly string[]
}

const cacheShare = (uncached: number, read: number, written: number): number | null => (uncached + read + written > 0 ? read / (uncached + read + written) : null)

export function decodeSessions(part: SessionsPart): SessionRow[] {
	const s = part.sessions
	const d = part.dims
	return s.id.map((id, i) => ({
		id,
		harness: d.harness[s.harness[i]!]!,
		repo: d.repo[s.repo[i]!] ?? null,
		worktree: d.worktree[s.worktree[i]!] ?? null,
		folder: d.folder[s.folder[i]!] ?? null,
		start: s.start[i]!,
		end: s.end[i]!,
		activeMs: s.activeMs[i]!,
		subagents: s.subagents[i]!,
		requests: s.requests[i]!,
		tokens: s.uncached[i]! + s.cacheRead[i]! + s.cacheWrite[i]! + s.output[i]!,
		cacheShare: cacheShare(s.uncached[i]!, s.cacheRead[i]!, s.cacheWrite[i]!),
		usd: s.usd[i]!,
		unpriced: s.unpriced[i]!,
		unpricedTokens: s.unpricedTokens[i]!,
		rebuilds: s.rebuilds[i]!,
		topModel: d.model[s.topModel[i]!]!,
		topClass: d.cls[s.topClass[i]!] ?? null,
		classes: s.classes[i]!.map((c) => d.cls[c]).filter((c): c is string => c !== null && c !== undefined),
		skills: s.skills[i]!.map((k) => d.skill[k]!),
		prs: s.prs[i]!.map((p) => d.pr[p]).filter((p): p is string => p !== null && p !== undefined),
	}))
}

const dayOf = (ms: number): IsoDay => isoDay(new Date(ms))

/** A session is in a range when any of its days is: it ran on a day of the range. */
export const overlaps = (row: Pick<SessionRow, 'start' | 'end'>, range: DayRange): boolean => (range.from === null || dayOf(row.end) >= range.from) && dayOf(row.start) <= range.to

const repoMatches = (repo: string | null, filter: RepoFilter): boolean => (filter.kind === 'all' ? true : filter.kind === 'others' ? repo === null : repo === filter.id)

const sameText = (a: string | null, b: string): boolean => a !== null && a.toLowerCase() === b.toLowerCase()

/** Lower case with accents folded, so "cafe" finds "café". */
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

const searchTexts = new WeakMap<SessionRow, string>()
const searchable = (row: SessionRow): string => {
	let text = searchTexts.get(row)
	if (text === undefined) searchTexts.set(row, (text = fold([sessionLabel(row), row.repo, row.worktree, ...row.prs, row.folder].filter((v) => v !== null).join('\n'))))
	return text
}

/**
 * The sessions the global filters keep and `query` narrows. With a `pr` only the sessions linked to that PR (any
 * range, any harness) are kept. `except` leaves one filter out, to count what its picker could offer.
 */
export function filterSessions(rows: readonly SessionRow[], filters: Pick<ResolvedFilters, 'range' | 'harnesses' | 'repo'>, query: SessionsFilter = {}, except?: keyof SessionsFilter): SessionRow[] {
	const use = (k: keyof SessionsFilter) => (k === except ? undefined : query[k])
	const [pr, model, wt, folder] = [use('pr'), use('model'), use('wt'), use('folder')]
	const text = fold(use('q')?.trim() ?? '')
	return rows.filter(
		(r) =>
			(pr !== undefined ? r.prs.some((p) => sameText(p, pr)) : filters.harnesses.has(r.harness) && repoMatches(r.repo, filters.repo) && overlaps(r, filters.range)) &&
			(model === undefined || r.topModel === model) &&
			(wt === undefined || r.worktree === wt) &&
			(folder === undefined || r.folder === folder) &&
			(text === '' || searchable(r).includes(text)),
	)
}

export type Facet = 'model' | 'wt' | 'pr' | 'folder'

export interface FacetOption {
	readonly value: string
	readonly label: string
	readonly count: number
}

const facetValues: Record<Facet, (r: SessionRow) => readonly (string | null)[]> = { model: (r) => [r.topModel], wt: (r) => [r.worktree], pr: (r) => r.prs, folder: (r) => [r.folder] }
const facetLabel: Record<Facet, (value: string) => string> = { model: modelLabel, wt: (v) => v, pr: (v) => v.slice(v.indexOf('/') + 1), folder: (v) => v }

/**
 * What a picker offers: the values of the sessions the other filters keep, each with its count, most sessions first.
 * The value chosen stays listed even when nothing else is left under it.
 */
export function facetOptions(rows: readonly SessionRow[], filters: Pick<ResolvedFilters, 'range' | 'harnesses' | 'repo'>, query: SessionsFilter, facet: Facet): FacetOption[] {
	const counts = new Map<string, number>()
	for (const r of filterSessions(rows, filters, query, facet)) {
		for (const value of facetValues[facet](r)) if (value !== null && value !== '') counts.set(value, (counts.get(value) ?? 0) + 1)
	}
	const chosen = query[facet]
	if (chosen !== undefined) {
		const key = [...counts.keys()].find((v) => (facet === 'pr' ? sameText(v, chosen) : v === chosen)) ?? chosen
		// A PR lists its sessions from any range, so the chosen one counts what the list shows.
		counts.set(key, facet === 'pr' ? filterSessions(rows, filters, query).length : (counts.get(key) ?? 0))
	}
	return [...counts]
		.map(([value, count]) => ({ value, label: facetLabel[facet](value), count }))
		.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
}

/** The value a session ranks by. In `$`, a session with no price ranks after every priced one, by its tokens. */
export const rankValue = (row: SessionRow, unit: Unit): number => (unit === 'tokens' ? row.tokens : (row.usd ?? 0))

export function rankSessions(rows: readonly SessionRow[], unit: Unit): SessionRow[] {
	return [...rows].sort((a, b) => {
		if (unit === 'usd' && (a.usd === null) !== (b.usd === null)) return a.usd === null ? 1 : -1
		return rankValue(b, unit) - rankValue(a, unit) || b.tokens - a.tokens || a.id.localeCompare(b.id)
	})
}

export type SessionSort = 'spend' | 'newest' | 'active'
export const SORTS: readonly { readonly id: SessionSort; readonly label: string }[] = [
	{ id: 'spend', label: 'Spend' },
	{ id: 'newest', label: 'Newest' },
	{ id: 'active', label: 'Active time' },
]

/** Reorders a list already ranked by spend. The sort is stable, so ties keep their spend order. */
export function sortSessions(ranked: readonly SessionRow[], sort: SessionSort): SessionRow[] {
	if (sort === 'newest') return [...ranked].sort((a, b) => b.start - a.start)
	if (sort === 'active') return [...ranked].sort((a, b) => b.activeMs - a.activeMs)
	return [...ranked]
}

/** What a row's bar measures in a sort. Newest has no length of its own, so it keeps the spend bar. */
export const barValue = (row: SessionRow, unit: Unit, sort: SessionSort): number => (sort === 'active' ? row.activeMs : rankValue(row, unit))

/** A process a session can run: a tool class, a skill, or subagents. */
export interface Process {
	readonly key: string
	readonly label: string
	readonly kind: 'class' | 'skill' | 'subagents'
}

export function processesOf(row: SessionRow): Process[] {
	return [
		...row.classes.map((c): Process => ({ key: `class:${c}`, label: c, kind: 'class' })),
		...row.skills.map((s): Process => ({ key: `skill:${s}`, label: `/${s}`, kind: 'skill' })),
		...(row.subagents > 0 ? [{ key: 'subagents', label: 'subagents', kind: 'subagents' } as const] : []),
	]
}

export interface TopRan {
	readonly process: Process
	/** One flag per top-10 session, in rank order. */
	readonly top: readonly boolean[]
	/** Share of the other sessions that ran it; null when there are none. */
	readonly restShare: number | null
}

/** Rows need at least this many of the top 10. Fewer is noise, not a pattern (v2-screens.md, Sessions). */
export const TOP_MIN = 2

/** "What the top 10 ran": counts, never attributed cost. */
export function topRan(ranked: readonly SessionRow[]): TopRan[] {
	const top = ranked.slice(0, 10)
	const rest = ranked.slice(10)
	const byKey = new Map<string, Process>()
	const ran = top.map((row) => new Set(processesOf(row).map((p) => (byKey.set(p.key, p), p.key))))
	const restCount = new Map<string, number>()
	for (const row of rest) for (const p of processesOf(row)) restCount.set(p.key, (restCount.get(p.key) ?? 0) + 1)
	return [...byKey.values()]
		.map((process) => ({
			process,
			top: ran.map((set) => set.has(process.key)),
			restShare: rest.length === 0 ? null : (restCount.get(process.key) ?? 0) / rest.length,
		}))
		.filter((r) => r.top.filter(Boolean).length >= TOP_MIN)
		.sort((a, b) => b.top.filter(Boolean).length - a.top.filter(Boolean).length || (b.restShare ?? 0) - (a.restShare ?? 0) || a.process.label.localeCompare(b.process.label))
}

/** What the session was: its worktree, then its first PR number. With neither, the repo; with no repo, its folder, else "No repo". */
export function sessionLabel(row: Pick<SessionRow, 'repo' | 'worktree' | 'prs'> & { readonly folder?: string | null }): string {
	const repo = row.repo === null ? null : row.repo.split('/').at(-1)!
	const place = row.worktree !== null && row.worktree !== '' ? row.worktree : (repo ?? (row.folder ? row.folder : 'No repo'))
	const first = row.prs[0]
	const pr = first === undefined ? null : first.slice(first.lastIndexOf('#'))
	const more = row.prs.length > 1 ? ` +${row.prs.length - 1} ${row.prs.length === 2 ? 'PR' : 'PRs'}` : ''
	return pr !== null && pr.length > 1 ? `${place} · ${pr}${more}` : place
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number) => String(n).padStart(2, '0')
export const shortDate = (ms: number): string => {
	const d = new Date(ms)
	return `${MONTHS[d.getMonth()]} ${d.getDate()}`
}
export const clock = (ms: number): string => {
	const d = new Date(ms)
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
export const shortDateTime = (ms: number): string => `${shortDate(ms)}, ${clock(ms)}`

/** "Nov 17" or "Nov 17 – 19" or "Nov 30 – Dec 2". */
export function dateSpan(start: number, end: number): string {
	const a = new Date(start)
	const b = new Date(end)
	if (a.toDateString() === b.toDateString()) return shortDate(start)
	return a.getMonth() === b.getMonth() ? `${shortDate(start)} – ${b.getDate()}` : `${shortDate(start)} – ${shortDate(end)}`
}

/** "21h 00m", "4m 07s", "850 ms". */
export function formatDuration(ms: number): string {
	if (ms < 1_000) return `${Math.round(ms)} ms`
	const s = Math.round(ms / 1_000)
	if (s < 60) return `${s}s`
	const m = Math.floor(s / 60)
	if (m < 60) return `${m}m ${pad(s % 60)}s`
	const h = Math.floor(m / 60)
	if (h < 24) return `${h}h ${pad(m % 60)}m`
	return `${Math.floor(h / 24)}d ${h % 24}h`
}

// ---------- skills ----------

/** Bucket `i < 15` holds durations under `32 · 2^i` ms (`DURATION_BUCKET_UPPER_MS` in the snapshot). */
const bucketUpper = (i: number): number => 32 * 2 ** Math.min(i, 15)

/** The upper edge of the bucket holding quantile `q`: a ceiling, drawn with `≤`. */
export function histogramCeiling(hist: readonly number[], q: number): number | null {
	const total = hist.reduce((sum, n) => sum + n, 0)
	if (total === 0) return null
	let seen = 0
	for (let i = 0; i < hist.length; i += 1) {
		seen += hist[i] ?? 0
		if (seen >= q * total && (hist[i] ?? 0) > 0) return bucketUpper(i)
	}
	return null
}

export interface SkillRow {
	readonly skill: string
	readonly runs: number
	readonly sessions: number
	readonly p50: number | null
	readonly p90: number | null
}

/** Skills in the filter: runs and the active-window ceilings from `skillDaily`, sessions from the session rows. No cost. */
export function skillRows(part: SkillsPart, filters: Pick<ResolvedFilters, 'range' | 'harnesses' | 'repo'>, sessions: readonly SessionRow[]): SkillRow[] {
	const d = part.dims
	const k = part.skillDaily
	const acc = new Map<string, { runs: number; hist: number[] }>()
	for (let i = 0; i < k.day.length; i += 1) {
		if (!filters.harnesses.has(d.harness[k.harness[i]!]!)) continue
		if (!repoMatches(d.repo[k.repo[i]!] ?? null, filters.repo)) continue
		if (!inRange(d.day[k.day[i]!]! as IsoDay, filters.range)) continue
		const skill = d.skill[k.skill[i]!]!
		const a = acc.get(skill) ?? { runs: 0, hist: new Array<number>(16).fill(0) }
		a.runs += k.runs[i]!
		const sparse = k.hist[i]!
		for (let j = 0; j < sparse.length; j += 2) a.hist[sparse[j]!] = (a.hist[sparse[j]!] ?? 0) + sparse[j + 1]!
		acc.set(skill, a)
	}
	const sessionCount = new Map<string, number>()
	for (const row of sessions) for (const skill of row.skills) sessionCount.set(skill, (sessionCount.get(skill) ?? 0) + 1)
	return [...acc]
		.filter(([, a]) => a.runs > 0)
		.map(([skill, a]) => ({ skill, runs: a.runs, sessions: sessionCount.get(skill) ?? 0, p50: histogramCeiling(a.hist, 0.5), p90: histogramCeiling(a.hist, 0.9) }))
		.sort((a, b) => b.runs - a.runs || a.skill.localeCompare(b.skill))
}
