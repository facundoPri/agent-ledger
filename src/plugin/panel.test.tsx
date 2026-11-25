import {
	afterEach,
	assert,
	hostError,
	mockHost,
	mount,
	test,
	type TestPanel,
} from 'orca/testing'
import type { RuntimeProbe } from '../runtime.ts'
import * as panelModule from './panel.tsx'

let panel: TestPanel | undefined

afterEach(() => {
	panel?.unmount()
	panel = undefined
})

const okProbe: RuntimeProbe = {
	ok: true,
	nodeVersion: '24.22.1',
	nodeMajor: 24,
	nodeSupported: true,
	checks: {
		sqlite: { status: 'ok' },
		zstd: { status: 'ok' },
		workerThreads: { status: 'ok' },
		readOnlyWriteRefusal: { status: 'ok' },
	},
}

test('renders runtime probe results in a KeyValue', async () => {
	const host = mockHost({
		requests: {
			'ledger.ping': () => okProbe,
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])

	const kv = panel.find({ type: 'KeyValue' })
	assert.ok(kv)
	assert.ok(panel.find({ type: 'Badge', text: 'ok' }))
})

test('renders an error callout when ledger.ping fails', async () => {
	const host = mockHost({
		requests: {
			'ledger.ping': () => {
				throw hostError('unavailable', 'worker down')
			},
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
	assert.ok(panel.find({ type: 'Callout' }))
	assert.ok(panel.find({ text: /unavailable/ }))
})
