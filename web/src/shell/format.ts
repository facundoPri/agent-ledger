const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const usd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })

export function formatUsd(value: number): string {
	return Math.abs(value) >= 100 ? usd0.format(value) : usd2.format(value)
}

const digitsFor = (n: number) => (Math.abs(n) >= 100 ? 0 : Math.abs(n) >= 10 ? 1 : 2)

/** 950 tok, 12.3K tok, 1.70B tok. */
export function formatTokens(value: number): string {
	const units: [number, string][] = [
		[1e9, 'B'],
		[1e6, 'M'],
		[1e3, 'K'],
	]
	for (const [size, suffix] of units) {
		// Round before choosing the unit and the digits, so 999,600 reads 1.00M and 9,996 reads 10.0K.
		const rounded = Number((value / size).toFixed(digitsFor(value / size)))
		if (Math.abs(rounded) >= 1) return `${rounded.toFixed(digitsFor(rounded))}${suffix} tok`
	}
	return `${Math.round(value)} tok`
}

/** "Nov 27, 15:00". */
export function formatAsOf(ms: number): string {
	const d = new Date(ms)
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A model as every screen names it: "opus-5-5" for "claude-opus-5-5". Settings keeps the full id, its price key. */
export const modelLabel = (model: string): string => model.replace(/^claude-/, '')
