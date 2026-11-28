import { useEffect, useState } from 'react'
import type { CorePart } from '../../../src/engine/snapshot.ts'
import { host } from '@/orca'

export type CoreState =
	| { readonly kind: 'loading' }
	| { readonly kind: 'error'; readonly errorName: string }
	| { readonly kind: 'ready'; readonly core: CorePart }

/**
 * The snapshot's `core` part, asked for again on `ledger.changed` with the version held, so an unchanged snapshot
 * costs no data. A reply older than the last one asked for is dropped.
 */
export function useCorePart(): CoreState {
	const [state, setState] = useState<CoreState>({ kind: 'loading' })
	useEffect(() => {
		let live = true
		let asked = 0
		let held: CorePart | null = null
		const load = async () => {
			const ask = ++asked
			try {
				const answer = await host.request('snapshot', { part: 'core', version: held?.version ?? null })
				if (!live || ask !== asked) return
				if (answer.status === 'error' && answer.part === null) {
					if (held === null) setState({ kind: 'error', errorName: answer.errorName })
					return
				}
				if (answer.part === null || answer.part.part !== 'core') return
				held = answer.part
				setState({ kind: 'ready', core: answer.part })
			} catch (error) {
				if (live && ask === asked && held === null) setState({ kind: 'error', errorName: error instanceof Error ? error.name : 'Error' })
			}
		}
		void load()
		const changed = host.on('ledger.changed', () => void load())
		return () => {
			live = false
			changed.dispose()
		}
	}, [])
	return state
}
