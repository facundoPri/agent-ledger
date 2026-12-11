// Server rendering of the request drill-down: every kind row in the chosen unit, the other in its tooltip.
import { renderToString } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import type { RequestDetail } from '../../../../src/engine/session-detail.ts'
import { RequestDrill } from './drill'

// The real host opens an EventSource at import.
vi.mock('@/orca', () => ({ host: {} }))

const request = (partial: Partial<RequestDetail> = {}): RequestDetail =>
	({
		kind: 'request',
		version: 'v',
		sessionId: 's',
		id: 'r1',
		thread: 'main',
		threadLabel: 'main',
		at: Date.UTC(2026, 11, 3, 11, 1),
		timeBasis: 'own',
		gapMs: 3_000,
		model: 'claude-opus-5-5',
		effort: 'high',
		tokens: { uncached: 78, cacheRead: 205_000, cacheWrite5m: 6_240, cacheWrite1h: 0, output: 169, reasoning: 0 },
		prompt: 211_318,
		cacheReadShare: 0.97,
		usd: 0.0855,
		usdByKind: { uncached: 0.0003, cacheRead: 0.041, cacheWrite: 0.0312, output: 0.0034 },
		prevPrompt: 204_978,
		compaction: false,
		added: { base: 0, user: 0, tool_result: 6_340, skill_body: 0, skill_catalog: 0, injected: 0, compaction_summary: 0 },
		additions: [],
		break: null,
		called: [],
		readFirst: [],
		prev: null,
		next: null,
		prevRebuild: null,
		nextRebuild: null,
		...partial,
	}) as RequestDetail

const render = (r: RequestDetail, unit: 'usd' | 'tokens') =>
	renderToString(<RequestDrill state={{ kind: 'ready', answer: r, syncing: false }} unit={unit} hrefRequest={(id) => `#${id}`} hrefCall={(id) => `#${id}`} onClose={() => {}} />).replace(/<!-- -->/g, '')

/** The value cell of each kind row (the first four of the dialog): its text and its tooltip. */
const cells = (html: string) => [...html.matchAll(/<span class="text-right tabular-nums"(?: title="([^"]*)")?>([^<]*)<\/span>/g)].map((m) => [m[2]!.replace(/&lt;/g, '<'), m[1]?.replace(/&lt;/g, '<') ?? null]).slice(0, 4)

describe('request drill-down', () => {
	test('in dollars, every kind row shows dollars with its tokens in the tooltip', () => {
		const html = render(request(), 'usd')
		expect(cells(html)).toEqual([
			['<$0.01', '78 tok'],
			['$0.04', '205K tok'],
			['$0.03', '6.24K tok'],
			['<$0.01', '169 tok'],
		])
		expect(html).toContain('+6.34K since the previous')
	})

	test('in tokens, every kind row shows tokens with its dollars in the tooltip', () => {
		expect(cells(render(request(), 'tokens'))).toEqual([
			['78', '<$0.01'],
			['205K', '$0.04'],
			['6.24K', '$0.03'],
			['169', '<$0.01'],
		])
	})

	test('without a price the rows stay in tokens, with no tooltip', () => {
		expect(cells(render(request({ usd: null, usdByKind: null }), 'usd')).map((c) => c[1])).toEqual([null, null, null, null])
	})
})
