import { Bar, BarChart, Cell, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, type ChartConfig } from '@/components/ui/chart'

export interface BarSeries {
	readonly key: string
	readonly label: string
	readonly color: string
}

export interface BarRow {
	readonly id: string
	readonly label: string
	/** Values per series key; missing or null draws nothing. */
	readonly values: Readonly<Record<string, number | null>>
	/** Text at the bar's end, e.g. "$4.20/wk". */
	readonly valueText: string
	/** Extra tooltip lines. */
	readonly notes?: readonly string[]
	/** Draws the first series in the warning color for this row. */
	readonly highlight?: boolean
}

const ROW_HEIGHT = 34
const BAR = 9

interface Props {
	readonly label: string
	readonly rows: readonly BarRow[]
	readonly series: readonly BarSeries[]
	/** `stack` adds the series end to end; `overlay` draws the later series over the first (e.g. net over gross). */
	readonly mode?: 'stack' | 'overlay'
	readonly format: (value: number | null) => string
}

type Datum = { id: string; label: string; valueText: string; notes: readonly string[]; highlight: boolean; raw: Readonly<Record<string, number | null>> } & Record<string, unknown>

/**
 * Ranked horizontal bars for a narrow sidebar: the category label sits above its bar instead of on a Y axis, and the
 * value is printed at the right edge, so nothing needs horizontal room beyond the panel.
 */
export function RankedBars({ label, rows, series, mode = 'stack', format }: Props) {
	if (rows.length === 0) return null
	const config: ChartConfig = Object.fromEntries(series.map((s) => [s.key, { label: s.label, color: s.color }]))
	const data: Datum[] = rows.map((r) => ({
		id: r.id,
		label: r.label,
		valueText: r.valueText,
		notes: r.notes ?? [],
		highlight: r.highlight === true,
		raw: r.values,
		...Object.fromEntries(series.map((s) => [s.key, Math.max(0, r.values[s.key] ?? 0)])),
	}))
	const byId = new Map(data.map((d) => [d.id, d]))
	return (
		<figure className="min-w-0" aria-label={label}>
			<ChartContainer config={config} className="aspect-auto w-full" style={{ height: rows.length * ROW_HEIGHT + 4 }}>
				<BarChart data={data} layout="vertical" margin={{ top: 14, right: 0, bottom: 0, left: 0 }} barCategoryGap={ROW_HEIGHT - BAR} barGap={mode === 'overlay' ? -BAR : 0} accessibilityLayer>
					<XAxis type="number" hide domain={[0, 'dataMax']} />
					{/* Names and values ride the category axes, so a row whose bars are zero still shows both. */}
					<YAxis type="category" dataKey="id" yAxisId="name" width={1} axisLine={false} tickLine={false} tickSize={0} tickMargin={0} interval={0} tick={<NameTick byId={byId} />} />
					<YAxis type="category" dataKey="id" yAxisId="value" orientation="right" width={1} axisLine={false} tickLine={false} tickSize={0} tickMargin={0} interval={0} tick={<ValueTick byId={byId} />} />
					<ChartTooltip cursor={{ fill: 'var(--muted)', opacity: 0.5 }} content={<BarTooltip series={series} format={format} />} />
					{series.map((s, i) => (
						<Bar key={s.key} yAxisId="name" dataKey={s.key} stackId={mode === 'stack' ? 'a' : undefined} fill={s.color} barSize={BAR} radius={mode === 'stack' && series.length > 1 ? 0 : 2} isAnimationActive={false}>
							{i === 0 && data.map((d) => <Cell key={d.id} fill={d.highlight ? 'var(--warning)' : s.color} />)}
						</Bar>
					))}
				</BarChart>
			</ChartContainer>
			{series.length > 1 && (
				<figcaption className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
					{series.map((s) => (
						<span key={s.key} className="inline-flex items-center gap-1">
							<span className="size-2 rounded-[2px]" style={{ background: s.color }} />
							{s.label}
						</span>
					))}
				</figcaption>
			)}
		</figure>
	)
}

interface TickProps {
	x?: number | string
	y?: number | string
	payload?: { value?: unknown }
	byId: ReadonlyMap<string, Datum>
}

function NameTick({ y, payload, byId }: TickProps) {
	const datum = byId.get(String(payload?.value))
	return (
		<text x={1} y={Number(y ?? 0) - BAR / 2 - 4} textAnchor="start" className="fill-foreground text-[11px]">
			{truncate(datum?.label ?? '', 44)}
		</text>
	)
}

function ValueTick({ x, y, payload, byId }: TickProps) {
	const datum = byId.get(String(payload?.value))
	return (
		<text x={Number(x ?? 0)} y={Number(y ?? 0) - BAR / 2 - 4} textAnchor="end" className="num fill-muted-foreground text-[11px]">
			{datum?.valueText ?? ''}
		</text>
	)
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

interface TooltipProps {
	active?: boolean
	payload?: readonly { payload?: Datum; dataKey?: unknown; value?: unknown }[]
	series: readonly BarSeries[]
	format: (value: number | null) => string
}

function BarTooltip({ active, payload, series, format }: TooltipProps) {
	const datum = payload?.[0]?.payload
	if (active !== true || datum === undefined) return null
	return (
		<div className="max-w-64 rounded-md border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md">
			<div className="mb-0.5 font-medium [overflow-wrap:anywhere]">{datum.label}</div>
			{series.map((s) => (
				<div key={s.key} className="flex items-center gap-1.5">
					<span className="size-2 rounded-[2px]" style={{ background: s.color }} />
					<span className="text-muted-foreground">{s.label}</span>
					<span className="num ml-auto pl-3 font-medium">{format(datum.raw[s.key] ?? null)}</span>
				</div>
			))}
			{datum.notes.map((n) => (
				<div key={n} className="text-muted-foreground">
					{n}
				</div>
			))}
		</div>
	)
}
