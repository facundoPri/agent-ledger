import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MessageChannel } from 'node:worker_threads'
import type { ModelId, Request } from '../src/domain.ts'
import { priceRequest } from '../src/engine/cost.ts'
import { serve, type ThreadResponse } from '../src/plugin/sync-thread.ts'
import { loadPriceTable, readAutoPrices } from '../src/prices/load.ts'
import { parsePriceFeed, PRICE_FEED_SOURCE, PRICE_FEED_URL, PRICE_REFRESH_INTERVAL_MS, priceRefreshEnabled, refreshPrices } from '../src/prices/refresh.ts'

const DAY = 86_400_000
const NOW = Date.UTC(2027, 0, 10, 12)

async function withHome(fn: (path: string, home: string) => Promise<void> | void): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-price-refresh-'))
	try {
		await fn(join(home, 'prices.auto.json'), home)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
}

type Entry = Record<string, unknown>

const claude = (input: number, output: number, extra: Entry = {}): Entry => ({
	litellm_provider: 'anthropic',
	mode: 'chat',
	input_cost_per_token: input / 1e6,
	output_cost_per_token: output / 1e6,
	cache_read_input_token_cost: (input * 0.05) / 1e6,
	cache_creation_input_token_cost: (input * 1.25) / 1e6,
	cache_creation_input_token_cost_above_1hr: (input * 2) / 1e6,
	...extra,
})

const gpt = (input: number, cached: number, output: number, long: readonly [number, number, number]): Entry => ({
	litellm_provider: 'openai',
	mode: 'chat',
	input_cost_per_token: input / 1e6,
	cache_read_input_token_cost: cached / 1e6,
	output_cost_per_token: output / 1e6,
	cache_creation_input_token_cost: (input * 1.25) / 1e6,
	input_cost_per_token_above_272k_tokens: long[0] / 1e6,
	cache_read_input_token_cost_above_272k_tokens: long[1] / 1e6,
	output_cost_per_token_above_272k_tokens: long[2] / 1e6,
	input_cost_per_token_above_272k_tokens_batches: 1e-9,
})

/** Matches the bundled tables, so only what a test adds is a change. */
const feed = (extra: Record<string, Entry> = {}): Record<string, unknown> => ({
	sample_spec: { mode: 'one of: chat, embedding', input_cost_per_token: 0 },
	'claude-opus-5-5': claude(4, 20),
	'claude-opus-5-6': claude(4, 20),
	'claude-sonnet-5-5': claude(2, 10),
	'claude-sonnet-5-6': claude(2, 10),
	'gpt-6.2-sol': gpt(2, 0.1, 10, [4, 0.2, 15]),
	'gpt-6.3-astra': gpt(8, 0.4, 40, [16, 0.8, 60]),
	...extra,
})

interface Call {
	readonly url: string
	readonly init: RequestInit
}

function answer(body: unknown, status = 200, calls: Call[] = []): typeof fetch {
	return (async (url: string, init: RequestInit) => {
		calls.push({ url, init })
		return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
	}) as unknown as typeof fetch
}

const offline = (async () => {
	throw new TypeError('fetch failed')
}) as unknown as typeof fetch

const request = (model: string, at: number, uncached = 1_000_000): Request =>
	({ model: model as ModelId, at, tokens: { uncached, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0 } }) as unknown as Request

const cost = (path: string, model: string, at: number, uncached?: number) => priceRequest(loadPriceTable({ overridesPath: null, autoPath: path }).snapshots, request(model, at, uncached)).costUsd

test('the feed gives provider list prices by plain id, dated ids included, and nothing it is unsure of', () => {
	const cards = parsePriceFeed(
		feed({
			'claude-nova-6-20270101': claude(3, 12),
			'claude-opus-5-5-20260922': claude(99, 99),
			'openrouter/anthropic/claude-nova-7': claude(3, 12, { litellm_provider: 'openrouter' }),
			'gpt-image-9': { ...gpt(1, 1, 1, [2, 2, 2]), mode: 'image_generation' },
			'gpt-two-steps': { ...gpt(1, 0.1, 2, [2, 0.2, 3]), input_cost_per_token_above_500k_tokens: 1e-5 },
			'gpt-no-output': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 1e-6 },
			'gpt-text-price': { ...gpt(1, 0.1, 2, [2, 0.2, 3]), input_cost_per_token: '0.000001' },
			'gpt-endless-step': { ...gpt(1, 0.1, 2, [2, 0.2, 3]), [`input_cost_per_token_above_${'9'.repeat(400)}k_tokens`]: 1e-6 },
			'gpt-unit-error': gpt(2_000_000, 1, 1, [2, 2, 2]),
		}),
	)
	assert.deepEqual(cards.get('claude-nova-6'), { input: 3, output: 12, cacheRead: 0.15, cacheWrite5m: 3.75, cacheWrite1h: 6, derived: [], largePrompt: null })
	assert.equal(cards.get('claude-opus-5-5')?.input, 4, 'the exact id wins over a dated one')
	assert.deepEqual(cards.get('gpt-6.3-astra')?.largePrompt, { above: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite5m: null, cacheWrite1h: null })
	for (const id of ['sample_spec', 'openrouter/anthropic/claude-nova-7', 'claude-nova-7', 'gpt-image-9', 'gpt-two-steps', 'gpt-no-output', 'gpt-text-price', 'gpt-unit-error']) assert.equal(cards.has(id), false, id)
})

test('a new model is priced once the feed lists it, usage recorded before that included', async () => {
	await withHome(async (path) => {
		const lastWeek = NOW - 7 * DAY
		assert.equal(cost(path, 'gpt-7-nova', lastWeek), null, 'unknown: unpriced, not guessed from gpt-6')
		const before = loadPriceTable({ overridesPath: null, autoPath: path })

		const calls: Call[] = []
		const result = await refreshPrices({ path, nowMs: NOW, fetch: answer(feed({ 'gpt-7-nova': gpt(3, 0.3, 9, [6, 0.6, 12]) }), 200, calls) })
		assert.deepEqual(result, { kind: 'checked', models: ['gpt-7-nova'] })
		assert.equal(cost(path, 'gpt-7-nova', lastWeek, 200_000), 0.6)
		assert.equal(cost(path, 'gpt-7-nova', lastWeek), 6, 'over 272K: the long-context rate')
		assert.equal(cost(path, 'gpt-7-nova-mini', NOW), null, 'a similar name stays unpriced')

		const after = loadPriceTable({ overridesPath: null, autoPath: path })
		assert.notEqual(after.version, before.version, 'the panel rebuilds')
		assert.equal(after.checkedAt, NOW)
		assert.equal(after.snapshots.at(-1)?.source, PRICE_FEED_SOURCE)
		assert.equal(after.snapshots.at(-1)?.asOf, '2027-01-10')

		assert.equal(calls.length, 1)
		assert.equal(calls[0]!.url, PRICE_FEED_URL)
		assert.deepEqual(Object.keys(calls[0]!.init).sort(), ['credentials', 'redirect', 'signal'], 'no header, body or query of ours')
		assert.equal(statSync(path).mode & 0o777, 0o600)
	})
})

test('a changed price counts from the day it was seen, and earlier usage keeps its dollars', async () => {
	await withHome(async (path) => {
		await refreshPrices({ path, nowMs: NOW, fetch: answer(feed({ 'claude-nova-6': claude(3, 12) })) })
		const later = NOW + 5 * DAY
		const result = await refreshPrices({ path, nowMs: later, fetch: answer(feed({ 'claude-nova-6': claude(2, 8), 'claude-opus-5-5': claude(3, 15) })) })
		assert.deepEqual(result, { kind: 'checked', models: ['claude-opus-5-5', 'claude-nova-6'] })
		assert.equal(cost(path, 'claude-nova-6', NOW - DAY), 3)
		assert.equal(cost(path, 'claude-nova-6', NOW + DAY), 3)
		assert.equal(cost(path, 'claude-nova-6', later), 2)
		assert.equal(cost(path, 'claude-opus-5-5', later - DAY), 4, 'bundled history stands')
		assert.equal(cost(path, 'claude-opus-5-5', later), 3)
	})
})

test('a check that finds nothing new moves the check date and not the price version', async () => {
	await withHome(async (path) => {
		await refreshPrices({ path, nowMs: NOW, fetch: answer(feed()) })
		const first = loadPriceTable({ overridesPath: null, autoPath: path })
		const next = NOW + PRICE_REFRESH_INTERVAL_MS
		assert.deepEqual(await refreshPrices({ path, nowMs: next - 1, fetch: offline }), { kind: 'fresh' }, 'at most one request a day')
		assert.deepEqual(await refreshPrices({ path, nowMs: next, fetch: answer(feed()) }), { kind: 'checked', models: [] })
		const second = loadPriceTable({ overridesPath: null, autoPath: path })
		assert.equal(second.checkedAt, next)
		assert.equal(second.version, first.version)
	})
})

test('offline, an error page or an implausible feed keeps the last good copy byte for byte', async () => {
	await withHome(async (path) => {
		assert.deepEqual(await refreshPrices({ path, nowMs: NOW, fetch: offline }), { kind: 'failed', code: 'network' })
		assert.equal(existsSync(path), false)
		assert.equal(cost(path, 'claude-opus-5-6', NOW), 4, 'the bundled table works offline from the first run')

		await refreshPrices({ path, nowMs: NOW, fetch: answer(feed({ 'claude-nova-6': claude(3, 12) })) })
		const good = readFileSync(path, 'utf8')
		const thousandfold = Object.fromEntries(Object.entries(feed()).map(([id, entry]) => [id, { ...(entry as Entry), input_cost_per_token: 1e-9 }]))
		const cases: [typeof fetch, string][] = [
			[offline, 'network'],
			[answer('gone', 503), 'http_503'],
			[answer('<html>'), 'bad_response'],
			[answer({}), 'bad_response'],
			[answer([]), 'bad_response'],
			[answer(thousandfold), 'bad_response'],
		]
		for (const [fetch, code] of cases) {
			assert.deepEqual(await refreshPrices({ path, nowMs: NOW + 2 * DAY, fetch }), { kind: 'failed', code })
			assert.equal(readFileSync(path, 'utf8'), good, code)
		}
		assert.equal(cost(path, 'claude-nova-6', NOW), 3)
		assert.deepEqual(readdirSync(join(path, '..')), ['prices.auto.json'], 'no temp or lock file left')
	})
})

test('a broken prices.auto.json falls back to the bundled table with a warning, and the next check replaces it', async () => {
	await withHome(async (path) => {
		for (const body of ['{ nope', '{}', JSON.stringify({ version: 1, checkedAt: 'x', snapshots: [] }), JSON.stringify({ version: 1, checkedAt: '2027-01-01', snapshots: [{ asOf: 'x' }] })]) {
			writeFileSync(path, body)
			const table = loadPriceTable({ overridesPath: null, autoPath: path })
			assert.deepEqual(table.warnings.map((w) => w.code), ['auto_prices_ignored'])
			assert.equal(table.version, loadPriceTable({ overridesPath: null, autoPath: null }).version)
		}
		assert.equal((await refreshPrices({ path, nowMs: NOW, fetch: answer(feed()) })).kind, 'checked')
		assert.equal(readAutoPrices(path).ignored, false)
	})
})

test('a price set by hand wins over the feed', async () => {
	await withHome(async (path, home) => {
		await refreshPrices({ path, nowMs: NOW, fetch: answer(feed({ 'claude-nova-6': claude(3, 12) })) })
		const overridesPath = join(home, 'prices.local.json')
		writeFileSync(overridesPath, JSON.stringify({ version: 1, models: { 'claude-nova-6': { input: { usdPerMTok: 1, setAt: '2027-01-01T00:00:00Z' } } } }))
		assert.equal(priceRequest(loadPriceTable({ overridesPath, autoPath: path }).snapshots, request('claude-nova-6', NOW)).costUsd, 1)
	})
})

test('the refresh is on unless config.json says prices.autoRefresh is false', async () => {
	await withHome((_, home) => {
		mkdirSync(home, { recursive: true })
		assert.equal(priceRefreshEnabled(home), true)
		writeFileSync(join(home, 'config.json'), '{"prices":{"autoRefresh":false}}')
		assert.equal(priceRefreshEnabled(home), false)
	})
})

test('a rate the feed adds is taken, and an entry that leaves out a known rate changes nothing', async () => {
	await withHome(async (path) => {
		const { cache_read_input_token_cost: _, ...noCacheRead } = claude(3, 12)
		await refreshPrices({ path, nowMs: NOW, fetch: answer(feed({ 'claude-nova-6': noCacheRead })) })
		const card = () => loadPriceTable({ overridesPath: null, autoPath: path }).snapshots.at(-1)!.models['claude-nova-6']!
		assert.equal(card().cacheRead, null)
		assert.deepEqual(await refreshPrices({ path, nowMs: NOW + DAY, fetch: answer(feed({ 'claude-nova-6': claude(3, 12) })) }), { kind: 'checked', models: ['claude-nova-6'] })
		assert.equal(card().cacheRead, 0.15)
		assert.deepEqual(await refreshPrices({ path, nowMs: NOW + 2 * DAY, fetch: answer(feed({ 'claude-nova-6': { ...noCacheRead, input_cost_per_token: 9e-6 } })) }), { kind: 'checked', models: [] })
		assert.equal(card().input, 3)
	})
})

test('a slow answer does not undo a check another process finished meanwhile', async () => {
	await withHome(async (path) => {
		const slow = (async () => {
			await refreshPrices({ path, nowMs: NOW + 1000, fetch: answer(feed({ 'claude-nova-6': claude(5, 20) })) })
			return new Response(JSON.stringify(feed({ 'claude-nova-6': claude(4, 16) })))
		}) as unknown as typeof fetch
		assert.deepEqual(await refreshPrices({ path, nowMs: NOW, fetch: slow }), { kind: 'fresh' })
		assert.equal(cost(path, 'claude-nova-6', NOW), 5)
	})
})

test('a price saved while the clock ran ahead does not hide the price of today', async () => {
	await withHome(async (path) => {
		await refreshPrices({ path, nowMs: NOW + 30 * DAY, fetch: answer(feed({ 'claude-opus-5-5': claude(3, 15) })) })
		assert.equal(cost(path, 'claude-opus-5-5', NOW), 4)
		await refreshPrices({ path, nowMs: NOW, fetch: answer(feed({ 'claude-opus-5-5': claude(3, 15) })) })
		assert.equal(cost(path, 'claude-opus-5-5', NOW), 3)
	})
})

test('a cancelled check writes nothing', async () => {
	await withHome(async (path) => {
		const controller = new AbortController()
		const stopping = (async () => {
			controller.abort()
			return new Response(JSON.stringify(feed({ 'claude-nova-6': claude(3, 12) })))
		}) as unknown as typeof fetch
		assert.equal((await refreshPrices({ path, nowMs: NOW, fetch: stopping, signal: controller.signal })).kind, 'failed')
		assert.equal(existsSync(path), false)
	})
})

test('a tick after any price change reloads what was priced with the old table', async () => {
	await withHome(async (path, home) => {
		const held = { home: process.env.AGENT_LEDGER_HOME, claude: process.env.AGENT_LEDGER_CLAUDE_DIR }
		process.env.AGENT_LEDGER_HOME = home
		process.env.AGENT_LEDGER_CLAUDE_DIR = join(home, 'claude')
		mkdirSync(join(home, 'claude'))
		const { port1, port2 } = new MessageChannel()
		try {
			serve(port2, { generation: 0, seq: 0 })
			let id = 0
			const send = (job: object) =>
				new Promise<ThreadResponse>((resolve) => {
					port1.once('message', resolve)
					port1.postMessage({ id: ++id, ...job })
				})
			const generation = async () => {
				const response = await send({ type: 'tick', force: false })
				assert.ok(response.ok && response.reply.type === 'tick')
				assert.equal(response.reply.errorName, null)
				return response.reply.generation
			}
			assert.equal(await generation(), 1)
			assert.equal(await generation(), 1, 'nothing changed')
			await refreshPrices({ path, nowMs: NOW, fetch: answer(feed({ 'claude-nova-6': claude(3, 12) })) })
			assert.equal(await generation(), 2)
			assert.equal(await generation(), 2)
			await send({ type: 'close' })
		} finally {
			port1.close()
			for (const [key, value] of [['AGENT_LEDGER_HOME', held.home], ['AGENT_LEDGER_CLAUDE_DIR', held.claude]] as const) {
				if (value === undefined) delete process.env[key]
				else process.env[key] = value
			}
		}
	})
})
