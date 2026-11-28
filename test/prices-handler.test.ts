import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadPriceTable, parsePriceOverrides } from '../src/prices/load.ts'
import { applyPriceChange, parsePricesInput, registerPricesHandler, serializePriceOverrides, writePriceChange, type PriceChange } from '../src/plugin/prices-handler.ts'
import type { PricesResponse } from '../src/plugin/protocol.ts'

const NOW = Date.UTC(2026, 10, 28, 12)
const table = loadPriceTable({ overridesPath: null }).snapshots
const edit = (model: string, tier: 'input' | 'output' | 'cacheRead', usdPerMTok: number | null, long = false): PriceChange => ({ kind: 'edit', edit: { model, tier, long, usdPerMTok } })

async function withHome<T>(fn: (path: string) => Promise<T> | T): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-prices-handler-'))
	try {
		return await fn(join(dir, 'ledger', 'prices.local.json'))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

const readFile = (path: string) => parsePriceOverrides(JSON.parse(readFileSync(path, 'utf8')))

test('input: a read, an edit, a reset; anything else is invalid_params', () => {
	assert.equal(parsePricesInput({}), null)
	assert.equal(parsePricesInput(undefined), null)
	assert.deepEqual(parsePricesInput({ reset: 'gemini-3-pro' }), { kind: 'reset', model: 'gemini-3-pro' })
	assert.deepEqual(parsePricesInput({ edit: { model: 'gpt-6.2-sol', tier: 'output', long: true, usdPerMTok: 12.5 } }), edit('gpt-6.2-sol', 'output', 12.5, true))
	const bad: unknown[] = [
		[],
		{ edit: {}, reset: 'x' },
		{ reset: '' },
		{ edit: { model: 'm', tier: 'reasoning', long: false, usdPerMTok: 1 } },
		{ edit: { model: 'm', tier: 'input', long: 'no', usdPerMTok: 1 } },
		{ edit: { model: 'm', tier: 'input', long: false, usdPerMTok: -1 } },
		{ edit: { model: 'm', tier: 'input', long: false, usdPerMTok: Number.NaN } },
		{ edit: { model: 'm', tier: 'input', long: false, usdPerMTok: 10_001 } },
		{ edit: { model: 'm', tier: 'input', long: false, usdPerMTok: '3' } },
		{ edit: { model: 'm'.repeat(201), tier: 'input', long: false, usdPerMTok: 1 } },
	]
	for (const input of bad) assert.throws(() => parsePricesInput(input), (error: Error & { code?: string }) => error.code === 'invalid_params', JSON.stringify(input))
})

test('a change keeps the file to real edits: the table rate or an empty value drops the override', () => {
	const setAt = new Date(NOW).toISOString()
	let overrides = applyPriceChange({}, table, edit('claude-opus-5-5', 'input', 5), setAt)
	assert.deepEqual(overrides['claude-opus-5-5']?.tiers.input, { usdPerMTok: 5, setAt })
	overrides = applyPriceChange(overrides, table, edit('claude-opus-5-5', 'input', 4), setAt)
	assert.equal(Object.hasOwn(overrides, 'claude-opus-5-5'), false, '4 is the table rate')
	overrides = applyPriceChange(overrides, table, edit('gemini-3-pro', 'input', 1.25), setAt)
	overrides = applyPriceChange(overrides, table, edit('gemini-3-pro', 'input', null), setAt)
	assert.deepEqual(Object.keys(overrides), [])
})

test('long-context rates need a threshold: the table has one for GPT, none for an unlisted model', () => {
	const setAt = new Date(NOW).toISOString()
	const overrides = applyPriceChange({}, table, edit('gpt-6.2-sol', 'output', 20, true), setAt)
	assert.deepEqual(overrides['gpt-6.2-sol']?.largePrompt, { above: null, tiers: { output: { usdPerMTok: 20, setAt } } })
	assert.throws(() => applyPriceChange({}, table, edit('gemini-3-pro', 'input', 2, true), setAt), /no long-context threshold/)
	const priced = loadPriceTable({ overridesPath: null })
	assert.ok(priced.snapshots.length > 0)
})

test('serialized overrides read back equal, and a reset drops only that model', () => {
	const setAt = new Date(NOW).toISOString()
	let overrides = applyPriceChange({}, table, edit('gpt-6.2-sol', 'output', 20, true), setAt)
	overrides = applyPriceChange(overrides, table, edit('gemini-3-pro', 'cacheRead', 0.3), setAt)
	assert.deepEqual(parsePriceOverrides(JSON.parse(serializePriceOverrides(overrides))), overrides)
	const reset = applyPriceChange(overrides, table, { kind: 'reset', model: 'gpt-6.2-sol' }, setAt)
	assert.deepEqual(Object.keys(reset), ['gemini-3-pro'])
})

test('a write publishes a private file through rename, and the table prices with it', () =>
	withHome(async (path) => {
		assert.equal(await writePriceChange(path, table, edit('gemini-3-pro', 'input', 1.25), NOW), true)
		assert.equal(await writePriceChange(path, table, edit('gemini-3-pro', 'input', 1.25), NOW + 1), false, 'same value: no write')
		assert.equal(statSync(path).mode & 0o777, 0o600)
		assert.deepEqual(readdirSync(join(path, '..')).sort(), ['prices.local.json'], 'no temp or lock file left')
		const priced = loadPriceTable({ overridesPath: path })
		assert.deepEqual(priced.warnings, [])
		assert.notEqual(priced.version, loadPriceTable({ overridesPath: null }).version, 'the price version moves')
		assert.equal(priced.snapshots.at(-1)?.models['gemini-3-pro']?.input, 1.25)
	}))

test('a malformed file is never replaced: the edit fails and the bytes stay', () =>
	withHome(async (path) => {
		await writePriceChange(path, table, edit('gemini-3-pro', 'input', 1), NOW)
		for (const text of ['{ not json', JSON.stringify({ version: 1, models: { m: { input: { usdPerMTok: -1, setAt: '2026-11-27T00:00:00Z' } } } })]) {
			writeFileSync(path, text)
			await assert.rejects(writePriceChange(path, table, edit('gemini-3-pro', 'output', 2), NOW), { name: 'PriceOverridesMalformed' })
			assert.equal(readFileSync(path, 'utf8'), text)
		}
	}))

test('concurrent writes from two writers both land', () =>
	withHome(async (path) => {
		await Promise.all([
			writePriceChange(path, table, edit('gemini-3-pro', 'input', 1), NOW),
			writePriceChange(path, table, edit('gemini-3-pro', 'output', 5), NOW),
			writePriceChange(path, table, edit('big-pickle', 'input', 0.5), NOW),
		])
		const overrides = readFile(path)
		assert.equal(overrides['gemini-3-pro']?.tiers.input?.usdPerMTok, 1)
		assert.equal(overrides['gemini-3-pro']?.tiers.output?.usdPerMTok, 5)
		assert.equal(overrides['big-pickle']?.tiers.input?.usdPerMTok, 0.5)
	}))

function fakeOrca() {
	let handler: ((input: unknown) => Promise<PricesResponse>) | null = null
	return {
		orca: { panels: { handle: (_name: string, fn: (input: unknown) => Promise<PricesResponse>) => ((handler = fn), { dispose() {} }) } } as never,
		call: (input: unknown) => handler!(input),
	}
}

test('the handler answers in arrival order, rebuilds after a change, and reports a malformed file as an error', () =>
	withHome(async (path) => {
		const { orca, call } = fakeOrca()
		let rebuilds = 0
		const tracked: Promise<unknown>[] = []
		registerPricesHandler(orca, { overridesPath: () => path, now: () => NOW, disposed: () => false, changed: () => void (rebuilds += 1), track: (work) => (tracked.push(work), work) })

		const [first, read] = await Promise.all([call({ edit: { model: 'gemini-3-pro', tier: 'input', long: false, usdPerMTok: 2 } }), call({})])
		assert.equal(first.status, 'ready')
		assert.equal(read.status, 'ready')
		const row = read.status === 'ready' ? read.rows.find((r) => r.model === 'gemini-3-pro') : undefined
		assert.equal(row?.overrides.input?.usdPerMTok, 2, 'a read sent after an edit sees it')
		assert.equal(row?.table, null)
		assert.equal(rebuilds, 1)
		assert.equal(tracked.length, 1, 'only writes are held for deactivate')

		const opus = read.status === 'ready' ? read.rows.find((r) => r.model === 'claude-opus-5-5') : undefined
		assert.equal(opus?.table?.rates.input, 4)
		assert.equal(opus?.table?.source, 'Anthropic list prices')

		await call({ edit: { model: 'gemini-3-pro', tier: 'input', long: false, usdPerMTok: 2 } })
		assert.equal(rebuilds, 1, 'an edit that changes nothing does not rebuild')

		writeFileSync(path, '{')
		const failed = await call({ reset: 'gemini-3-pro' })
		assert.deepEqual(failed, { status: 'error', errorName: 'PriceOverridesMalformed' })
		const after = await call({})
		assert.equal(after.status === 'ready' && after.warnings.includes('overrides_malformed'), true)
		await assert.rejects(call({ edit: { model: 'gemini-3-pro', tier: 'input', long: false, usdPerMTok: -2 } }), { code: 'invalid_params' })
	}))

test('a hand-formatted file is left alone by a change that changes nothing, and other top-level keys are never dropped', () =>
	withHome(async (path) => {
		await writePriceChange(path, table, edit('gemini-3-pro', 'input', 1), NOW)
		const compact = JSON.stringify(JSON.parse(readFileSync(path, 'utf8')))
		writeFileSync(path, compact)
		assert.equal(await writePriceChange(path, table, edit('claude-opus-5-5', 'input', null), NOW), false)
		assert.equal(readFileSync(path, 'utf8'), compact)

		writeFileSync(path, JSON.stringify({ $schema: 'x', version: 1, note: 'keep me', models: {} }))
		assert.equal(await writePriceChange(path, table, edit('gemini-3-pro', 'input', 2), NOW), true)
		const kept = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
		assert.equal(kept.note, 'keep me')
		assert.equal(kept.$schema, 'x')
		assert.equal(readFile(path)['gemini-3-pro']?.tiers.input?.usdPerMTok, 2)
	}))

test('any model id the loader accepts can be edited and reset; control characters cannot', () => {
	assert.deepEqual(parsePricesInput({ reset: 'my model' }), { kind: 'reset', model: 'my model' })
	assert.throws(() => parsePricesInput({ reset: 'a\nb' }), { code: 'invalid_params' })
	assert.throws(() => parsePricesInput({ reset: '   ' }), { code: 'invalid_params' })
})
