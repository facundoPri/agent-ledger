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

// The v1 plan cards talk to the host at import time; the shell only needs to place them.
vi.mock('@/views/plan', () => ({ PlanPanel: ({ provider }: { provider: string }) => <div data-plan-provider={provider} /> }))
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
const columns = { day: [], harness: [], subscription: [], model: [], effort: [], role: [], repo: [], requests: [], uncached: [], cacheRead: [], cacheWrite: [], output: [], usd: [], unpriced: [] }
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
		['#sessions/s1', 'Session s1'],
		['#sessions/s1/req/4', 'Request 4'],
		['#sessions/s1/call/sp2', 'Tool call sp2'],
	])('%s renders the title %s with fixtures', (hash, expected) => {
		expect(title(render(hash))).toBe(expected)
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

	test('footer holds freshness and a Settings link, and no sample mark', () => {
		const html = render('#models')
		expect(html).toMatch(/Data as of Nov 27, 15:00/)
		expect(html).not.toContain('data-basis="sample"')
		expect(html).toMatch(/<a href="#settings"[^>]*>Settings/)
		expect(render('#settings')).not.toContain('href="#settings"')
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

	test('Plan shows the Codex cards only when Codex is the only harness', () => {
		expect(render('#plan')).toContain('data-plan-provider="claude"')
		expect(render('#plan', { ...DEFAULT_FILTERS, harnesses: ['codex'] })).toContain('data-plan-provider="codex"')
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
})
