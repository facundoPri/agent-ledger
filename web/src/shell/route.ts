import { useSyncExternalStore } from 'react'

export const SCREENS = [
	{ id: 'plan', label: 'Plan' },
	{ id: 'models', label: 'Models' },
	{ id: 'sessions', label: 'Sessions' },
	{ id: 'tools', label: 'Tools' },
	{ id: 'repos', label: 'Repos' },
] as const

export type ScreenId = (typeof SCREENS)[number]['id']

export type Route =
	| { readonly kind: 'screen'; readonly screen: ScreenId }
	/** Sessions filtered to the sessions linked to one PR, keyed `repo#number`. */
	| { readonly kind: 'screen'; readonly screen: 'sessions'; readonly pr: string }
	/** Tools with one slow call open in the drawer over it, so the table keeps its place. */
	| { readonly kind: 'screen'; readonly screen: 'tools'; readonly call: { readonly id: string; readonly spanId: string } }
	| { readonly kind: 'session'; readonly id: string }
	/** One request of a session, by its request id. */
	| { readonly kind: 'request'; readonly id: string; readonly req: string }
	| { readonly kind: 'call'; readonly id: string; readonly spanId: string }
	| { readonly kind: 'settings' }

export const DEFAULT_ROUTE: Route = { kind: 'screen', screen: 'plan' }

const isScreen = (value: string): value is ScreenId => SCREENS.some((s) => s.id === value)

/**
 * Reads `#<screen>`, `#sessions?pr=<repo%23number>`, `#sessions/<id>`, `#sessions/<id>/req/<requestId>`,
 * `#sessions/<id>/call/<spanId>`, `#tools/call/<sessionId>/<spanId>` and `#settings`. Anything else is Plan.
 */
export function parseHash(hash: string): Route {
	const [path = '', query, ...extra] = hash.replace(/^#\/?/, '').split('?')
	if (query !== undefined) {
		const match = /^pr=([^&=]+)$/.exec(query)
		if (path !== 'sessions' || extra.length > 0 || match === null) return DEFAULT_ROUTE
		try {
			return { kind: 'screen', screen: 'sessions', pr: decodeURIComponent(match[1]!) }
		} catch {
			return DEFAULT_ROUTE
		}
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
			if ('pr' in route) return `#sessions?pr=${enc(route.pr)}`
			if ('call' in route) return `#tools/call/${enc(route.call.id)}/${enc(route.call.spanId)}`
			return `#${route.screen}`
		case 'session':
			return `#sessions/${enc(route.id)}`
		case 'request':
			return `#sessions/${enc(route.id)}/req/${enc(route.req)}`
		case 'call':
			return `#sessions/${enc(route.id)}/call/${enc(route.spanId)}`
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
