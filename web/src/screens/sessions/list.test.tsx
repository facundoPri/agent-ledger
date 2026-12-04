// Server rendering of the session rows: the second line, its order, and what it drops.
import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { modelPalette } from '@/charts/palette'
import { Ranking } from './list'
import type { SessionRow } from './list-model'

const base: SessionRow = { id: 's', harness: 'claude', repo: 'owner/app', worktree: 'wt', folder: null, start: new Date('2026-12-02T14:10:00').getTime(), end: new Date('2026-12-02T15:30:00').getTime(), activeMs: 72 * 60_000, subagents: 3, requests: 412, tokens: 5_000, cacheShare: 0.91, usd: 4.2, unpriced: 0, unpricedTokens: 0, rebuilds: 2, topModel: 'claude-opus-5-5', topClass: 'git', classes: [], skills: [], pr: 'owner/app#161' }
const total = { usd: 4.2, tokens: 5_000, unpriced: 0, unpricedTokens: 0 }
const render = (row: Partial<SessionRow>, unit: 'usd' | 'tokens' = 'usd') =>
	renderToString(<Ranking rows={[{ ...base, ...row }]} unit={unit} sort="spend" onSort={() => {}} palette={modelPalette(['claude-opus-5-5'])} selected={null} total={total} />).replace(/<!-- -->/g, '')
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')

describe('session row', () => {
	test('says what the session was, in a fixed order', () => {
		const out = text(render({}))
		expect(out).toContain('wt · #161')
		expect(out).not.toContain('Others')
		const from = out.indexOf('wt · #161')
		const order = ['app', 'Dec 2, 14:10', '1h 12m active', 'opus-5-5', '412 req', '3 subagents', '91% cached', '▼ 2', 'mostly git'].map((s) => out.indexOf(s, from))
		expect(order.every((i) => i >= 0)).toBe(true)
		expect(order).toEqual([...order].sort((a, b) => a - b))
	})

	test('items with nothing to say are dropped, and no repo reads No repo', () => {
		const out = text(render({ repo: null, worktree: null, pr: null, subagents: 0, rebuilds: 0, cacheShare: null }))
		expect(out).toContain('No repo')
		expect(text(render({ topClass: null }))).not.toContain('mostly')
		for (const gone of ['subagent', 'cached', '▼']) expect(out).not.toContain(gone)
	})

	test('a session with no repo is titled by its folder', () => {
		const out = text(render({ repo: null, worktree: null, pr: null, folder: '~/notes' }))
		expect(out).toContain('~/notes')
		expect(out).not.toContain('No repo')
	})

	test('tokens without a price sit on the second line, not glued to the dollars', () => {
		const html = render({ unpriced: 3, unpricedTokens: 2_800 })
		expect(html).toContain('+2.80K')
		expect(text(html)).not.toContain('$4.20 +2.80K')
	})

	test('a session with no price at all shows its tokens with the mark as its amount, once', () => {
		const out = text(render({ usd: null, unpriced: 5, unpricedTokens: 2_800, tokens: 2_800 }))
		expect(out.match(/2\.80K/g)).toHaveLength(1)
		expect(out).not.toContain('$0')
		expect(out).not.toContain('NaN')
	})

	test('a worktree without a PR is titled by the worktree alone, and equal to the repo name it is not doubled', () => {
		expect(text(render({ pr: null }))).toContain('wt ')
		const out = text(render({ worktree: 'app', pr: null }))
		expect(out).not.toContain('app · app')
		expect(out).not.toContain('undefined')
	})

	test('cache share is absent for a session with no prompt, never 0% or NaN', () => {
		const out = text(render({ cacheShare: null }))
		expect(out).not.toMatch(/cached|NaN|0%/)
	})
})
