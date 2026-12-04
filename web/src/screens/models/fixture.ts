import type { CorePart } from '../../../../src/engine/snapshot.ts'

export interface Row {
	day?: string
	harness?: string
	repo?: string | null
	model: string
	effort: string
	role?: string
	tokens: number
	usd: number | null
	requests?: number
	/** Requests of the row without a price, when it is partly priced. */
	unpriced?: number
	/** Tokens of `tokens` that are not output, and the row's `usd` by those kinds; the rest is output. */
	kinds?: { uncached?: number; cacheRead?: number; cacheWrite?: number; usdUncached?: number; usdCacheRead?: number; usdCacheWrite?: number }
}

/** A core part from plain rows; unless `kinds` says otherwise every token is output and every dollar is output's. */
export function coreOf(rows: readonly Row[]): CorePart {
	const dims = { day: [] as string[], harness: [] as string[], subscription: [null], model: [] as string[], effort: [] as string[], role: [] as string[], repo: [] as (string | null)[] }
	const id = <T,>(list: T[], v: T) => (list.includes(v) ? list.indexOf(v) : list.push(v) - 1)
	const daily = { day: [] as number[], harness: [] as number[], subscription: [] as number[], model: [] as number[], effort: [] as number[], role: [] as number[], repo: [] as number[], requests: [] as number[], uncached: [] as number[], cacheRead: [] as number[], cacheWrite: [] as number[], output: [] as number[], usd: [] as (number | null)[], unpriced: [] as number[], usdUncached: [] as (number | null)[], usdCacheRead: [] as (number | null)[], usdCacheWrite: [] as (number | null)[] }
	for (const r of rows) {
		daily.day.push(id(dims.day, r.day ?? '2026-11-10'))
		daily.harness.push(id(dims.harness, r.harness ?? 'claude'))
		daily.subscription.push(0)
		daily.model.push(id(dims.model, r.model))
		daily.effort.push(id(dims.effort, r.effort))
		daily.role.push(id(dims.role, r.role ?? 'main'))
		daily.repo.push(id(dims.repo, r.repo === undefined ? 'ledger' : r.repo))
		daily.requests.push(r.requests ?? 1)
		const k = r.kinds ?? {}
		daily.uncached.push(k.uncached ?? 0)
		daily.cacheRead.push(k.cacheRead ?? 0)
		daily.cacheWrite.push(k.cacheWrite ?? 0)
		daily.output.push(r.tokens - (k.uncached ?? 0) - (k.cacheRead ?? 0) - (k.cacheWrite ?? 0))
		daily.usd.push(r.usd)
		daily.usdUncached.push(r.usd === null ? null : (k.usdUncached ?? 0))
		daily.usdCacheRead.push(r.usd === null ? null : (k.usdCacheRead ?? 0))
		daily.usdCacheWrite.push(r.usd === null ? null : (k.usdCacheWrite ?? 0))
		daily.unpriced.push(r.usd === null ? (r.requests ?? 1) : (r.unpriced ?? 0))
	}
	return { part: 'core', version: 'v', builtAt: 0, timeZone: 'UTC', dims, daily, subscriptions: [], coverage: [], priceWarnings: [] }
}
