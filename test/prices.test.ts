import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import type { ModelId, Request, RequestId, ThreadId, TokenCounts } from '../src/domain.ts'
import {
	checkCostStatePrices,
	isPromoExpired,
	type ModelPriceCard,
	priceRequest,
	resolveRequestTierPrices,
	type PriceSnapshot,
} from '../src/engine/cost.ts'
import { createClaudeFixture } from './fixtures/make.ts'
import {
	loadPriceTable,
	PRICE_OVERRIDES_FILE_NAME,
	PRICE_OVERRIDES_FILE_VERSION,
} from '../src/prices/load.ts'

const GPT_TABLE_DAY = Date.UTC(2026, 10, 27)
const BEFORE_GPT_TABLE = Date.UTC(2026, 10, 20)
const AFTER_GPT_TABLE = Date.UTC(2026, 11, 5)
const SET_AT = '2026-11-27T15:00:00.000Z'

function withTempDir<T>(fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-prices-test-'))
	try {
		return fn(dir)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

function tokens(partial: Partial<TokenCounts>): TokenCounts {
	return { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0, ...partial }
}

function request(model: string, at: number, counts: Partial<TokenCounts>): Request {
	return {
		id: `req-${model}-${at}` as RequestId,
		thread: 'thread-1' as ThreadId,
		seq: 0,
		segment: 0,
		at,
		model: model as ModelId,
		tokens: tokens(counts),
		usageTrust: 'exact',
		replayOf: null,
		window: null,
	} as Request
}

function bundled(): readonly PriceSnapshot[] {
	return loadPriceTable({ overridesPath: null }).snapshots
}

function writeOverrides(dir: string, body: unknown): string {
	const path = join(dir, PRICE_OVERRIDES_FILE_NAME)
	writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
	return path
}

function overrideFile(models: Record<string, unknown>): unknown {
	return { version: PRICE_OVERRIDES_FILE_VERSION, models }
}

function entry(usdPerMTok: number): { usdPerMTok: number; setAt: string } {
	return { usdPerMTok, setAt: SET_AT }
}

// [model, input, cachedInput, output, longInput, longCachedInput, longOutput] per OpenAI's Standard tier page.
const OPENAI_TABLE: readonly (readonly [string, number, number, number, number | null, number | null, number | null])[] = [
	['gpt-6.2-astra', 8, 0.4, 40, 16, 0.8, 60],
	['gpt-6.2-sol', 2, 0.1, 10, 4, 0.2, 15],
	['gpt-6.1-sol', 2, 0.1, 10, 4, 0.2, 15],
	['gpt-6.1-terra', 1, 0.05, 5, 2, 0.1, 7.5],
	['gpt-6-astra', 10, 1, 50, 20, 2, 75],
	['gpt-6-sol', 2, 0.2, 10, 4, 0.4, 15],
	['gpt-6-luna', 0.1, 0.01, 0.5, 0.2, 0.02, 0.75],
	['gpt-5.6-sol', 4, 0.4, 20, 8, 0.8, 30],
	['gpt-5.6-terra', 2, 0.2, 12, 4, 0.4, 18],
	['gpt-5.6-luna', 0.2, 0.02, 1.2, 0.4, 0.04, 1.8],
	['gpt-5.5', 5, 0.5, 30, 10, 1, 45],
	['gpt-5.4', 2.5, 0.25, 15, 5, 0.5, 22.5],
	['gpt-5.4-mini', 0.75, 0.075, 4.5, null, null, null],
	['gpt-5.3-codex', 1.75, 0.175, 14, null, null, null],
]

test('the 2026-11-27 table carries the OpenAI Standard-tier prices with source, access date and long-context tier', () => {
	const snapshot = bundled().find((entry) => entry.asOf === '2026-11-27')
	assert.ok(snapshot, 'expected the 2026-11-27 snapshot')
	assert.equal(snapshot.source, 'https://developers.openai.com/api/docs/pricing')
	assert.equal(snapshot.accessed, '2026-11-27')
	assert.deepEqual(Object.keys(snapshot.models).sort(), OPENAI_TABLE.map((row) => row[0]).sort())

	for (const [model, input, cachedInput, output, longInput, longCachedInput, longOutput] of OPENAI_TABLE) {
		const card: ModelPriceCard = snapshot.models[model]!
		assert.equal(card.input, input, `${model} input`)
		assert.equal(card.cacheRead, cachedInput, `${model} cached input`)
		assert.equal(card.output, output, `${model} output`)
		assert.equal(card.cacheWrite5m, null, `${model} lists no cache write`)
		assert.equal(card.cacheWrite1h, null, `${model} lists no cache write`)
		assert.deepEqual(card.derived, [], `${model} has no derived price`)
		if (longInput === null) {
			assert.equal(card.largePrompt, null, `${model} lists no long-context tier`)
			continue
		}
		assert.equal(card.largePrompt?.above, 272_000, `${model} long-context threshold`)
		assert.equal(card.largePrompt?.input, longInput, `${model} long input`)
		assert.equal(card.largePrompt?.cacheRead, longCachedInput, `${model} long cached input`)
		assert.equal(card.largePrompt?.output, longOutput, `${model} long output`)
	}
})

test('input over 272K tokens is billed at the long-context rates, 272K itself is not', () => {
	const snapshots = bundled()
	// gpt-5.5: 5 / 0.5 / 30 up to 272K, 10 / 1 / 45 above it. Prompt = uncached + cache read.
	const atLimit = priceRequest(snapshots, request('gpt-5.5', AFTER_GPT_TABLE, { uncached: 72_000, cacheRead: 200_000, output: 1_000_000 }))
	assert.equal(atLimit.kind, 'priced')
	assert.equal(atLimit.usedLargePrompt, false)
	assert.ok(Math.abs(atLimit.costUsd - (72_000 * 5 + 200_000 * 0.5 + 1_000_000 * 30) / 1e6) < 1e-9)

	const over = priceRequest(snapshots, request('gpt-5.5', AFTER_GPT_TABLE, { uncached: 72_001, cacheRead: 200_000, output: 1_000_000 }))
	assert.equal(over.kind, 'priced')
	assert.equal(over.usedLargePrompt, true)
	assert.ok(Math.abs(over.costUsd - (72_001 * 10 + 200_000 * 1 + 1_000_000 * 45) / 1e6) < 1e-9)

	const mini = priceRequest(snapshots, request('gpt-5.4-mini', AFTER_GPT_TABLE, { uncached: 500_000 }))
	assert.equal(mini.kind, 'priced')
	assert.equal(mini.usedLargePrompt, false, 'a model with no listed long-context tier keeps its base rate')
})

test('gpt-5.6-sol records its promotion end and the table says the later list price is unpublished', () => {
	const card = bundled().find((entry) => entry.asOf === '2026-11-27')!.models['gpt-5.6-sol']!
	assert.equal(card.promoUntil, '2026-11-30')
	assert.match(card.note ?? '', /does not publish the list price after that date/)

	assert.equal(isPromoExpired(card, Date.UTC(2026, 10, 30, 23, 59, 59)), false)
	assert.equal(isPromoExpired(card, Date.UTC(2026, 11, 1)), true)
	assert.equal(isPromoExpired(bundled().find((entry) => entry.asOf === '2026-11-27')!.models['gpt-5.5']!, Date.UTC(2030, 0, 1)), false)
})

test('models the price page does not list stay null, never 0', () => {
	const snapshots = bundled()
	for (const model of ['gpt-5.3-codex-spark', 'codex-auto-review', 'gemini-4-neon-high', 'gemma4:e4b-mlx', 'big-pickle']) {
		const result = priceRequest(snapshots, request(model, AFTER_GPT_TABLE, { uncached: 1_000, output: 100 }))
		assert.equal(result.kind, 'unpriced', model)
		assert.equal(result.costUsd, null, model)
		assert.equal(result.unpricedReason, 'unknown_model', model)
	}
})

test('a model missing from the dated snapshot is priced from the snapshot that lists it', () => {
	const snapshots = bundled()
	const gptBefore = priceRequest(snapshots, request('gpt-5.5', BEFORE_GPT_TABLE, { uncached: 200_000 }))
	assert.equal(gptBefore.kind, 'priced')
	assert.equal(gptBefore.snapshotId, '2026-11-27')
	assert.equal(gptBefore.costUsd, 1)

	const claudeAfter = priceRequest(snapshots, request('claude-opus-5-5', AFTER_GPT_TABLE, { uncached: 1_000_000 }))
	assert.equal(claudeAfter.kind, 'priced', 'a GPT-only snapshot must not unprice Claude')
	assert.equal(claudeAfter.snapshotId, '2026-11-25')
	assert.equal(claudeAfter.costUsd, 4)

	const resolved = resolveRequestTierPrices(snapshots, 'claude-opus-5-5' as ModelId, AFTER_GPT_TABLE, tokens({ uncached: 10 }))
	assert.equal(resolved?.snapshotId, '2026-11-25')

	const costState = checkCostStatePrices(snapshots, [
		{
			at: AFTER_GPT_TABLE,
			model: 'claude-opus-5-5' as ModelId,
			costUsd: 4,
			tokens: tokens({ uncached: 1_000_000 }),
			hasWriteSplit: true,
		},
	] as never)
	assert.equal(costState.unpricedObservations, 0)
	assert.equal(costState.checkedObservations, 1)
})

test('an override replaces one kind of one model and records when it was set', () => {
	withTempDir((dir) => {
		const table = loadPriceTable({
			overridesPath: writeOverrides(dir, overrideFile({ 'gpt-5.5': { output: entry(12.5), cacheRead: entry(0.25) } })),
		})
		assert.deepEqual(table.warnings, [])
		assert.deepEqual(table.overrides['gpt-5.5']!.tiers.output, { usdPerMTok: 12.5, setAt: SET_AT })

		const card = table.snapshots.find((entry) => entry.asOf === '2026-11-27')!.models['gpt-5.5']!
		assert.equal(card.input, 5, 'untouched kind keeps the table price')
		assert.equal(card.output, 12.5)
		assert.equal(card.cacheRead, 0.25)
		assert.deepEqual(card.overridden, ['cacheRead', 'output'])
		assert.equal(card.largePrompt?.output, 45, 'long-context rates stay on the table unless overridden')

		const priced = priceRequest(table.snapshots, request('gpt-5.5', AFTER_GPT_TABLE, { uncached: 100_000, output: 100_000 }))
		assert.equal(priced.kind, 'priced')
		assert.ok(Math.abs(priced.costUsd - (0.5 + 1.25)) < 1e-12)
	})
})

test('an override gives a model without a price one, and only the kinds set count as priced', () => {
	withTempDir((dir) => {
		const table = loadPriceTable({
			overridesPath: writeOverrides(dir, overrideFile({ 'gpt-5.3-codex-spark': { input: entry(1), output: entry(4) } })),
		})
		const priced = priceRequest(table.snapshots, request('gpt-5.3-codex-spark', AFTER_GPT_TABLE, { uncached: 1_000_000, output: 500_000 }))
		assert.equal(priced.kind, 'priced')
		assert.equal(priced.costUsd, 3)

		const early = priceRequest(table.snapshots, request('gpt-5.3-codex-spark', BEFORE_GPT_TABLE, { uncached: 1_000_000 }))
		assert.equal(early.kind, 'priced', 'an override applies to requests of every date')

		const missingKind = priceRequest(table.snapshots, request('gpt-5.3-codex-spark', AFTER_GPT_TABLE, { uncached: 10, cacheRead: 10 }))
		assert.equal(missingKind.kind, 'unpriced', 'a kind with no price is not treated as free')
		assert.equal(missingKind.costUsd, null)
		assert.equal(missingKind.unpricedReason, 'null_tier')
	})
})

test('an override can set the long-context rates, taking the threshold from the table or the file', () => {
	withTempDir((dir) => {
		const table = loadPriceTable({
			overridesPath: writeOverrides(
				dir,
				overrideFile({
					'gpt-5.5': { largePrompt: { input: entry(11) } },
					'big-pickle': { input: entry(1), largePrompt: { above: 100_000, input: entry(2) } },
				}),
			),
		})
		assert.deepEqual(table.warnings, [])
		const gpt = table.snapshots.find((entry) => entry.asOf === '2026-11-27')!.models['gpt-5.5']!
		assert.equal(gpt.largePrompt?.above, 272_000)
		assert.equal(gpt.largePrompt?.input, 11)
		assert.equal(gpt.largePrompt?.output, 45)

		const pickle = priceRequest(table.snapshots, request('big-pickle', AFTER_GPT_TABLE, { uncached: 100_001 }))
		assert.equal(pickle.kind, 'priced')
		assert.equal(pickle.usedLargePrompt, true)
		assert.ok(Math.abs(pickle.costUsd - (100_001 * 2) / 1e6) < 1e-12)
	})
})

test('a malformed overrides file is ignored with a warning and prices stay on the table', () => {
	const baseline = loadPriceTable({ overridesPath: null })
	const bad: readonly [string, unknown][] = [
		['not json', '{ nope'],
		['array', []],
		['wrong version', { version: 99, models: {} }],
		['missing models', { version: PRICE_OVERRIDES_FILE_VERSION }],
		['negative price', overrideFile({ 'gpt-5.5': { input: entry(-1) } })],
		['string price', overrideFile({ 'gpt-5.5': { input: { usdPerMTok: '5', setAt: SET_AT } } })],
		['missing setAt', overrideFile({ 'gpt-5.5': { input: { usdPerMTok: 5 } } })],
		['bad setAt', overrideFile({ 'gpt-5.5': { input: { usdPerMTok: 5, setAt: 'yesterday' } } })],
		['unknown kind', overrideFile({ 'gpt-5.5': { cachedInput: entry(1) } })],
		['one bad entry among good ones', overrideFile({ 'gpt-5.5': { input: entry(1) }, 'gpt-5.4': { output: entry(-2) } })],
	]
	for (const [label, body] of bad) {
		withTempDir((dir) => {
			const table = loadPriceTable({ overridesPath: writeOverrides(dir, body) })
			assert.equal(table.warnings.length, 1, label)
			assert.equal(table.warnings[0]!.code, 'overrides_malformed', label)
			assert.match(table.warnings[0]!.message, /prices\.local\.json/, label)
			assert.deepEqual(table.overrides, {}, label)
			assert.deepEqual(table.snapshots, baseline.snapshots, `${label}: prices must not change`)
			assert.equal(table.version, baseline.version, `${label}: version must not change`)
		})
	}
})

test('a missing overrides file is normal and an unreadable one warns without throwing', () => {
	withTempDir((dir) => {
		const missing = loadPriceTable({ overridesPath: join(dir, PRICE_OVERRIDES_FILE_NAME) })
		assert.deepEqual(missing.warnings, [])

		const asDirectory = join(dir, 'dir', PRICE_OVERRIDES_FILE_NAME)
		mkdirSync(asDirectory, { recursive: true })
		const unreadable = loadPriceTable({ overridesPath: asDirectory })
		assert.equal(unreadable.warnings[0]?.code, 'overrides_unreadable')
		assert.deepEqual(unreadable.overrides, {})
	})
})

test('long-context overrides with no threshold anywhere are dropped with a warning', () => {
	withTempDir((dir) => {
		const table = loadPriceTable({ overridesPath: writeOverrides(dir, overrideFile({ 'big-pickle': { input: entry(1), largePrompt: { input: entry(2) } } })) })
		assert.equal(table.warnings[0]?.code, 'override_threshold_missing')
		const newest = table.snapshots.reduce((best, entry) => (entry.asOfMs > best.asOfMs ? entry : best))
		const card = newest.models['big-pickle']!
		assert.equal(card.input, 1)
		assert.equal(card.largePrompt, null)
	})
})

test('the price version changes with the table and with the overrides, and only with them', () => {
	withTempDir((dir) => {
		const path = join(dir, PRICE_OVERRIDES_FILE_NAME)
		const none = loadPriceTable({ overridesPath: path })
		assert.equal(loadPriceTable({ overridesPath: path }).version, none.version, 'stable across loads')
		assert.match(none.version, /^[0-9a-f]{16}$/)

		writeOverrides(dir, overrideFile({ 'gpt-5.5': { input: entry(6) } }))
		const first = loadPriceTable({ overridesPath: path })
		assert.notEqual(first.version, none.version, 'a new override bumps the version')

		writeOverrides(dir, overrideFile({ 'gpt-5.5': { input: entry(7) } }))
		const second = loadPriceTable({ overridesPath: path })
		assert.notEqual(second.version, first.version, 'a changed value bumps the version')

		writeOverrides(dir, overrideFile({ 'gpt-5.5': { input: { usdPerMTok: 7, setAt: '2026-11-28T00:00:00.000Z' } } }))
		assert.notEqual(loadPriceTable({ overridesPath: path }).version, second.version, 'a re-set value records a new time')

		writeOverrides(dir, '{ nope')
		assert.equal(loadPriceTable({ overridesPath: path }).version, none.version, 'an ignored file changes nothing')

		rmSync(path)
		assert.equal(loadPriceTable({ overridesPath: path }).version, none.version, 'removing the overrides restores the version')
	})
})

test('the price version changes when a table file changes', () => {
	withTempDir((dir) => {
		const tableDir = join(dir, 'table')
		mkdirSync(tableDir)
		cpSync(new URL('../src/prices/2026-11-25.json', import.meta.url), join(tableDir, '2026-11-25.json'))
		const before = loadPriceTable({ pricesDir: tableDir, overridesPath: null })

		cpSync(new URL('../src/prices/2026-11-27.json', import.meta.url), join(tableDir, '2026-11-27.json'))
		const added = loadPriceTable({ pricesDir: tableDir, overridesPath: null })
		assert.notEqual(added.version, before.version, 'a new table file bumps the version')

		writeFileSync(
			join(tableDir, '2026-11-27.json'),
			JSON.stringify({ asOf: '2026-11-27', source: 'x', models: { 'gpt-5.5': { input: 1, output: 1, cacheRead: 1, cacheWrite5m: null, cacheWrite1h: null } } }),
		)
		assert.notEqual(loadPriceTable({ pricesDir: tableDir, overridesPath: null }).version, added.version, 'an edited table file bumps the version')
	})
})

test('doctor warns about a malformed prices.local.json and still runs on the table', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-prices-doctor-'))
	let restoreHome = () => {}
	try {
		const claudeDir = join(dir, 'claude')
		const ledgerHome = join(dir, 'ledger-home')
		createClaudeFixture(claudeDir)
		mkdirSync(ledgerHome, { recursive: true })
		const previousHome = process.env.AGENT_LEDGER_HOME
		process.env.AGENT_LEDGER_HOME = ledgerHome
		restoreHome = () => {
			if (previousHome === undefined) delete process.env.AGENT_LEDGER_HOME
			else process.env.AGENT_LEDGER_HOME = previousHome
		}
		const doctor = async (...argv: string[]) => {
			const stdout: string[] = []
			const code = await runCli(['doctor', ...argv], { stdout: (line) => stdout.push(line), stderr: () => {} }, { claudeDir, ledgerHome })
			return { code, out: stdout.join('\n') }
		}

		const clean = await doctor('--summary')
		assert.equal(clean.code, 0)
		assert.doesNotMatch(clean.out, /price_warning/)

		writeFileSync(join(ledgerHome, PRICE_OVERRIDES_FILE_NAME), '{ nope', 'utf8')
		const warned = await doctor('--summary')
		assert.equal(warned.code, 0, 'a malformed overrides file never fails the run')
		assert.match(warned.out, /^price_warning: Price overrides ignored: prices\.local\.json is malformed \(not valid JSON\)/m)

		const json = JSON.parse((await doctor('--json')).out) as { priceWarnings: { code: string }[] }
		assert.deepEqual(json.priceWarnings.map((warning) => warning.code), ['overrides_malformed'])

		writeFileSync(join(ledgerHome, PRICE_OVERRIDES_FILE_NAME), JSON.stringify(overrideFile({ 'gpt-5.5': { input: entry(6) } })), 'utf8')
		assert.doesNotMatch((await doctor('--summary')).out, /price_warning/)
	} finally {
		restoreHome()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a JSON syntax error never echoes the file content into the warning', () => {
	withTempDir((dir) => {
		const table = loadPriceTable({ overridesPath: writeOverrides(dir, 'SYNTHETIC_SECRET_VALUE') })
		assert.equal(table.warnings.length, 1)
		assert.doesNotMatch(table.warnings[0]!.message, /SYNTHETIC_SECRET_VALUE/)
	})
})

test('an override that sets its own long-context threshold keeps it', () => {
	withTempDir((dir) => {
		const table = loadPriceTable({
			overridesPath: writeOverrides(dir, overrideFile({ 'gpt-5.5': { largePrompt: { above: 100_000, input: entry(11) } } })),
		})
		const card = table.snapshots.find((entry) => entry.asOf === '2026-11-27')!.models['gpt-5.5']!
		assert.equal(card.largePrompt?.above, 100_000)
		const priced = priceRequest(table.snapshots, request('gpt-5.5', AFTER_GPT_TABLE, { uncached: 200_000 }))
		assert.equal(priced.kind, 'priced')
		assert.equal(priced.usedLargePrompt, true)
		assert.ok(Math.abs(priced.costUsd - 2.2) < 1e-12)
	})
})

test('a tier stays derived until both its base and long-context prices are set by hand', () => {
	withTempDir((dir) => {
		const derivedOf = (override: unknown) => {
			const table = loadPriceTable({ overridesPath: writeOverrides(dir, overrideFile({ 'claude-haiku-5-5': override })) })
			return table.snapshots.find((entry) => entry.asOf === '2026-11-25')!.models['claude-haiku-5-5']!.derived
		}
		assert.deepEqual(derivedOf({ cacheRead: entry(0.02) }), ['cacheRead', 'cacheWrite5m', 'cacheWrite1h'])
		assert.deepEqual(derivedOf({ largePrompt: { cacheRead: entry(0.06) } }), ['cacheRead', 'cacheWrite5m', 'cacheWrite1h'])
		assert.deepEqual(derivedOf({ cacheRead: entry(0.02), largePrompt: { cacheRead: entry(0.06) } }), ['cacheWrite5m', 'cacheWrite1h'])
	})
})

test('setAt must be an ISO date-time', () => {
	withTempDir((dir) => {
		const table = loadPriceTable({
			overridesPath: writeOverrides(dir, overrideFile({ 'gpt-5.5': { input: { usdPerMTok: 6, setAt: '11/27/2026' } } })),
		})
		assert.equal(table.warnings[0]?.code, 'overrides_malformed')
	})
})

test('the version does not depend on the order of the override entries', () => {
	withTempDir((dir) => {
		const a = loadPriceTable({ overridesPath: writeOverrides(dir, overrideFile({ 'gpt-5.5': { input: entry(6) }, 'gpt-5.4': { input: entry(3) } })) })
		const b = loadPriceTable({ overridesPath: writeOverrides(dir, overrideFile({ 'gpt-5.4': { input: entry(3) }, 'gpt-5.5': { input: entry(6) } })) })
		assert.equal(a.version, b.version)
	})
})

test('the 2026-12-10 table prices claude-haiku-4-5 and claude-opus-4-6, with derived cache tiers and no long-context tier', () => {
	const snapshot = bundled().find((entry) => entry.asOf === '2026-12-10')
	assert.ok(snapshot, 'expected the 2026-12-10 snapshot')
	assert.equal(snapshot.accessed, '2026-12-10')
	assert.deepEqual(Object.keys(snapshot.models).sort(), ['claude-haiku-4-5', 'claude-opus-4-6'])
	const expected = {
		'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 },
		'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
	} as const
	for (const [model, tiers] of Object.entries(expected)) {
		const card: ModelPriceCard = snapshot.models[model]!
		assert.equal(card.input, tiers.input, `${model} input`)
		assert.equal(card.output, tiers.output, `${model} output`)
		assert.equal(card.cacheRead, tiers.cacheRead, `${model} cache read`)
		assert.equal(card.cacheWrite5m, tiers.cacheWrite5m, `${model} 5m write`)
		assert.equal(card.cacheWrite1h, tiers.cacheWrite1h, `${model} 1h write`)
		assert.deepEqual([...card.derived].sort(), ['cacheRead', 'cacheWrite1h', 'cacheWrite5m'], `${model} marks its derived tiers`)
		assert.equal(card.largePrompt, null, `${model} has no long-context tier`)
	}
})

test('a transcript from before 2026-12-10 is priced with the new Claude cards, and the other Claude cards keep their own snapshot', () => {
	const snapshots = bundled()
	const opus = priceRequest(snapshots, request('claude-opus-4-6', Date.UTC(2026, 10, 25), { uncached: 1_000_000 }))
	assert.equal(opus.kind, 'priced')
	assert.ok(Math.abs(opus.costUsd - 5) < 1e-9)
	const haiku = priceRequest(snapshots, request('claude-haiku-4-5', Date.UTC(2026, 11, 20), { uncached: 1_000_000, output: 1_000_000 }))
	assert.equal(haiku.kind, 'priced')
	assert.ok(Math.abs(haiku.costUsd - 6) < 1e-9)
	const sonnet = priceRequest(snapshots, request('claude-sonnet-5-5', Date.UTC(2026, 11, 20), { uncached: 1_000_000 }))
	assert.equal(sonnet.kind, 'priced')
	assert.equal(sonnet.snapshotId, '2026-11-25')
})

test('the 2026-12-23 table prices the models released since, and gpt-5.6-sol after its promotion', () => {
	const snapshots = bundled()
	const at = Date.UTC(2026, 11, 22)
	const cases: [string, Partial<TokenCounts>, number][] = [
		['claude-opus-5-6', { uncached: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, output: 1e6 }, 4 + 0.2 + 5 + 8 + 20],
		['claude-sonnet-5-6', { uncached: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, output: 1e6 }, 2 + 0.1 + 2.5 + 4 + 10],
		['claude-sonnet-4-6', { uncached: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, output: 1e6 }, 3 + 0.3 + 3.75 + 6 + 15],
		['gpt-6.3-astra', { uncached: 1e5, cacheRead: 1e5, output: 1e6 }, 0.8 + 0.04 + 40],
		['gpt-6.3-astra', { uncached: 1e6, cacheRead: 1e6, output: 1e6 }, 16 + 0.8 + 60],
	]
	for (const [model, counts, usd] of cases) {
		const result = priceRequest(snapshots, request(model, at, counts))
		assert.equal(result.kind, 'priced', model)
		assert.ok(Math.abs(result.costUsd - usd) < 1e-9, `${model}: ${result.costUsd}`)
		assert.equal(result.usedDerivedPrice, false, `${model} rates are all on the page`)
	}
	const sol = (day: number) => priceRequest(snapshots, request('gpt-5.6-sol', day, { uncached: 1e5 })).costUsd
	assert.equal(sol(Date.UTC(2026, 8, 1)), 0.4, 'usage before keeps the price it had')
	assert.equal(sol(Date.UTC(2026, 11, 23)), 0.5)
})
