import { describe, expect, test } from 'vitest'
import { parseHash, routeHref, type Route } from './route'

describe('hash routes', () => {
	const routes: Route[] = [
		{ kind: 'screen', screen: 'plan' },
		{ kind: 'screen', screen: 'models' },
		{ kind: 'screen', screen: 'sessions' },
		{ kind: 'screen', screen: 'tools' },
		{ kind: 'screen', screen: 'repos' },
		{ kind: 'screen', screen: 'sessions', pr: 'agent-ledger#46' },
		{ kind: 'screen', screen: 'sessions', pr: 'org/a b?c=d&e#7' },
		{ kind: 'screen', screen: 'tools', call: { id: 'abc-123', spanId: 'toolu_01/x y' } },
		{ kind: 'session', id: 'abc-123' },
		{ kind: 'request', id: 'abc-123', req: 'msg_01/a b:7' },
		{ kind: 'call', id: 'abc-123', spanId: 'toolu_01/x y' },
		{ kind: 'settings' },
	]

	test.each(routes)('%o survives a round trip through the hash', (route) => {
		expect(parseHash(routeHref(route))).toEqual(route)
	})

	test('the documented hashes parse', () => {
		expect(parseHash('#sessions/s1/req/msg_01')).toEqual({ kind: 'request', id: 's1', req: 'msg_01' })
		expect(parseHash('#sessions/s1/req/7'), 'an old row index opens the session').toEqual({ kind: 'session', id: 's1' })
		expect(parseHash('#sessions/s1/call/sp9')).toEqual({ kind: 'call', id: 's1', spanId: 'sp9' })
		expect(parseHash('#tools/call/s1/sp9')).toEqual({ kind: 'screen', screen: 'tools', call: { id: 's1', spanId: 'sp9' } })
		expect(parseHash('#settings')).toEqual({ kind: 'settings' })
		expect(parseHash('#sessions?pr=agent-ledger%2346')).toEqual({ kind: 'screen', screen: 'sessions', pr: 'agent-ledger#46' })
	})

	test.each(['', '#', '#waste', '#cache', '#work', '#sessions/', '#sessions/s1/req/', '#sessions/s1/other/1', '#tools/call', '#tools/call/s1', '#tools/call/s1/', '#tools/other/s1/sp9', '#plan/extra', '#%E0%A4%A', '#sessions?pr=', '#sessions?x=1', '#sessions?pr=a%231&x=1', '#repos?pr=a%231', '#sessions/s1?pr=a%231', '#sessions?pr=a?b', '#sessions?pr=%E0'])('%s falls back to Plan', (hash) => {
		expect(parseHash(hash)).toEqual({ kind: 'screen', screen: 'plan' })
	})
})
