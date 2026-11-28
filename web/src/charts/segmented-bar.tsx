import { TipRow, shareText, textWidth, useChartFrame, type Series } from './base'

export interface Segment extends Series {
	value: number
	/** The amount as text, for the tooltip ("413M", "$12"). */
	text?: string
}

export interface SegmentedBarProps {
	parts: readonly Segment[]
	/** 8 (thin, no text) or up to 28 (tall, each part's name or share inside when it fits). */
	height?: number
	onPick?: (key: string) => void
	label: string
	width?: number
}

const TALL = 16
const PAD = 12

/** What fits inside a part: its name and share, its share alone, or nothing (the legend and tooltip still carry it). */
export function segmentText(label: string, share: number, px: number, height: number): string | null {
	if (height < TALL) return null
	const pct = shareText(share)
	const named = `${label} ${pct}`
	if (px - PAD >= textWidth(named)) return named
	if (px - PAD >= textWidth(pct)) return pct
	return null
}

/** One whole split into parts, 2 px surface gaps between them. */
export function SegmentedBar({ parts, height = 8, onPick, label, width: fixed }: SegmentedBarProps) {
	const frame = useChartFrame(fixed)
	const shown = parts.filter((p) => p.value > 0)
	const total = shown.reduce((s, p) => s + p.value, 0)
	const h = Math.min(28, height)
	const tall = h >= TALL
	if (total <= 0) return <div ref={frame.ref} className="ck" style={{ height: h, borderRadius: 999, background: 'var(--chart-track)' }} aria-label={`${label}: nothing`} />
	const free = frame.width - 2 * (shown.length - 1)
	return (
		<div ref={frame.ref} className="ck" role="img" aria-label={`${label}: ${shown.map((p) => `${p.label} ${shareText(p.value / total)}`).join(', ')}`} onPointerLeave={frame.hide}>
			<div className="ck-seg" style={{ height: h }}>
				{shown.map((p) => {
					const share = p.value / total
					const text = frame.width > 0 ? segmentText(p.label, share, share * free, h) : null
					return (
						<div
							key={p.key}
							data-part={p.key}
							className={p.hatch ? 'ck-hatch' : undefined}
							style={{ flex: `${share * 100} 0 0`, borderRadius: tall ? 4 : 999, cursor: onPick ? 'pointer' : undefined, ...(p.ring ? { boxShadow: `inset 0 0 0 1.5px ${p.color}` } : { backgroundColor: p.color }) }}
							onClick={onPick ? () => onPick(p.key) : undefined}
							{...frame.bind(<TipRow color={p.color} ring={p.ring} label={p.label} value={[p.text, shareText(share)].filter(Boolean).join(' · ')} />)}
						>
							{text !== null && <span style={{ lineHeight: `${h}px`, color: p.ring ? 'var(--chart-ink)' : (p.ink ?? '#ffffff') }}>{text}</span>}
						</div>
					)
				})}
			</div>
			{frame.tip}
		</div>
	)
}
