import { useSyncExternalStore } from 'react'

export const SCREENS = [
	{ id: 'plan', label: 'Plan' },
	{ id: 'models', label: 'Models' },
	{ id: 'sessions', label: 'Sessions' },
	{ id: 'tools', label: 'Tools' },
	{ id: 'repos', label: 'Repos' },
] as const

export type ScreenId = (typeof SCREENS)[number]['id']

/**
 * What narrows the Sessions list beyond the global range, repo and harness. `pr` is keyed `repo#number`; `model` is
 * a session's top model; `q` is a text search. Absent: not filtered by it.
 */
export interface SessionsFilter {
	readonly q?: string
	readonly model?: string
	readonly wt?: string
	readonly pr?: string
	readonly folder?: string
}

export type Route =
	| { readonly kind: 'screen'; readonly screen: ScreenId }
	| ({ readonly kind: 'screen'; readonly screen: 'sessions' } & SessionsFilter)
	/** Tools with one slow call open in the drawer over it, so the table keeps its place. */
	| { readonly kind: 'screen'; readonly screen: 'tools'; readonly call: { readonly id: string; readonly spanId: string } }
	| { readonly kind: 'session'; readonly id: string }
	/** One request of a session, by its request id. */
	| { readonly kind: 'request'; readonly id: string; readonly req: string }
	| { readonly kind: 'call'; readonly id: string; readonly spanId: string }
	/** One subagent of a session, by its thread id. */
	| { readonly kind: 'agent'; readonly id: string; readonly thread: string }
	| { readonly kind: 'settings' }

export const DEFAULT_ROUTE: Route = { kind: 'screen', screen: 'plan' }

/** The order the params are written in, so one filter has one hash. */
const FILTER_KEYS = ['q', 'model', 'wt', 'pr', 'folder'] as const

/** The filter a Sessions list route carries; empty for every other route. */
export function sessionsFilterOf(route: Route): SessionsFilter {
	if (route.kind !== 'screen' || route.screen !== 'sessions') return {}
	const out: { -readonly [K in keyof SessionsFilter]: string } = {}
	for (const key of FILTER_KEYS) if (key in route && (route as SessionsFilter)[key] !== undefined) out[key] = (route as SessionsFilter)[key]!
	return out
}

export function sessionsHref(filter: SessionsFilter): string {
	const params = FILTER_KEYS.filter((k) => filter[k] !== undefined && filter[k] !== '').map((k) => `${k}=${encodeURIComponent(filter[k]!)}`)
	return params.length === 0 ? '#sessions' : `#sessions?${params.join('&')}`
}

function parseFilter(query: string): SessionsFilter | null {
	const out: { -readonly [K in keyof SessionsFilter]: string } = {}
	for (const pair of query.split('&')) {
		const match = /^([a-z]+)=([^&=]+)$/.exec(pair)
		const key = FILTER_KEYS.find((k) => k === match?.[1])
		if (match === null || key === undefined || key in out) return null
		try {
			out[key] = decodeURIComponent(match[2]!)
		} catch {
			return null
		}
	}
	return out
}

const isScreen = (value: string): value is ScreenId => SCREENS.some((s) => s.id === value)

/**
 * Reads `#<screen>`, `#sessions?q=&model=&wt=&pr=<repo%23number>&folder=` (any of them, each once), `#sessions/<id>`, `#sessions/<id>/req/<requestId>`,
 * `#sessions/<id>/call/<spanId>`, `#sessions/<id>/agent/<threadId>`, `#tools/call/<sessionId>/<spanId>` and `#settings`. Anything else is Plan.
 */
export function parseHash(hash: string): Route {
	const [path = '', query, ...extra] = hash.replace(/^#\/?/, '').split('?')
	if (query !== undefined) {
		const filter = path === 'sessions' && extra.length === 0 ? parseFilter(query) : null
		return filter === null ? DEFAULT_ROUTE : { kind: 'screen', screen: 'sessions', ...filter }
	}
	const parts = path.split('/').map((p) => {
		try {
			return decodeURIComponent(p)
		} catch {
			return ''
		}
	})
	const [head = '', id, sub, leaf] = parts
	if (head === 'settings' && parts.length === 1) return { kind: 'settings' }
	if (head === 'sessions' && id !== undefined && id !== '') {
		if (parts.length === 2) return { kind: 'session', id }
		// No request id is all digits: such a hash is an old row index, so it opens the session.
		if (parts.length === 4 && sub === 'req' && leaf !== undefined && /^\d+$/.test(leaf)) return { kind: 'session', id }
		if (parts.length === 4 && sub === 'req' && leaf !== undefined && leaf !== '') return { kind: 'request', id, req: leaf }
		if (parts.length === 4 && sub === 'call' && leaf !== undefined && leaf !== '') return { kind: 'call', id, spanId: leaf }
		if (parts.length === 4 && sub === 'agent' && leaf !== undefined && leaf !== '') return { kind: 'agent', id, thread: leaf }
		return DEFAULT_ROUTE
	}
	if (head === 'tools' && parts.length === 4 && id === 'call' && leaf !== undefined && sub !== undefined && sub !== '' && leaf !== '') return { kind: 'screen', screen: 'tools', call: { id: sub, spanId: leaf } }
	if (parts.length === 1 && isScreen(head)) return { kind: 'screen', screen: head }
	return DEFAULT_ROUTE
}

export function routeHref(route: Route): string {
	const enc = encodeURIComponent
	switch (route.kind) {
		case 'screen':
			if (route.screen === 'sessions') return sessionsHref(sessionsFilterOf(route))
			if ('call' in route) return `#tools/call/${enc(route.call.id)}/${enc(route.call.spanId)}`
			return `#${route.screen}`
		case 'session':
			return `#sessions/${enc(route.id)}`
		case 'request':
			return `#sessions/${enc(route.id)}/req/${enc(route.req)}`
		case 'call':
			return `#sessions/${enc(route.id)}/call/${enc(route.spanId)}`
		case 'agent':
			return `#sessions/${enc(route.id)}/agent/${enc(route.thread)}`
		case 'settings':
			return '#settings'
	}
}

/** The segment the navigation marks as current; Settings has none. */
export function routeScreen(route: Route): ScreenId | null {
	if (route.kind === 'screen') return route.screen
	if (route.kind === 'settings') return null
	return 'sessions'
}

function subscribe(onChange: () => void): () => void {
	window.addEventListener('hashchange', onChange)
	return () => window.removeEventListener('hashchange', onChange)
}

/** The route lives in `location.hash`, so every link is a history entry and Back walks them in order. */
export function useRoute(): Route {
	const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => '')
	return parseHash(hash)
}
