import { formatUsd } from './format'

/** The sums a rate needs: dollars of the priced rows, all tokens, and the tokens that have no price. */
export interface RateInput {
	readonly usd: number
	readonly tokens: number
	readonly unpricedTokens: number
}

const MILLION = 1_000_000

/**
 * Dollars per 1M tokens over the priced tokens only, so unpriced tokens are out of both sides.
 * A row can be partly priced: its unpriced requests are counted at the row's average request size,
 * which is exact when a row is wholly priced or wholly unpriced and an estimate otherwise.
 * Under half a priced token there is nothing to divide by, and the answer is null, never $0.
 */
export function ratePer1M(a: RateInput): number | null {
	const pricedTokens = a.tokens - a.unpricedTokens
	return pricedTokens >= 0.5 ? a.usd / (pricedTokens / MILLION) : null
}

/** Change of the rate against the previous period, or null when either has no rate to compare. */
export function rateChange(current: RateInput, previous: RateInput): number | null {
	const now = ratePer1M(current)
	const before = ratePer1M(previous)
	return now === null || before === null || before <= 0 ? null : now / before - 1
}

/** "$1.84". Always two decimals under $100: a rate would lose its cents at one. */
export const formatRate = (rate: number): string => (rate >= 100 ? formatUsd(rate) : `$${rate.toFixed(2)}`)

/** What the popover on a rate says, one text for every screen that shows it. `partial`: some row is partly priced, so the rate is an estimate. */
export const rateExplain = (partial: boolean): string =>
	`Priced dollars ÷ (tokens of the priced rows ÷ 1M). Tokens are uncached input, cache read, cache write and output. Rows with no price are in neither. ${partial ? "Some rows are partly priced and count their unpriced requests at the row's average size, so this is an estimate." : 'Every row is wholly priced or wholly unpriced, so this is exact.'} A low rate means most tokens are cache reads.`
