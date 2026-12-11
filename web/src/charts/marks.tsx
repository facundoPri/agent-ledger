/** A small glyph over a chart: ▲ points up, ▼ down, ◆ is a diamond. Each is 7 px tall. */
export type MarkShape = 'up' | 'down' | 'diamond'

export const MARK_H = 7

/** The glyph's path centred on `cx`, its top at `top`. */
export function markPath(shape: MarkShape, cx: number, top: number): string {
	const b = top + MARK_H
	if (shape === 'up') return `M${cx - 3.5},${b}h7l-3.5,-${MARK_H}z`
	if (shape === 'down') return `M${cx - 4},${top}h8l-4,${MARK_H}z`
	return `M${cx},${top}l3.5,3.5l-3.5,3.5l-3.5,-3.5z`
}

/** The same glyph inline, for a legend. */
export const Glyph = ({ shape, color }: { shape: MarkShape; color: string }) => (
	<svg width={9} height={9} viewBox="0 0 9 9" aria-hidden className="shrink-0">
		<path d={markPath(shape, 4.5, 1)} fill={color} />
	</svg>
)

/** A dotted vertical rule, for a legend: a compaction in Context and cache, a folded idle stretch on the Timeline. */
export const DottedRule = ({ color = 'var(--chart-ink-2)' }: { color?: string }) => (
	<svg width={5} height={11} viewBox="0 0 5 11" aria-hidden className="shrink-0">
		<line x1={2.5} x2={2.5} y1={0} y2={11} stroke={color} strokeDasharray="2 2" />
	</svg>
)
