import { useCallback, useEffect, useMemo, useRef } from 'react'
import { unpackTools } from '../../../src/engine/snapshot.ts'
import { rangeLabel, type Unit } from '@/shell/filters'
import { routeHref, type Route } from '@/shell/route'
import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import { CallDrill } from './sessions/drill'
import { answerOf, type AnswerState, useSessionAnswer } from './sessions/use-session'
import { ToolsView } from './tools/view'

/** Origin of the open call: the table came right before it. Seeing the same key again (an effect run twice) changes nothing. */
export interface ToolsOrigin {
	seen: boolean
	key: string | null
	wasTable: boolean
	came: boolean
}
export function seeToolsCall(memory: ToolsOrigin, key: string | null): void {
	if (memory.seen && memory.key === key) return
	memory.came = key !== null && memory.wasTable
	memory.wasTable = key === null
	memory.key = key
	memory.seen = true
}

const callOf = (route: Route) => (route.kind === 'screen' && route.screen === 'tools' && 'call' in route ? route.call : null)

export function ToolsScreen({ route, filters, today }: ScreenProps) {
	const state = useSnapshotPart('tools')
	const packed = state.kind === 'ready' ? state.part : null
	const data = useMemo(() => (packed === null ? null : unpackTools(packed)), [packed])
	const call = callOf(route)

	// Close steps back when the call was opened from the table, so Back and close agree; a pasted link has no table behind it.
	const origin = useRef<ToolsOrigin>({ seen: false, key: null, wasTable: false, came: false })
	useEffect(() => {
		seeToolsCall(origin.current, call === null ? null : `${call.id}|${call.spanId}`)
	}, [call])
	const close = useCallback(() => {
		if (origin.current.came) window.history.back()
		else window.location.replace(routeHref({ kind: 'screen', screen: 'tools' }))
	}, [])

	const byWindow = filters.range.window !== undefined
	return (
		<>
			{/* Tool calls are kept by day: a window preset counts the whole days it touches, and says so. */}
			{byWindow && <p className="mb-2 text-xs text-muted-foreground">Tools count whole days: {rangeLabel({ from: filters.range.from, to: filters.range.to }, today)}.</p>}
			{data !== null ? (
				<ToolsView part={data} filters={filters} today={today} />
			) : (
				<div className="flex flex-col gap-3">
					<ScreenTitle>Tools</ScreenTitle>
					<p className="text-[13px] text-muted-foreground" role={state.kind === 'error' ? 'alert' : 'status'}>
						{state.kind === 'error' ? `Tool data did not load (${state.errorName}).` : 'Loading tool calls…'}
					</p>
				</div>
			)}
			{call !== null && <CallDrawer key={`${call.id}|${call.spanId}`} session={call.id} span={call.spanId} unit={filters.unit} onClose={close} />}
		</>
	)
}

/**
 * Where "Open session →" goes: the call while it may exist, the session once the call is gone and the session is still
 * there, nowhere when the session itself is gone (or cannot be told yet).
 */
export function sessionLinkFor(call: AnswerState<unknown>, session: AnswerState<unknown>, id: string, spanId: string): string | null {
	if (call.kind !== 'not_found') return routeHref({ kind: 'call', id, spanId })
	return session.kind === 'ready' ? routeHref({ kind: 'session', id }) : null
}

/** The same call drill the session shows, loaded here from the session's own part, with the one way on into the session. */
export function CallDrawer({ session, span, unit, onClose }: { session: string; span: string; unit: Unit; onClose: () => void }) {
	const state = answerOf(useSessionAnswer({ id: session, span }), 'span')
	// Only when the call is gone: is it the call alone, or the whole session?
	const sessionState = answerOf(useSessionAnswer(state.kind === 'not_found' ? { id: session } : null), 'session')
	const href = sessionLinkFor(state, sessionState, session, span)
	const footer =
		href === null ? undefined : (
			<a href={href} className="rounded-sm underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground">
				Open session →
			</a>
		)
	return <CallDrill state={state} unit={unit} hrefRequest={null} onClose={onClose} footer={footer} />
}
