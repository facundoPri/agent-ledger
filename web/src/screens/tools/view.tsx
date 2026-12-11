import { ChevronRightIcon } from 'lucide-react'
import { useId, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import type { ToolFamily, ToolsData } from '../../../../src/engine/snapshot.ts'
import { Legend } from '@/charts/base'
import { NEUTRAL } from '@/charts/palette'
import { SegmentedBar } from '@/charts/segmented-bar'
import { cn } from '@/lib/utils'
import { Basis, WholeDays } from '@/shell/basis'
import type { IsoDay, Unit } from '@/shell/filters'
import { formatTokens, formatUsd } from '@/shell/format'
import { routeHref } from '@/shell/route'
import { ScreenTitle } from '@/shell/screen'
import { harnessColor, type ResolvedFilters } from '@/shell/snapshot'
import { formatCount, formatDay, formatDuration, formatShare } from './format'
import { ACTIVITY_DAYS, sortRows, toolsModel, type SlowCall, type SortKey, type ToolRow } from './model'

const FIRST_ROWS = 15

const FAMILY: Readonly<Record<ToolFamily, { label: string; fill: (typeof NEUTRAL)[number] }>> = {
	shell: { label: 'Shell commands', fill: NEUTRAL[0]! },
	mcp: { label: 'MCP tools', fill: NEUTRAL[1]! },
	builtin: { label: 'Built-in tools', fill: NEUTRAL[2]! },
	subagent: { label: 'Subagents', fill: NEUTRAL[4]! },
}

const SORTS: readonly { key: SortKey; label: string }[] = [
	{ key: 'time', label: 'Time' },
	{ key: 'calls', label: 'Calls' },
	{ key: 'context', label: 'Context cost' },
]

const P_EXPLAIN = 'Approximate: read from a duration histogram whose buckets double in size.'
const CONTEXT_EXPLAIN = 'Estimated: what re-reading this tool’s results cost in the requests that carried them.'
const SESSIONS_EXPLAIN = 'Counted per day: a session that runs over several days counts once on each.'

export interface ToolsViewProps {
	readonly part: ToolsData
	readonly filters: ResolvedFilters
	readonly today: IsoDay
}

export function ToolsView({ part, filters, today }: ToolsViewProps) {
	const model = useMemo(() => toolsModel(part, filters), [part, filters])
	const [sort, setSort] = useState<SortKey>('time')
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
	const [all, setAll] = useState(false)
	const rows = useMemo(() => sortRows(model.rows, sort, filters.unit), [model.rows, sort, filters.unit])
	const shown = all ? rows : rows.slice(0, FIRST_ROWS)
	const maxMs = Math.max(1, ...rows.map((r) => r.ms))
	const toggle = (cls: string) =>
		setOpen((prev) => {
			const next = new Set(prev)
			if (!next.delete(cls)) next.add(cls)
			return next
		})

	return (
		<div className="flex flex-col gap-6 pb-2">
			<section aria-labelledby="tools-total" className="flex flex-col gap-3">
				<ScreenTitle>
					<span id="tools-total">Tools</span>
				</ScreenTitle>
				<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1.5">
					<span className="text-[28px] leading-tight font-semibold tracking-[-0.02em] tabular-nums">{model.ms === 0 ? '0s' : formatDuration(model.ms)}</span>
					<span className="text-[13px] text-muted-foreground tabular-nums">
						{formatCount(model.calls)} {model.calls === 1 ? 'call' : 'calls'}
					</span>
					{filters.range.window !== undefined && <WholeDays range={filters.range} today={today} />}
					{model.human !== null && model.human.ms > 0 && (
						<span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums">
							<Basis kind="allocated" explain={`Questions and plan approvals wait on you, so their time is left out. ${formatCount(model.human.calls)} calls${model.human.p50 === null ? '' : `, median ~${formatDuration(model.human.p50)}`}.`}>
								Not counted: {formatDuration(model.human.ms)} waiting on your answers
							</Basis>
						</span>
					)}
				</div>
				{model.families.length > 0 && (
					<div className="flex flex-col gap-2">
						<SegmentedBar
							height={22}
							label="Time in tools by family"
							parts={model.families.map((f) => ({ key: f.family, label: FAMILY[f.family].label, color: FAMILY[f.family].fill.color, ink: FAMILY[f.family].fill.ink, value: f.ms, text: formatDuration(f.ms) }))}
						/>
						<Legend
							items={model.families.map((f) => ({ key: f.family, label: FAMILY[f.family].label, color: FAMILY[f.family].fill.color }))}
							values={Object.fromEntries(model.families.map((f) => [f.family, formatDuration(f.ms)]))}
						/>
					</div>
				)}
			</section>

			<section aria-labelledby="tools-table" className="flex flex-col gap-2 border-t pt-5">
				<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
					<h2 id="tools-table" className="text-[15px] font-semibold tracking-[-0.005em]">
						By tool or command
					</h2>
					{model.shellCalls > 0 && (
						<span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums">
							<Basis kind="allocated" explain={`${formatShare(model.shellChained, model.shellCalls)} of shell calls are chains (cd … && …). A chain’s time counts toward its first command.`}>
								{formatShare(model.shellChained, model.shellCalls)} of shell calls chained
							</Basis>
						</span>
					)}
					<SortToggle value={sort} onChange={setSort} />
				</div>
				{rows.length === 0 ? (
					<p className="py-6 text-[13px] text-muted-foreground">No tool calls in this filter.</p>
				) : (
					<div role="list" className="flex flex-col">
						<WideHeader activity={activityLabel(filters.range.to, today)} />
						{shown.map((row) => (
							<Row key={row.cls} row={row} maxMs={maxMs} unit={filters.unit} open={open.has(row.cls)} onToggle={() => toggle(row.cls)} ceiling={model.sessionsCeiling} activity={activityLabel(filters.range.to, today)} />
						))}
					</div>
				)}
				{rows.length > FIRST_ROWS && (
					<button type="button" onClick={() => setAll((a) => !a)} className="inline-flex min-h-8 items-center self-start rounded-sm text-[13px] text-muted-foreground hover:text-foreground">
						{all ? 'Show fewer' : `Show all ${formatCount(rows.length)}`}
					</button>
				)}
			</section>
		</div>
	)
}

function SortToggle({ value, onChange }: { value: SortKey; onChange: (key: SortKey) => void }) {
	return (
		<div role="group" aria-label="Sort by" className="ml-auto flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
			{SORTS.map((s) => (
				<button
					key={s.key}
					type="button"
					aria-pressed={value === s.key}
					onClick={() => onChange(s.key)}
					className={cn(
						'h-7 rounded-md px-2.5 text-[13px] transition-[background-color,color,box-shadow] duration-100',
						value === s.key ? 'bg-background font-medium text-foreground shadow-[0_0_0_1px_var(--border),0_1px_2px_oklch(0_0_0/0.08)]' : 'text-muted-foreground hover:text-foreground',
					)}
				>
					{s.label}
				</button>
			))}
		</div>
	)
}

const WIDE_GRID = 'grid-cols-[minmax(150px,1.3fr)_minmax(60px,1fr)_76px_64px_64px_64px_56px_136px_104px]'

function WideHeader({ activity }: { activity: string }) {
	return (
		<div role="presentation" className={cn('hidden items-end gap-x-3 border-b pb-1.5 text-xs text-muted-foreground min-[900px]:grid', WIDE_GRID)}>
			<span className="pl-5">Tool or command</span>
			<span />
			<span className="text-right">Total time</span>
			<span className="text-right">Calls</span>
			<span className="text-right">
				<Basis kind="estimated" explain={P_EXPLAIN}>
					p50
				</Basis>
			</span>
			<span className="text-right">
				<Basis kind="estimated" explain={P_EXPLAIN}>
					p90
				</Basis>
			</span>
			<span className="text-right">Failed</span>
			<span className="text-right">Context cost</span>
			<span className="text-right whitespace-nowrap">{activity}</span>
		</div>
	)
}

interface RowProps {
	readonly row: ToolRow
	readonly maxMs: number
	readonly unit: Unit
	readonly open: boolean
	readonly onToggle: () => void
	readonly ceiling: boolean
	readonly activity: string
}

const failedShare = (row: ToolRow) => formatShare(row.errors, row.calls)
const failedHigh = (row: ToolRow) => row.calls > 0 && row.errors / row.calls >= 0.2

function Row({ row, maxMs, unit, open, onToggle, ceiling, activity }: RowProps) {
	const detailId = useId()
	const bar = <TimeBar share={row.ms / maxMs} />
	const name = (
		<button type="button" aria-expanded={open} aria-controls={detailId} className="flex min-w-0 items-center gap-1 rounded-sm text-left">
			<ChevronRightIcon aria-hidden strokeWidth={1.75} className={cn('size-3.5 shrink-0 text-muted-foreground transition-[rotate] duration-150', open && 'rotate-90')} />
			<span className={cn('truncate font-mono text-[13px]', row.unclassified && 'text-muted-foreground')} title={row.label}>
				{row.label}
			</span>
		</button>
	)
	// The whole line toggles, except a mark's own tooltip button inside it.
	const onClick = (e: MouseEvent) => {
		if ((e.target as Element).closest('[data-basis], [role=tooltip]') === null) onToggle()
	}
	return (
		<div role="listitem" className="border-b last:border-b-0">
			<div onClick={onClick} className={cn('cursor-pointer rounded-sm hover:bg-muted/50', open && 'bg-muted/40')}>
				<div className={cn('hidden items-center gap-x-3 py-2 text-[13px] tabular-nums min-[900px]:grid', WIDE_GRID)}>
					{name}
					{bar}
					<span className="text-right font-medium">
						<Sr>Total time </Sr>
						{formatDuration(row.ms)}
					</span>
					<span className="text-right">
						<Sr>Calls </Sr>
						{formatCount(row.calls)}
					</span>
					<span className="text-right text-muted-foreground">
						<Sr>Median </Sr>
						{approx(row.p50)}
					</span>
					<span className="text-right text-muted-foreground">
						<Sr>p90 </Sr>
						{approx(row.p90)}
					</span>
					<span className={cn('text-right', failedHigh(row) ? 'font-semibold' : 'text-muted-foreground')}>
						{failedShare(row)}
						<Sr> failed</Sr>
					</span>
					<span className="text-right whitespace-nowrap">
						<Sr>Context cost </Sr>
						<ContextCost row={row} unit={unit} />
					</span>
					<Activity days={row.activity} label={activity} />
				</div>
				<div className="flex flex-col gap-1 py-2 text-[13px] tabular-nums min-[900px]:hidden">
					<div className="flex items-baseline gap-3">
						<div className="min-w-0 flex-1">{name}</div>
						<span>
							<span className="font-medium">{formatDuration(row.ms)}</span> <span className="text-xs text-muted-foreground">in total</span>
						</span>
					</div>
					<div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-5 text-xs text-muted-foreground">
						<NarrowFact value={formatCount(row.calls)} label={row.calls === 1 ? 'call' : 'calls'} />
						{row.p50 !== null && (
							<NarrowFact
								value={approx(row.p50)}
								label={
									<Basis kind="term" explain={P_EXPLAIN}>
										median
									</Basis>
								}
							/>
						)}
						{/* Nothing failed says nothing: the line stays short enough for one row in the sidebar. */}
						{row.errors > 0 && <NarrowFact value={failedShare(row)} label="failed" strong={failedHigh(row)} />}
						{row.contextTokens > 0 && <NarrowFact value={<ContextCost row={row} unit={unit} />} label="context cost" />}
					</div>
				</div>
			</div>
			{open && <Detail id={detailId} row={row} unit={unit} ceiling={ceiling} activity={activity} />}
		</div>
	)
}

function TimeBar({ share }: { share: number }) {
	return (
		<span aria-hidden className="block h-1.5 w-full">
			<span className="block h-full rounded-full" style={{ width: `${Math.max(share > 0 ? 1.5 : 0, share * 100)}%`, background: 'var(--chart-n2)' }} />
		</span>
	)
}

function ContextCost({ row, unit }: { row: ToolRow; unit: Unit }) {
	if (row.contextTokens === 0) return <span className="text-muted-foreground">–</span>
	if (unit === 'tokens')
		return (
			<Basis kind="estimated" explain={CONTEXT_EXPLAIN}>
				{formatTokens(row.contextTokens)}
			</Basis>
		)
	if (row.contextUnpricedTokens >= row.contextTokens)
		return (
			<Basis kind="noPrice" explain={`No price for the models that read these results. ${CONTEXT_EXPLAIN}`}>
				no price · {formatTokens(row.contextUnpricedTokens)}
			</Basis>
		)
	const unpriced = row.contextUnpricedTokens > 0 ? ` Plus ${formatTokens(row.contextUnpricedTokens)} read by models without a price.` : ''
	return (
		<Basis kind="estimated" explain={`${CONTEXT_EXPLAIN}${unpriced}`}>
			{row.contextUsd < 0.01 ? '<$0.01' : formatUsd(row.contextUsd)}
		</Basis>
	)
}

/** "~9.0s", or a dash when the row has no timed call. */
const approx = (ms: number | null): string => (ms === null ? '–' : `~${formatDuration(ms)}`)

function Sr({ children }: { children: ReactNode }) {
	return <span className="sr-only">{children}</span>
}

/** "Last 14 days" when the range ends today, else the day the 14 days end on. */
function activityLabel(to: IsoDay, today: IsoDay): string {
	return to === today ? `Last ${ACTIVITY_DAYS} days` : `${ACTIVITY_DAYS} days to ${formatDay(to)}`
}

/** Tool time per day; a day outside the range draws nothing, a day without calls draws a baseline tick. */
function Activity({ days, label }: { days: readonly (number | null)[]; label: string }) {
	const w = 88
	const h = 18
	const step = w / days.length
	const max = Math.max(1, ...days.map((d) => d ?? 0))
	return (
		<svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`Tool time per day, ${label}`} className="justify-self-end">
			{days.map((d, i) => {
				if (d === null) return null
				const bh = d > 0 ? Math.max(2, (d / max) * h) : 1
				return <rect key={i} x={i * step + 1} y={h - bh} width={Math.max(1, step - 2)} height={bh} rx={d > 0 ? 1 : 0} fill={d > 0 ? 'var(--chart-n2)' : 'var(--chart-n5)'} />
			})}
		</svg>
	)
}

function Detail({ id, row, unit, ceiling, activity }: { id: string; row: ToolRow; unit: Unit; ceiling: boolean; activity: string }) {
	const average = row.timed > 0 ? row.ms / row.timed : null
	return (
		<div id={id} className="flex flex-col gap-3 pb-3 pl-5 text-[13px]">
			{row.shapes.length > 0 && (
				<div className="flex flex-col gap-1">
					<span className="text-xs">
						<Basis kind="sample" explain="The most called shapes of this command over all time: program, subcommand and flags, never arguments.">
							all time
						</Basis>
					</span>
					<ul aria-label="Command shapes" className="flex flex-col gap-0.5 font-mono text-xs text-muted-foreground">
						{row.shapes.map((shape) => (
							<li key={shape} className="truncate">
								{shape}
							</li>
						))}
					</ul>
				</div>
			)}
			<div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
				{average !== null && <Fact label="average" value={formatDuration(average)} />}
				<Fact
					label={row.sessions === 1 ? 'session' : 'sessions'}
					value={
						ceiling && row.sessions > 1 ? (
							<Basis kind="ceiling" explain={SESSIONS_EXPLAIN}>
								{formatCount(row.sessions)}
							</Basis>
						) : (
							formatCount(row.sessions)
						)
					}
				/>
				{row.family === 'shell' && <Fact label="in chains" value={formatShare(row.chained, row.calls)} />}
				{row.background > 0 && <Fact label={row.background === 1 ? 'background start' : 'background starts'} value={formatCount(row.background)} />}
				{unit === 'usd' && row.contextUnpricedTokens > 0 && row.contextUnpricedTokens < row.contextTokens && (
					<Fact
						label="context with no price"
						value={
							<Basis kind="noPrice" explain="Results read by models without a price: their context cost is left out of the dollars.">
								{formatTokens(row.contextUnpricedTokens)}
							</Basis>
						}
					/>
				)}
				{row.p90 !== null && (
					<span className="min-[900px]:hidden">
						<Fact
							label={
								<Basis kind="term" explain={`1 call in 10 took longer. ${P_EXPLAIN}`}>
									p90
								</Basis>
							}
							value={approx(row.p90)}
						/>
					</span>
				)}
			</div>
			<div className="flex items-center gap-2 text-xs text-muted-foreground min-[900px]:hidden">
				<Activity days={row.activity} label={activity} />
				<span aria-hidden>time per day, {activity.charAt(0).toLowerCase() + activity.slice(1)}</span>
			</div>
			{row.slowest.length > 0 && (
				<div className="flex flex-col gap-1">
					<h3 className="text-xs font-medium text-muted-foreground">
						<Basis kind="sample" explain="From the slow calls the ledger keeps: the 20 slowest of each day and the 5 slowest of each command per month.">
							Slowest calls · sample
						</Basis>
					</h3>
					<ul className="flex max-w-[720px] flex-col">
						{row.slowest.map((call) => (
							<SlowCallRow key={`${call.session}|${call.span}`} call={call} cls={row.label} />
						))}
					</ul>
				</div>
			)}
		</div>
	)
}

/** A narrow row's figure with what it counts after it: "5,320 calls", "<1% failed". */
function NarrowFact({ value, label, strong = false }: { value: ReactNode; label: ReactNode; strong?: boolean }) {
	return (
		<span className="whitespace-nowrap">
			<span className={cn('text-foreground', strong && 'font-semibold')}>{value}</span> {label}
		</span>
	)
}

function Fact({ label, value }: { label: ReactNode; value: ReactNode }) {
	return (
		<span>
			<span className="text-foreground">{value}</span> {label}
		</span>
	)
}

function SlowCallRow({ call, cls }: { call: SlowCall; cls: string }) {
	return (
		<li>
			<a
				href={routeHref({ kind: 'screen', screen: 'tools', call: { id: call.session, spanId: call.span } })}
				className="-mx-1.5 grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 rounded-sm px-1.5 py-1 hover:bg-muted/60 min-[900px]:grid-cols-[minmax(0,14rem)_minmax(0,16rem)_72px]"
			>
				<span className="truncate font-mono text-[13px]">{call.shape ?? cls}</span>
				<span className="text-right font-medium tabular-nums min-[900px]:order-last">{formatDuration(call.ms)}</span>
				<span className="col-span-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground min-[900px]:col-span-1">
					<span aria-hidden className="ck-dot" style={{ backgroundColor: harnessColor(call.harness) }} />
					<span className="truncate">
						{call.repo ?? 'Others'} · {formatDay(call.day)}
					</span>
				</span>
			</a>
		</li>
	)
}
