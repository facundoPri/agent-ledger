import { describe, expect, test } from 'vitest'
import { DEFAULT_FILTERS, type Filters, type IsoDay } from './filters'
import { formatTokens } from './format'
import { activeHarnesses, hasPrice, repoSpend, resolveFilters, type ShellSnapshot } from './snapshot'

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

describe('resolved filters', () => {
	const today = day('2026-11-27')
	const resolve = (patch: Partial<Filters>) => resolveFilters(snapshot, { ...DEFAULT_FILTERS, ...patch }, today)

	test('by default the harnesses active in the last 30 days', () => {
		expect([...activeHarnesses(snapshot, today)].sort()).toEqual(['claude', 'codex'])
		expect([...resolve({}).harnesses].sort()).toEqual(['claude', 'codex'])
	})

	test('a saved choice wins, and unknown ids drop out', () => {
		expect([...resolve({ harnesses: ['opencode', 'gone'] }).harnesses]).toEqual(['opencode'])
	})

	test('a saved choice the data no longer has falls back to the active harnesses, then to all', () => {
		expect([...resolve({ harnesses: ['gone'] }).harnesses].sort()).toEqual(['claude', 'codex'])
		const quiet = resolveFilters(snapshot, DEFAULT_FILTERS, day('2027-06-01'))
		expect([...quiet.harnesses]).toEqual(['claude', 'codex', 'opencode'])
	})

	test('a saved repo the data no longer has is All', () => {
		expect(resolve({ repo: { kind: 'repo', id: 'gone-repo' } }).repo).toEqual({ kind: 'all' })
		expect(resolve({ repo: { kind: 'repo', id: 'small' } }).repo).toEqual({ kind: 'repo', id: 'small' })
	})

	test('with nothing priced the unit is tokens; the saved unit comes back with a price', () => {
		expect(resolve({ harnesses: ['codex'] })).toMatchObject({ unit: 'tokens', priced: false })
		expect(resolve({ harnesses: ['codex', 'claude'] })).toMatchObject({ unit: 'usd', priced: true })
	})

	test('an exact range never reaches past today', () => {
		expect(resolve({ range: { kind: 'exact', from: day('2026-11-20'), to: day('2027-01-01') } }).range).toEqual({ from: '2026-11-20', to: '2026-11-27' })
	})
})

describe('token format', () => {
	test.each([
		[950, '950 tok'],
		[12_345, '12.3K tok'],
		[999_600, '1.00M tok'],
		[9_996, '10.0K tok'],
		[99_960_000, '100M tok'],
		[1_700_000_000, '1.70B tok'],
	])('%d reads %s', (value, label) => {
		expect(formatTokens(value)).toBe(label)
	})
})

describe('prices', () => {
	test('a filter with only unpriced rows has no price', () => {
		expect(hasPrice(snapshot, november, new Set(['codex']), { kind: 'all' })).toBe(false)
		expect(hasPrice(snapshot, november, both, { kind: 'repo', id: 'codex-only' })).toBe(false)
		expect(hasPrice(snapshot, november, both, { kind: 'others' })).toBe(true)
	})
})
