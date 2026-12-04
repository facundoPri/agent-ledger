import { ChevronRightIcon, InfoIcon } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { Legend, shareText, Swatch } from '@/charts/base'
import { modelPalette, NEUTRAL, type ModelPalette } from '@/charts/palette'
import { SegmentedBar, type Segment } from '@/charts/segmented-bar'
import { cn } from '@/lib/utils'
import { Basis } from '@/shell/basis'
import type { Unit } from '@/shell/filters'
import { formatTokens, formatUsd, modelLabel } from '@/shell/format'
import { formatRate, rateExplain } from '@/shell/rate'
import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { SHADE_MIX, shadeAt, shadeOf } from './models/shade'
import { effortColumns, KIND_KEYS, modelsView, pricedTokensOf, rateOf, UNKNOWN_EFFORT, valueOf, type Amount, type Kinds, type ModelRow, type Part } from './models/view'

export function ModelsScreen({ core, filters }: ScreenProps) {
	const { unit } = filters
	const view = useMemo(() => modelsView(core, filters, unit), [core, filters, unit])
	const palette = useMemo(() => modelPalette(core.dims.model), [core])
	const shown = unit === 'usd' ? view.rows.filter((r) => r.priced) : view.rows
	const folded = unit === 'usd' ? view.rows.filter((r) => !r.priced) : []
	const [open, setOpen] = useState(false)
	// The folded table, once open, shares the columns so both line up.
	const efforts = effortColumns(open ? view.rows : shown)
	return (
		<div className="space-y-4">
			<header className="space-y-1">
				<ScreenTitle>Models</ScreenTitle>
				{view.rows.length > 0 && (
					<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
						{(unit === 'tokens' || view.total.tokens > view.total.unpricedTokens) && <span className="num text-[28px] leading-tight font-semibold tracking-[-0.02em]">{amountText(view.total, unit)}</span>}
						{unit === 'usd' && view.total.unpricedTokens > 0 && <UnpricedMark tokens={view.total.unpricedTokens} className="text-[13px]" />}
						<BlendedRate total={view.total} />
						<RoleShares main={view.main} sub={view.sub} other={view.other} unit={unit} className="text-[13px]" separator=" · " amounts />
					</div>
				)}
			</header>
			{pricedTokensOf(view.total) > 0 && view.total.usd > 0 && <KindBars total={view.total} />}
			{view.rows.length === 0 ? (
				<p className="text-sm text-muted-foreground">Nothing in this filter.</p>
			) : (
				<>
					{shown.length > 0 && <ModelTable rows={shown} efforts={efforts} unit={unit} palette={palette} total={view.total} />}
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

const KIND_LABEL: Readonly<Record<keyof Kinds, string>> = { cacheRead: 'Cache read', cacheWrite: 'Cache write', uncached: 'Uncached input', output: 'Output' }
/** The same neutral step per kind as the token kinds on Plan. */
const KIND_FILL: Readonly<Record<keyof Kinds, (typeof NEUTRAL)[number]>> = { uncached: NEUTRAL[0]!, output: NEUTRAL[1]!, cacheRead: NEUTRAL[2]!, cacheWrite: NEUTRAL[3]! }
const PAIR_EXPLAIN =
	"Each model's share of the priced tokens (tok) against its share of the dollars ($), on one scale for every model. A dollars bar longer than the tokens bar means the model costs more per token than the blended rate and pulls it up. A shorter one pulls it down. Models with no price are in neither."

const amountText = (a: Amount, unit: Unit): string => (unit === 'usd' ? formatUsd(a.usd) : formatTokens(a.tokens))
/** Inside a cell the unit is the column's: "12.3K", not "12.3K tok". */
const cellText = (a: Amount, unit: Unit): string => (unit === 'usd' ? formatUsd(a.usd) : formatTokens(a.tokens).replace(/ tok$/, ''))
/** Narrow cells hold about 40 px: "$1.5K" instead of "$1,536". */
const compactUsd = (usd: number): string => (usd >= 999_500 ? `$${(usd / 1e6).toFixed(1)}M` : usd >= 1000 ? `$${(usd / 1000).toFixed(usd >= 9950 ? 0 : 1)}K` : formatUsd(usd))
/** The row's share of the table's total, "<1%" when it exists but rounds to 0; empty with no total to share. */
const rowShare = (amount: Amount, total: Amount | null, unit: Unit): string | null => {
	const whole = total === null ? 0 : valueOf(total, unit)
	return whole > 0 ? shareText(valueOf(amount, unit) / whole) : null
}
const effortLabel = (e: string, narrow: boolean): string => (e === UNKNOWN_EFFORT ? (narrow ? '?' : 'unknown') : e)
const ROLE_LABEL = { main: 'Main agent', sub: 'Subagents' } as const
const OTHER_ROLES = 'Auto-review and automation threads: neither the main agent nor a subagent.'

interface TableProps {
	readonly rows: readonly ModelRow[]
	readonly efforts: readonly string[]
	readonly unit: Unit
	readonly palette: ModelPalette
	/** The table's total in `unit`, the denominator of each row's share. Null where there is none to share: the unpriced fold. */
	readonly total: Amount | null
	/** Every filled cell on the lightest step: the fold has no dollars, and shade means dollars. */
	readonly flat?: boolean
}

/** One scale for every cell of a table, sub-rows included, so the costliest cell stands out across models. */
function cellMax(rows: readonly ModelRow[], unit: Unit): number {
	let max = 0
	for (const r of rows) for (const p of [r.all, r.main, r.sub]) for (const a of p.byEffort.values()) max = Math.max(max, valueOf(a, unit))
	return max
}

/** Name, amount and role bar at their widest, and an effort cell's widest: past them the table stops growing. */
const NAME_PX = 140
const AMOUNT_PX = 84
/** "<1%" and "100%" in the column of a model's share of the total. */
const SHARE_PX = 72
/** "$1,234.56" at its widest, as "$ / 1M". */
const RATE_PX = 66
/** "tok" and "$" labels, a bar, and "100%". */
const PAIR_PX = 134
/** "88% tok" over "31% $". */
const CACHE_PX = 74
/** "main 89% other <1% subagents 11%" wraps to two lines under the bar. */
const BAR_PX = 164
const TABLE_FIXED_PX = NAME_PX + AMOUNT_PX + SHARE_PX + RATE_PX + PAIR_PX + CACHE_PX + BAR_PX
const EFFORT_MAX_PX = 150

/** Wide, a table with one effort column each. Narrow, a block per model with its effort strip. */
function ModelTable({ rows, efforts, unit, palette, total, flat = false }: TableProps) {
	const max = cellMax(rows, unit)
	const scale = { efforts, max: flat ? Infinity : max, unit }
	// The fold has no price, so no rate and no shares of dollars: its columns stay, empty, so both tables line up.
	const mixes = new Map(rows.map((r) => [r.model, mixOf(r.all.total, total ?? r.all.total)]))
	const pairScale = total === null ? 0 : pairMax(rows.filter((r) => r.priced).map((r) => mixes.get(r.model)!))
	return (
		<>
			<table aria-label={unit === 'usd' ? 'Dollars by model and effort' : 'Tokens by model and effort'} className="hidden w-full table-fixed border-collapse min-[1100px]:table" style={{ maxWidth: TABLE_FIXED_PX + efforts.length * EFFORT_MAX_PX }}>
				<colgroup>
					<col style={{ width: NAME_PX }} />
					<col style={{ width: AMOUNT_PX }} />
					<col style={{ width: SHARE_PX }} />
					<col style={{ width: RATE_PX }} />
					<col style={{ width: PAIR_PX }} />
					<col style={{ width: CACHE_PX }} />
					<col style={{ width: BAR_PX }} />
					{efforts.map((e) => (
						<col key={e} />
					))}
				</colgroup>
				<thead>
					<tr className="text-xs text-muted-foreground [&>th]:border-b">
						<th scope="col" className="pb-1.5 text-left font-normal">Model</th>
						<th scope="col" className="pb-1.5 text-right font-normal">{unit === 'usd' ? 'Dollars' : 'Tokens'}</th>
						<th scope="col" className="pb-1.5 pl-2 text-right font-normal whitespace-nowrap">{total !== null && '% of total'}</th>
						<th scope="col" className="pb-1.5 pl-2 text-right font-normal whitespace-nowrap">{total !== null && '$ / 1M'}</th>
						<th scope="col" className="pb-1.5 pl-3 text-left font-normal whitespace-nowrap">
							{total !== null && (
								<Basis kind="term" explain={PAIR_EXPLAIN}>
									Tokens vs dollars
								</Basis>
							)}
						</th>
						<th scope="col" className="pb-1.5 pl-2 text-right font-normal whitespace-nowrap">Cache read</th>
						<th scope="col" className="pr-2 pb-1.5 pl-3 text-left font-normal">Main vs subagents</th>
						{efforts.map((e) => (
							<th key={e} scope="col" className="px-0.5 pb-1.5 text-center font-normal">
								{effortLabel(e, false)}
							</th>
						))}
					</tr>
				</thead>
				{rows.map((r) => (
					<tbody key={r.model} className="[&:not(:last-of-type)>tr:last-child>*]:border-b [&>tr:first-child>*]:pt-2.5 [&>tr:last-child>*]:pb-2.5">
						<tr>
							<th scope="row" className="truncate pr-2 text-left align-middle font-normal">
								<ModelName model={r.model} palette={palette} />
							</th>
							<td className="num text-right align-middle text-[15px] font-semibold">
								<RowAmount amount={r.all.total} unit={unit} />
							</td>
							<td className="num pl-2 text-right align-middle text-[13px] text-muted-foreground">{rowShare(r.all.total, total, unit)}</td>
							<td className="num pl-2 text-right align-middle text-[13px]">{total !== null && <RateText mix={mixes.get(r.model)!} />}</td>
							<td className="pl-3 align-middle">{total !== null && r.priced && <PairBar mix={mixes.get(r.model)!} max={pairScale} />}</td>
							<td className="pl-2 text-right align-middle text-[13px]">
								<CacheShares mix={mixes.get(r.model)!} className="items-end" />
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
									<th scope="row" className="pt-1 pl-[18px] text-left font-normal">
										{ROLE_LABEL[role]}
									</th>
									<td className="num pt-1 text-right">
										<RowAmount amount={r[role].total} unit={unit} />
									</td>
									<td colSpan={5} />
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
			<div className="min-[1100px]:hidden">
				{total !== null && (
					<p className="pb-2 text-xs text-muted-foreground">
						<Basis kind="term" explain={PAIR_EXPLAIN}>
							How to read the tok and $ bars
						</Basis>
					</p>
				)}
				{rows.map((r) => (
					<section key={r.model} className="space-y-2 border-t py-3 first:border-t-0 first:pt-0" aria-label={modelLabel(r.model)}>
						<div className="flex items-baseline justify-between gap-3">
							<ModelName model={r.model} palette={palette} />
							<span className="num text-[15px] font-semibold">
								<RowAmount amount={r.all.total} unit={unit} />
								<NarrowShare share={rowShare(r.all.total, total, unit)} />
							</span>
						</div>
						<div className="num flex flex-wrap items-baseline justify-between gap-x-3 text-[13px]">
							{total !== null && (
								<span>
									<RateText mix={mixes.get(r.model)!} />
									{mixes.get(r.model)!.rate !== null && <span className="text-muted-foreground"> / 1M tokens</span>}
								</span>
							)}
							<NarrowCache mix={mixes.get(r.model)!} />
						</div>
						{total !== null && r.priced && <PairBar mix={mixes.get(r.model)!} max={pairScale} />}
						<RoleBar row={r} unit={unit} />
						<Strip efforts={efforts}>
							{efforts.map((e) => (
								<span key={e} className="truncate text-center text-xs text-muted-foreground" title={e}>
									<span aria-hidden>{effortLabel(e, true)}</span>
									<span className="sr-only">{e}</span>
								</span>
							))}
							{efforts.map((e) => (
								<EffortCell key={e} part={r.all} effort={e} narrow {...scale} />
							))}
						</Strip>
						{r.split &&
							(['main', 'sub'] as const).map((role) => (
								<div key={role} className="space-y-1">
									<div className="flex justify-between text-[13px] text-muted-foreground">
										<span>{ROLE_LABEL[role]}</span>
										<span className="num">
											<RowAmount amount={r[role].total} unit={unit} />
										</span>
									</div>
									<Strip efforts={efforts}>
										{efforts.map((e) => (
											<EffortCell key={e} part={r[role]} effort={e} compact narrow {...scale} />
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

/** "58% of total": named, because the effort cells under it show shares of the row. */
function NarrowShare({ share }: { share: string | null }) {
	return share === null ? null : <span className="ml-2 text-[13px] font-normal whitespace-nowrap text-muted-foreground">{share} of total</span>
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

function RoleBar({ row, unit }: { row: ModelRow; unit: Unit }) {
	const parts = [
		{ key: 'main', label: 'Main agent', amount: row.main.total, ...NEUTRAL[0]! },
		{ key: 'other', label: 'Other roles', amount: row.other.total, ...NEUTRAL[2]! },
		{ key: 'sub', label: 'Subagents', amount: row.sub.total, ...NEUTRAL[3]! },
	].map(({ amount, ...p }) => ({ ...p, value: valueOf(amount, unit), text: cellText(amount, unit) }))
	if (parts.every((p) => p.value <= 0)) return null
	return (
		<div className="space-y-1">
			<SegmentedBar label="Main agent, subagents and other roles" parts={parts} />
			<RoleShares main={row.main.total} sub={row.sub.total} other={row.other.total} unit={unit} className="flex flex-wrap justify-between gap-x-2 text-xs" />
		</div>
	)
}

/** "main 41% · subagents 59%", with `amounts` "main $1,854 41% · …": the roles that spent, with "other" (auto-review, automation) named in a tooltip. */
function RoleShares({ main, sub, other, unit, className, separator, amounts = false }: { main: Amount; sub: Amount; other: Amount; unit: Unit; className?: string; separator?: string; amounts?: boolean }) {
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
				{label} {amounts && `${cellText(a, unit)} `}
				{shareText(valueOf(a, unit) / total)}
				{label === 'other' && (
					<>
						<InfoIcon aria-hidden className="size-3" />
						<span className="sr-only">: {OTHER_ROLES}</span>
					</>
				)}
			</span>
		))
	return <span className={cn('num text-muted-foreground', className)}>{separator === undefined ? parts : parts.flatMap((p, i) => (i === 0 ? [p] : [separator, p]))}</span>
}

function UnpricedMark({ tokens, className }: { tokens: number; className?: string }) {
	return (
		<Basis kind="noPrice" explain="These tokens have no price, so they are not in the dollars." className={cn('num text-muted-foreground', className)}>
			{formatTokens(tokens)}
		</Basis>
	)
}

interface CellProps {
	readonly part: Part
	readonly effort: string
	readonly unit: Unit
	readonly max: number
	/** A sub-row: 20 px, the share only. */
	readonly compact?: boolean
	/** The narrow strip: dollars in thousands. */
	readonly narrow?: boolean
}

/** The effort's share of the row and its amount, shaded by the amount on the table's one scale. */
function EffortCell({ part, effort, unit, max, compact = false, narrow = false }: CellProps) {
	const amount = part.byEffort.get(effort)
	const value = amount === undefined ? 0 : valueOf(amount, unit)
	const rowValue = valueOf(part.total, unit)
	const shade = shadeOf(value, max)
	const box = cn('flex min-w-0 flex-col items-center justify-center overflow-hidden rounded-md px-0.5 whitespace-nowrap', compact ? 'h-5' : 'h-[42px]')
	if (amount !== undefined && unit === 'usd' && amount.usd === 0 && amount.unpricedTokens > 0)
		return (
			<div className={cn(box, 'num leading-tight text-muted-foreground', compact && 'flex-row gap-0.5')} style={{ background: 'var(--chart-track)' }}>
				<span className={compact ? 'text-xs' : 'text-[13px]'}>
					<span aria-hidden className="mr-1 inline-block size-2 rounded-full border border-dotted border-current" />
					<span className={compact || narrow ? 'sr-only' : undefined}>no price</span>
				</span>
				<span className="text-xs">{formatTokens(amount.unpricedTokens).replace(/ tok$/, compact || narrow ? '' : ' tok')}</span>
			</div>
		)
	if (amount === undefined || shade === null || rowValue <= 0) return <div className={box} style={{ background: 'var(--chart-track)' }} />
	return (
		<div className={cn(box, 'num leading-tight')} data-step={shade.step} style={{ background: shade.background, color: shade.ink }}>
			<span className={cn('font-medium', compact ? 'text-xs' : 'text-[13px]')}>{shareText(value / rowValue)}</span>
			{!compact && <span className="text-xs">{unit === 'usd' && narrow ? compactUsd(amount.usd) : cellText(amount, unit)}</span>}
		</div>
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

/** Priced tokens and dollars split by kind, each as a whole: what the cache is worth is the gap between the two bars. */
function KindBars({ total }: { total: Amount }) {
	const sum = (k: Kinds) => KIND_KEYS.reduce((s, key) => s + k[key], 0)
	const tokens = sum(total.pricedByKind)
	const dollars = sum(total.usdByKind)
	const parts = (k: Kinds, text: (v: number) => string): Segment[] => KIND_KEYS.map((key) => ({ key, label: KIND_LABEL[key], ...KIND_FILL[key], value: k[key], text: text(k[key]) }))
	const legend = KIND_KEYS.map((key) => ({ key, label: KIND_LABEL[key], color: KIND_FILL[key].color }))
	const values = Object.fromEntries(KIND_KEYS.map((key) => [key, `${shareText(total.pricedByKind[key] / tokens)} of tokens · ${shareText(total.usdByKind[key] / dollars)} of dollars`]))
	return (
		<section aria-label="Tokens and dollars by kind" className="space-y-2">
			<div className="grid grid-cols-[3.25rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5">
				<span className="text-xs text-muted-foreground">
					{total.unpricedTokens > 0 ? (
						<Basis kind="estimated" explain={`Priced tokens only: ${formatTokens(total.unpricedTokens)} of models with no price are left out, as they are from the rate.`}>
							Tokens
						</Basis>
					) : (
						'Tokens'
					)}
				</span>
				<SegmentedBar label="Priced tokens by kind" height={24} parts={parts(total.pricedByKind, formatTokens)} />
				<span className="text-xs text-muted-foreground">Dollars</span>
				<SegmentedBar label="Dollars by kind" height={24} parts={parts(total.usdByKind, formatUsd)} />
			</div>
			<Legend items={legend} values={values} />
		</section>
	)
}

/** What one model brings to the blended rate: its rate, and its share of the priced tokens and of the dollars. */
interface Mix {
	readonly rate: number | null
	readonly partial: boolean
	readonly tokens: number
	readonly dollars: number
	/** Cache read as a share of the model's tokens, and of its dollars (null without a price). */
	readonly cacheTokens: number | null
	readonly cacheDollars: number | null
}

function mixOf(a: Amount, whole: Amount): Mix {
	const wholePriced = pricedTokensOf(whole)
	return {
		rate: rateOf(a),
		partial: a.partial,
		tokens: wholePriced > 0 ? pricedTokensOf(a) / wholePriced : 0,
		dollars: whole.usd > 0 ? a.usd / whole.usd : 0,
		cacheTokens: a.tokens > 0 ? a.byKind.cacheRead / a.tokens : null,
		cacheDollars: a.usd > 0 ? a.usdByKind.cacheRead / a.usd : null,
	}
}

/** The longest bar of the table, so the shares of every model share one scale. */
const pairMax = (mixes: readonly Mix[]): number => Math.max(0, ...mixes.flatMap((m) => [m.tokens, m.dollars]))

function RateText({ mix }: { mix: Mix }) {
	if (mix.rate === null) return <span aria-label="no price">–</span>
	const text = `${mix.partial ? '~' : ''}${formatRate(mix.rate)}`
	return mix.partial ? (
		<Basis kind="estimated" explain={rateExplain(true)}>
			{text}
		</Basis>
	) : (
		<>{text}</>
	)
}

/** Share of tokens above share of dollars, one scale for every row. */
function PairBar({ mix, max }: { mix: Mix; max: number }) {
	const lines = [
		{ label: 'tok', share: mix.tokens, color: NEUTRAL[3]!.color },
		{ label: '$', share: mix.dollars, color: NEUTRAL[0]!.color },
	]
	return (
		<div role="img" aria-label={`Share of tokens ${shareText(mix.tokens)}, share of dollars ${shareText(mix.dollars)}`} className="num space-y-1">
			{lines.map((l) => (
				<div key={l.label} aria-hidden className="flex items-center gap-1.5 text-xs leading-none">
					<span className="w-[18px] text-muted-foreground">{l.label}</span>
					<span className="h-2 min-w-0 flex-1 rounded-full" style={{ background: 'var(--chart-track)' }}>
						<span className="block h-full rounded-full" style={{ width: `${max > 0 ? (l.share / max) * 100 : 0}%`, minWidth: l.share > 0 ? 3 : 0, background: l.color }} />
					</span>
					<span className="w-[30px] text-right">{shareText(l.share)}</span>
				</div>
			))}
		</div>
	)
}

/** "88% tok" over "31% $": cache read's part of the model's tokens and of its dollars. */
function CacheShares({ mix, className }: { mix: Mix; className?: string }) {
	if (mix.cacheTokens === null) return null
	return (
		<span className={cn('num flex flex-col leading-tight', className)}>
			<span>
				{shareText(mix.cacheTokens)} <span className="text-muted-foreground">tok</span>
			</span>
			{mix.cacheDollars !== null && (
				<span>
					{shareText(mix.cacheDollars)} <span className="text-muted-foreground">$</span>
				</span>
			)}
		</span>
	)
}

/** "cache read 88% of tokens · 31% of dollars", named in full because the narrow block has no column heads. */
function NarrowCache({ mix }: { mix: Mix }) {
	if (mix.cacheTokens === null) return null
	return (
		<span className="text-muted-foreground">
			cache read {shareText(mix.cacheTokens)} of tokens{mix.cacheDollars !== null && ` · ${shareText(mix.cacheDollars)} of dollars`}
		</span>
	)
}

/** Models with no price, folded in `$`. Opened, they split by tokens, unshaded. */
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
			{open && <ModelTable rows={rows} efforts={efforts} unit="tokens" palette={palette} total={null} flat />}
		</div>
	)
}

function ShadeKey({ unit }: { unit: Unit }) {
	return (
		<span className="inline-flex items-center gap-1">
			<span>shade = {unit === 'usd' ? 'dollars' : 'tokens'}</span>
			<span className="ml-1">less</span>
			<span aria-hidden className="inline-flex gap-0.5">
				{SHADE_MIX.map((m, step) => (
					<i key={m} className="block h-2.5 w-3 rounded-[2px]" style={{ background: shadeAt(step).background }} />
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
			Effort recorded on {pct}% of requests
			{share < 1 && <span>, the rest under unknown</span>}
		</span>
	)
}
