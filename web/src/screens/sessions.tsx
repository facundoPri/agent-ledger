import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { XIcon } from 'lucide-react'
import { BackLink, ScreenTitle, type ScreenProps } from '@/shell/screen'
import { routeHref, type Route } from '@/shell/route'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import { SessionDetailView } from './sessions/detail'
import { CallDrill, GroupDrill, RequestDrill } from './sessions/drill'
import { Ranking, SkillsTable, TopTenRan } from './sessions/list'
import { decodeSessions, filterSessions, processesOf, rankSessions, sessionLabel, skillRows, topRan } from './sessions/list-model'
import { paletteFromCore } from './sessions/palette'
import { Note, Pending } from './sessions/ui'
import { answerOf, useSessionAnswer } from './sessions/use-session'

const WIDE = '(min-width: 900px)'
const subscribeWide = (onChange: () => void) => {
	const query = window.matchMedia(WIDE)
	query.addEventListener('change', onChange)
	return () => query.removeEventListener('change', onChange)
}
/** List and detail side by side at 900 px and wider; under it, one at a time with Back. */
const useWide = (): boolean => useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE).matches, () => true)

const sessionOf = (route: Route): string | null => (route.kind === 'session' || route.kind === 'request' || route.kind === 'call' ? route.id : null)

export function SessionsScreen({ route, filters, core }: ScreenProps) {
	const wide = useWide()
	const sessionsPart = useSnapshotPart('sessions')
	const skillsPart = useSnapshotPart('skills')
	const pr = route.kind === 'screen' && 'pr' in route ? route.pr : undefined
	const [process, setProcess] = useState<string | null>(null)

	const all = useMemo(() => (sessionsPart.kind === 'ready' ? decodeSessions(sessionsPart.part) : []), [sessionsPart])
	const ranked = useMemo(() => rankSessions(filterSessions(all, filters, pr), filters.unit), [all, filters, pr])
	const top = useMemo(() => topRan(ranked), [ranked])
	const listed = useMemo(() => (process === null ? ranked : ranked.filter((r) => processesOf(r).some((p) => p.key === process))), [ranked, process])
	const skills = useMemo(() => (skillsPart.kind === 'ready' ? skillRows(skillsPart.part, filters, ranked) : []), [skillsPart, filters, ranked])
	const palette = useMemo(() => paletteFromCore(core, filters), [core, filters])
	const total = useMemo(() => {
		const priced = ranked.filter((r) => r.usd !== null)
		return { usd: priced.length === 0 ? null : priced.reduce((s, r) => s + r.usd!, 0), tokens: ranked.reduce((s, r) => s + r.tokens, 0) }
	}, [ranked])

	const routed = sessionOf(route)
	const shownId = routed ?? (wide ? (listed[0]?.id ?? null) : null)
	const detailState = answerOf(useSessionAnswer(shownId === null ? null : { id: shownId }), 'session')
	const detail = detailState.kind === 'ready' ? detailState.answer : null
	const row = useMemo(() => all.find((r) => r.id === shownId) ?? null, [all, shownId])

	const sessionHref = shownId === null ? '#sessions' : routeHref({ kind: 'session', id: shownId })
	const hrefRequest = useCallback((req: string) => routeHref({ kind: 'request', id: shownId ?? '', req }), [shownId])
	const hrefCall = useCallback((spanId: string) => routeHref({ kind: 'call', id: shownId ?? '', spanId }), [shownId])
	const openRequest = useCallback((req: string) => window.location.assign(hrefRequest(req)), [hrefRequest])
	const openCall = useCallback((spanId: string) => window.location.assign(hrefCall(spanId)), [hrefCall])
	const [group, setGroup] = useState<{ session: string; mark: number } | null>(null)
	const openGroup = useCallback((mark: number) => shownId !== null && setGroup({ session: shownId, mark }), [shownId])

	// Close steps back when the drill was opened from this session in the panel, so Back and close agree.
	const previous = useRef<Route | null>(null)
	const cameFromSession = useRef(false)
	useEffect(() => {
		const prev = previous.current
		if (route.kind === 'request' || route.kind === 'call') cameFromSession.current = cameFromSession.current || (prev !== null && sessionOf(prev) === route.id)
		else cameFromSession.current = false
		previous.current = route
	}, [route])
	const closeDrill = useCallback(() => {
		if (cameFromSession.current) window.history.back()
		else window.location.replace(sessionHref)
	}, [sessionHref])

	const reqQuery = route.kind === 'request' ? { id: route.id, req: route.req } : route.kind === 'call' ? { id: route.id, span: route.spanId } : null
	const drillState = useSessionAnswer(reqQuery)

	const list = (
		<div className="flex min-w-0 flex-col gap-7">
			<ScreenTitle>Sessions</ScreenTitle>
			{pr !== undefined && (
				<div className="flex items-center gap-2 text-xs">
					<span className="rounded-full bg-muted px-2 py-0.5">PR {pr}</span>
					<a href="#sessions" aria-label="Show every session" className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground">
						<XIcon className="size-3.5" aria-hidden />
					</a>
				</div>
			)}
			{sessionsPart.kind === 'loading' ? (
				<Pending height={420} label="Loading sessions" />
			) : sessionsPart.kind === 'error' ? (
				<Note>Could not read the sessions ({sessionsPart.errorName}).</Note>
			) : ranked.length === 0 ? (
				<Note>No sessions in this filter.</Note>
			) : (
				<>
					<Ranking rows={listed} unit={filters.unit} selected={shownId} total={total} />
					<TopTenRan rows={top} rest={Math.max(0, ranked.length - 10)} picked={process} onPick={setProcess} />
					<SkillsTable rows={skills} />
				</>
			)}
		</div>
	)

	const detailPane =
		shownId === null ? null : detail !== null ? (
			<SessionDetailView key={shownId} detail={detail} row={row} unit={filters.unit} palette={palette} openRequest={openRequest} openCall={openCall} openGroup={openGroup} heading={wide ? 'h2' : 'h1'} />
		) : detailState.kind === 'not_found' ? (
			<Note>This session is not in the data any more.</Note>
		) : detailState.kind === 'error' ? (
			<Note>Could not read the session ({detailState.errorName}).</Note>
		) : (
			<Pending height={560} label="Loading the session" />
		)

	const drills = (
		<>
			{route.kind === 'request' && <RequestDrill key={route.req} state={answerOf(drillState, 'request')} unit={filters.unit} hrefRequest={hrefRequest} hrefCall={hrefCall} onClose={closeDrill} />}
			{route.kind === 'call' && <CallDrill key={route.spanId} state={answerOf(drillState, 'span')} unit={filters.unit} hrefRequest={hrefRequest} onClose={closeDrill} />}
			{group !== null && detail !== null && group.session === detail.id && reqQuery === null && <GroupDrill detail={detail} mark={group.mark} hrefCall={hrefCall} onClose={() => setGroup(null)} />}
		</>
	)

	if (!wide)
		return routed === null ? (
			list
		) : (
			<div className="min-w-0">
				<BackLink href="#sessions">Sessions</BackLink>
				{detail === null && <ScreenTitle>{row !== null ? sessionLabel(row) : `Session ${routed.slice(0, 8)}`}</ScreenTitle>}
				{detailPane}
				{drills}
			</div>
		)
	return (
		<div className="grid min-w-0 grid-cols-[minmax(0,26rem)_minmax(0,1fr)] gap-8">
			{list}
			<div className="min-w-0 border-l pl-8">
				{detailPane}
				{drills}
			</div>
		</div>
	)
}
