import { useEffect, useState } from 'react'
import type { RequestDetail, SessionAnswer, SessionDetail, SpanDetail } from '../../../../src/engine/session-detail.ts'
import type { SessionRequestInput } from '../../../../src/plugin/protocol.ts'
import { host, type PanelHost } from '@/orca'

export type AnswerState<A> =
	| { readonly kind: 'loading' }
	| { readonly kind: 'not_found' }
	| { readonly kind: 'error'; readonly errorName: string }
	| { readonly kind: 'ready'; readonly answer: A; readonly syncing: boolean }

const keyOf = (q: SessionRequestInput): string => JSON.stringify([q.id, q.req ?? null, q.span ?? null])

/**
 * Asks `session` for one query, and again on `ledger.changed`. Only the reply to the last ask is kept, so a fast walk
 * through requests never shows an older one; a refresh keeps the answer held until its reply lands, and an error or
 * an empty `syncing` keeps it too. Returns the stop.
 */
export function watchSession(source: Pick<PanelHost, 'request' | 'on'>, query: SessionRequestInput, onState: (state: AnswerState<SessionAnswer>) => void): () => void {
	let live = true
	let asked = 0
	let held = false
	const load = async () => {
		const ask = ++asked
		try {
			const reply = await source.request('session', query)
			if (!live || ask !== asked) return
			if (reply.status === 'not_found') return onState({ kind: 'not_found' })
			if (reply.answer !== null) {
				held = true
				return onState({ kind: 'ready', answer: reply.answer, syncing: reply.status === 'syncing' })
			}
			if (held) return
			onState(reply.status === 'error' ? { kind: 'error', errorName: reply.errorName } : { kind: 'loading' })
		} catch (error) {
			if (live && ask === asked && !held) onState({ kind: 'error', errorName: error instanceof Error ? error.name : 'Error' })
		}
	}
	void load()
	const changed = source.on('ledger.changed', () => void load())
	return () => {
		live = false
		changed.dispose()
	}
}

/** The answer for `query`, or loading while the answer held belongs to another query. `null` asks nothing. */
export function useSessionAnswer(query: SessionRequestInput | null): AnswerState<SessionAnswer> {
	const key = query === null ? null : keyOf(query)
	const [held, setHeld] = useState<{ key: string; state: AnswerState<SessionAnswer> } | null>(null)
	useEffect(() => {
		if (query === null || key === null) return
		return watchSession(host, query, (state) => setHeld({ key, state }))
		// The key is the query: a new object with the same fields asks nothing new.
	}, [key])
	if (key === null || held === null || held.key !== key) return { kind: 'loading' }
	return held.state
}

/** Narrows an answer to the kind a region renders; a wrong kind reads as not found. */
export function answerOf<K extends SessionAnswer['kind']>(state: AnswerState<SessionAnswer>, kind: K): AnswerState<Extract<SessionAnswer, { kind: K }>> {
	if (state.kind !== 'ready') return state
	return state.answer.kind === kind ? (state as AnswerState<Extract<SessionAnswer, { kind: K }>>) : { kind: 'not_found' }
}

export type { RequestDetail, SessionDetail, SpanDetail }
