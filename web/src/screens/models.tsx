import { ChevronRightIcon, InfoIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Legend, shareText, Swatch, type Series } from '@/charts/base'
import { modelPalette, NEUTRAL, type ModelPalette } from '@/charts/palette'
import { SegmentedBar, type Segment } from '@/charts/segmented-bar'
import { cn } from '@/lib/utils'
import { Basis } from '@/shell/basis'
import type { Unit } from '@/shell/filters'
import { formatTokens, formatUsd, modelLabel } from '@/shell/format'
import { formatRate, rateExplain } from '@/shell/rate'
import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { effortsUsed, KIND_KEYS, sortEfforts, modelsView, rateOf, UNKNOWN_EFFORT, valueOf, type Amount, type Kinds, type ModelRow, type Part } from './models/view'

export function ModelsScreen({ core, filters }: ScreenProps) {
	const { unit } = filters
	const view = useMemo(() => modelsView(core, filters, unit), [core, filters, unit])
	const palette = useMemo(() => modelPalette(core.dims.model), [core])
	const shown = unit === 'usd' ? view.rows.filter((r) => r.priced) : view.rows
	const folded = unit === 'usd' ? view.rows.filter((r) => !r.priced) : []
	const [open, setOpen] = useState(false)
	// One color per effort the ledger knows, whatever the filter, so a level keeps its color when the filter changes.
	const efforts = useMemo(() => effortFills(sortEfforts(core.dims.effort)), [core])
	const used = sortEfforts([...effortsUsed(shown, unit), ...(open ? effortsUsed(folded, 'tokens') : [])])
	return (
		<div className="space-y-4">
			<header className="space-y-1">
				<ScreenTitle>Models</ScreenTitle>
				{view.rows.length > 0 && (
					<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
						{(unit === 'tokens' || view.total.tokens > view.total.unpricedTokens) && <span className="num text-[28px] leading-tight font-semibold tracking-[-0.02em]">{amountText(view.total, unit)}</span>}
						{unit === 'usd' && view.total.unpricedTokens > 0 && <UnpricedMark tokens={view.total.unpricedTokens} className="text-[13px]" />}
						{unit === 'usd' && <BlendedRate total={view.total} />}
						<RoleShares main={view.main} sub={view.sub} other={view.other} unit={unit} className="text-[13px]" separator=" · " />
					</div>
				)}
			</header>
			{valueOf(view.total, unit) > 0 && <KindBar total={view.total} unit={unit} />}
			{view.rows.length === 0 ? (
				<p className="text-sm text-muted-foreground">Nothing in this filter.</p>
			) : (
				<>
					{/* The effort key sits above the bars it names, so a narrow segment that drops its label is read at a glance. */}
					<div className="num -mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
						<span className="font-medium text-foreground">Effort</span>
						<Legend items={used.flatMap((e) => efforts.get(e) ?? [])} />
						<EffortCoverage known={view.effortKnown} requests={view.requests} />
					</div>
					{shown.length > 0 && <ModelTable rows={shown} efforts={efforts} unit={unit} palette={palette} total={view.total} />}
					{folded.length > 0 && <NoPrice rows={folded} efforts={efforts} open={open} onOpen={setOpen} palette={palette} />}
				</>
			)}
		</div>
	)
}

const KIND_LABEL: Readonly<Record<keyof Kinds, string>> = { cacheRead: 'Cache read', cacheWrite: 'Cache write', uncached: 'Uncached input', output: 'Output' }
/** The same neutral step per kind as the token kinds on Plan. */
const KIND_FILL: Readonly<Record<keyof Kinds, (typeof NEUTRAL)[number]>> = { uncached: NEUTRAL[0]!, output: NEUTRAL[1]!, cacheRead: NEUTRAL[2]!, cacheWrite: NEUTRAL[3]! }

const amountText = (a: Amount, unit: Unit): string => (unit === 'usd' ? formatUsd(a.usd) : formatTokens(a.tokens))
/** The row's share of the table's total, "<1%" when it exists but rounds to 0; empty with no total to share. */
const rowShare = (amount: Amount, total: Amount | null, unit: Unit): string | null => {
	const whole = total === null ? 0 : valueOf(total, unit)
	return whole > 0 ? shareText(valueOf(amount, unit) / whole) : null
}
const OTHER_ROLES = 'Auto-review and automation threads: neither the main agent nor a subagent.'

/**
 * Efforts in order, lightest to darkest: a sequential ramp between the lightest and darkest neutral steps, so more
 * effort reads darker in every row. Unknown is a ring, outside the ramp.
 */
function effortFills(efforts: readonly string[]): ReadonlyMap<string, Series> {
	const known = efforts.filter((e) => e !== UNKNOWN_EFFORT)
	const fills = new Map<string, Series>()
	known.forEach((e, i) => {
		const dark = known.length === 1 ? 0.6 : 0.15 + (0.85 * i) / (known.length - 1)
		const pct = Math.round(dark * 100)
		fills.set(e, { key: e, label: e, color: `color-mix(in oklab, var(--chart-n1) ${pct}%, var(--chart-n5))`, ink: dark >= 0.5 ? 'var(--background)' : 'var(--foreground)' })
	})
	if (efforts.includes(UNKNOWN_EFFORT)) fills.set(UNKNOWN_EFFORT, { key: UNKNOWN_EFFORT, label: 'unknown effort', color: 'var(--chart-n3)', ring: true })
	return fills
}

/** A part split by effort, each effort as wide as its share: efforts it never used are not drawn. */
function EffortBar({ part, efforts, unit, height }: { part: Part; efforts: ReadonlyMap<string, Series>; unit: Unit; height: number }) {
	const parts: Segment[] = []
	for (const [e, fill] of efforts) {
		const a = part.byEffort.get(e)
		if (a !== undefined && valueOf(a, unit) > 0) parts.push({ ...fill, value: valueOf(a, unit), text: amountText(a, unit) })
	}
	if (parts.length === 0) return null
	return <SegmentedBar label="By effort" height={height} parts={parts} />
}

interface TableProps {
	readonly rows: readonly ModelRow[]
	readonly efforts: ReadonlyMap<string, Series>
	readonly unit: Unit
	readonly palette: ModelPalette
	/** The table's total in `unit`, the denominator of each row's share. Null where there is none to share: the unpriced fold. */
	readonly total: Amount | null
}

/** Wide, one table row per model and its effort bar. Narrow, a block per model. Both in the global unit only. */
function ModelTable({ rows, efforts, unit, palette, total }: TableProps) {
	const rate = unit === 'usd' && total !== null
	return (
		<>
			<table aria-label={unit === 'usd' ? 'Dollars by model and effort' : 'Tokens by model and effort'} className="hidden w-full border-collapse min-[900px]:table">
				<thead>
					<tr className="text-xs text-muted-foreground [&>th]:border-b [&>th]:pb-1.5 [&>th]:font-normal">
						<th scope="col" className="w-[150px] text-left">Model</th>
						<th scope="col" className="w-[88px] text-right">{unit === 'usd' ? 'Dollars' : 'Tokens'}</th>
						<th scope="col" className="w-[56px] pl-2 text-right">{total !== null && 'Share'}</th>
						{rate && <th scope="col" className="w-[72px] pl-2 text-right whitespace-nowrap">$ / 1M</th>}
						<th scope="col" className="w-[200px] pl-4 text-left whitespace-nowrap">Main · subagents</th>
						<th scope="col" className="pl-4 text-left">Effort</th>
					</tr>
				</thead>
				{rows.map((r) => (
					<tbody key={r.model} className="[&:not(:last-of-type)>tr:last-child>*]:border-b [&>tr:first-child>*]:pt-2 [&>tr:last-child>*]:pb-2">
						<tr>
							<th scope="row" className="pr-2 text-left align-middle font-normal">
								<ModelName model={r.model} palette={palette} />
							</th>
							<td className="num text-right align-middle text-[15px] font-semibold whitespace-nowrap">
								<RowAmount amount={r.all.total} unit={unit} />
							</td>
							<td className="num pl-2 text-right align-middle text-[13px] text-muted-foreground">{rowShare(r.all.total, total, unit)}</td>
							{rate && <td className="num pl-2 text-right align-middle text-[13px]">{r.priced && <RateText amount={r.all.total} />}</td>}
							<td className="pl-4 align-middle text-[13px] whitespace-nowrap">{!r.split && <RoleShares main={r.main.total} sub={r.sub.total} other={r.other.total} unit={unit} separator=" · " />}</td>
							<td className="pl-4 align-middle">
								<EffortBar part={r.all} efforts={efforts} unit={unit} height={20} />
							</td>
						</tr>
						{r.split &&
							(['main', 'sub'] as const).map((role) => (
								<tr key={role} className="text-xs text-muted-foreground">
									<th scope="row" className="pt-1 pl-[18px] text-left font-normal">
										{ROLE_LABEL[role]}
									</th>
									<td className="num pt-1 text-right">
										<RowAmount amount={r[role].total} unit={unit} />
									</td>
									<td colSpan={rate ? 3 : 2} />
									<td className="pt-1 pl-4">
										<EffortBar part={r[role]} efforts={efforts} unit={unit} height={16} />
									</td>
								</tr>
							))}
					</tbody>
				))}
			</table>
			<div className="min-[900px]:hidden">
				{rows.map((r) => (
					<section key={r.model} className="space-y-1.5 border-t py-2.5 first:border-t-0 first:pt-0" aria-label={modelLabel(r.model)}>
						<div className="flex items-baseline justify-between gap-3">
							<ModelName model={r.model} palette={palette} />
							<span className="num text-[15px] font-semibold whitespace-nowrap">
								<RowAmount amount={r.all.total} unit={unit} />
								{rowShare(r.all.total, total, unit) !== null && <span className="ml-2 text-[13px] font-normal text-muted-foreground">{rowShare(r.all.total, total, unit)}</span>}
							</span>
						</div>
						<EffortBar part={r.all} efforts={efforts} unit={unit} height={20} />
						<div className="num flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
							{r.split ? <span /> : <RoleShares main={r.main.total} sub={r.sub.total} other={r.other.total} unit={unit} separator=" · " />}
							{rate && r.priced && (
								<span>
									<RateText amount={r.all.total} /> / 1M
								</span>
							)}
						</div>
						{r.split &&
							(['main', 'sub'] as const).map((role) => (
								<div key={role} className="space-y-0.5 text-xs text-muted-foreground">
									<div className="flex justify-between gap-2">
										<span>{ROLE_LABEL[role]}</span>
										<span className="num">
											<RowAmount amount={r[role].total} unit={unit} />
										</span>
									</div>
									<EffortBar part={r[role]} efforts={efforts} unit={unit} height={16} />
								</div>
							))}
					</section>
				))}
			</div>
		</>
	)
}

const ROLE_LABEL = { main: 'Main agent', sub: 'Subagents' } as const

function ModelName({ model, palette }: { model: string; palette: ModelPalette }) {
	return (
		<span className="inline-flex max-w-[150px] min-w-0 items-center gap-2 text-[14px] font-medium" title={model}>
			<Swatch color={palette.color(model)} ring={palette.ring(model)} />
			<span className="truncate">{modelLabel(model)}</span>
		</span>
	)
}

/** The row's dollars, with its unpriced tokens marked when some of the model has no price. */
function RowAmount({ amount, unit }: { amount: Amount; unit: Unit }) {
	if (unit === 'tokens' || amount.unpricedTokens === 0) return amountText(amount, unit)
	return (
		<span className="inline-flex flex-col items-end">
			{amount.tokens > amount.unpricedTokens && formatUsd(amount.usd)}
			<UnpricedMark tokens={amount.unpricedTokens} className="text-xs font-normal" />
		</span>
	)
}

/** "main 41% · subagents 59%": the roles that spent, with "other" (auto-review, automation) named in a tooltip. */
function RoleShares({ main, sub, other, unit, className, separator }: { main: Amount; sub: Amount; other: Amount; unit: Unit; className?: string; separator: string }) {
	const total = valueOf(main, unit) + valueOf(sub, unit) + valueOf(other, unit)
	if (total <= 0) return null
	const parts = (
		[
			['main', main],
			['other', other],
			['subagents', sub],
		] as const
	)
		.filter(([, a]) => valueOf(a, unit) > 0)
		.map(([label, a]) => (
			<span key={label} className={cn('inline-flex items-center gap-0.5 whitespace-nowrap', label === 'other' && 'cursor-help')} title={label === 'other' ? OTHER_ROLES : undefined} tabIndex={label === 'other' ? 0 : undefined}>
				{label} {shareText(valueOf(a, unit) / total)}
				{label === 'other' && (
					<>
						<InfoIcon aria-hidden className="size-3" />
						<span className="sr-only">: {OTHER_ROLES}</span>
					</>
				)}
			</span>
		))
	return <span className={cn('num text-muted-foreground', className)}>{parts.flatMap((p, i) => (i === 0 ? [p] : [separator, p]))}</span>
}

function UnpricedMark({ tokens, className }: { tokens: number; className?: string }) {
	return (
		<Basis kind="noPrice" explain="These tokens have no price, so they are not in the dollars." className={cn('num text-muted-foreground', className)}>
			{formatTokens(tokens)}
		</Basis>
	)
}

/** The blended rate of the header: the same figure and popover as Usage on Plan, over the same filters. */
function BlendedRate({ total }: { total: Amount }) {
	const rate = rateOf(total)
	if (rate === null) return null
	return (
		<span className="num text-[13px] text-muted-foreground">
			<Basis kind={total.partial ? 'estimated' : 'exact'} explain={rateExplain(total.partial)}>
				<b className="font-semibold text-foreground">{formatRate(rate)}</b> / 1M tokens
			</Basis>
		</span>
	)
}

/** The total split by token kind in the global unit. A unit change animates the split (the bar's own transition). */
function KindBar({ total, unit }: { total: Amount; unit: Unit }) {
	const kinds = unit === 'usd' ? total.usdByKind : total.byKind
	const whole = KIND_KEYS.reduce((s, key) => s + kinds[key], 0)
	const text = (v: number) => (unit === 'usd' ? formatUsd(v) : formatTokens(v))
	const parts: Segment[] = KIND_KEYS.map((key) => ({ key, label: KIND_LABEL[key], ...KIND_FILL[key], value: kinds[key], text: text(kinds[key]) }))
	return (
		<section className="space-y-1.5">
			<SegmentedBar label={unit === 'usd' ? 'Dollars by kind' : 'Tokens by kind'} height={22} parts={parts} />
			<Legend items={KIND_KEYS.map((key) => ({ key, label: KIND_LABEL[key], color: KIND_FILL[key].color }))} values={Object.fromEntries(KIND_KEYS.map((key) => [key, whole > 0 ? shareText(kinds[key] / whole) : '–']))} />
		</section>
	)
}

function RateText({ amount }: { amount: Amount }) {
	const rate = rateOf(amount)
	if (rate === null) return <span aria-label="no price">–</span>
	const text = `${amount.partial ? '~' : ''}${formatRate(rate)}`
	return amount.partial ? (
		<Basis kind="estimated" explain={rateExplain(true)}>
			{text}
		</Basis>
	) : (
		<>{text}</>
	)
}

/** Models with no price, folded in `$`. Opened, they show in tokens. */
function NoPrice({ rows, efforts, open, onOpen, palette }: { rows: readonly ModelRow[]; efforts: ReadonlyMap<string, Series>; open: boolean; onOpen: (open: boolean) => void; palette: ModelPalette }) {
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
			{open && <ModelTable rows={rows} efforts={efforts} unit="tokens" palette={palette} total={null} />}
		</div>
	)
}

function EffortCoverage({ known, requests }: { known: number; requests: number }) {
	if (requests <= 0) return null
	const share = known / requests
	if (share >= 1) return null
	const pct = share >= 0.999 ? '>99.9' : (Math.floor(share * 1000) / 10).toFixed(1)
	return <span>Effort recorded on {pct}% of requests</span>
}
