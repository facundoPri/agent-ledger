import { heatStep } from '@/charts/heat-grid'

/**
 * The kit's heat steps assume no text on a cell (heat-grid.tsx). Here every cell carries its share and amount, so the
 * middle step leaves a gap: the first three take foreground ink and the last two background ink, each at least 4.5:1
 * against the panel's fallback colors in both themes (shade.test.ts).
 */
export const SHADE_MIX = [16, 28, 40, 64, 82] as const
const FIRST_LIGHT_INK = 3

export interface Shade {
	readonly step: number
	readonly background: string
	readonly ink: string
}

/** The shade of a value on the table's square-root scale, or null for an empty cell. */
export function shadeOf(value: number, max: number): Shade | null {
	const step = heatStep(value, max)
	return step < 0 ? null : shadeAt(step)
}

export const shadeAt = (step: number): Shade => ({
	step,
	background: `color-mix(in oklab, var(--foreground) ${SHADE_MIX[step]}%, var(--background))`,
	ink: step >= FIRST_LIGHT_INK ? 'var(--background)' : 'var(--foreground)',
})
