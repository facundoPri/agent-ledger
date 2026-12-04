import { useCallback, useEffect, useMemo, useRef } from 'react'
import { unpackTools } from '../../../src/engine/snapshot.ts'
import type { Unit } from '@/shell/filters'
import { routeHref, type Route } from '@/shell/route'
import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import { CallDrill } from './sessions/drill'
import { answerOf, useSessionAnswer } from './sessions/use-session'
import { ToolsView } from './tools/view'

const callOf = (route: Route) => (route.kind === 'screen' && route.screen === 'tools' && 'call' in route ? route.call : null)

export function ToolsScreen({ route, filters, today }: ScreenProps) {
	const state = useSnapshotPart('tools')
	const packed = state.kind === 'ready' ? state.part : null
	const data = useMemo(() => (packed === null ? null : unpackTools(packed)), [packed])
	const call = callOf(route)

	// Close steps back when the call was opened from the table, so Back and close agree; a pasted link has no table behind it.
	const cameFromTable = useRef(false)
	const wasTable = useRef(false)
	useEffect(() => {
		cameFromTable.current = call !== null && wasTable.current
		wasTable.current = call === null
	}, [call])
	const close = useCallback(() => {
		if (cameFromTable.current) window.history.back()
		else window.location.replace(routeHref({ kind: 'screen', screen: 'tools' }))
	}, [])

	return (
		<>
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

/** The same call drill the session shows, loaded here from the session's own part, with the one way on into the session. */
export function CallDrawer({ session, span, unit, onClose }: { session: string; span: string; unit: Unit; onClose: () => void }) {
	const state = answerOf(useSessionAnswer({ id: session, span }), 'span')
	const footer = (
		<a href={routeHref({ kind: 'call', id: session, spanId: span })} className="rounded-sm underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground">
			Open session →
		</a>
	)
	return <CallDrill state={state} unit={unit} hrefRequest={null} onClose={onClose} footer={footer} />
}
