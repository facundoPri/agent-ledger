import { expect, test } from 'vitest'
import { SHADE_MIX, shadeAt, shadeOf } from './shade'

// The fallback --background and --foreground of index.css, as oklch lightness (both are greys).
const THEMES = { light: { background: 0.985, foreground: 0.205 }, dark: { background: 0.17, foreground: 0.94 } }
// A grey's relative luminance is its oklab lightness cubed; color-mix in oklab mixes lightness linearly.
const luminance = (l: number) => l ** 3
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)

test('text on every shade reads at 4.5:1 or more in both themes', () => {
	for (const [name, t] of Object.entries(THEMES)) {
		SHADE_MIX.forEach((mix, step) => {
			const cell = luminance(t.background + ((t.foreground - t.background) * mix) / 100)
			const ink = shadeAt(step).ink === 'var(--background)' ? t.background : t.foreground
			expect(contrast(luminance(ink), cell), `${name} step ${step}`).toBeGreaterThanOrEqual(4.5)
		})
	}
})

test('nothing is no shade, and the largest value takes the darkest step', () => {
	expect(shadeOf(0, 10)).toBeNull()
	expect(shadeOf(10, 10)?.step).toBe(SHADE_MIX.length - 1)
})
