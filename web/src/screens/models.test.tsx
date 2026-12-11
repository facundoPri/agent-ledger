// Server rendering of the Models screen on synthetic rows: what reads on screen in `$` and in Tokens.
import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { parseHash } from '@/shell/route'
import type { IsoDay } from '@/shell/filters'
import { fixtureSnapshot, type ResolvedFilters } from '@/shell/snapshot'
import { ModelsScreen } from './models'
import { coreOf } from './models/fixture'

const filters = (unit: 'usd' | 'tokens'): ResolvedFilters => ({
	range: { from: '2026-11-01' as IsoDay, to: '2026-11-27' as IsoDay },
	harnesses: new Set(['claude', 'codex']),
	repo: { kind: 'all' },
	unit,
	priced: true,
})

const core = coreOf([
	{ model: 'claude-sonnet-5-5', effort: 'high', tokens: 25, usd: 1 },
	{ model: 'claude-sonnet-5-5', effort: 'xhigh', tokens: 55, usd: 3 },
	{ model: 'claude-sonnet-5-5', effort: 'medium', tokens: 20, usd: 1 },
	{ model: 'claude-sonnet-5-5', effort: 'high', role: 'subagent', tokens: 80, usd: 50 },
	{ model: 'claude-sonnet-5-5', effort: 'medium', role: 'subagent', tokens: 20, usd: 1 },
	{ model: 'claude-opus-5-5', effort: 'medium', tokens: 100, usd: 20 },
	{ model: 'claude-opus-5-5', effort: 'medium', role: 'subagent', tokens: 100, usd: 20 },
	{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'max', tokens: 30, usd: null },
	{ model: 'claude-opus-5-5', effort: 'unknown', tokens: 10, usd: 1, requests: 2 },
])

const render = (unit: 'usd' | 'tokens') =>
	renderToString(<ModelsScreen route={parseHash('#models')} filters={filters(unit)} snapshot={fixtureSnapshot(0)} core={core} today={'2026-11-27' as IsoDay} plan={{ kind: 'loading' }} onFilters={() => undefined} />).replaceAll('<!-- -->', '')

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
/** The wide layout only; the narrow blocks carry the same rows. */
const table = (html: string) => html.slice(html.indexOf('<table'), html.indexOf('</table>'))
const renderCore = (c: ReturnType<typeof coreOf>, unit: 'usd' | 'tokens') =>
	renderToString(<ModelsScreen route={parseHash('#models')} filters={filters(unit)} snapshot={fixtureSnapshot(0)} core={c} today={'2026-11-27' as IsoDay} plan={{ kind: 'loading' }} onFilters={() => undefined} />).replaceAll('<!-- -->', '')
/** The narrow blocks: everything after the wide table. */
const narrow = (html: string) => {
	expect(html).toContain('</table>')
	return html.slice(html.indexOf('</table>'))
}
/** The aria labels of the bars, which carry each part and its share. */
const bars = (html: string) => [...html.matchAll(/aria-label="(By effort|Dollars by kind|Tokens by kind): ([^"]*)"/g)].map((m) => `${m[1]}: ${m[2]}`)

describe('Models screen', () => {
	test('the total in dollars and the role split open the screen, with no subtitle under the title', () => {
		const html = render('usd')
		expect(text(html)).toMatch(/Models \$97\.00 30 tok .* main 27% · subagents 73%/)
		expect(html).toMatch(/data-basis="noPrice"[^>]*>.*?30 tok/)
		expect(html).not.toMatch(/<h1[^>]*>Models<\/h1>\s*<p/)
	})

	test('Main agent and Subagents rows show for the model whose roles differ, and only for it', () => {
		const rows = [...table(render('usd')).matchAll(/<th scope="row"[^>]*>(.*?)<\/th>/g)].map((m) => text(m[1]!).trim())
		expect(rows).toEqual(['sonnet-5-5', 'Main agent', 'Subagents', 'opus-5-5'])
	})

	test('$: the unpriced model is folded as no price with its tokens, never as $0', () => {
		const html = text(render('usd'))
		expect(html).toContain('1 model has no price (30 tok)')
		expect(html).not.toContain('gpt-6.2-sol')
		expect(html).not.toMatch(/\$0\.00/)
	})

	test('Tokens: every model is a row in tokens, with no dollar figure, and nothing is folded', () => {
		const html = text(render('tokens'))
		expect(html).toContain('gpt-6.2-sol')
		expect(html).not.toContain('has no price')
		expect(html).not.toMatch(/\$|\/ 1M/)
		expect(html.indexOf('opus-5-5')).toBeLessThan(html.indexOf('sonnet-5-5'))
	})

	test('the narrow sub-rows carry their amount and their effort bar', () => {
		expect(text(narrow(render('usd')))).toMatch(/Main agent \$5\.00 Subagents \$51\.00/)
		expect(bars(narrow(render('usd'))).length).toBe(2 + 2)
	})

	test('the sub-rows are the same in $ and in Tokens', () => {
		expect(text(table(render('tokens'))).match(/Main agent/g)).toHaveLength(1)
	})

	test('each row splits by effort in proportion, leaving out the efforts it never used', () => {
		const html = table(render('usd'))
		expect(bars(html)).toContain('By effort: medium 4%, high 91%, xhigh 5%')
		expect(bars(html)).toContain('By effort: medium 98%, unknown effort 2%')
		expect(bars(table(render('tokens')))).toContain('By effort: medium 20%, high 53%, xhigh 28%')
	})

	test('effort coverage shows only when some requests have none', () => {
		expect(text(render('usd'))).toMatch(/Effort recorded on 80\.0% of requests/)
		const full = coreOf([{ model: 'claude-opus-5-5', effort: 'high', tokens: 10, usd: 1 }])
		expect(text(renderCore(full, 'usd'))).not.toContain('Effort recorded')
	})

	test('a priced model\'s effort with no price is left out of its dollars bar and marked on the row', () => {
		const partly = coreOf([
			{ model: 'claude-opus-5-5', effort: 'high', tokens: 100, usd: 10 },
			{ model: 'claude-opus-5-5', effort: 'xhigh', tokens: 40, usd: null },
		])
		const html = table(renderCore(partly, 'usd'))
		expect(text(html)).toMatch(/opus-5-5 \$10\.00 40 tok/)
		expect(bars(html)).toEqual(['By effort: high 100%'])
		const legend = (unit: 'usd' | 'tokens') => [...renderCore(partly, unit).matchAll(/<span><span class="ck-dot"[^>]*><\/span>([^<]+)<\/span>/g)].map((m) => m[1])
		expect(legend('usd')).toEqual(['high'])
		expect(legend('tokens')).toEqual(['high', 'xhigh'])
	})

	test('auto-review and automation show as other roles, named in a tooltip, only when they spent', () => {
		const withReview = coreOf([
			{ model: 'gpt-6.2-sol', effort: 'high', tokens: 90, usd: 9 },
			{ model: 'gpt-6.2-sol', effort: 'high', role: 'auto-review', tokens: 10, usd: 1 },
		])
		const html = renderCore(withReview, 'usd')
		expect(text(html)).toContain('main 90% · other 10%')
		expect(text(html)).not.toContain('subagents 0%')
		expect(html).toContain('title="Auto-review and automation threads: neither the main agent nor a subagent."')
		expect(text(render('usd'))).not.toContain('other ')
	})

	test('$: each priced row shows its share of the priced total once, wide and narrow, and the fold shows none', () => {
		const html = render('usd')
		expect(text(table(html))).toMatch(/sonnet-5-5 \$56\.00 58% .*opus-5-5 \$41\.00 42%/)
		expect(text(narrow(html))).toMatch(/sonnet-5-5 \$56\.00 58%/)
		expect(text(table(html)).match(/58%/g)).toHaveLength(1)
		expect(text(html)).toMatch(/1 model has no price \(30 tok\)/)
	})

	test('Tokens: shares are of all tokens, with "<1%" for a model that exists but rounds to 0', () => {
		const tiny = coreOf([
			{ model: 'claude-opus-5-5', effort: 'high', tokens: 10_000, usd: 10 },
			{ model: 'claude-sonnet-5-5', effort: 'high', tokens: 10, usd: 1 },
		])
		const html = renderCore(tiny, 'tokens')
		expect(text(table(html))).toMatch(/opus-5-5 10\.0K tok 100% .*sonnet-5-5 10 tok &lt;1%/)
		expect(text(html)).toContain('main 100%')
	})

	test('with nothing priced in `$`, the header shows the unpriced tokens and no $0', () => {
		const unpriced = coreOf([{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'max', tokens: 2_000, usd: null }])
		const html = renderCore(unpriced, 'usd')
		expect(text(html)).toContain('2.00K tok')
		expect(html).not.toContain('$0')
	})

	describe('rate and kinds', () => {
		const mix = coreOf([
			{ model: 'claude-opus-5-5', effort: 'high', tokens: 1_000_000, usd: 30, kinds: { uncached: 100_000, cacheRead: 800_000, cacheWrite: 50_000, usdUncached: 5, usdCacheRead: 6, usdCacheWrite: 4 } },
			{ model: 'claude-sonnet-5-5', effort: 'high', tokens: 3_000_000, usd: 10, kinds: { uncached: 300_000, cacheRead: 2_400_000, cacheWrite: 150_000, usdUncached: 1, usdCacheRead: 2, usdCacheWrite: 1 } },
			{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'max', tokens: 500_000, usd: null },
		])

		test('the blended rate and each model\'s rate show in $ only', () => {
			expect(text(renderCore(mix, 'usd'))).toMatch(/Models \$40\.00 .*\$10\.00 \/ 1M tokens/)
			expect(text(table(renderCore(mix, 'usd')))).toMatch(/opus-5-5 \$30\.00 75% \$30\.00 .*sonnet-5-5 \$10\.00 25% \$3\.33/)
			expect(text(narrow(renderCore(mix, 'usd')))).toMatch(/\$30\.00 \/ 1M/)
			expect(text(renderCore(mix, 'tokens'))).not.toContain('/ 1M')
		})

		test('one bar splits the total by kind in the chosen unit', () => {
			expect(bars(renderCore(mix, 'usd'))).toContain('Dollars by kind: Cache read 20%, Cache write 13%, Uncached input 15%, Output 53%')
			const tokens = bars(renderCore(mix, 'tokens'))
			expect(tokens.find((b) => b.startsWith('Tokens by kind'))).toMatch(/^Tokens by kind: Cache read \d+%/)
			expect(tokens.some((b) => b.startsWith('Dollars by kind'))).toBe(false)
		})
	})

	test('an empty filter says so instead of a $0 table', () => {
		const html = renderToString(<ModelsScreen route={parseHash('#models')} filters={filters('usd')} snapshot={fixtureSnapshot(0)} core={coreOf([])} today={'2026-11-27' as IsoDay} plan={{ kind: 'loading' }} onFilters={() => undefined} />)
		expect(html).toContain('Nothing in this filter.')
		expect(html).not.toContain('$0')
	})
})
