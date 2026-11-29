import { useState, type ReactNode } from 'react'
import { TipRow, clamp01, ringsLast, seamHeight, textWidth, useChartFrame, type Series } from './base'

export interface Point {
	x: number
	y: number
}
/** How a line reads: measured is solid, estimated dotted, a projection dashed. The basis marks of v2-screens.md. */
export type LineBasis = 'measured' | 'estimated' | 'projection'
export interface TimeLine {
	key: string
	points: readonly Point[]
	basis: LineBasis
	color: string
	/** A 10 % wash under the line. */
	area?: boolean
}
/** One bar of the strip under the plot (the 5 h windows inside the week), on the same time axis. */
export interface StripBar {
	from: number
	to: number
	/** Used share of the bar, 0 to 1. */
	share: number
	label: string
	estimated?: boolean
	/** Splits the fill, bottom first, as shares of the bar's fill. */
	parts?: readonly (Series & { share: number })[]
	tip?: ReactNode
}
export interface Tick {
	at: number
	label: string
}
export interface TimeChartProps {
	x: readonly [number, number]
	y: readonly [number, number]
	lines: readonly TimeLine[]
	xTicks: readonly Tick[]
	yTicks: readonly Tick[]
	/** The even-pace line: where an even burn would be. */
	even?: readonly [Point, Point]
	now?: number
	/** A vertical bar at one instant between two values (the distance from the even pace). The callout carries its text. */
	gap?: { x: number; from: number; to: number; tone: 'ok' | 'warn' }
	/** A callout on one point, placed where it crosses the fewest marks. */
	callout?: Point & { text: string }
	/** A horizontal limit across the plot, labelled at its right end, with a dot where it is crossed (`at`). */
	rule?: { y: number; label: string; at?: number | null }
	strip?: readonly StripBar[]
	hover?: (x: number) => ReactNode
	height?: number
	label: string
	/** Skip measuring: tests and server render. */
	width?: number
}

const DASH: Record<LineBasis, string | undefined> = { measured: undefined, estimated: '1 4', projection: '5 4' }
const STRIP_H = 12

/** Time on x, one y scale. Lines by basis, the even-pace line, a now rule, the gap bar and a strip of sub-windows. */
export function TimeChart({ x, y, lines, xTicks, yTicks, even, now, gap, callout, rule, strip, hover, height = 160, label, width: fixed }: TimeChartProps) {
	const frame = useChartFrame(fixed)
	const [cursor, setCursor] = useState<number | null>(null)
	const width = frame.width
	const pad = { l: Math.max(30, 10 + 6 * Math.max(0, ...yTicks.map((t) => t.label.length))), r: 12, t: 12, b: strip ? 18 + STRIP_H + 6 : 18 }
	const w = Math.max(0, width - pad.l - pad.r)
	const h = Math.max(0, height - pad.t - pad.b)
	const sx = (v: number) => pad.l + ((v - x[0]) / (x[1] - x[0] || 1)) * w
	const sy = (v: number) => pad.t + h - ((v - y[0]) / (y[1] - y[0] || 1)) * h
	const path = (pts: readonly Point[]) => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join('')
	const baseY = pad.t + h
	const stripY = baseY + 4
	const ruleY = rule === undefined ? 0 : sy(rule.y)
	const ruleTextY = ruleY + 12 < baseY ? ruleY + 12 : ruleY - 4
	// The callout keeps clear of the rule's label: its box joins the marks the callout avoids, as its two diagonals.
	const ruleBox: Seg[] = rule === undefined ? [] : [[pad.l + w - textWidth(rule.label, 10), ruleTextY - 10, pad.l + w, ruleTextY + 2], [pad.l + w - textWidth(rule.label, 10), ruleTextY + 2, pad.l + w, ruleTextY - 10]]
	return (
		<div ref={frame.ref} className="ck">
			{width > 0 && (
				<svg
					width={width}
					height={height}
					role="img"
					aria-label={label}
					onPointerMove={(e) => {
						const box = e.currentTarget.getBoundingClientRect()
						const v = x[0] + ((e.clientX - box.left - pad.l) / (w || 1)) * (x[1] - x[0])
						// The strip under the plot has its own tips: the crosshair covers the plot only.
						const inside = v >= x[0] && v <= x[1] && e.clientY - box.top <= baseY
						setCursor(inside ? v : null)
						if (hover !== undefined && inside) frame.show(e, hover(v))
						else if (!inside && !(e.target as Element).closest('[data-strip]')) frame.hide()
					}}
					onPointerLeave={() => {
						setCursor(null)
						frame.hide()
					}}
				>
					{yTicks.map((t) => (
						<g key={`y${t.at}`}>
							<line x1={pad.l} x2={pad.l + w} y1={sy(t.at)} y2={sy(t.at)} stroke={t.at === y[0] ? 'var(--chart-axis)' : 'var(--chart-hair)'} strokeWidth={1} />
							<text className="ck-text" x={pad.l - 6} y={sy(t.at) + 3.5} textAnchor="end">
								{t.label}
							</text>
						</g>
					))}
					{xTicks.map((t) => (
						<text key={`x${t.at}`} className="ck-text" x={sx(t.at)} y={height - 3} textAnchor="middle">
							{t.label}
						</text>
					))}
					{even !== undefined && <path data-mark="even" d={path(even)} fill="none" stroke="var(--chart-even)" strokeWidth={1} />}
					{lines.map((l) => (
						<g key={l.key} data-line={l.basis}>
							{l.area && l.points.length > 1 && <path d={`${path(l.points)}L${sx(l.points.at(-1)!.x)},${baseY}L${sx(l.points[0]!.x)},${baseY}Z`} fill={l.color} opacity={0.1} />}
							<path d={path(l.points)} fill="none" stroke={l.color} strokeWidth={l.basis === 'projection' ? 1.5 : 2} strokeDasharray={DASH[l.basis]} strokeLinejoin="round" strokeLinecap="round" />
						</g>
					))}
					{rule !== undefined && (
						<g data-mark="rule">
							<line x1={pad.l} x2={pad.l + w} y1={sy(rule.y)} y2={sy(rule.y)} stroke="var(--chart-warn)" strokeWidth={1.5} strokeDasharray="3 3" />
							<text className="ck-text" x={pad.l + w} y={ruleTextY} textAnchor="end" style={{ fill: 'var(--chart-warn-ink)' }} fontWeight={600}>
								{rule.label}
							</text>
							{rule.at != null && rule.at >= x[0] && rule.at <= x[1] && <circle cx={sx(rule.at)} cy={sy(rule.y)} r={3.5} fill="var(--chart-warn)" stroke="var(--chart-surface)" strokeWidth={1.5} />}
						</g>
					)}
					{now !== undefined && now >= x[0] && now <= x[1] && <line data-mark="now" x1={sx(now)} x2={sx(now)} y1={pad.t - 4} y2={baseY} stroke="var(--chart-axis)" strokeWidth={1} />}
					{gap !== undefined && Math.abs(sy(gap.from) - sy(gap.to)) >= 2 && (
						<line data-mark="gap" x1={sx(gap.x)} x2={sx(gap.x)} y1={sy(gap.from)} y2={sy(gap.to)} stroke={gap.tone === 'warn' ? 'var(--chart-warn)' : 'var(--chart-n2)'} strokeWidth={4} strokeLinecap="round" />
					)}
					{callout !== undefined && <Callout {...callout} sx={sx} sy={sy} box={{ l: pad.l, r: width - 2, t: 0, b: baseY }} segs={[...lines.flatMap((l) => segments(l.points, sx, sy)), ...(even ? segments(even, sx, sy) : []), ...(gap ? [[sx(gap.x), sy(gap.from), sx(gap.x), sy(gap.to)] as const] : []), ...(rule ? [[pad.l, ruleY, pad.l + w, ruleY] as const, ...ruleBox] : [])]} />}
					{strip?.map((b, i) => {
						if (b.to <= x[0] || b.from >= x[1]) return null
						const x0 = sx(Math.max(b.from, x[0]))
						const bw = Math.max(2, sx(Math.min(b.to, x[1])) - x0 - 2)
						const bh = Math.max(b.share > 0 ? 2 : 0, clamp01(b.share) * STRIP_H)
						let top = stripY + STRIP_H
						return (
							<g key={i} data-strip {...frame.bind(b.tip ?? <TipRow label={b.label} value={`${b.estimated ? '~' : ''}${Math.round(b.share * 100)}%`} />)}>
								<rect x={x0} y={stripY} width={bw} height={STRIP_H} rx={2} fill="var(--chart-track)" />
								{b.parts === undefined ? (
									<rect x={x0} y={stripY + STRIP_H - bh} width={bw} height={bh} rx={2} fill="var(--chart-n2)" opacity={b.estimated ? 0.5 : 1} />
								) : (
									ringsLast(b.parts).map((p, j) => {
										const ph = p.share * bh
										top -= ph
										if (ph < 0.4) return null
										return p.ring ? (
											<rect key={p.key} x={x0 + 0.6} y={top + 0.6} width={Math.max(0.5, bw - 1.2)} height={Math.max(0.5, ph - 1.2)} fill="none" stroke={p.color} strokeWidth={1.2} />
										) : (
											<g key={p.key}>
												<rect x={x0} y={top} width={bw} height={ph} fill={p.color} />
												{j > 0 && <rect data-seam x={x0} y={top + ph - seamHeight(ph)} width={bw} height={seamHeight(ph)} fill="var(--chart-surface)" />}
											</g>
										)
									})
								)}
							</g>
						)
					})}
					{cursor !== null && <line x1={sx(cursor)} x2={sx(cursor)} y1={pad.t} y2={baseY} stroke="var(--chart-n2)" strokeWidth={1} pointerEvents="none" />}
				</svg>
			)}
			{frame.tip}
		</div>
	)
}

type Seg = readonly [number, number, number, number]
const segments = (pts: readonly Point[], sx: (v: number) => number, sy: (v: number) => number): Seg[] => pts.slice(1).map((p, i) => [sx(pts[i]!.x), sy(pts[i]!.y), sx(p.x), sy(p.y)] as const)

/** Does a segment cross a rectangle? Liang-Barsky clip. */
function crosses([x1, y1, x2, y2]: Seg, r: { x0: number; y0: number; x1: number; y1: number }): boolean {
	let t0 = 0
	let t1 = 1
	const dx = x2 - x1
	const dy = y2 - y1
	for (const [p, q] of [[-dx, x1 - r.x0], [dx, r.x1 - x1], [-dy, y1 - r.y0], [dy, r.y1 - y1]] as const) {
		if (p === 0) {
			if (q < 0) return false
			continue
		}
		const t = q / p
		if (p < 0) t0 = Math.max(t0, t)
		else t1 = Math.min(t1, t)
		if (t0 > t1) return false
	}
	return true
}

/** The callout's box reaches this far past its text on each side. */
const CALLOUT_PAD = 5

/**
 * Right or left of the point, above or below, then further out: the spot inside the plot that crosses the fewest marks.
 * Leaving the plot clips the text, so it loses to any number of crossings; when nothing fits, the label slides inside.
 */
export function placeLabel(px: number, py: number, tw: number, box: { l: number; r: number; t: number; b: number }, segs: readonly Seg[]): { x: number; y: number; anchor: 'start' | 'end' } {
	const options: { x: number; y: number; anchor: 'start' | 'end' }[] = []
	for (const dy of [-9, 17, -24, 32]) for (const side of [1, -1] as const) options.push({ x: px + side * 9, y: py + dy, anchor: side === 1 ? 'start' : 'end' })
	let best = options[0]!
	let bestScore = Infinity
	for (const [i, o] of options.entries()) {
		const x0 = o.anchor === 'start' ? o.x : o.x - tw
		const rect = { x0: x0 - CALLOUT_PAD, x1: x0 + tw + CALLOUT_PAD, y0: o.y - 12, y1: o.y + 5 }
		const outside = rect.x0 < box.l || rect.x1 > box.r || rect.y0 < box.t || rect.y1 > box.b
		const score = (outside ? 1e6 : 0) + segs.filter((s) => crosses(s, rect)).length * 10 + i * 0.1
		if (score < bestScore) {
			bestScore = score
			best = o
		}
	}
	const x0 = best.anchor === 'start' ? best.x : best.x - tw
	const shift = Math.max(box.l + CALLOUT_PAD - x0, Math.min(0, box.r - CALLOUT_PAD - (x0 + tw)))
	return { ...best, x: best.x + shift, y: Math.max(box.t + 12, Math.min(best.y, box.b - 5)) }
}

function Callout({ x, y, text, sx, sy, box, segs }: Point & { text: string; sx: (v: number) => number; sy: (v: number) => number; box: { l: number; r: number; t: number; b: number }; segs: readonly Seg[] }) {
	const px = sx(x)
	const py = sy(y)
	const tw = textWidth(text, 11)
	const at = placeLabel(px, py, tw, box, segs)
	const left = at.anchor === 'start' ? at.x : at.x - tw
	return (
		<g data-mark="callout">
			<circle cx={px} cy={py} r={4} fill="var(--chart-ink)" stroke="var(--chart-surface)" strokeWidth={2} />
			<rect x={left - CALLOUT_PAD} y={at.y - 12} width={tw + 2 * CALLOUT_PAD} height={17} rx={5} fill="var(--chart-surface)" fillOpacity={0.92} stroke="var(--chart-hair)" />
			<text x={at.x} y={at.y} textAnchor={at.anchor} fontSize={11} fontWeight={600} fill="var(--chart-ink)">
				{text}
			</text>
		</g>
	)
}
