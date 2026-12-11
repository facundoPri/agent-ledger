import { useEffect, useMemo, useState } from 'react'
import { modelPalette } from '@/charts/palette'
import type { IsoDay } from '@/shell/filters'
import type { ScreenProps } from '@/shell/screen'
import { EmptyLedger, ScreenTitle } from '@/shell/screen'
import type { ResolvedFilters } from '@/shell/snapshot'
import { useSessionsPart } from '@/shell/use-sessions-part'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import type { CorePart, HourlyPart, SessionsPart } from '../../../src/engine/snapshot.ts'
import { LimitsSection } from './plan/limits'
import { coreRows, hourRows, limitsOf, spendingSubscriptions, subscriptionsFromCore, type UsageFilter } from './plan/model'
import { UsageSection } from './plan/usage'
import type { PlanState } from './plan/use-plan'
import { WhereItWent } from './plan/where'

const WIDE = '(min-width: 900px)'

function useWide(): boolean {
	const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia(WIDE).matches)
	useEffect(() => {
		const mq = window.matchMedia(WIDE)
		const on = () => setWide(mq.matches)
		on()
		mq.addEventListener('change', on)
		return () => mq.removeEventListener('change', on)
	}, [])
	return wide
}

/** The clock the meters and projections read, a minute at a time and at once when a hidden panel shows again. */
function useNow(): number {
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const tick = () => setNow(Date.now())
		const timer = setInterval(tick, 60_000)
		document.addEventListener('visibilitychange', tick)
		return () => {
			clearInterval(timer)
			document.removeEventListener('visibilitychange', tick)
		}
	}, [])
	return now
}

/** Plan's data: `core` from the shell, `hourly` and the `plan` answer asked for here, `sessions` only in wide. */
export function PlanScreen({ core, wholeCore, shellHourly = null, plan, filters, today, onFilters }: ScreenProps) {
	const wide = useWide()
	const now = useNow()
	const own = useSnapshotPart('hourly', shellHourly === null)
	return (
		<PlanBody core={core} wholeCore={wholeCore} hourly={shellHourly ?? (own.kind === 'ready' ? own.part : null)} plan={plan} filters={filters} today={today} now={now} wide={wide} onPickDay={(day) => onFilters({ range: { kind: 'exact', from: day, to: day } })} />
	)
}

/** Asks for the sessions part only while it renders, so a narrow panel never fetches it, and only the pages the range needs. */
function LiveWhereItWent(props: Omit<Parameters<typeof WhereItWent>[0], 'sessions'>) {
	const sessions = useSessionsPart(props.filter.range)
	return <WhereItWent {...props} sessions={sessions.kind === 'ready' ? sessions.part : null} />
}

export interface PlanBodyProps {
	readonly core: CorePart
	/** `core` whole when `core` is cut to a window: Limits are per account, right now, whatever the range. */
	readonly wholeCore?: CorePart
	readonly hourly: HourlyPart | null
	readonly plan: PlanState
	readonly filters: ResolvedFilters
	readonly today: IsoDay
	readonly now: number
	readonly wide: boolean
	readonly onPickDay: (day: IsoDay) => void
	/** Fixture sessions for the dev page and tests; omitted, "Where it went" asks for the part itself. */
	readonly sessions?: SessionsPart
}

export function PlanBody({ core, wholeCore = core, hourly, plan, filters, today, now, wide, onPickDay, sessions }: PlanBodyProps) {
	const rows = useMemo(() => coreRows(core), [core])
	const wholeRows = useMemo(() => (wholeCore === core ? rows : coreRows(wholeCore)), [wholeCore, core, rows])
	// A window with no use yet is not an empty ledger.
	const empty = wholeCore.daily.day.length === 0
	const hours = useMemo(() => (hourly === null ? null : hourRows(hourly)), [hourly])
	const filter: UsageFilter = useMemo(() => ({ range: filters.range, harnesses: filters.harnesses, repo: filters.repo }), [filters.range, filters.harnesses, filters.repo])
	const palette = useMemo(() => modelPalette(core.dims.model), [core])
	const spending = useMemo(() => spendingSubscriptions(wholeCore), [wholeCore])
	const planData = plan.kind === 'ready' ? plan.plan : null
	const limits = useMemo(() => {
		const data = planData ?? {
			claude: null,
			codex: null,
			budget: { cap: null } as never,
			windowsSource: { claude: { fiveHour: 'estimated' as const, weekly: 'estimated' as const, fiveHourAt: null, weeklyAt: null } },
			subscriptions: subscriptionsFromCore(wholeCore.subscriptions),
			errors: { cap: null, subscriptions: null },
		}
		// With no request there are no harnesses to filter by: the subscriptions found before any session all show.
		const shown = empty ? new Set(data.subscriptions.map((s) => s.harness)) : filters.harnesses
		return limitsOf(data, wholeRows, shown, spending, today, now)
	}, [planData, wholeCore.subscriptions, wholeRows, filters.harnesses, spending, today, now, empty])
	const timeZone = plan.kind === 'ready' ? plan.timeZone : core.timeZone
	const errorName = plan.kind === 'loading' ? null : plan.errorName
	return (
		<div className="space-y-7 pb-2">
			<ScreenTitle>Plan</ScreenTitle>
			{plan.kind === 'loading' ? (
				<div role="status" aria-label="Reading limits…" className="h-[104px] rounded-lg bg-muted" />
			) : (
				<LimitsSection limits={limits} hours={hours} palette={palette} repo={filters.repo} today={today} now={now} timeZone={timeZone} wide={wide} errorName={errorName} held={plan.kind === 'ready'} />
			)}
			{(!empty || plan.kind === 'loading' || limits.rows.length > 0 || limits.idle.length > 0) && <div className="h-px bg-border" />}
			{empty ? (
				<EmptyLedger />
			) : (
				<>
					<UsageSection rows={rows} hours={hours} filter={filter} unit={filters.unit} palette={palette} today={today} wide={wide} onPickDay={onPickDay} />
					{wide && (
						<>
							<div className="h-px bg-border" />
							{sessions === undefined ? <LiveWhereItWent rows={rows} filter={filter} unit={filters.unit} palette={palette} /> : <WhereItWent rows={rows} sessions={sessions} filter={filter} unit={filters.unit} palette={palette} />}
						</>
					)}
				</>
			)}
		</div>
	)
}
