import { afterEach, assert, mountWorker, test, type TestWorker } from 'orca/testing'
import { LEDGER_SUMMARY_COMMAND } from './protocol.ts'
import * as workerModule from './worker.ts'

let worker: TestWorker | undefined

afterEach(async () => {
	await worker?.deactivate()
	worker = undefined
})

test('answers ledger.ping with a passing runtime probe', async () => {
	worker = await mountWorker(workerModule)
	const result = await worker.request('ledger.ping')

	assert.equal(result.ok, true)
	assert.equal(result.nodeSupported, true)
	assert.ok(result.nodeMajor >= 24)
	assert.equal(result.checks.sqlite.status, 'ok')
	assert.equal(result.checks.zstd.status, 'ok')
	assert.equal(result.checks.workerThreads.status, 'ok')
	assert.equal(result.checks.readOnlyWriteRefusal.status, 'ok')
	assert.deepEqual(worker.refusals, [])
})

test('registers ledger.summary command', async () => {
	worker = await mountWorker(workerModule)
	const summary = await worker.command(LEDGER_SUMMARY_COMMAND)

	assert.equal(typeof summary, 'string')
	assert.ok(String(summary).length > 0)
	assert.deepEqual(worker.refusals, [])
})
