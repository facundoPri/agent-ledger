import { useMemo, useState } from 'react'
import { Legend, Swatch, type Series } from '@/charts/base'
import { HeatGrid } from '@/charts/heat-grid'
import { NEUTRAL, type ModelPalette } from '@/charts/palette'
import { SegmentedBar, type Segment } from '@/charts/segmented-bar'
import { StackedArea } from '@/charts/stacked-area'
import { StackedColumns, type Bucket } from '@/charts/stacked-columns'
import { Basis } from '@/shell/basis'
import type { IsoDay, Unit } from '@/shell/filters'
import { formatTokens } from '@/shell/format'
import { formatRate, rateChange, rateExplain, ratePer1M } from '@/shell/rate'
import { cn } from '@/lib/utils'
import { addDays, aggBy, aggOf, daysBetween, emptyAgg, addRow, heatCells, hourCells, matches, measure, monthName, parseDay, priced, shortDay, usageTotals, weekStart, weekdayOf, type Agg, type HourRow, type UsageFilter, type UsageRow, hasUnpriced } from './model'
import { SectionTitle, Seg, amount, axisValue, harnessColor, harnessLabel, modelLabel } from './ui'

export interface UsageProps {
	readonly rows: readonly UsageRow[]
	readonly hours: readonly HourRow[] | null
	readonly filter: UsageFilter
	readonly unit: Unit
	readonly palette: ModelPalette
	readonly today: IsoDay
	readonly wide: boolean
	/** Narrows the global range to one day. */
	readonly onPickDay: (day: IsoDay) => void
}

type Shape = 'bars' | 'cumulative'
type Split = 'total' | 'model'
type HeatView = 'grid' | 'model'

const TOKEN_KINDS = [
	{ key: 'input', label: 'Input' },
	{ key: 'output', label: 'Output' },
	{ key: 'cacheRead', label: 'Cache read' },
	{ key: 'cacheWrite', label: 'Cache write' },
] as const

const OTHER = 'other models'
const WEEKLY_OVER_DAYS = 100

export function UsageSection({ rows, hours, filter, unit, palette, today, wide, onPickDay }: UsageProps) {
	const [shape, setShape] = useState<Shape>('bars')
	const [split, setSplit] = useState<Split>('total')
	const [heatView, setHeatView] = useState<HeatView>('grid')
	const [compare, setCompare] = useState(false)
	const inFilter = useMemo(() => rows.filter((r) => matches(r, filter)), [rows, filter])
	const totals = useMemo(() => usageTotals(rows, filter, unit, today), [rows, filter, unit, today])
	const from = filter.range.from ?? inFilter.reduce<IsoDay>((m, r) => (r.day < m ? r.day : m), filter.range.to)
	const days = daysBetween(from, filter.range.to)
	const weekly = days > WEEKLY_OVER_DAYS
	const byHarness = useMemo(() => aggBy(inFilter, (r) => r.harness), [inFilter])
	const harnesses = [...byHarness.keys()].sort((a, b) => measure(byHarness.get(b)!, unit) - measure(byHarness.get(a)!, unit) || byHarness.get(b)!.tokens - byHarness.get(a)!.tokens)
	const unpricedHarnesses = unit === 'usd' ? harnesses.filter((h) => hasUnpriced(byHarness.get(h)!)) : []

	const harnessSeries: Series[] = harnesses.map((h) => ({ key: h, label: harnessLabel(h), color: harnessColor(h) }))
	// By model: the palette's slotted models in its color-blind order, the long tail as one ring on top.
	const byModel = useMemo(() => aggBy(inFilter, (r) => r.model), [inFilter])
	const shown = [...byModel].filter(([, a]) => measure(a, unit) > 0)
	const ordered = palette.order(shown.map(([m]) => m))
	const slotted = ordered.filter((m) => !palette.ring(m))
	const rings = ordered.filter((m) => palette.ring(m))
	const modelSeries: Series[] = [...slotted.map((m) => ({ key: m, label: modelLabel(m), color: palette.color(m) })), ...(rings.length > 0 ? [{ key: OTHER, label: rings.length === 1 ? modelLabel(rings[0]!) : 'Other models', color: 'var(--chart-ring)', ring: true }] : [])]
	const modelKey = (m: string) => (palette.ring(m) ? OTHER : m)
	const modelTotals = useMemo(() => {
		const out = new Map<string, Agg>()
		for (const r of inFilter) {
			const k = modelKey(r.model)
			out.set(k, addRow(out.get(k) ?? emptyAgg(), r))
		}
		return out
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [inFilter, palette])
	// No price never reads as $0: in dollars, a harness with nothing priced is left out of the charts, as in the legend.
	const series = split === 'total' ? harnessSeries.filter((s) => unit === 'tokens' || priced(byHarness.get(s.key)!)) : modelSeries

	const buckets = useMemo(() => {
		const slots = new Map<string, Map<string, Agg>>()
		for (const r of inFilter) {
			const key = weekly ? weekStart(r.day) : r.day
			const k = split === 'total' ? r.harness : modelKey(r.model)
			let slot = slots.get(key)
			if (slot === undefined) slots.set(key, (slot = new Map()))
			slot.set(k, addRow(slot.get(k) ?? emptyAgg(), r))
		}
		const out: Bucket[] = []
		for (let d = weekly ? weekStart(from) : from; d <= filter.range.to; d = addDays(d, weekly ? 7 : 1)) {
			const slot = slots.get(d) ?? new Map<string, Agg>()
			const values: Record<string, number> = {}
			let noPrice = 0
			for (const [k, a] of slot) {
				if (unit === 'usd') noPrice += a.unpricedTokens
				const v = measure(a, unit)
				if (v > 0) values[k] = v
			}
			const date = parseDay(d)
			const tick = weekly ? (date.getDate() <= 7 ? monthName(d) : undefined) : days > 45 ? (date.getDate() === 1 ? monthName(d) : undefined) : date.getDate() === 1 || d === from ? shortDay(d) : date.getDate() % 5 === 0 || days <= 14 ? String(date.getDate()) : undefined
			out.push({ key: d, label: weekly ? `Week of ${shortDay(d)}` : `${weekdayOf(d)}, ${shortDay(d)}${d === today ? ' (so far)' : ''}`, tick, values, note: hasUnpriced({ unpricedTokens: noPrice }) ? `+ ${formatTokens(noPrice)} no price` : undefined })
		}
		return out
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [inFilter, from, filter.range.to, unit, split, weekly, today, palette])

	// The previous period of the same length, as a running total at the end of each bucket: day i against day i.
	const prior = useMemo(() => {
		if (filter.range.from === null) return null
		const priorFrom = addDays(from, -days)
		const priorRows = rows.filter((r) => matches(r, { ...filter, range: { from: priorFrom, to: addDays(from, -1) } }))
		const byOffset = aggBy(priorRows, (r) => daysBetween(priorFrom, r.day) - 1)
		const perDay = Array.from({ length: days }, (_, i) => measure(byOffset.get(i) ?? emptyAgg(), unit))
		let sum = 0
		const running = perDay.map((v) => (sum += v))
		const atEnd = buckets.map((b, i) => {
			const end = i + 1 < buckets.length ? addDays(buckets[i + 1]!.key as IsoDay, -1) : filter.range.to
			return running[Math.min(days, daysBetween(from, end)) - 1] ?? 0
		})
		return { from: priorFrom, to: addDays(from, -1), total: aggOf(priorRows), atEnd }
	}, [rows, filter, from, days, unit, buckets])

	const cumulative = useMemo(() => {
		const run: Record<string, number> = {}
		return buckets.map((b, i) => {
			for (const [k, v] of Object.entries(b.values)) run[k] = (run[k] ?? 0) + v
			return { x: i, values: { ...run } }
		})
	}, [buckets])

	const fmt = (v: number) => axisValue(v, unit)
	const pick = weekly ? undefined : (day: string) => onPickDay(day as IsoDay)
	const heat = useMemo(() => (hours === null ? null : heatCells(hours, filter, unit)), [hours, filter, unit])
	const hourBuckets = useMemo((): Bucket[] | null => {
		if (hours === null) return null
		const cells = hourCells(hours, filter, unit, modelKey)
		return cells.map((values, h) => ({ key: String(h), label: `${String(h).padStart(2, '0')}:00`, tick: h % 6 === 0 ? String(h) : undefined, values }))
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [hours, filter, unit, palette])
	const heatFrom = hours === null || hours.length === 0 ? null : hours.reduce<IsoDay>((m, r) => (r.day < m ? r.day : m), hours[0]!.day)
	const kinds: Segment[] = TOKEN_KINDS.map((k, i) => ({ key: k.key, label: k.label, ...NEUTRAL[i]!, value: totals.total[k.key], text: formatTokens(totals.total[k.key]) }))
	const repoNote = filter.repo.kind === 'all' ? null : filter.repo.kind === 'others' ? 'Others' : filter.repo.id
	const hasAny = totals.total.tokens > 0
	const rate = unit === 'usd' ? ratePer1M(totals.total) : null
	const change = rateChange(totals.total, totals.previous)
	const what = unit === 'usd' ? 'Dollars' : 'Tokens'
	const per = weekly ? 'per week' : 'per day'
	const comparing = compare && totals.delta !== null && prior !== null
	// One bucket has no running total to draw.
	const view: Shape = buckets.length < 2 ? 'bars' : shape
	const priorText = prior === null ? null : (
		<>
			Prior {totals.days} d, {shortDay(prior.from)} – {shortDay(prior.to)}: <b className="font-semibold text-foreground">{amount(prior.total, unit)}</b>
		</>
	)
	const modelLegend = <Legend items={[...modelSeries].reverse()} values={Object.fromEntries(modelSeries.map((s) => [s.key, amount(modelTotals.get(s.key) ?? emptyAgg(), unit)]))} />

	return (
		<section aria-label="Usage">
			<SectionTitle aside={<span className="text-xs text-muted-foreground tabular-nums">{repoNote}</span>}>Usage</SectionTitle>
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<span className="text-[28px] leading-none font-semibold tracking-[-0.02em] tabular-nums">{amount(totals.total, unit)}</span>
				{totals.delta !== null && (
					<button
						type="button"
						aria-pressed={comparing}
						aria-label={`Compare with the prior ${totals.days} days`}
						title={`Compare with the prior ${totals.days} d`}
						onClick={() => {
							setCompare(!comparing)
							if (!comparing && buckets.length > 1) setShape('cumulative')
						}}
						className={cn('-mx-1 rounded-md px-1 text-xs text-muted-foreground tabular-nums transition-[background-color,color] duration-100 hover:bg-muted hover:text-foreground', comparing && 'bg-muted font-medium text-foreground')}
					>
						{totals.delta >= 0 ? '↑' : '↓'} {Math.round(Math.abs(totals.delta) * 100)}% vs prior {totals.days} d
					</button>
				)}
				{rate !== null && (
					<span className="text-xs text-muted-foreground tabular-nums">
						<Basis kind={totals.partial ? 'estimated' : 'exact'} explain={rateExplain(totals.partial)}>
							<b className="font-semibold text-foreground">{formatRate(rate)}</b> / 1M tokens
						</Basis>
						{change !== null && (
							<>
								{' '}
								{totals.partial || totals.previousPartial ? '~ ' : ''}
								{change >= 0 ? '↑' : '↓'} {Math.round(Math.abs(change) * 100)}%
							</>
						)}
					</span>
				)}
				{totals.projection !== null && hasAny && (
					<span className="text-xs text-muted-foreground tabular-nums">
						→{' '}
						<Basis kind="estimated" explain={`Last 7 days' pace, ${fmt(totals.projection.perDay)} a day.`}>
							<b className="font-semibold text-foreground">{fmt(totals.projection.value)}</b>
						</Basis>{' '}
						by {shortDay(totals.projection.monthEnd)}
					</span>
				)}
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
				{split === 'total' && harnesses.length > 1 && (
					<Legend
						items={harnessSeries.filter((s) => unit === 'tokens' || priced(byHarness.get(s.key)!))}
						values={Object.fromEntries(harnesses.map((h) => [h, amount(byHarness.get(h)!, unit)]))}
					/>
				)}
				{split === 'model' && modelLegend}
				{unpricedHarnesses.map((h) => (
					<span key={h} className="text-muted-foreground">
						<Basis kind="noPrice" explain="Not in the dollar total. Tokens shows them.">
							{harnessLabel(h)}: no price, {formatTokens(byHarness.get(h)!.unpricedTokens)}
						</Basis>
					</span>
				))}
			</div>
			<div className={cn('mt-4 grid min-w-0 gap-x-8 gap-y-6', wide && 'grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]')}>
				<div className="min-w-0">
					<div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
						{buckets.length > 1 ? (
							<Seg<Shape>
								label="Usage shape"
								value={view}
								onChange={setShape}
								options={[
									{ value: 'bars', label: weekly ? 'Per week' : 'Per day' },
									{ value: 'cumulative', label: 'Cumulative' },
								]}
							/>
						) : (
							<span />
						)}
						<Seg<Split>
							label="Usage split"
							value={split}
							onChange={setSplit}
							options={[
								{ value: 'total', label: 'Total' },
								{ value: 'model', label: 'By model' },
							]}
						/>
					</div>
					{view === 'bars' ? (
						<StackedColumns buckets={buckets} series={series} fmt={fmt} onPick={pick} height={wide ? 190 : 150} label={`${what} ${per}${split === 'total' ? ' by harness' : ' by model'}`} />
					) : (
						<StackedArea
							points={cumulative}
							series={series}
							xTicks={buckets.flatMap((b, i) => (b.tick === undefined ? [] : [{ at: i, label: b.tick }]))}
							fmt={fmt}
							xLabel={(i) => buckets[i]?.label ?? ''}
							overlay={comparing ? { label: 'Prior period', values: prior.atEnd } : undefined}
							height={wide ? 190 : 150}
							label={`${what}, running total from ${shortDay(from)}${split === 'total' ? ' by harness' : ' by model'}${comparing ? `, with the prior ${totals.days} days dashed` : ''}`}
						/>
					)}
					{comparing && (
						<p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
							{view === 'cumulative' && (
								<svg width="16" height="4" aria-hidden>
									<line x1="1" x2="15" y1="2" y2="2" stroke="var(--chart-ink)" strokeOpacity={0.7} strokeWidth="1.5" strokeDasharray="5 4" />
								</svg>
							)}
							<span className="tabular-nums">{priorText}</span>
						</p>
					)}
					{split === 'model' && rings.length > 1 && (
						<p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
							<Swatch color="var(--chart-ring)" ring />
							Other models: {rings.map(modelLabel).join(', ')}
						</p>
					)}
					{unit === 'tokens' && hasAny && (
						<div className="mt-4">
							<SegmentedBar parts={kinds} height={22} label="Tokens by kind" />
							<div className="mt-1.5">
								<Legend items={kinds} values={Object.fromEntries(kinds.map((k) => [k.key, k.text!]))} />
							</div>
						</div>
					)}
				</div>
				<div className="min-w-0">
					<div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
						<span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
							{heatView === 'grid' ? 'By weekday and hour' : 'By hour of day'}
							{heatFrom !== null && (filter.range.from === null || heatFrom > filter.range.from) && (
								<Basis kind="sample" explain={`Hourly rows go back 90 days, to ${shortDay(heatFrom)}.`}>
									from {shortDay(heatFrom)}
								</Basis>
							)}
						</span>
						<Seg<HeatView>
							label="Hours view"
							value={heatView}
							onChange={setHeatView}
							options={[
								{ value: 'grid', label: 'Grid' },
								{ value: 'model', label: 'By model' },
							]}
						/>
					</div>
					{heat === null || hourBuckets === null ? (
						<div aria-hidden className="h-[132px] rounded-md bg-muted" />
					) : heatView === 'grid' ? (
						<HeatGrid
							rows={['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => ({ key: d, label: d }))}
							cols={Array.from({ length: 24 }, (_, h) => ({ key: String(h), label: String(h), tick: h % 6 === 0 }))}
							cells={heat}
							fmt={fmt}
							per="/h"
							label={`${what} by weekday and hour`}
						/>
					) : (
						<>
							<StackedColumns buckets={hourBuckets} series={modelSeries} fmt={fmt} endLabels={false} height={132} label={`${what} by hour of day and model`} />
							<div className="mt-1.5 text-xs">
								<Legend items={[...modelSeries].reverse()} />
							</div>
						</>
					)}
				</div>
			</div>
		</section>
	)
}
