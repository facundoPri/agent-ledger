import { describe, expect, test } from 'vitest'
import type { IsoDay } from '@/shell/filters'
import { coreOf, type Row } from './fixture'
import { effortColumns, modelsView, showsSplit, type ModelsFilter } from './view'

const november: ModelsFilter = { range: { from: '2026-11-01' as IsoDay, to: '2026-11-30' as IsoDay }, harnesses: new Set(['claude', 'codex']), repo: { kind: 'all' } }

describe('modelsView', () => {
	test('sums by model, effort and role inside the range, harnesses and repo', () => {
		const core = coreOf([
			{ model: 'opus', effort: 'high', tokens: 100, usd: 10 },
			{ model: 'opus', effort: 'high', role: 'subagent', tokens: 50, usd: 5 },
			{ model: 'opus', effort: 'medium', role: 'workflow', tokens: 30, usd: 3 },
			{ model: 'opus', effort: 'high', day: '2026-10-31', tokens: 999, usd: 99 },
			{ model: 'opus', effort: 'high', harness: 'gemini', tokens: 999, usd: 99 },
			{ model: 'opus', effort: 'high', repo: null, tokens: 7, usd: 1 },
		])
		const view = modelsView(core, november, 'usd')
		const opus = view.rows[0]!
		expect(opus.all.total).toEqual({ tokens: 187, usd: 19, unpricedTokens: 0 })
		expect(opus.main.byEffort.get('high')).toEqual({ tokens: 107, usd: 11, unpricedTokens: 0 })
		expect(opus.sub.total).toEqual({ tokens: 80, usd: 8, unpricedTokens: 0 })
		expect(view.main.usd).toBe(11)
		expect(view.sub.usd).toBe(8)
		expect(view.other.usd).toBe(0)
		const others = modelsView(core, { ...november, repo: { kind: 'others' } }, 'usd')
		expect(others.total).toEqual({ tokens: 7, usd: 1, unpricedTokens: 0 })
	})

	test('subagent and workflow threads are subagents; auto-review, automation and unknown roles are other', () => {
		const core = coreOf([
			{ model: 'gpt', effort: 'high', role: 'main', tokens: 1, usd: 1 },
			{ model: 'gpt', effort: 'high', role: 'subagent', tokens: 2, usd: 2 },
			{ model: 'gpt', effort: 'high', role: 'workflow', tokens: 4, usd: 4 },
			{ model: 'gpt', effort: 'high', role: 'auto-review', tokens: 8, usd: 8 },
			{ model: 'gpt', effort: 'high', role: 'automation', tokens: 16, usd: 16 },
			{ model: 'gpt', effort: 'high', role: 'something-new', tokens: 32, usd: 32 },
		])
		const view = modelsView(core, november, 'usd')
		expect([view.main.usd, view.sub.usd, view.other.usd]).toEqual([1, 6, 56])
		expect(view.rows[0]!.all.total.usd).toBe(63)
	})

	test('an unpriced row never adds to dollars; a model with no priced token is not priced', () => {
		const core = coreOf([
			{ model: 'opus', effort: 'high', tokens: 100, usd: 10 },
			{ model: 'opus', effort: 'high', tokens: 40, usd: null },
			{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'max', tokens: 5_000, usd: null },
		])
		const view = modelsView(core, november, 'usd')
		expect(view.rows.map((r) => [r.model, r.priced])).toEqual([
			['opus', true],
			['gpt-6.2-sol', false],
		])
		expect(view.rows[0]!.all.total).toEqual({ tokens: 140, usd: 10, unpricedTokens: 40 })
		expect(view.total).toEqual({ tokens: 5_140, usd: 10, unpricedTokens: 5_040 })
	})

	test('priced models sort by the unit, so Tokens can reorder them', () => {
		const core = coreOf([
			{ model: 'opus', effort: 'high', tokens: 100, usd: 50 },
			{ model: 'haiku', effort: 'low', tokens: 900, usd: 2 },
		])
		expect(modelsView(core, november, 'usd').rows.map((r) => r.model)).toEqual(['opus', 'haiku'])
		expect(modelsView(core, november, 'tokens').rows.map((r) => r.model)).toEqual(['haiku', 'opus'])
	})

	test('effort coverage counts requests with a recorded effort', () => {
		const core = coreOf([
			{ model: 'opus', effort: 'high', tokens: 1, usd: 1, requests: 97 },
			{ model: 'opus', effort: 'unknown', tokens: 1, usd: 1, requests: 3 },
		])
		const view = modelsView(core, november, 'usd')
		expect([view.effortKnown, view.requests]).toEqual([97, 100])
	})
})

describe('the Main agent and Subagents rule', () => {
	const split = (rows: readonly Row[], unit: 'usd' | 'tokens' = 'usd') => modelsView(coreOf(rows), november, unit).rows.map((r) => [r.model, r.split])

	test('opens when both roles are big enough and their effort mix differs by 15 points', () => {
		const sonnet: Row[] = [
			{ model: 'sonnet', effort: 'high', tokens: 25, usd: 1 },
			{ model: 'sonnet', effort: 'xhigh', tokens: 55, usd: 1 },
			{ model: 'sonnet', effort: 'medium', tokens: 20, usd: 1 },
			{ model: 'sonnet', effort: 'high', role: 'subagent', tokens: 80, usd: 50 },
			{ model: 'sonnet', effort: 'medium', role: 'subagent', tokens: 20, usd: 1 },
		]
		expect(split(sonnet)).toEqual([['sonnet', true]])
		expect(split(sonnet, 'tokens')).toEqual([['sonnet', true]])
	})

	test('stays closed when the mixes differ by less than 15 points', () => {
		expect(
			split([
				{ model: 'opus', effort: 'high', tokens: 60, usd: 1 },
				{ model: 'opus', effort: 'medium', tokens: 40, usd: 1 },
				{ model: 'opus', effort: 'high', role: 'subagent', tokens: 50, usd: 1 },
				{ model: 'opus', effort: 'medium', role: 'subagent', tokens: 50, usd: 1 },
			]),
		).toEqual([['opus', false]])
	})

	test('stays closed when a role holds under 5 % of the model', () => {
		expect(
			split([
				{ model: 'opus', effort: 'high', tokens: 96, usd: 1 },
				{ model: 'opus', effort: 'low', role: 'subagent', tokens: 4, usd: 1 },
			]),
		).toEqual([['opus', false]])
	})

	test('stays closed when a role holds under 2 % of the table', () => {
		expect(
			split([
				{ model: 'big', effort: 'high', tokens: 10_000, usd: 100 },
				{ model: 'opus', effort: 'high', tokens: 100, usd: 1 },
				{ model: 'opus', effort: 'low', role: 'subagent', tokens: 100, usd: 1 },
			]),
		).toEqual([
			['big', false],
			['opus', false],
		])
	})

	test('is decided in tokens: a dollar mix that differs does not open it, a token mix that differs does', () => {
		// Same token mix (50/50); in dollars main is 50/50 and subagents 99/1.
		const sameTokens: Row[] = [
			{ model: 'opus', effort: 'high', tokens: 50, usd: 1 },
			{ model: 'opus', effort: 'low', tokens: 50, usd: 1 },
			{ model: 'opus', effort: 'high', role: 'subagent', tokens: 50, usd: 99 },
			{ model: 'opus', effort: 'low', role: 'subagent', tokens: 50, usd: 1 },
		]
		expect(split(sameTokens, 'usd')).toEqual([['opus', false]])
		expect(split(sameTokens, 'tokens')).toEqual([['opus', false]])
		// Token mix 50/50 against 90/10; in dollars both are 50/50.
		const differentTokens: Row[] = [
			{ model: 'opus', effort: 'high', tokens: 50, usd: 5 },
			{ model: 'opus', effort: 'low', tokens: 50, usd: 5 },
			{ model: 'opus', effort: 'high', role: 'subagent', tokens: 90, usd: 5 },
			{ model: 'opus', effort: 'low', role: 'subagent', tokens: 10, usd: 5 },
		]
		expect(split(differentTokens, 'usd')).toEqual([['opus', true]])
		expect(split(differentTokens, 'tokens')).toEqual([['opus', true]])
	})

	test('needs both parts of the model, measured against all its roles', () => {
		const main = { total: { tokens: 10, usd: 0, unpricedTokens: 0 }, byEffort: new Map([['high', { tokens: 10, usd: 0, unpricedTokens: 0 }]]) }
		const sub = { total: { tokens: 10, usd: 0, unpricedTokens: 0 }, byEffort: new Map([['low', { tokens: 10, usd: 0, unpricedTokens: 0 }]]) }
		expect(showsSplit(main, sub, 20, 20)).toBe(true)
		expect(showsSplit(main, sub, 1_000, 1_000)).toBe(false)
	})
})

test('effort columns: known levels in order, others by name, unknown last, only the used ones', () => {
	const view = modelsView(
		coreOf([
			{ model: 'a', effort: 'unknown', tokens: 1, usd: 1 },
			{ model: 'a', effort: 'ultra', tokens: 1, usd: 1 },
			{ model: 'a', effort: 'turbo', tokens: 1, usd: 1 },
			{ model: 'a', effort: 'low', tokens: 1, usd: 1 },
			{ model: 'a', effort: 'xhigh', tokens: 1, usd: 1 },
		]),
		november,
		'usd',
	)
	expect(effortColumns(view.rows)).toEqual(['low', 'xhigh', 'ultra', 'turbo', 'unknown'])
})
