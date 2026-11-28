import { ChevronRightIcon } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { shareText, Swatch } from '@/charts/base'
import { HEAT_STEPS, heatStep } from '@/charts/heat-grid'
import { modelPalette, NEUTRAL, type ModelPalette } from '@/charts/palette'
import { SegmentedBar } from '@/charts/segmented-bar'
import { cn } from '@/lib/utils'
import { Basis } from '@/shell/basis'
import { rangeLabel, type Unit } from '@/shell/filters'
import { formatTokens, formatUsd } from '@/shell/format'
import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { effortColumns, modelsView, UNKNOWN_EFFORT, valueOf, type Amount, type ModelRow, type Part } from './models/view'

export function ModelsScreen({ core, filters, today }: ScreenProps) {
	const { unit } = filters
	const view = useMemo(() => modelsView(core, filters, unit), [core, filters, unit])
	const palette = useMemo(() => modelPalette(view.rows.map((r) => ({ model: r.model, tokens: r.all.total.tokens, priced: r.priced }))), [view])
	const shown = unit === 'usd' ? view.rows.filter((r) => r.priced) : view.rows
	const folded = unit === 'usd' ? view.rows.filter((r) => !r.priced) : []
	const roleTotal = valueOf(view.main, unit) + valueOf(view.sub, unit)
	const [open, setOpen] = useState(false)
	// The folded table, once open, shares the columns so both line up.
	const efforts = effortColumns(open ? view.rows : shown)
	return (
		<div className="space-y-4">
			<header className="space-y-1">
				<div className="flex flex-wrap items-baseline gap-x-2">
					<ScreenTitle>Models</ScreenTitle>
					<span className="num text-xs text-muted-foreground">{rangeLabel(filters.range, today)}</span>
				</div>
				{view.rows.length > 0 && (
					<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
						<span className="num text-[28px] leading-tight font-semibold tracking-[-0.02em]">{amountText(view.total, unit)}</span>
						{roleTotal > 0 && (
							<span className="num text-[13px] text-muted-foreground">
								main {shareText(valueOf(view.main, unit) / roleTotal)} · subagents {shareText(valueOf(view.sub, unit) / roleTotal)}
							</span>
						)}
					</div>
				)}
			</header>
			{view.rows.length === 0 ? (
				<p className="text-sm text-muted-foreground">Nothing in this filter.</p>
			) : (
				<>
					{shown.length > 0 && <ModelTable rows={shown} efforts={efforts} unit={unit} palette={palette} />}
					{folded.length > 0 && <NoPrice rows={folded} efforts={efforts} open={open} onOpen={setOpen} palette={palette} />}
					<p className="num flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
						<ShadeKey unit={unit} />
						<EffortCoverage known={view.effortKnown} requests={view.requests} />
					</p>
				</>
			)}
		</div>
	)
}

const amountText = (a: Amount, unit: Unit): string => (unit === 'usd' ? formatUsd(a.usd) : formatTokens(a.tokens))
/** Inside a cell the unit is the column's: "12.3K", not "12.3K tok". */
const cellText = (a: Amount, unit: Unit): string => (unit === 'usd' ? formatUsd(a.usd) : formatTokens(a.tokens).replace(/ tok$/, ''))
const effortLabel = (e: string, narrow: boolean): string => (e === UNKNOWN_EFFORT ? (narrow ? '?' : 'unknown') : e)
const shortName = (model: string): string => model.replace(/^claude-/, '')

interface TableProps {
	readonly rows: readonly ModelRow[]
	readonly efforts: readonly string[]
	readonly unit: Unit
	readonly palette: ModelPalette
}

/** One scale for every cell of a table, sub-rows included, so the costliest cell stands out across models. */
function cellMax(rows: readonly ModelRow[], unit: Unit): number {
	let max = 0
	for (const r of rows) for (const p of [r.all, r.main, r.sub]) for (const a of p.byEffort.values()) max = Math.max(max, valueOf(a, unit))
	return max
}

/** Name, amount and role bar at their widest, and an effort cell's widest: past them the table stops growing. */
const TABLE_FIXED_PX = 168 + 84 + 300
const EFFORT_MAX_PX = 150

/** Wide, a table with one effort column each. Narrow, a block per model with its effort strip. */
function ModelTable({ rows, efforts, unit, palette }: TableProps) {
	const max = cellMax(rows, unit)
	const scale = { efforts, max, unit }
	return (
		<>
			<table className="hidden w-full table-fixed border-collapse min-[900px]:table" style={{ maxWidth: TABLE_FIXED_PX + efforts.length * EFFORT_MAX_PX }}>
				<colgroup>
					<col className="w-[168px]" />
					<col className="w-[84px]" />
					<col className="w-[max(180px,24%)]" />
					{efforts.map((e) => (
						<col key={e} />
					))}
				</colgroup>
				<thead>
					<tr className="text-xs text-muted-foreground [&>th]:border-b">
						<th className="pb-1.5 text-left font-normal">Model</th>
						<th className="pb-1.5 text-right font-normal">{unit === 'usd' ? 'Dollars' : 'Tokens'}</th>
						<th className="pr-2 pb-1.5 pl-3 text-left font-normal">Main vs subagents</th>
						{efforts.map((e) => (
							<th key={e} className="px-0.5 pb-1.5 text-center font-normal">
								{effortLabel(e, false)}
							</th>
						))}
					</tr>
				</thead>
				{rows.map((r) => (
					<tbody key={r.model} className="[&:not(:last-of-type)>tr:last-child>*]:border-b [&>tr:first-child>*]:pt-2.5 [&>tr:last-child>*]:pb-2.5">
						<tr>
							<td className="truncate pr-2 align-middle">
								<ModelName model={r.model} palette={palette} />
							</td>
							<td className="num text-right align-middle text-[15px] font-semibold">
								<RowAmount amount={r.all.total} unit={unit} />
							</td>
							<td className="pr-2 pl-3 align-middle">
								<RoleBar row={r} unit={unit} />
							</td>
							{efforts.map((e) => (
								<td key={e} className="px-0.5 align-middle">
									<EffortCell part={r.all} effort={e} {...scale} />
								</td>
							))}
						</tr>
						{r.split &&
							(['main', 'sub'] as const).map((role) => (
								<tr key={role} className="text-[13px] text-muted-foreground">
									<td className="pt-1 pl-[18px]">{role === 'main' ? 'Main agent' : 'Subagents'}</td>
									<td className="num pt-1 text-right">{amountText(r[role].total, unit)}</td>
									<td />
									{efforts.map((e) => (
										<td key={e} className="px-0.5 pt-1">
											<EffortCell part={r[role]} effort={e} compact {...scale} />
										</td>
									))}
								</tr>
							))}
					</tbody>
				))}
			</table>
			<div className="min-[900px]:hidden">
				{rows.map((r) => (
					<section key={r.model} className="space-y-2 border-t py-3 first:border-t-0 first:pt-0" aria-label={shortName(r.model)}>
						<div className="flex items-baseline justify-between gap-3">
							<ModelName model={r.model} palette={palette} />
							<span className="num text-[15px] font-semibold">
								<RowAmount amount={r.all.total} unit={unit} />
							</span>
						</div>
						<RoleBar row={r} unit={unit} />
						<Strip efforts={efforts}>
							{efforts.map((e) => (
								<span key={e} className="truncate text-center text-xs text-muted-foreground">
									{effortLabel(e, true)}
								</span>
							))}
							{efforts.map((e) => (
								<EffortCell key={e} part={r.all} effort={e} {...scale} />
							))}
						</Strip>
						{r.split &&
							(['main', 'sub'] as const).map((role) => (
								<div key={role} className="space-y-1">
									<div className="flex justify-between text-[13px] text-muted-foreground">
										<span>{role === 'main' ? 'Main agent' : 'Subagents'}</span>
										<span className="num">{amountText(r[role].total, unit)}</span>
									</div>
									<Strip efforts={efforts}>
										{efforts.map((e) => (
											<EffortCell key={e} part={r[role]} effort={e} compact {...scale} />
										))}
									</Strip>
								</div>
							))}
					</section>
				))}
			</div>
		</>
	)
}

function Strip({ efforts, children }: { efforts: readonly string[]; children: ReactNode }) {
	return (
		<div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${efforts.length}, minmax(0, 1fr))` }}>
			{children}
		</div>
	)
}

function ModelName({ model, palette }: { model: string; palette: ModelPalette }) {
	return (
		<span className="inline-flex min-w-0 items-center gap-2 text-[15px] font-medium" title={model}>
			<Swatch color={palette.color(model)} ring={palette.ring(model)} />
			<span className="truncate">{shortName(model)}</span>
		</span>
	)
}

/** The row's dollars, with its unpriced tokens marked when some of the model has no price. */
function RowAmount({ amount, unit }: { amount: Amount; unit: Unit }) {
	if (unit === 'tokens' || amount.unpricedTokens === 0) return amountText(amount, unit)
	return (
		<span className="inline-flex flex-col items-end">
			{formatUsd(amount.usd)}
			<Basis kind="noPrice" explain="These tokens have no price, so they are not in the dollars." className="text-xs font-normal text-muted-foreground">
				{formatTokens(amount.unpricedTokens)}
			</Basis>
		</span>
	)
}

function RoleBar({ row, unit }: { row: ModelRow; unit: Unit }) {
	const main = valueOf(row.main.total, unit)
	const sub = valueOf(row.sub.total, unit)
	const total = main + sub
	if (total <= 0) return null
	return (
		<div className="space-y-1">
			<SegmentedBar
				label="Main agent and subagents"
				parts={[
					{ key: 'main', label: 'Main agent', value: main, text: cellText(row.main.total, unit), ...NEUTRAL[0]! },
					{ key: 'sub', label: 'Subagents', value: sub, text: cellText(row.sub.total, unit), ...NEUTRAL[3]! },
				]}
			/>
			<div className="num flex justify-between text-xs text-muted-foreground">
				<span>main {shareText(main / total)}</span>
				<span>subagents {shareText(sub / total)}</span>
			</div>
		</div>
	)
}

interface CellProps {
	readonly part: Part
	readonly effort: string
	readonly unit: Unit
	readonly max: number
	/** A sub-row: 20 px, the share only. */
	readonly compact?: boolean
}

/** The effort's share of the row and its amount, shaded by the amount on the table's one scale. */
function EffortCell({ part, effort, unit, max, compact = false }: CellProps) {
	const amount = part.byEffort.get(effort)
	const value = amount === undefined ? 0 : valueOf(amount, unit)
	const rowValue = valueOf(part.total, unit)
	const step = heatStep(value, max)
	const box = cn('flex min-w-0 flex-col items-center justify-center overflow-hidden rounded-md px-0.5 whitespace-nowrap', compact ? 'h-5' : 'h-[42px]')
	if (amount === undefined || step < 0 || rowValue <= 0) return <div className={box} style={{ background: 'var(--chart-track)' }} />
	return (
		<div className={cn(box, 'num leading-tight')} data-step={step} style={{ background: HEAT_STEPS[step], color: step >= 2 ? 'var(--background)' : 'var(--foreground)' }}>
			<span className={cn('font-medium', compact ? 'text-xs' : 'text-[13px]')}>{shareText(value / rowValue)}</span>
			{!compact && <span className="text-xs opacity-80">{cellText(amount, unit)}</span>}
		</div>
	)
}

/** Models with no price, folded in `$`. Opened, they split by tokens on their own scale. */
function NoPrice({ rows, efforts, open, onOpen, palette }: { rows: readonly ModelRow[]; efforts: readonly string[]; open: boolean; onOpen: (open: boolean) => void; palette: ModelPalette }) {
	const tokens = rows.reduce((sum, r) => sum + r.all.total.tokens, 0)
	const count = rows.length === 1 ? '1 model has' : `${rows.length} models have`
	return (
		<div className="space-y-3">
			<button type="button" aria-expanded={open} onClick={() => onOpen(!open)} className="-mx-1 inline-flex items-center gap-1.5 rounded-sm px-1 py-1 text-[13px] text-muted-foreground hover:text-foreground">
				<span aria-hidden className="inline-block size-2.5 rounded-full border border-dotted border-current" />
				<span className="num">
					{count} no price ({formatTokens(tokens)})
				</span>
				<ChevronRightIcon aria-hidden className={cn('size-3.5 transition-transform duration-150', open && 'rotate-90')} />
			</button>
			{open && <ModelTable rows={rows} efforts={efforts} unit="tokens" palette={palette} />}
		</div>
	)
}

function ShadeKey({ unit }: { unit: Unit }) {
	return (
		<span className="inline-flex items-center gap-1">
			<span>shade = {unit === 'usd' ? 'dollars' : 'tokens'}</span>
			<span className="ml-1">less</span>
			<span aria-hidden className="inline-flex gap-0.5">
				{HEAT_STEPS.map((c) => (
					<i key={c} className="block h-2.5 w-3 rounded-[2px]" style={{ background: c }} />
				))}
			</span>
			<span>more</span>
		</span>
	)
}

function EffortCoverage({ known, requests }: { known: number; requests: number }) {
	if (requests <= 0) return null
	const share = known / requests
	const pct = share >= 1 ? '100' : share >= 0.999 ? '>99.9' : (Math.floor(share * 1000) / 10).toFixed(1)
	return (
		<span>
			Effort recorded on {pct}&nbsp;% of requests
			{share < 1 && <span>, the rest under unknown</span>}
		</span>
	)
}
