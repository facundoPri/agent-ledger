import { TipRow, useChartFrame } from './base'

export interface HeatAxis {
	key: string
	label: string
	/** Show this column's label under the grid. Default: every label shows. */
	tick?: boolean
}

export interface HeatGridProps {
	rows: readonly HeatAxis[]
	cols: readonly HeatAxis[]
	/** cells[row][col]; 0 or less is empty. */
	cells: readonly (readonly number[])[]
	fmt: (v: number) => string
	/** Unit after the "more" bound in the scale ("/h"). */
	per?: string
	rowLabelWidth?: number
	label: string
}

/** Five steps of one neutral, light to dark. Text never sits on a cell, so the steps only need to tell apart. */
export const HEAT_STEPS = [22, 38, 54, 70, 86].map((m) => `color-mix(in oklab, var(--foreground) ${m}%, var(--background))`)

/** The step for a value on a square-root scale, or -1 for an empty cell. */
export function heatStep(v: number, max: number): number {
	if (!(max > 0) || !(v > 0)) return -1
	return Math.min(HEAT_STEPS.length - 1, Math.floor(Math.sqrt(v / max) * HEAT_STEPS.length))
}

/** A CSS grid of shaded cells (weekday × hour, model × effort), with the scale under it. */
export function HeatGrid({ rows, cols, cells, fmt, per = '', rowLabelWidth = 26, label }: HeatGridProps) {
	const frame = useChartFrame()
	const max = Math.max(0, ...cells.flat())
	return (
		<div ref={frame.ref} className="ck" role="group" aria-label={label} onPointerLeave={frame.hide}>
			<div className="ck-heat" style={{ gridTemplateColumns: `${rowLabelWidth}px repeat(${cols.length}, minmax(0, 1fr))` }}>
				{rows.map((r, ri) => [
					<span key={`r${r.key}`}>{r.label}</span>,
					...cols.map((c, ci) => {
						const v = cells[ri]?.[ci] ?? 0
						const k = heatStep(v, max)
						return <i key={`${r.key}:${c.key}`} data-step={k} style={{ background: k < 0 ? 'var(--chart-track)' : HEAT_STEPS[k] }} {...frame.bind(<TipRow label={`${r.label} ${c.label}`} value={v > 0 ? fmt(v) : 'nothing'} />)} />
					}),
				])}
				<span />
				{cols.map((c) => (
					<span key={`c${c.key}`} style={{ visibility: c.tick === false ? 'hidden' : 'visible' }}>
						{c.label}
					</span>
				))}
			</div>
			{max > 0 && (
				<div className="ck-heat-scale">
					<span>none</span>
					<i style={{ background: 'var(--chart-track)' }} />
					<span style={{ marginLeft: 6 }}>less</span>
					{HEAT_STEPS.map((c) => (
						<i key={c} style={{ background: c }} />
					))}
					<span>
						more (≥ {fmt(max * 0.64)}
						{per})
					</span>
				</div>
			)}
			{frame.tip}
		</div>
	)
}
