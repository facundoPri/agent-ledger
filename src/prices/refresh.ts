// Keeps prices current between releases: a daily GET of LiteLLM's public price list, turned into dated snapshots in
// `<ledgerHome>/prices.auto.json` that `loadPriceTable` lays beside the bundled tables. The request carries nothing about
// the user or the usage. A failed or odd answer changes nothing, so the last good copy keeps pricing.
import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { normalizeModelId } from '../adapters/claude.ts'
import { readConfig } from '../budget-config.ts'
import type { LargePromptPriceCard, ModelPriceCard, PriceSnapshot, PriceTier, TierPrices } from '../engine/cost.ts'
import { resolveLedgerHome, withFileLock } from '../store.ts'
import { AUTO_PRICES_FILE_VERSION, autoPricesPath, loadPriceTable, newestCard, readAutoPrices } from './load.ts'

export const PRICE_FEED_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
export const PRICE_FEED_SOURCE = 'LiteLLM price list'
export const PRICE_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000
export const PRICE_RETRY_INTERVAL_MS = 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 30_000
/** Dearer than any listed text model: a rate above it is a unit error in the feed. */
const MAX_FEED_USD_PER_MTOK = 1_000
/** Fewer models shared with the bundled tables than this means the feed changed shape. */
const MIN_SHARED_MODELS = 5
const TIERS: readonly PriceTier[] = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']
const FEED_MODES: ReadonlySet<unknown> = new Set(['chat', 'responses'])
const LONG_INPUT_KEY = /^input_cost_per_token_above_(\d{1,5})k_tokens$/

/** Codes only: a message could carry a path or a response body. */
export type PriceRefreshFailure = 'local' | 'timeout' | 'network' | `http_${number}` | 'bad_response'

export type PriceRefresh =
	| { readonly kind: 'fresh' }
	/** `models` lists what the feed added or repriced; empty when every price still matches. */
	| { readonly kind: 'checked'; readonly models: readonly string[] }
	| { readonly kind: 'failed'; readonly code: PriceRefreshFailure }

class PriceFeedError extends Error {
	readonly code: PriceRefreshFailure
	constructor(code: PriceRefreshFailure) {
		super(code)
		this.name = 'PriceFeedError'
		this.code = code
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** USD per token to USD per 1M tokens, without the float noise. `null` when absent, `undefined` when it is not a price. */
function perMTok(value: unknown): number | null | undefined {
	if (value === undefined || value === null) return null
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
	const usd = Number((value * 1e6).toPrecision(10))
	return usd <= MAX_FEED_USD_PER_MTOK ? usd : undefined
}

/** The feed's rates with `suffix`; `null` when one is not a price, or when input or output is missing. */
function feedTiers(entry: Record<string, unknown>, suffix: string): TierPrices | null {
	// OpenAI's cache writes last 30 minutes or 12 hours, tiers the table does not have.
	const writes = entry.litellm_provider === 'anthropic'
	const input = perMTok(entry[`input_cost_per_token${suffix}`])
	const output = perMTok(entry[`output_cost_per_token${suffix}`])
	const cacheRead = perMTok(entry[`cache_read_input_token_cost${suffix}`])
	const cacheWrite5m = writes ? perMTok(entry[`cache_creation_input_token_cost${suffix}`]) : null
	const cacheWrite1h = writes ? perMTok(entry[`cache_creation_input_token_cost_above_1hr${suffix}`]) : null
	if (!input || !output || cacheRead === undefined || cacheWrite5m === undefined || cacheWrite1h === undefined) return null
	return { input, output, cacheRead, cacheWrite5m, cacheWrite1h }
}

function feedCard(entry: Record<string, unknown>): ModelPriceCard | null {
	const base = feedTiers(entry, '')
	if (base === null) return null
	const thresholds = Object.keys(entry).flatMap((key) => LONG_INPUT_KEY.exec(key)?.[1] ?? [])
	// A card holds one long-context step. A model with more would be mispriced, so it stays out.
	if (thresholds.length > 1) return null
	let largePrompt: LargePromptPriceCard | null = null
	if (thresholds.length === 1) {
		const long = feedTiers(entry, `_above_${thresholds[0]}k_tokens`)
		if (long === null) return null
		largePrompt = { above: Number(thresholds[0]) * 1000, ...long }
	}
	return { ...base, derived: [], largePrompt }
}

/** Anthropic's and OpenAI's own prices, by the id the transcripts carry. Resellers list the same models at other prices. */
export function parsePriceFeed(raw: unknown): ReadonlyMap<string, ModelPriceCard> {
	const cards = new Map<string, ModelPriceCard>()
	if (!isRecord(raw)) return cards
	const entries = Object.entries(raw).flatMap(([id, entry]) =>
		isRecord(entry) && (entry.litellm_provider === 'anthropic' || entry.litellm_provider === 'openai') && FEED_MODES.has(entry.mode) ? [[id, entry] as const] : [],
	)
	for (const [id, entry] of entries) {
		const card = feedCard(entry)
		if (card !== null) cards.set(id, card)
	}
	// `claude-x-20260101` alone still prices `claude-x`, the id the Claude adapter stores. An exact entry wins.
	for (const [id] of entries) {
		const normalized = normalizeModelId(id)
		const card = cards.get(id)
		if (card !== undefined && !Object.hasOwn(raw, normalized)) cards.set(normalized, card)
	}
	return cards
}

const drops = (known: TierPrices, feed: TierPrices): boolean => TIERS.some((tier) => known[tier] !== null && feed[tier] === null)
const tiersDiffer = (known: TierPrices, feed: TierPrices): boolean => TIERS.some((tier) => known[tier] !== feed[tier])

/** Whether the feed has a new or added rate. A feed that leaves out a rate already known is incomplete, not a change. */
function differs(known: ModelPriceCard, feed: ModelPriceCard): boolean {
	if (drops(known, feed) || (known.largePrompt !== null && (feed.largePrompt === null || drops(known.largePrompt, feed.largePrompt)))) return false
	if (tiersDiffer(known, feed)) return true
	if (known.largePrompt === null || feed.largePrompt === null) return known.largePrompt !== feed.largePrompt
	return known.largePrompt.above !== feed.largePrompt.above || tiersDiffer(known.largePrompt, feed.largePrompt)
}

/** A feed that disagrees with most prices already known is wrong about units or shape, not reporting a price change. */
function isPlausible(known: readonly PriceSnapshot[], feed: ReadonlyMap<string, ModelPriceCard>): boolean {
	let shared = 0
	let different = 0
	for (const [model, card] of feed) {
		const current = newestCard(known, model)
		if (current === null) continue
		shared += 1
		if (differs(current.card, card)) different += 1
	}
	return shared >= MIN_SHARED_MODELS && different * 2 <= shared
}

/**
 * The models the feed prices for the first time or at a new price. They go into a snapshot dated the day they were seen:
 * a first price also covers earlier usage (`selectModelSnapshot`), and a new price only covers usage from that day on.
 */
export function feedChanges(known: readonly PriceSnapshot[], feed: ReadonlyMap<string, ModelPriceCard>): Record<string, ModelPriceCard> {
	const changes: Record<string, ModelPriceCard> = Object.create(null) as Record<string, ModelPriceCard>
	for (const [model, card] of feed) {
		const current = newestCard(known, model)
		if (current === null || differs(current.card, card)) changes[model] = card
	}
	return changes
}

async function fetchFeed(options: PriceRefreshOptions): Promise<ReadonlyMap<string, ModelPriceCard>> {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	let body: unknown
	try {
		const response = await (options.fetch ?? fetch)(PRICE_FEED_URL, {
			redirect: 'error',
			credentials: 'omit',
			signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
		})
		if (!response.ok) throw new PriceFeedError(`http_${response.status}`)
		body = await response.json()
	} catch (error) {
		if (error instanceof PriceFeedError) throw error
		if (error instanceof SyntaxError) throw new PriceFeedError('bad_response')
		throw new PriceFeedError(error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'network')
	}
	return parsePriceFeed(body)
}

function publish(path: string, checkedAt: number, snapshots: readonly PriceSnapshot[]): void {
	const body = {
		version: AUTO_PRICES_FILE_VERSION,
		checkedAt: new Date(checkedAt).toISOString(),
		snapshots: snapshots.map(({ asOf, source, models }) => ({ asOf, source, models })),
	}
	const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
	try {
		writeFileSync(temp, `${JSON.stringify(body)}\n`, { mode: 0o600, flag: 'wx' })
		renameSync(temp, path)
	} catch (error) {
		rmSync(temp, { force: true })
		throw error
	}
}

export interface PriceRefreshOptions {
	readonly path?: string
	readonly nowMs?: number
	readonly fetch?: typeof fetch
	readonly signal?: AbortSignal
	/** Ask even when the last check is recent: `agent-ledger prices refresh`. */
	readonly force?: boolean
}

/** `prices.autoRefresh` of `config.json`. On unless it is exactly `false`. */
export function priceRefreshEnabled(ledgerHome: string = resolveLedgerHome()): boolean {
	const section = readConfig(ledgerHome).prices
	return !(isRecord(section) && section.autoRefresh === false)
}

/** Checks the feed when the last check is a day old. Never throws: a failure is a result, and the file stays as it was. */
export async function refreshPrices(options: PriceRefreshOptions = {}): Promise<PriceRefresh> {
	const path = options.path ?? autoPricesPath()
	const clock = () => options.nowMs ?? Date.now()
	const nowMs = clock()
	try {
		const checkedAt = readAutoPrices(path).checkedAt
		// A check dated in the future is a clock that was wrong, not a fresh one.
		if (options.force !== true && checkedAt !== null && checkedAt <= nowMs && nowMs - checkedAt < PRICE_REFRESH_INTERVAL_MS) return { kind: 'fresh' }
		const feed = await fetchFeed(options)
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
		return await withFileLock(
			`${path}.lock`,
			(): PriceRefresh => {
				options.signal?.throwIfAborted()
				const auto = readAutoPrices(path)
				// Another process finished a check meanwhile: its answer may be newer than this one.
				if (auto.checkedAt !== checkedAt) return { kind: 'fresh' }
				const seenMs = clock()
				// A snapshot dated ahead (a clock that was wrong) prices nothing yet, so it is not what today's price is compared with.
				const known = loadPriceTable({ overridesPath: null, autoPath: path }).snapshots.filter((snapshot) => snapshot.asOfMs <= seenMs)
				if (!isPlausible(known, feed)) throw new PriceFeedError('bad_response')
				const changes = feedChanges(known, feed)
				const models = Object.keys(changes)
				const today = new Date(seenMs).toISOString().slice(0, 10)
				const held = auto.snapshots
				const next =
					models.length === 0
						? held
						: [
								...held.filter((snapshot) => snapshot.asOf !== today),
								{
									asOf: today,
									asOfMs: Date.parse(today),
									source: PRICE_FEED_SOURCE,
									models: { ...held.find((snapshot) => snapshot.asOf === today)?.models, ...changes },
								},
							]
				publish(path, seenMs, next)
				return { kind: 'checked', models }
			},
			{ signal: options.signal },
		)
	} catch (error) {
		return { kind: 'failed', code: error instanceof PriceFeedError ? error.code : 'local' }
	}
}
