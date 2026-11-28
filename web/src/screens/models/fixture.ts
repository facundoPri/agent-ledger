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
}

/** A core part from plain rows; every token is output, so a row's tokens are what it says. */
export function coreOf(rows: readonly Row[]): CorePart {
	const dims = { day: [] as string[], harness: [] as string[], subscription: [null], model: [] as string[], effort: [] as string[], role: [] as string[], repo: [] as (string | null)[] }
	const id = <T,>(list: T[], v: T) => (list.includes(v) ? list.indexOf(v) : list.push(v) - 1)
	const daily = { day: [] as number[], harness: [] as number[], subscription: [] as number[], model: [] as number[], effort: [] as number[], role: [] as number[], repo: [] as number[], requests: [] as number[], uncached: [] as number[], cacheRead: [] as number[], cacheWrite: [] as number[], output: [] as number[], usd: [] as (number | null)[], unpriced: [] as number[] }
	for (const r of rows) {
		daily.day.push(id(dims.day, r.day ?? '2026-11-10'))
		daily.harness.push(id(dims.harness, r.harness ?? 'claude'))
		daily.subscription.push(0)
		daily.model.push(id(dims.model, r.model))
		daily.effort.push(id(dims.effort, r.effort))
		daily.role.push(id(dims.role, r.role ?? 'main'))
		daily.repo.push(id(dims.repo, r.repo === undefined ? 'ledger' : r.repo))
		daily.requests.push(r.requests ?? 1)
		daily.uncached.push(0)
		daily.cacheRead.push(0)
		daily.cacheWrite.push(0)
		daily.output.push(r.tokens)
		daily.usd.push(r.usd)
		daily.unpriced.push(r.usd === null ? (r.requests ?? 1) : 0)
	}
	return { part: 'core', version: 'v', builtAt: 0, timeZone: 'UTC', dims, daily, subscriptions: [], coverage: [], priceWarnings: [] }
}
