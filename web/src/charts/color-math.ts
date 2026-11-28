// The dataviz palette checks (validate_palette.js): OKLab ΔE×100 under unsimulated vision and under protan and deutan
// simulated with Machado, Oliveira & Fernandes (2009) at severity 1.0, plus WCAG contrast. The floors are calibrated to
// this simulation model, so the matrices are part of the standard.

export type Hex = `#${string}`
export type Vision = 'normal' | 'protan' | 'deutan'

const MACHADO: Record<Exclude<Vision, 'normal'>, readonly (readonly number[])[]> = {
	protan: [
		[0.152286, 1.052583, -0.204868],
		[0.114503, 0.786281, 0.099216],
		[-0.003882, -0.048116, 1.051998],
	],
	deutan: [
		[0.367322, 0.860646, -0.227968],
		[0.280085, 0.672501, 0.047413],
		[-0.01182, 0.04294, 0.968881],
	],
}

type Rgb = readonly [number, number, number]

function linear(hex: Hex): Rgb {
	const h = hex.slice(1)
	if (!/^[0-9a-fA-F]{6}$/.test(h)) throw new Error(`not a #rrggbb color: ${hex}`)
	const c = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
	return [c[0]!, c[1]!, c[2]!]
}

function oklabOf([r, g, b]: Rgb): Rgb {
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
	return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}

function seen(hex: Hex, vision: Vision): Rgb {
	const rgb = linear(hex)
	if (vision === 'normal') return rgb
	const clamp = (v: number) => Math.max(0, Math.min(1, v))
	const [r0, r1, r2] = MACHADO[vision]
	const row = (m: readonly number[]) => clamp(m[0]! * rgb[0] + m[1]! * rgb[1] + m[2]! * rgb[2])
	return [row(r0!), row(r1!), row(r2!)]
}

export function deltaE(a: Hex, b: Hex, vision: Vision = 'normal'): number {
	const p = oklabOf(seen(a, vision))
	const q = oklabOf(seen(b, vision))
	return 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
}

/** The worst of protan and deutan: the number the color-blind floor applies to. */
export const cvdDeltaE = (a: Hex, b: Hex): number => Math.min(deltaE(a, b, 'protan'), deltaE(a, b, 'deutan'))

/** OKLCH lightness and chroma. */
export function oklch(hex: Hex): { l: number; c: number } {
	const [l, a, b] = oklabOf(linear(hex))
	return { l, c: Math.hypot(a, b) }
}

export function contrast(a: Hex, b: Hex): number {
	const lum = (h: Hex) => {
		const [r, g, bl] = linear(h)
		return 0.2126 * r + 0.7152 * g + 0.0722 * bl
	}
	const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
	return (hi! + 0.05) / (lo! + 0.05)
}
