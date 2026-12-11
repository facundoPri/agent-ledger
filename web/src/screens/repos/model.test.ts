import { describe, expect, test } from 'vitest'
import type { SessionsPart } from '../../../../src/engine/snapshot.ts'
import type { IsoDay } from '@/shell/filters'
import type { ResolvedFilters, ShellSnapshot } from '@/shell/snapshot'
import { folderName, prLabel, reposView, sessionRows, type SessionRow } from './model'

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
	folder: null,
	prs: [],
	start: at('2026-11-10'),
	end: at('2026-11-10', 14),
	amount: { usd: 10, unpricedTokens: 0, tokens: 1000 },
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
	session({ id: 'a', prs: ['agent-ledger#46'], worktree: 'w2e-repos' }),
	session({ id: 'b', prs: ['agent-ledger#46'], worktree: 'w2e-repos', start: at('2026-10-20'), end: at('2026-10-21'), activeMs: 120_000 }),
	session({ id: 'c', worktree: 'main-work', amount: { usd: 20, unpricedTokens: 0, tokens: 2000 } }),
	session({ id: 'd', repo: 'website', start: at('2026-11-12'), end: at('2026-11-12', 13), amount: { usd: 5, unpricedTokens: 0, tokens: 500 }, byFolderName: true }),
	session({ id: 'e', harness: 'codex', repo: 'website', start: at('2026-11-12'), end: at('2026-11-12', 13), amount: { usd: 0, unpricedTokens: 4000, tokens: 4000 } }),
	session({ id: 'f', repo: null, start: at('2026-11-14'), end: at('2026-11-14', 13), amount: { usd: 2, unpricedTokens: 0, tokens: 200 } }),
]

describe('reposView', () => {
	test('the coverage bar splits the range into linked to a PR, in a repo without one, and outside any repo', () => {
		const view = reposView(snapshot, filters(), sessions, null)
		expect(view.coverage).toEqual({
			linked: { usd: 10, unpricedTokens: 0, tokens: 1000 },
			noPr: { usd: 25, unpricedTokens: 4000, tokens: 6500 },
			outside: { usd: 2, unpricedTokens: 0, tokens: 200 },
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
			['No repo', 2, null, null, false],
		])
		const codexOnly = reposView(snapshot, filters({ harnesses: new Set(['codex']) }), sessions, null)
		expect(codexOnly.repos.map((r) => [r.label, r.share])).toEqual([['website', null]])
		const tokens = reposView(snapshot, filters({ unit: 'tokens' }), sessions, null)
		expect(tokens.repos.map((r) => r.label)).toEqual(['website', 'agent-ledger', 'No repo'])
	})

	test('while the sessions part loads, the ranking shows and nothing from sessions does', () => {
		const view = reposView(snapshot, filters(), null, null)
		expect(view.repos.map((r) => [r.label, r.prs, r.worktrees])).toEqual([
			['agent-ledger', null, null],
			['website', null, null],
			['No repo', null, null],
		])
		expect(view.coverage).toBeNull()
		expect(view.detail('agent-ledger')).toBeNull()
	})

	test('a PR in the range shows its whole spend, every day, and opens from its key', () => {
		const detail = reposView(snapshot, filters(), sessions, null).detail('agent-ledger')!
		expect(detail.prs).toEqual([
			{ key: 'agent-ledger#46', label: '#46', info: null, amount: { usd: 20, unpricedTokens: 0, tokens: 2000 }, sessions: 2, activeMs: 180_000, from: at('2026-10-20'), to: at('2026-11-10', 14), shared: [] },
		])
		expect(detail.withPr.usd).toBe(10)
		expect(detail.withoutPr.usd).toBe(20)
		expect(detail.worktrees.map((w) => [w.name, w.amount.usd, w.sessions, w.prs])).toEqual([
			['main-work', 20, 1, []],
			['w2e-repos', 10, 1, ['#46']],
		])
		expect(detail.list.map((s) => s.amount.usd)).toEqual([20, 10])
	})

	test('a session that opened three PRs shows in full under each, names its PRs, and counts once in the totals', () => {
		const rows = [
			session({ id: 'multi', prs: ['agent-ledger#64', 'agent-ledger#65', 'agent-ledger#66'], worktree: 'w', amount: { usd: 50, unpricedTokens: 0, tokens: 5000 } }),
			session({ id: 'one', prs: ['agent-ledger#64'], worktree: 'w', amount: { usd: 5, unpricedTokens: 0, tokens: 500 } }),
			session({ id: 'single', prs: ['agent-ledger#70'], worktree: 'v', amount: { usd: 7, unpricedTokens: 0, tokens: 700 } }),
		]
		const view = reposView(snapshot, filters(), rows, null)
		const detail = view.detail('agent-ledger')!
		expect(detail.prs.map((p) => [p.label, p.amount.usd, p.sessions, p.shared])).toEqual([
			['#64', 55, 2, [{ prs: ['#64', '#65', '#66'], sessions: 1 }]],
			['#65', 50, 1, [{ prs: ['#64', '#65', '#66'], sessions: 1 }]],
			['#66', 50, 1, [{ prs: ['#64', '#65', '#66'], sessions: 1 }]],
			['#70', 7, 1, []],
		])
		expect(detail.withPr.usd, 'the PR total counts the session once').toBe(62)
		expect(view.coverage?.linked.usd).toBe(62)
		expect(view.repos.find((r) => r.repo === 'agent-ledger')?.prs).toBe(4)
		expect(detail.worktrees.find((w) => w.name === 'w')?.prs).toEqual(['#64', '#65', '#66'])
	})

	test('a PR of another repo keeps its repo name, and two sessions with the same PRs make one note', () => {
		const rows = [
			session({ id: 'x', prs: ['agent-ledger#5', 'owner/website#9'] }),
			session({ id: 'y', prs: ['agent-ledger#5', 'owner/website#9'] }),
		]
		const detail = reposView(snapshot, filters(), rows, null).detail('agent-ledger')!
		expect(detail.prs.map((p) => [p.label, p.sessions, p.shared])).toEqual([
			['#5', 2, [{ prs: ['#5', 'website#9'], sessions: 2 }]],
			['website#9', 2, [{ prs: ['#5', 'website#9'], sessions: 2 }]],
		])
	})

	test('the harness filter drops sessions, and Others alone keeps only sessions outside any repo', () => {
		const claude = reposView(snapshot, filters({ harnesses: new Set(['claude']) }), sessions, null)
		expect(claude.coverage?.noPr.unpricedTokens).toBe(0)
		const others = reposView(snapshot, filters({ repo: { kind: 'others' } }), sessions, null)
		expect(others.repos.map((r) => r.label)).toEqual(['No repo'])
		expect(others.coverage).toEqual({ linked: { usd: 0, unpricedTokens: 0, tokens: 0 }, noPr: { usd: 0, unpricedTokens: 0, tokens: 0 }, outside: { usd: 2, unpricedTokens: 0, tokens: 200 }, held: null })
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
	const part = (extra: Record<string, unknown> = {}): SessionsPart =>
		({
			part: 'sessions',
			version: 'v',
			builtAt: 0,
			dims: { harness: ['claude'], repo: [null, 'agent-ledger'], worktree: [null, 'w1'], folder: [null, '~/code/a'], model: ['m'], cls: [null], skill: [], pr: [null, 'agent-ledger#7'], repoResolution: ['git', 'orca-path'] },
			sessions: {
				id: ['s1', 's2', 's3'],
				harness: [0, 0, 0],
				repo: [1, 0, 0],
				worktree: [1, 0, 0],
				folder: [1, 0, 0],
				repoResolution: [1, 0, 0],
				start: [1, 2, 3],
				end: [3, 4, 5],
				activeMs: [5000, 0, 0],
				threads: [1, 1, 1],
				subagents: [0, 0, 0],
				rebuilds: [0, 0, 0],
				compactions: [0, 0, 0],
				toolCalls: [0, 0, 0],
				topModel: [0, 0, 0],
				topClass: [0, 0, 0],
				classes: [[], [], []],
				skills: [[], [], []],
				prs: [[1], [], []],
				requests: [1, 2, 1],
				uncached: [1, 1, 1],
				cacheRead: [2, 2, 2],
				cacheWrite: [3, 3, 3],
				output: [4, 4, 4],
				usd: [1.5, 2, null],
				unpriced: [0, 1, 1],
				unpricedTokens: [0, 4, 10],
				...extra,
			},
		}) as never

	test('reads each session: priced dollars, tokens without a price, active time, a repo matched by folder name', () => {
		expect(sessionRows(part())).toEqual([
			{ id: 's1', harness: 'claude', repo: 'agent-ledger', worktree: 'w1', folder: '~/code/a', prs: ['agent-ledger#7'], start: 1, end: 3, amount: { usd: 1.5, unpricedTokens: 0, tokens: 10 }, activeMs: 5000, byFolderName: true },
			{ id: 's2', harness: 'claude', repo: null, worktree: null, folder: null, prs: [], start: 2, end: 4, amount: { usd: 2, unpricedTokens: 4, tokens: 10 }, activeMs: 0, byFolderName: false },
			{ id: 's3', harness: 'claude', repo: null, worktree: null, folder: null, prs: [], start: 3, end: 5, amount: { usd: 0, unpricedTokens: 10, tokens: 10 }, activeMs: 0, byFolderName: false },
		])
	})
})

describe('folders', () => {
	const ran = (id: string, repo: string | null, folder: string | null, usd: number, worktree: string | null = null) =>
		session({ id, repo, folder, worktree, amount: { usd, unpricedTokens: 0, tokens: usd * 100 } })

	test('inside a repo a folder reads from the worktree root, else from the repo root', () => {
		expect(folderName({ folder: '~/code/ledger/w2e-repos/src/engine', worktree: 'w2e-repos' }, 'owner/ledger')).toBe('src/engine')
		expect(folderName({ folder: '~/code/ledger/web', worktree: null }, 'owner/ledger')).toBe('web')
		expect(folderName({ folder: '~/code/ledger', worktree: null }, 'owner/ledger')).toBe('repo root')
		expect(folderName({ folder: '~/elsewhere', worktree: 'w' }, 'owner/ledger')).toBe('~/elsewhere')
	})

	test('No repo groups by the whole folder, and a session without one is an unknown folder', () => {
		const rows = [ran('a', null, '~/notes', 1), ran('b', null, '~/notes', 3), ran('c', null, '~/tmp/x', 2), ran('d', null, null, 0.5)]
		const snap: ShellSnapshot = { ...snapshot, repoDays: [{ day: day('2026-11-10'), harness: 'claude', repo: null, usd: 6.5, tokens: 650 }] }
		const folders = reposView(snap, filters(), rows, null).detail(null)!.folders
		expect(folders.map((f) => [f.name, f.sessions, f.amount.usd])).toEqual([
			['~/notes', 2, 4],
			['~/tmp/x', 1, 2],
			['unknown folder', 1, 0.5],
		])
		expect(folders[0]!.top.map((s) => s.id)).toEqual(['b', 'a'])
	})

	test('a repo merges the same folder of its worktrees', () => {
		const rows = [ran('a', 'agent-ledger', '~/code/agent-ledger/w1/src', 1, 'w1'), ran('b', 'agent-ledger', '~/code/agent-ledger/w2/src', 2, 'w2')]
		const folders = reposView(snapshot, filters(), rows, null).detail('agent-ledger')!.folders
		expect(folders).toHaveLength(1)
		expect(folders[0]).toMatchObject({ name: 'src', sessions: 2 })
	})
})
