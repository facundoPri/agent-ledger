// Where closing a drill goes: Back only when the drill was opened from inside its own session, whether an effect ran once or twice.
import { describe, expect, test, vi } from 'vitest'
import { routeHref, type Route } from '@/shell/route'
import { drillCameFromSession, seeRoute, type OriginMemory } from './drill-origin'
import { seeToolsCall, type ToolsOrigin } from '../tools'

vi.mock('@/orca', () => ({ host: {} }))

const session: Route = { kind: 'session', id: 's1' }
const call: Route = { kind: 'call', id: 's1', spanId: 'sp2' }
const request: Route = { kind: 'request', id: 's1', req: '3' }
const toolsCall = { kind: 'screen', screen: 'tools', call: { id: 's1', spanId: 'sp2' } } as unknown as Route
const tools: Route = { kind: 'screen', screen: 'tools' }

describe('drillCameFromSession', () => {
	test('a call opened from its own session goes back, and so does a drill reached from another drill in it', () => {
		expect(drillCameFromSession(session, call, false)).toBe(true)
		expect(drillCameFromSession(request, call, true)).toBe(true)
	})
	test('a call reached from Tools, another session, no screen or a pasted link replaces', () => {
		expect(drillCameFromSession(toolsCall, call, false)).toBe(false)
		expect(drillCameFromSession({ kind: 'session', id: 's2' }, call, false)).toBe(false)
		expect(drillCameFromSession(null, call, false)).toBe(false)
	})
	test('a route that is not a drill never goes back', () => {
		expect(drillCameFromSession(call, session, true)).toBe(false)
	})
})

describe('seeRoute', () => {
	const run = (routes: Route[], twice: boolean) => {
		const m: OriginMemory = { href: null, route: null, came: false }
		for (const r of routes) {
			seeRoute(m, r, routeHref(r))
			if (twice) seeRoute(m, r, routeHref(r))
		}
		return m.came
	}
	test.each([false, true])('Tools to Open session lands on the call and closing replaces (effect twice: %s)', (twice) => {
		expect(run([tools, toolsCall, call], twice)).toBe(false)
	})
	test.each([false, true])('a pasted call link replaces (effect twice: %s)', (twice) => {
		expect(run([call], twice)).toBe(false)
	})
	test.each([false, true])('a call opened from the session detail goes back (effect twice: %s)', (twice) => {
		expect(run([session, call], twice)).toBe(true)
	})
})

describe('seeToolsCall', () => {
	const run = (keys: (string | null)[], twice: boolean) => {
		const m: ToolsOrigin = { seen: false, key: null, wasTable: false, came: false }
		for (const k of keys) {
			seeToolsCall(m, k)
			if (twice) seeToolsCall(m, k)
		}
		return m.came
	}
	test.each([false, true])('a call opened from the table goes back (effect twice: %s)', (twice) => {
		expect(run([null, 's1|sp2'], twice)).toBe(true)
	})
	test.each([false, true])('a pasted link replaces (effect twice: %s)', (twice) => {
		expect(run(['s1|sp2'], twice)).toBe(false)
	})
})
