import { useCallback, useEffect, useRef, useState } from 'react'
import type { PriceEdit, PriceRow, PricesRequestInput } from '../../../../src/plugin/protocol.ts'
import { host } from '@/orca'

export type PricesState =
	| { readonly kind: 'loading' }
	| { readonly kind: 'error'; readonly errorName: string }
	| {
			readonly kind: 'ready'
			readonly version: string
			readonly rows: readonly PriceRow[]
			readonly warnings: readonly string[]
			readonly checkedAt: number | null
			/** When this panel last saved a change, so the cost column can wait for the snapshot built after it. */
			readonly savedAt: number | null
	  }

export type SaveOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string }

const REBUILD_WAIT_MS = 120_000

const FILE_ERRORS: Readonly<Record<string, string>> = {
	PriceOverridesMalformed: 'prices.local.json is malformed',
	PriceOverridesUnreadable: 'prices.local.json cannot be read',
	JournalLockTimeoutError: 'Another save is running, try again',
}

/**
 * The price table with the owner's overrides. Reads on mount and on `ledger.changed`; an edit or reset answers the
 * table after the write. The worker answers `prices` requests in the order they arrive, so a later request's answer
 * already holds every earlier edit: an answer is applied only when it is newer than the last one applied.
 */
export function usePrices(): { state: PricesState; save: (edit: PriceEdit) => Promise<SaveOutcome>; reset: (model: string) => Promise<SaveOutcome> } {
	const [state, setState] = useState<PricesState>({ kind: 'loading' })
	const live = useRef(true)
	const asked = useRef(0)
	const applied = useRef(0)
	const held = useRef(false)

	const send = useCallback(async (input: PricesRequestInput): Promise<SaveOutcome> => {
		const ask = ++asked.current
		try {
			const answer = await host.request('prices', input)
			if (answer.status === 'error') {
				if (live.current && !held.current && ask > applied.current) setState({ kind: 'error', errorName: answer.errorName })
				// The file may have broken since the last read: read again so the chip and the lock show.
				if (live.current && (input.edit !== undefined || input.reset !== undefined)) void send({})
				return { ok: false, message: Object.hasOwn(FILE_ERRORS, answer.errorName) ? FILE_ERRORS[answer.errorName]! : `Not saved (${answer.errorName})` }
			}
			if (live.current && ask > applied.current) {
				applied.current = ask
				held.current = true
				const wrote = input.edit !== undefined || input.reset !== undefined
				setState((prev) => ({ kind: 'ready', version: answer.version, rows: answer.rows, warnings: answer.warnings, checkedAt: answer.checkedAt, savedAt: wrote ? Date.now() : prev.kind === 'ready' ? prev.savedAt : null }))
			}
			return { ok: true }
		} catch (error) {
			const name = error instanceof Error ? error.name : 'Error'
			if (live.current && !held.current && ask > applied.current) setState({ kind: 'error', errorName: name })
			return { ok: false, message: error instanceof Error && error.message !== '' ? error.message : `Not saved (${name})` }
		}
	}, [])

	// A rebuild that fails or never runs must not leave the cost column dimmed: give it two minutes.
	const savedAt = state.kind === 'ready' ? state.savedAt : null
	useEffect(() => {
		if (savedAt === null) return
		const timer = setTimeout(() => setState((prev) => (prev.kind === 'ready' && prev.savedAt === savedAt ? { ...prev, savedAt: null } : prev)), REBUILD_WAIT_MS)
		return () => clearTimeout(timer)
	}, [savedAt])

	useEffect(() => {
		live.current = true
		void send({})
		const changed = host.on('ledger.changed', () => void send({}))
		return () => {
			live.current = false
			changed.dispose()
		}
	}, [send])

	const save = useCallback((edit: PriceEdit) => send({ edit }), [send])
	const reset = useCallback((model: string) => send({ reset: model }), [send])
	return { state, save, reset }
}
