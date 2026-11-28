import { describe, expect, test, vi } from 'vitest'
import type { SnapshotRequestInput, SnapshotResponse } from '../../../src/plugin/protocol.ts'
import type { PanelHost } from '@/orca'
// The real host opens an EventSource at import; the watcher gets its host passed in.
vi.mock('@/orca', () => ({ host: {} }))

import { watchSnapshotPart, type PartState } from './use-snapshot-part'

const reposPart = (version: string) => ({ part: 'repos', version, builtAt: 1, dims: { day: [], repo: [], worktree: [], pr: [null] }, prs: [null], prDaily: {} }) as never

/** A host whose answers the test releases one by one, in any order. */
function fakeHost() {
	const pending: { input: SnapshotRequestInput; resolve: (answer: SnapshotResponse) => void; reject: (error: Error) => void }[] = []
	const handlers = new Set<() => void>()
	const source: Pick<PanelHost, 'request' | 'on'> = {
		request: ((_name: string, input: SnapshotRequestInput) => new Promise((resolve, reject) => pending.push({ input, resolve, reject }))) as never,
		on: (_event, handler) => {
			handlers.add(handler as () => void)
			return { dispose: () => handlers.delete(handler as () => void) }
		},
	}
	return { source, pending, changed: () => handlers.forEach((h) => h()), listeners: () => handlers.size }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('watchSnapshotPart', () => {
	test('asks for the part, then again with the version held on ledger.changed; unchanged keeps the part', async () => {
		const host = fakeHost()
		const states: PartState<'repos'>[] = []
		watchSnapshotPart(host.source, 'repos', (s) => states.push(s))
		expect(host.pending[0]!.input).toEqual({ part: 'repos', version: null })
		host.pending[0]!.resolve({ status: 'ready', version: 'v1', unchanged: false, part: reposPart('v1') })
		await flush()
		expect(states.map((s) => s.kind)).toEqual(['ready'])
		host.changed()
		expect(host.pending[1]!.input).toEqual({ part: 'repos', version: 'v1' })
		host.pending[1]!.resolve({ status: 'ready', version: 'v1', unchanged: true, part: null })
		await flush()
		expect(states).toHaveLength(1)
	})

	test('a reply older than the last ask is dropped', async () => {
		const host = fakeHost()
		const versions: string[] = []
		watchSnapshotPart(host.source, 'repos', (s) => s.kind === 'ready' && versions.push(s.part.version))
		host.changed()
		host.pending[1]!.resolve({ status: 'ready', version: 'new', unchanged: false, part: reposPart('new') })
		await flush()
		host.pending[0]!.resolve({ status: 'ready', version: 'old', unchanged: false, part: reposPart('old') })
		await flush()
		expect(versions).toEqual(['new'])
	})

	test('an error shows only while nothing is held', async () => {
		const host = fakeHost()
		const states: PartState<'repos'>[] = []
		watchSnapshotPart(host.source, 'repos', (s) => states.push(s))
		host.pending[0]!.resolve({ status: 'error', errorName: 'SqliteError', version: null, unchanged: false, part: null })
		await flush()
		expect(states).toEqual([{ kind: 'error', errorName: 'SqliteError' }])
		host.changed()
		host.pending[1]!.resolve({ status: 'ready', version: 'v2', unchanged: false, part: reposPart('v2') })
		await flush()
		host.changed()
		host.pending[2]!.reject(new TypeError('gone'))
		await flush()
		expect(states.map((s) => s.kind)).toEqual(['error', 'ready'])
	})

	test('after stop, no state and no listener are left', async () => {
		const host = fakeHost()
		const states: PartState<'repos'>[] = []
		const stop = watchSnapshotPart(host.source, 'repos', (s) => states.push(s))
		stop()
		expect(host.listeners()).toBe(0)
		host.pending[0]!.resolve({ status: 'ready', version: 'v1', unchanged: false, part: reposPart('v1') })
		await flush()
		expect(states).toEqual([])
	})
})
