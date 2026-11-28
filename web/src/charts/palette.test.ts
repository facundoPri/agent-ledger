import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { contrast, cvdDeltaE, deltaE, oklch, type Hex } from './color-math'
import { HARNESSES, HARNESS_HEX, MODEL_HEX, bestStack, modelPalette, slotSeparation, type ModelSlot } from './palette'

// Floors from v2-screens.md, "Colors", and the dataviz validator: every pair (not only stack neighbors) at least 8
// color-blind and 15 normal ΔE, every hue 3:1 on the surface, inside the mode's lightness band, chroma at least 0.10.
const CVD_FLOOR = 8
const NORMAL_FLOOR = 15
const CONTRAST_FLOOR = 3
const BAND = { light: [0.43, 0.77], dark: [0.48, 0.67] } as const
const CHROMA_FLOOR = 0.1
// The panel's fallback surfaces (index.css: oklch(0.985 0 0) and oklch(0.17 0 0)) and the dataviz defaults.
const SURFACES = { light: ['#fafafa', '#fcfcfb', '#ffffff'], dark: ['#0f0f0f', '#1a1a19'] } as const satisfies Record<string, readonly Hex[]>

const pairs = <T>(xs: readonly T[]): [T, T][] => xs.flatMap((a, i) => xs.slice(i + 1).map((b) => [a, b] as [T, T]))

function validate(palette: readonly Hex[], mode: 'light' | 'dark', surfaces: readonly Hex[]): string[] {
	const fails: string[] = []
	for (const [a, b] of pairs(palette)) {
		const cvd = cvdDeltaE(a, b)
		const normal = deltaE(a, b)
		if (cvd < CVD_FLOOR) fails.push(`${a}–${b} color-blind ΔE ${cvd.toFixed(1)} < ${CVD_FLOOR}`)
		if (normal < NORMAL_FLOOR) fails.push(`${a}–${b} normal ΔE ${normal.toFixed(1)} < ${NORMAL_FLOOR}`)
	}
	for (const c of palette) {
		const { l, c: chroma } = oklch(c)
		if (l < BAND[mode][0] || l > BAND[mode][1]) fails.push(`${c} L ${l.toFixed(3)} outside the ${mode} band`)
		if (chroma < CHROMA_FLOOR) fails.push(`${c} chroma ${chroma.toFixed(3)} < ${CHROMA_FLOOR}`)
		for (const s of surfaces) if (contrast(c, s) < CONTRAST_FLOOR) fails.push(`${c} on ${s} ${contrast(c, s).toFixed(2)}:1`)
	}
	return fails
}

describe('model palette', () => {
	test('every pair passes the floors on every surface, in both themes', () => {
		expect(validate(MODEL_HEX, 'light', SURFACES.light)).toEqual([])
		expect(validate(MODEL_HEX, 'dark', SURFACES.dark)).toEqual([])
	})

	test('the check rejects a pair under the floors', () => {
		expect(validate(['#8146fc', '#8a4cfa'], 'light', SURFACES.light).length).toBeGreaterThan(0)
	})

	test('the math matches the numbers measured with validate_palette.js (v2-screens.md, Colors)', () => {
		const measured: Record<string, [number, number]> = { '1-2': [35.7, 39.1], '1-3': [8.6, 15.5], '1-4': [18.2, 29.3], '1-5': [15.9, 18.9], '2-3': [26.3, 36.0], '2-4': [11.0, 30.1], '2-5': [18.9, 21.9], '3-4': [12.4, 15.6], '3-5': [9.5, 16.5], '4-5': [8.1, 18.2] }
		for (const [key, [cvd, normal]] of Object.entries(measured)) {
			const [a, b] = key.split('-').map((n) => MODEL_HEX[Number(n) - 1]!)
			expect(Math.abs(cvdDeltaE(a!, b!) - cvd), `${key} color-blind`).toBeLessThan(0.06)
			expect(Math.abs(deltaE(a!, b!) - normal), `${key} normal`).toBeLessThan(0.06)
		}
	})

	test('the tokens in charts.css are the hexes the test validates', () => {
		const css = readFileSync(new URL('./charts.css', import.meta.url), 'utf8')
		const root = css.slice(css.indexOf(':root {'), css.indexOf(':root.dark'))
		const dark = css.slice(css.indexOf(':root.dark'))
		MODEL_HEX.forEach((hex, i) => expect(root).toContain(`--chart-model-${i + 1}: ${hex};`))
		expect(dark).not.toContain('--chart-model-')
		for (const h of HARNESSES) {
			expect(root).toContain(`--chart-harness-${h}: ${HARNESS_HEX.light[h]};`)
			expect(dark).toContain(`--chart-harness-${h}: ${HARNESS_HEX.dark[h]};`)
		}
	})

	test('all five stack as 3 2 5 1 4 (or its mirror), worst neighbor 15.9 color-blind', () => {
		const order = bestStack([1, 2, 3, 4, 5])
		expect([[3, 2, 5, 1, 4], [4, 1, 5, 2, 3]]).toContainEqual(order)
		const worst = Math.min(...order.slice(1).map((s, i) => slotSeparation(order[i]!, s)))
		expect(worst).toBeCloseTo(15.9, 1)
	})

	test('any subset stacks with a worst neighbor no permutation beats', () => {
		const all: ModelSlot[] = [1, 2, 3, 4, 5]
		const worstOf = (p: readonly ModelSlot[]) => Math.min(Infinity, ...p.slice(1).map((s, i) => slotSeparation(p[i]!, s)))
		const perms = (xs: ModelSlot[]): ModelSlot[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])))
		for (let mask = 1; mask < 32; mask++) {
			const subset = all.filter((_, i) => mask & (1 << i))
			const best = Math.max(...perms(subset).map(worstOf))
			expect(worstOf(bestStack(subset))).toBe(best)
		}
	})
})

describe('harness palette', () => {
	test('every pair passes the floors on the panel surfaces, in each theme', () => {
		const light = Object.values(HARNESS_HEX.light)
		const dark = Object.values(HARNESS_HEX.dark)
		expect(validate(light, 'light', SURFACES.light)).toEqual([])
		expect(validate(dark, 'dark', ['#0f0f0f'])).toEqual([])
	})

	test('on the lighter dark surface only opencode and pi fall under 3:1, and they carry labels (v2-screens.md, Colors)', () => {
		const under = HARNESSES.filter((h) => contrast(HARNESS_HEX.dark[h], '#1a1a19') < CONTRAST_FLOOR)
		expect(under).toEqual(['opencode', 'pi'])
		for (const h of under) expect(contrast(HARNESS_HEX.dark[h], '#1a1a19')).toBeGreaterThan(2.7)
	})
})

describe('modelPalette', () => {
	const known = ['claude-opus-4-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-haiku-5-5', 'gpt-6.1-sol', 'gpt-6.2-sol', 'codex-auto-review', 'gemini-4-neon', 'unknown']

	test('each family owns one slot, whatever else is in the data', () => {
		const p = modelPalette(known)
		expect(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'gpt-6.2-sol'].map((m) => p.slot(m))).toEqual([1, 2, 3, 4, 5])
		expect(p.color('claude-opus-5-5')).toBe('var(--chart-model-1)')
	})

	test('a model keeps its color when the other models change: Codex never takes a Claude slot', () => {
		const codexOnly = modelPalette(['gpt-6.2-sol'])
		const claudeOnly = modelPalette(['claude-haiku-5-5', 'claude-opus-5-5'])
		const both = modelPalette(known)
		expect(codexOnly.slot('gpt-6.2-sol')).toBe(both.slot('gpt-6.2-sol'))
		expect(claudeOnly.slot('claude-haiku-5-5')).toBe(both.slot('claude-haiku-5-5'))
		expect(claudeOnly.slot('claude-opus-5-5')).toBe(both.slot('claude-opus-5-5'))
	})

	test('the newest version of a family holds the slot; older versions and other models are rings', () => {
		const p = modelPalette(known)
		for (const m of ['claude-opus-4-6', 'claude-fable-5-1', 'gpt-6.1-sol', 'codex-auto-review', 'gemini-4-neon', 'unknown', 'nowhere']) expect(p.ring(m), m).toBe(true)
		expect(p.color('gemini-4-neon')).toBe('var(--chart-ring)')
		expect(modelPalette(['claude-opus-4-1-20250805', 'claude-opus-4-6']).slot('claude-opus-4-6')).toBe(1)
	})

	test('a date or a parameter count in the name is not a version', () => {
		expect(modelPalette(['claude-sonnet-4-20250514', 'claude-sonnet-4-5-20250929']).slot('claude-sonnet-4-5-20250929')).toBe(2)
		expect(modelPalette(['claude-opus-4-20250514', 'claude-opus-4-1-20250805']).slot('claude-opus-4-1-20250805')).toBe(1)
		const p = modelPalette(['gpt-6.2-sol', 'gpt-oss-120b'])
		expect(p.slot('gpt-6.2-sol')).toBe(5)
		expect(p.ring('gpt-oss-120b')).toBe(true)
	})

	test('a dated id and its alias are one model with one color', () => {
		const p = modelPalette(['claude-opus-5-5', 'claude-opus-5-5-20260901', 'claude-opus-4-6'])
		expect([p.slot('claude-opus-5-5'), p.slot('claude-opus-5-5-20260901')]).toEqual([1, 1])
		expect(p.order(['claude-opus-5-5-20260901', 'claude-opus-4-6', 'claude-opus-5-5'])).toHaveLength(3)
	})

	test('order puts slotted models in the best stack, then rings on top', () => {
		const p = modelPalette(known)
		const five = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'gpt-6.2-sol']
		const order = p.order(['gemini-4-neon', ...five, 'claude-opus-5-5'])
		expect(order).toHaveLength(6)
		expect(order.at(-1)).toBe('gemini-4-neon')
		expect(order.slice(0, 5).map((m) => p.slot(m))).toEqual(bestStack([1, 2, 3, 4, 5]))
	})

	test('no models gives every model a ring', () => {
		const p = modelPalette([])
		expect(p.ring('a')).toBe(true)
		expect(p.order(['a'])).toEqual(['a'])
	})
})
