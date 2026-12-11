import { describe, expect, test, vi } from 'vitest'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
vi.mock('@/orca', () => ({ host: {} }))

import { clipLanes, foldGaps, stepCursor, type Lane } from '@/charts/packed-lanes'
import { effortMix, firstRebuild, modelRoles, threadViews, toolsByTime, toolsByTokens } from './detail-model'
import { rowRangeToStretch, stretchBetween, stretchLabel, stretchRows, stretchToRowRange, stretchTotals, type Stretch } from './stretch'

const T0 = 1_700_000_000_000
const s = (sec: number) => T0 + sec * 1000

/** Main thread: requests at 0, 60, 120 s, then 10 idle minutes, then 720, 780 s. A subagent request at 100 s. */
function detail(): SessionDetail {
	const at = [s(0), s(60), s(120), s(720), s(780), s(100)]
	const rows = {
		id: ['r0', 'r1', 'r2', 'r3', 'r4', 's0'],
		n: [1, 1, 1, 1, 1, 1],
		thread: [0, 0, 0, 0, 0, 1],
		at,
		timeBasis: at.map(() => 0),
		gapMs: [null, 60_000, 60_000, 600_000, 60_000, null],
		model: [0, 0, 0, 1, 1, 0],
		effort: at.map(() => 0),
		uncached: [10, 10, 10, 10, 10, 10],
		cacheRead: [0, 100, 100, 0, 100, 0],
		cacheWrite: [100, 0, 0, 120, 0, 50],
		output: [5, 5, 5, 5, 5, 5],
		maxPrompt: [110, 110, 110, 130, 110, 60],
		freshOfLargest: [110, 10, 10, 130, 10, 60],
		usd: [1, 0.1, 0.1, 1.2, 0.1, 0.5],
		compactions: [0, 0, 0, 0, 0, 0],
		breakCause: [-1, -1, -1, 0, -1, -1],
		breakId: [null, null, null, 'r3', null, null],
		breakKind: [null, null, null, 'full', null, null],
		lostTokens: [null, null, null, 100, null, null],
		wasteUsd: [null, null, null, 0.4, null, null],
		confidence: [null, null, null, 'high', null, null],
		added: { base: [0, 0, 0, 0, 0, 0], user: [5, 0, 0, 0, 0, 0], tool_result: [0, 50, 0, 0, 0, 0], skill_body: [0, 0, 0, 0, 0, 0], skill_catalog: [0, 0, 0, 0, 0, 0], injected: [0, 0, 0, 0, 0, 0], compaction_summary: [0, 0, 0, 0, 0, 0] },
	}
	return {
		kind: 'session',
		version: 'v',
		id: 's',
		harness: 'claude',
		threads: [
			{ id: 'main', label: 'main', role: 'main', harness: 'claude', requests: 5, rebuilds: 1, compactions: 0, usd: 2.6, unpriced: 0, spawn: null },
			{ id: 'sub', label: 'Explore', role: 'subagent', harness: 'claude', requests: 1, rebuilds: 0, compactions: 0, usd: 0.5, unpriced: 0, spawn: null },
		],
		totals: { requests: 6, uncached: 60, cacheRead: 300, cacheWrite: 270, output: 30, usd: 3.1, unpriced: 0, compactions: 0, breaks: { rebuilds: 1, afterIdle: { count: 1, usd: 0.4 }, afterCompaction: { count: 0, usd: null }, modelSwitch: { count: 0, usd: null }, prefixChange: { count: 0, usd: null }, unexplained: { count: 0, usd: null } }, breakAnalysis: true, time: { activeMs: 1, modelMs: 1, toolMs: 0, waitMs: 0, idleMs: 0 } },
		requests: { total: 6, groupSize: 1, merged: false, dims: { thread: ['main', 'sub'], model: ['opus', 'sonnet'], effort: ['high'], cause: ['ttl_expiry'] }, timeBases: ['own', 'interpolated', 'none'], rows },
		spans: {
			bucketMs: 1_000,
			toolCalls: 4,
			marks: 3,
			dims: { thread: ['main'], cls: ['git', 'browser'], family: ['shell', 'mcp'] },
			rows: { thread: [0, 0, 0], cls: [0, 0, 1], start: [s(10), s(70), s(730)], end: [s(20), s(80), s(740)], n: [1, 1, 2], ms: [10_000, 10_000, 9_000], errors: [0, 0, 0], slowest: ['t1', 't2', 't3'], slowestMs: [10_000, 10_000, 5_000], resultTokens: [100, 200, 5_000], inputTokens: [10, 20, 30], inputUnknown: [0, 0, 0], largest: ['t1', 't2', 't3'], largestTokens: [100, 200, 4_000] },
		},
		activity: { dims: { thread: ['main'] }, rows: { thread: [0], state: ['model'], start: [s(0)], end: [s(790)], ms: [10_000] } },
		skills: { dims: { thread: ['main'], skill: [] }, rows: { thread: [], skill: [], start: [], end: [], requests: [], tokens: [], usd: [], unpriced: [] } },
	} as SessionDetail
}

const main = (d: SessionDetail) => threadViews(d)[0]!.rows

describe('stretch to request rows', () => {
	test('a stretch across the folded idle gap covers the requests on both sides', () => {
		const d = detail()
		const across: Stretch = { start: s(70), end: s(730) }
		expect(stretchToRowRange(d, main(d), across)).toEqual([1, 3])
		expect(stretchRows(d, main(d), across)).toEqual([1, 2, 3])
	})

	test('a stretch inside one request is that request', () => {
		const d = detail()
		const inside: Stretch = { start: s(65), end: s(90) }
		expect(stretchToRowRange(d, main(d), inside)).toEqual([1, 1])
		expect(stretchTotals(d, inside)).toMatchObject({ requests: 1, uncached: 10, cacheRead: 100 })
	})

	test('a stretch with no request in it selects nothing and counts nothing', () => {
		const d = detail()
		const before: Stretch = { start: s(-100), end: s(-10) }
		expect(stretchToRowRange(d, main(d), before)).toBeNull()
		expect(stretchTotals(d, before)).toMatchObject({ requests: 0, uncached: 0, cacheRead: 0, usd: null, breaks: { rebuilds: 0 } })
		expect(toolsByTime(d, before)).toEqual([])
		expect(modelRoles(d, 'usd', before)).toEqual([])
		expect(effortMix(d, before)).toEqual([])
		expect(firstRebuild(d, before)).toBeNull()
	})

	test('a stretch in a long idle, past what the last request reaches, covers none', () => {
		const d = detail()
		expect(stretchToRowRange(d, main(d), { start: s(400), end: s(500) })).toBeNull()
		expect(stretchTotals(d, { start: s(400), end: s(500) }).requests).toBe(0)
		expect(stretchToRowRange(d, main(d), { start: s(250), end: s(500) })).toEqual([2, 2])
	})

	test('a drag over request rows gives a stretch that maps back to the same rows', () => {
		const d = detail()
		const rows = main(d)
		for (const [a, b] of [[0, 2], [1, 1], [2, 3], [3, 4], [0, 4]] as const) {
			const picked = rowRangeToStretch(d, rows, a, b)!
			expect(stretchToRowRange(d, rows, picked)).toEqual([a, b])
		}
		// Dragged right to left, the same stretch; the last request runs to the end of the session.
		expect(rowRangeToStretch(d, rows, 4, 3)).toEqual({ start: s(720), end: s(790) })
		expect(rowRangeToStretch(d, rows, 0, 1)).toEqual({ start: s(0), end: s(120) - 1 })
	})

	test('another thread is read on its own clock: the subagent request at 100 s is in a stretch over main rows 1 and 2', () => {
		const d = detail()
		const picked = rowRangeToStretch(d, main(d), 1, 2)!
		expect(stretchRows(d, [5], picked)).toEqual([5])
	})
})

describe('what a stretch counts', () => {
	test('cache figures, rebuilds and their dollars come from the rows it covers', () => {
		const d = detail()
		const t = stretchTotals(d, { start: s(700), end: s(800) })
		expect(t).toMatchObject({ requests: 2, uncached: 20, cacheRead: 100, cacheWrite: 120, output: 10, breaks: { rebuilds: 1, afterIdle: { count: 1, usd: 0.4 } } })
		expect(t.usd).toBeCloseTo(1.3)
		expect(stretchTotals(d, { start: s(0), end: s(130) }).breaks.rebuilds).toBe(0)
		expect(stretchTotals(d, null)).toBe(d.totals)
		expect(firstRebuild(d, { start: s(0), end: s(130) })).toBeNull()
		expect(firstRebuild(d, { start: s(0), end: s(800) })).toBe('r3')
	})

	test('tool time keeps the calls that touch the stretch', () => {
		const d = detail()
		expect(toolsByTime(d, { start: s(15), end: s(72) }).map((t) => [t.cls, t.calls, t.ms])).toEqual([['git', 2, 20_000]])
		expect(toolsByTime(d, { start: s(0), end: s(800) }).map((t) => t.cls)).toEqual(['git', 'browser'])
	})

	test('models keep the requests covered, by role', () => {
		const d = detail()
		expect(modelRoles(d, 'usd', { start: s(700), end: s(800) }).map((m) => [m.model, m.role, m.requests])).toEqual([['sonnet', 'main', 2]])
		expect(modelRoles(d, 'usd', { start: s(95), end: s(105) }).map((m) => [m.model, m.role, m.requests]).sort()).toEqual([
			['opus', 'main', 1],
			['opus', 'subagent', 1],
		])
	})
})

describe('no stretch, and a stretch that cannot be read', () => {
	test('without a stretch every figure is the whole session', () => {
		const d = detail()
		expect(stretchTotals(d, null)).toBe(d.totals)
		const rows = main(d)
		expect(stretchRows(d, rows, null)).toBe(rows)
		expect(toolsByTime(d, null)).toEqual(toolsByTime(d))
		expect(toolsByTokens(d, null)).toEqual(toolsByTokens(d))
		expect(toolsByTokens(d, { start: s(900), end: s(950) })).toEqual([])
		expect(toolsByTokens(d, { start: s(15), end: s(72) }).map((t) => [t.cls, t.calls, t.tokensOut])).toEqual([['git', 2, 300]])
		expect(toolsByTokens(d, { start: s(0), end: s(800) }).map((t) => t.cls)).toEqual(['browser', 'git'])
		expect(modelRoles(d, 'usd', null)).toEqual(modelRoles(d))
		expect(effortMix(d, null)).toEqual(effortMix(d))
		expect(firstRebuild(d, null)).toBe(firstRebuild(d))
		// A stretch over the whole session counts what the whole session does.
		const all: Stretch = { start: s(-10), end: s(900) }
		expect(stretchTotals(d, all)).toMatchObject({ requests: 6, uncached: 60, cacheRead: 300, cacheWrite: 270, output: 30, breaks: d.totals.breaks })
		expect(modelRoles(d, 'usd', all)).toEqual(modelRoles(d))
	})

	test('requests with no time are not filtered by a stretch, and select nothing', () => {
		const d = detail()
		d.requests.rows.at.fill(null as never)
		const picked: Stretch = { start: s(0), end: s(50) }
		expect(stretchTotals(d, picked)).toBe(d.totals)
		expect(stretchToRowRange(d, main(d), picked)).toBeNull()
		expect(rowRangeToStretch(d, main(d), 0, 2)).toBeNull()
	})

	test('the last request of a thread covers 3 minutes at most, not its whole tail', () => {
		const d = detail()
		d.activity.rows.end[0] = s(5000)
		expect(stretchRows(d, main(d), { start: s(780 + 170), end: s(780 + 175) })).toEqual([4])
		expect(stretchRows(d, main(d), { start: s(780 + 200), end: s(780 + 300) })).toEqual([])
		expect(rowRangeToStretch(d, main(d), 3, 4)).toEqual({ start: s(720), end: s(960) })
	})
})

describe('stretch on the timeline', () => {
	test('a position inside a folded gap lands on its nearer edge, and positions map back to time', () => {
		const axis = foldGaps([{ start: 0, durMs: 1_000 }, { start: 600_000, durMs: 1_000 }], 180_000)
		expect(axis.invert(0)).toBe(0)
		expect(axis.invert(1)).toBe(601_000)
		expect(axis.invert(axis.x(500))).toBeCloseTo(500, -1)
		expect(axis.invert(axis.x(600_500))).toBeCloseTo(600_500, -1)
		const gapStart = axis.x(1_000)
		const gapEnd = axis.x(600_000)
		expect(axis.invert(gapStart + 0.0001)).toBe(1_000)
		expect(axis.invert(gapEnd - 0.0001)).toBe(600_000)
	})

	test('zooming cuts spans at the stretch edges and drops those outside, then the axis folds again inside', () => {
		const lanes: Lane[] = [{ key: 'tools', label: 'Tools', spans: [{ id: 'a', start: 0, durMs: 10_000, color: 'x' }, { id: 'b', start: 500_000, durMs: 10_000, color: 'x' }, { id: 'c', start: 900_000, durMs: 10_000, color: 'x' }] }]
		const clipped = clipLanes(lanes, { start: 5_000, end: 505_000 })
		expect(clipped[0]!.spans.map((p) => [p.id, p.start, p.durMs])).toEqual([['a', 5_000, 5_000], ['b', 500_000, 5_000]])
		expect(foldGaps(clipped[0]!.spans, 180_000).segs).toHaveLength(2)
		expect(clipLanes(lanes, null)).toBe(lanes)
	})

	test('arrows move a 5 % cursor, Shift extends from where it was, other keys are not taken', () => {
		const start = { anchor: 0.5, head: 0.5 }
		expect(stepCursor(start, 'ArrowRight', false)).toEqual({ anchor: 0.55, head: 0.55 })
		expect(stepCursor(start, 'ArrowLeft', false)).toEqual({ anchor: 0.45, head: 0.45 })
		expect(stepCursor(start, 'ArrowRight', true)).toEqual({ anchor: 0.5, head: 0.55 })
		expect(stepCursor({ anchor: 0, head: 0 }, 'ArrowLeft', true)).toEqual({ anchor: 0, head: 0 })
		expect(stepCursor({ anchor: 0.98, head: 0.98 }, 'ArrowRight', false)).toEqual({ anchor: 1, head: 1 })
		expect(stepCursor(start, 'a', false)).toBeNull()
	})

	test('a stretch label shows the clock, and the day when it crosses midnight', () => {
		expect(stretchBetween(5, 5)).toBeNull()
		expect(stretchBetween(9, 3)).toEqual({ start: 3, end: 9 })
		const a = new Date(2026, 10, 24, 14, 10).getTime()
		expect(stretchLabel({ start: a, end: new Date(2026, 10, 24, 14, 32).getTime() })).toBe('14:10 – 14:32')
		expect(stretchLabel({ start: a, end: new Date(2026, 10, 25, 1, 5).getTime() })).toBe('Nov 24 14:10 – Nov 25 01:05')
	})
})
