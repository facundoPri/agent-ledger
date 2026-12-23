import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import {
	parsePriceSnapshot,
	type LargePromptPriceCard,
	type ModelPriceCard,
	type PriceSnapshot,
	type PriceTier,
} from '../engine/cost.ts'
import { resolveLedgerHome } from '../store.ts'

const PRICES_DIR = fileURLToPath(new URL('./', import.meta.url))
const SNAPSHOT_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.json$/

export const PRICE_OVERRIDES_FILE_NAME = 'prices.local.json'
export const PRICE_OVERRIDES_FILE_VERSION = 1
/** Prices `refresh.ts` took from the public feed. */
export const AUTO_PRICES_FILE_NAME = 'prices.auto.json'
export const AUTO_PRICES_FILE_VERSION = 1

/** Every tier an override can set. `cacheRead` is "cached input". */
export const OVERRIDE_TIERS: readonly PriceTier[] = [
	'input',
	'cacheRead',
	'output',
	'cacheWrite5m',
	'cacheWrite1h',
]
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/

/** One hand-set price, USD per 1M tokens, with when the owner set it. */
export interface PriceOverrideEntry {
	readonly usdPerMTok: number
	readonly setAt: string
}

export type TierOverrides = Readonly<Partial<Record<PriceTier, PriceOverrideEntry>>>

export interface ModelPriceOverride {
	readonly tiers: TierOverrides
	/** Long-context rates. `above` falls back to the table's threshold when absent. */
	readonly largePrompt: { readonly above: number | null; readonly tiers: TierOverrides } | null
}

export type PriceOverrides = Readonly<Record<string, ModelPriceOverride>>

export type PriceWarningCode = 'overrides_malformed' | 'overrides_unreadable' | 'override_threshold_missing' | 'auto_prices_ignored'

export interface PriceWarning {
	readonly code: PriceWarningCode
	readonly message: string
}

export interface PriceTable {
	readonly snapshots: readonly PriceSnapshot[]
	/** Changes when a table file or an override changes. Equal versions mean equal prices. */
	readonly version: string
	readonly overrides: PriceOverrides
	readonly warnings: readonly PriceWarning[]
	/** When the price feed last answered, epoch ms. `null` before the first time. */
	readonly checkedAt: number | null
}

export interface LoadPriceTableOptions {
	readonly pricesDir?: string
	/** Where `prices.local.json` lives. Defaults to the ledger home for the bundled table and to none for another `pricesDir`. `null` skips overrides. */
	readonly overridesPath?: string | null
	/** Where `prices.auto.json` lives, with the same defaults. */
	readonly autoPath?: string | null
}

interface LoadedTable {
	readonly snapshots: readonly PriceSnapshot[]
	readonly digest: string
}

let cachedTable: LoadedTable | null = null

function loadTableFiles(pricesDir: string): LoadedTable {
	if (pricesDir === PRICES_DIR && cachedTable !== null) {
		return cachedTable
	}

	const files = readdirSync(pricesDir)
		.filter((name) => SNAPSHOT_FILE_PATTERN.test(name))
		.sort((a, b) => a.localeCompare(b))

	const digest = createHash('sha256')
	const snapshots = files
		.map((fileName) => {
			try {
				const text = readFileSync(join(pricesDir, fileName), 'utf8')
				digest.update(`${fileName}\0${text}\0`)
				return parsePriceSnapshot(JSON.parse(text) as unknown)
			} catch (error) {
				const wrapped = new Error(`Failed to load price snapshot "${fileName}"`, {
					cause: error,
				})
				wrapped.name = 'PriceSnapshotLoadError'
				throw wrapped
			}
		})
		.sort((a, b) => a.asOfMs - b.asOfMs)

	const loaded: LoadedTable = { snapshots, digest: digest.digest('hex') }
	if (pricesDir === PRICES_DIR) {
		cachedTable = loaded
	}
	return loaded
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseOverrideEntry(value: unknown, context: string): PriceOverrideEntry {
	if (!isRecord(value)) {
		throw new Error(`${context}: expected { usdPerMTok, setAt }`)
	}
	const { usdPerMTok, setAt } = value
	if (typeof usdPerMTok !== 'number' || !Number.isFinite(usdPerMTok) || usdPerMTok < 0) {
		throw new Error(`${context}.usdPerMTok: expected a non-negative number`)
	}
	if (typeof setAt !== 'string' || !ISO_DATE_TIME.test(setAt) || Number.isNaN(Date.parse(setAt))) {
		throw new Error(`${context}.setAt: expected an ISO date`)
	}
	return { usdPerMTok, setAt }
}

function parseTierOverrides(record: Record<string, unknown>, context: string): TierOverrides {
	const tiers: Partial<Record<PriceTier, PriceOverrideEntry>> = {}
	for (const tier of OVERRIDE_TIERS) {
		if (record[tier] === undefined) continue
		tiers[tier] = parseOverrideEntry(record[tier], `${context}.${tier}`)
	}
	return tiers
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, context: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) {
			throw new Error(`${context}: unknown key "${key}"`)
		}
	}
}

const MODEL_OVERRIDE_KEYS: ReadonlySet<string> = new Set([...OVERRIDE_TIERS, 'largePrompt'])
const LARGE_PROMPT_OVERRIDE_KEYS: ReadonlySet<string> = new Set([...OVERRIDE_TIERS, 'above'])

/** Throws on anything off-shape. The caller ignores the whole file then, so a half-read file never prices anything. */
export function parsePriceOverrides(raw: unknown): PriceOverrides {
	if (!isRecord(raw)) throw new Error('expected an object')
	if (raw.version !== PRICE_OVERRIDES_FILE_VERSION) {
		throw new Error(`version: expected ${PRICE_OVERRIDES_FILE_VERSION}`)
	}
	if (!isRecord(raw.models)) throw new Error('models: expected an object')

	const overrides: Record<string, ModelPriceOverride> = Object.create(null) as Record<string, ModelPriceOverride>
	for (const [model, modelRaw] of Object.entries(raw.models)) {
		const context = `models.${model}`
		if (!isRecord(modelRaw)) throw new Error(`${context}: expected an object`)
		rejectUnknownKeys(modelRaw, MODEL_OVERRIDE_KEYS, context)

		let largePrompt: ModelPriceOverride['largePrompt'] = null
		if (modelRaw.largePrompt !== undefined) {
			const largeRaw = modelRaw.largePrompt
			if (!isRecord(largeRaw)) throw new Error(`${context}.largePrompt: expected an object`)
			rejectUnknownKeys(largeRaw, LARGE_PROMPT_OVERRIDE_KEYS, `${context}.largePrompt`)
			const above = largeRaw.above
			if (above !== undefined && (typeof above !== 'number' || !Number.isFinite(above) || above < 0)) {
				throw new Error(`${context}.largePrompt.above: expected a non-negative number`)
			}
			largePrompt = {
				above: above ?? null,
				tiers: parseTierOverrides(largeRaw, `${context}.largePrompt`),
			}
		}
		overrides[model] = { tiers: parseTierOverrides(modelRaw, context), largePrompt }
	}
	return overrides
}

function canonicalOverrides(overrides: PriceOverrides): string {
	const tierList = (tiers: TierOverrides) =>
		OVERRIDE_TIERS.flatMap((tier) => {
			const entry = tiers[tier]
			return entry === undefined ? [] : [[tier, entry.usdPerMTok, entry.setAt]]
		})
	return JSON.stringify(
		Object.keys(overrides)
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
			.map((model) => {
				const entry = overrides[model]!
				return [
					model,
					tierList(entry.tiers),
					entry.largePrompt === null ? null : [entry.largePrompt.above, tierList(entry.largePrompt.tiers)],
				]
			}),
	)
}

interface TierPriceFields {
	input: number | null
	output: number | null
	cacheRead: number | null
	cacheWrite5m: number | null
	cacheWrite1h: number | null
}

function overlayTiers(base: TierPriceFields, tiers: TierOverrides): PriceTier[] {
	const touched: PriceTier[] = []
	for (const tier of OVERRIDE_TIERS) {
		const entry = tiers[tier]
		if (entry === undefined) continue
		base[tier] = entry.usdPerMTok
		touched.push(tier)
	}
	return touched
}

function nullTiers(): TierPriceFields {
	return { input: null, output: null, cacheRead: null, cacheWrite5m: null, cacheWrite1h: null }
}

function overlayCard(
	model: string,
	card: ModelPriceCard | undefined,
	override: ModelPriceOverride,
	warnings: PriceWarning[],
): ModelPriceCard {
	const prices: TierPriceFields = card === undefined ? nullTiers() : { ...card }
	const overridden = overlayTiers(prices, override.tiers)

	let largePrompt: LargePromptPriceCard | null = card?.largePrompt ?? null
	let largeOverridden: readonly PriceTier[] = []
	if (override.largePrompt !== null) {
		const above = override.largePrompt.above ?? largePrompt?.above ?? null
		if (above === null) {
			warnings.push({
				code: 'override_threshold_missing',
				message: `Price override for "${model}" sets long-context rates but no "above" threshold, and the table has none. Ignored.`,
			})
		} else {
			const largePrices: TierPriceFields = largePrompt === null ? nullTiers() : { ...largePrompt }
			largeOverridden = overlayTiers(largePrices, override.largePrompt.tiers)
			largePrompt = { ...largePrices, above }
		}
	}

	// A tier stays derived unless every price of it (base and long-context) was set by hand.
	const derived = (card?.derived ?? []).filter(
		(tier) => !(overridden.includes(tier) && (largePrompt === null || largeOverridden.includes(tier))),
	)
	return {
		...prices,
		derived,
		largePrompt,
		promoUntil: card?.promoUntil ?? null,
		note: card?.note ?? null,
		overridden,
	}
}

/**
 * Lays the owner's overrides over every snapshot that lists the model. A model no snapshot lists
 * (a Gemini or `big-pickle` price set by hand) goes into the newest snapshot.
 */
export function applyPriceOverrides(
	snapshots: readonly PriceSnapshot[],
	overrides: PriceOverrides,
	warnings: PriceWarning[] = [],
): readonly PriceSnapshot[] {
	const models = Object.keys(overrides)
	if (models.length === 0 || snapshots.length === 0) return snapshots

	const newest = snapshots.reduce((best, snapshot) => (snapshot.asOfMs > best.asOfMs ? snapshot : best))
	return snapshots.map((snapshot) => {
		const patched: Record<string, ModelPriceCard> = Object.assign(Object.create(null) as Record<string, ModelPriceCard>, snapshot.models)
		let changed = false
		for (const model of models) {
			const listed = Object.hasOwn(snapshot.models, model)
			const listedAnywhere = snapshots.some((other) => Object.hasOwn(other.models, model))
			if (!listed && (listedAnywhere || snapshot !== newest)) continue
			patched[model] = overlayCard(model, listed ? snapshot.models[model] : undefined, overrides[model]!, warnings)
			changed = true
		}
		return changed ? { ...snapshot, models: patched } : snapshot
	})
}

interface OverridesRead {
	readonly overrides: PriceOverrides
	readonly warnings: readonly PriceWarning[]
}

function malformed(reason: string): OverridesRead {
	return {
		overrides: {},
		warnings: [
			{
				code: 'overrides_malformed',
				message: `Price overrides ignored: ${PRICE_OVERRIDES_FILE_NAME} is malformed (${reason}).`,
			},
		],
	}
}

function readOverrides(path: string): OverridesRead {
	let text: string
	try {
		text = readFileSync(path, 'utf8')
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { overrides: {}, warnings: [] }
		return {
			overrides: {},
			warnings: [
				{
					code: 'overrides_unreadable',
					message: `Price overrides ignored: cannot read ${PRICE_OVERRIDES_FILE_NAME} (${(error as NodeJS.ErrnoException).code ?? 'error'}).`,
				},
			],
		}
	}
	let raw: unknown
	try {
		raw = JSON.parse(text)
	} catch {
		// The parser's own message can quote the file, so it is not repeated.
		return malformed('not valid JSON')
	}
	try {
		return { overrides: parsePriceOverrides(raw), warnings: [] }
	} catch (error) {
		return malformed((error as Error).message)
	}
}

export interface AutoPrices {
	readonly checkedAt: number | null
	readonly snapshots: readonly PriceSnapshot[]
	/** The file is there but cannot be used. */
	readonly ignored: boolean
}

/** The dated snapshots of `prices.auto.json`. A missing or broken file is no snapshots, and the next refresh rewrites it. */
export function readAutoPrices(path: string): AutoPrices {
	try {
		const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
		if (!isRecord(raw) || raw.version !== AUTO_PRICES_FILE_VERSION || typeof raw.checkedAt !== 'string' || !Array.isArray(raw.snapshots)) throw new Error('unexpected shape')
		const checkedAt = Date.parse(raw.checkedAt)
		if (Number.isNaN(checkedAt)) throw new Error('checkedAt: expected an ISO date')
		return { checkedAt, snapshots: raw.snapshots.map(parsePriceSnapshot), ignored: false }
	} catch (error) {
		return { checkedAt: null, snapshots: [], ignored: (error as NodeJS.ErrnoException).code !== 'ENOENT' }
	}
}

/** The card a model is priced with today: the newest snapshot that lists it, the bundled one on a shared date. */
export function newestCard(snapshots: readonly PriceSnapshot[], model: string): { readonly snapshot: PriceSnapshot; readonly card: ModelPriceCard } | null {
	let best: PriceSnapshot | null = null
	for (const snapshot of snapshots) {
		if (Object.hasOwn(snapshot.models, model) && (best === null || snapshot.asOfMs > best.asOfMs)) best = snapshot
	}
	return best === null ? null : { snapshot: best, card: best.models[model]! }
}

export function autoPricesPath(): string {
	return join(resolveLedgerHome(), AUTO_PRICES_FILE_NAME)
}

export function priceOverridesPath(): string {
	return join(resolveLedgerHome(), PRICE_OVERRIDES_FILE_NAME)
}

/**
 * The price table: the dated files in `src/prices/` and the dated prices of `prices.auto.json`, with the owner's
 * `prices.local.json` on top. Both files of the ledger home are read on every call, so an edit shows up without a restart. A missing file is
 * normal. An unreadable or malformed one is ignored and reported in `warnings`, never thrown.
 */
export function loadPriceTable(options?: LoadPriceTableOptions): PriceTable {
	const pricesDir = options?.pricesDir ?? PRICES_DIR
	const table = loadTableFiles(pricesDir)
	// A synthetic table directory prices from that directory alone unless a path is given.
	const defaultOverridesPath = pricesDir === PRICES_DIR ? priceOverridesPath() : null
	const overridesPath = options?.overridesPath === undefined ? defaultOverridesPath : options.overridesPath
	const read = overridesPath === null ? { overrides: {}, warnings: [] } : readOverrides(overridesPath)
	const autoPath = options?.autoPath === undefined ? (pricesDir === PRICES_DIR ? autoPricesPath() : null) : options.autoPath
	const auto = autoPath === null ? null : readAutoPrices(autoPath)

	const warnings = [...read.warnings]
	if (auto?.ignored === true) warnings.push({ code: 'auto_prices_ignored', message: `Downloaded prices ignored: ${AUTO_PRICES_FILE_NAME} cannot be read. The next refresh replaces it.` })
	const listed = auto === null ? table.snapshots : [...table.snapshots, ...auto.snapshots]
	const snapshots = applyPriceOverrides(listed, read.overrides, warnings)
	const version = createHash('sha256')
		.update(table.digest)
		.update(auto === null || auto.snapshots.length === 0 ? '' : JSON.stringify(auto.snapshots))
		.update('\0')
		.update(canonicalOverrides(read.overrides))
		.digest('hex')
		.slice(0, 16)
	return { snapshots, version, overrides: read.overrides, warnings, checkedAt: auto?.checkedAt ?? null }
}

/** Snapshots only, with the owner's overrides when `pricesDir` is the bundled table. */
export function loadPriceSnapshots(pricesDir: string = PRICES_DIR): readonly PriceSnapshot[] {
	return loadPriceTable({ pricesDir }).snapshots
}
