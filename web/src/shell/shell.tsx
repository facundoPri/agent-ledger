import type { CorePart } from '../../../src/engine/snapshot.ts'
import { PanelErrorBoundary } from '@/components/error-boundary'
import { ModelsScreen } from '@/screens/models'
import { PlanScreen } from '@/screens/plan'
import { ReposScreen } from '@/screens/repos'
import { SessionsScreen } from '@/screens/sessions'
import { SettingsScreen } from '@/screens/settings'
import { ToolsScreen } from '@/screens/tools'
import { NarrowFilters, WideFilters } from './filter-bar'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { usePlan } from '@/screens/plan/use-plan'
import { isWindowPreset, type Filters, type IsoDay } from './filters'
import { Footer } from './footer'
import { Nav, SettingsLink } from './nav'
import { routeHref, routeScreen, type Route } from './route'
import { EmptyLedger, type ScreenProps } from './screen'
import { hasPrice, resolveFilters, shellSnapshotFromCore, type ResolvedFilters, type ShellSnapshot } from './snapshot'
import { useSnapshotPart } from './use-snapshot-part'
import { openWindows, windowCore } from './windows'
import { UnitToggle } from './unit-toggle'

interface ShellProps {
	readonly route: Route
	readonly filters: Filters
	/** The reader's local day, from the clock: "This month" follows it even when the data is older. */
	readonly today: IsoDay
	readonly snapshot: ShellSnapshot
	readonly core: CorePart
	readonly onFilters: (patch: Partial<Filters>) => void
}

/** Plan shows its own empty state: the subscriptions found before any session still show their limits. */
const isPlan = (route: Route): boolean => route.kind === 'screen' && route.screen === 'plan'

function Screen(props: ScreenProps) {
	switch (props.route.kind) {
		case 'settings':
			return <SettingsScreen {...props} />
		case 'session':
		case 'request':
		case 'call':
		case 'agent':
			return <SessionsScreen {...props} />
		case 'screen':
			switch (props.route.screen) {
				case 'plan':
					return <PlanScreen {...props} />
				case 'models':
					return <ModelsScreen {...props} />
				case 'sessions':
					return <SessionsScreen {...props} />
				case 'tools':
					return <ToolsScreen {...props} />
				case 'repos':
					return <ReposScreen {...props} />
			}
	}
}

/** The clock the open windows are checked against, a minute at a time, so a window stops being offered once it resets. */
function useMinute(): number {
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

/** The list screens read the range; Tools reads its own daily part, and a detail (a session, a call) no range. */
const readsCut = (route: Route): boolean => route.kind === 'screen' && route.screen !== 'tools'

export function Shell({ route, filters, today, snapshot, core, onFilters }: ShellProps) {
	const plan = usePlan()
	const now = useMinute()
	const planData = plan.kind === 'ready' ? plan.plan : null
	const windows = useMemo(() => openWindows(planData, filters.harnesses, now), [planData, filters.harnesses, now])
	const base = resolveFilters(snapshot, filters, today, windows)
	const span = base.range.window
	// With a window preset, the screens get `core` cut to the window from the hourly part (Tools keeps its own daily part).
	const hourly = useSnapshotPart('hourly', span !== undefined && readsCut(route))
	const hourlyPart = span !== undefined && hourly.kind === 'ready' ? hourly.part : null
	const cutRange = base.range
	const cut = useMemo(
		() => (hourlyPart === null || cutRange.window === undefined ? null : windowCore(core, hourlyPart, cutRange)),
		// The range is rebuilt each render; the window's bounds are what change the cut.
		[core, hourlyPart, cutRange.from, cutRange.window?.fromMs, cutRange.window?.toMs],
	)
	const cutSnapshot = useMemo(() => (cut === null ? null : shellSnapshotFromCore(cut)), [cut])
	const priced = cutSnapshot === null ? base.priced : hasPrice(cutSnapshot, base.range, base.harnesses, base.repo)
	const resolved: ResolvedFilters = { ...base, priced, unit: priced ? filters.unit : 'tokens' }
	const fields = { snapshot, windowSnapshot: cutSnapshot, today, filters, resolved, windows, onChange: onFilters }
	const screenProps: ScreenProps = { route, filters: resolved, snapshot: cutSnapshot ?? snapshot, core: cut ?? core, wholeCore: core, shellHourly: hourlyPart, plan, today, onFilters }
	const savedWindow = filters.range.kind === 'preset' && isWindowPreset(filters.range.preset)
	const waiting: ReactNode =
		!readsCut(route)
			? null
			: savedWindow && plan.kind === 'loading'
				? 'Loading the plan’s windows…'
				: span !== undefined && cut === null
					? hourly.kind === 'error'
						? `The hours of this window did not load (${hourly.errorName}).`
						: 'Loading the window…'
					: null
	const unit = <UnitToggle saved={filters.unit} priced={resolved.priced} onChange={(u) => onFilters({ unit: u })} />
	return (
		<div className="mx-auto flex min-h-screen w-full max-w-[1200px] min-w-0 flex-col px-3 pb-4">
			<header className="sticky top-0 z-10 -mx-3 flex flex-col gap-2 border-b bg-background px-3 py-2">
				<div className="flex min-w-0 items-center gap-2">
					<Nav current={routeScreen(route)} />
					<div className="ml-auto flex min-w-0 items-center gap-1.5">
						<div className="hidden min-w-0 items-center gap-1.5 min-[900px]:flex">
							<WideFilters {...fields} />
							{unit}
						</div>
						<SettingsLink current={route.kind === 'settings'} />
					</div>
				</div>
				<div className="flex min-w-0 items-center gap-2 min-[900px]:hidden">
					<NarrowFilters {...fields} />
					{unit}
				</div>
			</header>
			<main className="mt-3 min-w-0 flex-1">
				<PanelErrorBoundary resetKey={routeHref(route)}>
					{snapshot.repoDays.length === 0 && route.kind !== 'settings' && !isPlan(route) ? (
						<EmptyLedger />
					) : (
						waiting !== null ? (
							<p className="text-[13px] text-muted-foreground" role={hourly.kind === 'error' ? 'alert' : 'status'}>
								{waiting}
							</p>
						) : (
							<Screen {...screenProps} />
						)
					)}
				</PanelErrorBoundary>
			</main>
			<Footer asOf={snapshot.asOf} pricesAsOf={core.pricesAsOf ?? null} dollars={resolved.unit === 'usd'} />
		</div>
	)
}
