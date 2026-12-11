import { describe, expect, test, vi } from 'vitest'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import type { SessionsPart, SkillsPart } from '../../../../src/engine/snapshot.ts'
import type { SessionRequestInput, SessionResponse } from '../../../../src/plugin/protocol.ts'
import type { PanelHost } from '@/orca'
import type { IsoDay } from '@/shell/filters'
// The real host opens an EventSource at import; the watcher gets its host passed in.
vi.mock('@/orca', () => ({ host: {} }))

import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { columnMarks, ContextChart, contextColumns } from './context-chart'
import { addedBySource, busyStretches, hitRate, firstRebuild, modelRoles, modelSwitches, skillUses, subagentRows, threadViews, timelineMarks, toolsByTime, toolsByTokens } from './detail-model'
import { decodeSessions, facetOptions, filterSessions, histogramCeiling, rankSessions, sessionLabel, skillRows, sortSessions, topRan, type SessionRow } from './list-model'
import { watchSession, type AnswerState } from './use-session'

const at = (day: string, hour = 12) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00`).getTime()
const filters = (from: string | null, to: string, harnesses = ['claude', 'codex']) => ({ range: { from: from as IsoDay | null, to: to as IsoDay }, harnesses: new Set(harnesses), repo: { kind: 'all' } as const })

function row(partial: Partial<SessionRow> & Pick<SessionRow, 'id'>): SessionRow {
	return { harness: 'claude', repo: 'owner/app', worktree: null, folder: null, start: at('2026-11-10'), end: at('2026-11-10', 14), activeMs: 60_000, subagents: 0, requests: 1, tokens: 1_000, cacheShare: null, usd: 1, unpriced: 0, unpricedTokens: 0, rebuilds: 0, topModel: 'claude-opus-5-5', topClass: null, classes: [], skills: [], prs: [], ...partial }
}

describe('session list', () => {
	test('decodes the sessions part, classes and skills included', () => {
		const part = {
			part: 'sessions',
			version: 'v',
			builtAt: 0,
			dims: { harness: ['claude'], repo: ['owner/app', null], worktree: ['wt', null], folder: ['~/code/app', null], model: ['m'], cls: [null, 'git'], pr: [null, 'owner/app#4'], skill: ['tdd'], repoResolution: ['git'] },
			sessions: { id: ['a'], harness: [0], repo: [0], worktree: [0], folder: [0], start: [1], end: [2], threads: [1], subagents: [2], rebuilds: [0], compactions: [0], toolCalls: [3], topModel: [0], topClass: [1], prs: [[1]], repoResolution: [0], activeMs: [500], classes: [[1]], skills: [[0]], requests: [4], uncached: [1], cacheRead: [2], cacheWrite: [3], output: [4], usd: [null], unpriced: [4], unpricedTokens: [10] },
		} as unknown as SessionsPart
		expect(decodeSessions(part)[0]).toMatchObject({ id: 'a', repo: 'owner/app', worktree: 'wt', folder: '~/code/app', tokens: 10, cacheShare: 2 / 6, usd: null, topClass: 'git', classes: ['git'], skills: ['tdd'], prs: ['owner/app#4'], activeMs: 500 })
	})

	test('a session is in a range when any of its days is; harness and PR filter', () => {
		const rows = [row({ id: 'in' }), row({ id: 'spans-in', start: at('2026-10-30'), end: at('2026-11-01', 2) }), row({ id: 'before', start: at('2026-10-20'), end: at('2026-10-21') }), row({ id: 'codex', harness: 'codex' }), row({ id: 'pr', prs: ['owner/app#9'], start: at('2026-01-01'), end: at('2026-01-01') })]
		expect(filterSessions(rows, filters('2026-11-01', '2026-11-30', ['claude'])).map((r) => r.id)).toEqual(['in', 'spans-in'])
		expect(filterSessions(rows, filters('2026-11-01', '2026-11-30'), { pr: 'OWNER/app#9' }).map((r) => r.id), 'a PR keeps its sessions whatever the range').toEqual(['pr'])
		const multi = [row({ id: 'm', prs: ['owner/app#64', 'owner/app#65'] }), row({ id: 'n', prs: ['owner/app#65'] })]
		expect(filterSessions(multi, filters('2026-11-01', '2026-11-30'), { pr: 'owner/app#65' }).map((r) => r.id), 'a session with several PRs lists under each').toEqual(['m', 'n'])
		expect(facetOptions(multi, filters('2026-11-01', '2026-11-30'), {}, 'pr').map((o) => [o.value, o.count])).toEqual([['owner/app#65', 2], ['owner/app#64', 1]])
	})

	test('filters narrow inside the range, and a search reads name, repo, worktree, PR and folder', () => {
		const rows = [
			row({ id: 'a', worktree: 'fix-1', prs: ['owner/app#1'], topModel: 'claude-opus-5-5', folder: '~/code/app' }),
			row({ id: 'b', worktree: 'fix-1', topModel: 'claude-sonnet-5', folder: '~/code/app' }),
			row({ id: 'c', repo: null, folder: '~/notes', topModel: 'claude-sonnet-5' }),
			row({ id: 'old', worktree: 'fix-1', start: at('2026-01-01'), end: at('2026-01-01') }),
		]
		const f = filters('2026-11-01', '2026-11-30')
		const ids = (q: Parameters<typeof filterSessions>[2]) => filterSessions(rows, f, q).map((r) => r.id)
		expect(ids({ wt: 'fix-1' })).toEqual(['a', 'b'])
		expect(ids({ model: 'claude-sonnet-5' })).toEqual(['b', 'c'])
		expect(ids({ folder: '~/notes' })).toEqual(['c'])
		expect(ids({ wt: 'fix-1', model: 'claude-sonnet-5' })).toEqual(['b'])
		expect(ids({ q: '  NOTES ' }), 'the folder titles a session with no repo, so it is searched').toEqual(['c'])
		expect(ids({ q: '#1' })).toEqual(['a'])
		expect(filterSessions([row({ id: 'z', repo: null, folder: '~/Café' })], f, { q: 'cafe' }).map((r) => r.id), 'accents fold').toEqual(['z'])
		expect(ids({ q: 'owner/app' })).toEqual(['a', 'b'])
		expect(ids({ q: 'nothing like this' })).toEqual([])
		expect(filterSessions(rows, f, { pr: 'owner/app#1', model: 'claude-sonnet-5' })).toEqual([])
	})

	test('a picker lists what the other filters leave, with counts, and keeps the chosen value', () => {
		const rows = [row({ id: 'a', worktree: 'x', topModel: 'claude-opus-5-5' }), row({ id: 'b', worktree: 'x', topModel: 'claude-sonnet-5' }), row({ id: 'c', worktree: 'y', topModel: 'claude-sonnet-5' })]
		const f = filters('2026-11-01', '2026-11-30')
		expect(facetOptions(rows, f, {}, 'wt')).toEqual([{ value: 'x', label: 'x', count: 2 }, { value: 'y', label: 'y', count: 1 }])
		expect(facetOptions(rows, f, { wt: 'x' }, 'wt').map((o) => [o.value, o.count]), 'its own filter does not narrow it').toEqual([['x', 2], ['y', 1]])
		expect(facetOptions(rows, f, { wt: 'y' }, 'model').map((o) => [o.label, o.count])).toEqual([['sonnet-5', 1]])
		expect(facetOptions(rows, f, { wt: 'x', model: 'claude-haiku' }, 'model').map((o) => [o.value, o.count])).toContainEqual(['claude-haiku', 0])
		expect(facetOptions(rows, f, {}, 'folder')).toEqual([])
	})

	test('the chosen PR counts what the list shows, from any range', () => {
		const rows = [row({ id: 'in', prs: ['o/a#1'] }), row({ id: 'old', prs: ['o/a#1'], start: at('2026-01-01'), end: at('2026-01-01') }), row({ id: 'other', prs: ['o/a#2'] })]
		const f = filters('2026-11-01', '2026-11-30')
		const options = facetOptions(rows, f, { pr: 'o/a#1' }, 'pr')
		expect(options.find((o) => o.value === 'o/a#1')?.count).toBe(filterSessions(rows, f, { pr: 'o/a#1' }).length)
		expect(options.find((o) => o.value === 'o/a#1')?.count).toBe(2)
	})

	test('in $, a session with no price ranks after every priced one, never as $0', () => {
		const rows = [row({ id: 'cheap', usd: 0.5 }), row({ id: 'codex', usd: null, tokens: 9e9 }), row({ id: 'dear', usd: 9 })]
		expect(rankSessions(rows, 'usd').map((r) => r.id)).toEqual(['dear', 'cheap', 'codex'])
		expect(rankSessions(rows, 'tokens')[0]!.id).toBe('codex')
	})

	test('what the top 10 ran: a process needs 2 of 10, and the rest gives a share', () => {
		const ranked = Array.from({ length: 14 }, (_, i) => row({ id: `s${i}`, classes: i < 3 ? ['browser'] : i === 3 ? ['curl'] : i >= 10 && i < 12 ? ['browser'] : [], subagents: i % 2 }))
		const out = topRan(ranked)
		expect(out.map((r) => r.process.label)).toEqual(['subagents', 'browser'])
		expect(out[1]!.top.filter(Boolean)).toHaveLength(3)
		expect(out[1]!.restShare).toBe(0.5)
	})

	test('title: the worktree then the PR, else the repo, else No repo; never Others', () => {
		expect(sessionLabel({ repo: 'owner/app', worktree: 'fix-1', prs: ['owner/app#161'] })).toBe('fix-1 · #161')
		expect(sessionLabel({ repo: 'owner/app', worktree: 'fix-1', prs: ['owner/app#64', 'owner/app#65'] })).toBe('fix-1 · #64 +1 PR')
		expect(sessionLabel({ repo: 'owner/app', worktree: 'fix-1', prs: [] })).toBe('fix-1')
		expect(sessionLabel({ repo: 'owner/app', worktree: null, prs: [] })).toBe('app')
		expect(sessionLabel({ repo: null, worktree: null, prs: [] })).toBe('No repo')
		expect(sessionLabel({ repo: null, worktree: null, folder: '~/notes', prs: [] })).toBe('~/notes')
		expect(sessionLabel({ repo: 'owner/app', worktree: null, folder: '~/code/app', prs: [] }), 'a repo names a session before its folder').toBe('app')
	})

	test('cache share is the detail Hit rate, null with no prompt', () => {
		const part = (u: number, r: number, w: number) => ({ dims: { harness: ['claude'], repo: [null], worktree: [null], folder: [null], model: ['m'], cls: [null], pr: [null], skill: [], repoResolution: ['git'] }, sessions: { id: ['a'], harness: [0], repo: [0], worktree: [0], folder: [0], start: [1], end: [2], threads: [1], subagents: [0], rebuilds: [0], compactions: [0], toolCalls: [0], topModel: [0], topClass: [0], prs: [[]], repoResolution: [0], activeMs: [0], classes: [[]], skills: [[]], requests: [1], uncached: [u], cacheRead: [r], cacheWrite: [w], output: [9], usd: [1], unpriced: [0], unpricedTokens: [0] } }) as unknown as SessionsPart
		const totals = (u: number, r: number, w: number) => ({ uncached: u, cacheRead: r, cacheWrite: w }) as Parameters<typeof hitRate>[0]
		for (const [u, r, w] of [[1, 2, 3], [0, 0, 0], [5, 0, 0], [0, 7, 0]] as const) expect(decodeSessions(part(u, r, w))[0]!.cacheShare).toBe(hitRate(totals(u, r, w)))
	})

	test('active sort is stable on ties', () => {
		const ranked = [row({ id: 'a', activeMs: 0 }), row({ id: 'b', activeMs: 0 }), row({ id: 'c', activeMs: 5 })]
		expect(sortSessions(ranked, 'active').map((r) => r.id)).toEqual(['c', 'a', 'b'])
	})

	test('sorts reorder a spend ranking: newest first, longest active first', () => {
		const ranked = [row({ id: 'dear', start: 1, activeMs: 5 }), row({ id: 'new', start: 9, activeMs: 1 }), row({ id: 'long', start: 4, activeMs: 50 })]
		expect(sortSessions(ranked, 'spend').map((r) => r.id)).toEqual(['dear', 'new', 'long'])
		expect(sortSessions(ranked, 'newest').map((r) => r.id)).toEqual(['new', 'long', 'dear'])
		expect(sortSessions(ranked, 'active').map((r) => r.id)).toEqual(['long', 'dear', 'new'])
	})

	test('skills: runs and ceilings in the filter, sessions from the rows', () => {
		const part = {
			dims: { day: ['2026-11-10', '2026-10-01'], harness: ['claude'], repo: ['owner/app'], skill: ['tdd', 'old'] },
			skillDaily: { day: [0, 1], harness: [0, 0], repo: [0, 0], skill: [0, 1], invocations: [3, 1], runs: [3, 1], activeMs: [0, 0], hist: [[5, 2, 9, 1], [1, 1]] },
		} as unknown as SkillsPart
		const out = skillRows(part, filters('2026-11-01', '2026-11-30'), [row({ id: 'a', skills: ['tdd'] })])
		expect(out).toEqual([{ skill: 'tdd', runs: 3, sessions: 1, p50: 32 * 2 ** 5, p90: 32 * 2 ** 9 }])
		expect(histogramCeiling([], 0.5)).toBeNull()
	})
})

function detail(): SessionDetail {
	const rows = {
		id: ['r0', 'r1', 'r2', 's0'],
		n: [1, 1, 1, 1],
		thread: [0, 0, 0, 1],
		at: [1_000, 2_000, 3_000, 1_500],
		timeBasis: [0, 0, 0, 0],
		gapMs: [null, 1_000, 1_000, null],
		model: [0, 0, 1, 0],
		effort: [0, 0, 0, 0],
		uncached: [10, 10, 10, 10],
		cacheRead: [0, 100, 0, 0],
		cacheWrite: [100, 0, 120, 50],
		output: [5, 5, 5, 5],
		maxPrompt: [110, 110, 130, 60],
		freshOfLargest: [110, 10, 130, 60],
		usd: [1, 0.1, 1.2, 0.5],
		compactions: [0, 0, 0, 0],
		breakCause: [-1, -1, 0, -1],
		breakId: [null, null, 'r2', null],
		breakKind: [null, null, 'full', null],
		lostTokens: [null, null, 100, null],
		wasteUsd: [null, null, 0.4, null],
		confidence: [null, null, 'high', null],
		added: { base: [0, 0, 0, 0], user: [5, 0, 0, 0], tool_result: [0, 50, 0, 0], skill_body: [0, 0, 0, 0], skill_catalog: [0, 0, 0, 0], injected: [0, 0, 0, 0], compaction_summary: [0, 0, 0, 0] },
		carryRate: [3, 2, null, 0],
	}
	return {
		kind: 'session',
		version: 'v',
		id: 's',
		harness: 'claude',
		threads: [
			{ id: 'main', label: 'main', role: 'main', harness: 'claude', requests: 3, rebuilds: 1, compactions: 0, usd: 2.3, unpriced: 0, spawn: null },
			{ id: 'sub', label: 'Explore', role: 'subagent', harness: 'claude', requests: 1, rebuilds: 0, compactions: 0, usd: 0.5, unpriced: 0, spawn: { inputTokens: 180, resultTokens: 12_400, background: false } },
		],
		totals: { requests: 4, uncached: 40, cacheRead: 100, cacheWrite: 270, output: 20, usd: 2.8, unpriced: 0, compactions: 0, breaks: { rebuilds: 1, afterIdle: { count: 1, usd: 0.4 }, afterCompaction: { count: 0, usd: null }, modelSwitch: { count: 0, usd: null }, prefixChange: { count: 0, usd: null }, unexplained: { count: 0, usd: null } }, breakAnalysis: true, time: { activeMs: 1, modelMs: 1, toolMs: 0, waitMs: 0, idleMs: 0 } },
		requests: { total: 4, groupSize: 1, merged: false, dims: { thread: ['main', 'sub'], model: ['opus', 'sonnet'], effort: ['high'], cause: ['ttl_expiry'] }, timeBases: ['own', 'interpolated', 'none'], rows },
		spans: {
			bucketMs: 1_000,
			toolCalls: 4,
			marks: 3,
			dims: { thread: ['main', 'sub'], cls: ['git', 'browser'], family: ['shell', 'mcp'] },
			rows: { thread: [0, 0, 1], cls: [0, 1, 1], start: [1_100, 1_200, 1_600], end: [1_200, 1_900, 1_700], n: [1, 2, 1], ms: [100, 600, 100], errors: [0, 1, 0], slowest: ['t1', 't3', 't4'], slowestMs: [100, 500, 100], resultTokens: [50, 9_000, 200], inputTokens: [10, 100, 0], inputUnknown: [0, 0, 1], largest: ['t1', 't2', 't4'], largestTokens: [50, 8_000, 200] },
		},
		activity: { dims: { thread: ['main', 'sub'] }, rows: { thread: [1], state: ['model'], start: [1_400], end: [1_800], ms: [400] } },
		skills: { dims: { thread: ['main', 'sub'], skill: [] }, rows: { thread: [], skill: [], start: [], end: [], requests: [] } },
	} as SessionDetail
}

describe('session detail', () => {
	test('tools by tokens: per class, largest result first; input unknown is not zero', () => {
		const d = detail()
		expect(toolsByTokens(d).map((t) => [t.cls, t.calls, t.tokensOut, t.tokensIn, t.inputUnknown])).toEqual([
			['browser', 3, 9_200, 100, 1],
			['git', 1, 50, 10, 0],
		])
		expect(toolsByTokens(d)[0]!.largest[0]).toEqual({ span: 't2', tokens: 8_000, n: 2, start: 1_200 })
		const none = { ...d, spans: { ...d.spans, rows: { ...d.spans.rows, inputUnknown: [1, 2, 1] } } } as SessionDetail
		expect(toolsByTokens(d)[0]!.inputUnknown).toBe(1)
		expect(toolsByTokens(none).map((t) => t.tokensIn)).toEqual([null, null])
	})

	test('tools by time: per class, slowest marks first; subagents with model, time and tools', () => {
		const d = detail()
		expect(toolsByTime(d).map((t) => [t.cls, t.ms, t.calls, t.errors])).toEqual([
			['browser', 700, 3, 1],
			['git', 100, 1, 0],
		])
		expect(toolsByTime(d)[0]!.slowest[0]).toEqual({ span: 't3', ms: 500, n: 2, start: 1_200 })
		const views = threadViews(d)
		expect(subagentRows(d, views)).toEqual([{ id: 'sub', type: 'Explore', model: 'opus', effort: 'high', ms: 400, start: 1_400, end: 1_800, tools: 1, usd: 0.5, unpriced: 0, tokens: 65 }])
		expect(modelSwitches(d, views[0]!.rows)).toEqual([{ row: 2, from: 'opus', to: 'sonnet' }])
	})

	test('tools of one thread; skills by runs, per thread and in a stretch', () => {
		const d = detail()
		expect(toolsByTime(d, null, 'sub').map((t) => [t.cls, t.calls])).toEqual([['browser', 1]])
		const k = { ...d, skills: { dims: { thread: ['main', 'sub'], skill: ['tdd', 'review'] }, rows: { thread: [0, 0, 1], skill: [0, 1, 0], start: [1_000, 1_500, 1_600], end: [1_100, 1_550, 1_700], requests: [2, 4, 3] } } } as SessionDetail
		expect(skillUses(k).map((r) => [r.skill, r.runs, r.requests, r.longestMs])).toEqual([
			['tdd', 2, 5, 100],
			['review', 1, 4, 50],
		])
		expect(skillUses(k, null, 'sub').map((r) => [r.skill, r.runs])).toEqual([['tdd', 1]])
		expect(skillUses(k, { start: 1_520, end: 1_580 }).map((r) => r.skill)).toEqual(['review'])
	})

	test('what entered the context: dollars of carrying it, rows without a price kept apart, sorted by the unit', () => {
		const d = detail()
		const all = [0, 1, 2, 3]
		expect(addedBySource(d, all, 'usd').map((a) => [a.kind, a.tokens, a.usd, a.unpriced])).toEqual([
			['tool_result', 50, 100e-6, 0],
			['user', 5, 15e-6, 0],
		])
		const d2 = { ...d, requests: { ...d.requests, rows: { ...d.requests.rows, carryRate: [null, null, null, 0] } } } as SessionDetail
		expect(addedBySource(d2, all, 'usd').map((a) => [a.kind, a.usd, a.unpriced, a.unpricedTokens])).toEqual([
			['tool_result', null, 1, 50],
			['user', null, 1, 5],
		])
	})

	test('models by role keep unpriced requests apart and sort by the unit', () => {
		const d = detail()
		const r = d.requests.rows as { usd: (number | null)[] }
		r.usd[1] = null
		const rows = modelRoles(d)
		expect(rows.map((m) => [m.model, m.role, m.requests, m.usd, m.unpriced, m.unpricedTokens])).toEqual([
			['sonnet', 'main', 1, 1.2, 0, 0],
			['opus', 'main', 2, 1, 1, 115],
			['opus', 'subagent', 1, 0.5, 0, 0],
		])
		expect(modelRoles(d, 'tokens').map((m) => m.tokens)).toEqual([230, 135, 65])
	})

	test('a thread busy twice with a long idle between draws as two stretches', () => {
		const d = detail()
		;(d as { activity: SessionDetail['activity'] }).activity = { dims: { thread: ['main', 'sub'] }, rows: { thread: [1, 1, 1], state: ['model', 'model', 'model'], start: [1_000, 2_500, 10_000_000], end: [2_000, 3_000, 10_001_000], ms: [1_000, 500, 1_000] } }
		const stretches = busyStretches(d, 180_000)
		// Its tool call at 1.6 s falls inside the first stretch.
		expect(stretches.get('sub')).toEqual([
			{ start: 1_000, end: 3_000 },
			{ start: 10_000_000, end: 10_001_000 },
		])
		expect(stretches.get('main')).toEqual([{ start: 1_100, end: 1_900 }])
	})

	test('the first rebuild opens the request it happened on, the earliest over every thread', () => {
		const d = detail()
		const r = d.requests.rows as { breakCause: number[]; breakId: (string | null)[] }
		expect(firstRebuild(d)).toBe('r2')
		r.breakId[2] = 'r2-inner'
		r.breakCause[3] = 0
		r.breakId[3] = 's0'
		// The subagent's rebuild at 1.5 s comes before the main thread's at 3 s.
		expect(firstRebuild(d)).toBe('s0')
	})

	test('timeline marks: rebuilds and compactions of main threads, model switches of the main thread', () => {
		const d = detail()
		const r = d.requests.rows as { compactions: number[]; breakCause: number[] }
		r.compactions[1] = 1
		// A subagent's rebuild stays in its own thread's chart, off the Timeline's lanes.
		r.breakCause[3] = 0
		expect(timelineMarks(d, threadViews(d))).toEqual([
			{ kind: 'compaction', at: 2_000, row: 1 },
			{ kind: 'rebuild', at: 3_000, row: 2 },
			{ kind: 'model', at: 3_000, row: 2 },
		])
		const noBreaks = { ...d, totals: { ...d.totals, breakAnalysis: false } } as SessionDetail
		expect(timelineMarks(noBreaks, threadViews(noBreaks)).map((m) => m.kind)).toEqual(['compaction', 'model'])
	})

	test('context chart: marks stack over their column, a rebuild column is amber, and a zoomed chart keeps the switch on its first request', () => {
		const d = detail()
		;(d.requests.rows as { compactions: number[] }).compactions[1] = 1
		const rows = threadViews(d)[0]!.rows
		expect(contextColumns(d, rows, 10).map(columnMarks)).toEqual([[], ['compaction'], ['rebuild', 'model']])
		// Zoomed to its last request alone, the row before still tells the model switch.
		expect(contextColumns(d, rows.slice(2), 10, rows[1]!).map(columnMarks)).toEqual([['rebuild', 'model']])
		let legend: string[] = []
		const draw = (shown: readonly number[], before: number | null = null) =>
			renderToString(
				createElement(ContextChart, { detail: d, rows: shown, before, onOpen: () => {}, selection: null, onSelect: () => {}, width: 300, legend: (marks) => ((legend = [...marks].sort()), null) }),
			)
		const all = draw(rows)
		expect([...all.matchAll(/data-mark="(\w+)"/g)].map((m) => m[1])).toEqual(['compaction', 'rebuild', 'model'])
		expect(all).toMatch(/<rect[^>]*fill="var\(--chart-warn\)"/)
		expect(legend).toEqual(['compaction', 'model', 'rebuild'])
		const zoomed = draw(rows.slice(0, 2))
		expect(zoomed).toContain('2 rows')
		expect(zoomed).not.toMatch(/<rect[^>]*fill="var\(--chart-warn\)"/)
		expect(legend).toEqual(['compaction'])
	})

	test('context columns: one per request, or merged columns that keep the break and the largest prompt', () => {
		const d = detail()
		const rows = threadViews(d)[0]!.rows
		const one = contextColumns(d, rows, 10)
		expect(one.map((c) => [c.prompt, c.fresh, c.rebuild, c.modelChange])).toEqual([
			[110, 110, false, false],
			[110, 10, false, false],
			[130, 130, true, true],
		])
		const merged = contextColumns(d, rows, 1)
		expect(merged).toHaveLength(1)
		expect(merged[0]).toMatchObject({ row: 2, rebuild: true, rows: [0, 1, 2] })
		// A merged request row draws what its largest prompt did not read from cache, not the row's sum.
		;(d.requests.rows as { freshOfLargest: number[] }).freshOfLargest[0] = 30
		expect(contextColumns(d, rows, 10)[0]).toMatchObject({ prompt: 110, fresh: 30 })
	})
})

function fakeHost() {
	const pending: { input: SessionRequestInput; resolve: (answer: SessionResponse) => void }[] = []
	const handlers = new Set<() => void>()
	const source: Pick<PanelHost, 'request' | 'on'> = {
		request: ((_name: string, input: SessionRequestInput) => new Promise((resolve) => pending.push({ input, resolve }))) as never,
		on: (_event, handler) => {
			handlers.add(handler as () => void)
			return { dispose: () => handlers.delete(handler as () => void) }
		},
	}
	return { source, pending, changed: () => handlers.forEach((h) => h()) }
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('watchSession', () => {
	test('a reply older than the last ask is dropped; an error after an answer keeps it', async () => {
		const host = fakeHost()
		const states: AnswerState<unknown>[] = []
		watchSession(host.source, { id: 's' }, (s) => states.push(s))
		host.changed()
		host.pending[1]!.resolve({ status: 'ready', answer: { kind: 'session', version: 'v2' } as never })
		host.pending[0]!.resolve({ status: 'ready', answer: { kind: 'session', version: 'v1' } as never })
		await flush()
		expect(states).toEqual([{ kind: 'ready', answer: { kind: 'session', version: 'v2' }, syncing: false }])
		host.changed()
		host.pending[2]!.resolve({ status: 'error', errorName: 'Boom', answer: null })
		await flush()
		expect(states).toHaveLength(1)
	})

	test('not found and a first error say so', async () => {
		const host = fakeHost()
		const states: AnswerState<unknown>[] = []
		watchSession(host.source, { id: 's', req: 'r' }, (s) => states.push(s))
		host.pending[0]!.resolve({ status: 'not_found', answer: null })
		await flush()
		expect(states).toEqual([{ kind: 'not_found' }])
		const other = fakeHost()
		const seen: AnswerState<unknown>[] = []
		watchSession(other.source, { id: 's' }, (s) => seen.push(s))
		other.pending[0]!.resolve({ status: 'error', errorName: 'Boom', answer: null })
		await flush()
		expect(seen).toEqual([{ kind: 'error', errorName: 'Boom' }])
	})
})

