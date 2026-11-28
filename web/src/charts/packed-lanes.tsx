import { useMemo, type ReactNode } from 'react'
import { useChartFrame } from './base'

export interface LaneSpan {
	id: string
	/** Epoch ms. */
	start: number
	durMs: number
	color: string
	/** A long-tail model: hollow, in its ring color. */
	ring?: boolean
	/** Drawn as an outline (skills, which sit over other work). */
	outline?: boolean
	tip?: ReactNode
	onOpen?: () => void
}

export interface Lane {
	key: string
	label: string
	spans: readonly LaneSpan[]
	/** Pack overlapping spans into at most this many rows, so every one is drawn (subagents). Default 1. */
	rows?: number
}

export interface LaneMarker {
	at: number
	tip: ReactNode
}

export interface PackedLanesProps {
	lanes: readonly Lane[]
	/** Model switches: a small ▲ over the lanes, the context chart's mark (▼ is a cache rebuild). */
	markers?: readonly LaneMarker[]
	/** Idle stretches longer than this fold to a dotted line. */
	foldOverMs?: number
	label: string
	width?: number
}

/** Greedy interval packing: each span goes to the first row free at its start; past `maxRows`, the row that frees first. */
export function packRows<T extends { start: number; durMs: number }>(spans: readonly T[], maxRows: number): T[][] {
	const rows: { end: number; spans: T[] }[] = []
	for (const s of [...spans].sort((a, b) => a.start - b.start)) {
		let row = rows.find((r) => r.end <= s.start)
		if (row === undefined) {
			if (rows.length < Math.max(1, maxRows)) rows.push((row = { end: -Infinity, spans: [] }))
			else row = rows.reduce((a, b) => (a.end <= b.end ? a : b))
		}
		row.spans.push(s)
		row.end = Math.max(row.end, s.start + s.durMs)
	}
	return rows.map((r) => r.spans)
}

export interface FoldedAxis {
	/** Epoch ms to a 0..1 position. */
	x: (t: number) => number
	/** Active stretches, each with its folded start position. */
	segs: readonly { from: number; to: number; at: number }[]
	activeMs: number
}

/** An axis that keeps active time and squeezes idle gaps over `foldOverMs` to a sliver. */
export function foldGaps(spans: readonly { start: number; durMs: number }[], foldOverMs: number): FoldedAxis {
	const segs: { from: number; to: number; at: number }[] = []
	for (const s of [...spans].sort((a, b) => a.start - b.start)) {
		const end = s.start + Math.max(s.durMs, 1)
		const last = segs.at(-1)
		if (last !== undefined && s.start - last.to <= foldOverMs) last.to = Math.max(last.to, end)
		else segs.push({ from: s.start, to: end, at: 0 })
	}
	const activeMs = segs.reduce((sum, g) => sum + (g.to - g.from), 0)
	const sliver = activeMs * 0.012
	let at = 0
	for (const g of segs) {
		g.at = at
		at += g.to - g.from + sliver
	}
	const total = Math.max(1, at - sliver)
	const x = (t: number): number => {
		let lo = 0
		let hi = segs.length - 1
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1
			if (segs[mid]!.from <= t) lo = mid
			else hi = mid - 1
		}
		const g = segs[lo]
		if (g === undefined) return 0
		return (g.at + Math.max(0, Math.min(t, g.to) - g.from)) / total
	}
	return { x, segs, activeMs }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
const STEPS = [60_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000]

/** Clock ticks inside the active stretches at a round step, never closer than 56 px; the day on the first tick of each day. */
export function foldedTicks(axis: FoldedAxis, w: number): { at: number; x: number; label: string }[] {
	if (w <= 0 || axis.activeMs <= 0 || axis.segs.length === 0) return []
	const raw = axis.activeMs / Math.max(2, Math.floor(w / 80))
	const step = STEPS.find((m) => m >= raw) ?? STEPS.at(-1)!
	const first = new Date(axis.segs[0]!.from)
	const multiDay = first.toDateString() !== new Date(axis.segs.at(-1)!.to).toDateString()
	const out: { at: number; x: number; label: string }[] = []
	let lastDay = ''
	for (const g of axis.segs) {
		for (let t = Math.ceil(g.from / step) * step; t <= g.to; t += step) {
			const x = axis.x(t)
			if (x * w < 24 || x * w > w - 24 || (out.length > 0 && (x - out.at(-1)!.x) * w < (multiDay ? 84 : 56))) continue
			const d = new Date(t)
			const day = d.toDateString()
			out.push({ at: t, x, label: multiDay && day !== lastDay ? `${MONTHS[d.getMonth()]} ${d.getDate()} ${hhmm(d)}` : hhmm(d) })
			lastDay = day
		}
	}
	return out
}

const LABEL_W = 62
const ROW_H = 12
const ROW_GAP = 5
const TOP = 12

/** Session timeline: one lane per kind, packed rows where spans overlap, idle gaps folded, hour ticks under it. */
export function PackedLanes({ lanes, markers = [], foldOverMs = 180_000, label, width: fixed }: PackedLanesProps) {
	const frame = useChartFrame(fixed)
	const width = frame.width
	// Hover re-renders the chart for its tip: fold and pack once per data change, not per pointer move.
	const { axis, rows } = useMemo(() => {
		const folded = foldGaps(lanes.flatMap((l) => l.spans), foldOverMs)
		const packed = lanes.flatMap((l) => packRows(l.spans, l.rows ?? 1).map((spans, i) => ({ key: `${l.key}:${i}`, label: i === 0 ? l.label : '', spans })))
		return { axis: folded, rows: packed }
	}, [lanes, foldOverMs])
	const w = Math.max(0, width - LABEL_W)
	const ticks = useMemo(() => foldedTicks(axis, w), [axis, w])
	if (axis.segs.length === 0) return <div ref={frame.ref} className="ck" />
	const lanesH = TOP + rows.length * (ROW_H + ROW_GAP)
	const height = lanesH + 14
	return (
		<div ref={frame.ref} className="ck">
			{width > 0 && (
				<svg width={width} height={height} role="img" aria-label={label} onPointerLeave={frame.hide}>
					{axis.segs.slice(1).map((g, i) => {
						const gx = LABEL_W + axis.x(g.from) * w - 1.5
						return <line key={i} data-fold x1={gx} x2={gx} y1={TOP - 2} y2={lanesH} stroke="var(--chart-ink-3)" strokeWidth={1} strokeDasharray="2 2" />
					})}
					{markers.map((m, i) => (
						<path key={i} data-marker d={`M${LABEL_W + axis.x(m.at) * w - 4},9h8l-4,-7z`} fill="var(--chart-ink)" {...frame.bind(m.tip)} />
					))}
					{rows.map((row, ri) => {
						const y = TOP + ri * (ROW_H + ROW_GAP)
						return (
							<g key={row.key} data-row={row.key}>
								<text x={0} y={y + ROW_H - 2.5} fontSize={10.5} fill="var(--chart-ink-2)">
									{row.label}
								</text>
								<rect x={LABEL_W} y={y} width={w} height={ROW_H} rx={2} fill="var(--chart-track)" opacity={0.5} />
								{row.spans.map((p) => {
									const x0 = LABEL_W + axis.x(p.start) * w
									const x1 = LABEL_W + axis.x(p.start + p.durMs) * w
									const bw = Math.max(1, x1 - x0 - (x1 - x0 > 3 ? 1 : 0))
									const hollow = p.ring === true || p.outline === true
									return (
										<rect
											key={p.id}
											data-span={p.id}
											x={x0}
											y={y}
											width={bw}
											height={ROW_H}
											rx={bw > 4 ? 2 : 0}
											fill={hollow ? 'none' : p.color}
											stroke={hollow ? p.color : undefined}
											strokeWidth={hollow ? 1.25 : undefined}
											pointerEvents="all"
											style={p.onOpen ? { cursor: 'pointer' } : undefined}
											onClick={p.onOpen}
											{...(p.tip !== undefined ? frame.bind(p.tip) : {})}
										/>
									)
								})}
							</g>
						)
					})}
					{ticks.map((t) => (
						<text key={t.at} className="ck-text" x={LABEL_W + t.x * w} y={height - 3} textAnchor="middle">
							{t.label}
						</text>
					))}
				</svg>
			)}
			{frame.tip}
		</div>
	)
}
