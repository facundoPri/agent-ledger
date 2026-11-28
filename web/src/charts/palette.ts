import './charts.css'
import { contrast, cvdDeltaE, type Hex } from './color-math'

// One color, one meaning (v2-screens.md, "Colors"). Harness, model and time kind each own a palette; status (red,
// amber) appears only on meters; neutral steps carry everything that is not an identity. The hexes here and in
// charts.css are the same values, and palette.test.ts fails when they drift or when a pair drops under its floor.

/** Five model slots, one hex in both themes (round 3b retuned opus to #8146fc and fable to #c223c6). */
export const MODEL_HEX = ['#8146fc', '#a59006', '#c223c6', '#fc238a', '#ac7bb5'] as const satisfies readonly Hex[]
export type ModelSlot = 1 | 2 | 3 | 4 | 5
const SLOTS: readonly ModelSlot[] = [1, 2, 3, 4, 5]

export const HARNESSES = ['claude', 'codex', 'gemini', 'opencode', 'pi'] as const
export type Harness = (typeof HARNESSES)[number]
/** Claude orange, Codex blue, Gemini teal, opencode olive, Pi rose. These two differ by theme. */
export const HARNESS_HEX: Record<'light' | 'dark', Record<Harness, Hex>> = {
	light: { claude: '#eb6834', codex: '#2a78d6', gemini: '#079b8b', opencode: '#716400', pi: '#aa3d6c' },
	dark: { claude: '#e46535', codex: '#3a87e4', gemini: '#079b8b', opencode: '#6e6100', pi: '#b23164' },
}
export const harnessColor = (h: Harness): string => `var(--chart-harness-${h})`

/** A part's fill and the ink that reads on top of it. */
export interface Fill {
	color: string
	ink: string
}
/** Neutral steps, strongest first: heatmaps, token kinds, tool families, coverage, time kinds. */
export const NEUTRAL: readonly Fill[] = [
	{ color: 'var(--chart-n1)', ink: 'var(--background)' },
	{ color: 'var(--chart-n2)', ink: 'var(--background)' },
	{ color: 'var(--chart-n3)', ink: 'var(--foreground)' },
	{ color: 'var(--chart-n4)', ink: 'var(--foreground)' },
	{ color: 'var(--chart-n5)', ink: 'var(--foreground)' },
]
/** Time kinds in a session (Where the time went, the timeline lanes). */
export const TIME_KIND = { model: NEUTRAL[0]!, tool: NEUTRAL[1]!, wait: NEUTRAL[3]! } as const
export const STATUS = { warn: 'var(--chart-warn)', crit: 'var(--chart-crit)' } as const

/** White or near-black, whichever reads better inside a filled hex. */
export const inkOn = (hex: Hex): string => (contrast(hex, '#ffffff') >= contrast(hex, '#111111') ? '#ffffff' : '#111111')

/** One model's use in the current filter. Tokens, not dollars, so the `$ | Tokens` switch never recolors a model. */
export interface ModelUse {
	model: string
	tokens: number
	priced: boolean
}

export interface ModelPalette {
	/** The slot a model holds, or undefined for a ring. */
	slot(model: string): ModelSlot | undefined
	/** A CSS color: the slot's token, or the ring's. */
	color(model: string): string
	/** A long-tail model, drawn as a hollow ring and named next to it. */
	ring(model: string): boolean
	/** Bottom-first stack order: slotted models with the best color-blind neighbors, then rings on top. */
	order(models: readonly string[]): string[]
}

/** Families keep one slot whenever they rank, so a filter change does not repaint them. */
const PREFERRED: readonly (readonly [RegExp, ModelSlot])[] = [
	[/opus/i, 1],
	[/sonnet/i, 2],
	[/fable/i, 3],
]
const MIN_SHARE = 0.01
/** Models outside the families take the slots no family claims first, so a family's hue stays its own. */
const FILL_ORDER: readonly ModelSlot[] = [4, 5, 1, 2, 3]

/**
 * Slots go to priced models by tokens in the filter; unpriced models get one only when no priced model ranks (Claude
 * and Codex together: Codex has no price, so its models are rings; Codex alone gets color). A model gets a slot only
 * above 1 % of the filter's tokens. Families keep their slot; others fill 4, 5, then the free family slots.
 */
export function modelPalette(use: readonly ModelUse[]): ModelPalette {
	const byModel = new Map<string, ModelUse>()
	for (const u of use) {
		const prev = byModel.get(u.model)
		byModel.set(u.model, { model: u.model, tokens: (prev?.tokens ?? 0) + u.tokens, priced: (prev?.priced ?? false) || u.priced })
	}
	const total = [...byModel.values()].reduce((sum, u) => sum + u.tokens, 0)
	const eligible = [...byModel.values()].filter((u) => u.model !== 'unknown' && total > 0 && u.tokens / total > MIN_SHARE)
	const anyPriced = eligible.some((u) => u.priced)
	const ranked = eligible
		.filter((u) => u.priced || !anyPriced)
		.sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model))
		.slice(0, SLOTS.length)
	const slots = new Map<string, ModelSlot>()
	const free = new Set(FILL_ORDER)
	for (const u of ranked) {
		const pref = PREFERRED.find(([re]) => re.test(u.model))?.[1]
		if (pref !== undefined && free.has(pref)) {
			slots.set(u.model, pref)
			free.delete(pref)
		}
	}
	for (const u of ranked) {
		if (slots.has(u.model)) continue
		const next = [...free][0]!
		slots.set(u.model, next)
		free.delete(next)
	}
	return {
		slot: (m) => slots.get(m),
		color: (m) => {
			const s = slots.get(m)
			return s === undefined ? 'var(--chart-ring)' : `var(--chart-model-${s})`
		},
		ring: (m) => !slots.has(m),
		order: (models) => {
			const unique = [...new Set(models)]
			const slotted = unique.filter((m) => slots.has(m))
			const bySlot = new Map(slotted.map((m) => [slots.get(m)!, m]))
			const best = bestStack(slotted.map((m) => slots.get(m)!))
			return [...best.map((s) => bySlot.get(s)!), ...unique.filter((m) => !slots.has(m))]
		},
	}
}

const PAIR = SLOTS.map((a) => SLOTS.map((b) => (a === b ? Infinity : cvdDeltaE(MODEL_HEX[a - 1], MODEL_HEX[b - 1]))))
/** Color-blind ΔE between two slots, the same in both themes because the hexes are. */
export const slotSeparation = (a: ModelSlot, b: ModelSlot): number => PAIR[a - 1]![b - 1]!

function permutations(items: readonly ModelSlot[]): ModelSlot[][] {
	if (items.length <= 1) return [[...items]]
	return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((p) => [x, ...p]))
}

/** The order whose worst neighboring pair is the most separated; ties go to the larger sum, then the first found. */
export function bestStack(present: readonly ModelSlot[]): ModelSlot[] {
	let best: ModelSlot[] = [...present]
	let bestWorst = -1
	let bestSum = -1
	for (const p of permutations([...present].sort((a, b) => a - b))) {
		let worst = Infinity
		let sum = 0
		for (let i = 1; i < p.length; i++) {
			const d = slotSeparation(p[i - 1]!, p[i]!)
			worst = Math.min(worst, d)
			sum += d
		}
		if (worst > bestWorst + 1e-9 || (Math.abs(worst - bestWorst) <= 1e-9 && sum > bestSum + 1e-9)) {
			best = p
			bestWorst = worst
			bestSum = sum
		}
	}
	return best
}
