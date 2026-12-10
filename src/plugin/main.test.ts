import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { afterEach, assert, beforeEach, mountWorker, test, type TestWorker } from 'orca/testing'
import { unsupportedRuntimeMessage } from '../runtime-floor.ts'
import * as entry from './main.ts'
import { LEDGER_SUMMARY_COMMAND, STATUS_BAR_ITEM_ID } from './protocol.ts'

const ENV_KEYS = ['HOME', 'AGENT_LEDGER_HOME', 'AGENT_LEDGER_ORCA_DIR', 'AGENT_LEDGER_CLAUDE_DIR'] as const
let worker: TestWorker | undefined
let root: string | undefined
let saved: Record<string, string | undefined> = {}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'agent-ledger-entry-test-'))
	saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
	for (const key of ENV_KEYS) {
		const dir = join(root, key.toLowerCase())
		mkdirSync(dir, { recursive: true })
		process.env[key] = dir
	}
})

afterEach(async () => {
	await worker?.deactivate()
	worker = undefined
	mock.restoreAll()
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key]
		else process.env[key] = saved[key]
	}
	if (root) rmSync(root, { recursive: true, force: true })
	root = undefined
})

test('a Node run with node:sqlite turned off loads the entry and reports the gap', () => {
	const script = `
		const entry = await import(${JSON.stringify(new URL('./main.ts', import.meta.url).href)})
		const handlers = new Map()
		const bar = []
		const noop = { dispose() {} }
		await entry.default({
			panels: { handle: (name, handler) => (handlers.set(name, handler), noop) },
			commands: { register: (id, handler) => (handlers.set(id, handler), noop) },
			host: { has: () => true, call: async (method, params) => void bar.push(params) },
			log() {},
		})
		console.log(JSON.stringify({ runtime: await handlers.get('runtime')(), view: handlers.has('view'), bar: bar[0]?.text }))
	`
	const out = execFileSync(process.execPath, ['--no-experimental-sqlite', '--no-warnings', '--input-type=module', '-e', script], { encoding: 'utf8' })
	const seen = JSON.parse(out) as { runtime: { status: string; missing: string[] }; view: boolean; bar: string }
	assert.equal(seen.runtime.status, 'unsupported_runtime')
	assert.deepEqual(seen.runtime.missing, ['sqlite'])
	assert.equal(seen.view, false)
	assert.equal(seen.bar, 'ledger: update Orca')
})

test('without node:sqlite the entry answers unsupported_runtime, sets the status bar and the summary, and loads no ledger', async () => {
	const builtin = process.getBuiltinModule
	mock.method(process, 'getBuiltinModule', (id: string) => (id === 'node:sqlite' ? undefined : builtin(id)))
	worker = await mountWorker(entry)

	const answer = await worker.request('runtime')
	assert.deepEqual(answer, { status: 'unsupported_runtime', nodeVersion: process.versions.node, missing: ['sqlite'] })
	const bar = worker.host.callsOf('statusBar.update').at(-1) as { id: string; text: string; tone: string; tooltip: string }
	assert.equal(bar.id, STATUS_BAR_ITEM_ID)
	assert.equal(bar.text, 'ledger: update Orca')
	assert.equal(bar.tone, 'warning')
	assert.equal(bar.tooltip, unsupportedRuntimeMessage(process.versions.node, ['sqlite']))
	assert.equal(await worker.command(LEDGER_SUMMARY_COMMAND), bar.tooltip)
	await assert.rejects(worker.request('view', { name: 'summary' }))
})

test('on a supported Node the entry answers supported and loads the ledger behind it', async () => {
	worker = await mountWorker(entry)
	assert.deepEqual(await worker.request('runtime'), { status: 'supported' })
	const view = await worker.request('view', { name: 'summary' })
	assert.ok(view.status === 'syncing' || view.status === 'ready')
})

test('a deactivate while the ledger is still importing starts no ledger', async () => {
	const pending = entry.default(mockOrca())
	await entry.deactivate()
	await pending
	assert.equal(handled.has('view'), false)
})

const handled = new Map<string, unknown>()
function mockOrca(): Parameters<typeof entry.default>[0] {
	handled.clear()
	const noop = { dispose() {} }
	return {
		panels: { handle: (name: string, handler: unknown) => (handled.set(name, handler), { dispose: () => handled.delete(name) }) },
		commands: { register: () => noop },
		events: { on: () => noop },
		host: { has: () => false },
		log() {},
	} as never
}
