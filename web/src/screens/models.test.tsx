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

describe('Models screen', () => {
	test('the total in dollars and the role split open the screen, with no subtitle under the title', () => {
		const html = render('usd')
		expect(text(html)).toMatch(/Models Nov 1 – 27 \$97\.00 main 27% · subagents 73%/)
		expect(html).not.toMatch(/<h1[^>]*>Models<\/h1>\s*<p/)
	})

	test('Main agent and Subagents rows show for the model whose roles differ, and only for it', () => {
		const html = text(render('usd'))
		expect(html.match(/Main agent/g)).toHaveLength(2)
		expect(html.match(/Subagents/g)).toHaveLength(2)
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
		expect(text(render('tokens')).match(/Main agent/g)).toHaveLength(2)
	})

	test('effort coverage of the range, and the unknown column it explains', () => {
		const html = text(render('usd'))
		expect(html).toMatch(/Effort recorded on 80\.0 % of requests ?, the rest under unknown/)
		expect(html).toContain('unknown')
	})

	test('an empty filter says so instead of a $0 table', () => {
		const html = renderToString(<ModelsScreen route={parseHash('#models')} filters={filters('usd')} snapshot={fixtureSnapshot(0)} core={coreOf([])} today={'2026-11-27' as IsoDay} onFilters={() => undefined} />)
		expect(html).toContain('Nothing in this filter.')
		expect(html).not.toContain('$0')
	})
})
