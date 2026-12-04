// Server rendering of the Tools section: a row that toggles and holds marks must not nest buttons.
import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import { ToolsSection } from './detail'

const detail = {
	spans: {
		bucketMs: 1_000,
		toolCalls: 4,
		marks: 3,
		dims: { thread: ['main', 'sub'], cls: ['git', 'browser'], family: ['shell', 'mcp'] },
		rows: { thread: [0, 0, 1], cls: [0, 1, 1], start: [1_100, 1_200, 1_600], end: [1_200, 1_900, 1_700], n: [1, 2, 1], ms: [100, 600, 100], errors: [0, 1, 0], slowest: ['t1', 't3', 't4'], slowestMs: [100, 500, 100], resultTokens: [50, 9_000, 200], inputTokens: [10, 100, 0], inputUnknown: [0, 0, 1], largest: ['t1', 't2', 't4'], largestTokens: [50, 8_000, 200] },
	},
} as unknown as SessionDetail

/** How many buttons open while another is still open. */
function nestedButtons(html: string): number {
	let depth = 0
	let nested = 0
	for (const m of html.matchAll(/<(\/?)button\b/g)) {
		if (m[1] === '/') depth -= 1
		else {
			if (depth > 0) nested += 1
			depth += 1
		}
	}
	return nested
}

const render = (view: 'time' | 'tokens') => renderToString(<ToolsSection detail={detail} openCall={() => {}} stretch={null} initialView={view} />)

describe('tools section', () => {
	for (const view of ['time', 'tokens'] as const) {
		test(`${view} view: no button holds another button`, () => {
			const html = render(view)
			expect(html).toContain('aria-expanded')
			expect(nestedButtons(html)).toBe(0)
		})
	}

	test('tokens view: the row toggle comes before the figures, which stay buttons of their own', () => {
		const html = render('tokens')
		expect(html).toContain('data-basis')
		expect(html.indexOf('aria-expanded')).toBeLessThan(html.indexOf('data-basis'))
	})
})
