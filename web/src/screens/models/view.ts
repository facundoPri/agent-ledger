import type { CorePart } from '../../../../src/engine/snapshot.ts'
import { unpricedShare } from '@/screens/plan/model'
import { inRange, type DayRange, type IsoDay, type RepoFilter, type Unit } from '@/shell/filters'
import { ratePer1M } from '@/shell/rate'

/** The four token kinds, in tokens or in dollars. `cacheWrite` is the 5 m and 1 h writes together. */
export interface Kinds {
	uncached: number
	cacheRead: number
	cacheWrite: number
	output: number
}
export const KIND_KEYS = ['cacheRead', 'cacheWrite', 'uncached', 'output'] as const satisfies readonly (keyof Kinds)[]
const noKinds = (): Kinds => ({ uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 })
const addKinds = (into: Kinds, from: Kinds) => {
	for (const k of KIND_KEYS) into[k] += from[k]
}

/**
 * Tokens and dollars of one slice. `unpricedTokens` is the part of `tokens` with no price, never counted in `usd`.
 * A row with any unpriced request counts whole as unpriced there. The fields below follow the Plan screen's rule
 * instead (shared `ratePer1M`): a partly priced row keeps its priced dollars and counts its unpriced requests at the
 * row's average request size, so a rate here is the rate Plan shows for the same filters.
 */
export interface Amount {
	tokens: number
	usd: number
	unpricedTokens: number
	/** Dollars of every row with a price, partly priced rows included. */
	rateUsd: number
	/** Tokens of the unpriced requests, estimated for a partly priced row. */
	rateUnpricedTokens: number
	/** Some row is partly priced: its rate is an estimate. */
	partial: boolean
	/** All tokens by kind. */
	byKind: Kinds
	/** The priced share of the tokens by kind: the tokens a rate divides by. */
	pricedByKind: Kinds
	/** Dollars by kind, summing to `rateUsd`. */
	usdByKind: Kinds
}

/** Dollars per 1M priced tokens of a slice, or null when none of it is priced. */
export const rateOf = (a: Amount): number | null => ratePer1M({ usd: a.rateUsd, tokens: a.tokens, unpricedTokens: a.rateUnpricedTokens })
/** The priced tokens of a slice, the denominator of a rate. */
export const pricedTokensOf = (a: Amount): number => a.tokens - a.rateUnpricedTokens

/** Main agent; Subagents (spawned threads: subagent and workflow); other roles (auto-review and automation). */
export type Role = 'main' | 'sub' | 'other'

const ROLE_OF: ReadonlyMap<string, Role> = new Map([
	['main', 'main'],
	['subagent', 'sub'],
	['workflow', 'sub'],
	['auto-review', 'other'],
	['automation', 'other'],
])
/** A role this screen does not know yet counts as other, never as main or subagent. */
export const roleOf = (role: string): Role => ROLE_OF.get(role) ?? 'other'

/** One role (or both) of one model: its amount and its amount per effort. */
export interface Part {
	readonly total: Amount
	readonly byEffort: ReadonlyMap<string, Amount>
}

export interface ModelRow {
	readonly model: string
	readonly all: Part
	readonly main: Part
	readonly sub: Part
	readonly other: Part
	/** Main agent and Subagents sub-rows show (v2-screens.md, Models: the token rule). */
	readonly split: boolean
	/** Some of its tokens have a price. A model with none is folded under "no price" in `$`. */
	readonly priced: boolean
}

export interface ModelsView {
	/** In `$`, priced models by dollars then the rest by tokens. In Tokens, by tokens. */
	readonly rows: readonly ModelRow[]
	readonly total: Amount
	readonly main: Amount
	readonly sub: Amount
	readonly other: Amount
	/** Requests in the filter, and those with a recorded effort. */
	readonly requests: number
	readonly effortKnown: number
}

export interface ModelsFilter {
	readonly range: DayRange
	readonly harnesses: ReadonlySet<string>
	readonly repo: RepoFilter
}

export const UNKNOWN_EFFORT = 'unknown'
/** Claude's levels, then Codex's extra ones. Anything else sorts after them by name, unknown last. */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

const MIN_OF_MODEL = 0.05
const MIN_OF_TABLE = 0.02
const MIN_MIX_GAP = 0.15

const zero = (): Amount => ({ tokens: 0, usd: 0, unpricedTokens: 0, rateUsd: 0, rateUnpricedTokens: 0, partial: false, byKind: noKinds(), pricedByKind: noKinds(), usdByKind: noKinds() })
const add = (into: Amount, from: Amount) => {
	into.tokens += from.tokens
	into.usd += from.usd
	into.unpricedTokens += from.unpricedTokens
	into.rateUsd += from.rateUsd
	into.rateUnpricedTokens += from.rateUnpricedTokens
	into.partial ||= from.partial
	addKinds(into.byKind, from.byKind)
	addKinds(into.pricedByKind, from.pricedByKind)
	addKinds(into.usdByKind, from.usdByKind)
}

interface MutablePart {
	total: Amount
	byEffort: Map<string, Amount>
}
const part = (): MutablePart => ({ total: zero(), byEffort: new Map() })
const addTo = (p: MutablePart, effort: string, amount: Amount) => {
	add(p.total, amount)
	const cell = p.byEffort.get(effort) ?? zero()
	add(cell, amount)
	p.byEffort.set(effort, cell)
}

const repoMatches = (repo: string | null, filter: RepoFilter): boolean => (filter.kind === 'all' ? true : filter.kind === 'others' ? repo === null : repo === filter.id)

/** The value a cell or row shows and is shaded and sorted by. Dollars leave unpriced tokens out. */
export const valueOf = (a: Amount, unit: Unit): number => (unit === 'usd' ? a.usd : a.tokens)

/**
 * Splits the token rule's question into the one it answers: do this model's main agent and subagents spend at
 * different efforts? Only when both hold 5 % of the model and 2 % of the table, and some effort's share differs by
 * 15 points or more. Tokens, so `$ | Tokens` never changes which rows open.
 */
export function showsSplit(main: Part, sub: Part, modelTokens: number, tableTokens: number): boolean {
	const model = modelTokens
	for (const p of [main, sub]) {
		if (model <= 0 || p.total.tokens / model < MIN_OF_MODEL) return false
		if (tableTokens <= 0 || p.total.tokens / tableTokens < MIN_OF_TABLE) return false
	}
	const efforts = new Set([...main.byEffort.keys(), ...sub.byEffort.keys()])
	for (const e of efforts) {
		const a = (main.byEffort.get(e)?.tokens ?? 0) / main.total.tokens
		const b = (sub.byEffort.get(e)?.tokens ?? 0) / sub.total.tokens
		if (Math.abs(a - b) >= MIN_MIX_GAP - 1e-9) return true
	}
	return false
}

/** `daily` of the core part, filtered by range, harness and repo, by model × effort × role. */
export function modelsView(core: CorePart, filter: ModelsFilter, unit: Unit): ModelsView {
	const { daily, dims } = core
	const by = new Map<string, Record<Role, MutablePart>>()
	const total = zero()
	const roles: Record<Role, Amount> = { main: zero(), sub: zero(), other: zero() }
	let requests = 0
	let effortKnown = 0
	for (let i = 0; i < daily.day.length; i += 1) {
		if (!filter.harnesses.has(dims.harness[daily.harness[i]!]!)) continue
		if (!inRange(dims.day[daily.day[i]!]! as IsoDay, filter.range)) continue
		if (!repoMatches(dims.repo[daily.repo[i]!]!, filter.repo)) continue
		const tokens = daily.uncached[i]! + daily.cacheRead[i]! + daily.cacheWrite[i]! + daily.output[i]!
		// A row with any unpriced request counts whole as unpriced: its partial sum would read as the whole.
		const priced = daily.unpriced[i]! === 0 && daily.usd[i] !== null
		const usd = daily.usd[i] ?? null
		const unpricedPart = unpricedShare(daily.requests[i]!, daily.unpriced[i]!, usd)
		const byKind: Kinds = { uncached: daily.uncached[i]!, cacheRead: daily.cacheRead[i]!, cacheWrite: daily.cacheWrite[i]!, output: daily.output[i]! }
		const pricedByKind = noKinds()
		for (const k of KIND_KEYS) pricedByKind[k] = byKind[k] * (1 - unpricedPart)
		const usdByKind = noKinds()
		if (usd !== null) {
			usdByKind.uncached = daily.usdUncached[i] ?? 0
			usdByKind.cacheRead = daily.usdCacheRead[i] ?? 0
			usdByKind.cacheWrite = daily.usdCacheWrite[i] ?? 0
			// Output is the rest; the columns are rounded to a millionth of a dollar, so it can come out a hair below 0.
			usdByKind.output = Math.max(0, usd - usdByKind.uncached - usdByKind.cacheRead - usdByKind.cacheWrite)
		}
		const amount: Amount = {
			tokens,
			usd: priced ? daily.usd[i]! : 0,
			unpricedTokens: priced ? 0 : tokens,
			rateUsd: usd ?? 0,
			rateUnpricedTokens: tokens * unpricedPart,
			partial: usd !== null && unpricedPart > 0 && unpricedPart < 1,
			byKind,
			pricedByKind,
			usdByKind,
		}
		const effort = dims.effort[daily.effort[i]!]!
		const role = roleOf(dims.role[daily.role[i]!]!)
		const model = dims.model[daily.model[i]!]!
		const entry = by.get(model) ?? { main: part(), sub: part(), other: part() }
		addTo(entry[role], effort, amount)
		by.set(model, entry)
		add(total, amount)
		add(roles[role], amount)
		requests += daily.requests[i]!
		if (effort !== UNKNOWN_EFFORT) effortKnown += daily.requests[i]!
	}
	const rows = [...by]
		.map(([model, p]): ModelRow => {
			const all = part()
			for (const r of [p.main, p.sub, p.other]) for (const [e, a] of r.byEffort) addTo(all, e, a)
			return { model, all, ...p, split: showsSplit(p.main, p.sub, all.total.tokens, total.tokens), priced: all.total.tokens > all.total.unpricedTokens }
		})
		.filter((r) => r.all.total.tokens > 0)
		// In `$` the priced models lead by dollars and the unpriced follow by tokens; in Tokens, tokens alone.
		.sort((a, b) => (unit === 'usd' ? Number(b.priced) - Number(a.priced) || valueOf(b.all.total, a.priced ? unit : 'tokens') - valueOf(a.all.total, a.priced ? unit : 'tokens') : 0) || b.all.total.tokens - a.all.total.tokens || a.model.localeCompare(b.model))
	return { rows, total, ...roles, requests, effortKnown }
}

/** The effort columns the given rows use, in order: the known levels, others by name, unknown last. */
export function effortColumns(rows: readonly ModelRow[]): string[] {
	const seen = new Set<string>()
	for (const r of rows) for (const [e, a] of r.all.byEffort) if (a.tokens > 0) seen.add(e)
	const rank = (e: string) => (e === UNKNOWN_EFFORT ? EFFORT_ORDER.length + 1 : EFFORT_ORDER.includes(e) ? EFFORT_ORDER.indexOf(e) : EFFORT_ORDER.length)
	return [...seen].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}
