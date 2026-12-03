import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { Chip, Figure, Term } from '@/screens/sessions/ui'
import { Basis } from './basis'
import { placement } from './place'

const tooltip = (html: string) => /<div[^>]*role="tooltip"[^>]*>/.exec(html)?.[0] ?? ''

describe('the explanation popover', () => {
	test('wraps its text and stays within 280 px, even inside a truncated figure', () => {
		const html = renderToString(
			<Figure label="Active">
				<Basis kind="estimated" explain="From the gaps between requests and tool calls: about ±5%.">
					48m 06s
				</Basis>
			</Figure>,
		)
		const classes = tooltip(html)
		expect(html).toContain('truncate')
		expect(classes).toContain('whitespace-normal')
		expect(classes).toContain('max-w-[min(280px,calc(100vw-16px))]')
		expect(classes).toContain('font-normal')
		expect(classes).toContain('overflow-x-hidden')
		expect(classes).toContain('max-h-[calc(100vh-16px)]')
	})

	test('Term and Chip explain through the popover, not the native title', () => {
		const term = renderToString(<Term explain="Cache read over the prompt.">Hit rate</Term>)
		const chip = renderToString(<Chip title="Waits over 30 minutes.">+2h idle</Chip>)
		for (const html of [term, chip]) {
			expect(html).not.toMatch(/\stitle=/)
			expect(html).toContain('role="tooltip"')
			expect(html).toContain('aria-describedby=')
		}
		expect(term).toContain('Cache read over the prompt.')
		expect(chip).toContain('Waits over 30 minutes.')
	})

	test('a Chip without an explanation is plain text', () => {
		expect(renderToString(<Chip>whole</Chip>)).not.toContain('role="tooltip"')
	})
})

describe('placement', () => {
	const viewport = { width: 360, height: 640 }
	const size = { width: 280, height: 60 }
	const trigger = (top: number, left = 20) => ({ left, right: left + 60, top, bottom: top + 20 })

	test('opens under the trigger when there is room', () => {
		expect(placement(trigger(100), size, viewport)).toEqual({ left: 20, top: 126 })
	})

	test('opens above when there is no room below and there is above', () => {
		expect(placement(trigger(600), size, viewport).top).toBe(600 - 6 - 60)
	})

	test('stays under when it fits in neither direction, pulled up so its bottom edge is visible', () => {
		expect(placement(trigger(20), { width: 280, height: 300 }, { width: 360, height: 320 }).top).toBe(12)
	})

	test('never starts above the viewport, even when taller than it', () => {
		expect(placement(trigger(20), { width: 280, height: 700 }, viewport).top).toBe(8)
	})

	test('stays inside the viewport on both sides', () => {
		expect(placement(trigger(100, 300), size, viewport).left).toBe(360 - 280 - 8)
		expect(placement(trigger(100, 0), size, viewport, 'end').left).toBe(8)
	})
})
