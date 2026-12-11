import { useEffect, useState } from 'react'
import type { SnapshotPart, SnapshotPartName } from '../../../src/engine/snapshot.ts'
import { host, type PanelHost } from '@/orca'

export type PartOf<N extends SnapshotPartName> = Extract<SnapshotPart, { part: N }>

export type PartState<N extends SnapshotPartName> =
	| { readonly kind: 'loading' }
	| { readonly kind: 'error'; readonly errorName: string }
	| { readonly kind: 'ready'; readonly part: PartOf<N> }

/**
 * Asks for one snapshot part, and again on `ledger.changed` with the version held, so an unchanged part costs no data.
 * A reply older than the last one asked for is dropped. An error keeps the part already held. Returns the stop.
 */
export function watchSnapshotPart<N extends SnapshotPartName>(source: Pick<PanelHost, 'request' | 'on'>, name: N, onState: (state: PartState<N>) => void): () => void {
	let live = true
	let asked = 0
	let held: PartOf<N> | null = null
	const load = async () => {
		const ask = ++asked
		try {
			const answer = await source.request('snapshot', { part: name, version: held?.version ?? null })
			if (!live || ask !== asked) return
			if (answer.status === 'error' && answer.part === null) {
				if (held === null) onState({ kind: 'error', errorName: answer.errorName })
				return
			}
			if (answer.part === null || answer.part.part !== name) return
			held = answer.part as PartOf<N>
			onState({ kind: 'ready', part: held })
		} catch (error) {
			if (live && ask === asked && held === null) onState({ kind: 'error', errorName: error instanceof Error ? error.name : 'Error' })
		}
	}
	void load()
	const changed = source.on('ledger.changed', () => void load())
	return () => {
		live = false
		changed.dispose()
	}
}

/**
 * One snapshot part for a screen, kept current on `ledger.changed`. A new `name` reads as loading until its part lands.
 * `enabled` false asks for nothing and reads as loading: another holder already watches the part.
 */
export function useSnapshotPart<N extends SnapshotPartName>(name: N, enabled = true): PartState<N> {
	const [held, setHeld] = useState<{ readonly name: N; readonly state: PartState<N> }>({ name, state: { kind: 'loading' } })
	useEffect(() => {
		if (!enabled) return
		// What was held before the pause may be old: wait for the new answer.
		setHeld({ name, state: { kind: 'loading' } })
		return watchSnapshotPart(host, name, (state) => setHeld({ name, state }))
	}, [name, enabled])
	return enabled && held.name === name ? held.state : { kind: 'loading' }
}
