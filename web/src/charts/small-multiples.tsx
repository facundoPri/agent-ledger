import type { ReactNode } from 'react'
import { Swatch, niceMax, useChartFrame, valueAt, type Series } from './base'
import { StackedColumns, type Bucket } from './stacked-columns'

export interface SmallMultiplesProps {
	buckets: readonly Bucket[]
	/** One panel per series, in this order. */
	series: readonly Series[]
	/** Per-panel figure beside its name ("$412"). */
	totals?: Readonly<Record<string, ReactNode>>
	fmt: (v: number) => string
	onPick?: (key: string) => void
	label: string
	width?: number
}

const TWO_COLUMNS = 640
const PANEL_H = 64
const TICKS_H = 14

/** One column chart per series on the same scale; dates only under the last panel of each column. */
export function SmallMultiples({ buckets, series, totals, fmt, onPick, label, width: fixed }: SmallMultiplesProps) {
	const frame = useChartFrame(fixed)
	const width = frame.width
	const cols = width >= TWO_COLUMNS && series.length > 2 ? 2 : 1
	const gapX = 20
	const panelW = Math.floor((width - gapX * (cols - 1)) / cols)
	const max = niceMax(Math.max(0, ...buckets.flatMap((b) => series.map((s) => valueAt(b.values, s.key)))))
	return (
		<div ref={frame.ref} className="ck" role="group" aria-label={label}>
			{width > 0 && (
				<div className="ck-multiples" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
					{series.map((s, i) => {
						// Bottom of its column: no panel below it.
						const bottom = i + cols >= series.length
						return (
							<div key={s.key} data-panel={s.key} style={{ minWidth: 0 }}>
								<div className="ck-multiples-head">
									<Swatch color={s.color} ring={s.ring} />
									<span>{s.label}</span>
									{totals !== undefined && Object.hasOwn(totals, s.key) && <span>{totals[s.key]}</span>}
								</div>
								<StackedColumns buckets={buckets} series={[s]} fmt={fmt} max={max} yTicks={[0, 1]} xTicks={bottom} endLabels={false} onPick={onPick} height={PANEL_H + (bottom ? TICKS_H : 0)} label={`${label}: ${s.label}`} width={panelW} />
							</div>
						)
					})}
				</div>
			)}
		</div>
	)
}
