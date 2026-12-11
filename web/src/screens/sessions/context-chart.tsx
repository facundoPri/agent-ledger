import { useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { modelLabel } from '@/shell/format'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import { niceMax, TipRow, useChartFrame } from '@/charts/base'
import { markPath } from '@/charts/marks'
import { STATUS } from '@/charts/palette'
import { CAUSE_LABEL, isRebuildRow } from './detail-model'
import { SESSION_MARK, type SessionMark } from './marks'
import { clock, formatDuration, shortDate } from './list-model'
import { tok } from './ui'

/** A gap past this is drawn on the axis: the 5 minute cache TTL, the one that explains a rebuild after idle. */
export const GAP_MARK_MS = 5 * 60_000

const AXIS_W = 34
const TOP = 14
const PLOT_H = 150
const AXIS_H = 30

export interface Column {
	/** Request rows this column holds, in order. */
	readonly rows: readonly number[]
	/** The row drawn: the first break of the column, else its largest prompt. */
	readonly row: number
	readonly prompt: number
	/** Cache write plus uncached input of the drawn row's largest request (never a sum over merged requests), at most its prompt. */
	readonly fresh: number
	readonly rebuild: boolean
	readonly compaction: boolean
	readonly modelChange: boolean
	readonly gapMs: number | null
}

/**
 * One column per request row, or when rows outnumber `slots`, consecutive rows share a column. `before` is the thread's
 * row just before `rows` when they start mid-thread (a zoomed stretch), so a model switch on the first one still shows.
 */
export function contextColumns(d: SessionDetail, rows: readonly number[], slots: number, before: number | null = null): Column[] {
	const r = d.requests.rows
	const isRebuild = (i: number) => isRebuildRow(d, i)
	const per = Math.max(1, Math.ceil(rows.length / Math.max(1, slots)))
	const out: Column[] = []
	for (let k = 0; k < rows.length; k += per) {
		const group = rows.slice(k, k + per)
		const breakRow = group.find(isRebuild)
		const row = breakRow ?? group.reduce((best, i) => (r.maxPrompt[i]! > r.maxPrompt[best]! ? i : best), group[0]!)
		const prev = k > 0 ? rows[k - 1] : (before ?? undefined)
		const prompt = r.maxPrompt[row]!
		out.push({
			rows: group,
			row,
			prompt,
			fresh: Math.min(prompt, r.freshOfLargest[row]!),
			rebuild: breakRow !== undefined,
			compaction: group.some((i) => r.compactions[i]! > 0),
			modelChange: group.some((i, j) => {
				const before = j === 0 ? prev : group[j - 1]
				return before !== undefined && r.model[i] !== r.model[before]
			}),
			gapMs: group.reduce<number | null>((max, i) => (r.gapMs[i] === null ? max : Math.max(max ?? 0, r.gapMs[i]!)), null),
		})
	}
	return out
}

export interface ContextChartProps {
	readonly detail: SessionDetail
	readonly rows: readonly number[]
	readonly onOpen: (requestId: string) => void
	/** Column-independent selection: the first and last request row picked by a drag. */
	readonly selection: readonly [number, number] | null
	readonly onSelect: (selection: readonly [number, number] | null) => void
	readonly width?: number
	/** The thread's row just before `rows`, when they start mid-thread. */
	readonly before?: number | null
	/** Drawn under the chart from what it drew: the marks over its columns, and whether any idle gap is marked. */
	readonly legend?: (marks: ReadonlySet<SessionMark>, gaps: boolean) => ReactNode
}

/** Prompt per request of one thread, with what did not come from cache on top; the x axis is the request, not the clock. */
export function ContextChart({ detail: d, rows, onOpen, selection, onSelect, width: fixed, before = null, legend }: ContextChartProps) {
	const frame = useChartFrame(fixed)
	const w = Math.max(0, frame.width - AXIS_W)
	const cols = useMemo(() => (w > 0 ? contextColumns(d, rows, Math.floor(w / 2), before) : []), [d, rows, w, before])
	const drawn = useMemo(() => new Set(cols.flatMap((c) => columnMarks(c).slice(0, 2))), [cols])
	const drag = useRef<{ from: number; to: number; moved: boolean } | null>(null)
	const [dragView, setDragView] = useState<readonly [number, number] | null>(null)
	if (rows.length === 0) return null
	const max = niceMax(Math.max(1, ...cols.map((c) => c.prompt)))
	const step = cols.length === 0 ? 0 : w / cols.length
	// A label near either end grows inward, so it never runs past the chart.
	const edgeAnchor = (x: number): 'start' | 'middle' | 'end' => (x < AXIS_W + 24 ? 'start' : x > AXIS_W + w - 24 ? 'end' : 'middle')
	// Few requests still draw thin columns, centred in their slot, so the chart never turns into blocks.
	const bar = Math.min(10, Math.max(1, step - (step > 3 ? 1 : 0)))
	const inset = (step - bar) / 2
	const y = (v: number) => TOP + PLOT_H - (v / max) * PLOT_H
	const r = d.requests.rows
	const colAt = (e: PointerEvent) => {
		const box = (e.currentTarget as SVGElement).getBoundingClientRect()
		return Math.max(0, Math.min(cols.length - 1, Math.floor((e.clientX - box.left - AXIS_W) / Math.max(step, 1e-9))))
	}
	const tipFor = (c: Column, k: number) => {
		const i = c.row
		const prevPrompt = k > 0 ? cols[k - 1]!.prompt : before === null ? null : r.maxPrompt[before]!
		const change = prevPrompt === null ? null : c.prompt - prevPrompt
		const cause = r.breakCause[i]! >= 0 ? d.requests.dims.cause[r.breakCause[i]!]! : null
		return (
			<>
				<div className="mb-0.5 font-medium">
					{r.at[i] === null ? 'Request' : `${shortDate(r.at[i]!)}, ${clock(r.at[i]!)}`}
					{c.rows.length > 1 || r.n[i]! > 1 ? ` · ${c.rows.reduce((s, k) => s + r.n[k]!, 0)} requests` : ''}
				</div>
				<TipRow label="Prompt" value={tok(c.prompt)} />
				{change !== null && change !== 0 && <TipRow label="Prompt change" value={`${change > 0 ? '+' : '−'}${tok(Math.abs(change))}`} />}
				<TipRow label="Not from cache" value={tok(c.fresh)} />
				<TipRow label="Model" value={modelLabel(d.requests.dims.model[r.model[i]!]!)} />
				{c.gapMs !== null && c.gapMs >= GAP_MARK_MS && <TipRow label="After" value={formatDuration(c.gapMs)} />}
				{cause !== null && <TipRow color={cause === 'compaction' ? undefined : STATUS.warn} label="Cache" value={`${CAUSE_LABEL[cause] ?? cause}${r.lostTokens[i] === null ? '' : ` · ${tok(r.lostTokens[i]!)} dropped`}`} />}
			</>
		)
	}
	const ticks: { x: number; label: string }[] = []
	const gaps: { x: number; label: string }[] = []
	let lastDay = ''
	let lastTick = -Infinity
	let lastGap = -Infinity
	cols.forEach((c, k) => {
		const x = AXIS_W + k * step + step / 2
		const at = r.at[c.rows[0]!]
		if (c.gapMs !== null && c.gapMs >= GAP_MARK_MS && x - lastGap >= 46 && k > 0) {
			gaps.push({ x, label: `⫽ ${formatDuration(c.gapMs).replace(/ \d+s$/, '')}` })
			lastGap = x
		}
		if (at === null || at === undefined || x > AXIS_W + w - 24) return
		const day = new Date(at).toDateString()
		const label = day !== lastDay ? `${shortDate(at)} ${clock(at)}` : clock(at)
		// Roughly 6 px a character at the axis size; a label starts where the last one ended, plus a gap.
		const width = label.length * 6
		const anchor = edgeAnchor(x)
		const left = anchor === 'start' ? x : anchor === 'end' ? x - width : x - width / 2
		if (left < lastTick + 12) return
		ticks.push({ x, label })
		lastDay = day
		lastTick = left + width
	})
	const shown = dragView ?? selection
	const selX = (() => {
		if (shown === null) return null
		const a = cols.findIndex((c) => c.rows.includes(shown[0]))
		const b = cols.findIndex((c) => c.rows.includes(shown[1]))
		if (a === -1 || b === -1) return null
		return { x: AXIS_W + Math.min(a, b) * step, w: (Math.abs(b - a) + 1) * step }
	})()
	const height = TOP + PLOT_H + AXIS_H
	return (
		<div ref={frame.ref} className="ck select-none">
			{frame.width > 0 && (
				<svg
					width={frame.width}
					height={height}
					role="img"
					aria-label={`Prompt per request, ${rows.length} rows`}
					style={{ touchAction: 'pan-y', cursor: 'pointer' }}
					onPointerDown={(e) => {
						if (e.button !== 0) return
						const k = colAt(e)
						drag.current = { from: k, to: k, moved: false }
						;(e.currentTarget as SVGElement).setPointerCapture(e.pointerId)
					}}
					onPointerMove={(e) => {
						const k = colAt(e)
						const c = cols[k]
						if (drag.current !== null) {
							if (k !== drag.current.from) drag.current.moved = true
							drag.current.to = k
							if (drag.current.moved) setDragView([cols[Math.min(drag.current.from, k)]!.rows[0]!, cols[Math.max(drag.current.from, k)]!.rows.at(-1)!])
						}
						if (c !== undefined) frame.show(e, tipFor(c, k))
					}}
					onPointerUp={() => {
						const g = drag.current
						drag.current = null
						setDragView(null)
						if (g === null) return
						if (g.moved) onSelect([cols[Math.min(g.from, g.to)]!.rows[0]!, cols[Math.max(g.from, g.to)]!.rows.at(-1)!])
						else if (cols[g.from] !== undefined) onOpen(r.breakId[cols[g.from]!.row] ?? r.id[cols[g.from]!.row]!)
					}}
					onPointerCancel={() => {
						drag.current = null
						setDragView(null)
					}}
					onPointerLeave={frame.hide}
				>
					{[0, 0.5, 1].map((t) => (
						<g key={t}>
							<line x1={AXIS_W} x2={AXIS_W + w} y1={y(max * t)} y2={y(max * t)} stroke="var(--chart-hair)" />
							<text className="ck-text" x={AXIS_W - 6} y={y(max * t) + 3} textAnchor="end">
								{t === 0 ? '0' : tok(max * t)}
							</text>
						</g>
					))}
					{selX !== null && <rect x={selX.x} y={TOP} width={selX.w} height={PLOT_H} fill="var(--chart-ink)" opacity={0.07} />}
					{cols.map((c, k) => {
						const x = AXIS_W + k * step + inset
						const top = y(c.prompt)
						const freshTop = y(c.fresh)
						const freshH = TOP + PLOT_H - freshTop
						return (
							<g key={k}>
								<rect x={x} y={top} width={bar} height={TOP + PLOT_H - top} fill="var(--chart-n3)" />
								{/* A rebuild's part not read from cache is in the ▼'s color, so the mark points at its bar. */}
								{c.fresh > 0 && <rect x={x} y={top} width={bar} height={Math.max(1, freshH)} fill={c.rebuild ? STATUS.warn : 'var(--chart-n1)'} />}
								{c.compaction && <line x1={x + bar / 2} x2={x + bar / 2} y1={TOP} y2={TOP + PLOT_H} stroke="var(--chart-ink-2)" strokeDasharray="2 3" />}
								{/* Up to two marks stack over a column; a third (a merged column) would not fit above the plot. */}
								{columnMarks(c)
									.slice(0, 2)
									.map((kind, slot) => (
										<path key={kind} data-mark={kind} d={markPath(SESSION_MARK[kind].shape, x + bar / 2, slot * 7)} fill={SESSION_MARK[kind].color} />
									))}
							</g>
						)
					})}
					<line x1={AXIS_W} x2={AXIS_W + w} y1={TOP + PLOT_H} y2={TOP + PLOT_H} stroke="var(--chart-axis)" />
					{gaps.map((g, i) => (
						<text key={`g${i}`} className="ck-text" x={g.x} y={TOP + PLOT_H + 11} textAnchor={edgeAnchor(g.x)}>
							{g.label}
						</text>
					))}
					{ticks.map((t, i) => (
						<text key={`t${i}`} className="ck-text" x={t.x} y={height - 3} textAnchor={edgeAnchor(t.x)}>
							{t.label}
						</text>
					))}
				</svg>
			)}
			{frame.tip}
			{legend?.(drawn, gaps.length > 0)}
		</div>
	)
}

/** The marks over a column, in the order they stack from the top. */
export const columnMarks = (c: Column): SessionMark[] => [...(c.rebuild ? (['rebuild'] as const) : []), ...(c.compaction ? (['compaction'] as const) : []), ...(c.modelChange ? (['model'] as const) : [])]
