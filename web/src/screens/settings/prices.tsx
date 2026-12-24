import { RotateCcwIcon } from 'lucide-react'
import { Fragment, useState, type CSSProperties, type ReactNode } from 'react'
import type { PriceTier } from '../../../../src/engine/cost.ts'
import type { CorePart } from '../../../../src/engine/snapshot.ts'
import type { PriceEdit } from '../../../../src/plugin/protocol.ts'
import { modelPalette, type ModelPalette } from '@/charts/palette'
import { cn } from '@/lib/utils'
import { Basis } from '@/shell/basis'
import { isoDay, type IsoDay } from '@/shell/filters'
import { formatTokens, formatUsd } from '@/shell/format'
import { harnessColor, type ResolvedFilters, type ShellSnapshot } from '@/shell/snapshot'
import {
	buildRows,
	daysBetween,
	formatDay,
	formatThreshold,
	promoExpired,
	RATE_COLUMNS,
	snapshotPricedWith,
	sourceLabel,
	type HarnessGroup,
	type ModelRow,
	type RateCell,
	type Use,
} from './prices-model'
import { RateCellView } from './rate-cell'
import type { SaveOutcome } from './use-prices'
import type { PricesState } from './use-prices'

const STALE_DAYS = 60

const FILE_WARNINGS: Readonly<Record<string, string>> = {
	overrides_malformed: 'prices.local.json is malformed: edits are off',
	overrides_unreadable: 'prices.local.json cannot be read: edits are off',
}

interface PricesProps {
	readonly prices: Extract<PricesState, { kind: 'ready' }>
	readonly core: CorePart
	readonly filters: ResolvedFilters
	readonly snapshot: ShellSnapshot
	readonly today: IsoDay
	readonly save: (edit: PriceEdit) => Promise<SaveOutcome>
	readonly reset: (model: string) => Promise<SaveOutcome>
}

interface RowContext {
	readonly unit: ResolvedFilters['unit']
	readonly max: number
	/** The snapshot has not been rebuilt with these prices yet: the use column still shows the old dollars. */
	readonly recomputing: boolean
	readonly locked: boolean
	readonly palette: ModelPalette
	readonly today: IsoDay
	readonly save: PricesProps['save']
	readonly reset: PricesProps['reset']
}

export function PricesSection({ prices, core, filters, snapshot, today, save, reset }: PricesProps) {
	const groups = buildRows(prices.rows, core, filters)
	const rows = groups.flatMap((g) => g.rows)
	const unit = filters.unit
	const ctx: RowContext = {
		unit,
		max: Math.max(0, ...rows.map((r) => (unit === 'usd' ? (r.use.usd ?? 0) : r.use.tokens))),
		// Only after a save here, until a snapshot built after it arrives or two minutes pass (`usePrices`).
		recomputing: prices.savedAt !== null && core.builtAt < prices.savedAt && !snapshotPricedWith(core.version, prices.version),
		locked: prices.warnings.some((w) => Object.hasOwn(FILE_WARNINGS, w)),
		palette: modelPalette(core.dims.model),
		today,
		save,
		reset,
	}
	const harnessLabel = (id: string | null) => (id === null ? 'Not in the data' : (snapshot.harnesses.find((h) => h.id === id)?.label ?? id))
	const checkedDay = prices.checkedAt === null ? null : isoDay(new Date(prices.checkedAt))
	// A check compares every table with the public list, so prices are as fresh as the later of the two.
	const freshest = [checkedDay, core.pricesAsOf].filter((day) => day != null).sort().at(-1) ?? null
	const stale = freshest !== null && daysBetween(freshest, today) > STALE_DAYS
	const warning = prices.warnings.find((w) => Object.hasOwn(FILE_WARNINGS, w))

	return (
		<section aria-labelledby="prices-title">
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<h2 id="prices-title" className="text-[13px] font-semibold">
					Prices
				</h2>
				<span className="text-xs text-muted-foreground">USD per 1M tokens{core.pricesAsOf ? `, list prices of ${formatDay(core.pricesAsOf)}` : ''}{checkedDay === null ? '' : `, checked ${formatDay(checkedDay)}`}</span>
				{stale && (
					<Basis kind="estimated" explain="Prices were last confirmed more than 60 days ago. Set a rate here (saved in prices.local.json) or run agent-ledger prices refresh." className="text-xs text-[var(--chart-warn-ink)] dark:text-[var(--chart-warn)]">
						may be out of date
					</Basis>
				)}
				{warning !== undefined && <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-[var(--chart-warn-ink)] dark:text-[var(--chart-warn)]">{FILE_WARNINGS[warning]}</span>}
			</div>
			<WideTable groups={groups} ctx={ctx} harnessLabel={harnessLabel} />
			<NarrowList groups={groups} ctx={ctx} harnessLabel={harnessLabel} />
		</section>
	)
}

function HarnessName({ id, label }: { id: string | null; label: string }) {
	return (
		<span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
			{id !== null && <span aria-hidden className="size-2 rounded-full" style={{ background: harnessColor(id) }} />}
			{label}
		</span>
	)
}

/** The model's color, as on every screen; the row's Cost and Source say when it has no price. */
function ModelDot({ model, palette }: { model: string; palette: ModelPalette }) {
	if (palette.ring(model)) return <span aria-hidden className="size-2.5 shrink-0 rounded-full border-[1.5px] border-[var(--chart-ring)]" />
	return <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ background: palette.color(model) }} />
}

function ModelName({ row, palette }: { row: ModelRow; palette: ModelPalette }) {
	return (
		<span className="flex min-w-0 items-center gap-2">
			<ModelDot model={row.model} palette={palette} />
			<span className="truncate font-medium" title={row.model}>
				{row.model}
			</span>
		</span>
	)
}

const tokensOf = (use: Use) => formatTokens(use.unpricedTokens)

/** Dollars or tokens in the filter, with a bar against the largest row. A missing price is a mark with its tokens. */
function UseValue({ use, ctx }: { use: Use; ctx: RowContext }) {
	const amount = ctx.unit === 'usd' ? (use.usd ?? 0) : use.tokens
	const share = ctx.max > 0 ? amount / ctx.max : 0
	let label: ReactNode
	if (use.tokens === 0) label = <span className="text-xs text-muted-foreground">no use</span>
	else if (ctx.unit === 'tokens') label = formatTokens(use.tokens)
	else if (use.usd === null)
		label = (
			<Basis kind="noPrice" explain="No price for this model in this filter: shown in tokens">
				{formatTokens(use.tokens)}
			</Basis>
		)
	else
		label = (
			<span className="inline-flex flex-wrap justify-end gap-x-1.5">
				<span>{formatUsd(use.usd)}</span>
				{use.unpricedTokens > 0 && (
					<Basis kind="noPrice" explain="Days with requests this table cannot price, in tokens" className="text-muted-foreground">
						{tokensOf(use)}
					</Basis>
				)}
			</span>
		)
	return (
		<span aria-busy={ctx.recomputing || undefined} className={cn('flex min-w-0 flex-col items-end gap-1 transition-opacity duration-150', ctx.recomputing && ctx.unit === 'usd' && 'opacity-50')}>
			<span className="num text-[13px] whitespace-nowrap">{label}</span>
			{share > 0 && (
				<span aria-hidden className="h-1 w-full max-w-24 rounded-full bg-[var(--chart-track)]">
					<span className="block h-full rounded-full bg-[var(--chart-n2)]" style={{ width: `${Math.max(share * 100, 3)}%` } as CSSProperties} />
				</span>
			)}
		</span>
	)
}

function Source({ row, ctx }: { row: ModelRow; ctx: RowContext }) {
	const promo =
		row.promoUntil === null ? null : promoExpired(row.promoUntil, ctx.today) ? (
			<span className="rounded-full bg-muted px-1.5 text-[11px] leading-4 text-[var(--chart-warn-ink)] dark:text-[var(--chart-warn)]">expired promo</span>
		) : (
			<span className="rounded-full bg-muted px-1.5 text-[11px] leading-4 text-muted-foreground">promo until {formatDay(row.promoUntil)}</span>
		)
	const derived = [...row.cells, ...(row.longCells ?? [])].some((c) => c.derived)
	// Some rates set by hand, but the model's requests still use a tier with no price: it stays unpriced.
	const incomplete = row.editedAt !== null && row.use.tokens > 0 && row.use.usd === null
	return (
		<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
			{row.editedAt !== null && (
				<span className="inline-flex items-center gap-1 text-foreground">
					<span aria-hidden className="size-1.5 rounded-full bg-foreground" />
					edited {formatDay(row.editedAt)}
				</span>
			)}
			{incomplete ? (
				<Basis kind="noPrice" explain="Its requests still use a rate with no price: set the empty ones to price it">
					incomplete
				</Basis>
			) : row.source === null ? (
				row.editedAt === null && (
					<Basis kind="noPrice" explain="No table lists this model: tap a rate to price it">
						no price
					</Basis>
				)
			) : (
				<span className="truncate" title={row.source}>
					{sourceLabel(row.source)}, {formatDay(row.asOf!)}
				</span>
			)}
			{derived && (
				<Basis kind="estimated" explain="Rates marked ~ are not listed by the source: derived from the model's input rate">
					estimated
				</Basis>
			)}
			{promo}
		</span>
	)
}

function ResetButton({ row, ctx }: { row: ModelRow; ctx: RowContext }) {
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	if (row.editedAt === null) return null
	return (
		<span className="relative inline-flex">
			{error !== null && (
				<span role="alert" className="absolute top-full right-0 z-10 mt-0.5 rounded-sm bg-background px-1 text-[11px] leading-4 whitespace-nowrap text-[var(--chart-crit)]">
					{error}
				</span>
			)}
			<button
				type="button"
				disabled={busy || ctx.locked}
				onClick={async () => {
					setBusy(true)
					setError(null)
					const outcome = await ctx.reset(row.model)
					setBusy(false)
					if (!outcome.ok) setError(outcome.message)
				}}
				title={row.source === null ? `Remove the prices set for ${row.model}` : `Back to ${sourceLabel(row.source)}`}
				aria-label={`Reset ${row.model} to the table`}
				className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-[background-color,color,scale] duration-100 enabled:hover:bg-muted enabled:hover:text-foreground enabled:active:scale-[0.96] disabled:opacity-50"
			>
				<RotateCcwIcon aria-hidden className="size-3.5" strokeWidth={1.75} />
				Reset
			</button>
		</span>
	)
}

const hasTier = (row: ModelRow, tier: PriceTier) => row.tiers.has(tier)

function Rate({ row, cell, ctx, label }: { row: ModelRow; cell: RateCell; ctx: RowContext; label: string }) {
	if (!hasTier(row, cell.tier)) return <span aria-hidden className="block pr-1.5 text-right text-muted-foreground/60">·</span>
	return (
		<RateCellView
			cell={cell}
			label={`${row.model} ${label}${cell.long ? ` over ${formatThreshold(row.longAbove!)}` : ''}`}
			disabled={ctx.locked}
			onSave={(usdPerMTok) => ctx.save({ model: row.model, tier: cell.tier, long: cell.long, usdPerMTok })}
		/>
	)
}

function WideTable({ groups, ctx, harnessLabel }: { groups: readonly HarnessGroup[]; ctx: RowContext; harnessLabel: (id: string | null) => string }) {
	return (
		<table className="mt-2 hidden w-full table-fixed border-collapse text-[13px] min-[760px]:table">
			<colgroup>
				<col className="w-[23%]" />
				<col className="w-[13%]" />
				{RATE_COLUMNS.map((c) => (
					<col key={c.tier} className="w-[8.5%]" />
				))}
				<col />
				<col className="w-[76px]" />
			</colgroup>
			<thead>
				<tr className="border-b text-xs text-muted-foreground">
					<th scope="col" className="py-1.5 pr-2 text-left font-normal">
						Model
					</th>
					<th scope="col" className="px-2 py-1.5 text-right font-normal">
						{ctx.unit === 'usd' ? 'Cost' : 'Tokens'}
					</th>
					{RATE_COLUMNS.map((c) => (
						<th key={c.tier} scope="col" className="px-1.5 py-1.5 text-right font-normal">
							{c.label}
						</th>
					))}
					<th scope="col" className="py-1.5 pl-4 text-left font-normal">
						Source
					</th>
					<th scope="col" className="py-1.5">
						<span className="sr-only">Reset</span>
					</th>
				</tr>
			</thead>
			{groups.map((group) => (
				<tbody key={group.harness ?? ''}>
					<tr>
						<th colSpan={RATE_COLUMNS.length + 4} scope="colgroup" className="pt-4 pb-1 text-left font-normal">
							<HarnessName id={group.harness} label={harnessLabel(group.harness)} />
						</th>
					</tr>
					{group.rows.map((row) => (
						<Fragment key={row.model}>
							<tr className={cn('align-middle', row.longCells === null && 'border-b border-[var(--chart-hair)]')}>
								<th scope="row" className="py-1.5 pr-2 text-left font-normal">
									<ModelName row={row} palette={ctx.palette} />
								</th>
								<td className="px-2 py-1.5">
									<UseValue use={row.use} ctx={ctx} />
								</td>
								{row.cells.map((cell, i) => (
									<td key={cell.tier} className="px-0.5 py-1">
										<Rate row={row} cell={cell} ctx={ctx} label={RATE_COLUMNS[i]!.label} />
									</td>
								))}
								<td className={cn('pl-4', row.longCells === null ? 'py-1.5' : 'py-2 align-top')} rowSpan={row.longCells === null ? 1 : 2}>
									<Source row={row} ctx={ctx} />
								</td>
								<td className={cn('text-right', row.longCells === null ? 'py-1.5' : 'py-1 align-top')} rowSpan={row.longCells === null ? 1 : 2}>
									<ResetButton row={row} ctx={ctx} />
								</td>
							</tr>
							{row.longCells !== null && (
								<tr className="border-b border-[var(--chart-hair)]">
									<th scope="row" className="py-1 pr-2 pl-[18px] text-left text-xs font-normal text-muted-foreground">
										over {formatThreshold(row.longAbove!)}
									</th>
									<td />
									{row.longCells.map((cell, i) => (
										<td key={cell.tier} className="px-0.5 py-1">
											<Rate row={row} cell={cell} ctx={ctx} label={RATE_COLUMNS[i]!.label} />
										</td>
									))}
								</tr>
							)}
						</Fragment>
					))}
				</tbody>
			))}
		</table>
	)
}

/** Base and long-context rates on one grid, so each tier keeps its column. */
function RateGrid({ row, ctx }: { row: ModelRow; ctx: RowContext }) {
	const columns = RATE_COLUMNS.filter((c) => hasTier(row, c.tier))
	const long = row.longCells
	const lines: { key: string; label: string; cells: readonly RateCell[] }[] = [{ key: 'base', label: '', cells: row.cells }]
	if (long !== null) lines.push({ key: 'long', label: `over ${formatThreshold(row.longAbove!)}`, cells: long })
	return (
		<div className="grid items-end gap-x-1" style={{ gridTemplateColumns: `${long === null ? '' : 'auto '}repeat(${columns.length}, minmax(0, 1fr))` }}>
			{long !== null && <span />}
			{columns.map((c) => (
				<span key={c.tier} aria-hidden title={c.label} className="pr-1.5 text-right text-[11px] leading-4 whitespace-nowrap text-muted-foreground">
					{c.short}
				</span>
			))}
			{lines.map((line) => (
				<Fragment key={line.key}>
					{long !== null && <span className="self-center pr-1 text-[11px] whitespace-nowrap text-muted-foreground">{line.label}</span>}
					{columns.map((c) => (
						<Rate key={c.tier} row={row} cell={line.cells.find((cell) => cell.tier === c.tier)!} ctx={ctx} label={c.label} />
					))}
				</Fragment>
			))}
		</div>
	)
}

function NarrowList({ groups, ctx, harnessLabel }: { groups: readonly HarnessGroup[]; ctx: RowContext; harnessLabel: (id: string | null) => string }) {
	return (
		<div className="mt-1 min-[760px]:hidden">
			{groups.map((group) => (
				<section key={group.harness ?? ''} aria-label={harnessLabel(group.harness)} className="pt-3">
					<HarnessName id={group.harness} label={harnessLabel(group.harness)} />
					<ul className="mt-1">
						{group.rows.map((row) => (
							<li key={row.model} className="border-b border-[var(--chart-hair)] py-2.5 last:border-b-0">
								<div className="flex min-w-0 items-start justify-between gap-3">
									<span className="min-w-0 pt-0.5 text-[13px]">
										<ModelName row={row} palette={ctx.palette} />
									</span>
									<span className="w-24 shrink-0">
										<UseValue use={row.use} ctx={ctx} />
									</span>
								</div>
								<div className="mt-1.5">
									<RateGrid row={row} ctx={ctx} />
								</div>
								<div className="mt-1 flex min-h-7 items-center justify-between gap-2">
									<Source row={row} ctx={ctx} />
									<ResetButton row={row} ctx={ctx} />
								</div>
							</li>
						))}
					</ul>
				</section>
			))}
		</div>
	)
}
