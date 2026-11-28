import type { PrInfo, ReposPart, SessionsPart } from '../../../../src/engine/snapshot.ts'
import { inRange, isoDay, type DayRange, type RepoFilter, type Unit } from '@/shell/filters'
import { repoSpend, type ResolvedFilters, type ShellSnapshot } from '@/shell/snapshot'

/**
 * Spend as the screen draws it. A cell with any unpriced request is unpriced as a whole (as in the shell): its
 * tokens go to `unpricedTokens` and none of its dollars count, so a dollar figure never reads as the whole.
 */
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
	/** `repo#number`, the session's first linked PR. */
	readonly pr: string | null
	readonly start: number
	readonly end: number
	readonly amount: Amount
	/** Time the model or a tool ran; `null` until the snapshot carries it. */
	readonly activeMs: number | null
	/** The repo came from the Orca worktree path because the worktree folder is gone. */
	readonly byFolderName: boolean
}

/**
 * Fields the `sessions` part gains with FAC-444's data change. Read defensively until then, so this screen ships
 * either side of it.
 */
interface SessionsExtra {
	readonly activeMs?: readonly number[]
	readonly repoResolution?: readonly (string | number)[]
}

export function sessionRows(part: SessionsPart): SessionRow[] {
	const { dims, sessions } = part
	const extra = sessions as SessionsPart['sessions'] & SessionsExtra
	const resolutionDim = (dims as SessionsPart['dims'] & { readonly repoResolution?: readonly string[] }).repoResolution
	const rows: SessionRow[] = []
	for (let i = 0; i < sessions.id.length; i += 1) {
		const tokens = sessions.uncached[i]! + sessions.cacheRead[i]! + sessions.cacheWrite[i]! + sessions.output[i]!
		const usd = sessions.usd[i]
		const priced = usd !== null && usd !== undefined && sessions.unpriced[i] === 0
		const resolution = extra.repoResolution?.[i]
		const resolved = typeof resolution === 'number' ? resolutionDim?.[resolution] : resolution
		rows.push({
			id: sessions.id[i]!,
			harness: dims.harness[sessions.harness[i]!]!,
			repo: dims.repo[sessions.repo[i]!] ?? null,
			worktree: dims.worktree[sessions.worktree[i]!] ?? null,
			pr: dims.pr[sessions.pr[i]!] ?? null,
			start: sessions.start[i]!,
			end: sessions.end[i]!,
			amount: priced ? { usd: usd!, unpricedTokens: 0, tokens } : { usd: 0, unpricedTokens: tokens, tokens },
			activeMs: extra.activeMs?.[i] ?? null,
			byFolderName: resolved === 'orca-path',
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

/** "agent-ledger#46" → 46. */
export const prNumber = (key: string): number => Number(key.slice(key.lastIndexOf('#') + 1))

const repoMatches = (repo: string | null, filter: RepoFilter): boolean => (filter.kind === 'all' ? true : filter.kind === 'others' ? repo === null : repo === filter.id)

/** A session belongs to the range when it starts and ends inside it, so its whole spend is the range's. */
export const sessionInRange = (s: Pick<SessionRow, 'start' | 'end'>, range: DayRange): boolean => inRange(isoDay(new Date(s.start)), range) && inRange(isoDay(new Date(s.end)), range)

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
	readonly share: number
	/** `null` while the sessions part loads. */
	readonly prs: number | null
	readonly worktrees: number | null
	readonly byFolderName: boolean
}

export interface PrRow {
	readonly key: string
	readonly number: number
	readonly info: PrInfo | null
	/** The PR's whole spend, every day, in the chosen harnesses. */
	readonly amount: Amount
	readonly sessions: number
	readonly activeMs: number | null
	readonly from: number
	readonly to: number
}

export interface WorktreeRow {
	readonly name: string
	readonly amount: Amount
	readonly sessions: number
	readonly prs: readonly number[]
}

export interface RepoDetail {
	readonly prs: readonly PrRow[]
	readonly withPr: Amount
	readonly withoutPr: Amount
	readonly worktrees: readonly WorktreeRow[]
	readonly sessions: number
}

export interface ReposView {
	readonly total: Amount
	readonly repos: readonly RepoRow[]
	/** `null` while the sessions part loads. */
	readonly coverage: Coverage | null
	readonly detail: (repo: string | null) => RepoDetail | null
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
	for (const s of inRangeRows ?? []) byRepo.set(s.repo, [...(byRepo.get(s.repo) ?? []), s])

	const totalValue = valueOf(total, unit)
	const repos: RepoRow[] = ranked.map((r) => {
		const key = r.repo.kind === 'repo' ? r.repo.id : null
		const rows = byRepo.get(key) ?? []
		return {
			repo: key,
			label: key ?? 'Others',
			amount: r,
			share: totalValue > 0 ? valueOf(r, unit) / totalValue : 0,
			prs: inRangeRows === null || key === null ? null : new Set(rows.map((s) => s.pr).filter((p) => p !== null)).size,
			worktrees: inRangeRows === null || key === null ? null : new Set(rows.map((s) => s.worktree ?? key)).size,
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
			else if (s.pr !== null) linked = add(linked, s.amount)
			else noPr = add(noPr, s.amount)
		}
		const heldTokens = linked.tokens + noPr.tokens + outside.tokens
		const share = total.tokens > 0 ? heldTokens / total.tokens : 1
		coverage = { linked, noPr, outside, held: share < 0.995 ? share : null }
	}

	const detail = (repo: string | null): RepoDetail | null => {
		if (inRangeRows === null || chosen === null) return null
		const rows = byRepo.get(repo) ?? []
		const prKeys = new Set(rows.map((s) => s.pr).filter((p): p is string => p !== null))
		const prRows: PrRow[] = [...prKeys].map((key) => {
			const all = chosen.filter((s) => s.pr === key)
			const active = all.every((s) => s.activeMs !== null) ? all.reduce((sum, s) => sum + s.activeMs!, 0) : null
			return {
				key,
				number: prNumber(key),
				info: prs?.get(key) ?? null,
				amount: all.reduce<Amount>((acc, s) => add(acc, s.amount), ZERO),
				sessions: all.length,
				activeMs: active,
				from: Math.min(...all.map((s) => s.start)),
				to: Math.max(...all.map((s) => s.end)),
			}
		})
		const worktrees = new Map<string, { amount: Amount; sessions: number; prs: Set<number> }>()
		let withPr = ZERO
		let withoutPr = ZERO
		for (const s of rows) {
			if (s.pr === null) withoutPr = add(withoutPr, s.amount)
			else withPr = add(withPr, s.amount)
			if (repo === null) continue
			// The main checkout reads as the repo's name, never its `owner/` part.
			const name = s.worktree ?? repo.slice(repo.lastIndexOf('/') + 1)
			const w = worktrees.get(name) ?? { amount: ZERO, sessions: 0, prs: new Set<number>() }
			w.amount = add(w.amount, s.amount)
			w.sessions += 1
			if (s.pr !== null) w.prs.add(prNumber(s.pr))
			worktrees.set(name, w)
		}
		return {
			prs: prRows.sort(byValue(unit)),
			withPr,
			withoutPr,
			worktrees: [...worktrees].map(([name, w]): WorktreeRow => ({ name, amount: w.amount, sessions: w.sessions, prs: [...w.prs].sort((a, b) => a - b) })).sort(byValue(unit)),
			sessions: rows.length,
		}
	}

	return { total, repos, coverage, detail }
}
