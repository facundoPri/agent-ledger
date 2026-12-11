import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { useChartFrame } from './base'
import { markPath, type MarkShape } from './marks'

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
	/** Default ▲ in ink. */
	shape?: MarkShape
	color?: string
	onOpen?: () => void
	/** The accessible name of a mark that opens something. */
	label?: string
}

export interface PackedLanesProps {
	lanes: readonly Lane[]
	/** Small glyphs over the lanes at a moment (a model switch, a cache rebuild). Two of different shapes at one spot sit side by side. */
	markers?: readonly LaneMarker[]
	/** Idle stretches longer than this fold to a dotted line. */
	foldOverMs?: number
	label: string
	width?: number
	/** Draw only this stretch: spans are cut to it and the idle folding is redone inside it. */
	view?: LaneView | null
	/** A drag, or Shift+arrows then Enter or Shift released, picked a stretch; Escape picks none. Without it the lanes do not select. */
	onSelect?: (view: LaneView | null) => void
}

export interface LaneView {
	start: number
	end: number
}

/** The spans of lanes cut to a stretch: those outside it go, those across its edge are clipped. */
export function clipLanes(lanes: readonly Lane[], view: LaneView | null | undefined): readonly Lane[] {
	if (view === null || view === undefined) return lanes
	return lanes.map((l) => ({
		...l,
		spans: l.spans.flatMap((p) => {
			const end = p.start + p.durMs
			if (end < view.start || p.start > view.end) return []
			const start = Math.max(p.start, view.start)
			return [{ ...p, start, durMs: Math.max(1, Math.min(end, view.end) - start) }]
		}),
	}))
}

/** A keyboard cursor over the lanes: positions 0..1 of the drawn axis. The stretch picked is anchor to head. */
export interface Cursor {
	anchor: number
	head: number
}
export const CURSOR_STEP = 0.05

/** Arrows move the cursor by 5 %; Shift+arrows move only its head, so it extends the stretch. Null for any other key. */
export function stepCursor(c: Cursor, key: string, shift: boolean): Cursor | null {
	const dir = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0
	if (dir === 0) return null
	const head = Math.max(0, Math.min(1, Math.round((c.head + dir * CURSOR_STEP) * 1e6) / 1e6))
	return { anchor: shift ? c.anchor : head, head }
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
	/** A 0..1 position back to epoch ms; one inside a folded gap lands on the nearer edge of the gap. */
	invert: (p: number) => number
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
	const invert = (p: number): number => {
		if (segs.length === 0) return 0
		const pos = Math.max(0, Math.min(1, p)) * total
		let k = 0
		while (k + 1 < segs.length && segs[k + 1]!.at <= pos) k += 1
		const g = segs[k]!
		const offset = pos - g.at
		const len = g.to - g.from
		if (offset <= len) return g.from + offset
		const next = segs[k + 1]
		return next !== undefined && pos > (g.at + len + next.at) / 2 ? next.from : g.to
	}
	return { x, invert, segs, activeMs }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
const hhmmss = (d: Date) => `${hhmm(d)}:${String(d.getSeconds()).padStart(2, '0')}`
const STEPS = [5_000, 10_000, 30_000, 60_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000]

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
			const time = step < 60_000 ? hhmmss(d) : hhmm(d)
			out.push({ at: t, x, label: multiDay && day !== lastDay ? `${MONTHS[d.getMonth()]} ${d.getDate()} ${time}` : time })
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
export function PackedLanes({ lanes: allLanes, markers: allMarkers = [], foldOverMs = 180_000, label, width: fixed, view = null, onSelect }: PackedLanesProps) {
	const frame = useChartFrame(fixed)
	const width = frame.width
	// Hover re-renders the chart for its tip: fold and pack once per data change, not per pointer move.
	const lanes = useMemo(() => clipLanes(allLanes, view), [allLanes, view])
	const markers = useMemo(() => (view === null ? allMarkers : allMarkers.filter((m) => m.at >= view.start && m.at <= view.end)), [allMarkers, view])
	const { axis, rows } = useMemo(() => {
		const folded = foldGaps(lanes.flatMap((l) => l.spans), foldOverMs)
		const packed = lanes.flatMap((l) => packRows(l.spans, l.rows ?? 1).map((spans, i) => ({ key: `${l.key}:${i}`, label: i === 0 ? l.label : '', spans })))
		return { axis: folded, rows: packed }
	}, [lanes, foldOverMs])
	const w = Math.max(0, width - LABEL_W)
	const ticks = useMemo(() => foldedTicks(axis, w), [axis, w])
	const drag = useRef<{ x: number; from: number; moved: boolean } | null>(null)
	const swallowClick = useRef(false)
	const [dragView, setDragView] = useState<readonly [number, number] | null>(null)
	const [focused, setFocused] = useState(false)
	const [cursor, setCursor] = useState<Cursor>({ anchor: 0, head: 0 })
	// The axis is redrawn on every stretch, so a cursor kept from the last one would point somewhere else.
	useEffect(() => setCursor({ anchor: 0, head: 0 }), [view?.start, view?.end])
	if (axis.segs.length === 0)
		return (
			<div ref={frame.ref} className="ck">
				{view !== null && <p className="text-xs text-muted-foreground">Nothing ran in this stretch.</p>}
			</div>
		)
	const posAt = (e: PointerEvent) => Math.max(0, Math.min(1, (e.clientX - (e.currentTarget as SVGElement).getBoundingClientRect().left - LABEL_W) / Math.max(1, w)))
	const pick = (a: number, b: number) => {
		const t0 = axis.invert(Math.min(a, b))
		const t1 = axis.invert(Math.max(a, b))
		if (t1 > t0) onSelect?.({ start: t0, end: t1 })
	}
	const onKeyDown = (e: KeyboardEvent) => {
		if (onSelect === undefined) return
		if (e.key === 'Escape') {
			if (view !== null || cursor.anchor !== cursor.head) e.stopPropagation()
			setCursor({ anchor: 0, head: 0 })
			onSelect(null)
			return
		}
		if (e.key === 'Enter' && cursor.anchor !== cursor.head) {
			e.preventDefault()
			pick(cursor.anchor, cursor.head)
			return
		}
		const next = stepCursor(cursor, e.key, e.shiftKey)
		if (next === null) return
		e.preventDefault()
		setCursor(next)
	}
	// While Shift is held the stretch is only drawn: zooming at every key would move the axis under the cursor.
	const onKeyUp = (e: KeyboardEvent) => {
		if (e.key === 'Shift' && cursor.anchor !== cursor.head) pick(cursor.anchor, cursor.head)
	}
	const range = dragView ?? (focused && cursor.anchor !== cursor.head ? ([cursor.anchor, cursor.head] as const) : null)
	const lanesH = TOP + rows.length * (ROW_H + ROW_GAP)
	const height = lanesH + 14
	return (
		<div ref={frame.ref} className="ck">
			{width > 0 && (
				<svg
					width={width}
					height={height}
					role={onSelect === undefined ? 'img' : 'application'}
					aria-label={label}
					onPointerLeave={frame.hide}
					{...(onSelect === undefined
						? {}
						: {
								tabIndex: 0,
								'aria-keyshortcuts': 'ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Enter Escape',
								style: { touchAction: 'pan-y', outlineOffset: 2, userSelect: 'none' },
								onFocus: () => setFocused(true),
								onBlur: () => {
									setFocused(false)
									setCursor((c) => ({ anchor: c.head, head: c.head }))
								},
								onKeyDown,
								onKeyUp,
								onClickCapture: (e: { stopPropagation: () => void }) => {
									if (!swallowClick.current) return
									swallowClick.current = false
									e.stopPropagation()
								},
								onPointerDown: (e: PointerEvent) => {
									if (e.button !== 0) return
									drag.current = { x: e.clientX, from: posAt(e), moved: false }
								},
								onPointerMove: (e: PointerEvent) => {
									const g = drag.current
									if (g === null) return
									if (!g.moved && Math.abs(e.clientX - g.x) > 3) {
										g.moved = true
										;(e.currentTarget as SVGElement).setPointerCapture(e.pointerId)
										frame.hide()
									}
									if (g.moved) setDragView([g.from, posAt(e)])
								},
								onPointerUp: (e: PointerEvent) => {
									const g = drag.current
									drag.current = null
									setDragView(null)
									if (g === null || !g.moved) return
									swallowClick.current = true
									setTimeout(() => (swallowClick.current = false), 0)
									pick(g.from, posAt(e))
								},
								onPointerCancel: () => {
									drag.current = null
									setDragView(null)
								},
							})}
				>
					{axis.segs.slice(1).map((g, i) => {
						const gx = LABEL_W + axis.x(g.from) * w - 1.5
						return <line key={i} data-fold x1={gx} x2={gx} y1={TOP - 2} y2={lanesH} stroke="var(--chart-ink-3)" strokeWidth={1} strokeDasharray="2 2" />
					})}
					{placeMarkers(markers, (at) => LABEL_W + axis.x(at) * w, LABEL_W + 4, LABEL_W + w - 4).map(({ m, x }, i) => (
						<path
							key={i}
							data-marker={m.shape ?? 'up'}
							d={markPath(m.shape ?? 'up', x, 2)}
							fill={m.color ?? 'var(--chart-ink)'}
							{...(m.onOpen === undefined
								? {}
								: {
										role: 'button',
										tabIndex: 0,
										'aria-label': m.label,
										style: { cursor: 'pointer' },
										onClick: m.onOpen,
										onKeyDown: (e: KeyboardEvent) => {
											if (e.key !== 'Enter' && e.key !== ' ') return
											e.preventDefault()
											e.stopPropagation()
											m.onOpen!()
										},
									})}
							{...frame.bind(m.tip)}
						/>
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
					{range !== null && <rect data-range x={LABEL_W + Math.min(range[0], range[1]) * w} y={TOP - 2} width={Math.abs(range[1] - range[0]) * w} height={lanesH - TOP + 2} fill="var(--chart-ink)" opacity={0.1} pointerEvents="none" />}
					{focused && onSelect !== undefined && <line data-cursor x1={LABEL_W + cursor.head * w} x2={LABEL_W + cursor.head * w} y1={TOP - 2} y2={lanesH} stroke="var(--chart-ink)" strokeWidth={1.5} pointerEvents="none" />}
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

/** Where each marker draws, inside `[min, max]`: one landing on another moves 8 px aside (right, else left), so none hides another. */
function placeMarkers(markers: readonly LaneMarker[], xOf: (at: number) => number, min: number, max: number): { m: LaneMarker; x: number }[] {
	const placed: { m: LaneMarker; x: number }[] = []
	for (const m of markers) {
		const shape = m.shape ?? 'up'
		const at = Math.max(min, Math.min(max, xOf(m.at)))
		let x = at
		// A glyph of the same shape at the same spot draws as one; only different shapes need room.
		for (let k = 1; k <= 3 && placed.some((p) => (p.m.shape ?? 'up') !== shape && Math.abs(p.x - x) < 8); k += 1) x = at + 8 * k <= max ? at + 8 * k : at - 8 * k
		placed.push({ m, x })
	}
	return placed
}
