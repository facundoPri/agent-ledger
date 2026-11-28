import { STATUS } from './palette'
import './charts.css'

export type MeterTone = 'ok' | 'warn' | 'crit'

export interface MeterProps {
	/** Used share of the window or cap, 0 to 100. */
	used: number
	/** The part of `used` that was measured. The rest up to `used` is estimated and hatched. Omit when all is measured. */
	measured?: number
	/** Where an even burn would be now, 0 to 100: the even-pace tick. */
	pace?: number
	tone?: MeterTone
	/** The whole reading is stale: hatch the whole fill. */
	stale?: boolean
	label: string
}

const TONE: Record<MeterTone, string> = { ok: 'var(--chart-n2)', warn: STATUS.warn, crit: STATUS.crit }
const pct = (v: number) => `${Math.max(0, Math.min(100, v))}%`

/** A used-of-limit meter. Hatching means estimated and nothing else. */
export function Meter({ used, measured, pace, tone = 'ok', stale = false, label }: MeterProps) {
	const color = TONE[tone]
	const solid = stale ? 0 : Math.min(used, measured ?? used)
	const pale = `color-mix(in oklab, ${color} 40%, var(--background))`
	return (
		<div className="ck-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(Math.max(0, Math.min(100, used)))}>
			<div className="ck-meter-track">
				{solid > 0 && <div data-part="measured" style={{ left: 0, width: pct(solid), backgroundColor: color }} />}
				{used > solid && <div data-part="estimated" className="ck-hatch" style={{ left: pct(solid), width: `calc(${pct(used)} - ${pct(solid)})`, backgroundColor: pale }} />}
			</div>
			{pace !== undefined && <div className="ck-meter-tick" data-part="pace" style={{ left: `calc(${pct(pace)} - 1.5px)` }} />}
		</div>
	)
}
