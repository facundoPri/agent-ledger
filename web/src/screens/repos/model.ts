import type { PrInfo, ReposPart, SessionsPart } from '../../../../src/engine/snapshot.ts'
import { inRange, isoDay, type DayRange, type RepoFilter, type Unit } from '@/shell/filters'
import { repoSpend, type ResolvedFilters, type ShellSnapshot } from '@/shell/snapshot'

/** Spend as the screen draws it. `usd` sums what has a price; `unpricedTokens` have none and are never a dollar. */
export interface Amount {
	readonly usd: number
	readonly unpricedTokens: number
	readonly tokens: number
}

export const ZERO: Amount = { usd: 0, unpricedTokens: 0, tokens: 0 }
const add = (a: Amount, b: Amount): Amount => ({ usd: a.usd + b.usd, unpricedTokens: a.unpricedTokens + b.unpricedTokens, tokens: a.tokens + b.tokens })
export const valueOf = (a: Amount, unit: Unit): number => (unit === 'usd' ? a.usd : a.tokens)

/** One session row of the `sessions` part, with its dimensions read. */
export interface SessionRow {
	readonly id: string
	readonly harness: string
	/** `null` is Others: outside any repo. */
	readonly repo: string | null
	readonly worktree: string | null
	/** Where the session's first request ran, the home directory as `~`. `null`: not recorded. */
	readonly folder: string | null
	/** `repo#number` of every PR the session links to, the first linked first. */
	readonly prs: readonly string[]
	readonly start: number
	readonly end: number
	readonly amount: Amount
	/** Time the model or a tool ran in the main thread. */
	readonly activeMs: number
	/** The repo came from the Orca worktree path because the worktree folder is gone. */
	readonly byFolderName: boolean
}

export function sessionRows(part: SessionsPart): SessionRow[] {
	const { dims, sessions } = part
	const rows: SessionRow[] = []
	for (let i = 0; i < sessions.id.length; i += 1) {
		rows.push({
			id: sessions.id[i]!,
			harness: dims.harness[sessions.harness[i]!]!,
			repo: dims.repo[sessions.repo[i]!] ?? null,
			worktree: dims.worktree[sessions.worktree[i]!] ?? null,
			folder: dims.folder[sessions.folder[i]!] ?? null,
			prs: sessions.prs[i]!.map((p) => dims.pr[p]).filter((p): p is string => p !== null && p !== undefined),
			start: sessions.start[i]!,
			end: sessions.end[i]!,
			amount: {
				usd: sessions.usd[i] ?? 0,
				unpricedTokens: sessions.unpricedTokens[i]!,
				tokens: sessions.uncached[i]! + sessions.cacheRead[i]! + sessions.cacheWrite[i]! + sessions.output[i]!,
			},
			activeMs: sessions.activeMs[i]!,
			byFolderName: dims.repoResolution[sessions.repoResolution[i]!] === 'orca-path',
		})
	}
	return rows
}

/** PR state and dates from the `repos` part, by `repo#number`. */
export function prInfos(part: ReposPart): ReadonlyMap<string, PrInfo> {
	const out = new Map<string, PrInfo>()
	part.dims.pr.forEach((key, i) => {
		const info = part.prs[i]
		if (key !== null && info !== null && info !== undefined) out.set(key, info)
	})
	return out
}

/** "agent-ledger#46" → "#46"; a PR of another repo than `home` keeps that repo's name ("website#9"). A key without a number reads as itself. */
export const prLabel = (key: string, home: string | null = null): string => {
	const at = key.lastIndexOf('#')
	const n = key.slice(at + 1)
	if (!key.includes('#') || !/^\d+$/.test(n)) return key
	const repo = key.slice(0, at)
	return home !== null && repo.toLowerCase() !== home.toLowerCase() ? `${repoName(repo)}#${n}` : `#${n}`
}

/** `owner/name` reads as its name: the screen never shows the owner. */
export const repoName = (repo: string): string => repo.slice(repo.lastIndexOf('/') + 1)

/** A session's worktree, or the repo's name for the main checkout. */
const worktreeOf = (s: Pick<SessionRow, 'worktree'>, repo: string): string => s.worktree ?? repoName(repo)

const repoMatches = (repo: string | null, filter: RepoFilter): boolean => (filter.kind === 'all' ? true : filter.kind === 'others' ? repo === null : repo === filter.id)

/** A session belongs to the range when it starts and ends inside it, so its whole spend is the range's. */
export const sessionInRange = (s: Pick<SessionRow, 'start' | 'end'>, range: DayRange): boolean =>
	range.window === undefined ? inRange(isoDay(new Date(s.start)), range) && inRange(isoDay(new Date(s.end)), range) : s.start >= range.window.fromMs && s.end <= range.window.toMs

export interface Coverage {
	readonly linked: Amount
	readonly noPr: Amount
	readonly outside: Amount
	/** Share of the range's tokens the session rows hold, when it is under 99.5 %; `null` when they hold it all. */
	readonly held: number | null
}

export interface RepoRow {
	/** `null` is Others. */
	readonly repo: string | null
	readonly label: string
	readonly amount: Amount
	/** `null` in `$` for a repo with no price at all: a share of dollars would read as $0. */
	readonly share: number | null
	/** `null` while the sessions part loads. */
	readonly prs: number | null
	readonly worktrees: number | null
	readonly byFolderName: boolean
}

export interface PrRow {
	readonly key: string
	/** "#46". */
	readonly label: string
	readonly info: PrInfo | null
	/** The PR's whole spend, every day, in the chosen harnesses. A session with several PRs counts in full under each. */
	readonly amount: Amount
	/** The sessions of this PR that also opened other PRs, grouped by their PR labels ("#64", "#65"). */
	readonly shared: readonly SharedSessions[]
	readonly sessions: number
	readonly activeMs: number
	readonly from: number
	readonly to: number
}

export interface SharedSessions {
	readonly prs: readonly string[]
	readonly sessions: number
}

export interface WorktreeRow {
	readonly name: string
	readonly amount: Amount
	readonly sessions: number
	/** PR labels, "#46". */
	readonly prs: readonly string[]
	readonly activeMs: number
	/** The costliest sessions of the worktree. */
	readonly top: readonly FolderSession[]
}

export interface FolderSession {
	readonly id: string
	readonly start: number
	readonly amount: Amount
}

export interface FolderRow {
	/** The folder, or `unknown folder` when no session of it recorded one. */
	readonly name: string
	readonly amount: Amount
	readonly sessions: number
	readonly activeMs: number
	/** The costliest sessions of the folder. */
	readonly top: readonly FolderSession[]
}

export const UNKNOWN_FOLDER = 'unknown folder'
export const REPO_ROOT = 'repo root'
const TOP_SESSIONS = 3

/**
 * A folder inside a repo reads from the repo's root: the part of the path after the segment named like the session's
 * worktree, or else like the repo. A folder with neither segment is outside the repo and keeps its whole path.
 */
export function folderName(s: Pick<SessionRow, 'folder' | 'worktree'>, repo: string | null): string {
	if (s.folder === null) return UNKNOWN_FOLDER
	if (repo === null) return s.folder
	const segments = s.folder.split('/')
	for (const marker of [s.worktree, repoName(repo)]) {
		const at = marker === null ? -1 : segments.indexOf(marker)
		if (at >= 0) {
			const rest = segments.slice(at + 1).join('/')
			return rest === '' ? REPO_ROOT : rest
		}
	}
	return s.folder
}

export interface RepoDetail {
	readonly prs: readonly PrRow[]
	readonly withPr: Amount
	readonly withoutPr: Amount
	readonly worktrees: readonly WorktreeRow[]
	readonly folders: readonly FolderRow[]
	readonly sessions: number
	/** Every session of the repo in the range, by the unit. */
	readonly list: readonly SessionRow[]
}

export interface ReposView {
	readonly total: Amount
	readonly repos: readonly RepoRow[]
	/** `null` while the sessions part loads. */
	readonly coverage: Coverage | null
	readonly detail: (repo: string | null) => RepoDetail | null
}

const topSessions = (rows: readonly SessionRow[], unit: Unit): FolderSession[] =>
	[...rows]
		.sort((a, b) => valueOf(b.amount, unit) - valueOf(a.amount, unit) || b.amount.tokens - a.amount.tokens || a.id.localeCompare(b.id))
		.slice(0, TOP_SESSIONS)
		.map((x) => ({ id: x.id, start: x.start, amount: x.amount }))

const byNumber = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true })

function sharedSessions(rows: readonly SessionRow[], repo: string | null): SharedSessions[] {
	const groups = new Map<string, SharedSessions>()
	for (const s of rows) {
		if (s.prs.length < 2) continue
		const prs = s.prs.map((key) => prLabel(key, repo)).sort(byNumber)
		const key = prs.join(' ')
		groups.set(key, { prs, sessions: (groups.get(key)?.sessions ?? 0) + 1 })
	}
	return [...groups.values()]
}

const byValue = (unit: Unit) => (a: { amount: Amount }, b: { amount: Amount }) => valueOf(b.amount, unit) - valueOf(a.amount, unit) || b.amount.tokens - a.amount.tokens

/**
 * The screen's numbers. The ranking comes from the core rollups, so it holds every request in the range. Coverage,
 * PRs and worktrees come from session rows: only sessions that start and end in the range count, and `held` says
 * how much of the range's tokens they hold.
 */
export function reposView(snapshot: ShellSnapshot, filters: ResolvedFilters, sessions: readonly SessionRow[] | null, prs: ReadonlyMap<string, PrInfo> | null): ReposView {
	const { range, harnesses, repo: filter, unit } = filters
	const ranked = repoSpend(snapshot, range, harnesses, unit).filter((r) => repoMatches(r.repo.kind === 'repo' ? r.repo.id : null, filter))
	const total = ranked.reduce<Amount>((acc, r) => add(acc, r), ZERO)
	const chosen = sessions?.filter((s) => harnesses.has(s.harness) && repoMatches(s.repo, filter)) ?? null
	const inRangeRows = chosen?.filter((s) => sessionInRange(s, range)) ?? null
	const byRepo = new Map<string | null, SessionRow[]>()
	for (const s of inRangeRows ?? []) {
		const list = byRepo.get(s.repo)
		if (list === undefined) byRepo.set(s.repo, [s])
		else list.push(s)
	}

	const totalValue = valueOf(total, unit)
	const repos: RepoRow[] = ranked.map((r) => {
		const key = r.repo.kind === 'repo' ? r.repo.id : null
		const rows = byRepo.get(key) ?? []
		return {
			repo: key,
			label: key === null ? 'No repo' : repoName(key),
			amount: r,
			share: unit === 'usd' && r.usd === 0 && r.unpricedTokens > 0 ? null : totalValue > 0 ? valueOf(r, unit) / totalValue : 0,
			prs: inRangeRows === null || key === null ? null : new Set(rows.flatMap((s) => s.prs)).size,
			worktrees: inRangeRows === null || key === null ? null : new Set(rows.map((s) => worktreeOf(s, key))).size,
			byFolderName: rows.some((s) => s.byFolderName),
		}
	})

	let coverage: Coverage | null = null
	if (inRangeRows !== null) {
		let linked = ZERO
		let noPr = ZERO
		let outside = ZERO
		for (const s of inRangeRows) {
			if (s.repo === null) outside = add(outside, s.amount)
			else if (s.prs.length > 0) linked = add(linked, s.amount)
			else noPr = add(noPr, s.amount)
		}
		const heldTokens = linked.tokens + noPr.tokens + outside.tokens
		const share = total.tokens > 0 ? heldTokens / total.tokens : 1
		coverage = { linked, noPr, outside, held: share < 0.995 ? share : null }
	}

	const byPr = new Map<string, SessionRow[]>()
	for (const s of chosen ?? []) {
		for (const pr of s.prs) {
			const list = byPr.get(pr)
			if (list === undefined) byPr.set(pr, [s])
			else list.push(s)
		}
	}

	const detail = (repo: string | null): RepoDetail | null => {
		if (inRangeRows === null || chosen === null) return null
		const rows = byRepo.get(repo) ?? []
		const prKeys = new Set(rows.flatMap((s) => s.prs))
		const prRows: PrRow[] = [...prKeys].map((key) => {
			const all = byPr.get(key)!
			return {
				key,
				label: prLabel(key, repo),
				info: prs?.get(key) ?? null,
				amount: all.reduce<Amount>((acc, s) => add(acc, s.amount), ZERO),
				shared: sharedSessions(all, repo),
				sessions: all.length,
				activeMs: all.reduce((sum, s) => sum + s.activeMs, 0),
				from: Math.min(...all.map((s) => s.start)),
				to: Math.max(...all.map((s) => s.end)),
			}
		})
		const worktrees = new Map<string, { amount: Amount; activeMs: number; rows: SessionRow[]; prs: Set<string> }>()
		const folders = new Map<string, { amount: Amount; activeMs: number; rows: SessionRow[] }>()
		let withPr = ZERO
		let withoutPr = ZERO
		for (const s of rows) {
			if (s.prs.length === 0) withoutPr = add(withoutPr, s.amount)
			else withPr = add(withPr, s.amount)
			const folder = folders.get(folderName(s, repo)) ?? { amount: ZERO, activeMs: 0, rows: [] }
			folder.amount = add(folder.amount, s.amount)
			folder.activeMs += s.activeMs
			folder.rows.push(s)
			folders.set(folderName(s, repo), folder)
			if (repo === null) continue
			const name = worktreeOf(s, repo)
			const w = worktrees.get(name) ?? { amount: ZERO, activeMs: 0, rows: [], prs: new Set<string>() }
			w.amount = add(w.amount, s.amount)
			w.activeMs += s.activeMs
			w.rows.push(s)
			for (const pr of s.prs) w.prs.add(pr)
			worktrees.set(name, w)
		}
		return {
			prs: prRows.sort(byValue(unit)),
			withPr,
			withoutPr,
			worktrees: [...worktrees].map(([name, w]): WorktreeRow => ({ name, amount: w.amount, sessions: w.rows.length, activeMs: w.activeMs, top: topSessions(w.rows, unit), prs: [...w.prs].map((key) => prLabel(key, repo)).sort(byNumber) })).sort(byValue(unit)),
			folders: [...folders]
				.map(([name, f]): FolderRow => ({
					name,
					amount: f.amount,
					sessions: f.rows.length,
					activeMs: f.activeMs,
					top: topSessions(f.rows, unit),
				}))
				.sort(byValue(unit)),
			sessions: rows.length,
			list: [...rows].sort(byValue(unit)),
		}
	}

	return { total, repos, coverage, detail }
}
