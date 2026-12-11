import type {
	Dispatch,
	ItemEvent,
	OrcaMessage,
	Request,
	Thread,
	ThreadId,
	TimelineFacts,
	WaitingNow,
	WaitingRow,
	Wake,
} from '../domain.ts'
import { buildSlices } from './slices.ts'

// P5: who waits for the owner right now. Pure: P2 journal facts and P3 timeline facts in, rows out.
// The thresholds are the plan's. P10 replaces `unknown` with the Wait owner, and P11 adds the stall and overnight cutoffs.

/** Tools that ask the owner. Their open span is the wait itself, not work in progress. */
const OWNER_PROMPT_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode'])

export const MIN_WAIT_MS = 2 * 60_000
export const STALE_AFTER_MS = 24 * 60 * 60_000

const NEEDS_YOU = 'needs_you'
const ANSWERED = 'answered'
const MOVE_KINDS: ReadonlySet<string> = new Set(['made', 'status', 'owner_status'])

/** An item that a dispatch links to (`item_link` with `link_kind: dispatch`). */
export interface DispatchItemLink {
	readonly itemUid: string
	readonly dispatchId: string
}

export interface WaitingFacts {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly timeline: TimelineFacts
	readonly dispatches: readonly Dispatch[]
	readonly itemLinks: readonly DispatchItemLink[]
	readonly itemEvents: readonly ItemEvent[]
	readonly messages: readonly OrcaMessage[]
}

interface ItemState {
	readonly status: string
	/** The owner has replied since the item entered Needs you. */
	readonly answered: boolean
	readonly lastEventAt: number
}

/** Same reading as `statusPeriods` in the process scripts: the owner's first reply ends a Needs you wait. */
function itemStateAt(events: readonly ItemEvent[], at: number): ItemState | null {
	let status: string | null = null
	let answered = false
	let lastEventAt = Number.NEGATIVE_INFINITY
	for (const event of events) {
		if (event.at > at) break
		lastEventAt = event.at
		if (MOVE_KINDS.has(event.kind) && event.to !== null) {
			if (event.to !== status) answered = false
			status = event.to
		} else if (event.kind === 'owner_reply' && status === NEEDS_YOU) {
			answered = true
		}
	}
	return status === null ? null : { status, answered, lastEventAt }
}

/** Orca workspaces live at `.../orca/workspaces/<project>/<workspace>`. Anything else falls back to the folder name. */
export function projectOfCwd(cwd: string | null): string | null {
	if (cwd === null) return null
	const orcaMatch = /\/orca\/workspaces\/([^/]+)\//.exec(`${cwd}/`)
	if (orcaMatch !== null) return orcaMatch[1]!
	const name = cwd.replace(/\/+$/, '').split('/').at(-1)
	return name === undefined || name.length === 0 ? null : name
}

function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
	const groups = new Map<K, T[]>()
	for (const item of items) {
		const k = key(item)
		const group = groups.get(k)
		if (group === undefined) groups.set(k, [item])
		else group.push(item)
	}
	return groups
}

const ROW_ORDER = { owner: 0, coordinator: 1, unknown: 2 } as const

export function waitingNow(facts: WaitingFacts, at: number): WaitingNow {
	const mainThreads = facts.threads.filter((thread) => thread.parent === null)
	const mainIds = new Set<ThreadId>(mainThreads.map((thread) => thread.id))

	// Facts after `at` do not exist yet. A tool that began before `at` and ended after it is still running.
	const requests = facts.requests.filter((r) => mainIds.has(r.thread) && r.replayOf === null && r.at <= at)
	const spans = facts.timeline.toolSpans.filter((s) => mainIds.has(s.thread) && s.start <= at)
	const wakes = facts.timeline.wakes
		.filter((w) => mainIds.has(w.thread) && w.at <= at)
		.map((w) => (w.end !== null && w.end > at ? { ...w, end: at } : w))
	// A tool with no result yet is an open `tool` Slice, not a wait. After 24 hours it is a torn pair, and the wait rules apply.
	const spansByThread = groupBy(spans, (s) => s.thread)
	const slices = buildSlices(requests, spans, wakes)

	const requestsByThread = groupBy(requests, (r) => r.thread)
	const wakesByThread = groupBy(wakes, (w) => w.thread)
	const slicesByThread = groupBy(slices, (s) => s.thread)
	const errorsByThread = groupBy(facts.timeline.errors.filter((e) => e.at <= at), (e) => e.thread)
	const compactionsByThread = groupBy(facts.timeline.compactions.filter((c) => c.at <= at), (c) => c.thread)

	const dispatchesByWorker = groupBy(
		facts.dispatches.filter((d) => d.worker !== null),
		(d) => d.worker as string,
	)
	const itemsByDispatch = groupBy(facts.itemLinks, (l) => l.dispatchId)
	const eventsByItem = groupBy(
		[...facts.itemEvents].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
		(e) => e.itemUid,
	)
	const messagesByDispatch = groupBy(
		facts.messages.filter((m) => m.dispatchId !== null && m.at <= at),
		(m) => m.dispatchId as string,
	)
	const repliedAsks = new Set(
		facts.messages.filter((m) => m.type === 'reply' && m.threadId !== null && m.at <= at).map((m) => m.threadId as string),
	)

	const rows: WaitingRow[] = []
	let idleDone = 0

	for (const thread of mainThreads) {
		const threadWakes = wakesByThread.get(thread.id)
		if (threadWakes === undefined) continue
		const lastWake: Wake = threadWakes.reduce((latest, wake) => (wake.at >= latest.at ? wake : latest))
		const openTool = (spansByThread.get(thread.id) ?? []).some(
			(s) => !OWNER_PROMPT_TOOLS.has(s.tool) && s.start >= lastWake.at && (s.end !== null ? s.end > at : at - s.start < STALE_AFTER_MS),
		)
		if (openTool) continue
		const lastSlice = slicesByThread.get(thread.id)?.at(-1)
		const waitingSince = Math.max(lastWake.at, lastSlice?.end ?? Number.NEGATIVE_INFINITY)
		if (at - waitingSince < MIN_WAIT_MS) continue

		const threadRequests = requestsByThread.get(thread.id) ?? []
		const lastRequest = threadRequests.reduce<Request | null>(
			(latest, request) => (latest === null || request.at >= latest.at ? request : latest),
			null,
		)
		const lastRecordAt = Math.max(
			waitingSince,
			...(errorsByThread.get(thread.id) ?? []).map((e) => e.at),
			...(compactionsByThread.get(thread.id) ?? []).map((c) => c.at),
		)

		const dispatches = [
			...(dispatchesByWorker.get(thread.id) ?? []),
			...(thread.sessionId === thread.id ? [] : (dispatchesByWorker.get(thread.sessionId) ?? [])),
		]
		const dispatchIds = new Set(dispatches.map((d) => d.id))
		const messages = [...dispatchIds].flatMap((id) => messagesByDispatch.get(id) ?? [])
		const currentTurn = (m: OrcaMessage) => m.at >= lastWake.at

		const finished = messages.some((m) => m.type === 'worker_done' && currentTurn(m))
		const ask = messages.some(
			(m) => m.type === 'ask' && m.toKind !== 'dispatch' && currentTurn(m) && !repliedAsks.has(m.id),
		)

		const itemUids = new Set([...dispatchIds].flatMap((id) => (itemsByDispatch.get(id) ?? []).map((l) => l.itemUid)))
		let itemStatus: string | null = null
		let ownerNeeded = false
		let latestItemEventAt = Number.NEGATIVE_INFINITY
		let directQuestion = false
		for (const itemUid of itemUids) {
			const events = eventsByItem.get(itemUid) ?? []
			const state = itemStateAt(events, at)
			if (state === null) continue
			const needsOwner = state.status === NEEDS_YOU && !state.answered
			const label = state.status === NEEDS_YOU && state.answered ? ANSWERED : state.status
			if (needsOwner && !ownerNeeded) {
				ownerNeeded = true
				itemStatus = label
			} else if (!ownerNeeded && state.lastEventAt > latestItemEventAt) {
				itemStatus = label
			}
			latestItemEventAt = Math.max(latestItemEventAt, state.lastEventAt)

			// A question the session put on the item during this turn, with no owner reply after it.
			const questions = events.filter((e) => e.kind === 'question' && e.at >= lastWake.at && e.at <= at)
			const lastQuestion = questions.at(-1)
			if (lastQuestion !== undefined && !events.some((e) => e.kind === 'owner_reply' && e.at > lastQuestion.at && e.at <= at)) {
				directQuestion = true
			}
		}

		const ownerEvidence = ownerNeeded || directQuestion
		const stale = at - lastRecordAt >= STALE_AFTER_MS
		// A finished worker is idle_done even when its item needs the owner: the answer goes to the item, not to this session.
		if (finished || (!ownerEvidence && stale)) {
			idleDone += 1
			continue
		}

		rows.push({
			thread: thread.id,
			provider: thread.provider,
			sessionId: thread.sessionId,
			project: projectOfCwd(lastRequest?.cwd ?? null),
			branch: lastRequest?.branch ?? null,
			waitingSince,
			minutes: Math.floor((at - waitingSince) / 60_000),
			lastRecordAt,
			waitingFor: ownerEvidence ? 'owner' : ask ? 'coordinator' : 'unknown',
			itemStatus,
			ask,
			stale,
		})
	}

	rows.sort(
		(a, b) => ROW_ORDER[a.waitingFor] - ROW_ORDER[b.waitingFor] || b.minutes - a.minutes || a.thread.localeCompare(b.thread),
	)
	return { at, rows, idleDone }
}
