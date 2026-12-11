// Server rendering of the Repos screen with the sessions and repos parts already held.
import { renderToString } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import type { IsoDay } from '@/shell/filters'
import type { ResolvedFilters, ShellSnapshot } from '@/shell/snapshot'

const sessionsPart = {
	part: 'sessions',
	version: 'v',
	builtAt: 0,
	dims: { harness: ['claude', 'codex'], repo: [null, 'owner/agent-ledger'], worktree: [null, 'w2e-repos'], folder: [null, '~/notes', '~/code/agent-ledger/w2e-repos/src'], model: ['m'], cls: [null], pr: [null, 'owner/agent-ledger#46', 'owner/agent-ledger#47'], skill: [], repoResolution: ['git'] },
	sessions: {
		id: ['s1', 's2', 's3'],
		harness: [0, 0, 1],
		repo: [1, 0, 1],
		worktree: [1, 0, 0],
		folder: [2, 1, 0],
		start: [new Date(2026, 10, 10, 12).getTime(), new Date(2026, 10, 11, 12).getTime(), new Date(2026, 10, 12, 12).getTime()],
		end: [new Date(2026, 10, 10, 13).getTime(), new Date(2026, 10, 11, 13).getTime(), new Date(2026, 10, 12, 13).getTime()],
		threads: [1, 1, 1],
		subagents: [0, 0, 0],
		rebuilds: [0, 0, 0],
		compactions: [0, 0, 0],
		toolCalls: [0, 0, 0],
		topModel: [0, 0, 0],
		topClass: [0, 0, 0],
		prs: [[1, 2], [], []],
		repoResolution: [0, 0, 0],
		activeMs: [3_600_000, 0, 0],
		classes: [[], [], []],
		skills: [[], [], []],
		unpricedTokens: [0, 0, 4000],
		requests: [1, 1, 1],
		uncached: [100, 10, 4000],
		cacheRead: [0, 0, 0],
		cacheWrite: [0, 0, 0],
		output: [0, 0, 0],
		usd: [12, 1, null],
		unpriced: [0, 0, 1],
	},
}
const reposPart = { part: 'repos', version: 'v', builtAt: 0, dims: { day: [], repo: [], worktree: [], pr: [null, 'owner/agent-ledger#46'] }, prs: [null, { repo: 'owner/agent-ledger', number: 46, state: 'merged', createdAt: null, mergedAt: null, via: 'pr_link' }], prDaily: {} }

vi.mock('@/shell/use-snapshot-part', () => ({
	useSnapshotPart: () => ({ kind: 'ready', part: reposPart }),
}))
vi.mock('@/shell/use-sessions-part', () => ({
	useSessionsPart: () => ({ kind: 'ready', part: sessionsPart }),
}))

const { ReposScreen, WorktreeList, FolderList } = await import('./repos')

const snapshot: ShellSnapshot = {
	asOf: 0,
	harnesses: [
		{ id: 'claude', label: 'Claude', subscriptions: [] },
		{ id: 'codex', label: 'Codex', subscriptions: [] },
	],
	repoDays: [
		{ day: '2026-11-10' as IsoDay, harness: 'claude', repo: 'owner/agent-ledger', usd: 12, tokens: 100 },
		{ day: '2026-11-12' as IsoDay, harness: 'codex', repo: 'owner/agent-ledger', usd: null, tokens: 4000 },
		{ day: '2026-11-11' as IsoDay, harness: 'claude', repo: null, usd: 1, tokens: 10 },
	],
}
const filters: ResolvedFilters = { range: { from: '2026-11-01' as IsoDay, to: '2026-11-27' as IsoDay }, harnesses: new Set(['claude', 'codex']), repo: { kind: 'all' }, unit: 'usd', priced: true }
const render = (f: ResolvedFilters = filters) =>
	renderToString(<ReposScreen route={{ kind: 'screen', screen: 'repos' }} filters={f} snapshot={snapshot} core={{} as never} today={'2026-11-27' as IsoDay} plan={{ kind: 'loading' }} onFilters={() => undefined} />).replaceAll('<!-- -->', '')
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

describe('Repos screen', () => {
	test('the coverage bar, then repos by spend with Others last', () => {
		const html = text(render())
		expect(html).toContain('How much is tied to a PR')
		expect(html.indexOf('agent-ledger')).toBeLessThan(html.indexOf('No repo outside any repo'))
	})

	test('a PR links to Sessions filtered to it, with its state', () => {
		const html = render()
		expect(html).toContain('href="#sessions?pr=owner%2Fagent-ledger%2346"')
		expect(text(html)).toMatch(/#46 merged 1 session 1h 0m active Nov 10 \$12\.00/)
	})

	test('a session with two PRs shows in full under each, with both named, and once in the PR total', () => {
		const t = text(render())
		expect(t).toMatch(/#46 merged 1 session .*\$12\.00 session with 2 PRs: #46 #47/)
		expect(t).toMatch(/#47 1 session .*\$12\.00 session with 2 PRs: #46 #47/)
		expect(t).toContain('$12.00 with PR')
		expect(t).toContain('A session that opened several PRs counts in full under each of them')
		expect(render()).toContain('aria-label="#47: open its sessions. session with 2 PRs: #46 #47"')
	})

	test('unpriced tokens show with the no-price mark, never as $0', () => {
		const html = render()
		expect(html).toContain('data-basis="noPrice"')
		expect(text(html)).toContain('4.00K tok')
	})

	test('No repo opens to its folders with their spend and a link to the session', () => {
		const html = render({ ...filters, repo: { kind: 'others' } })
		const t = text(html)
		expect(t).not.toContain('Others')
		expect(t).toContain('1 session in 1 folder')
		expect(t).toContain('~/notes')
		expect(html).toContain('href="#sessions/s2"')
	})

	test('a repo has the PRs, Worktrees and Folders toggle, PRs first', () => {
		const html = render()
		expect(text(html)).toMatch(/PRs Worktrees Folders/)
		expect(html).toMatch(/aria-pressed="true"[^>]*>PRs</)
	})

	const amount = (usd: number) => ({ usd, tokens: 100, unpricedTokens: 0 })
	const top = [{ id: 's9', start: new Date(2026, 10, 13, 8, 12).getTime(), amount: amount(5) }]
	const row = { sessions: 2, activeMs: 3_600_000, amount: amount(5), top }
	const list = (node: React.ReactElement) => renderToString(node).replaceAll('<!-- -->', '')

	test('a worktree row has the shape of a folder row: sessions, active time, top sessions', () => {
		const wt = list(<WorktreeList worktrees={[{ name: 'w1', prs: ['#46'], ...row }]} unit="usd" />)
		const fo = list(<FolderList folders={[{ name: '~/a', ...row }, { name: '~/b', ...row }]} unit="usd" />)
		expect(text(wt)).toContain('PR #46, 2 sessions, 1h 0m active')
		expect(text(fo)).toContain('2 sessions, 1h 0m active')
		expect(wt).toContain('href="#sessions/s9"')
	})

	test('a top session shows its start time, not only the date', () => {
		expect(text(list(<FolderList folders={[{ name: '~/a', ...row }, { name: '~/b', ...row }]} unit="usd" />))).toContain('Nov 13, 08:12')
	})

	test('a lone repo root folder reads as one line, several folders keep the row', () => {
		const lone = text(list(<FolderList folders={[{ name: 'repo root', ...row }]} unit="usd" />))
		expect(lone).toContain('All 2 sessions ran at the repo root.')
		expect(lone).not.toContain('active')
		const many = text(list(<FolderList folders={[{ name: 'repo root', ...row }, { name: 'src', ...row }]} unit="usd" />))
		expect(many).toContain('repo root')
		expect(many).not.toContain('ran at the repo root')
	})

	test('no button sits inside another', () => {
		expect(render()).not.toMatch(/<button(?:(?!<\/button>).)*<button/s)
	})
})
