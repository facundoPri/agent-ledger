import { describe, expect, test } from 'vitest'
import { parseHash, routeHref, type Route } from './route'

describe('hash routes', () => {
	const routes: Route[] = [
		{ kind: 'screen', screen: 'plan' },
		{ kind: 'screen', screen: 'models' },
		{ kind: 'screen', screen: 'sessions' },
		{ kind: 'screen', screen: 'tools' },
		{ kind: 'screen', screen: 'repos' },
		{ kind: 'session', id: 'abc-123' },
		{ kind: 'request', id: 'abc-123', idx: 7 },
		{ kind: 'call', id: 'abc-123', spanId: 'toolu_01/x y' },
		{ kind: 'settings' },
	]

	test.each(routes)('%o survives a round trip through the hash', (route) => {
		expect(parseHash(routeHref(route))).toEqual(route)
	})

	test('the documented hashes parse', () => {
		expect(parseHash('#sessions/s1/req/0')).toEqual({ kind: 'request', id: 's1', idx: 0 })
		expect(parseHash('#sessions/s1/call/sp9')).toEqual({ kind: 'call', id: 's1', spanId: 'sp9' })
		expect(parseHash('#settings')).toEqual({ kind: 'settings' })
	})

	test.each(['', '#', '#waste', '#cache', '#work', '#sessions/', '#sessions/s1/req/x', '#sessions/s1/other/1', '#plan/extra', '#%E0%A4%A'])('%s falls back to Plan', (hash) => {
		expect(parseHash(hash)).toEqual({ kind: 'screen', screen: 'plan' })
	})
})
