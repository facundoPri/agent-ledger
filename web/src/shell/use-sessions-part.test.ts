import { describe, expect, test, vi } from 'vitest'
import { pageSessions } from '../../../src/engine/sessions-pages.ts'
import type { SessionsPart } from '../../../src/engine/snapshot.ts'
import type { SnapshotRequestInput, SnapshotResponse } from '../../../src/plugin/protocol.ts'
import type { PanelHost } from '@/orca'
// The real host opens an EventSource at import; the watcher gets its host passed in.
vi.mock('@/orca', () => ({ host: {} }))

import { watchSessionsPart } from './use-sessions-part'
import type { PartState } from './use-snapshot-part'

/** One session per month, newest first: three months of Sep, Oct and Nov 2026, one page each. */
function pagesOf(version: string): SessionsPart[] {
	const month = (m: number) => Date.UTC(2026, m, 15)
	const ends = [month(10), month(9), month(8)]
	const part = {
		part: 'sessions',
		version,
		builtAt: 1,
		dims: { harness: ['claude'], repo: [null], worktree: [null], folder: [null], model: ['m'], cls: [null], pr: [null], skill: [], repoResolution: [null] },
		sessions: { id: ends.map((_, i) => `s${i}`), harness: ends.map(() => 0), start: ends, end: ends },
	} as unknown as SessionsPart
	// A budget of 0 puts every month on a page of its own.
	return pageSessions(part, 0)
}

function fakeHost() {
	const pending: { input: SnapshotRequestInput; resolve: (answer: SnapshotResponse) => void }[] = []
	const handlers = new Set<() => void>()
	const source: Pick<PanelHost, 'request' | 'on'> = {
		request: ((_name: string, input: SnapshotRequestInput) => new Promise((resolve) => pending.push({ input, resolve }))) as never,
		on: (_event, handler) => {
			handlers.add(handler as () => void)
			return { dispose: () => handlers.delete(handler as () => void) }
		},
	}
	const answer = (i: number, pages: SessionsPart[]) => pending[i]!.resolve({ status: 'ready', version: pages[0]!.version, unchanged: false, part: pages[pending[i]!.input.page ?? 0]! })
	return { source, pending, answer, changed: () => handlers.forEach((h) => h()) }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const ids = (state: PartState<'sessions'>) => (state.kind === 'ready' ? state.part.sessions.id : null)
const fromMs = (month: number) => Date.UTC(2026, month, 1)

describe('watchSessionsPart', () => {
	test('asks only for the pages the range needs, and is ready when they all landed', async () => {
		const host = fakeHost()
		const pages = pagesOf('v1')
		expect(pages).toHaveLength(3)
		const states: PartState<'sessions'>[] = []
		const w = watchSessionsPart(host.source, (s) => states.push(s))
		w.setRange({ fromMs: fromMs(10), toMs: fromMs(11) })
		expect(host.pending[0]!.input).toEqual({ part: 'sessions', page: 0, version: null })
		host.answer(0, pages)
		await flush()
		// The newest month holds the range: no more pages to ask for.
		expect(host.pending).toHaveLength(1)
		expect(states.map(ids)).toEqual([['s0']])
	})

	test('a wider range reads as loading until the older pages land, never a part cut short', async () => {
		const host = fakeHost()
		const pages = pagesOf('v1')
		const states: PartState<'sessions'>[] = []
		const w = watchSessionsPart(host.source, (s) => states.push(s))
		w.setRange({ fromMs: fromMs(10), toMs: fromMs(11) })
		host.answer(0, pages)
		await flush()
		w.setRange({ fromMs: null, toMs: Number.POSITIVE_INFINITY })
		expect(states.at(-1)!.kind).toBe('loading')
		host.pending[1]!.resolve({ status: 'ready', version: 'v1', unchanged: true, part: null })
		await flush()
		expect(host.pending.slice(2).map((p) => p.input.page)).toEqual([1, 2])
		host.answer(2, pages)
		expect(states.at(-1)!.kind).toBe('loading')
		host.answer(3, pages)
		await flush()
		expect(ids(states.at(-1)!)?.slice().sort()).toEqual(['s0', 's1', 's2'])
		// Narrowing again needs nothing from the host.
		w.setRange({ fromMs: fromMs(10), toMs: fromMs(11) })
		expect(host.pending).toHaveLength(4)
		expect(ids(states.at(-1)!)).toEqual(['s0'])
	})

	test('pages of two versions are never joined: a version that moves between pages starts over', async () => {
		const host = fakeHost()
		const v1 = pagesOf('v1')
		const v2 = pagesOf('v2')
		const states: PartState<'sessions'>[] = []
		const w = watchSessionsPart(host.source, (s) => states.push(s))
		w.setRange({ fromMs: null, toMs: Number.POSITIVE_INFINITY })
		host.answer(0, v1)
		await flush()
		host.answer(1, v1)
		host.answer(2, v2)
		await flush()
		expect(states).toEqual([])
		expect(host.pending[3]!.input).toEqual({ part: 'sessions', page: 0, version: null })
	})

	test('a page the host has not got yet while it syncs waits for ledger.changed: no error, no retry', async () => {
		const host = fakeHost()
		const v1 = pagesOf('v1')
		const states: PartState<'sessions'>[] = []
		const w = watchSessionsPart(host.source, (s) => states.push(s))
		w.setRange({ fromMs: null, toMs: Number.POSITIVE_INFINITY })
		host.answer(0, v1)
		await flush()
		host.pending[1]!.resolve({ status: 'syncing', version: null, unchanged: false, part: null })
		host.answer(2, v1)
		await flush()
		expect(host.pending).toHaveLength(3)
		expect(states).toEqual([])
		host.changed()
		await flush()
		expect(host.pending[3]!.input).toEqual({ part: 'sessions', page: 0, version: null })
	})

	test('syncs that never stop cannot loop: three attempts, then an error, and nothing more until the next change', async () => {
		const host = fakeHost()
		const states: PartState<'sessions'>[] = []
		const w = watchSessionsPart(host.source, (s) => states.push(s))
		w.setRange({ fromMs: null, toMs: Number.POSITIVE_INFINITY })
		for (const [k, v] of ['v1', 'v2', 'v3'].entries()) {
			const pages = pagesOf(v)
			const first = 3 * k
			host.answer(first, pages)
			await flush()
			// Page 1 and 2 answer with the next version.
			const next = pagesOf(`${v}-moved`)
			host.answer(first + 1, next)
			host.answer(first + 2, next)
			await flush()
		}
		expect(states).toEqual([{ kind: 'error', errorName: 'SessionsPages' }])
		const asked = host.pending.length
		await flush()
		expect(host.pending).toHaveLength(asked)
		w.stop()
	})

	test('an answer from an older ask that lands after a newer one is dropped', async () => {
		const host = fakeHost()
		const v1 = pagesOf('v1')
		const v2 = pagesOf('v2')
		const states: PartState<'sessions'>[] = []
		const w = watchSessionsPart(host.source, (s) => states.push(s))
		w.setRange({ fromMs: fromMs(10), toMs: fromMs(11) })
		host.changed()
		host.answer(1, v2)
		await flush()
		host.answer(0, v1)
		await flush()
		expect(states).toHaveLength(1)
		expect(states[0]).toMatchObject({ kind: 'ready', part: { version: 'v2' } })
		w.stop()
	})

	test('a newer version keeps the part held on screen until all its pages landed', async () => {
		const host = fakeHost()
		const v1 = pagesOf('v1')
		const v2 = pagesOf('v2')
		const states: PartState<'sessions'>[] = []
		const w = watchSessionsPart(host.source, (s) => states.push(s))
		w.setRange({ fromMs: null, toMs: Number.POSITIVE_INFINITY })
		host.answer(0, v1)
		await flush()
		host.answer(1, v1)
		host.answer(2, v1)
		await flush()
		expect(states.map((s) => s.kind)).toEqual(['ready'])
		host.changed()
		host.answer(3, v2)
		await flush()
		expect(states).toHaveLength(1)
		host.answer(4, v2)
		host.answer(5, v2)
		await flush()
		expect(states.map((s) => s.kind)).toEqual(['ready', 'ready'])
		expect((states[1] as { part: { version: string } }).part.version).toBe('v2')
		w.stop()
	})
})
