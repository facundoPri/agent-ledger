import type { CostStateObservation, ModelId, Request, TokenCounts } from '../domain.ts'

export type PriceTier = 'input' | 'output' | 'cacheRead' | 'cacheWrite5m' | 'cacheWrite1h'

export interface TierPrices {
	readonly input: number | null
	readonly output: number | null
	readonly cacheRead: number | null
	readonly cacheWrite5m: number | null
	readonly cacheWrite1h: number | null
}

export interface LargePromptPriceCard extends TierPrices {
	readonly above: number
}

export interface ModelPriceCard extends TierPrices {
	readonly derived: readonly PriceTier[]
	readonly largePrompt: LargePromptPriceCard | null
	/** Last day (YYYY-MM-DD, UTC) of a promotional price. After it the list price is unknown. */
	readonly promoUntil?: string | null
	readonly note?: string | null
	/** Tiers whose price came from the user's `prices.local.json` instead of the table. */
	readonly overridden?: readonly PriceTier[]
}

export interface PriceSnapshot {
	readonly asOf: string
	readonly asOfMs: number
	/** The official pricing page, or a short description when there is none. */
	readonly source: string
	/** Date the source was read, when it shows no date of its own. */
	readonly accessed?: string
	readonly note?: string | null
	readonly models: Readonly<Record<string, ModelPriceCard>>
}

export type UnpricedReason = 'no_snapshot' | 'unknown_model' | 'null_tier'

/** `costUsd` split by token kind. Cache write is the 5 m and 1 h writes together. */
export interface UsdByKind {
	readonly uncached: number
	readonly cacheRead: number
	readonly cacheWrite: number
	readonly output: number
}

export type RequestPriceResult =
	| {
			readonly kind: 'priced'
			readonly costUsd: number
			/** Summed in the same pass as `costUsd`, so the kinds add up to it. */
			readonly byKind: UsdByKind
			readonly snapshotId: string
			readonly usedLargePrompt: boolean
			readonly usedDerivedPrice: boolean
	  }
	| {
			readonly kind: 'unpriced'
			readonly costUsd: null
			readonly snapshotId: string | null
			readonly usedLargePrompt: boolean
			readonly usedDerivedPrice: false
			readonly unpricedReason: UnpricedReason
	  }

export interface CostStateModelCheck {
	readonly model: ModelId
	readonly samples: number
	readonly withinTolerance: number
	readonly medianRatio: number
	readonly minRatio: number
	readonly maxRatio: number
	readonly ok: boolean
}

export type CostStateCheckStatus = 'passed' | 'failed' | 'unchecked'

export interface CostStateCheckResult {
	readonly status: CostStateCheckStatus
	readonly ok: boolean
	readonly toleranceMin: number
	readonly toleranceMax: number
	readonly totalObservations: number
	readonly checkedObservations: number
	readonly skippedUnsplit: number
	readonly unpricedObservations: number
	readonly priceSnapshotIdsUsed: readonly string[]
	readonly models: readonly CostStateModelCheck[]
}

const TOKENS_PER_MILLION = 1_000_000
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const PRICE_TIERS: readonly PriceTier[] = [
	'input',
	'output',
	'cacheRead',
	'cacheWrite5m',
	'cacheWrite1h',
]
const PRICE_TIER_SET: ReadonlySet<string> = new Set(PRICE_TIERS)

const MS_PER_DAY = 86_400_000

export const COST_STATE_RATIO_MIN = 0.99
export const COST_STATE_RATIO_MAX = 1.01

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseNullablePrice(value: unknown, field: string): number | null {
	if (value === null) return null
	if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
		return value
	}
	throw new Error(`Invalid price snapshot field "${field}": expected non-negative number or null`)
}

function parseAsOfMs(asOf: string): number {
	const match = DATE_PATTERN.exec(asOf)
	if (!match) {
		throw new Error(`Invalid price snapshot asOf date: "${asOf}"`)
	}
	const year = Number.parseInt(match[1]!, 10)
	const month = Number.parseInt(match[2]!, 10)
	const day = Number.parseInt(match[3]!, 10)
	const ms = Date.UTC(year, month - 1, day)
	const roundTrip = new Date(ms)
	if (
		roundTrip.getUTCFullYear() !== year ||
		roundTrip.getUTCMonth() + 1 !== month ||
		roundTrip.getUTCDate() !== day
	) {
		throw new Error(`Invalid calendar date in price snapshot asOf: "${asOf}"`)
	}
	return ms
}

function parseOptionalText(value: unknown, field: string): string | null {
	if (value === undefined || value === null) return null
	if (typeof value === 'string' && value.length > 0) return value
	throw new Error(`Invalid price snapshot field "${field}": expected non-empty string`)
}

function parseOptionalDate(value: unknown, field: string): string | null {
	const text = parseOptionalText(value, field)
	if (text !== null) parseAsOfMs(text)
	return text
}

function parseTierPrices(record: Record<string, unknown>, context: string): TierPrices {
	return {
		input: parseNullablePrice(record.input, `${context}.input`),
		output: parseNullablePrice(record.output, `${context}.output`),
		cacheRead: parseNullablePrice(record.cacheRead, `${context}.cacheRead`),
		cacheWrite5m: parseNullablePrice(record.cacheWrite5m, `${context}.cacheWrite5m`),
		cacheWrite1h: parseNullablePrice(record.cacheWrite1h, `${context}.cacheWrite1h`),
	}
}

function parseDerivedList(value: unknown, context: string): readonly PriceTier[] {
	if (value === undefined) return []
	if (!Array.isArray(value)) {
		throw new Error(`Invalid price snapshot field "${context}.derived": expected array`)
	}
	const derived: PriceTier[] = []
	for (const entry of value) {
		if (typeof entry !== 'string' || !PRICE_TIER_SET.has(entry)) {
			throw new Error(`Invalid derived tier in "${context}.derived"`)
		}
		derived.push(entry as PriceTier)
	}
	return derived
}

function parseLargePromptCard(value: unknown, context: string): LargePromptPriceCard | null {
	if (value === undefined || value === null) return null
	if (!isRecord(value)) {
		throw new Error(`Invalid price snapshot field "${context}.largePrompt": expected object`)
	}
	const above = value.above
	if (typeof above !== 'number' || !Number.isFinite(above) || above < 0) {
		throw new Error(`Invalid price snapshot field "${context}.largePrompt.above"`)
	}
	return {
		above,
		...parseTierPrices(value, `${context}.largePrompt`),
	}
}

export function parsePriceSnapshot(raw: unknown): PriceSnapshot {
	if (!isRecord(raw)) {
		throw new Error('Invalid price snapshot: expected object')
	}
	const asOf = raw.asOf
	const source = raw.source
	const modelsRaw = raw.models
	if (typeof asOf !== 'string' || asOf.length === 0) {
		throw new Error('Invalid price snapshot: missing asOf')
	}
	if (typeof source !== 'string' || source.length === 0) {
		throw new Error('Invalid price snapshot: missing source')
	}
	if (!isRecord(modelsRaw)) {
		throw new Error('Invalid price snapshot: missing models')
	}

	const asOfMs = parseAsOfMs(asOf)
	const accessed = parseOptionalDate(raw.accessed, 'accessed')
	const note = parseOptionalText(raw.note, 'note')
	const models: Record<string, ModelPriceCard> = Object.create(null) as Record<string, ModelPriceCard>

	for (const [modelId, cardRaw] of Object.entries(modelsRaw)) {
		if (!isRecord(cardRaw)) {
			throw new Error(`Invalid model price card for "${modelId}"`)
		}
		models[modelId] = {
			...parseTierPrices(cardRaw, `models.${modelId}`),
			derived: parseDerivedList(cardRaw.derived, `models.${modelId}`),
			largePrompt: parseLargePromptCard(cardRaw.largePrompt, `models.${modelId}`),
			promoUntil: parseOptionalDate(cardRaw.promoUntil, `models.${modelId}.promoUntil`),
			note: parseOptionalText(cardRaw.note, `models.${modelId}.note`),
		}
	}

	return { asOf, asOfMs, source, ...(accessed === null ? {} : { accessed }), note, models }
}

export function promptTokens(tokens: TokenCounts): number {
	return tokens.uncached + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h
}

export function selectPriceSnapshot(
	snapshots: readonly PriceSnapshot[],
	atMs: number,
): PriceSnapshot | null {
	if (snapshots.length === 0) return null

	let bestAtOrBefore: PriceSnapshot | null = null
	let earliest: PriceSnapshot = snapshots[0]!

	for (const snapshot of snapshots) {
		if (snapshot.asOfMs < earliest.asOfMs) {
			earliest = snapshot
		}
		if (snapshot.asOfMs <= atMs) {
			if (bestAtOrBefore === null || snapshot.asOfMs > bestAtOrBefore.asOfMs) {
				bestAtOrBefore = snapshot
			}
		}
	}

	// Historical transcripts predate the initial snapshot; apply the earliest known snapshot.
	return bestAtOrBefore ?? earliest
}

/**
 * The snapshot that prices `model` at `atMs`. A later snapshot may list only some models, so a model
 * missing from the dated pick falls back to the newest earlier snapshot that has it, then to the oldest
 * later one (the same rule that applies the earliest snapshot to transcripts that predate it).
 */
export function selectModelSnapshot(
	snapshots: readonly PriceSnapshot[],
	atMs: number,
	model: ModelId,
): PriceSnapshot | null {
	const dated = selectPriceSnapshot(snapshots, atMs)
	if (dated === null || Object.hasOwn(dated.models, model)) return dated

	let before: PriceSnapshot | null = null
	let oldest: PriceSnapshot | null = null
	for (const snapshot of snapshots) {
		if (!Object.hasOwn(snapshot.models, model)) continue
		if (snapshot.asOfMs <= atMs && (before === null || snapshot.asOfMs > before.asOfMs)) {
			before = snapshot
		}
		if (oldest === null || snapshot.asOfMs < oldest.asOfMs) {
			oldest = snapshot
		}
	}
	return before ?? oldest ?? dated
}

/** True once the day named by `promoUntil` has ended (UTC), so the table's price is no longer the list price. */
export function isPromoExpired(card: Pick<ModelPriceCard, 'promoUntil'>, atMs: number): boolean {
	if (card.promoUntil === undefined || card.promoUntil === null) return false
	return atMs >= parseAsOfMs(card.promoUntil) + MS_PER_DAY
}

const TOKEN_TIER_BINDINGS: readonly {
	readonly tier: PriceTier
	readonly kind: keyof UsdByKind
	readonly getTokens: (tokens: TokenCounts) => number
}[] = [
	{ tier: 'input', kind: 'uncached', getTokens: (t) => t.uncached },
	{ tier: 'output', kind: 'output', getTokens: (t) => t.output },
	{ tier: 'cacheRead', kind: 'cacheRead', getTokens: (t) => t.cacheRead },
	{ tier: 'cacheWrite5m', kind: 'cacheWrite', getTokens: (t) => t.cacheWrite5m },
	{ tier: 'cacheWrite1h', kind: 'cacheWrite', getTokens: (t) => t.cacheWrite1h },
]

interface SelectedModelCard {
	readonly card: ModelPriceCard
	readonly prices: TierPrices
	readonly usedLargePrompt: boolean
}

function selectActiveModelCard(
	snapshot: PriceSnapshot,
	model: ModelId,
	tokens: TokenCounts,
): SelectedModelCard | null {
	if (!Object.hasOwn(snapshot.models, model)) {
		return null
	}
	const card = snapshot.models[model]!
	const prompt = promptTokens(tokens)
	const usedLargePrompt = card.largePrompt !== null && prompt > card.largePrompt.above
	const prices: TierPrices = usedLargePrompt ? card.largePrompt! : card
	return { card, prices, usedLargePrompt }
}

export function priceTokens(
	snapshot: PriceSnapshot,
	model: ModelId,
	tokens: TokenCounts,
): RequestPriceResult {
	const selected = selectActiveModelCard(snapshot, model, tokens)
	if (!selected) {
		return {
			kind: 'unpriced',
			costUsd: null,
			snapshotId: snapshot.asOf,
			usedLargePrompt: false,
			usedDerivedPrice: false,
			unpricedReason: 'unknown_model',
		}
	}

	const { card, prices: activeCard, usedLargePrompt } = selected
	const derivedSet = card.derived.length > 0 ? new Set<PriceTier>(card.derived) : null

	let totalUsd = 0
	const kinds = { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
	let usedDerivedPrice = false

	for (const binding of TOKEN_TIER_BINDINGS) {
		const count = binding.getTokens(tokens)
		if (count <= 0) continue

		const rate = activeCard[binding.tier]
		if (rate === null) {
			return {
				kind: 'unpriced',
				costUsd: null,
				snapshotId: snapshot.asOf,
				usedLargePrompt,
				usedDerivedPrice: false,
				unpricedReason: 'null_tier',
			}
		}

		if (derivedSet?.has(binding.tier)) {
			usedDerivedPrice = true
		}
		const usd = (count * rate) / TOKENS_PER_MILLION
		totalUsd += usd
		kinds[binding.kind] += usd
	}

	return {
		kind: 'priced',
		costUsd: totalUsd,
		byKind: kinds,
		snapshotId: snapshot.asOf,
		usedLargePrompt,
		usedDerivedPrice,
	}
}

export interface ResolvedTierPrices {
	readonly snapshotId: string
	readonly prices: TierPrices
	readonly derived: readonly PriceTier[]
	readonly usedLargePrompt: boolean
}

export function resolveRequestTierPrices(
	snapshots: readonly PriceSnapshot[],
	model: ModelId,
	atMs: number,
	tokens: TokenCounts,
): ResolvedTierPrices | null {
	const snapshot = selectModelSnapshot(snapshots, atMs, model)
	if (!snapshot) {
		return null
	}
	const selected = selectActiveModelCard(snapshot, model, tokens)
	if (!selected) {
		return null
	}
	return {
		snapshotId: snapshot.asOf,
		prices: selected.prices,
		derived: selected.card.derived,
		usedLargePrompt: selected.usedLargePrompt,
	}
}

export function priceRequest(
	snapshots: readonly PriceSnapshot[],
	request: Request,
): RequestPriceResult {
	const snapshot = selectModelSnapshot(snapshots, request.at, request.model)
	if (!snapshot) {
		return {
			kind: 'unpriced',
			costUsd: null,
			snapshotId: null,
			usedLargePrompt: false,
			usedDerivedPrice: false,
			unpricedReason: 'no_snapshot',
		}
	}
	return priceTokens(snapshot, request.model, request.tokens)
}

function median(values: readonly number[]): number {
	const sorted = values.slice().sort((a, b) => a - b)
	const mid = Math.floor(sorted.length / 2)
	if (sorted.length % 2 === 1) {
		return sorted[mid]!
	}
	return (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function checkCostStatePrices(
	snapshots: readonly PriceSnapshot[],
	observations: readonly CostStateObservation[],
): CostStateCheckResult {
	const ratiosByModel = new Map<ModelId, number[]>()
	const usedSnapshots = new Set<string>()
	let checkedObservations = 0
	let skippedUnsplit = 0
	let unpricedObservations = 0

	for (const obs of observations) {
		if (obs.costUsd <= 0) continue

		// Older cost-state rows omit ephemeral 5m/1h write counts, so write tier is ambiguous.
		if (!obs.hasWriteSplit) {
			skippedUnsplit += 1
			continue
		}

		const snapshot = selectModelSnapshot(snapshots, obs.at, obs.model)
		if (!snapshot || !Object.hasOwn(snapshot.models, obs.model)) {
			unpricedObservations += 1
			continue
		}

		// Cumulative cost-state aggregates across requests, so large-prompt thresholds cannot be checked here.
		const card = snapshot.models[obs.model]!
		let calculatedUsd = 0
		let missingTier = false
		for (const binding of TOKEN_TIER_BINDINGS) {
			const count = binding.getTokens(obs.tokens)
			if (count <= 0) continue
			const rate = card[binding.tier]
			if (rate === null) {
				missingTier = true
				break
			}
			calculatedUsd += (count * rate) / TOKENS_PER_MILLION
		}

		if (missingTier) {
			unpricedObservations += 1
			continue
		}

		const ratio = calculatedUsd / obs.costUsd
		if (!Number.isFinite(ratio)) continue

		usedSnapshots.add(snapshot.asOf)
		checkedObservations += 1
		const list = ratiosByModel.get(obs.model)
		if (list) {
			list.push(ratio)
		} else {
			ratiosByModel.set(obs.model, [ratio])
		}
	}

	const models: CostStateModelCheck[] = []
	for (const [model, ratios] of [...ratiosByModel.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		let withinTolerance = 0
		let minRatio = Number.POSITIVE_INFINITY
		let maxRatio = Number.NEGATIVE_INFINITY
		for (const ratio of ratios) {
			if (ratio >= COST_STATE_RATIO_MIN && ratio <= COST_STATE_RATIO_MAX) {
				withinTolerance += 1
			}
			if (ratio < minRatio) minRatio = ratio
			if (ratio > maxRatio) maxRatio = ratio
		}
		const medianRatio = median(ratios)
		const ok = medianRatio >= COST_STATE_RATIO_MIN && medianRatio <= COST_STATE_RATIO_MAX
		models.push({
			model,
			samples: ratios.length,
			withinTolerance,
			medianRatio,
			minRatio,
			maxRatio,
			ok,
		})
	}

	const status: CostStateCheckStatus =
		models.length === 0 ? 'unchecked' : models.every((entry) => entry.ok) ? 'passed' : 'failed'

	return {
		status,
		ok: status === 'passed',
		toleranceMin: COST_STATE_RATIO_MIN,
		toleranceMax: COST_STATE_RATIO_MAX,
		totalObservations: observations.length,
		checkedObservations,
		skippedUnsplit,
		unpricedObservations,
		priceSnapshotIdsUsed: [...usedSnapshots].sort((a, b) => a.localeCompare(b)),
		models,
	}
}
