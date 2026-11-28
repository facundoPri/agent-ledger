// Settings → Prices: reads the price table with the owner's overrides, and edits `prices.local.json`.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { ModelPriceCard, PriceSnapshot, PriceTier } from '../engine/cost.ts'
import {
	loadPriceTable,
	OVERRIDE_TIERS,
	parsePriceOverrides,
	PRICE_OVERRIDES_FILE_VERSION,
	type ModelPriceOverride,
	type PriceOverrides,
	type TierOverrides,
} from '../prices/load.ts'
import { withFileLock } from '../store.ts'
import type { PriceEdit, PriceRates, PriceRow, PricesRequestInput, PricesResponse, TablePrice } from './protocol.ts'

/** A rate above this is a typo, not a price: the dearest listed rate is 75. */
export const MAX_USD_PER_MTOK = 10_000
const MAX_MODEL_LENGTH = 200
// Any key the loader accepts, so a model the owner priced by hand can always be reset; control characters never.
const CONTROL = /[\u0000-\u001f\u007f]/

export type PriceChange = { readonly kind: 'edit'; readonly edit: PriceEdit } | { readonly kind: 'reset'; readonly model: string }

export class PriceOverridesFileError extends Error {
	constructor(name: 'PriceOverridesMalformed' | 'PriceOverridesUnreadable', message: string) {
		super(message)
		this.name = name
	}
}

function invalid(message: string): Error & { code: string } {
	return Object.assign(new Error(message), { code: 'invalid_params' })
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isModel = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_MODEL_LENGTH && !CONTROL.test(value)

export function isValidRate(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_USD_PER_MTOK
}

/** `null`: a plain read. Throws `invalid_params` on anything off-shape. */
export function parsePricesInput(input: unknown): PriceChange | null {
	if (input === undefined || input === null) return null
	if (!isRecord(input)) throw invalid('expected an object')
	const { edit, reset } = input
	if (edit !== undefined && reset !== undefined) throw invalid('send edit or reset, not both')
	if (reset !== undefined) {
		if (!isModel(reset)) throw invalid('reset must be a model id')
		return { kind: 'reset', model: reset }
	}
	if (edit === undefined) return null
	if (!isRecord(edit)) throw invalid('edit must be an object')
	if (!isModel(edit.model)) throw invalid('edit.model must be a model id')
	if (!OVERRIDE_TIERS.includes(edit.tier as PriceTier)) throw invalid(`edit.tier must be one of ${OVERRIDE_TIERS.join(', ')}`)
	if (typeof edit.long !== 'boolean') throw invalid('edit.long must be a boolean')
	if (edit.usdPerMTok !== null && !isValidRate(edit.usdPerMTok)) throw invalid(`edit.usdPerMTok must be a number from 0 to ${MAX_USD_PER_MTOK}, or null`)
	return { kind: 'edit', edit: { model: edit.model, tier: edit.tier as PriceTier, long: edit.long, usdPerMTok: edit.usdPerMTok as number | null } }
}

/** The card a model is priced with today: the newest table file that lists it. */
function tableCard(snapshots: readonly PriceSnapshot[], model: string): { snapshot: PriceSnapshot; card: ModelPriceCard } | null {
	let best: PriceSnapshot | null = null
	for (const snapshot of snapshots) {
		if (Object.hasOwn(snapshot.models, model) && (best === null || snapshot.asOfMs > best.asOfMs)) best = snapshot
	}
	return best === null ? null : { snapshot: best, card: best.models[model]! }
}

const ratesOf = (card: Readonly<Record<PriceTier, number | null>>): PriceRates => ({
	input: card.input,
	cacheRead: card.cacheRead,
	cacheWrite5m: card.cacheWrite5m,
	cacheWrite1h: card.cacheWrite1h,
	output: card.output,
})

function tablePrice(snapshots: readonly PriceSnapshot[], model: string): TablePrice | null {
	const found = tableCard(snapshots, model)
	if (found === null) return null
	const { snapshot, card } = found
	return {
		rates: ratesOf(card),
		long: card.largePrompt === null ? null : { ...ratesOf(card.largePrompt), above: card.largePrompt.above },
		source: snapshot.source,
		asOf: snapshot.accessed ?? snapshot.asOf,
		promoUntil: card.promoUntil ?? null,
		derived: card.derived,
	}
}

function withTier(tiers: TierOverrides, tier: PriceTier, value: { usdPerMTok: number; setAt: string } | null): TierOverrides {
	const next: Partial<Record<PriceTier, { usdPerMTok: number; setAt: string }>> = { ...tiers }
	if (value === null) delete next[tier]
	else next[tier] = value
	return next
}

const isEmpty = (tiers: TierOverrides): boolean => OVERRIDE_TIERS.every((tier) => tiers[tier] === undefined)

/**
 * The overrides after one change. A rate equal to the table's drops the override, so the file only holds real edits.
 * Long-context rates need a threshold: the table's, or one the owner wrote in the file by hand.
 */
export function applyPriceChange(overrides: PriceOverrides, snapshots: readonly PriceSnapshot[], change: PriceChange, setAt: string): PriceOverrides {
	const next: Record<string, ModelPriceOverride> = Object.assign(Object.create(null) as Record<string, ModelPriceOverride>, overrides)
	if (change.kind === 'reset') {
		delete next[change.model]
		return next
	}
	const { model, tier, long, usdPerMTok } = change.edit
	const card = tableCard(snapshots, model)?.card ?? null
	const current: ModelPriceOverride = Object.hasOwn(next, model) ? next[model]! : { tiers: {}, largePrompt: null }
	const tableRate = long ? (card?.largePrompt?.[tier] ?? null) : (card?.[tier] ?? null)
	const held = long ? current.largePrompt?.tiers[tier] : current.tiers[tier]
	// The same rate again keeps its date: "edited Nov 27" stays the day the owner set it.
	const entry = usdPerMTok === null || usdPerMTok === tableRate ? null : held?.usdPerMTok === usdPerMTok ? held : { usdPerMTok, setAt }

	let updated: ModelPriceOverride
	if (long) {
		const above = current.largePrompt?.above ?? null
		if (entry !== null && above === null && (card?.largePrompt ?? null) === null) throw invalid(`${model} has no long-context threshold`)
		const tiers = withTier(current.largePrompt?.tiers ?? {}, tier, entry)
		updated = { ...current, largePrompt: isEmpty(tiers) && above === null ? null : { above, tiers } }
	} else {
		updated = { ...current, tiers: withTier(current.tiers, tier, entry) }
	}
	if (isEmpty(updated.tiers) && updated.largePrompt === null) delete next[model]
	else next[model] = updated
	return next
}

/** The file form `parsePriceOverrides` reads back. Keys sorted, so equal overrides write equal bytes. */
export function serializePriceOverrides(overrides: PriceOverrides, extra: ExtraKeys = {}): string {
	const tiers = (t: TierOverrides) =>
		Object.fromEntries(OVERRIDE_TIERS.flatMap((tier) => (t[tier] === undefined ? [] : [[tier, { usdPerMTok: t[tier]!.usdPerMTok, setAt: t[tier]!.setAt }]])))
	const models = Object.fromEntries(
		Object.keys(overrides)
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
			.map((model) => {
				const entry = overrides[model]!
				const large = entry.largePrompt === null ? {} : { largePrompt: { ...(entry.largePrompt.above === null ? {} : { above: entry.largePrompt.above }), ...tiers(entry.largePrompt.tiers) } }
				return [model, { ...tiers(entry.tiers), ...large }]
			}),
	)
	return `${JSON.stringify({ ...extra, version: PRICE_OVERRIDES_FILE_VERSION, models }, null, '\t')}\n`
}

/** Keys of the file the loader does not read (a `$schema`, a comment): kept as written on every rewrite. */
type ExtraKeys = Readonly<Record<string, unknown>>

/** Strict, unlike the loader: an edit must never replace a file the owner hand-wrote and got wrong. */
function readOverridesStrict(path: string): { overrides: PriceOverrides; extra: ExtraKeys } {
	let text: string
	try {
		text = readFileSync(path, 'utf8')
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { overrides: Object.create(null) as PriceOverrides, extra: {} }
		throw new PriceOverridesFileError('PriceOverridesUnreadable', `cannot read ${basename(path)} (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
	}
	try {
		const raw = JSON.parse(text) as unknown
		const overrides = parsePriceOverrides(raw)
		const extra = Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([key]) => key !== 'version' && key !== 'models'))
		return { overrides, extra }
	} catch (error) {
		throw new PriceOverridesFileError('PriceOverridesMalformed', `${basename(path)} is malformed (${error instanceof SyntaxError ? 'not valid JSON' : (error as Error).message})`)
	}
}

/**
 * Applies one change to `prices.local.json` under `<file>.lock`: the read, the change and the publish (a private temp
 * file and `rename()`) all inside the lock. Returns whether the file changed.
 */
export async function writePriceChange(path: string, snapshots: readonly PriceSnapshot[], change: PriceChange, nowMs: number): Promise<boolean> {
	const dir = dirname(path)
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	return withFileLock(`${path}.lock`, () => {
		const { overrides, extra } = readOverridesStrict(path)
		const next = applyPriceChange(overrides, snapshots, change, new Date(nowMs).toISOString())
		const body = serializePriceOverrides(next, extra)
		// Compared as overrides, not bytes: a hand-formatted file that this change leaves equal is not rewritten.
		if (body === serializePriceOverrides(overrides, extra)) return false
		const temp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
		try {
			writeFileSync(temp, body, { mode: 0o600, flag: 'wx' })
			renameSync(temp, path)
		} catch (error) {
			rmSync(temp, { force: true })
			throw error
		}
		return true
	})
}

/** Every model the table lists or the owner priced, sorted by id. */
export function priceRows(overridesPath: string): { version: string; rows: PriceRow[]; warnings: string[] } {
	const table = loadPriceTable({ overridesPath: null })
	const priced = loadPriceTable({ overridesPath })
	const models = new Set<string>(Object.keys(priced.overrides))
	for (const snapshot of table.snapshots) for (const model of Object.keys(snapshot.models)) models.add(model)
	const rows = [...models]
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		.map((model): PriceRow => {
			const override = Object.hasOwn(priced.overrides, model) ? priced.overrides[model]! : null
			return { model, table: tablePrice(table.snapshots, model), overrides: override?.tiers ?? {}, longOverrides: override?.largePrompt?.tiers ?? {} }
		})
	return { version: priced.version, rows, warnings: priced.warnings.map((warning) => warning.code) }
}

export interface PricesHandlerDeps {
	readonly overridesPath: () => string
	readonly now?: () => number
	readonly disposed: () => boolean
	/** The file changed: rebuild the snapshot and the views with the new prices. */
	readonly changed: () => void
	/** Holds the write until deactivate has waited for it. */
	readonly track: <T>(work: Promise<T>) => Promise<T>
}

function errorName(error: unknown): string {
	return error instanceof Error && error.name.length > 0 ? error.name : 'Error'
}

/**
 * Registers `prices`. Requests run one after another in arrival order, so a read sent after an edit sees it and two
 * quick edits land in the order they were made. The file lock orders them against any other process.
 */
export function registerPricesHandler(orca: OrcaWorkerApi, deps: PricesHandlerDeps): Disposable {
	let queue: Promise<unknown> = Promise.resolve()
	const now = deps.now ?? Date.now

	const run = async (change: PriceChange | null): Promise<PricesResponse> => {
		const path = deps.overridesPath()
		if (change !== null) {
			if (deps.disposed()) throw Object.assign(new Error('the plugin is shutting down'), { code: 'unavailable' })
			try {
				if (await writePriceChange(path, loadPriceTable({ overridesPath: null }).snapshots, change, now())) deps.changed()
			} catch (error) {
				if ((error as { code?: unknown }).code === 'invalid_params') throw error
				return { status: 'error', errorName: errorName(error) }
			}
		}
		try {
			return { status: 'ready', ...priceRows(path) }
		} catch (error) {
			return { status: 'error', errorName: errorName(error) }
		}
	}

	return orca.panels.handle('prices', async (input: PricesRequestInput) => {
		const change = parsePricesInput(input)
		const answer = queue.then(() => run(change))
		queue = answer.catch(() => undefined)
		return change === null ? answer : deps.track(answer)
	})
}
