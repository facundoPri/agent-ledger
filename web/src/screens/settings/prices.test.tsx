import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import type { CorePart } from '../../../../src/engine/snapshot.ts'
import type { PriceRow } from '../../../../src/plugin/protocol.ts'
import type { IsoDay } from '@/shell/filters'
import type { ResolvedFilters, ShellSnapshot } from '@/shell/snapshot'
import { PricesSection } from './prices'
import { buildRows, formatRate, parseRate, snapshotPricedWith } from './prices-model'

const SET_AT = '2026-11-27T15:00:00.000Z'
const rates = (input: number | null, cacheRead: number | null, output: number | null, w5: number | null = null, w1: number | null = null) => ({ input, cacheRead, output, cacheWrite5m: w5, cacheWrite1h: w1 })

const PRICES: PriceRow[] = [
	{
		model: 'claude-opus-5-5',
		table: { rates: rates(4, 0.2, 20, 5, 8), long: null, source: 'Anthropic list prices', asOf: '2026-11-25', promoUntil: null, derived: [] },
		overrides: {},
		longOverrides: {},
	},
	{
		model: 'gpt-6.2-sol',
		table: { rates: rates(2, 0.1, 10), long: { ...rates(4, 0.2, 15), above: 272_000 }, source: 'https://developers.openai.com/api/docs/pricing', asOf: '2026-11-27', promoUntil: null, derived: [] },
		overrides: { output: { usdPerMTok: 12, setAt: SET_AT } },
		longOverrides: {},
	},
	{
		model: 'gpt-5.6-sol',
		table: { rates: rates(4, 0.4, 20), long: null, source: 'https://developers.openai.com/api/docs/pricing', asOf: '2026-11-27', promoUntil: '2026-11-30', derived: ['cacheRead'] },
		overrides: {},
		longOverrides: {},
	},
	{ model: 'big-pickle', table: null, overrides: { input: { usdPerMTok: 1, setAt: SET_AT } }, longOverrides: {} },
]

// Two days, four models seen: opus and the GPT ones priced, gemini without a price. `unknown` never becomes a row.
const dims = { day: ['2026-11-20', '2026-10-01'], harness: ['claude', 'codex', 'gemini'], subscription: [null], model: ['claude-opus-5-5', 'gpt-6.2-sol', 'gemini-3-pro', 'unknown', 'gpt-5.6-sol'], effort: ['high'], role: ['main'], repo: ['big', null] }
const daily = {
	day: [0, 0, 0, 1, 0, 0],
	harness: [0, 1, 2, 0, 0, 1],
	subscription: [0, 0, 0, 0, 0, 0],
	model: [0, 1, 2, 0, 3, 4],
	effort: [0, 0, 0, 0, 0, 0],
	role: [0, 0, 0, 0, 0, 0],
	repo: [0, 0, 1, 0, 0, 0],
	requests: [3, 2, 1, 1, 1, 1],
	uncached: [1000, 500, 2_000_000, 400, 1, 10],
	cacheRead: [0, 0, 0, 0, 0, 0],
	cacheWrite: [0, 0, 0, 0, 0, 0],
	output: [100, 50, 0, 0, 0, 0],
	usd: [2.5, 0.4, null, 9, null, 0.01],
	unpriced: [0, 0, 1, 0, 1, 0],
	usdUncached: [2.5, 0.4, null, 9, null, 0.01],
	usdCacheRead: [0, 0, null, 0, null, 0],
	usdCacheWrite: [0, 0, null, 0, null, 0],
}
const core = { part: 'core', version: 'cache|pv1|ctx', builtAt: 1, timeZone: 'UTC', dims, daily, subscriptions: [], coverage: [], priceWarnings: [] } satisfies CorePart
const filters = (unit: 'usd' | 'tokens' = 'usd'): ResolvedFilters => ({ range: { from: '2026-11-01' as IsoDay, to: '2026-11-28' as IsoDay }, harnesses: new Set(['claude', 'codex', 'gemini']), repo: { kind: 'all' }, unit, priced: true })
const snapshot: ShellSnapshot = {
	asOf: 1,
	harnesses: [
		{ id: 'claude', label: 'Claude', subscriptions: [] },
		{ id: 'codex', label: 'Codex', subscriptions: [] },
		{ id: 'gemini', label: 'Antigravity', subscriptions: [] },
	],
	repoDays: [],
}

describe('rows', () => {
	test('one row per model seen in the data plus hand-priced ones, grouped by harness in data order', () => {
		const groups = buildRows(PRICES, core, filters())
		expect(groups.map((g) => [g.harness, g.rows.map((r) => r.model)])).toEqual([
			['claude', ['claude-opus-5-5']],
			['codex', ['gpt-6.2-sol', 'gpt-5.6-sol']],
			['gemini', ['gemini-3-pro']],
			[null, ['big-pickle']],
		])
	})

	test('use follows the filter; a model with no price keeps its tokens', () => {
		const rows = buildRows(PRICES, core, filters()).flatMap((g) => g.rows)
		const byModel = new Map(rows.map((r) => [r.model, r]))
		expect(byModel.get('claude-opus-5-5')?.use).toEqual({ tokens: 1100, usd: 2.5, unpricedTokens: 0 })
		expect(byModel.get('gemini-3-pro')?.use).toEqual({ tokens: 2_000_000, usd: null, unpricedTokens: 2_000_000 })
		expect(byModel.get('gemini-3-pro')?.noPrice).toBe(true)
		const othersOnly = buildRows(PRICES, core, { ...filters(), repo: { kind: 'others' } }).flatMap((g) => g.rows)
		expect(othersOnly.find((r) => r.model === 'claude-opus-5-5')?.use.tokens).toBe(0)
	})

	test('an override replaces the table rate and carries its date; long-context and cache-write tiers only where they exist', () => {
		const rows = buildRows(PRICES, core, filters()).flatMap((g) => g.rows)
		const gpt = rows.find((r) => r.model === 'gpt-6.2-sol')!
		expect(gpt.cells.find((c) => c.tier === 'output')).toMatchObject({ value: 12, table: 10, override: { usdPerMTok: 12 } })
		expect(gpt.editedAt).toBe(SET_AT)
		expect(gpt.longAbove).toBe(272_000)
		expect(gpt.tiers.has('cacheWrite5m')).toBe(false)
		expect(rows.find((r) => r.model === 'claude-opus-5-5')!.tiers.has('cacheWrite1h')).toBe(true)
		const pickle = rows.find((r) => r.model === 'big-pickle')!
		expect(pickle.noPrice).toBe(false)
		expect(pickle.source).toBeNull()
	})
})

describe('rate input', () => {
	test.each([
		['3', 3],
		[' 0.075 ', 0.075],
		['$12.5', 12.5],
		['.5', 0.5],
		['0', 0],
		['10000', 10000],
		['', null],
	])('%j is %j', (text, value) => expect(parseRate(text)).toEqual({ ok: true, value }))

	test.each(['abc', '-1', '1e3', '1,5', '10001', 'NaN', 'Infinity', '1.2.3'])('%j is rejected', (text) => expect(parseRate(text)).toEqual({ ok: false }))

	test('rates show at least two decimals and at most four', () => {
		expect([4, 0.075, 0.1, 12.5, 0.00125].map(formatRate)).toEqual(['4.00', '0.075', '0.10', '12.50', '0.0013'])
	})

	test('the use column knows when the snapshot still prices with an older table', () => {
		expect(snapshotPricedWith('cache|pv1|ctx', 'pv1')).toBe(true)
		expect(snapshotPricedWith('cache|pv1|ctx', 'pv2')).toBe(false)
	})
})

describe('section', () => {
	const render = (unit: 'usd' | 'tokens' = 'usd', warnings: string[] = [], pricesAsOf?: string, checkedAt: number | null = null) =>
		renderToString(
			<PricesSection
				prices={{ kind: 'ready', version: 'pv1', rows: PRICES, warnings, checkedAt, savedAt: null }}
				core={pricesAsOf === undefined ? core : { ...core, pricesAsOf }}
				filters={filters(unit)}
				snapshot={snapshot}
				today={'2026-11-28' as IsoDay}
				save={async () => ({ ok: true })}
				reset={async () => ({ ok: true })}
			/>,
		).replaceAll('<!-- -->', '')

	test('marks: no price with tokens, edited with its date and a reset, estimated rates, the promo', () => {
		const html = render()
		expect(html).toContain('data-basis="noPrice"')
		expect(html).toContain('2.00M tok')
		expect(html).toContain('edited Nov 27')
		expect(html).toContain('Reset gpt-6.2-sol to the table')
		expect(html).not.toContain('Reset claude-opus-5-5')
		expect(html).toContain('over 272K')
		expect(html).toContain('promo until Nov 30')
		expect(html).toMatch(/>~<\/span>0\.40</)
		expect(html).toContain('developers.openai.com, Nov 27')
		expect(html).toContain('$2.50')
	})

	test('tokens mode shows tokens for every model, and no $ amount', () => {
		const html = render('tokens')
		expect(html).toContain('1.10K tok')
		expect(html).not.toContain('$2.50')
	})

	test('a malformed overrides file turns editing off and says so in a chip', () => {
		const html = render('usd', ['overrides_malformed'])
		expect(html).toContain('prices.local.json is malformed')
		expect(/aria-label="claude-opus-5-5 Input: [^"]*"[^>]*disabled=""|disabled=""[^>]*aria-label="claude-opus-5-5 Input:/.test(html)).toBe(true)
	})

	test('the header gives the table date, and warns past 60 days with how to update', () => {
		expect(render('usd', [], '2026-11-27')).toContain('USD per 1M tokens, list prices of Nov 27')
		expect(render('usd', [], '2026-11-27')).not.toContain('out of date')
		expect(render('usd', [], '2026-09-29')).not.toContain('out of date')
		const old = render('usd', [], '2026-09-28')
		expect(old).toContain('may be out of date')
		expect(old).toContain('prices.local.json')
	})

	test('a price check shows its date and clears the warning until it is itself 60 days old', () => {
		const html = render('usd', [], '2026-09-28', new Date(2026, 10, 27, 12).getTime())
		expect(html).toContain('list prices of Sep 28, checked Nov 27')
		expect(html).not.toContain('out of date')
		expect(render('usd', [], '2026-08-01', new Date(2026, 8, 28, 12).getTime())).toContain('may be out of date')
	})

	test('the section has a title and no sentence under it', () => {
		const html = render()
		expect(/<h2[^>]*>Prices<\/h2>/.test(html)).toBe(true)
		expect(html).not.toMatch(/<p[ >]/)
	})
})
