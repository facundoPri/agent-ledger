import type { CorePart } from '../../../../src/engine/snapshot.ts'
import type { PriceTier } from '../../../../src/engine/cost.ts'
import type { PriceRow, RateOverride } from '../../../../src/plugin/protocol.ts'
import { inRange, type IsoDay } from '@/shell/filters'
import type { ResolvedFilters } from '@/shell/snapshot'

/** The columns in table order. `cacheRead` is "cached input". */
export const RATE_COLUMNS: readonly { readonly tier: PriceTier; readonly label: string; readonly short: string }[] = [
	{ tier: 'input', label: 'Input', short: 'Input' },
	{ tier: 'cacheRead', label: 'Cache read', short: 'Read' },
	{ tier: 'cacheWrite5m', label: 'Write 5m', short: 'Write 5m' },
	{ tier: 'cacheWrite1h', label: 'Write 1h', short: 'Write 1h' },
	{ tier: 'output', label: 'Output', short: 'Output' },
]

/** Same bound the worker enforces. */
export const MAX_RATE = 10_000

/** Ids the data carries that are not models anyone is billed for. */
const NOT_MODELS: ReadonlySet<string> = new Set(['unknown', '<synthetic>'])

export interface Use {
	readonly tokens: number
	/** Dollars of the priced requests; `null` when none was priced. */
	readonly usd: number | null
	/** Tokens of days that had any request without a price. */
	readonly unpricedTokens: number
}

const NO_USE: Use = { tokens: 0, usd: null, unpricedTokens: 0 }

/** One cell: what prices the tier now, and whether the owner set it. */
export interface RateCell {
	readonly tier: PriceTier
	readonly long: boolean
	/** `null`: no price for this tier. */
	readonly value: number | null
	readonly table: number | null
	readonly override: RateOverride | null
	/** The table derived it from another tier (estimated). */
	readonly derived: boolean
}

export interface ModelRow {
	readonly model: string
	readonly harness: string | null
	readonly use: Use
	readonly cells: readonly RateCell[]
	/** Long-context cells, billed above `longAbove` prompt tokens. `null` when the model has no long-context price. */
	readonly longCells: readonly RateCell[] | null
	readonly longAbove: number | null
	/** Tiers the model has: a Claude model has cache writes, an OpenAI one does not. */
	readonly tiers: ReadonlySet<PriceTier>
	readonly source: string | null
	readonly asOf: string | null
	readonly promoUntil: string | null
	/** Newest `setAt` of any override, or null. */
	readonly editedAt: string | null
	/** Nothing prices any tier. */
	readonly noPrice: boolean
}

export interface HarnessGroup {
	readonly harness: string | null
	readonly rows: readonly ModelRow[]
}

/** Use per model in the filter, and the harness each model ran in most (by tokens, all time). */
export function modelUse(core: CorePart, filters: ResolvedFilters): { use: Map<string, Use>; harness: Map<string, string> } {
	const { daily, dims } = core
	const use = new Map<string, { tokens: number; usd: number; priced: boolean; unpricedTokens: number }>()
	const byHarness = new Map<string, Map<string, number>>()
	for (let i = 0; i < daily.day.length; i += 1) {
		const model = dims.model[daily.model[i]!]!
		const harness = dims.harness[daily.harness[i]!]!
		const tokens = daily.uncached[i]! + daily.cacheRead[i]! + daily.cacheWrite[i]! + daily.output[i]!
		const counts = byHarness.get(model) ?? new Map<string, number>()
		counts.set(harness, (counts.get(harness) ?? 0) + tokens + daily.requests[i]!)
		byHarness.set(model, counts)
		const day = dims.day[daily.day[i]!]! as IsoDay
		const repo = dims.repo[daily.repo[i]!]!
		if (!filters.harnesses.has(harness) || !inRange(day, filters.range)) continue
		if (filters.repo.kind === 'others' ? repo !== null : filters.repo.kind === 'repo' && repo !== filters.repo.id) continue
		const acc = use.get(model) ?? { tokens: 0, usd: 0, priced: false, unpricedTokens: 0 }
		acc.tokens += tokens
		const usd = daily.usd[i]!
		if (usd !== null) {
			acc.usd += usd
			acc.priced = true
		}
		if (daily.unpriced[i]! > 0) acc.unpricedTokens += tokens
		use.set(model, acc)
	}
	const harness = new Map<string, string>()
	for (const [model, counts] of byHarness) harness.set(model, [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0])
	return {
		use: new Map([...use].map(([model, u]) => [model, { tokens: u.tokens, usd: u.priced ? u.usd : null, unpricedTokens: u.unpricedTokens }])),
		harness,
	}
}

const newest = (dates: readonly (string | undefined)[]): string | null => dates.filter((d): d is string => d !== undefined).sort().at(-1) ?? null

function cellsOf(tierValues: (tier: PriceTier) => number | null, overrides: PriceRow['overrides'], derived: readonly PriceTier[], long: boolean): RateCell[] {
	return RATE_COLUMNS.map(({ tier }) => {
		const override = overrides[tier] ?? null
		const table = tierValues(tier)
		return { tier, long, value: override?.usdPerMTok ?? table, table, override, derived: override === null && table !== null && derived.includes(tier) }
	})
}

/**
 * One row per model seen in the data, plus any model the owner priced by hand, grouped by the harness it ran in.
 * Groups follow the harness order of the data; rows sort by use in the filter, then by name.
 */
export function buildRows(prices: readonly PriceRow[], core: CorePart, filters: ResolvedFilters): HarnessGroup[] {
	const { use, harness } = modelUse(core, filters)
	const byModel = new Map(prices.map((row) => [row.model, row]))
	const models = new Set([...harness.keys()].filter((m) => !NOT_MODELS.has(m)))
	for (const row of prices) if (Object.keys(row.overrides).length > 0 || Object.keys(row.longOverrides).length > 0) models.add(row.model)

	const rows = [...models].map((model): ModelRow => {
		const price = byModel.get(model) ?? null
		const table = price?.table ?? null
		const overrides = price?.overrides ?? {}
		const longOverrides = price?.longOverrides ?? {}
		const derived = table?.derived ?? []
		const cells = cellsOf((tier) => table?.rates[tier] ?? null, overrides, derived, false)
		const long = table?.long ?? null
		const longCells = long === null ? null : cellsOf((tier) => long[tier], longOverrides, derived, true)
		const writes = cells.some((c) => (c.tier === 'cacheWrite5m' || c.tier === 'cacheWrite1h') && c.value !== null) || model.startsWith('claude-')
		const tiers = new Set(RATE_COLUMNS.map((c) => c.tier).filter((tier) => writes || (tier !== 'cacheWrite5m' && tier !== 'cacheWrite1h')))
		const all = [...cells, ...(longCells ?? [])]
		return {
			model,
			harness: harness.get(model) ?? null,
			use: use.get(model) ?? NO_USE,
			cells,
			longCells,
			longAbove: long?.above ?? null,
			tiers,
			source: table?.source ?? null,
			asOf: table?.asOf ?? null,
			promoUntil: table?.promoUntil ?? null,
			editedAt: newest(all.map((c) => c.override?.setAt)),
			noPrice: all.every((c) => c.value === null),
		}
	})

	const order = [...core.dims.harness]
	const groups = new Map<string | null, ModelRow[]>()
	for (const row of rows) {
		const list = groups.get(row.harness) ?? []
		list.push(row)
		groups.set(row.harness, list)
	}
	const rank = (h: string | null) => (h === null ? Infinity : order.indexOf(h))
	return [...groups]
		.sort((a, b) => rank(a[0]) - rank(b[0]))
		.map(([h, list]) => ({ harness: h, rows: list.sort((a, b) => useKey(b.use, filters) - useKey(a.use, filters) || b.use.tokens - a.use.tokens || a.model.localeCompare(b.model)) }))
}

const useKey = (use: Use, filters: ResolvedFilters): number => (filters.unit === 'usd' ? (use.usd ?? 0) : use.tokens)

export type ParsedRate = { readonly ok: true; readonly value: number | null } | { readonly ok: false }

/** What the owner typed. Empty clears the override; anything else must be a plain decimal from 0 to 10,000. */
export function parseRate(text: string): ParsedRate {
	const trimmed = text.trim().replace(/^\$/, '')
	if (trimmed === '') return { ok: true, value: null }
	if (!/^\d+(\.\d+)?$|^\.\d+$/.test(trimmed)) return { ok: false }
	const value = Number(trimmed)
	return Number.isFinite(value) && value <= MAX_RATE ? { ok: true, value } : { ok: false }
}

/** 4.00, 0.075, 0.005. At least two decimals, at most four. */
export function formatRate(value: number): string {
	return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4, useGrouping: false })
}

/** "Nov 27" for an ISO date or timestamp, read in local time for timestamps and as written for a bare day. */
export function formatDay(iso: string): string {
	const date = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T12:00:00`) : new Date(iso)
	return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** "developers.openai.com" for a URL; the text as written otherwise. */
export function sourceLabel(source: string): string {
	try {
		const url = new URL(source)
		return url.protocol === 'https:' || url.protocol === 'http:' ? url.hostname : source
	} catch {
		return source
	}
}

/** The promo has ended (its last day is over, UTC) by `today`. */
export const promoExpired = (promoUntil: string, today: IsoDay): boolean => today > promoUntil

/** Whole days from `from` to `to`, both `YYYY-MM-DD`. */
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)

/** "272K". */
export function formatThreshold(tokens: number): string {
	return tokens >= 1_000_000 ? `${tokens / 1_000_000}M` : `${Math.round(tokens / 1000)}K`
}

/**
 * Whether the snapshot was built with the price version the table answer reports. The snapshot version is
 * `<cache identity>|<price version>|<context>` (sync-thread `refreshSnapshot`).
 */
export const snapshotPricedWith = (coreVersion: string, priceVersion: string): boolean => coreVersion.split('|')[1] === priceVersion
