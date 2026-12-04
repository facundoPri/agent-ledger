// The call text: hidden until asked for, shown as plain text, and one line for every answer without text.
import type { ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import { CallText, noteFor, Part, visible } from './call-text'

vi.mock('@/orca', () => ({ host: {} }))

const html = (node: ReactElement) => renderToString(node).replace(/<!-- -->/g, '')

describe('call text', () => {
	test('is hidden by default: a button, no text, no request', () => {
		const out = html(<CallText sessionId="s" spanId="t" />)
		expect(out).toContain('Show text')
		expect(out).toContain('Nothing is stored')
		expect(out).not.toContain('<p')
		expect(out).not.toContain('<pre')
	})

	test('shows text as plain text, never as markup', () => {
		const out = html(<Part title="Result" part={{ kind: 'text', text: '<img src=x onerror=alert(1)> **bold**', cut: 0 }} missing="" />)
		expect(out).toContain('&lt;img src=x onerror=alert(1)&gt; **bold**')
		expect(out).not.toContain('<img')
		expect(out).not.toContain('Cut after')
	})

	test('control characters and bidi overrides are shown as pictures, line breaks and tabs stay', () => {
		expect(visible('\u001b[31mred\u001b[0m\u0007\u0000 a\tb\nc \u202eevil\u007f')).toBe('\u241b[31mred\u241b[0m\u2407\u2400 a\tb\nc \ufffdevil\u2421')
	})

	test('says the text was cut and by how much', () => {
		const out = html(<Part title="Result" part={{ kind: 'text', text: 'a'.repeat(20_000), cut: 1_234_567 }} missing="" />)
		expect(out).toContain('Cut after 20,000 characters. 1,234,567 more not shown.')
	})

	test('a binary result and a missing side get one line, not bytes', () => {
		expect(html(<Part title="Result" part={{ kind: 'binary' }} missing="" />)).toContain('Not text')
		expect(html(<Part title="Result" part={{ kind: 'none' }} missing="No result is in the transcript yet." />)).toContain('No result is in the transcript yet.')
	})

	test('every answer without text has its line', () => {
		expect(noteFor({ status: 'gone' })).toBe('The transcript is no longer on disk.')
		expect(noteFor({ status: 'unsupported', provider: 'codex' })).toBe('Not available for Codex yet.')
		expect(noteFor({ status: 'error', errorName: 'EACCES' })).toContain('EACCES')
		expect(noteFor({ status: 'ready', input: { kind: 'none' }, output: { kind: 'none' } })).toBeNull()
	})
})
