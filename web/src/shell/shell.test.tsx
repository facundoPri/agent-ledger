// Server rendering of the whole shell: each route shows its title, and nothing of the v1 panel is left.
import { renderToString } from 'react-dom/server'
import type { CorePart } from '../../../src/engine/snapshot.ts'
import { describe, expect, test, vi } from 'vitest'
import { Basis } from './basis'
import { DEFAULT_FILTERS, type Filters, type IsoDay } from './filters'
import { parseHash } from './route'
import type { ScreenProps } from './screen'
import { Shell } from './shell'
import { fixtureSnapshot } from './snapshot'

// Screens that read the host import it; outside a browser its import would open an EventSource. Effects never run here.
vi.mock('@/orca', () => ({ host: {} }))
const toolsProps = vi.hoisted(() => [] as ScreenProps[])
vi.mock('@/screens/tools', () => ({
	ToolsScreen: (props: ScreenProps) => {
		toolsProps.push(props)
		return <h1>Tools</h1>
	},
}))

const snapshot = fixtureSnapshot(new Date(2026, 10, 27, 15).getTime())
const columns = { day: [], harness: [], subscription: [], model: [], effort: [], role: [], repo: [], requests: [], uncached: [], cacheRead: [], cacheWrite: [], output: [], usd: [], unpriced: [], usdUncached: [], usdCacheRead: [], usdCacheWrite: [] }
const dims = { day: [], harness: [], subscription: [], model: [], effort: [], role: [], repo: [] }
const core = { part: 'core', version: 'v', builtAt: snapshot.asOf, timeZone: 'UTC', dims, daily: columns, subscriptions: [], coverage: [], priceWarnings: [] } satisfies CorePart
const render = (hash: string, filters: Filters = DEFAULT_FILTERS) => renderToString(<Shell route={parseHash(hash)} filters={filters} today={'2026-11-27' as IsoDay} snapshot={snapshot} core={core} onFilters={() => undefined} />).replaceAll('<!-- -->', '')
const title = (html: string) => /<h1[^>]*>(.*?)<\/h1>/.exec(html)?.[1]

describe('shell', () => {
	test.each([
		['#plan', 'Plan'],
		['#models', 'Models'],
		['#sessions', 'Sessions'],
		['#tools', 'Tools'],
		['#repos', 'Repos'],
		['#settings', 'Settings'],
		// The list stays the page; the session opens beside it, and a request or a tool call in a dialog over it.
		['#sessions/s1', 'Sessions', 'aria-label="Loading the session"'],
		['#sessions/s1/req/r4', 'Sessions', '<dialog tabindex="-1" aria-label="Request"'],
		['#sessions/s1/call/sp2', 'Sessions', '<dialog tabindex="-1" aria-label="Tool call"'],
	])('%s renders the title %s with fixtures', (hash, expected, mark?: string) => {
		const html = render(hash)
		expect(title(html)).toBe(expected)
		if (mark !== undefined) expect(html).toContain(mark)
	})

	test.each(['#plan', '#models', '#sessions', '#repos', '#settings'])('%s keeps its h1 for screen readers only, since the nav names the screen', (hash) => {
		expect(/<h1([^>]*)>/.exec(render(hash))?.[1]).toContain('sr-only')
	})

	test('one navigation row with the five screens, the current one marked', () => {
		const html = render('#tools')
		const links = [...html.matchAll(/<a href="#\w+"([^>]*)>(\w+)<\/a>/g)].map((m) => [m[2], m[1]!.includes('aria-current="page"')])
		expect(links.slice(0, 5)).toEqual([
			['Plan', false],
			['Models', false],
			['Sessions', false],
			['Tools', true],
			['Repos', false],
		])
	})

	test('no v1 screens, refresh button, menu or export', () => {
		const html = render('#plan')
		for (const gone of ['Waste', 'Cache', 'Tickets', 'Refresh', 'aria-label="More"', 'Export']) expect(html).not.toContain(gone)
	})

	test('footer holds freshness only, and no sample mark', () => {
		const html = render('#models')
		const footer = /<footer[^>]*>(.*?)<\/footer>/.exec(html)?.[1] ?? ''
		expect(footer).toContain('Data as of Nov 27, 15:00')
		expect(footer).not.toContain('<a ')
		expect(html).not.toContain('data-basis="sample"')
	})

	test('footer says dollars are USD list prices with the table date, and drops it in Tokens', () => {
		const dated = (hash: string, filters?: Filters) => renderToString(<Shell route={parseHash(hash)} filters={filters ?? DEFAULT_FILTERS} today={'2026-11-27' as IsoDay} snapshot={snapshot} core={{ ...core, pricesAsOf: '2026-11-27' }} onFilters={() => undefined} />).replaceAll('<!-- -->', '')
		const footerOf = (html: string) => /<footer[^>]*>(.*?)<\/footer>/.exec(html)?.[1] ?? ''
		expect(footerOf(dated('#models'))).toContain('Dollars are API-equivalent in USD at list prices of Nov 27, not a bill.')
		const tokens = footerOf(dated('#models', { ...DEFAULT_FILTERS, unit: 'tokens' }))
		expect(tokens).toContain('Data as of')
		expect(tokens).not.toContain('Dollars')
		const undated = footerOf(renderToString(<Shell route={parseHash('#models')} filters={DEFAULT_FILTERS} today={'2026-11-27' as IsoDay} snapshot={snapshot} core={{ ...core, pricesAsOf: null }} onFilters={() => undefined} />).replaceAll('<!-- -->', ''))
		expect(undated).toContain('list prices, not a bill')
	})

	test('a gear at the end of the nav row opens Settings, named for screen readers and current on Settings', () => {
		const gear = (html: string) => /<a href="#settings"[^>]*>/.exec(html)?.[0] ?? ''
		expect(gear(render('#models'))).toContain('aria-label="Settings"')
		expect(gear(render('#models'))).not.toContain('aria-current')
		expect(gear(render('#settings'))).toContain('aria-current="page"')
		expect([...render('#settings').matchAll(/href="#settings"/g)]).toHaveLength(1)
		const tabs = /<nav aria-label="Screens"[^>]*>(.*?)<\/nav>/.exec(render('#settings'))?.[1] ?? ''
		expect(tabs).toContain('href="#plan"')
		expect(tabs).not.toContain('aria-current')
	})

	test('filter triggers keep their visible state in their accessible name', () => {
		const html = render('#models')
		expect(html).toMatch(/<span class="sr-only">Range: <\/span>.*?Nov 1 – 27/)
		expect(html).toMatch(/<span class="sr-only">Filters: <\/span>/)
		for (const name of ['Repository', 'Harness']) expect(html).toContain(`<span class="sr-only">${name}: </span>`)
		const triggers = [...html.matchAll(/<button[^>]*popovertarget[^>]*>/gi)].map((m) => m[0])
		expect(triggers).toHaveLength(3)
		for (const tag of triggers) expect(tag).not.toContain('aria-label=')
	})

	test('$ is disabled when nothing in the filter has a price, and the screen gets tokens', () => {
		const codexOnly = { ...DEFAULT_FILTERS, harnesses: ['codex'] }
		const html = render('#models', codexOnly)
		expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*disabled=""[^>]*aria-describedby="[^"]+"[^>]*><span aria-hidden="true">\$<\/span><span class="sr-only">\$ Dollars<\/span>/)
		expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Tokens<\/button>/)
		expect(html).toContain('Nothing in this filter has a price')
		expect(render('#models')).not.toContain('Nothing in this filter has a price')
	})

	test('Plan opens on Limits and Usage', () => {
		const one = Object.fromEntries(Object.keys(columns).map((k) => [k, [0]])) as unknown as CorePart['daily']
		const filled = { ...core, dims: { ...dims, day: ['2026-11-27'], harness: ['claude'], subscription: [null], model: ['m'], effort: [null], role: ['main'], repo: [null] }, daily: one } as unknown as CorePart
		const html = renderToString(<Shell route={parseHash('#plan')} filters={DEFAULT_FILTERS} today={'2026-11-27' as IsoDay} snapshot={snapshot} core={filled} onFilters={() => undefined} />).replaceAll('<!-- -->', '')
		expect(html).toMatch(/Reading limits…[\s\S]*Usage/)
	})

	test('a screen gets the core part and can change the filters', () => {
		const onFilters = vi.fn()
		toolsProps.length = 0
		renderToString(<Shell route={parseHash('#tools')} filters={DEFAULT_FILTERS} today={'2026-11-27' as IsoDay} snapshot={snapshot} core={core} onFilters={onFilters} />)
		const props = toolsProps.at(-1)!
		expect(props.core).toBe(core)
		props.onFilters({ unit: 'tokens' })
		expect(onFilters).toHaveBeenCalledWith({ unit: 'tokens' })
	})

	test('a Basis mark needs its explanation', () => {
		// @ts-expect-error explain is required
		const missing = <Basis kind="estimated">12%</Basis>
		expect(missing).toBeTruthy()
		const html = renderToString(<Basis kind="estimated" explain="From the last read, 6 h old.">12%</Basis>)
		expect(html).toMatch(/aria-describedby="([^"]+)"/)
		expect(html).toContain('role="tooltip"')
		expect(html).toContain('From the last read, 6 h old.')
	})

	test('an empty ledger says so on every screen but Settings, and a filter with no match does not', () => {
		const empty = { ...snapshot, repoDays: [] }
		const line = 'No sessions yet. Run an agent, then come back.'
		const renderEmpty = (hash: string, filters: Filters = DEFAULT_FILTERS) => renderToString(<Shell route={parseHash(hash)} filters={filters} today={'2026-11-27' as IsoDay} snapshot={empty} core={core} onFilters={() => undefined} />)
		for (const hash of ['#models', '#sessions', '#tools', '#repos', '#sessions/s1']) expect(renderEmpty(hash)).toContain(line)
		expect(renderEmpty('#settings')).not.toContain(line)
		expect(renderEmpty('#settings')).toContain('href="#plan"')
		const nothing = { ...DEFAULT_FILTERS, range: { kind: 'exact' as const, from: '2020-01-01' as IsoDay, to: '2020-01-02' as IsoDay } }
		expect(render('#models', nothing)).not.toContain(line)
	})
})
