import { useMemo, useState } from 'react'
import { Legend, Swatch, type Series } from '@/charts/base'
import { HeatGrid } from '@/charts/heat-grid'
import { NEUTRAL, type ModelPalette } from '@/charts/palette'
import { SegmentedBar, type Segment } from '@/charts/segmented-bar'
import { SmallMultiples } from '@/charts/small-multiples'
import { StackedColumns, type Bucket } from '@/charts/stacked-columns'
import { Basis } from '@/shell/basis'
import type { IsoDay, Unit } from '@/shell/filters'
import { formatTokens } from '@/shell/format'
import { formatRate, rateChange, ratePer1M } from '@/shell/rate'
import { cn } from '@/lib/utils'
import { addDays, aggBy, daysBetween, emptyAgg, addRow, heatCells, matches, measure, monthName, parseDay, priced, shortDay, usageTotals, weekStart, weekdayOf, type Agg, type HourRow, type UsageFilter, type UsageRow, hasUnpriced, isPartlyPriced } from './model'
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

type View = 'total' | 'model' | 'stacked'

const TOKEN_KINDS = [
	{ key: 'input', label: 'Input' },
	{ key: 'output', label: 'Output' },
	{ key: 'cacheRead', label: 'Cache read' },
	{ key: 'cacheWrite', label: 'Cache write' },
] as const

const OTHER = 'other models'
const WEEKLY_OVER_DAYS = 100

export function UsageSection({ rows, hours, filter, unit, palette, today, wide, onPickDay }: UsageProps) {
	const [view, setView] = useState<View>('total')
	const inFilter = useMemo(() => rows.filter((r) => matches(r, filter)), [rows, filter])
	const totals = useMemo(() => usageTotals(rows, filter, unit, today), [rows, filter, unit, today])
	const from = filter.range.from ?? inFilter.reduce<IsoDay>((m, r) => (r.day < m ? r.day : m), filter.range.to)
	const days = daysBetween(from, filter.range.to)
	const weekly = days > WEEKLY_OVER_DAYS
	const byHarness = useMemo(() => aggBy(inFilter, (r) => r.harness), [inFilter])
	const harnesses = [...byHarness.keys()].sort((a, b) => measure(byHarness.get(b)!, unit) - measure(byHarness.get(a)!, unit) || byHarness.get(b)!.tokens - byHarness.get(a)!.tokens)
	const unpricedHarnesses = unit === 'usd' ? harnesses.filter((h) => hasUnpriced(byHarness.get(h)!)) : []

	const harnessSeries: Series[] = harnesses.map((h) => ({ key: h, label: harnessLabel(h), color: harnessColor(h) }))
	// By model and Stacked: the palette's slotted models in its color-blind order, the long tail as one ring on top.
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

	const buckets = useMemo(() => {
		const slots = new Map<string, Map<string, Agg>>()
		const partialSlots = new Set<string>()
		for (const r of inFilter) {
			const key = weekly ? weekStart(r.day) : r.day
			if (isPartlyPriced(r)) partialSlots.add(key)
			const k = view === 'total' ? r.harness : modelKey(r.model)
			let slot = slots.get(key)
			if (slot === undefined) slots.set(key, (slot = new Map()))
			slot.set(k, addRow(slot.get(k) ?? emptyAgg(), r))
		}
		const out: Bucket[] = []
		for (let d = weekly ? weekStart(from) : from; d <= filter.range.to; d = addDays(d, weekly ? 7 : 1)) {
			const slot = slots.get(d) ?? new Map<string, Agg>()
			const values: Record<string, number> = {}
			const notes: string[] = []
			const whole = emptyAgg()
			for (const [k, a] of slot) {
				for (const f of ['usd', 'tokens', 'unpricedTokens'] as const) whole[f] += a[f]
				if (unit === 'usd' && hasUnpriced(a)) notes.push(`${view === 'total' ? harnessLabel(k) : k === OTHER ? 'Other models' : modelLabel(k)}: no price, ${formatTokens(a.unpricedTokens)}`)
				const v = measure(a, unit)
				if (v > 0) values[k] = v
			}
			const dayRate = ratePer1M(whole)
			if (dayRate !== null) notes.unshift(`${partialSlots.has(d) ? '~ ' : ''}${formatRate(dayRate)} / 1M tokens`)
			const date = parseDay(d)
			const tick = weekly ? (date.getDate() <= 7 ? monthName(d) : undefined) : days > 45 ? (date.getDate() === 1 ? monthName(d) : undefined) : date.getDate() === 1 || d === from ? shortDay(d) : date.getDate() % 5 === 0 || days <= 14 ? String(date.getDate()) : undefined
			out.push({ key: d, label: weekly ? `Week of ${shortDay(d)}` : `${weekdayOf(d)}, ${shortDay(d)}${d === today ? ' (so far)' : ''}`, tick, values, note: notes.join(' · ') || undefined })
		}
		return out
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [inFilter, from, filter.range.to, unit, view, weekly, today, palette])

	const fmt = (v: number) => axisValue(v, unit)
	const pick = weekly ? undefined : (day: string) => onPickDay(day as IsoDay)
	const heat = useMemo(() => (hours === null ? null : heatCells(hours, filter, unit)), [hours, filter, unit])
	const heatFrom = hours === null || hours.length === 0 ? null : hours.reduce<IsoDay>((m, r) => (r.day < m ? r.day : m), hours[0]!.day)
	const kinds: Segment[] = TOKEN_KINDS.map((k, i) => ({ key: k.key, label: k.label, ...NEUTRAL[i]!, value: totals.total[k.key], text: formatTokens(totals.total[k.key]) }))
	const repoNote = filter.repo.kind === 'all' ? null : filter.repo.kind === 'others' ? 'Others' : filter.repo.id
	const hasAny = totals.total.tokens > 0
	const rate = ratePer1M(totals.total)
	const change = rateChange(totals.total, totals.previous)

	return (
		<section aria-label="Usage">
			<SectionTitle aside={<span className="text-xs text-muted-foreground tabular-nums">{repoNote}</span>}>Usage</SectionTitle>
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<span className="text-[28px] leading-none font-semibold tracking-[-0.02em] tabular-nums">{amount(totals.total, unit)}</span>
				{totals.delta !== null && (
					<span className="text-xs text-muted-foreground tabular-nums">
						{totals.delta >= 0 ? '↑' : '↓'} {Math.round(Math.abs(totals.delta) * 100)}% vs prior {totals.days} d
					</span>
				)}
				{rate !== null && (
					<span className="text-xs text-muted-foreground tabular-nums">
						<Basis kind={totals.partial ? 'estimated' : 'exact'} explain={`Priced dollars ÷ (tokens of the priced rows ÷ 1M). Tokens are uncached input, cache read, cache write and output. Rows with no price are in neither. ${totals.partial ? 'Some rows are partly priced and count their unpriced requests at the row\'s average size, so this is an estimate.' : 'Every row is wholly priced or wholly unpriced, so this is exact.'} A low rate means most tokens are cache reads.`}>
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
						<Basis kind="estimated" explain={`At the last 7 days' pace, ${fmt(totals.projection.perDay)} a day.`}>
							<b className="font-semibold text-foreground">{fmt(totals.projection.value)}</b>
						</Basis>{' '}
						by {shortDay(totals.projection.monthEnd)}
					</span>
				)}
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
				{view === 'total' && harnesses.length > 1 && (
					<Legend
						items={harnessSeries.filter((s) => unit === 'tokens' || priced(byHarness.get(s.key)!))}
						values={Object.fromEntries(harnesses.map((h) => [h, amount(byHarness.get(h)!, unit)]))}
					/>
				)}
				{view === 'stacked' && <Legend items={[...modelSeries].reverse()} values={Object.fromEntries(modelSeries.map((s) => [s.key, amount(modelTotals.get(s.key) ?? emptyAgg(), unit)]))} />}
				{unpricedHarnesses.map((h) => (
					<span key={h} className="text-muted-foreground">
						<Basis kind="noPrice" explain={`${harnessLabel(h)} has no price for these models: not in the dollar total. Switch to Tokens to see them in the charts.`}>
							{harnessLabel(h)}: no price, {formatTokens(byHarness.get(h)!.unpricedTokens)}
						</Basis>
					</span>
				))}
			</div>
			<div className={cn('mt-4 grid min-w-0 gap-x-8 gap-y-6', wide && 'grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]')}>
				<div className="min-w-0">
					<div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
						<span className="text-xs text-muted-foreground">{weekly ? 'Per week' : 'Per day'}</span>
						<Seg<View>
							label="Usage view"
							value={view}
							onChange={setView}
							options={[
								{ value: 'total', label: 'Total' },
								{ value: 'model', label: 'By model' },
								{ value: 'stacked', label: 'Stacked' },
							]}
						/>
					</div>
					{view === 'model' ? (
						<SmallMultiples
							buckets={buckets}
							series={[...modelSeries].sort((a, b) => measure(modelTotals.get(b.key) ?? emptyAgg(), unit) - measure(modelTotals.get(a.key) ?? emptyAgg(), unit))}
							totals={Object.fromEntries(modelSeries.map((s) => [s.key, amount(modelTotals.get(s.key) ?? emptyAgg(), unit)]))}
							fmt={fmt}
							onPick={pick}
							label={`${unit === 'usd' ? 'Dollars' : 'Tokens'} ${weekly ? 'per week' : 'per day'} by model`}
						/>
					) : (
						<StackedColumns buckets={buckets} series={view === 'total' ? harnessSeries : modelSeries} fmt={fmt} onPick={pick} height={wide ? 190 : 150} label={`${unit === 'usd' ? 'Dollars' : 'Tokens'} ${weekly ? 'per week' : 'per day'}${view === 'total' ? ' by harness' : ' by model'}`} />
					)}
					{view !== 'total' && rings.length > 1 && (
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
					<div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
						By weekday and hour
						{heatFrom !== null && (filter.range.from === null || heatFrom > filter.range.from) && (
							<Basis kind="sample" explain={`Hourly rows cover the last 90 days. Days before ${shortDay(heatFrom)} are not in the grid.`}>
								from {shortDay(heatFrom)}
							</Basis>
						)}
					</div>
					{heat === null ? (
						<div aria-hidden className="h-[132px] rounded-md bg-muted" />
					) : (
						<HeatGrid
							rows={['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => ({ key: d, label: d }))}
							cols={Array.from({ length: 24 }, (_, h) => ({ key: String(h), label: String(h), tick: h % 6 === 0 }))}
							cells={heat}
							fmt={fmt}
							per="/h"
							label={`${unit === 'usd' ? 'Dollars' : 'Tokens'} by weekday and hour`}
						/>
					)}
				</div>
			</div>
		</section>
	)
}
