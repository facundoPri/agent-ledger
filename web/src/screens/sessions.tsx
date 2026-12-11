import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { cn } from '@/lib/utils'
import { modelPalette } from '@/charts/palette'
import { BackLink, DetailTitle, ScreenTitle, type ScreenProps } from '@/shell/screen'
import { rangeLabel } from '@/shell/filters'
import { WholeDays } from '@/shell/basis'
import { routeHref, sessionsFilterOf, sessionsHref, type Route, type SessionsFilter } from '@/shell/route'
import { useSessionsPart } from '@/shell/use-sessions-part'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import { SessionDetailView } from './sessions/detail'
import { seeRoute, sessionOf, type OriginMemory } from './sessions/drill-origin'
import { CallDrill, GroupDrill, RequestDrill } from './sessions/drill'
import { SubagentDrill } from './sessions/subagent-drill'
import { SessionsFilters } from './sessions/list-filters'
import { Ranking, SkillsTable, TopTenRan } from './sessions/list'
import { decodeSessions, facetOptions, filterSessions, processesOf, rankSessions, sessionLabel, skillRows, sortSessions, type SessionSort, topRan } from './sessions/list-model'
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

export function SessionsScreen({ route, filters, core, today }: ScreenProps) {
	const wide = useWide()
	const skillsPart = useSnapshotPart('skills')
	// The filter lives on the list route; opening a session or a drill from it keeps the list filtered.
	const [query, setQuery] = useState<SessionsFilter>(sessionsFilterOf(route))
	const listFilter = route.kind === 'screen' ? sessionsFilterOf(route) : null
	if (listFilter !== null && sessionsHref(listFilter) !== sessionsHref(query)) setQuery(listFilter)
	// A PR filter lists its sessions from any range, so it needs every page. The other filters narrow inside the range.
	const sessionsPart = useSessionsPart(query.pr === undefined ? filters.range : null)
	const [process, setProcess] = useState<string | null>(null)
	const [sort, setSort] = useState<SessionSort>('spend')

	const all = useMemo(() => (sessionsPart.kind === 'ready' ? decodeSessions(sessionsPart.part) : []), [sessionsPart])
	const ranked = useMemo(() => rankSessions(filterSessions(all, filters, query), filters.unit), [all, filters, query])
	const top = useMemo(() => topRan(ranked), [ranked])
	// A picked process whose row left "What the top 10 ran" has nothing left to unpick it with.
	if (process !== null && !top.some((t) => t.process.key === process)) setProcess(null)
	const listed = useMemo(() => sortSessions(process === null ? ranked : ranked.filter((r) => processesOf(r).some((p) => p.key === process)), sort), [ranked, process, sort])
	const skills = useMemo(() => (skillsPart.kind === 'ready' ? skillRows(skillsPart.part, filters, ranked) : []), [skillsPart, filters, ranked])
	const options = useMemo(() => ({ model: facetOptions(all, filters, query, 'model'), wt: facetOptions(all, filters, query, 'wt'), pr: facetOptions(all, filters, query, 'pr'), folder: facetOptions(all, filters, query, 'folder') }), [all, filters, query])
	const palette = useMemo(() => modelPalette(core.dims.model), [core])
	const total = useMemo(() => {
		let usd: number | null = null
		let tokens = 0
		let unpriced = 0
		let unpricedTokens = 0
		for (const r of listed) {
			tokens += r.tokens
			unpriced += r.unpriced
			unpricedTokens += r.unpricedTokens
			if (r.usd !== null) usd = (usd ?? 0) + r.usd
		}
		return { usd, tokens, unpriced, unpricedTokens }
	}, [listed])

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
	const openSubagent = useCallback((thread: string) => window.location.assign(routeHref({ kind: 'agent', id: shownId ?? '', thread })), [shownId])
	// Held by the mark's slowest call, not its index, so a refresh that re-buckets the marks finds it again or closes it.
	const [group, setGroup] = useState<{ session: string; slowest: string } | null>(null)
	const openGroup = useCallback((mark: number) => shownId !== null && detail !== null && setGroup({ session: shownId, slowest: detail.spans.rows.slowest[mark]! }), [shownId, detail])
	const groupMark = group !== null && detail !== null && group.session === detail.id ? detail.spans.rows.slowest.indexOf(group.slowest) : -1

	// Close steps back when the drill was opened from this session in the panel, so Back and close agree.
	const origin = useRef<OriginMemory>({ href: null, route: null, came: false })
	useEffect(() => {
		// Idempotent per route: StrictMode runs this twice on mount, and a second run must not read the first as "came from".
		seeRoute(origin.current, route, routeHref(route))
	}, [route])
	const closeDrill = useCallback(() => {
		if (origin.current.came) window.history.back()
		else window.location.replace(sessionHref)
	}, [sessionHref])

	const reqQuery = route.kind === 'request' ? { id: route.id, req: route.req } : route.kind === 'call' ? { id: route.id, span: route.spanId } : null
	const drillState = useSessionAnswer(reqQuery)

	const list = (
		<div className="flex min-w-0 flex-col gap-7">
			<ScreenTitle>Sessions</ScreenTitle>
			<SessionsFilters filter={query} options={options} pickers={sessionsPart.kind === 'ready'} />
			{sessionsPart.kind === 'loading' ? (
				<Pending height={420} label="Loading sessions" />
			) : sessionsPart.kind === 'error' ? (
				<Note>Could not read the sessions ({sessionsPart.errorName}).</Note>
			) : ranked.length === 0 ? (
				<Note>{query.pr === undefined ? `No sessions in this filter, ${rangeLabel(filters.range, today)}.` : 'No sessions in this filter.'}</Note>
			) : (
				<>
					<Ranking rows={listed} unit={filters.unit} sort={sort} onSort={setSort} palette={palette} selected={shownId} total={total} />
					<TopTenRan rows={top} rest={Math.max(0, ranked.length - 10)} picked={process} onPick={setProcess} />
					<SkillsTable rows={skills} days={filters.range.window === undefined ? undefined : <WholeDays range={filters.range} today={today} />} />
				</>
			)}
		</div>
	)

	const detailPane =
		shownId === null ? null : detail !== null ? (
			<SessionDetailView key={shownId} detail={detail} row={row} unit={filters.unit} palette={palette} openRequest={openRequest} openCall={openCall} openGroup={openGroup} openSubagent={openSubagent} heading={wide ? 'h2' : 'h1'} />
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
			{route.kind === 'agent' && detail !== null && detail.id === route.id && <SubagentDrill key={route.thread} detail={detail} thread={route.thread} unit={filters.unit} hrefRequest={hrefRequest} hrefCall={hrefCall} onClose={closeDrill} />}
			{groupMark >= 0 && detail !== null && reqQuery === null && <GroupDrill key={group!.slowest} detail={detail} mark={groupMark} hrefCall={hrefCall} onClose={() => setGroup(null)} />}
		</>
	)

	if (!wide)
		return routed === null ? (
			list
		) : (
			<div className="min-w-0">
				<BackLink href={sessionsHref(query)}>Sessions</BackLink>
				{detail === null && <DetailTitle>{row !== null ? sessionLabel(row) : `Session ${routed.slice(0, 8)}`}</DetailTitle>}
				{detailPane}
				{drills}
			</div>
		)
	return (
		<div className="grid min-w-0 grid-cols-[minmax(0,26rem)_minmax(0,1fr)] gap-8">
			{list}
			<div className={cn('min-w-0 pl-8', detailPane !== null && 'border-l')}>
				{detailPane}
				{drills}
			</div>
		</div>
	)
}
