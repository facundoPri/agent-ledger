import { describe, expect, test } from 'vitest'
import { formatRate, rateChange, ratePer1M } from './rate'

describe('ratePer1M', () => {
	test('dollars over millions of tokens', () => {
		expect(ratePer1M({ usd: 4, tokens: 2_000_000, unpricedTokens: 0 })).toBe(2)
	})

	test('unpriced tokens leave the denominator, so they do not lower the rate', () => {
		expect(ratePer1M({ usd: 4, tokens: 3_000_000, unpricedTokens: 1_000_000 })).toBe(2)
	})

	test('nothing priced is no rate, not zero', () => {
		expect(ratePer1M({ usd: 0, tokens: 500_000, unpricedTokens: 500_000 })).toBeNull()
		expect(ratePer1M({ usd: 0, tokens: 0, unpricedTokens: 0 })).toBeNull()
	})

	test('priced tokens that cost nothing are a real $0 rate', () => {
		expect(ratePer1M({ usd: 0, tokens: 1_000_000, unpricedTokens: 0 })).toBe(0)
	})
})

describe('rateChange', () => {
	const at = (usd: number) => ({ usd, tokens: 1_000_000, unpricedTokens: 0 })
	const none = { usd: 0, tokens: 5, unpricedTokens: 5 }

	test('against the previous period', () => {
		expect(rateChange(at(1.84), at(2))).toBeCloseTo(-0.08)
	})

	test('absent when either side has no rate', () => {
		expect(rateChange(at(1), none)).toBeNull()
		expect(rateChange(none, at(1))).toBeNull()
		expect(rateChange(at(1), at(0))).toBeNull()
	})
})

describe('formatRate', () => {
	test('cents under $100', () => {
		expect(formatRate(1.84)).toBe('$1.84')
		expect(formatRate(0.5)).toBe('$0.50')
		expect(formatRate(120.4)).toBe('$120')
	})
})
