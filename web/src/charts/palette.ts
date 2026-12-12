import './charts.css'
import { contrast, cvdDeltaE, type Hex } from './color-math'

// One color, one meaning (v2-screens.md, "Colors"). Harness, model and time kind each own a palette; status (red,
// amber) appears only on meters; neutral steps carry everything that is not an identity. The hexes here and in
// charts.css are the same values, and palette.test.ts fails when they drift or when a pair drops under its floor.

/** Five model slots, one hex in both themes (opus is #8146fc and fable is #c223c6). */
export const MODEL_HEX = ['#8146fc', '#a59006', '#c223c6', '#fc238a', '#ac7bb5'] as const satisfies readonly Hex[]
export type ModelSlot = 1 | 2 | 3 | 4 | 5
const SLOTS: readonly ModelSlot[] = [1, 2, 3, 4, 5]

export const HARNESSES = ['claude', 'codex', 'gemini', 'opencode', 'omp', 'pi'] as const
export type Harness = (typeof HARNESSES)[number]
/** Claude orange, Codex blue, Gemini teal, opencode olive, OMP violet, Pi rose. These two differ by theme. */
export const HARNESS_HEX: Record<'light' | 'dark', Record<Harness, Hex>> = {
	light: { claude: '#eb6834', codex: '#2a78d6', gemini: '#079b8b', opencode: '#716400', omp: '#6f42a8', pi: '#aa3d6c' },
	dark: { claude: '#e46535', codex: '#3a87e4', gemini: '#079b8b', opencode: '#6e6100', omp: '#7d52b4', pi: '#b23164' },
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

export interface ModelPalette {
	/** The slot a model holds, or undefined for a ring. */
	slot(model: string): ModelSlot | undefined
	/** A CSS color: the slot's token, or the ring's. */
	color(model: string): string
	/** A model outside the slots, drawn as a hollow ring and named next to it. */
	ring(model: string): boolean
	/** Bottom-first stack order: slotted models with the best color-blind neighbors, then rings on top. */
	order(models: readonly string[]): string[]
}

/** Each family owns one slot on every screen, filter and machine, so a model never changes color and Codex never takes Claude's. */
const FAMILY_SLOT: readonly (readonly [RegExp, ModelSlot])[] = [
	[/opus/i, 1],
	[/sonnet/i, 2],
	[/fable/i, 3],
	[/haiku/i, 4],
	[/gpt(?!-oss)|codex|^o\d/i, 5],
]

const familySlot = (model: string): ModelSlot | undefined => FAMILY_SLOT.find(([re]) => re.test(model))?.[1]
/** A dated id and its alias are one model: "claude-opus-4-5-20251101" is "claude-opus-4-5". */
const undated = (model: string): string => model.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')
/** The version numbers in a name, without parameter counts ("120b"). */
const versionOf = (model: string): number[] => (undated(model).match(/\d+(?:\.\d+)*(?!\d*b)/gi) ?? []).flatMap((v) => v.split('.').map(Number))

/** Newer first: the version numbers in the name compared in order, then the shorter name. */
function newer(a: string, b: string): boolean {
	const va = versionOf(a)
	const vb = versionOf(b)
	for (let i = 0; i < Math.max(va.length, vb.length); i++) {
		const d = (va[i] ?? -1) - (vb[i] ?? -1)
		if (d !== 0) return d > 0
	}
	return a.length < b.length || (a.length === b.length && a < b)
}

/**
 * The colors of the models the ledger knows (pass every model, not the current filter's). A family's newest model takes
 * the family's slot; older versions and models of no family are named rings. Depends on names only, so every screen and
 * filter colors a model the same, and `$ | Tokens` never recolors.
 */
export function modelPalette(models: readonly string[]): ModelPalette {
	const holder = new Map<ModelSlot, string>()
	for (const m of new Set(models.map(undated))) {
		const s = familySlot(m)
		if (s === undefined) continue
		const held = holder.get(s)
		if (held === undefined || newer(m, held)) holder.set(s, m)
	}
	const byName = new Map([...holder].map(([s, m]) => [m, s]))
	const slots = new Map(models.flatMap((m) => (byName.has(undated(m)) ? [[m, byName.get(undated(m))!] as const] : [])))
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
			const best = bestStack([...new Set(slotted.map((m) => slots.get(m)!))])
			return [...best.flatMap((s) => slotted.filter((m) => slots.get(m) === s)), ...unique.filter((m) => !slots.has(m))]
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
