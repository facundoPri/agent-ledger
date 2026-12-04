import { useEffect, useRef, useState } from 'react'
import { joinSessionPages, neededSessionPages } from '../../../src/engine/sessions-pages.ts'
import type { SessionsPageBounds, SessionsPart } from '../../../src/engine/snapshot.ts'
import { host, type PanelHost } from '@/orca'
import type { DayRange } from './filters'
import type { PartState } from './use-snapshot-part'

/** The sessions a range may hold, as the `end` and `start` times a page's bounds are compared with. */
export interface SessionsRange {
	readonly fromMs: number | null
	readonly toMs: number
}

const DAY = 86_400_000
/** A day of slack on both sides: pages are cut by UTC time and the screens read days in local time. */
export function sessionsRange(range: DayRange | null): SessionsRange {
	if (range === null) return { fromMs: null, toMs: Number.POSITIVE_INFINITY }
	return { fromMs: range.from === null ? null : Date.parse(`${range.from}T00:00:00Z`) - DAY, toMs: Date.parse(`${range.to}T23:59:59Z`) + DAY }
}

interface Held {
	readonly version: string
	readonly bounds: readonly SessionsPageBounds[]
	readonly pages: ReadonlyMap<number, SessionsPart>
}

/** Page 0 is always held: it carries the bounds of the others. */
const wanted = (bounds: readonly SessionsPageBounds[], range: SessionsRange): number[] => [...new Set([0, ...neededSessionPages(bounds, range)])].sort((a, b) => a - b)

/**
 * Asks for the pages of the `sessions` part a range needs, newest first, and joins them into one part. It reports
 * `ready` only when every page the range needs is held, never a part cut short, and keeps showing the part it holds
 * while a newer version loads. Pages of two versions are never joined. `setRange` returns at once when the pages
 * held cover the new range; otherwise the state is `loading` until the rest land.
 */
export function watchSessionsPart(source: Pick<PanelHost, 'request' | 'on'>, onState: (state: PartState<'sessions'>) => void): { setRange: (range: SessionsRange) => void; stop: () => void } {
	let live = true
	let asked = 0
	let range: SessionsRange | null = null
	let held: Held | null = null
	const publish = () => {
		if (held === null || range === null) return
		onState({ kind: 'ready', part: joinSessionPages(wanted(held.bounds, range).map((i) => held!.pages.get(i)!)) })
	}
	const load = async (attempt = 0): Promise<void> => {
		const ask = ++asked
		try {
			const first = await source.request('snapshot', { part: 'sessions', page: 0, version: held?.version ?? null })
			if (!live || ask !== asked) return
			if (first.status === 'error' && first.part === null) {
				if (held === null) onState({ kind: 'error', errorName: first.errorName })
				return
			}
			let base: Held | null = held
			if (!first.unchanged) {
				const page = first.part
				if (first.version === null || page === null || page.part !== 'sessions' || page.page === undefined) return
				base = { version: first.version, bounds: page.page.pages, pages: new Map([[0, page]]) }
			}
			if (base === null || range === null) return
			const missing = wanted(base.bounds, range).filter((i) => !base!.pages.has(i))
			const answers = await Promise.all(missing.map((page) => source.request('snapshot', { part: 'sessions', page, version: null })))
			if (!live || ask !== asked) return
			const pages = new Map(base.pages)
			for (const [k, answer] of answers.entries()) {
				const page = answer.part
				// A newer snapshot landed between the pages: start over rather than join two versions.
				if (page === null || answer.version !== base.version || page.part !== 'sessions' || page.page?.index !== missing[k]) {
					// The sync is running: the host answers behind it and sends `ledger.changed` when the page lands, which loads again.
					if (answer.status === 'syncing') return
					if (attempt < 2) return load(attempt + 1)
					if (held === null) onState({ kind: 'error', errorName: 'SessionsPages' })
					return
				}
				pages.set(missing[k]!, page)
			}
			held = { ...base, pages }
			publish()
		} catch (error) {
			if (live && ask === asked && held === null) onState({ kind: 'error', errorName: error instanceof Error ? error.name : 'Error' })
		}
	}
	const changed = source.on('ledger.changed', () => void load())
	return {
		setRange(next) {
			range = next
			if (held === null) void load()
			else if (wanted(held.bounds, next).every((i) => held!.pages.has(i))) publish()
			else {
				onState({ kind: 'loading' })
				void load()
			}
		},
		stop() {
			live = false
			changed.dispose()
		},
	}
}

/**
 * The `sessions` part for a screen, with the pages `range` needs (`null`: every page). `loading` until they all land,
 * and again when a wider range needs pages not held yet.
 */
export function useSessionsPart(range: DayRange | null): PartState<'sessions'> {
	const [state, setState] = useState<PartState<'sessions'>>({ kind: 'loading' })
	const watcher = useRef<ReturnType<typeof watchSessionsPart> | null>(null)
	const { fromMs, toMs } = sessionsRange(range)
	useEffect(() => {
		const w = watchSessionsPart(host, setState)
		watcher.current = w
		return w.stop
	}, [])
	useEffect(() => watcher.current?.setRange({ fromMs, toMs }), [fromMs, toMs])
	return state
}
