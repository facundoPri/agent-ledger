import { ArrowDownIcon, ArrowUpIcon, CheckIcon, ChevronRightIcon, RefreshCwIcon } from 'lucide-react'
import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { sortRows, type Column, type SortState } from '@/data/sort'

export type { Column, SortState }

export type Basis = 'exact' | 'allocated' | 'estimated'

const BASIS_HELP: Record<Basis, string> = {
	exact: 'Exact: read from the transcripts.',
	allocated: 'Allocated: split from a shared exact total.',
	estimated: 'Estimated: derived, not measured directly.',
}

/** A number marked with how it was measured: estimated gets "~", allocated and estimated a dotted underline. */
export function Num({ children, basis, className }: { children: ReactNode; basis?: Basis | null; className?: string }) {
	if (basis === undefined || basis === null || basis === 'exact') return <span className={cn('num', className)}>{children}</span>
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className={cn('num cursor-help underline decoration-dotted decoration-muted-foreground/70 underline-offset-[3px]', className)}>
					{basis === 'estimated' ? '~' : ''}
					{children}
				</span>
			</TooltipTrigger>
			<TooltipContent>{BASIS_HELP[basis]}</TooltipContent>
		</Tooltip>
	)
}

export function BasisKey() {
	return (
		<p className="text-[11px] text-muted-foreground">
			<span className="underline decoration-dotted underline-offset-[3px]">dotted</span> = allocated ·{' '}
			<span className="underline decoration-dotted underline-offset-[3px]">~</span> = estimated · plain = exact
		</p>
	)
}

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger'

const TONE_TEXT: Record<Tone, string> = {
	neutral: '',
	ok: 'text-success',
	warn: 'text-warning',
	danger: 'text-destructive',
}

export function Stat({ label, value, sub, basis, tone = 'neutral' }: { label: string; value: ReactNode; sub?: ReactNode; basis?: Basis | null; tone?: Tone }) {
	return (
		<div className="min-w-0 rounded-lg border bg-card px-3 py-2">
			<div className="text-[11px] leading-tight text-muted-foreground [overflow-wrap:anywhere]">{label}</div>
			<div className={cn('truncate text-base font-semibold leading-tight', TONE_TEXT[tone])}>
				<Num basis={basis}>{value}</Num>
			</div>
			{sub !== undefined && <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground [overflow-wrap:anywhere]">{sub}</div>}
		</div>
	)
}

export function StatGrid({ children }: { children: ReactNode }) {
	return <div className="grid grid-cols-2 gap-2 @2xl:grid-cols-4">{children}</div>
}

const REC_BORDER: Record<Tone, string> = {
	neutral: 'border-l-border',
	ok: 'border-l-success',
	warn: 'border-l-warning',
	danger: 'border-l-destructive',
}

/** The one thing to do in this view, or a quiet line when there is nothing to do. */
export function Recommendation({ title, action, detail, tone }: { title: string; action?: ReactNode; detail?: ReactNode; tone: Tone }) {
	if (tone === 'ok') {
		return (
			<div className="flex min-w-0 items-start gap-2 text-muted-foreground">
				<CheckIcon className="mt-0.5 size-3.5 shrink-0 text-success" />
				<div className="min-w-0">
					<div className="font-medium text-foreground">{title}</div>
					{action !== undefined && <div className="text-xs">{action}</div>}
					{detail !== undefined && <div className="text-xs">{detail}</div>}
				</div>
			</div>
		)
	}
	return (
		<div className={cn('min-w-0 border-l-2 pl-3', REC_BORDER[tone])}>
			<div className="font-medium [overflow-wrap:anywhere]">{title}</div>
			{action !== undefined && <div className="mt-0.5 text-xs [overflow-wrap:anywhere]">{action}</div>}
			{detail !== undefined && <div className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</div>}
		</div>
	)
}

export function Notice({ tone, children }: { tone: 'warn' | 'danger'; children: ReactNode }) {
	return (
		<div role={tone === 'danger' ? 'alert' : 'status'} className={cn('rounded-md px-3 py-2 text-xs [overflow-wrap:anywhere]', tone === 'danger' ? 'bg-destructive/10 text-destructive' : 'bg-warning/12 text-warning')}>
			{children}
		</div>
	)
}

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
	return (
		<section className="min-w-0 space-y-2">
			<div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{title}</h3>
				{aside}
			</div>
			{children}
		</section>
	)
}

export function LoadingBlock({ label }: { label: string }) {
	return (
		<div className="space-y-3" aria-busy="true">
			<p className="text-xs text-muted-foreground">{label}</p>
			<div className="grid grid-cols-2 gap-2">
				<Skeleton className="h-14" />
				<Skeleton className="h-14" />
				<Skeleton className="h-14" />
				<Skeleton className="h-14" />
			</div>
			<Skeleton className="h-32" />
		</div>
	)
}

export function ErrorBlock({ title, code, onRetry }: { title: string; code: string; onRetry: () => void }) {
	return (
		<div className="space-y-2">
			<Notice tone="danger">
				<div className="font-medium">{title}</div>
				<div>Worker request failed with code: {code}.</div>
			</Notice>
			<Button variant="outline" size="sm" onClick={onRetry}>
				<RefreshCwIcon /> Retry
			</Button>
		</div>
	)
}

export function EmptyBlock({ title, description }: { title: string; description: string }) {
	return (
		<div className="rounded-lg border border-dashed px-4 py-6 text-center">
			<div className="font-medium">{title}</div>
			<div className="mt-1 text-xs text-muted-foreground">{description}</div>
		</div>
	)
}

// ---------- lists ----------

const INITIAL_ROWS = 10
const MORE_ROWS = 20

interface DataListProps<R> {
	readonly label: string
	readonly rows: readonly R[]
	readonly rowKey: (row: R) => string
	readonly columns: readonly Column<R>[]
	/** Column keys: the row label, its main metric, and up to two facts for the second line. */
	readonly primary: string
	readonly metric: string
	readonly facts?: readonly string[]
	/** Extra columns the wide table shows next to the metric. */
	readonly wide?: readonly string[]
	readonly defaultSort: SortState
	readonly tieBreak?: (a: R, b: R) => number
	/** Pins rows (e.g. the unattributed bucket) after the sorted rows. */
	readonly pinLast?: (row: R) => boolean
	readonly emptyText: string
	readonly total?: number
	readonly hasMore?: boolean
	readonly loadingMore?: boolean
	readonly onLoadMore?: () => void
	/** A 0..1 share per row for the micro bar under it. */
	readonly share?: (row: R) => number | null
}

/**
 * Narrow containers get list rows (label + metric, two facts, tap to expand everything else); wide ones a table with
 * the same expandable rows. Nothing scrolls sideways.
 */
export function DataList<R>(props: DataListProps<R>) {
	const { columns, rows, rowKey, primary, metric, facts = [], wide = [], defaultSort, tieBreak, pinLast } = props
	const [sort, setSort] = useState<SortState>(defaultSort)
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
	const [visible, setVisible] = useState(INITIAL_ROWS)
	const byKey = useMemo(() => new Map(columns.map((c) => [c.key, c])), [columns])
	const sorted = useMemo(() => {
		const all = sortRows(rows, columns, sort, tieBreak)
		if (pinLast === undefined) return all
		return [...all.filter((r) => !pinLast(r)), ...all.filter((r) => pinLast(r))]
	}, [rows, columns, sort, tieBreak, pinLast])
	const rowsShown = sorted.slice(0, visible)
	const hiddenLoaded = sorted.length - rowsShown.length
	const toggle = (key: string) =>
		setOpen((prev) => {
			const next = new Set(prev)
			if (next.has(key)) next.delete(key)
			else next.add(key)
			return next
		})
	const col = (key: string) => {
		const c = byKey.get(key)
		if (c === undefined) throw new Error(`unknown column ${key}`)
		return c
	}
	const shown = new Set([primary, metric, ...wide])
	const detailColumns = (narrow: boolean) => columns.filter((c) => (narrow ? c.key !== metric : !shown.has(c.key) || c.key === primary))
	const sortable = columns.filter((c) => c.sort !== undefined)
	const flip = (key: string) => setSort((prev) => (prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }))

	if (rows.length === 0) return <p className="text-xs text-muted-foreground">{props.emptyText}</p>

	const details = (row: R, narrow: boolean) => (
		<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 px-2 pt-1 pb-2 text-xs">
			{detailColumns(narrow).map((c) => (
				<Fragment key={c.key}>
					<dt className="text-muted-foreground">{c.label}</dt>
					<dd className="min-w-0 text-right [overflow-wrap:anywhere]">{c.cell(row)}</dd>
				</Fragment>
			))}
		</dl>
	)

	return (
		<div className="min-w-0 space-y-1">
			<div className="flex min-w-0 items-center justify-between gap-2">
				<span className="min-w-0 text-[11px] text-muted-foreground">
					{props.total !== undefined && props.total > rows.length ? `${rows.length} of ${props.total} loaded · sorted within loaded` : `${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`}
				</span>
				<div className="flex shrink-0 items-center gap-1 @xl:hidden">
					<Select value={sort.key} onValueChange={(key) => setSort((prev) => ({ key, dir: prev.dir }))}>
						<SelectTrigger size="sm" className="h-7 gap-1 px-2 text-xs" aria-label={`Sort ${props.label}`}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{sortable.map((c) => (
								<SelectItem key={c.key} value={c.key}>
									{c.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<Button variant="ghost" size="icon" className="size-7" aria-label={sort.dir === 'asc' ? 'Ascending' : 'Descending'} onClick={() => setSort((prev) => ({ ...prev, dir: prev.dir === 'asc' ? 'desc' : 'asc' }))}>
						{sort.dir === 'asc' ? <ArrowUpIcon /> : <ArrowDownIcon />}
					</Button>
				</div>
			</div>

			<ul className="divide-y rounded-lg border @xl:hidden" aria-label={props.label}>
				{rowsShown.map((row) => {
					const key = rowKey(row)
					const expanded = open.has(key)
					const share = props.share?.(row) ?? null
					return (
						<li key={key} className="min-w-0">
							<button type="button" className="flex w-full min-w-0 items-start gap-2 px-2 py-1.5 text-left hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring" aria-expanded={expanded} onClick={() => toggle(key)}>
								<ChevronRightIcon className={cn('mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-90')} />
								<div className="min-w-0 flex-1">
									<div className="flex min-w-0 items-baseline gap-2">
										<span className="min-w-0 flex-1 truncate">{col(primary).cell(row)}</span>
										<span className="shrink-0 font-medium">{col(metric).cell(row)}</span>
									</div>
									{facts.length > 0 && (
										<div className="truncate text-[11px] text-muted-foreground">
											{facts.map((f, i) => (
												<Fragment key={f}>
													{i > 0 && ' · '}
													<span>{col(f).label.toLowerCase()} </span>
													{col(f).cell(row)}
												</Fragment>
											))}
										</div>
									)}
									{share !== null && (
										<div className="mt-1 h-0.5 w-full rounded-full bg-muted">
											<div className="h-full rounded-full bg-chart-1" style={{ width: `${Math.max(0, Math.min(1, share)) * 100}%` }} />
										</div>
									)}
								</div>
							</button>
							{expanded && details(row, true)}
						</li>
					)
				})}
			</ul>

			<div className="hidden rounded-lg border @xl:block">
				<table className="w-full table-fixed border-collapse text-xs" aria-label={props.label}>
					<thead>
						<tr className="border-b text-muted-foreground">
							<th className="w-6" />
							{[primary, metric, ...wide].map((key, i) => {
								const c = col(key)
								const active = sort.key === key
								return (
									<th key={key} className={cn('px-2 py-1.5 font-medium', i === 0 ? 'w-[38%] text-left' : c.align === 'end' ? 'text-right' : 'text-left')} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
										{c.sort === undefined ? (
											c.label
										) : (
											<button type="button" className={cn('inline-flex items-center gap-0.5 hover:text-foreground', active && 'text-foreground')} onClick={() => flip(key)}>
												{c.label}
												{active && (sort.dir === 'asc' ? <ArrowUpIcon className="size-3" /> : <ArrowDownIcon className="size-3" />)}
											</button>
										)}
									</th>
								)
							})}
						</tr>
					</thead>
					<tbody>
						{rowsShown.map((row) => {
							const key = rowKey(row)
							const expanded = open.has(key)
							return (
								<Fragment key={key}>
									<tr className="cursor-pointer border-b last:border-b-0 hover:bg-accent/60" onClick={() => toggle(key)}>
										<td className="pl-2">
											<button type="button" aria-expanded={expanded} aria-label="Details" className="flex" onClick={(e) => (e.stopPropagation(), toggle(key))}>
												<ChevronRightIcon className={cn('size-3.5 text-muted-foreground transition-transform', expanded && 'rotate-90')} />
											</button>
										</td>
										{[primary, metric, ...wide].map((k, i) => (
											<td key={k} className={cn('px-2 py-1.5', i === 0 ? 'truncate' : col(k).align === 'end' ? 'num text-right' : 'truncate', i === 1 && 'font-medium')}>
												{col(k).cell(row)}
											</td>
										))}
									</tr>
									{expanded && detailColumns(false).length > 0 && (
										<tr className="border-b bg-muted/30">
											<td colSpan={2 + wide.length + 1}>{details(row, false)}</td>
										</tr>
									)}
								</Fragment>
							)
						})}
					</tbody>
				</table>
			</div>

			{hiddenLoaded > 0 ? (
				<Button variant="ghost" size="sm" className="w-full text-xs" onClick={() => setVisible((v) => v + MORE_ROWS)}>
					Show {Math.min(MORE_ROWS, hiddenLoaded)} more of {hiddenLoaded}
				</Button>
			) : props.hasMore === true && (
				<Button variant="outline" size="sm" className="w-full" disabled={props.loadingMore === true} onClick={props.onLoadMore}>
					{props.loadingMore === true ? 'Loading…' : 'Load more from the ledger'}
				</Button>
			)}
		</div>
	)
}
