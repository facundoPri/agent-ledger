import { ChevronRightIcon, TriangleAlertIcon } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Swatch, TipRow, useChartFrame } from '@/charts/base'
import { Meter } from '@/charts/meter'
import type { ModelPalette } from '@/charts/palette'
import { TimeChart, type StripBar, type TimeLine } from '@/charts/time-chart'
import { Basis } from '@/shell/basis'
import type { IsoDay, RepoFilter, Unit } from '@/shell/filters'
import { formatTokens, formatUsd } from '@/shell/format'
import { cn } from '@/lib/utils'
import type { FiveHourWindow, WeeklyRunsOut } from '../../../../src/engine/plan.ts'
import { addDays, allocate, allocatedText, burndownOf, rowTokens, parseDay, priced, shortDay, stripShares, tokensByModel, type Gauge, type HourRow, type ReadingGauge, type LimitRow, type Limits, type ModelCapGauge, type PeriodState, type Reading, type Subscription } from './model'
import { DAY_MS, HOUR_MS, clock, dayClock, dayLabel, dayStarts, duration, localMidnight, timeTicks } from './time'
import { AlsoUnpriced, LineKey, NoPrice, Seg, SectionTitle, harnessColor, harnessLabel, modelLabel } from './ui'

export interface LimitsProps {
	readonly limits: Limits
	/** `null` until the hourly part lands: By model waits for it. */
	readonly hours: readonly HourRow[] | null
	readonly palette: ModelPalette
	readonly repo: RepoFilter
	readonly today: IsoDay
	readonly now: number
	readonly timeZone: string
	readonly wide: boolean
	/** The `plan` answer failed. */
	readonly errorName: string | null
	/** A plan answer is held, so the rows show the last reading. */
	readonly held: boolean
}

const SOURCE: Readonly<Record<Reading['source'], string>> = { statusline: 'statusline', usage_api: 'usage API', claude_json: 'Claude app', codex: 'Codex', estimated: 'no reading' }

/**
 * How each harness gets a reading of its windows: the hint ends the explanation of a missing one. A person may have
 * only the Orca plugin, so a hint never names a CLI command.
 */
const READING_HINT: Readonly<Record<string, string>> = {
	claude: ' Claude Code reports its limits only to an interactive claude session, not to Orca or SDK sessions, so the ledger shows the last limits Claude Code saved on this machine.',
	codex: ' Codex reports them with each request.',
}

const subName = (sub: Subscription): string => {
	const h = harnessLabel(sub.harness)
	return sub.label.toLowerCase().includes(h.toLowerCase()) ? sub.label : `${h} ${sub.label}`
}

const hasDetail = (row: LimitRow): boolean => (row.kind === 'windows' ? row.gauges.some((g) => g.kind === 'reading') : row.kind === 'monthly' && row.month.cap !== null && (row.month.unit === 'tokens' || priced(row.month.spent)))

export function LimitsSection({ limits, hours, palette, repo, today, now, timeZone, wide, errorName, held }: LimitsProps) {
	const [picked, setPicked] = useState<string | null | undefined>(undefined)
	const withDetail = limits.rows.filter(hasDetail)
	const first = withDetail[0]?.sub.id ?? null
	const known = (id: string | null | undefined) => id !== null && id !== undefined && withDetail.some((r) => r.sub.id === id)
	// Wide: a detail is always open, the most committed by default. Narrow: the windows burndowns always show under their
	// row, and a monthly detail opens on a tap.
	const open = wide ? (known(picked) ? picked! : first) : known(picked) ? picked! : null
	const openRow = withDetail.find((r) => r.sub.id === open)
	const detailOf = (row: LimitRow) => <Detail row={row} hours={hours} palette={palette} today={today} now={now} timeZone={timeZone} wide={wide} />
	const detail = openRow === undefined ? null : detailOf(openRow)
	const alwaysOpen = (row: LimitRow) => !wide && row.kind === 'windows' && hasDetail(row)
	if (limits.rows.length === 0 && limits.idle.length === 0) return null
	return (
		<section aria-label="Limits">
			<SectionTitle aside={<span className="text-xs text-muted-foreground">per account, right now</span>}>Limits</SectionTitle>
			{repo.kind !== 'all' && <p className="mb-1 text-xs text-muted-foreground">Limits are not per repo.</p>}
			{errorName !== null && <p className="mb-1 text-xs text-muted-foreground">{held ? `Limits could not be read (${errorName}); showing the last reading.` : `Limits could not be read (${errorName}).`}</p>}
			<div className={cn('min-w-0', wide && openRow !== undefined && 'grid grid-cols-[minmax(320px,400px)_minmax(0,1fr)] gap-x-8')}>
				<div className="-mx-2 min-w-0">
					{limits.rows.map((row) => {
						const shown = alwaysOpen(row)
						const expandable = hasDetail(row) && !shown
						return (
							<div key={row.sub.id}>
								<Row row={row} now={now} timeZone={timeZone} today={today} open={open === row.sub.id} expandable={expandable} wide={wide} onToggle={() => setPicked(wide ? row.sub.id : open === row.sub.id ? null : row.sub.id)} />
								{!wide && (shown || open === row.sub.id) && <div className="px-2 pt-1 pb-4">{shown ? detailOf(row) : detail}</div>}
							</div>
						)
					})}
					{limits.idle.length > 0 && <p className="px-2 pt-1 text-xs text-muted-foreground">Not shown, no activity in 30 days: {limits.idle.map(subName).join(', ')}</p>}
				</div>
				{wide && openRow !== undefined && <div className="min-w-0 pt-2">{detail}</div>}
			</div>
		</section>
	)
}

function Row({ row, now, timeZone, today, open, expandable, wide, onToggle }: { row: LimitRow; now: number; timeZone: string; today: IsoDay; open: boolean; expandable: boolean; wide: boolean; onToggle: () => void }) {
	const body = (
		<>
			<div className="flex min-w-0 items-center gap-2">
				<Swatch color={harnessColor(row.sub.harness)} />
				{expandable ? (
					<button type="button" aria-expanded={open} onClick={onToggle} className="line-clamp-2 min-w-0 rounded-sm text-left text-[13px] font-semibold break-words after:absolute after:inset-0 after:content-['']">
						{subName(row.sub)}
					</button>
				) : (
					<span className="line-clamp-2 min-w-0 text-[13px] font-semibold break-words">{subName(row.sub)}</span>
				)}
				<span className="relative z-[1] ml-auto shrink-0 text-right text-xs text-muted-foreground tabular-nums">
					<RowAside row={row} now={now} />
				</span>
				{expandable && !wide && <ChevronRightIcon aria-hidden className={cn('size-4 shrink-0 opacity-50 transition-transform duration-150', open && 'rotate-90')} />}
			</div>
			<div className="mt-2 grid items-center gap-x-2.5 gap-y-2.5" style={{ gridTemplateColumns: wide ? '40px minmax(0,1fr) 44px 136px' : '40px minmax(0,1fr) 44px 118px' }}>
				{row.kind === 'windows' && row.gauges.map((g) => <GaugeLine key={g.minutes} g={g} now={now} timeZone={timeZone} weeklyRunsOut={g.minutes === 300 ? (row.view?.fiveHourAllowance?.weeklyRunsOut ?? null) : null} />)}
				{row.kind === 'windows' && row.modelCaps.map((c) => <ModelCapLine key={c.model} c={c} now={now} timeZone={timeZone} />)}
				{row.kind === 'monthly' && <PeriodLine m={row.month} />}
				{row.kind === 'payg' && (
					<>
						<span className="col-span-2 text-xs text-muted-foreground">{row.sub.ownCostUsd !== null ? 'Charged in total' : 'This month'}</span>
						<span className="col-span-2 text-right text-[13px] font-semibold tabular-nums">{row.sub.ownCostUsd !== null ? formatUsd(row.sub.ownCostUsd) : priced(row.month) || row.month.tokens === 0 ? (
								<>
									{formatUsd(row.month.usd)}
									<AlsoUnpriced tokens={row.month.unpricedTokens} />
								</>
							) : (
								<NoPrice tokens={row.month.tokens} />
							)}
						</span>
					</>
				)}
			</div>
		</>
	)
	// The name is the toggle; its ::after covers the row, so the whole row takes the click. The reading mark sits above it.
	return <div className={cn('relative rounded-lg px-2 py-3', expandable && 'cursor-pointer transition-[background-color] duration-100 hover:bg-muted/60', open && wide && 'bg-muted/70')}>{body}</div>
}

function RowAside({ row, now }: { row: LimitRow; now: number }) {
	if (row.kind === 'payg') return <>pay per token</>
	if (row.kind === 'monthly') {
		const m = row.month
		if (m.unit === 'usd' && !priced(m.spent) && m.spent.tokens > 0) return <>monthly cost</>
		return m.cap === null ? (
			<>
				<b className="font-semibold text-foreground">{formatUsd(m.spent.usd)}</b> this month, no cap set
				<AlsoUnpriced tokens={m.spent.unpricedTokens} />
			</>
		) : (
			<>resets {shortDay(m.resetsOn)}</>
		)
	}
	const r = row.reading
	const source = SOURCE[r.source]
	const hint = READING_HINT[row.sub.harness] ?? ''
	if (r.at === null)
		return (
			<Basis kind="missing" explain={`No reading of this account's windows yet, so no percent is shown.${hint}`}>
				no reading
			</Basis>
		)
	const age = duration(now - r.at)
	const open = row.gauges.filter((g) => g.kind !== 'idle')
	if (open.length > 0 && open.every((g) => g.kind === 'none'))
		return (
			<Basis kind="missing" explain={`The last reading, from ${source}, is ${age} old, and the account may have been used since, so no percent is shown.${hint}`}>
				no current reading
			</Basis>
		)
	return (
		<>
			{source}, {age} ago
		</>
	)
}

const WarnIcon = () => <TriangleAlertIcon aria-label="warning" className="size-3.5 shrink-0 text-[var(--chart-warn-ink)]" fill="var(--chart-warn)" strokeWidth={2.25} />

function GaugeLine({ g, now, timeZone, weeklyRunsOut }: { g: Gauge; now: number; timeZone: string; weeklyRunsOut: WeeklyRunsOut | null }) {
	const name = g.minutes === 300 ? '5 h' : 'Week'
	const label = <span className="text-xs text-muted-foreground">{name}</span>
	if (g.kind === 'idle')
		return (
			<>
				{label}
				<Meter used={0} label={`${name} window, not started`} />
				<span className="text-right text-[13px] font-semibold tabular-nums">–</span>
				<span className="text-right text-xs text-muted-foreground tabular-nums">not started</span>
			</>
		)
	if (g.kind === 'none')
		return (
			<>
				{label}
				<span className="truncate text-xs text-muted-foreground tabular-nums">
					{g.spentUsd === null || g.window.startsAt === null ? (
						'no current reading'
					) : (
						<Basis
							kind="missing"
							explain={`No reading of this window since it opened${g.window.resetKnown ? '' : ` with this machine's first request at ${clock(g.window.startsAt, now, timeZone)}`}, so no percent. ${formatUsd(g.spentUsd)} is the API-equivalent cost of this machine's Claude requests in it, not a share of the limit.`}
						>
							{formatUsd(g.spentUsd)} here since {clock(g.window.startsAt, now, timeZone)}
						</Basis>
					)}
				</span>
				<span className="text-right text-[13px] font-semibold tabular-nums">–</span>
				<span className="text-right text-xs text-muted-foreground tabular-nums">resets {clock(g.resetsAt, now, timeZone)}</span>
			</>
		)
	const o = g.outcome
	return (
		<>
			{label}
			<Meter used={g.used} pace={g.pace} tone={g.tone} label={`${name} window used`} />
			<span className="text-right text-[13px] font-semibold tabular-nums">{Math.round(g.used)}%</span>
			<span className="text-right text-xs text-muted-foreground tabular-nums">
				{o.kind === 'used-up' && <span className="font-medium text-foreground">used up, resets {clock(o.resetsAt, now, timeZone)}</span>}
				{o.kind === 'runs-out' && (
					<span className="inline-flex items-center gap-1 font-medium text-foreground">
						<WarnIcon />
						out by {clock(o.at, now, timeZone)}
					</span>
				)}
				{o.kind === 'at-reset' && `→ ${Math.round(o.percent)}% at reset`}
				{o.kind === 'resets' && `resets ${clock(o.at, now, timeZone)}`}
			</span>
			{weeklyRunsOut !== null && (
				<span className="relative z-[1] col-span-3 col-start-2 -mt-1.5 text-[11px] text-muted-foreground tabular-nums">
					<Basis kind="estimated" explain={weeklyRunsOutExplain(weeklyRunsOut, now, timeZone)}>
						{Math.round(weeklyRunsOut.pointsLeft)}%
					</Basis>{' '}
					of this window left before the weekly limit (~${Math.round(weeklyRunsOut.usd)})
				</span>
			)}
		</>
	)
}

/** A weekly cap on one model, as the provider last read it: no estimate, so no projection. An old reading is a floor. */
function ModelCapLine({ c, now, timeZone }: { c: ModelCapGauge; now: number; timeZone: string }) {
	const percent = `${Math.round(c.used)}%`
	return (
		<>
			<span className="truncate text-xs text-muted-foreground" title={`${c.model} weekly cap`}>
				{c.model}
			</span>
			<Meter used={c.used} pace={c.pace} tone={c.tone} label={`${c.model} weekly cap used`} />
			<span className="text-right text-[13px] font-semibold tabular-nums">
				{c.holds ? (
					percent
				) : (
					<Basis kind="sample" explain={`Read ${duration(Math.max(0, now - c.at))} ago; a cap only fills until its reset, so it is at least this now.`}>
						≥{percent}
					</Basis>
				)}
			</span>
			<span className="text-right text-xs text-muted-foreground tabular-nums">
				{c.used >= 100 ? <span className="font-medium text-foreground">used up, resets {clock(c.resetsAt, now, timeZone)}</span> : c.holds ? `resets ${clock(c.resetsAt, now, timeZone)}` : `as of ${clock(c.at, now, timeZone)}`}
			</span>
		</>
	)
}

const weeklyRunsOutExplain = (w: WeeklyRunsOut, now: number, timeZone: string): string =>
	`What is left of the weekly window, about ${formatUsd(w.usd)} of API-equivalent use, converted into points of this 5 h window through the calibrated %/$ of each window. The weekly limit stops this window near ${Math.round(w.fiveHourPercent)}% used${w.at === null ? '' : `, around ${clock(w.at, now, timeZone)} at the current pace`}.`

/** 412M, 600M, 1.70B; dollars as `formatUsd`. */
export const amountText = (v: number, unit: Unit): string => (unit === 'usd' ? formatUsd(v) : formatTokens(v).replace(/ tok$/, ''))

const TOKENS_EXPLAIN = "A token cap counts every token kind: input, output, cache read and cache write. Only this machine's requests are counted here, so the real figure can be higher."

/** "412M of 600M tokens": the unit word of a token cap carries the explanation of what is counted. */
function UnitWord({ unit }: { unit: Unit }) {
	return unit === 'tokens' ? (
		<>
			{' '}
			<Basis kind="sample" explain={TOKENS_EXPLAIN}>
				tokens
			</Basis>
		</>
	) : null
}

function PeriodLine({ m }: { m: PeriodState }) {
	if (m.unit === 'usd' && !priced(m.spent) && m.spent.tokens > 0)
		return (
			<>
				<span className="text-xs text-muted-foreground">Period</span>
				<span className="col-span-3 text-right text-[13px] font-semibold">
					<NoPrice tokens={m.spent.tokens} />
				</span>
			</>
		)
	if (m.cap === null || m.cap <= 0)
		return (
			<>
				<span className="text-xs text-muted-foreground">Period</span>
				<span className="col-span-3 text-right text-[13px] font-semibold tabular-nums">{formatUsd(m.spent.usd)}</span>
			</>
		)
	const used = (m.used / m.cap) * 100
	const reached = m.used >= m.cap
	// Days to the reset date, today counted: the same distance "resets Dec 15" and "by Dec 15" name.
	const left = m.daysInPeriod - m.day + 1
	return (
		<>
			<span className="text-xs text-muted-foreground">Period</span>
			<Meter used={used} pace={(m.day / m.daysInPeriod) * 100} tone={reached ? 'crit' : m.outOn !== null ? 'warn' : 'ok'} label={`Period used of the cap, in ${m.unit === 'usd' ? 'dollars' : 'tokens'}`} />
			<span className="text-right text-[13px] font-semibold tabular-nums">{Math.round(used)}%</span>
			<span className="text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums">
				{reached ? (
					<span className="font-medium text-foreground">cap reached</span>
				) : m.outOn !== null ? (
					<span className="inline-flex items-center gap-1 font-medium text-foreground">
						<WarnIcon />
						out by {shortDay(m.outOn)}
					</span>
				) : (
					<>
						→ {Math.round((m.projected / m.cap) * 100)}% by {shortDay(m.resetsOn)}
					</>
				)}
			</span>
			<div className="pointer-events-none relative z-[1] col-span-4 text-xs text-muted-foreground tabular-nums [&_button]:pointer-events-auto">
				{amountText(m.used, m.unit)} of {amountText(m.cap, m.unit)}
				<UnitWord unit={m.unit} />
				{m.unit === 'usd' && <AlsoUnpriced tokens={m.spent.unpricedTokens} />}
				{!reached && ` · ${amountText(m.cap - m.used, m.unit)} left`}
				{' · '}
				<Basis kind="estimated" explain={`The last 7 days' pace, ${amountText(m.perDay, m.unit)} a day, carried to the reset.`}>
					{amountText(m.perDay, m.unit)}/day now
				</Basis>
				{` · ${left} ${left === 1 ? 'day' : 'days'} left`}
			</div>
		</>
	)
}

// ---------- detail ----------

function Detail(props: { row: LimitRow; hours: readonly HourRow[] | null; palette: ModelPalette; today: IsoDay; now: number; timeZone: string; wide: boolean }) {
	const { row } = props
	if (row.kind === 'windows') return <WindowsDetail {...props} row={row} />
	if (row.kind === 'monthly') return <PeriodDetail m={row.month} color={harnessColor(row.sub.harness)} today={props.today} now={props.now} timeZone={props.timeZone} wide={props.wide} />
	return null
}

type ColorBy = 'total' | 'model'

function WindowsDetail({ row, hours, palette, now, timeZone, wide }: { row: Extract<LimitRow, { kind: 'windows' }>; hours: readonly HourRow[] | null; palette: ModelPalette; now: number; timeZone: string; wide: boolean }) {
	const [colorBy, setColorBy] = useState<ColorBy>('total')
	const byModel = colorBy === 'model' && hours !== null
	const accent = harnessColor(row.sub.harness)
	const color = byModel ? 'var(--chart-n2)' : accent
	const open = row.gauges.filter((g): g is ReadingGauge => g.kind === 'reading')
	const anyEstimate = open.some((g) => g.window.points.some((p) => p.basis !== 'exact'))
	const fiveHourWindows = row.fiveHour ? (row.view?.fiveHourWindows ?? []) : []
	return (
		<div className="min-w-0">
			<div className="mb-2 flex flex-wrap items-center gap-2">
				<Seg<ColorBy>
					label="Windows"
					value={colorBy}
					onChange={setColorBy}
					options={[
						{ value: 'total', label: 'Total' },
						{ value: 'model', label: 'By model' },
					]}
				/>
				{byModel && (
					<span className="text-xs text-muted-foreground">
						<Basis kind="allocated" explain="The limit is not reported per model. Each model gets the window's use in proportion to its tokens in the hourly rows, matched by UTC hour. The provider's own weighting is unknown, so shares carry no decimals.">
							by tokens
						</Basis>
					</span>
				)}
			</div>
			<div className={cn('grid min-w-0 gap-x-6 gap-y-5', wide && open.length > 1 && 'grid-cols-2')}>
				{open.map((g) => (
					<WindowChart key={g.minutes} g={g} weeklyRunsOut={g.minutes === 300 ? (row.view?.fiveHourAllowance?.weeklyRunsOut ?? null) : null} subId={row.sub.id} color={color} byModel={byModel} hours={hours} palette={palette} fiveHourWindows={g.minutes === 10080 ? fiveHourWindows : []} perDay={!row.fiveHour} now={now} timeZone={timeZone} wide={wide} />
				))}
			</div>
			<div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
				<LineKey label="Measured" color={color} />
				{anyEstimate && <LineKey label="Estimated" dash="1 4" color={color} />}
				<LineKey label="At current pace" dash="5 4" color={color} />
				<LineKey label="Even pace" color="var(--chart-even)" />
				{(byModel || fiveHourWindows.length > 0) && (
					<span className="inline-flex items-center gap-1.5">
						<span className="inline-block h-2.5 w-2 rounded-[2px] bg-[var(--chart-n2)]" />
						{!row.fiveHour ? 'Days, by model' : byModel ? '5 h windows, by model' : '5 h windows'}
					</span>
				)}
			</div>
		</div>
	)
}

function WindowChart({ g, weeklyRunsOut, subId, color, byModel, hours, palette, fiveHourWindows, perDay, now, timeZone, wide }: { g: ReadingGauge; weeklyRunsOut: WeeklyRunsOut | null; subId: string; color: string; byModel: boolean; hours: readonly HourRow[] | null; palette: ModelPalette; fiveHourWindows: readonly FiveHourWindow[]; perDay: boolean; now: number; timeZone: string; wide: boolean }) {
	const frame = useChartFrame()
	const b = burndownOf(g.window, now)
	if (b === null) return null
	const five = g.minutes === 300
	const lines: TimeLine[] = [
		{ key: 'measured', points: b.measured, basis: 'measured', color, area: true },
		...(b.estimated.length > 1 ? [{ key: 'estimated', points: b.estimated, basis: 'estimated' as const, color }] : []),
		...(b.projection.length > 1 ? [{ key: 'projection', points: b.projection, basis: 'projection' as const, color }] : []),
	]
	const plotWidth = Math.max(120, frame.width - 46)
	const xTicks = timeTicks(b.x0, b.x1, plotWidth, timeZone, five ? 'hours' : 'days')
	const paceText = b.ahead === 0 ? 'on the even line' : `${Math.abs(b.ahead)} pts ${b.ahead > 0 ? 'ahead' : 'behind'}`
	const strip = byModel && hours !== null ? (perDay && !five ? dayStrip(g, b.x0, b.x1, subId, hours, palette, now, timeZone) : modelStrip(g, b.x0, b.x1, subId, hours, palette, fiveHourWindows, now, timeZone)) : five || fiveHourWindows.length === 0 ? undefined : totalStrip(fiveHourWindows, timeZone)
	const pace = g.window.pace
	const rule = weeklyRunsOut === null ? undefined : { y: 100 - weeklyRunsOut.fiveHourPercent, at: weeklyRunsOut.at, label: weeklyRunsOut.at === null ? 'weekly runs out' : `weekly runs out ~${clock(weeklyRunsOut.at, now, timeZone)}` }
	const split = byModel && hours !== null ? allocate(tokensByModel(hours, subId, b.x0, Math.min(now, b.x1)), g.used) : null
	const hover = (x: number): ReactNode => {
		if (x > b.now) {
			const perHour = pace.currentPctPerHour
			if (perHour === null) return <TipRow label={clock(x, now, timeZone)} value="no pace yet" />
			return <TipRow label={clock(x, now, timeZone)} value={`~${Math.max(0, Math.round(b.left - ((x - b.now) / HOUR_MS) * perHour))}% left at this pace`} />
		}
		const all = [...b.measured.map((p) => ({ ...p, est: false })), ...b.estimated.slice(1).map((p) => ({ ...p, est: true }))]
		const p = all.reduce((best, q) => (Math.abs(q.x - x) < Math.abs(best.x - x) ? q : best), all[0]!)
		return <TipRow label={clock(p.x, now, timeZone)} value={`${p.est ? '~' : ''}${Math.round(p.y)}% left`} />
	}
	return (
		<div ref={frame.ref} className="min-w-0">
			<div className="flex flex-wrap items-baseline gap-x-2">
				<h3 className="text-xs font-semibold">{five ? '5 h window' : 'Weekly window'}</h3>
				{pace.currentPctPerHour !== null && g.outcome.kind !== 'used-up' && (
					<span className="text-[11px] text-muted-foreground tabular-nums">
						{rate(pace.currentPctPerHour)}/h now{pace.sustainablePctPerHour !== null && `, ${rate(pace.sustainablePctPerHour)}/h lasts to the reset`}
					</span>
				)}
			</div>
			{frame.width > 0 && (
				<TimeChart
					x={[b.x0, b.x1]}
					y={[0, 100]}
					lines={lines}
					even={b.even}
					now={b.now}
					xTicks={xTicks}
					yTicks={[0, 50, 100].map((t) => ({ at: t, label: `${t}%` }))}
					gap={{ x: b.now, from: b.evenLeft, to: b.left, tone: 'ok' }}
					callout={{ x: b.now, y: b.left, text: `${Math.round(b.left)}% left, ${paceText}` }}
					rule={rule}
					strip={strip}
					hover={hover}
					height={wide ? 190 : 160}
					label={`${five ? '5 h' : 'Weekly'} window: ${Math.round(b.left)}% left, ${paceText}${rule === undefined ? '' : `; ${rule.label}`}`}
					width={frame.width}
				/>
			)}
			{split !== null && <ModelSplit split={split} palette={palette} />}
		</div>
	)
}

const rate = (v: number) => `${v < 10 ? v.toFixed(1) : Math.round(v)}%`

function totalStrip(windows: readonly FiveHourWindow[], timeZone: string): StripBar[] {
	const shares = stripShares(windows)
	return windows.map((w, i) => {
		const label = `5 h window, ${dayClock(w.startsAt, timeZone)}`
		const weekly = w.weeklyUsedPercent === null ? 'weekly use n/a' : `${allocatedText(w.weeklyUsedPercent)} of weekly`
		return {
			from: w.startsAt,
			to: w.endsAt,
			share: shares[i]!,
			label,
			estimated: w.basis !== 'exact',
			tip: (
				<div>
					<div className="font-medium">{label}</div>
					<TipRow label="Weekly" value={weekly} />
					{w.peakFiveHourPercent !== null && <TipRow label="5 h peak" value={`${Math.round(w.peakFiveHourPercent)}%`} />}
				</div>
			),
		}
	})
}

function partsOf(tokens: ReadonlyMap<string, number>, palette: ModelPalette) {
	const total = [...tokens.values()].reduce((a, b) => a + b, 0)
	if (!(total > 0)) return []
	return palette.order([...tokens.keys()].filter((m) => tokens.get(m)! > 0)).map((m) => ({ key: m, label: modelLabel(m), color: palette.color(m), ring: palette.ring(m), share: tokens.get(m)! / total }))
}

function splitTip(title: string, tokens: ReadonlyMap<string, number>, used: number, palette: ModelPalette) {
	const split = allocate(tokens, used)
	return (
		<div>
			<div className="font-medium">{title}</div>
			{split.map((s) => (
				<TipRow key={s.model} color={palette.color(s.model)} ring={palette.ring(s.model)} label={modelLabel(s.model)} value={allocatedText(s.percent)} />
			))}
			{split.length === 0 && <div style={{ color: 'var(--chart-ink-3)' }}>No hourly rows</div>}
			<div style={{ color: 'var(--chart-ink-3)' }}>by tokens</div>
		</div>
	)
}

/**
 * By model. Week: each 5 h window, its height its weekly share, split by the models' tokens in it. 5 h window: one bar
 * per hour of the measured stretch, its height that hour's tokens against the busiest hour. A bar with no hourly rows
 * stays grey, so a gap in the rows never reads as no use.
 */
function modelStrip(g: ReadingGauge, x0: number, x1: number, subId: string, hours: readonly HourRow[], palette: ModelPalette, windows: readonly FiveHourWindow[], now: number, timeZone: string): StripBar[] {
	if (g.minutes === 10080) {
		const shares = stripShares(windows)
		return windows.map((w, i) => {
			const tokens = tokensByModel(hours, subId, w.startsAt, Math.min(now, w.endsAt))
			const parts = partsOf(tokens, palette)
			const label = `5 h window, ${dayClock(w.startsAt, timeZone)}`
			const used = w.weeklyUsedPercent ?? 0
			if (parts.length === 0) return { from: w.startsAt, to: w.endsAt, share: shares[i]!, label, estimated: true, tip: <TipRow label={label} value="no hourly rows" /> }
			return { from: w.startsAt, to: w.endsAt, share: shares[i]!, label, parts, tip: splitTip(`${label}, ${allocatedText(used)} of weekly`, tokens, used, palette) }
		})
	}
	const end = Math.min(now, x1)
	const perHour: { from: number; tokens: Map<string, number>; total: number }[] = []
	for (let t = Math.floor(x0 / HOUR_MS) * HOUR_MS; t < end; t += HOUR_MS) {
		const tokens = tokensByModel(hours, subId, t, t + HOUR_MS)
		perHour.push({ from: t, tokens, total: [...tokens.values()].reduce((a, b) => a + b, 0) })
	}
	const all = perHour.reduce((a, h) => a + h.total, 0)
	const peak = Math.max(1e-9, ...perHour.map((h) => h.total))
	return perHour
		.filter((h) => h.total > 0)
		.map((h) => {
			const used = (h.total / all) * g.used
			const label = clock(h.from, now, timeZone)
			return { from: Math.max(x0, h.from), to: Math.min(x1, h.from + HOUR_MS), share: h.total / peak, label, parts: partsOf(h.tokens, palette), tip: splitTip(`${label}, ${allocatedText(used)} of the window`, h.tokens, used, palette) }
		})
}

/**
 * By model on a plan with no 5 h window: one bar per local day of the week, its height that day's tokens against the
 * busiest day. Each hourly row counts in the day its hour starts in, so a half-hour zone does not count it twice. A day
 * with no rows has no bar: unlike a 5 h window, nothing says there was use in it.
 */
function dayStrip(g: ReadingGauge, x0: number, x1: number, subId: string, hours: readonly HourRow[], palette: ModelPalette, now: number, timeZone: string): StripBar[] {
	const end = Math.min(now, x1)
	const starts = dayStarts(x0, end, timeZone)
	const days = starts.map((from, i) => ({ from, to: starts[i + 1] ?? end, tokens: new Map<string, number>(), total: 0 }))
	for (const r of hours) {
		if (r.subscription !== subId || r.at < x0 - HOUR_MS || r.at >= end) continue
		const at = Math.max(r.at, x0)
		const d = days.findLast((day) => day.from <= at)
		if (d === undefined) continue
		const t = rowTokens(r)
		d.tokens.set(r.model, (d.tokens.get(r.model) ?? 0) + t)
		d.total += t
	}
	const all = days.reduce((a, d) => a + d.total, 0)
	const peak = Math.max(1e-9, ...days.map((d) => d.total))
	return days
		.filter((d) => d.total > 0)
		.map((d) => {
			const used = (d.total / all) * g.used
			const label = dayLabel(d.from, timeZone)
			return { from: d.from, to: d.to, share: d.total / peak, label, parts: partsOf(d.tokens, palette), tip: splitTip(`${label}, ${allocatedText(used)} of weekly`, d.tokens, used, palette) }
		})
}

function ModelSplit({ split, palette }: { split: readonly { model: string; percent: number }[]; palette: ModelPalette }) {
	if (split.length === 0) return null
	return (
		<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
			{split.map((s) => (
				<span key={s.model} className="inline-flex items-center gap-1.5 whitespace-nowrap">
					<Swatch color={palette.color(s.model)} ring={palette.ring(s.model)} />
					{modelLabel(s.model)}
					<b className="font-semibold text-foreground">{allocatedText(s.percent)}</b>
				</span>
			))}
		</div>
	)
}

function PeriodDetail({ m, color, now, timeZone, wide }: { m: PeriodState; color: string; today: IsoDay; now: number; timeZone: string; wide: boolean }) {
	const frame = useChartFrame()
	const midnight = (day: IsoDay) => {
		const d = parseDay(day)
		return localMidnight(d.getFullYear(), d.getMonth() + 1, d.getDate(), timeZone)
	}
	const start = midnight(m.start)
	const end = midnight(m.resetsOn)
	const dayEnd = (i: number) => Math.min(now, midnight(addDays(m.start, i)))
	const cap = m.cap !== null && m.cap > 0 ? m.cap : null
	// With a cap the chart is a burndown in percent of the cap left, like the window charts; without one, the running total.
	const y = (v: number) => (cap === null ? v : 100 - Math.min(100, (v / cap) * 100))
	const spent: { x: number; y: number }[] = [{ x: start, y: y(0) }, ...m.cumulative.map((v, i) => ({ x: dayEnd(i + 1), y: y(v) }))]
	const last = spent.at(-1)!
	const usedLast = m.cumulative.at(-1) ?? 0
	const over = cap !== null && usedLast >= cap
	// The projection ends where the 7-day pace reaches the cap, at the exact time the hover reads, not the rounded `outOn` day.
	const projectionEnd = cap !== null && !over && m.projected > cap && m.perDay > 0 ? { x: Math.min(end, last.x + ((cap - usedLast) / m.perDay) * DAY_MS), y: 0 } : { x: end, y: y(m.projected) }
	const top = cap === null ? Math.max(m.projected, last.y) * 1.08 || 1 : 100
	const lines: TimeLine[] = [
		{ key: 'spent', points: spent, basis: 'measured', color, area: true },
		{ key: 'projection', points: [last, projectionEnd], basis: 'projection', color },
	]
	const ticks = [0, 7, 14, 21, 28]
		.filter((n) => n < m.daysInPeriod)
		.map((n, i, all) => {
			const day = addDays(m.start, n)
			const monthChanged = i === 0 || parseDay(day).getMonth() !== parseDay(addDays(m.start, all[i - 1]!)).getMonth()
			return { at: midnight(day) + DAY_MS / 2, label: monthChanged ? shortDay(day) : String(parseDay(day).getDate()) }
		})
	const fmt = (v: number) => (m.unit === 'usd' ? (v >= 1000 ? `$${Math.round(v / 100) / 10}K` : `$${Math.round(v)}`) : amountText(v, 'tokens'))
	const dayAt = (x: number) => Math.max(0, Math.min(m.daysInPeriod - 1, Math.floor((x - start) / DAY_MS)))
	const evenLeft = 100 * (1 - (last.x - start) / Math.max(1, end - start))
	const ahead = Math.round(last.y - evenLeft)
	const paceText = ahead === 0 ? 'on the even line' : `${Math.abs(ahead)} pts ${ahead > 0 ? 'ahead' : 'behind'}`
	const title = m.resetDay === 1 ? 'This month' : 'This period'
	const at = (v: number) => (cap === null ? amountText(v, m.unit) : v > cap ? `${amountText(v - cap, m.unit)} over the cap` : `${Math.round(y(v))}% left`)
	return (
		<div ref={frame.ref} className="min-w-0">
			<div className="flex flex-wrap items-baseline gap-x-2">
				<h3 className="text-xs font-semibold">{title}</h3>
				<span className="text-[11px] text-muted-foreground tabular-nums">
					<Basis kind="estimated" explain={`${amountText(m.perDay, m.unit)} a day over the last 7 days, carried to the reset.`}>
						{amountText(m.projected, m.unit)} by {shortDay(m.resetsOn)}
					</Basis>
					{cap !== null && `, ${m.projected > cap ? `${amountText(m.projected - cap, m.unit)} over` : `${amountText(cap - m.projected, m.unit)} under`} the cap`}
				</span>
			</div>
			{frame.width > 0 && (
				<TimeChart
					x={[start, end]}
					y={[0, top]}
					lines={lines}
					even={cap === null ? undefined : [{ x: start, y: 100 }, { x: end, y: 0 }]}
					now={now}
					xTicks={ticks}
					yTicks={cap === null ? [0, top / 2, top].map((v) => ({ at: v, label: fmt(v) })) : [0, 50, 100].map((t) => ({ at: t, label: `${t}%` }))}
					gap={cap === null ? undefined : { x: last.x, from: evenLeft, to: last.y, tone: 'ok' }}
					callout={{ x: last.x, y: last.y, text: cap === null ? amountText(usedLast, m.unit) : over ? `cap used up, ${amountText(usedLast - cap, m.unit)} over` : `${Math.round(last.y)}% left, ${paceText}` }}
					hover={(x) => {
						const i = Math.min(m.cumulative.length - 1, dayAt(x))
						return x > now ? <TipRow label={shortDay(addDays(m.start, dayAt(x)))} value={`~${at(usedLast + ((x - now) / DAY_MS) * m.perDay)} at this pace`} /> : <TipRow label={shortDay(addDays(m.start, i))} value={at(m.cumulative[i] ?? 0)} />
					}}
					height={wide ? 190 : 160}
					label={`${title}: ${cap === null ? `${amountText(usedLast, m.unit)} used, in ${m.unit === 'usd' ? 'dollars' : 'tokens'}` : `${amountText(usedLast, m.unit)} of ${amountText(cap, m.unit)}, ${over ? 'cap used up' : `${Math.round(last.y)}% left, ${paceText}`}`}`}
					width={frame.width}
				/>
			)}
			<div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
				<LineKey label={cap === null ? 'Used so far' : 'Cap left'} color={color} />
				<LineKey label="At the 7-day pace" dash="5 4" color={color} />
				{cap !== null && <LineKey label="Even pace" color="var(--chart-even)" />}
			</div>
		</div>
	)
}
