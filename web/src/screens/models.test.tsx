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
	renderToString(<ModelsScreen route={parseHash('#models')} filters={filters(unit)} snapshot={fixtureSnapshot(0)} core={core} today={'2026-11-27' as IsoDay} onFilters={() => undefined} />).replaceAll('<!-- -->', '')

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
/** The wide layout only; the narrow blocks carry the same rows. */
const table = (html: string) => html.slice(html.indexOf('<table'), html.indexOf('</table>'))

describe('Models screen', () => {
	test('the total in dollars and the role split open the screen, with no subtitle under the title', () => {
		const html = render('usd')
		expect(text(html)).toMatch(/Models \$97\.00 30 tok .* main \$26\.00 27% · subagents \$71\.00 73%/)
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

	test('Tokens: every model is a row, shaded by tokens, and nothing is folded', () => {
		const html = text(render('tokens'))
		expect(html).toContain('gpt-6.2-sol')
		expect(html).not.toContain('no price')
		expect(html).toContain('shade = tokens')
		expect(html.indexOf('opus-5-5')).toBeLessThan(html.indexOf('sonnet-5-5'))
	})

	test('the sub-rows are the same in $ and in Tokens', () => {
		expect(text(table(render('tokens'))).match(/Main agent/g)).toHaveLength(1)
	})

	test('effort coverage of the range, and the unknown column it explains', () => {
		const html = text(render('usd'))
		expect(html).toMatch(/Effort recorded on 80\.0% of requests ?, the rest under unknown/)
		expect(html).toContain('unknown')
	})

	test('a priced model\'s effort with no price shows no price and its tokens, not an empty cell', () => {
		const partly = coreOf([
			{ model: 'claude-opus-5-5', effort: 'high', tokens: 100, usd: 10 },
			{ model: 'claude-opus-5-5', effort: 'xhigh', tokens: 40, usd: null },
		])
		const html = text(table(renderToString(<ModelsScreen route={parseHash('#models')} filters={filters('usd')} snapshot={fixtureSnapshot(0)} core={partly} today={'2026-11-27' as IsoDay} onFilters={() => undefined} />)))
		expect(html).toMatch(/opus-5-5 \$10\.00 40 tok .*100% \$10\.00 no price 40 tok/)
	})

	test('auto-review and automation show as other roles, named in a tooltip, only when they spent', () => {
		const withReview = coreOf([
			{ model: 'gpt-6.2-sol', effort: 'high', tokens: 90, usd: 9 },
			{ model: 'gpt-6.2-sol', effort: 'high', role: 'auto-review', tokens: 10, usd: 1 },
		])
		const html = renderToString(<ModelsScreen route={parseHash('#models')} filters={filters('usd')} snapshot={fixtureSnapshot(0)} core={withReview} today={'2026-11-27' as IsoDay} onFilters={() => undefined} />)
		expect(text(html)).toContain('main $9.00 90% · other $1.00 10%')
		expect(text(html)).not.toContain('subagents 0%')
		expect(html).toContain('title="Auto-review and automation threads: neither the main agent nor a subagent."')
		expect(text(render('usd'))).not.toContain('other ')
	})

	test('$: each priced row shows its share of the priced total, wide and narrow, and the fold shows none', () => {
		const html = render('usd')
		expect(text(table(html))).toMatch(/sonnet-5-5 \$56\.00 58% .*opus-5-5 \$41\.00 42%/)
		expect(text(html.slice(html.indexOf('min-[900px]:hidden')))).toMatch(/sonnet-5-5 \$56\.00 58% of total/)
		expect(text(table(html))).toContain('% of total')
		expect(text(html)).toMatch(/1 model has no price \(30 tok\) shade/)
	})

	test('Tokens: shares are of all tokens, with "<1%" for a model that exists but rounds to 0', () => {
		const tiny = coreOf([
			{ model: 'claude-opus-5-5', effort: 'high', tokens: 10_000, usd: 10 },
			{ model: 'claude-sonnet-5-5', effort: 'high', tokens: 10, usd: 1 },
		])
		const html = renderToString(<ModelsScreen route={parseHash('#models')} filters={filters('tokens')} snapshot={fixtureSnapshot(0)} core={tiny} today={'2026-11-27' as IsoDay} onFilters={() => undefined} />)
		expect(text(table(html))).toMatch(/opus-5-5 10\.0K tok 100% .*sonnet-5-5 10 tok &lt;1%/)
		expect(text(html)).toContain('main 10.0K 100%')
	})

	test('with nothing priced in `$`, the header shows the unpriced tokens and no $0', () => {
		const unpriced = coreOf([{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'max', tokens: 2_000, usd: null }])
		const html = renderToString(<ModelsScreen route={parseHash('#models')} filters={filters('usd')} snapshot={fixtureSnapshot(0)} core={unpriced} today={'2026-11-27' as IsoDay} onFilters={() => undefined} />)
		expect(text(html)).toContain('2.00K tok')
		expect(html).not.toContain('$0')
	})

	test('an empty filter says so instead of a $0 table', () => {
		const html = renderToString(<ModelsScreen route={parseHash('#models')} filters={filters('usd')} snapshot={fixtureSnapshot(0)} core={coreOf([])} today={'2026-11-27' as IsoDay} onFilters={() => undefined} />)
		expect(html).toContain('Nothing in this filter.')
		expect(html).not.toContain('$0')
	})
})
