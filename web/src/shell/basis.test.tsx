import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { Chip, Figure, Term } from '@/screens/sessions/ui'
import { Basis } from './basis'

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
