import { useEffect, useMemo, useState } from 'react'
import { modelPalette } from '@/charts/palette'
import type { IsoDay } from '@/shell/filters'
import type { ScreenProps } from '@/shell/screen'
import { ScreenTitle } from '@/shell/screen'
import type { ResolvedFilters } from '@/shell/snapshot'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import type { CorePart, HourlyPart, SessionsPart } from '../../../src/engine/snapshot.ts'
import { LimitsSection } from './plan/limits'
import { coreRows, hourRows, limitsOf, matches, rowTokens, spendingSubscriptions, subscriptionsFromCore, type UsageFilter } from './plan/model'
import { UsageSection } from './plan/usage'
import { usePlan, type PlanState } from './plan/use-plan'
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

/** The clock the meters and projections read, a minute at a time. */
function useNow(): number {
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000)
		return () => clearInterval(timer)
	}, [])
	return now
}

/** Plan's data: `core` from the shell, `hourly` and the `plan` answer asked for here, `sessions` only in wide. */
export function PlanScreen({ core, filters, today, onFilters }: ScreenProps) {
	const wide = useWide()
	const now = useNow()
	const plan = usePlan()
	const hourly = useSnapshotPart('hourly')
	return (
		<PlanBody core={core} hourly={hourly.kind === 'ready' ? hourly.part : null} plan={plan} filters={filters} today={today} now={now} wide={wide} onPickDay={(day) => onFilters({ range: { kind: 'exact', from: day, to: day } })} />
	)
}

/** Asks for the sessions part only while it renders, so a narrow panel never fetches it. */
function LiveWhereItWent(props: Omit<Parameters<typeof WhereItWent>[0], 'sessions'>) {
	const sessions = useSnapshotPart('sessions')
	return <WhereItWent {...props} sessions={sessions.kind === 'ready' ? sessions.part : null} />
}

export interface PlanBodyProps {
	readonly core: CorePart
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

export function PlanBody({ core, hourly, plan, filters, today, now, wide, onPickDay, sessions }: PlanBodyProps) {
	const rows = useMemo(() => coreRows(core), [core])
	const hours = useMemo(() => (hourly === null ? null : hourRows(hourly)), [hourly])
	const filter: UsageFilter = useMemo(() => ({ range: filters.range, harnesses: filters.harnesses, repo: filters.repo }), [filters.range, filters.harnesses, filters.repo])
	// One palette for the screen: slots by tokens in the filter, so `$ | Tokens` never recolors a model.
	const palette = useMemo(() => modelPalette(rows.filter((r) => matches(r, filter)).map((r) => ({ model: r.model, tokens: rowTokens(r), priced: r.usd !== null && (r.harness === 'claude' || !filter.harnesses.has('claude')) }))), [rows, filter])
	const spending = useMemo(() => spendingSubscriptions(core), [core])
	const planData = plan.kind === 'ready' ? plan.plan : null
	const limits = useMemo(() => {
		const data = planData ?? {
			claude: null,
			codex: null,
			budget: { capUsd: null } as never,
			windowsSource: { claude: { fiveHour: 'estimated' as const, weekly: 'estimated' as const, fiveHourAt: null, weeklyAt: null } },
			subscriptions: subscriptionsFromCore(core.subscriptions),
			errors: { codexbar: null, cap: null, subscriptions: null },
		}
		return limitsOf(data, rows, filters.harnesses, spending, today, now)
	}, [planData, core.subscriptions, rows, filters.harnesses, spending, today, now])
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
			<div className="h-px bg-border" />
			<UsageSection rows={rows} hours={hours} filter={filter} unit={filters.unit} palette={palette} today={today} wide={wide} onPickDay={onPickDay} />
			{wide && (
				<>
					<div className="h-px bg-border" />
					{sessions === undefined ? <LiveWhereItWent rows={rows} filter={filter} unit={filters.unit} palette={palette} /> : <WhereItWent rows={rows} sessions={sessions} filter={filter} unit={filters.unit} palette={palette} />}
				</>
			)}
		</div>
	)
}
