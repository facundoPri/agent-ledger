import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { CapSection } from './cap'
import { draftOf, isBlank, parseDraft, withUnit } from './cap-model'

const save = async () => ({ ok: true }) as const

describe('parseDraft', () => {
	test('reads a dollar amount and a reset day', () => {
		expect(parseDraft({ unit: 'usd', amount: '400', resetDay: '15' })).toEqual({ ok: true, cap: { unit: 'usd', amount: 400, resetDay: 15 } })
	})

	test('tokens take K, M and B like the CLI', () => {
		expect(parseDraft({ unit: 'tokens', amount: '600M', resetDay: '1' })).toEqual({ ok: true, cap: { unit: 'tokens', amount: 600_000_000, resetDay: 1 } })
		expect(parseDraft({ unit: 'usd', amount: '600M', resetDay: '1' }).ok).toBe(false)
	})

	test.each(['', '0', '-5', 'abc', '1e999'])('refuses the amount %j', (amount) => {
		const parsed = parseDraft({ unit: 'usd', amount, resetDay: '1' })
		expect(parsed.ok).toBe(false)
		expect(parsed.ok ? null : parsed.errors.amount).toMatch(/above 0/)
	})

	test.each(['', '0', '32', '1.5', '-1', 'x'])('refuses the reset day %j', (resetDay) => {
		const parsed = parseDraft({ unit: 'usd', amount: '400', resetDay })
		expect(parsed.ok).toBe(false)
		expect(parsed.ok ? null : parsed.errors.resetDay).toBe('Enter a day from 1 to 31')
	})

	test('a saved cap opens as the exact numbers and parses back to itself', () => {
		const cap = { unit: 'tokens', amount: 1_500_000_000, resetDay: 31 } as const
		expect(parseDraft(draftOf(cap))).toEqual({ ok: true, cap })
	})

	test('a saved token cap opens in the short form, dollars as the plain number', () => {
		expect(draftOf({ unit: 'tokens', amount: 600_000_000, resetDay: 1 }).amount).toBe('600M')
		expect(draftOf({ unit: 'tokens', amount: 1_500_000_000, resetDay: 1 }).amount).toBe('1.5B')
		expect(draftOf({ unit: 'tokens', amount: 250_000, resetDay: 1 }).amount).toBe('250K')
		expect(draftOf({ unit: 'tokens', amount: 1_234_567, resetDay: 1 }).amount).toBe('1.234567M')
		expect(draftOf({ unit: 'usd', amount: 450, resetDay: 1 }).amount).toBe('450')
	})

	test('nothing to save while no cap is set and the amount is empty', () => {
		expect(isBlank(null, draftOf(null))).toBe(true)
		expect(isBlank(null, { unit: 'usd', amount: ' ', resetDay: '1' })).toBe(true)
		expect(isBlank(null, { unit: 'usd', amount: '0', resetDay: '1' })).toBe(false)
		expect(isBlank({ unit: 'usd', amount: 5, resetDay: 1 }, draftOf(null))).toBe(false)
	})

	test('switching unit drops the saved amount of the other unit and keeps a typed one', () => {
		const saved = { unit: 'usd', amount: 450, resetDay: 3 } as const
		expect(withUnit(draftOf(saved), 'tokens', saved)).toEqual({ unit: 'tokens', amount: '', resetDay: '3' })
		expect(withUnit({ unit: 'usd', amount: '450', resetDay: '3' }, 'usd', saved).amount).toBe('450')
		expect(withUnit({ unit: 'usd', amount: '77', resetDay: '3' }, 'tokens', saved).amount).toBe('77')
		expect(withUnit({ unit: 'usd', amount: '12', resetDay: '1' }, 'tokens', null).amount).toBe('12')
	})

	test('dollars are the default unit', () => {
		expect(draftOf(null).unit).toBe('usd')
	})
})

describe('CapSection', () => {
	test('with no cap, the form is empty in dollars and Remove is off', () => {
		const html = renderToString(<CapSection cap={{ kind: 'ready', cap: null }} save={save} />)
		expect(html).toContain('Plan cap')
		expect(html).toMatch(/aria-checked="true"[^>]*>\$</)
		expect(html).toContain('No cap set')
		expect(html).toContain('role="status"')
		expect(html).not.toContain('Enter an amount')
		expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save/)
		expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Remove/)
	})

	test('a saved token cap fills the fields and turns on Remove', () => {
		const html = renderToString(<CapSection cap={{ kind: 'ready', cap: { unit: 'tokens', amount: 600_000_000, resetDay: 15 } }} save={save} />)
		expect(html).toContain('value="600M"')
		expect(html).toContain('value="15"')
		expect(html).toMatch(/aria-checked="true"[^>]*>Tokens</)
		expect(html.replaceAll('<!-- -->', '')).toContain('Saved: 600M tokens, resets on day 15')
		expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Remove/)
		// Nothing changed yet, so there is nothing to save.
		expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save/)
	})

	test('an unreadable plan says so instead of showing a form', () => {
		const html = renderToString(<CapSection cap={{ kind: 'error', errorName: 'Boom' }} save={save} />)
		expect(html.replaceAll('<!-- -->', '')).toContain('The plan could not be read (Boom).')
		expect(html).not.toContain('<form')
	})
})
