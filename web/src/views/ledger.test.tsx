// Renders every ledger view against views the real worker builds from the synthetic test fixtures (via the dev
// bridge), in each load state. Server rendering is enough to catch thrown renders and missing fields.
import type { ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { beforeAll, describe, expect, test } from 'vitest'
import type { LedgerView, ViewName, ViewResponse } from '../../../src/plugin/protocol.ts'
import { TooltipProvider } from '@/components/ui/tooltip'
import { buildRequestInput, firstPageOutcome, type ViewQuery, type ViewState } from '@/data/view-state'
import { startBridge } from '../../dev/bridge.ts'
import { CachePanel, SkillsPanel, SummaryPanel, ToolsPanel, WastePanel, WorkPanel } from './ledger'

const NAMES: readonly ViewName[] = ['waste', 'summary', 'cache', 'tools', 'skills', 'work']
const views = new Map<ViewName, LedgerView>()

const queryOf = (name: ViewName): ViewQuery => ({ name, range: 'all', workspaceId: 'all', by: 'tool', unusedOnly: false })

beforeAll(async () => {
	const bridge = await startBridge('fixtures')
	for (const name of NAMES) {
		let response: ViewResponse | null = null
		for (let attempt = 0; attempt < 100; attempt += 1) {
			response = (await bridge.request('view', buildRequestInput(queryOf(name)))) as ViewResponse
			if (response.status === 'ready') break
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		const outcome = firstPageOutcome(queryOf(name), response!)
		if (outcome.kind !== 'state' || outcome.state.kind !== 'ready') throw new Error(`${name} never became ready`)
		views.set(name, outcome.state.data)
	}
})

const noop = () => undefined

function panel(name: ViewName, state: ViewState): ReactElement {
	const paging = { state, onRetry: noop, onLoadMore: noop }
	switch (name) {
		case 'waste':
			return <WastePanel {...paging} />
		case 'summary':
			return <SummaryPanel {...paging} />
		case 'cache':
			return <CachePanel {...paging} />
		case 'tools':
			return <ToolsPanel {...paging} by="tool" onByChange={noop} />
		case 'skills':
			return <SkillsPanel {...paging} unusedOnly={false} onUnusedOnlyChange={noop} />
		case 'work':
			return <WorkPanel {...paging} />
	}
}

const render = (name: ViewName, state: ViewState) => renderToString(<TooltipProvider>{panel(name, state)}</TooltipProvider>)

describe.each(NAMES)('%s view', (name) => {
	test('loading, syncing and error states say what is happening', () => {
		expect(render(name, { kind: 'loading' })).toContain('Loading')
		expect(render(name, { kind: 'syncing' })).toContain('Scanning local transcripts')
		const error = render(name, { kind: 'error', code: 'boom_code' })
		expect(error).toContain('boom_code')
		expect(error).toContain('Retry')
	})

	test('a ready view renders its figures and the basis key; a stale one warns', () => {
		const data = views.get(name)!
		const html = render(name, { kind: 'ready', data, page: null, loadingMore: false, staleErrorCode: null })
		expect(html).toContain('= estimated')
		// The fixtures have no tool results, so tools shows its empty state; every other view shows dollar figures.
		expect(html).toContain(name === 'tools' ? 'No tool results found' : '$')
		const stale = render(name, { kind: 'ready', data, page: null, loadingMore: false, staleErrorCode: 'SyncFailed' })
		expect(stale).toContain('SyncFailed')
	})
})

test('a tools view for another grouping shows loading, never rows under the wrong heading', () => {
	const tools = views.get('tools')!
	const html = renderToString(
		<TooltipProvider>
			<ToolsPanel state={{ kind: 'ready', data: tools, page: null, loadingMore: false, staleErrorCode: null }} onRetry={noop} onLoadMore={noop} by="mcp" onByChange={noop} />
		</TooltipProvider>,
	)
	expect(html).toContain('Loading')
})
