// Server rendering of Plan on the synthetic fixtures: what the reader sees in each case of v2-screens.md, "Plan".
import { renderToString } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import { resolveRange, type IsoDay, type RepoFilter, type Unit } from '@/shell/filters'
import { windowCore } from '@/shell/windows'
import { PlanBody } from '../plan'
import { planFixture, type Scenario } from './fixtures'

vi.mock('@/orca', () => ({ host: { request: async () => ({}), on: () => ({ dispose() {} }) } }))

const NOW = new Date(2026, 10, 26, 15).getTime()
const today = '2026-11-26' as IsoDay

function render(opts: { empty?: boolean; scenario?: Scenario; harnesses?: string[]; unit?: Unit; wide?: boolean; repo?: RepoFilter; partlyPriced?: boolean } = {}) {
	const f = planFixture(NOW, opts.scenario ?? 'full')
	if (opts.partlyPriced) {
		f.core.daily.usd.forEach((u, i) => {
			if (u === null || u <= 0) return
			f.core.daily.requests[i] = 4
			f.core.daily.unpriced[i] = 1
		})
	}
	const core = opts.empty ? { ...f.core, daily: Object.fromEntries(Object.keys(f.core.daily).map((k) => [k, []])) as unknown as typeof f.core.daily, dims: { ...f.core.dims, harness: [] } } : f.core
	const filters = { range: resolveRange({ kind: 'preset', preset: 'this-month' }, today), harnesses: new Set(opts.harnesses ?? ['claude', 'codex']), repo: opts.repo ?? { kind: 'all' as const }, unit: opts.unit ?? 'usd', priced: true }
	return renderToString(<PlanBody core={core} hourly={f.hourly} plan={{ kind: 'ready', plan: f.plan, timeZone: 'UTC', errorName: null }} sessions={f.sessions} filters={filters} today={today} now={NOW} wide={opts.wide ?? true} onPickDay={() => undefined} />).replaceAll('<!-- -->', '')
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

describe('Plan', () => {
	test('an empty ledger with subscriptions keeps Limits and says there are no sessions in place of Usage', () => {
		const t = text(render({ empty: true, harnesses: [] }))
		expect(t).toMatch(/Limits per account, right now.*Claude Max 20x/)
		expect(t).toContain('No sessions yet. Run an agent, then come back.')
		expect(t).not.toMatch(/Usage|Where it went|NaN/)
	})

	test('an empty ledger with no subscription is the one line alone', () => {
		const f = planFixture(NOW, 'full')
		const core = { ...f.core, daily: Object.fromEntries(Object.keys(f.core.daily).map((k) => [k, []])) as never, subscriptions: [] }
		const filters = { range: resolveRange({ kind: 'preset', preset: 'this-month' }, today), harnesses: new Set<string>(), repo: { kind: 'all' as const }, unit: 'usd' as Unit, priced: true }
		const plan = { ...f.plan, subscriptions: [] }
		const html = renderToString(<PlanBody core={core} hourly={null} plan={{ kind: 'ready', plan, timeZone: 'UTC', errorName: null }} filters={filters} today={today} now={NOW} wide onPickDay={() => undefined} />)
		expect(text(html.replaceAll('<!-- -->', '')).trim()).toBe('Plan No sessions yet. Run an agent, then come back.')
	})

	test('Limits: a row per subscription with 5 h and Week meters, the monthly cap, and the account mark', () => {
		const t = text(render({ harnesses: ['claude', 'codex', 'opencode'] }))
		expect(t).toContain('Limits per account, right now')
		expect(t).toMatch(/Claude Max 20x .*5 h .*Week /)
		expect(t).toMatch(/Codex Plus/)
		expect(t).toMatch(/Acme Enterprise \(Claude Team\) resets Dec 1 Period \d+% → \d+% by Dec 1 \$\d+ of \$300 · \$\d+ left/)
		expect(t).toContain('Not shown, no activity in 30 days: opencode')
	})

	test('a 40-minute-old Claude app reading shows no percent: no current reading, the spend and the reset, and where readings come from', () => {
		const html = render({ harnesses: ['claude'] })
		const t = text(html).split('Acme')[0]!
		expect(html).toMatch(/data-basis="missing"[^>]*>no current reading/)
		expect(html).toContain('The last reading, from Claude app, is 40m old')
		expect(html).toContain('only to an interactive claude session')
		expect(html).not.toMatch(/agent-ledger /)
		expect(t).toMatch(/5 h \$[\d,.]+ here since \d\d:\d\d .*? – resets/)
		expect(html).toContain('API-equivalent cost of this machine')
		const windows = t.split('Fable')[0]!
		expect(windows).not.toMatch(/\d+%/)
		expect(t).not.toMatch(/~|estimated/)
		// The Fable cap of the same old reading is a floor, with when it was read.
		expect(t).toMatch(/Fable ≥ ?41%.* resets /)
		expect(html).toContain('a cap only rises until it resets')
	})

	test('with no reading at all the Claude row shows no meter and no number', () => {
		const html = render({ scenario: 'no-readings', harnesses: ['claude'] })
		expect(html).toMatch(/data-basis="missing"[^>]*>no reading/)
		expect(text(html)).not.toMatch(/5 h ~?\d+%/)
		expect(html).not.toMatch(/agent-ledger /)
	})

	test('a fresh statusline reading shows plain numbers, with the source in small text', () => {
		const t = text(render({ scenario: 'statusline', harnesses: ['claude'] }))
		expect(t).toMatch(/statusline, 3m ago/)
		expect(t).toMatch(/5 h 12%/)
		expect(t).toMatch(/Week 66%/)
		expect(t).not.toMatch(/~\d|estimated/)
	})

	test('a plan read only in its weekly window has no 5 h meter, chart or strip', () => {
		const t = text(render({ scenario: 'weekly-only', harnesses: ['claude'] }))
		expect(t).toContain('Enterprise')
		expect(t).toContain('Week')
		expect(t).toContain('Weekly window')
		expect(t).not.toMatch(/5 h/)
	})

	test('wide: the burndown of the most committed subscription is open, with Total | By model', () => {
		const html = render()
		expect(html).toContain('Weekly window')
		expect(html).toMatch(/aria-pressed="true"[^>]*>Total<\/button><button[^>]*>By model/)
	})

	test('narrow: the 5 h and weekly burndowns show without a tap, stacked; a monthly detail waits for one; no Where it went', () => {
		const html = render({ scenario: 'statusline', wide: false, harnesses: ['claude'] })
		expect(html).toContain('5 h window')
		expect(html).toContain('Weekly window')
		expect(html.indexOf('5 h window')).toBeLessThan(html.indexOf('Weekly window'))
		expect(html).not.toContain('This month')
		expect(html).not.toContain('Where it went')
		expect(render()).toContain('Where it went')
	})

	test('a monthly plan without windows shows the period meter and a burndown of the cap left', () => {
		const t = text(render({ scenario: 'monthly', harnesses: ['claude'] }))
		expect(t).toMatch(/Period \d+%/)
		expect(t).toContain('This month')
		expect(t).toContain('Cap left')
		expect(t).toContain('Even pace')
	})

	test('a capped plan in dollars: consumed, cap, percent, remaining, pace, projection, days left and the reset date', () => {
		const t = text(render({ scenario: 'enterprise-usd', harnesses: ['claude'] }))
		expect(t).toMatch(/Acme Enterprise \(Claude Team\) resets Dec \d+ Period \d+% (→ \d+% by Dec \d+|out by [A-Z][a-z]{2} \d+|cap reached) \$[\d,]+ of \$[\d,]+ · \$[\d,]+ left · ~ \$[\d.,]+\/day now/)
		expect(t).toMatch(/\d+ days? left/)
		expect(t).toContain('This period')
		expect(t).not.toMatch(/[\d.]+[KMB] of [\d.]+[KMB] tokens/)
	})

	test('a capped plan in tokens reads in tokens whatever the unit switch says, and says what a token cap counts', () => {
		const html = render({ scenario: 'enterprise-tokens', harnesses: ['claude'], unit: 'usd' })
		const t = text(html)
		expect(t).toMatch(/Period \d+% (→ \d+% by Dec \d+|out by [A-Z][a-z]{2} \d+|cap reached) [\d.]+[KMB] of [\d.]+[KMB] tokens[^·]*· [\d.]+[KMB] left · ~ [\d.]+[KMB]\/day now/)
		expect(html).toContain('A token cap counts every token kind: input, output, cache read and cache write.')
		expect(html).toContain('aria-label="Period used of the cap, in tokens"')
		expect(t).toContain('This period')
		const tokens = text(render({ scenario: 'enterprise-tokens', harnesses: ['claude'], unit: 'tokens' }))
		expect(tokens).toMatch(/[\d.]+[KMB] of [\d.]+[KMB] tokens/)
	})

	test('missing prices read "no price" with tokens, never $0', () => {
		const t = text(render())
		expect(t).toMatch(/Codex: no price, [\d.]+[KMB] tok/)
		expect(t).not.toMatch(/Codex \$0/)
	})

	test('Usage: total, change against the prior period, month-end figure marked estimated, the views and the heatmap', () => {
		const html = render()
		const t = text(html)
		expect(t).toMatch(/Usage \$[\d,]+ [↑↓] \d+% vs prior 26 d/)
		expect(html).toMatch(/aria-pressed="false" aria-label="Compare with the prior 26 days"[^>]*>[↑↓] \d+% vs prior 26 d/)
		expect(html).toMatch(/data-basis="estimated"[^>]*>.*?by Nov 30/)
		for (const v of ['Per day', 'Cumulative', 'Total', 'By model', 'Grid']) expect(t).toContain(v)
		expect(t).not.toContain('Stacked')
		expect(t).toContain('By weekday and hour')
	})

	test('Usage: dollars per 1M tokens with its change, and the formula in its popover', () => {
		const html = render()
		expect(text(html)).toMatch(/Usage \$[\d,]+ .*?\$\d+\.\d\d \/ 1M tokens .*?[↑↓] \d+%/)
		expect(text(html)).not.toMatch(/~ \$\d+\.\d\d \/ 1M/)
		expect(html).toContain('Priced dollars per 1M priced tokens')
		expect(html).not.toContain('An estimate')
	})

	test('a partly priced row makes the rate an estimate: the ~ mark and the popover say so', () => {
		const html = render({ partlyPriced: true })
		expect(text(html)).toMatch(/~ \$\d+\.\d\d \/ 1M tokens/)
		expect(html).toContain('An estimate: some rows are partly priced.')
	})

	test('the rate is a dollar figure, so Tokens mode leaves it out, and so does a range with nothing priced', () => {
		expect(text(render({ unit: 'tokens' }))).not.toContain('/ 1M tokens')
		expect(text(render({ harnesses: ['codex'] }))).not.toContain('/ 1M tokens')
	})

	test('in dollars, a harness with no price is in neither chart: the bars and the running total skip it', () => {
		const html = render()
		expect(html).not.toMatch(/data-band="codex"|data-bucket[^>]*codex/)
		expect(text(html)).not.toMatch(/Codex \$0/)
	})

	test('Tokens mode adds the token mix', () => {
		const t = text(render({ unit: 'tokens' }))
		for (const k of ['Input', 'Output', 'Cache read', 'Cache write']) expect(t).toContain(k)
	})

	test('with a repo chosen, Limits say they are not per repo', () => {
		expect(text(render({ repo: { kind: 'repo', id: 'agent-ledger' } }))).toContain('Limits are not per repo.')
	})

	test('no refresh, no retry text, no conclusion sentences', () => {
		const t = text(render())
		for (const gone of ['Refresh', 'retry', 'You should', 'consider']) expect(t).not.toContain(gone)
	})

	test('a window preset cuts Usage to the window, while Limits stay per account: the monthly cap counts the whole month', () => {
		const f = planFixture(NOW, 'full')
		const range = resolveRange({ kind: 'preset', preset: 'weekly-window' }, today, { 'five-hour-window': null, 'weekly-window': { fromMs: NOW - 5 * 3_600_000, toMs: NOW + 3_600_000 } })
		const cut = windowCore(f.core, f.hourly, range)
		const filters = { range, harnesses: new Set(['claude', 'codex']), repo: { kind: 'all' as const }, unit: 'usd' as Unit, priced: true }
		const html = renderToString(<PlanBody core={cut} wholeCore={f.core} hourly={f.hourly} plan={{ kind: 'ready', plan: f.plan, timeZone: 'UTC', errorName: null }} sessions={f.sessions} filters={filters} today={today} now={NOW} wide onPickDay={() => undefined} />).replaceAll('<!-- -->', '')
		const period = (t: string) => t.match(/Period \d+% .*?\$[\d.,]+ of \$300/)?.[0]
		expect(period(text(render()))).toBeDefined()
		expect(period(text(html))).toBe(period(text(render())))
		expect(text(html)).not.toContain('No sessions yet')
	})
})
