import { describe, expect, test } from 'vitest'
import type { IsoDay } from './filters'
import { activeHarnesses, hasPrice, repoSpend, selectedHarnesses, type ShellSnapshot } from './snapshot'

const day = (d: string) => d as IsoDay
const snapshot: ShellSnapshot = {
	asOf: new Date(2026, 10, 27, 15).getTime(),
	harnesses: [
		{ id: 'claude', label: 'Claude', subscriptions: ['Max 20x'] },
		{ id: 'codex', label: 'Codex', subscriptions: ['Plus'] },
		{ id: 'opencode', label: 'opencode', subscriptions: [] },
	],
	repoDays: [
		{ day: day('2026-11-03'), harness: 'claude', repo: 'small', usd: 5, tokens: 100 },
		{ day: day('2026-11-04'), harness: 'claude', repo: 'big', usd: 50, tokens: 1_000 },
		{ day: day('2026-11-04'), harness: 'claude', repo: null, usd: 80, tokens: 2_000 },
		{ day: day('2026-11-05'), harness: 'codex', repo: 'big', usd: null, tokens: 9_000 },
		{ day: day('2026-11-05'), harness: 'codex', repo: 'codex-only', usd: null, tokens: 500 },
		{ day: day('2026-09-01'), harness: 'opencode', repo: 'old', usd: null, tokens: 70 },
	],
}
const november = { from: day('2026-11-01'), to: day('2026-11-27') }
const both = new Set(['claude', 'codex'])

describe('repo spend', () => {
	test('repos by dollars, Others last even when it is the largest', () => {
		const rows = repoSpend(snapshot, november, both, 'usd')
		expect(rows.map((r) => r.label)).toEqual(['big', 'small', 'codex-only', 'Others outside any repo'])
		expect(rows[0]).toMatchObject({ usd: 50, unpricedTokens: 9_000, tokens: 10_000 })
		expect(rows.at(-1)!.repo).toEqual({ kind: 'others' })
	})

	test('in tokens the order follows tokens', () => {
		expect(repoSpend(snapshot, november, both, 'tokens').map((r) => r.label)).toEqual(['big', 'codex-only', 'small', 'Others outside any repo'])
	})

	test('only the chosen harnesses and days count', () => {
		expect(repoSpend(snapshot, november, new Set(['codex']), 'usd').map((r) => r.label)).toEqual(['big', 'codex-only'])
		expect(repoSpend(snapshot, { from: day('2026-11-05'), to: day('2026-11-05') }, both, 'usd').every((r) => r.usd === 0)).toBe(true)
	})
})

describe('harnesses', () => {
	test('by default the ones active in the last 30 days', () => {
		expect([...activeHarnesses(snapshot, day('2026-11-27'))].sort()).toEqual(['claude', 'codex'])
		expect([...selectedHarnesses(snapshot, { range: { kind: 'preset', preset: 'all' }, repo: { kind: 'all' }, harnesses: null, unit: 'usd' }, day('2026-11-27'))].sort()).toEqual(['claude', 'codex'])
	})

	test('a saved choice wins, and unknown ids drop out', () => {
		const filters = { range: { kind: 'preset', preset: 'all' }, repo: { kind: 'all' }, harnesses: ['opencode', 'gone'], unit: 'usd' } as const
		expect([...selectedHarnesses(snapshot, filters, day('2026-11-27'))]).toEqual(['opencode'])
	})
})

describe('prices', () => {
	test('a filter with only unpriced rows has no price', () => {
		expect(hasPrice(snapshot, november, new Set(['codex']), { kind: 'all' })).toBe(false)
		expect(hasPrice(snapshot, november, both, { kind: 'repo', id: 'codex-only' })).toBe(false)
		expect(hasPrice(snapshot, november, both, { kind: 'others' })).toBe(true)
	})
})
