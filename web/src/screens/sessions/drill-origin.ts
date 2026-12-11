import type { Route } from '@/shell/route'

/** The session a route is inside, or null for a screen that is not one of a session's own. */
export const sessionOf = (route: Route): string | null => (route.kind === 'session' || route.kind === 'request' || route.kind === 'call' || route.kind === 'agent' ? route.id : null)

/**
 * Whether closing the drill at `route` should step Back: only when it was reached from inside the same session's own
 * routes (the session, or another drill in it). A drill reached from Tools, another screen or a pasted link has no
 * session behind it, so closing replaces the hash with the session. `already` keeps the answer through drill-to-drill.
 */
export const drillCameFromSession = (prev: Route | null, route: Route, already: boolean): boolean =>
	route.kind === 'request' || route.kind === 'call' || route.kind === 'agent' ? already || (prev !== null && sessionOf(prev) === route.id) : false

/** Tracks one route at a time; seeing the same href again (an effect run twice) changes nothing. */
export interface OriginMemory {
	href: string | null
	route: Route | null
	came: boolean
}

export function seeRoute(memory: OriginMemory, route: Route, href: string): void {
	if (memory.href === href) return
	memory.came = drillCameFromSession(memory.route, route, memory.came)
	memory.route = route
	memory.href = href
}
