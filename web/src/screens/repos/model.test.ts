import { describe, expect, test } from 'vitest'
import type { SessionsPart } from '../../../../src/engine/snapshot.ts'
import type { IsoDay } from '@/shell/filters'
import type { ResolvedFilters, ShellSnapshot } from '@/shell/snapshot'
import { prLabel, reposView, sessionRows, type SessionRow } from './model'

const day = (d: string) => d as IsoDay
const at = (d: string, h = 12) => new Date(`${d}T${String(h).padStart(2, '0')}:00:00`).getTime()

const filters = (patch: Partial<ResolvedFilters> = {}): ResolvedFilters => ({
	range: { from: day('2026-11-01'), to: day('2026-11-27') },
	harnesses: new Set(['claude', 'codex']),
	repo: { kind: 'all' },
	unit: 'usd',
	priced: true,
	...patch,
})

const session = (patch: Partial<SessionRow> & Pick<SessionRow, 'id'>): SessionRow => ({
	harness: 'claude',
	repo: 'agent-ledger',
	worktree: null,
	pr: null,
	start: at('2026-11-10'),
	end: at('2026-11-10', 14),
	amount: { usd: 10, unpricedTokens: 0, unpricedRequests: 0, tokens: 1000 },
	activeMs: 60_000,
	byFolderName: false,
	...patch,
})

/** Core rollups that match the sessions below day by day. */
const snapshot: ShellSnapshot = {
	asOf: at('2026-11-27'),
	harnesses: [
		{ id: 'claude', label: 'Claude', subscriptions: [] },
		{ id: 'codex', label: 'Codex', subscriptions: [] },
	],
	repoDays: [
		{ day: day('2026-11-10'), harness: 'claude', repo: 'agent-ledger', usd: 30, tokens: 3000 },
		{ day: day('2026-11-12'), harness: 'claude', repo: 'website', usd: 5, tokens: 500 },
		{ day: day('2026-11-12'), harness: 'codex', repo: 'website', usd: null, tokens: 4000 },
		{ day: day('2026-11-14'), harness: 'claude', repo: null, usd: 2, tokens: 200 },
	],
}

const sessions: SessionRow[] = [
	session({ id: 'a', pr: 'agent-ledger#46', worktree: 'w2e-repos' }),
	session({ id: 'b', pr: 'agent-ledger#46', worktree: 'w2e-repos', start: at('2026-10-20'), end: at('2026-10-21'), activeMs: 120_000 }),
	session({ id: 'c', worktree: 'main-work', amount: { usd: 20, unpricedTokens: 0, unpricedRequests: 0, tokens: 2000 } }),
	session({ id: 'd', repo: 'website', start: at('2026-11-12'), end: at('2026-11-12', 13), amount: { usd: 5, unpricedTokens: 0, unpricedRequests: 0, tokens: 500 }, byFolderName: true }),
	session({ id: 'e', harness: 'codex', repo: 'website', start: at('2026-11-12'), end: at('2026-11-12', 13), amount: { usd: 0, unpricedTokens: 4000, unpricedRequests: 0, tokens: 4000 } }),
	session({ id: 'f', repo: null, start: at('2026-11-14'), end: at('2026-11-14', 13), amount: { usd: 2, unpricedTokens: 0, unpricedRequests: 0, tokens: 200 } }),
]

describe('reposView', () => {
	test('the coverage bar splits the range into linked to a PR, in a repo without one, and outside any repo', () => {
		const view = reposView(snapshot, filters(), sessions, null)
		expect(view.coverage).toEqual({
			linked: { usd: 10, unpricedTokens: 0, unpricedRequests: 0, tokens: 1000 },
			noPr: { usd: 25, unpricedTokens: 4000, unpricedRequests: 0, tokens: 6500 },
			outside: { usd: 2, unpricedTokens: 0, unpricedRequests: 0, tokens: 200 },
			held: null,
		})
	})

	test('when the sessions inside the range hold less than its tokens, the view says how much', () => {
		const cut = sessions.filter((s) => s.id !== 'c')
		expect(reposView(snapshot, filters(), cut, null).coverage?.held).toBeCloseTo(5700 / 7700)
	})

	test('repos rank by the unit with Others last, and count PRs and worktrees in the range', () => {
		const view = reposView(snapshot, filters(), sessions, null)
		expect(view.repos.map((r) => [r.label, r.amount.usd, r.prs, r.worktrees, r.byFolderName])).toEqual([
			['agent-ledger', 30, 1, 2, false],
			['website', 5, 0, 1, true],
			['Others', 2, null, null, false],
		])
		const tokens = reposView(snapshot, filters({ unit: 'tokens' }), sessions, null)
		expect(tokens.repos.map((r) => r.label)).toEqual(['website', 'agent-ledger', 'Others'])
	})

	test('while the sessions part loads, the ranking shows and nothing from sessions does', () => {
		const view = reposView(snapshot, filters(), null, null)
		expect(view.repos.map((r) => [r.label, r.prs, r.worktrees])).toEqual([
			['agent-ledger', null, null],
			['website', null, null],
			['Others', null, null],
		])
		expect(view.coverage).toBeNull()
		expect(view.detail('agent-ledger')).toBeNull()
	})

	test('a PR in the range shows its whole spend, every day, and opens from its key', () => {
		const detail = reposView(snapshot, filters(), sessions, null).detail('agent-ledger')!
		expect(detail.prs).toEqual([
			{ key: 'agent-ledger#46', label: '#46', info: null, amount: { usd: 20, unpricedTokens: 0, unpricedRequests: 0, tokens: 2000 }, sessions: 2, activeMs: 180_000, from: at('2026-10-20'), to: at('2026-11-10', 14) },
		])
		expect(detail.withPr.usd).toBe(10)
		expect(detail.withoutPr.usd).toBe(20)
		expect(detail.worktrees.map((w) => [w.name, w.amount.usd, w.sessions, w.prs])).toEqual([
			['main-work', 20, 1, []],
			['w2e-repos', 10, 1, ['#46']],
		])
	})

	test('the harness filter drops sessions, and Others alone keeps only sessions outside any repo', () => {
		const claude = reposView(snapshot, filters({ harnesses: new Set(['claude']) }), sessions, null)
		expect(claude.coverage?.noPr.unpricedTokens).toBe(0)
		const others = reposView(snapshot, filters({ repo: { kind: 'others' } }), sessions, null)
		expect(others.repos.map((r) => r.label)).toEqual(['Others'])
		expect(others.coverage).toEqual({ linked: { usd: 0, unpricedTokens: 0, unpricedRequests: 0, tokens: 0 }, noPr: { usd: 0, unpricedTokens: 0, unpricedRequests: 0, tokens: 0 }, outside: { usd: 2, unpricedTokens: 0, unpricedRequests: 0, tokens: 200 }, held: null })
	})

	test('an active time is shown only when every session of the PR has one', () => {
		const partial = sessions.map((s) => (s.id === 'b' ? { ...s, activeMs: null } : s))
		expect(reposView(snapshot, filters(), partial, null).detail('agent-ledger')!.prs[0]!.activeMs).toBeNull()
	})
})

describe('names', () => {
	test('the main checkout of owner/name counts once, as its name, in the row and in the detail', () => {
		const owned: ShellSnapshot = { ...snapshot, repoDays: [{ day: day('2026-11-10'), harness: 'claude', repo: 'me/agent-ledger', usd: 30, tokens: 3000 }] }
		const rows = [session({ id: 'x', repo: 'me/agent-ledger' }), session({ id: 'y', repo: 'me/agent-ledger', worktree: 'agent-ledger' })]
		const view = reposView(owned, filters(), rows, null)
		expect(view.repos.map((r) => [r.label, r.worktrees])).toEqual([['agent-ledger', 1]])
		expect(view.detail('me/agent-ledger')!.worktrees.map((w) => w.name)).toEqual(['agent-ledger'])
	})

	test('a PR reads as its number; a key without one reads as itself', () => {
		expect([prLabel('me/agent-ledger#46'), prLabel('agent-ledger'), prLabel('a#b')]).toEqual(['#46', 'agent-ledger', 'a#b'])
	})
})

describe('sessionRows', () => {
	const part = (extra: Record<string, unknown> = {}, dims: Record<string, unknown> = {}): SessionsPart =>
		({
			part: 'sessions',
			version: 'v',
			builtAt: 0,
			dims: { harness: ['claude'], repo: [null, 'agent-ledger'], worktree: [null, 'w1'], model: ['m'], cls: [null], pr: [null, 'agent-ledger#7'], ...dims },
			sessions: {
				id: ['s1', 's2'],
				harness: [0, 0],
				repo: [1, 0],
				worktree: [1, 0],
				start: [1, 2],
				end: [3, 4],
				threads: [1, 1],
				subagents: [0, 0],
				rebuilds: [0, 0],
				compactions: [0, 0],
				toolCalls: [0, 0],
				topModel: [0, 0],
				topClass: [0, 0],
				pr: [1, 0],
				requests: [1, 2],
				uncached: [1, 1],
				cacheRead: [2, 2],
				cacheWrite: [3, 3],
				output: [4, 4],
				usd: [1.5, 2],
				unpriced: [0, 1],
				...extra,
			},
		}) as never

	test('reads each session; a priced session keeps its dollars and counts its unpriced requests', () => {
		expect(sessionRows(part())).toEqual([
			{ id: 's1', harness: 'claude', repo: 'agent-ledger', worktree: 'w1', pr: 'agent-ledger#7', start: 1, end: 3, amount: { usd: 1.5, unpricedTokens: 0, unpricedRequests: 0, tokens: 10 }, activeMs: null, byFolderName: false },
			{ id: 's2', harness: 'claude', repo: null, worktree: null, pr: null, start: 2, end: 4, amount: { usd: 2, unpricedTokens: 0, unpricedRequests: 1, tokens: 10 }, activeMs: null, byFolderName: false },
		])
	})

	test('a session with no price at all is all unpriced tokens; known unpriced tokens are read when the part has them', () => {
		expect(sessionRows(part({ usd: [null, 2] }))[0]!.amount).toEqual({ usd: 0, unpricedTokens: 10, unpricedRequests: 0, tokens: 10 })
		expect(sessionRows(part({ unpricedTokens: [0, 4] }))[1]!.amount).toEqual({ usd: 2, unpricedTokens: 4, unpricedRequests: 0, tokens: 10 })
	})

	test('reads active time and a repo matched by folder name when the part carries them', () => {
		const rows = sessionRows(part({ activeMs: [5000, 0], repoResolution: [1, 0] }, { repoResolution: ['git', 'orca-path'] }))
		expect(rows.map((r) => [r.activeMs, r.byFolderName])).toEqual([
			[5000, true],
			[0, false],
		])
		expect(sessionRows(part({ repoResolution: ['orca-path', 'none'] })).map((r) => r.byFolderName)).toEqual([true, false])
	})
})
