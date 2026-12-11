// The call drill on Tools: the one component the session shows, opened over the table with one way on into the session.
import { renderToString } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import type { SpanDetail } from '../../../../src/engine/session-detail.ts'
import { CallDrill } from '../sessions/drill'
import { CallDrawer, sessionLinkFor } from '../tools'

// The drawer reads the host through `useSessionAnswer`; outside a browser its import would open an EventSource.
vi.mock('@/orca', () => ({ host: {} }))

const call: SpanDetail = {
	kind: 'span',
	version: 'v',
	sessionId: 's1',
	id: 'sp2',
	thread: 't0',
	threadLabel: 'main',
	tool: 'Bash',
	cls: 'git',
	family: 'shell',
	shape: 'git log --oneline',
	mcpTool: null,
	start: Date.UTC(2026, 10, 27, 10),
	end: Date.UTC(2026, 10, 27, 10, 0, 9),
	ms: 9000,
	background: false,
	failed: false,
	chained: false,
	resultChars: 4000,
	resultTokens: 1000,
	inputChars: 40,
	inputTokens: 10,
	inputUsd: 0.0002,
	resultUsd: 0.005,
	spawned: null,
	permissionSource: null,
	permissionWaitMs: null,
	subagentType: null,
	subagentModel: null,
	calledBy: 'r1',
	firstReadBy: 'r2',
	carriedBy: 3,
	carryTokens: 3000,
	carryUsd: 0.01,
}

const text = (html: string) => html.replaceAll('<!-- -->', '')

describe('the call drawer on Tools', () => {
	test('shows a loading state inside the dialog and already offers the session', () => {
		const html = text(renderToString(<CallDrawer session="s 1" span="sp2" unit="usd" onClose={() => undefined} />))
		expect(html).toContain('<dialog')
		expect(html).toContain('aria-label="Loading the tool call"')
		expect(html).toContain('href="#sessions/s%201/call/sp2"')
		expect(html).toContain('Open session →')
	})

	test('shows the same call content as the session, with the session link as the only link out', () => {
		const footer = <a href="#sessions/s1">Open session →</a>
		const html = text(renderToString(<CallDrill state={{ kind: 'ready', answer: call, syncing: false }} unit="usd" hrefRequest={null} onClose={() => undefined} footer={footer} />))
		expect(html).toContain('git log --oneline')
		expect(html).toMatch(/Carried.*re-read by 3 later requests/)
		expect(html).not.toContain('Asked for by')
		expect([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual(['#sessions/s1'])
	})

	test('leads with how long it took and what it cost, then splits the cost, in the chosen unit only', () => {
		const render = (unit: 'usd' | 'tokens') => text(renderToString(<CallDrill state={{ kind: 'ready', answer: call, syncing: false }} unit={unit} hrefRequest={null} onClose={() => undefined} />)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
		const usd = render('usd')
		expect(usd).toMatch(/9s took ~ \$0\.02 in context, estimated/)
		expect(usd).toMatch(/Arguments ~ &lt;\$0\.01 .* written by the model Result ~ \$0\.01 .* read into the context Carried ~ \$0\.01 .* re-read by 3 later requests/)
		expect(usd).not.toMatch(/\d tok/)
		const tokens = render('tokens')
		expect(tokens).toMatch(/~ 4\.01K tok in context/)
		expect(tokens).toMatch(/Arguments ~ 10 tok .* written by the model Result ~ 1\.00K tok .* read into the context Carried ~ 3\.00K tok/)
		expect(tokens).not.toContain('$')
	})

	test('in a session the requests stay links and there is no footer', () => {
		const html = text(renderToString(<CallDrill state={{ kind: 'ready', answer: call, syncing: false }} unit="usd" hrefRequest={(id) => `#sessions/s1/req/${id}`} onClose={() => undefined} />))
		expect(html).toContain('href="#sessions/s1/req/r1"')
		expect(html).toContain('href="#sessions/s1/req/r2"')
		expect(html).not.toContain('Open session')
	})

	test('says so when the call is gone or the part fails', () => {
		const gone = text(renderToString(<CallDrill state={{ kind: 'not_found' }} unit="usd" hrefRequest={null} onClose={() => undefined} footer={<a href="#sessions/s1">Open session →</a>} />))
		expect(gone).toContain('This tool call is not in the data any more.')
		const failed = text(renderToString(<CallDrill state={{ kind: 'error', errorName: 'Boom' }} unit="usd" hrefRequest={null} onClose={() => undefined} />))
		expect(failed).toContain('role="alert"')
		expect(failed).toContain('Could not read the tool call (Boom).')
	})
})

describe('where Open session goes', () => {
	const loading = { kind: 'loading' } as const
	const gone = { kind: 'not_found' } as const
	const ready = { kind: 'ready', answer: call, syncing: false } as const
	test('to the call while it may exist', () => {
		expect(sessionLinkFor(loading, loading, 's1', 'sp2')).toBe('#sessions/s1/call/sp2')
		expect(sessionLinkFor(ready, loading, 's1', 'sp2')).toBe('#sessions/s1/call/sp2')
	})
	test('to the session when only the call is gone', () => {
		expect(sessionLinkFor(gone, ready, 's1', 'sp2')).toBe('#sessions/s1')
	})
	test('nowhere when the session is gone or not known yet', () => {
		expect(sessionLinkFor(gone, gone, 's1', 'sp2')).toBeNull()
		expect(sessionLinkFor(gone, loading, 's1', 'sp2')).toBeNull()
	})
})
