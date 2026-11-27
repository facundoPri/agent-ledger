export function usd(value: number | null | undefined): string {
	if (value === null || value === undefined) return 'unpriced'
	return `$${value.toFixed(2)}`
}

export function usdPerWeek(value: number | null | undefined): string {
	if (value === null || value === undefined) return 'n/a'
	return `$${value.toFixed(2)}/wk`
}

export function signedUsd(value: number): string {
	const sign = value < 0 ? '-' : value > 0 ? '+' : ''
	return `${sign}$${Math.abs(value).toFixed(2)}`
}

export function pct(share: number | null | undefined): string {
	if (share === null || share === undefined) return 'n/a'
	return `${(share * 100).toFixed(1)}%`
}

export function durationMs(ms: number | null): string {
	if (ms === null) return 'n/a'
	const abs = Math.abs(ms)
	const sign = ms < 0 ? '-' : ''
	if (abs >= 3_600_000) return `${sign}${(abs / 3_600_000).toFixed(1)}h`
	if (abs >= 60_000) return `${sign}${(abs / 60_000).toFixed(1)}m`
	return `${sign}${(abs / 1_000).toFixed(0)}s`
}

export function tokens(value: number): string {
	if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
	if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
	return String(Math.round(value))
}

export function bytes(value: number): string {
	if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)}GB`
	if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)}MB`
	if (value >= 1024) return `${(value / 1024).toFixed(1)}KB`
	return `${value}B`
}

export function amp(value: number): string {
	return `${value.toFixed(1)}x`
}
