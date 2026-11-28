import { TipRow, niceMax, ringsLast, seamHeight, textWidth, tickWidth, useChartFrame, valueAt, type Series } from './base'

export interface Bucket {
	key: string
	/** Full label for the tooltip ("Tue, Nov 25"). */
	label: string
	/** Axis tick; buckets without one get none. */
	tick?: string
	values: Readonly<Record<string, number>>
	/** A word for the tooltip, like "no hourly rows". */
	note?: string
}

export interface StackedColumnsProps {
	buckets: readonly Bucket[]
	/** Bottom first. For models, pass them in `ModelPalette.order()`. */
	series: readonly Series[]
	fmt: (v: number) => string
	/** A shared ceiling (small multiples use one scale). */
	max?: number
	/** Gridlines as fractions of the ceiling. */
	yTicks?: readonly number[]
	xTicks?: boolean
	/** Name each series beside the last column when its segment is tall enough and there is room. */
	endLabels?: boolean
	onPick?: (key: string) => void
	height?: number
	label: string
	width?: number
}

const RADIUS = 4
const LABEL_MIN_H = 11
const LABEL_MIN_W = 420

/** Stacked columns, one per bucket: thin marks, 1 px surface edge between segments, a rounded data-end at the top. */
export function StackedColumns({ buckets, series, fmt, max: fixedMax, yTicks = [0, 0.5, 1], xTicks = true, endLabels = true, onPick, height = 150, label, width: fixed }: StackedColumnsProps) {
	const frame = useChartFrame(fixed)
	const width = frame.width
	const totals = buckets.map((b) => series.reduce((s, p) => s + valueAt(b.values, p.key), 0))
	const max = fixedMax !== undefined && fixedMax > 0 ? fixedMax : niceMax(Math.max(0, ...totals))
	const lastIndex = totals.findLastIndex((t) => t > 0)
	const labelled = endLabels && series.length > 1 && width >= LABEL_MIN_W && lastIndex >= 0
	const labelW = labelled ? Math.min(110, 10 + Math.max(...series.map((s) => textWidth(s.label)))) : 0
	const pad = { l: 8 + tickWidth(yTicks.map((f) => fmt(max * f))), r: 4 + labelW, t: 8, b: xTicks ? 18 : 4 }
	const w = Math.max(0, width - pad.l - pad.r)
	const h = Math.max(0, height - pad.t - pad.b)
	const slot = buckets.length === 0 ? 0 : w / buckets.length
	const bw = Math.max(1, Math.min(24, slot - (slot > 6 ? 2 : 0.5)))
	const tickBuckets = buckets.filter((b) => b.tick !== undefined).length
	const tickEvery = Math.max(1, Math.ceil(tickBuckets / Math.max(1, Math.floor(w / 44))))
	let tickIndex = 0
	const ends: { key: string; y: number; text: string }[] = []
	const bars = buckets.map((b, i) => {
		const x0 = pad.l + slot * i + (slot - bw) / 2
		let top = pad.t + h
		const present = ringsLast(series).filter((s) => valueAt(b.values, s.key) > 0)
		const marks = present.map((s, j) => {
			const segH = (valueAt(b.values, s.key) / max) * h
			top -= segH
			if (labelled && i === lastIndex && segH >= LABEL_MIN_H) ends.push({ key: s.key, y: top + segH / 2, text: s.label })
			if (s.ring) return <rect key={s.key} data-seg={s.key} x={x0 + 0.6} y={top + 0.6} width={Math.max(0.5, bw - 1.2)} height={Math.max(0.5, segH - 1.2)} fill="none" stroke={s.color} strokeWidth={1.2} />
			const r = j === present.length - 1 ? Math.min(RADIUS, bw / 2, segH) : 0
			const d = `M${x0},${top + segH}V${top + r}q0,${-r} ${r},${-r}H${x0 + bw - r}q${r},0 ${r},${r}V${top + segH}Z`
			const seam = j > 0 ? seamHeight(segH) : 0
			return (
				<g key={s.key}>
					<path data-seg={s.key} d={d} fill={s.color} />
					{seam > 0 && <rect data-seam x={x0} y={top + segH - seam} width={bw} height={seam} fill="var(--chart-surface)" />}
				</g>
			)
		})
		const showTick = xTicks && b.tick !== undefined && tickIndex++ % tickEvery === 0
		const tip = (
			<div>
				<div style={{ fontWeight: 500 }}>{b.label}</div>
				{present.length === 0 && <div style={{ color: 'var(--chart-ink-3)' }}>{b.note ?? 'Nothing'}</div>}
				{[...present].reverse().map((s) => (
					<TipRow key={s.key} color={s.color} ring={s.ring} label={s.label} value={fmt(valueAt(b.values, s.key))} />
				))}
				{present.length > 1 && <TipRow label="Total" value={fmt(totals[i]!)} />}
				{present.length > 0 && b.note !== undefined && <div style={{ color: 'var(--chart-ink-3)' }}>{b.note}</div>}
			</div>
		)
		return (
			<g key={b.key} data-bucket={b.key} style={onPick ? { cursor: 'pointer' } : undefined} onClick={onPick ? () => onPick(b.key) : undefined} {...frame.bind(tip)}>
				<rect x={pad.l + slot * i} y={pad.t} width={slot} height={h} fill="transparent" />
				{marks}
				{showTick && (
					<text className="ck-text" x={x0 + bw / 2} y={height - 3} textAnchor="middle">
						{b.tick}
					</text>
				)}
			</g>
		)
	})
	// End labels keep their order and never overlap: each sits at least 12 px above the one below it.
	let floor = Infinity
	const placed = ends.flatMap((e) => {
		const y = Math.min(e.y, floor - 12)
		if (y < pad.t + 4) return []
		floor = y
		return [{ ...e, y }]
	})
	const lastX = pad.l + slot * lastIndex + (slot + bw) / 2
	return (
		<div ref={frame.ref} className="ck">
			{width > 0 && (
				<svg width={width} height={height} role="img" aria-label={label} onPointerLeave={frame.hide}>
					{yTicks.map((f) => (
						<g key={f}>
							<line x1={pad.l} x2={pad.l + w} y1={pad.t + h - f * h} y2={pad.t + h - f * h} stroke={f === 0 ? 'var(--chart-axis)' : 'var(--chart-hair)'} strokeWidth={1} />
							<text className="ck-text" x={pad.l - 6} y={pad.t + h - f * h + 3.5} textAnchor="end">
								{fmt(max * f)}
							</text>
						</g>
					))}
					{bars}
					{placed.map((e) => (
						<text key={e.key} data-end-label={e.key} x={lastX + 6} y={e.y + 3.5} fontSize={10.5} fill="var(--chart-ink-2)">
							{e.text}
						</text>
					))}
				</svg>
			)}
			{frame.tip}
		</div>
	)
}
