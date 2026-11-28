const pad = (n: number) => String(n).padStart(2, '0')

/** 640ms, 9.0s, 59s, 1m 01s, 12h 56m, 2d 1h: two units at most, so a column of them lines up. */
export function formatDuration(ms: number): string {
	if (ms < 1_000) return `${Math.round(ms)}ms`
	const s = ms / 1_000
	if (s < 10) return `${s.toFixed(1)}s`
	if (s < 60) return `${Math.round(s)}s`
	const totalS = Math.round(s)
	const m = Math.floor(totalS / 60)
	if (m < 60) return `${m}m ${pad(totalS % 60)}s`
	const totalM = Math.round(s / 60)
	const h = Math.floor(totalM / 60)
	if (h < 24) return `${h}h ${pad(totalM % 60)}m`
	const totalH = Math.round(s / 3_600)
	return `${Math.floor(totalH / 24)}d ${totalH % 24}h`
}

const int = new Intl.NumberFormat('en-US')
export const formatCount = (n: number): string => int.format(n)

/** "<1%" for a share that exists but rounds to 0. */
export function formatShare(part: number, whole: number): string {
	if (whole <= 0) return '–'
	const share = part / whole
	if (share > 0 && share < 0.01) return '<1%'
	return `${Math.round(share * 100)}%`
}

/** "Nov 24". */
export function formatDay(day: string): string {
	const [y, m, d] = day.split('-').map(Number) as [number, number, number]
	return new Date(y, m - 1, d).toLocaleString('en-US', { month: 'short', day: 'numeric' })
}
