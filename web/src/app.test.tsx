import { renderToString } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import { UnsupportedRuntime } from './app'

vi.mock('@/orca', () => ({ host: {} }))

describe('UnsupportedRuntime', () => {
	test('says what the Node lacks and to update Orca', () => {
		const html = renderToString(<UnsupportedRuntime nodeVersion="22.3.0" missing={['node', 'sqlite', 'zstd']} />)
		expect(html).toContain('Update Orca to use Agent Ledger')
		expect(html).toContain('This Orca runs Node 22.3.0, which lacks node:sqlite and zstd in node:zlib. Update Orca to its latest version')
	})

	test('a Node that has both modules but is too old is named without a list of gaps', () => {
		const html = renderToString(<UnsupportedRuntime nodeVersion="23.11.0" missing={['node']} />)
		expect(html).toContain('This Orca runs Node 23.11.0. Update Orca')
	})
})
