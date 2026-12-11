import { useState } from 'react'
import { TipRow, niceMax, ringsLast, textWidth, tickWidth, useChartFrame, valueAt, type Series } from './base'
import type { Tick } from './time-chart'

export interface AreaPoint {
	x: number
	values: Readonly<Record<string, number>>
}

export interface StackedAreaProps {
	points: readonly AreaPoint[]
	/** Bottom first. For models, pass them in `ModelPalette.order()`. */
	series: readonly Series[]
	xTicks: readonly Tick[]
	fmt: (v: number) => string
	/** Label for the hovered x ("Nov 25"). */
	xLabel: (x: number) => string
	max?: number
	/** A dashed line over the bands, one value per point (the prior period's running total). */
	overlay?: { readonly label: string; readonly values: readonly number[] }
	height?: number
	label: string
	width?: number
}

const LABEL_MIN_H = 13

/** Series stacked over time, a 1 px surface seam on the lower edge of every band above the first, each band named at its right end when it is tall enough. */
export function StackedArea({ points, series, xTicks, fmt, xLabel, max: fixedMax, overlay, height = 160, label, width: fixed }: StackedAreaProps) {
	const frame = useChartFrame(fixed)
	const [cursor, setCursor] = useState<number | null>(null)
	const width = frame.width
	const totals = points.map((p) => series.reduce((s, k) => s + valueAt(p.values, k.key), 0))
	const max = fixedMax !== undefined && fixedMax > 0 ? fixedMax : niceMax(Math.max(0, ...totals, ...(overlay?.values ?? [])))
	const yTicks = [0, 0.5, 1]
	const pad = { l: 8 + tickWidth(yTicks.map((f) => fmt(max * f))), r: 8, t: 8, b: 18 }
	const w = Math.max(0, width - pad.l - pad.r)
	const h = Math.max(0, height - pad.t - pad.b)
	const x0 = points[0]?.x ?? 0
	const x1 = points.at(-1)?.x ?? 1
	const sx = (v: number) => pad.l + ((v - x0) / (x1 - x0 || 1)) * w
	const sy = (v: number) => pad.t + h - (v / max) * h
	const bands: { s: Series; lower: number[]; upper: number[] }[] = []
	let lower = points.map(() => 0)
	for (const s of ringsLast(series)) {
		const upper = points.map((p, i) => lower[i]! + valueAt(p.values, s.key))
		bands.push({ s, lower, upper })
		lower = upper
	}
	const line = (ys: readonly number[]) => ys.map((v, i) => `${i === 0 ? 'M' : 'L'}${sx(points[i]!.x).toFixed(1)},${sy(v).toFixed(1)}`).join('')
	const back = (ys: readonly number[]) => ys.map((_, k) => ys.length - 1 - k).map((i) => `L${sx(points[i]!.x).toFixed(1)},${sy(ys[i]!).toFixed(1)}`).join('')
	const near = cursor === null ? -1 : points.reduce((best, p, i) => (Math.abs(p.x - cursor) < Math.abs(points[best]!.x - cursor) ? i : best), 0)
	const lastI = points.length - 1
	return (
		<div ref={frame.ref} className="ck">
			{width > 0 && points.length > 1 && (
				<svg
					width={width}
					height={height}
					role="img"
					aria-label={label}
					onPointerMove={(e) => {
						const box = e.currentTarget.getBoundingClientRect()
						const v = x0 + ((e.clientX - box.left - pad.l) / (w || 1)) * (x1 - x0)
						if (v < x0 || v > x1) {
							setCursor(null)
							frame.hide()
							return
						}
						setCursor(v)
						const i = points.reduce((best, p, k) => (Math.abs(p.x - v) < Math.abs(points[best]!.x - v) ? k : best), 0)
						frame.show(
							e,
							<div>
								<div style={{ fontWeight: 500 }}>{xLabel(points[i]!.x)}</div>
								{[...series].reverse().map((s) => (
									<TipRow key={s.key} color={s.color} ring={s.ring} label={s.label} value={fmt(valueAt(points[i]!.values, s.key))} />
								))}
								<TipRow label="Total" value={fmt(totals[i]!)} />
								{overlay !== undefined && <TipRow label={overlay.label} value={fmt(overlay.values[i] ?? 0)} />}
							</div>,
						)
					}}
					onPointerLeave={() => {
						setCursor(null)
						frame.hide()
					}}
				>
					{yTicks.map((f) => (
						<g key={f}>
							<line x1={pad.l} x2={pad.l + w} y1={sy(max * f)} y2={sy(max * f)} stroke={f === 0 ? 'var(--chart-axis)' : 'var(--chart-hair)'} strokeWidth={1} />
							<text className="ck-text" x={pad.l - 6} y={sy(max * f) + 3.5} textAnchor="end">
								{fmt(max * f)}
							</text>
						</g>
					))}
					{xTicks.map((t) => (
						<text key={t.at} className="ck-text" x={sx(t.at)} y={height - 3} textAnchor="middle">
							{t.label}
						</text>
					))}
					{bands.map(({ s, lower: lo, upper: up }) =>
						s.ring ? (
							<path key={s.key} data-band={s.key} d={`${line(up)}${back(lo)}Z`} fill="none" stroke={s.color} strokeWidth={1.2} />
						) : (
							<path key={s.key} data-band={s.key} d={`${line(up)}${back(lo)}Z`} fill={s.color} />
						),
					)}
					{bands.map(({ s, lower: lo }, i) => (i === 0 || s.ring ? null : <path key={s.key} data-seam d={line(lo)} fill="none" stroke="var(--chart-surface)" strokeWidth={1} strokeLinejoin="round" />))}
					{bands.map(({ s, lower: lo, upper: up }) => {
						const thick = sy(lo[lastI]!) - sy(up[lastI]!)
						if (s.ring || thick < LABEL_MIN_H || textWidth(s.label) + 12 > w / 3) return null
						return (
							<text key={s.key} data-end-label={s.key} x={pad.l + w - 6} y={(sy(lo[lastI]!) + sy(up[lastI]!)) / 2 + 3.5} textAnchor="end" fontSize={10.5} fontWeight={500} fill={s.ink ?? '#ffffff'}>
								{s.label}
							</text>
						)
					})}
					{overlay !== undefined && <path data-overlay d={line(points.map((_, i) => overlay.values[i] ?? 0))} fill="none" stroke="var(--chart-ink)" strokeOpacity={0.7} strokeWidth={1.5} strokeDasharray="5 4" strokeLinejoin="round" />}
					{near >= 0 && <line x1={sx(points[near]!.x)} x2={sx(points[near]!.x)} y1={pad.t} y2={pad.t + h} stroke="var(--chart-ink)" strokeOpacity={0.5} strokeWidth={1} pointerEvents="none" />}
				</svg>
			)}
			{frame.tip}
		</div>
	)
}
