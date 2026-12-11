import { ChevronLeftIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { CorePart, HourlyPart } from '../../../src/engine/snapshot.ts'
import type { PlanState } from '@/screens/plan/use-plan'
import type { Filters, IsoDay } from './filters'
import type { Route } from './route'
import type { ResolvedFilters, ShellSnapshot } from './snapshot'

/** What every screen gets from the shell: the route, the global filters, and the data they filter (`core` whole, `snapshot` summed for the shell). */
export interface ScreenProps {
	readonly route: Route
	readonly filters: ResolvedFilters
	readonly snapshot: ShellSnapshot
	/** `core`, or with a window preset, `core` cut to the window (`windowCore`). */
	readonly core: CorePart
	/** `core` whole, for what follows the account rather than the range (Plan's Limits). Defaults to `core`. */
	readonly wholeCore?: CorePart
	/** The hourly part when the shell holds it (a window preset), so a screen does not ask for it again. */
	readonly shellHourly?: HourlyPart | null
	/** The `plan` answer, asked for once by the shell: its windows drive the window presets, and Plan draws it. */
	readonly plan: PlanState
	readonly today: IsoDay
	/** Changes the saved global filters (Plan narrows the range to a clicked day). */
	readonly onFilters: (patch: Partial<Filters>) => void
}

/** The nav pill already names the screen, so its `h1` is for screen readers only. */
export function ScreenTitle({ children }: { children: ReactNode }) {
	return <h1 className="sr-only">{children}</h1>
}

/** A title for a page the nav does not name, such as one session. */
export function DetailTitle({ children }: { children: ReactNode }) {
	return <h1 className="text-[15px] font-semibold tracking-[-0.005em]">{children}</h1>
}

export function BackLink({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a href={href} className="-ml-1 mb-1 inline-flex min-h-7 items-center gap-0.5 rounded-sm pr-1 text-[13px] text-muted-foreground hover:text-foreground">
			<ChevronLeftIcon aria-hidden className="size-3.5" />
			{children}
		</a>
	)
}

/** What a screen says when the ledger has no request at all, whatever the filter. */
export function EmptyLedger() {
	return <p className="text-[13px] text-muted-foreground">No sessions yet. Run an agent, then come back.</p>
}
