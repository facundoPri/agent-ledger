import type { CorePart } from '../../../src/engine/snapshot.ts'
import { PanelErrorBoundary } from '@/components/error-boundary'
import { ModelsScreen } from '@/screens/models'
import { PlanScreen } from '@/screens/plan'
import { ReposScreen } from '@/screens/repos'
import { SessionsScreen } from '@/screens/sessions'
import { SettingsScreen } from '@/screens/settings'
import { ToolsScreen } from '@/screens/tools'
import { NarrowFilters, WideFilters } from './filter-bar'
import { useMemo } from 'react'
import { usePlan } from '@/screens/plan/use-plan'
import type { Filters, IsoDay } from './filters'
import { Footer } from './footer'
import { Nav, SettingsLink } from './nav'
import { routeHref, routeScreen, type Route } from './route'
import { EmptyLedger, type ScreenProps } from './screen'
import { resolveFilters, shellSnapshotFromCore, type ResolvedFilters, type ShellSnapshot } from './snapshot'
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

/** A window preset: the screens get `core` cut to the window, from the hourly part, once it lands. */
function WindowScreen(props: ScreenProps) {
	const hourly = useSnapshotPart('hourly')
	const part = hourly.kind === 'ready' ? hourly.part : null
	const core = useMemo(() => (part === null ? null : windowCore(props.core, part, props.filters.range)), [props.core, part, props.filters.range])
	const snapshot = useMemo(() => (core === null ? null : shellSnapshotFromCore(core)), [core])
	if (hourly.kind === 'error') return <p className="text-sm text-muted-foreground">The hours of this window could not be read ({hourly.errorName}).</p>
	if (core === null || snapshot === null) return <p className="text-sm text-muted-foreground">Reading the window…</p>
	return <Screen {...props} core={core} snapshot={snapshot} />
}

export function Shell({ route, filters, today, snapshot, core, onFilters }: ShellProps) {
	const plan = usePlan()
	const planData = plan.kind === 'ready' ? plan.plan : null
	const windows = useMemo(() => openWindows(planData, filters.harnesses, Date.now()), [planData, filters.harnesses])
	const resolved: ResolvedFilters = resolveFilters(snapshot, filters, today, windows)
	const fields = { snapshot, today, filters, resolved, windows, onChange: onFilters }
	const screenProps: ScreenProps = { route, filters: resolved, snapshot, core, plan, today, onFilters }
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
						resolved.range.window === undefined ? <Screen {...screenProps} /> : <WindowScreen {...screenProps} />
					)}
				</PanelErrorBoundary>
			</main>
			<Footer asOf={snapshot.asOf} pricesAsOf={core.pricesAsOf ?? null} dollars={resolved.unit === 'usd'} />
		</div>
	)
}
