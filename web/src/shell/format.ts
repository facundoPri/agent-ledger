const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const usd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })

export function formatUsd(value: number): string {
	return Math.abs(value) >= 100 ? usd0.format(value) : usd2.format(value)
}

/** 950 tok, 12.3K tok, 1.70B tok. */
export function formatTokens(value: number): string {
	const units: [number, string][] = [
		[1e9, 'B'],
		[1e6, 'M'],
		[1e3, 'K'],
	]
	for (const [size, suffix] of units) {
		const scaled = value / size
		const digits = Math.abs(scaled) >= 100 ? 0 : Math.abs(scaled) >= 10 ? 1 : 2
		// Round before choosing the unit, so 999,600 reads 1.00M and not 1000K.
		if (Math.abs(Number(scaled.toFixed(digits))) >= 1) return `${scaled.toFixed(digits)}${suffix} tok`
	}
	return `${Math.round(value)} tok`
}

/** "Nov 27, 15:00". */
export function formatAsOf(ms: number): string {
	const d = new Date(ms)
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
