import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import './charts.css'

/**
 * The width a chart draws at. A hidden or collapsed panel measures 0: keep the last real width, so the chart neither
 * unmounts nor redraws at 0 (the round 2 bug that unmounted the timeline).
 */
export const nextWidth = (last: number, measured: number): number => (measured > 0 ? Math.round(measured) : last)

/** The state update a resize applies: reads the element, keeps the last width on 0. */
export const readWidth =
	(el: { clientWidth: number }) =>
	(last: number): number =>
		nextWidth(last, el.clientWidth)

export interface ChartFrame<T extends HTMLElement> {
	ref: RefObject<T | null>
	/** 0 until the first non-zero measure: draw nothing until then. */
	width: number
	/** The tooltip, positioned inside the frame. Render it last. */
	tip: ReactNode
	/** Pointer handlers that show `content` at the pointer. */
	bind: (content: ReactNode) => { onPointerMove: (e: PointerEvent) => void; onPointerLeave: () => void }
	show: (e: PointerEvent, content: ReactNode) => void
	hide: () => void
}

/** Measures the frame and owns its tooltip. `fixed` skips measuring (tests, server render, fixed-size marks). */
export function useChartFrame<T extends HTMLElement = HTMLDivElement>(fixed?: number): ChartFrame<T> {
	const ref = useRef<T>(null)
	const [measured, setMeasured] = useState(0)
	const [hover, setHover] = useState<{ x: number; y: number; content: ReactNode } | null>(null)
	useLayoutEffect(() => {
		if (fixed !== undefined) return
		const el = ref.current
		if (el === null) return
		const read = () => setMeasured(readWidth(el))
		read()
		const ro = new ResizeObserver(read)
		ro.observe(el)
		return () => ro.disconnect()
	}, [fixed])
	const width = fixed ?? measured
	const show = useCallback((e: PointerEvent, content: ReactNode) => {
		const box = ref.current?.getBoundingClientRect()
		if (box !== undefined) setHover({ x: e.clientX - box.left, y: e.clientY - box.top, content })
	}, [])
	const hide = useCallback(() => setHover(null), [])
	const bind = useCallback((content: ReactNode) => ({ onPointerMove: (e: PointerEvent) => show(e, content), onPointerLeave: hide }), [show, hide])
	const flip = hover !== null && hover.x > width - 180
	const tip =
		hover === null ? null : (
			<div className="ck-tip" role="tooltip" style={{ top: hover.y + 14, ...(flip ? { right: Math.max(0, width - hover.x + 10) } : { left: hover.x + 12 }) }}>
				{hover.content}
			</div>
		)
	return { ref, width, tip, bind, show, hide }
}

export function TipRow({ color, ring, label, value }: { color?: string; ring?: boolean; label: ReactNode; value: ReactNode }) {
	return (
		<div className="ck-tip-row">
			{color !== undefined && <Swatch color={color} ring={ring} />}
			<span>{label}</span>
			<span>{value}</span>
		</div>
	)
}

/** An identity mark next to text: a filled dot, or a hollow ring for a long-tail model. */
export function Swatch({ color, ring, hatch }: { color: string; ring?: boolean; hatch?: boolean }) {
	return <span className={hatch ? 'ck-dot ck-hatch' : 'ck-dot'} data-ring={ring || undefined} style={ring ? { boxShadow: `inset 0 0 0 1.5px ${color}` } : { backgroundColor: color }} />
}

/** A series or part as charts take it. Text never wears `color`; it is the mark's fill. */
export interface Series {
	key: string
	label: string
	color: string
	/** A long-tail model: drawn hollow, named in the legend. */
	ring?: boolean
	/** Ink for a label drawn inside the fill. White suits a categorical fill; neutral steps set their own. */
	ink?: string
	hatch?: boolean
}

export function Legend({ items, values }: { items: readonly Series[]; values?: Readonly<Record<string, ReactNode>> }) {
	return (
		<div className="ck-legend">
			{items.map((s) => (
				<span key={s.key}>
					<Swatch color={s.color} ring={s.ring} hatch={s.hatch} />
					{s.label}
					{values !== undefined && Object.hasOwn(values, s.key) && <b>{values[s.key]}</b>}
				</span>
			))}
		</div>
	)
}

/** A round axis ceiling within about 1.2x of the peak, so the plot is not a third empty. */
export function niceMax(max: number): number {
	if (!(max > 0)) return 1
	const pow = 10 ** Math.floor(Math.log10(max))
	return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((s) => max / pow <= s + 1e-9) ?? 10) * pow
}

/** "<1%" instead of "0%" for a part that exists. */
export const shareText = (share: number): string => (share > 0 && share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`)

/** Width of 10-11 px UI text, estimated without a DOM. Generous, so a label that "fits" never clips. */
export const textWidth = (text: string, size = 10.5): number => text.length * size * 0.6

/** A value by series key. Keys are model names from logs, so never read an inherited property ("constructor"). */
export const valueAt = (values: Readonly<Record<string, number>>, key: string): number => {
	const v = Object.hasOwn(values, key) ? values[key]! : 0
	return Number.isFinite(v) && v > 0 ? v : 0
}

/** Width of the widest tick label in px, 0 for no ticks. */
export const tickWidth = (labels: readonly string[]): number => 6 * Math.max(0, ...labels.map((l) => l.length))

/** Rings draw an inset outline: they go on top of a stack so no fill covers them. Order is otherwise kept. */
export const ringsLast = <T extends { ring?: boolean }>(xs: readonly T[]): T[] => [...xs.filter((x) => !x.ring), ...xs.filter((x) => x.ring)]

/**
 * The 1 px surface seam between stacked segments, drawn inside the upper segment at its bottom edge, so nothing
 * spills onto the baseline or the sides. A segment under 2 px keeps half of itself.
 */
export const seamHeight = (segH: number): number => Math.min(1, segH / 2)

export const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))
