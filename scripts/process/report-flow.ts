/**
 * Cross-source flow report: phases, waits, owner notifications, stalls, PR and item lead times.
 * Run: `node scripts/process/report-flow.ts --summary [--since ISO] [--until ISO]`.
 * Writes `report-flow.json` to the process home; `--summary` prints Markdown tables of aggregates.
 */
import { dist, pushesOf, pushReports } from './collect-github.ts'
import { KNOWN_PROJECTS, loadProcessData, prKey, repoName, type ProcessData, type ProcessSession } from './join.ts'
import {
	attributeWait,
	classifyPhase,
	IDLE_CAP_MS,
	isOvernight,
	isPollingCall,
	OWNER_UTC_OFFSET_MIN,
	type CallSignals,
	type CodexKind,
	type Pending,
	type PhaseSignals,
	type TurnCause,
	type WaitKind,
	type WakeCause,
} from './phases.ts'
import { argValue, coverageNote, DEFAULT_REPORT_SINCE, isMainModule, parseSince, writeProcessFile } from './shared.ts'
import {
	PHASES,
	WAIT_OWNERS,
	type DispatchFact,
	type EpochMs,
	type ItemFact,
	type OrcaMessage,
	type Phase,
	type PrFact,
	type RequestPoint,
	type TimelineSlice,
	type ToolCall,
	type WaitOwner,
} from './types.ts'

const MIN = 60_000
const WAKE_LOOKBACK_MS = 3 * MIN
const NOTIFY_TOLERANCE_MS = 2 * MIN
const STALL_MIN_MS = 15 * MIN
const STALL_QUIET_BEFORE_MS = 5 * MIN
const EPISODE_JOIN_GAP_MS = 2 * MIN

// ---------- intervals ----------

interface Interval {
	start: number
	end: number
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
	const sorted = intervals.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start)
	const out: Interval[] = []
	for (const next of sorted) {
		const last = out.at(-1)
		if (last !== undefined && next.start <= last.end) last.end = Math.max(last.end, next.end)
		else out.push({ ...next })
	}
	return out
}

function overlapMs(merged: readonly Interval[], start: number, end: number): number {
	let total = 0
	for (const i of merged) {
		if (i.end <= start) continue
		if (i.start >= end) break
		total += Math.min(end, i.end) - Math.max(start, i.start)
	}
	return total
}

function contains(merged: readonly Interval[], at: number): boolean {
	let lo = 0
	let hi = merged.length - 1
	while (lo <= hi) {
		const mid = (lo + hi) >> 1
		if (merged[mid].end <= at) lo = mid + 1
		else if (merged[mid].start > at) hi = mid - 1
		else return true
	}
	return false
}

function mostly(merged: readonly Interval[], start: number, end: number): boolean {
	return end > start && overlapMs(merged, start, end) * 2 >= end - start
}

// ---------- formatting ----------

function minutes(ms: number): number {
	return Math.round((ms / MIN) * 10) / 10
}

function fmtNum(value: number | null | undefined, digits = 0): string {
	if (value === null || value === undefined || Number.isNaN(value)) return '-'
	return value.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits })
}

function fmtUtc(at: number): string {
	return new Date(at).toISOString().slice(5, 16).replace('T', ' ')
}

function fmtLocal(at: number): string {
	return new Date(at + OWNER_UTC_OFFSET_MIN * MIN).toISOString().slice(11, 16)
}

function prefix(session: ProcessSession): string {
	return session.fact.sessionId.slice(0, 8)
}

function table(caption: string, headers: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
	const lines = [`*${caption}*`, '', `| ${headers.join(' | ')} |`, `|${headers.map(() => '---').join('|')}|`]
	for (const row of rows) lines.push(`| ${row.map((cell) => String(cell)).join(' | ')} |`)
	return `${lines.join('\n')}\n`
}

function modelFamily(model: string): string {
	for (const family of ['fable', 'opus', 'sonnet', 'haiku', 'gemini']) if (model.includes(family)) return family
	if (/^gpt|codex/.test(model)) return 'gpt'
	return 'other'
}

function itemProject(item: ItemFact): string {
	return item.project
}

function botProject(bot: string): string {
	return `bot:${bot.toLowerCase().replace(/\s+/g, '-')}`
}

// ---------- Orca and GitHub interval indexes ----------

interface StatusPeriod {
	status: string
	start: number
	end: number
	/** Event that ended the period: who moved it. */
	endActor: string | null
	endKind: string | null
}

/** Time an item sat in `needs_you` after the owner's reply and before its next move: the bot's turn, not the owner's wait. */
export const ANSWERED = 'needs_you_answered'

/**
 * Status periods as of `until`: moves at or after it are not known yet, so the last period stays open.
 * As in the collector, the owner's first `owner_reply` ends a `needs_you` period; the time after it is
 * `ANSWERED` until the next move. A move back to `needs_you` from `ANSWERED` opens a new owner wait.
 */
export function statusPeriods(item: ItemFact, until: number): StatusPeriod[] {
	const periods: StatusPeriod[] = []
	let status = 'planned'
	let since = item.createdAt
	const moves = item.events
		.filter((e) => e.at < until && (e.kind === 'owner_reply' || ((e.kind === 'status' || e.kind === 'owner_status') && e.to !== undefined)))
		.sort((a, b) => a.at - b.at)
	for (const move of moves) {
		if (move.kind === 'owner_reply') {
			if (status !== 'needs_you') continue
			periods.push({ status, start: since, end: move.at, endActor: move.actor ?? null, endKind: move.kind })
			status = ANSWERED
			since = move.at
			continue
		}
		if (move.to === status) continue
		periods.push({ status, start: since, end: move.at, endActor: move.actor ?? null, endKind: move.kind })
		status = move.to as string
		since = move.at
	}
	periods.push({ status, start: since, end: Math.max(since, until), endActor: null, endKind: null })
	return periods
}

/** The worker's working interval. A dispatch that never started (`startedAt` null) has none; legacy rows without the field start at creation. */
export function dispatchWorking(dispatch: DispatchFact, until: number): Interval | null {
	if (dispatch.startedAt === null) return null
	const start = dispatch.startedAt ?? dispatch.createdAt
	const end = dispatch.workerDoneAt ?? dispatch.settledAt ?? until
	return { start, end: Math.max(start, end) }
}

interface PrIndex {
	ci: Interval[]
	coderabbit: Interval[]
	/** CodeRabbit result → next push: the agent's turn to answer review comments. */
	fix: Interval[]
	readyAt: number | null
	end: number
}

/** PR state as of `until`: a merge or close at or after it has not happened yet. A close later undone by a reopen is not in the facts. */
export function prStateAt(pr: PrFact, until: number): 'merged' | 'closed' | 'open' {
	if (pr.mergedAt !== null && pr.mergedAt < until) return 'merged'
	if (pr.closedAt !== null && pr.closedAt < until) return 'closed'
	return 'open'
}

/** CodeRabbit reports as of `until`: pushes at or after it are dropped and results at or after it are not in yet. */
function reportsAt(pr: PrFact, until: number): ReturnType<typeof pushReports> {
	return pushReports(pr)
		.filter((report) => report.push.pushedAt < until)
		.map((report) => (report.resultAt !== null && report.resultAt >= until ? { ...report, resultAt: null, latencyMin: null } : report))
}

/** Pushes after CodeRabbit's first result, as of `until` (`reviewRounds` cut at the window end). */
function roundsAt(pr: PrFact, until: number): number | null {
	const reports = reportsAt(pr, until)
	const results = reports.flatMap((report) => (report.resultAt === null ? [] : [report.resultAt]))
	if (results.length === 0) return null
	const first = Math.min(...results)
	return reports.filter((report) => report.push.pushedAt > first).length
}

/**
 * `readyAt` of collect-github.ts as of `until`: the later of the last check completion and the last
 * bot review on the head that was current at `until`, counting only times before `until` (and the merge).
 * A PR still open at `until` with a check on that head unfinished at `until` is not ready. A check that
 * starts at or after `until` (a later rerun) is not known yet and blocks nothing. A PR merged
 * before `until` keeps `readyAt`'s rule and ignores checks that finish after the merge: the owner merged
 * without them, and its ready-to-merge time stays comparable with `readyToMergeMin`.
 */
export function readyAtUntil(pr: PrFact, until: number): number | null {
	const head = pushesOf(pr).filter((push) => push.pushedAt < until).at(-1)
	if (head === undefined) return null
	const shas = new Set(head.shas)
	const mergedBefore = pr.mergedAt !== null && pr.mergedAt < until
	const pendingAtUntil = (check: PrFact['checks'][number]): boolean =>
		shas.has(check.headSha) && !(check.startedAt !== null && check.startedAt >= until) && (check.completedAt === null || check.completedAt >= until)
	if (!mergedBefore && pr.checks.some(pendingAtUntil)) return null
	const cutoff = pr.mergedAt ?? Number.POSITIVE_INFINITY
	const times: number[] = []
	for (const check of pr.checks) if (shas.has(check.headSha) && check.completedAt !== null) times.push(check.completedAt)
	for (const review of pr.reviews) if (review.isBot && review.commitSha !== null && shas.has(review.commitSha)) times.push(review.submittedAt)
	const before = times.filter((time) => time <= cutoff && time < until)
	return before.length === 0 ? null : Math.max(...before)
}

function indexPr(pr: PrFact, until: number): PrIndex {
	const end = Math.min(pr.mergedAt ?? pr.closedAt ?? until, until)
	const ci = mergeIntervals(
		pr.checks
			.filter((check) => !check.isReviewBot && check.startedAt !== null)
			.map((check) => ({ start: check.startedAt as number, end: check.completedAt ?? end })),
	)
	const reports = reportsAt(pr, until)
	const coderabbit: Interval[] = []
	const fix: Interval[] = []
	reports.forEach((report, index) => {
		const next = reports[index + 1]?.push.pushedAt ?? end
		if (report.outcome === 'no_bot' || report.outcome === 'skipped') return
		coderabbit.push({ start: report.push.pushedAt, end: report.resultAt ?? next })
		if (report.resultAt !== null && reports[index + 1] !== undefined) fix.push({ start: report.resultAt, end: next })
	})
	return { ci, coderabbit: mergeIntervals(coderabbit), fix: mergeIntervals(fix), readyAt: readyAtUntil(pr, until), end }
}

// ---------- per-session slices ----------

type Bucket = 'active' | 'wait' | 'polling' | 'ask_user'

interface SliceRecord {
	session: ProcessSession
	start: number
	end: number
	fullStart: number
	fullEnd: number
	bucket: Bucket
	phase: Phase
	phaseRule: string
	owner: WaitOwner | null
	ownerRule: string | null
	overnight: boolean
	overCap: boolean
	pending: Pending | null
	wakeCause: WakeCause
	signals: PhaseSignals
	model: string | null
}

interface Context {
	data: ProcessData
	until: number
	itemPeriods: Map<ItemFact, StatusPeriod[]>
	needsYou: Map<ItemFact, Interval[]>
	prIndex: Map<PrFact, PrIndex>
	botItems: Map<string, ItemFact[]>
	coordinatorDispatches: Map<ProcessSession, DispatchFact[]>
}

function buildContext(data: ProcessData): Context {
	const until = data.window.until
	const itemPeriods = new Map<ItemFact, StatusPeriod[]>()
	const needsYou = new Map<ItemFact, Interval[]>()
	for (const item of data.orca.items) {
		const periods = statusPeriods(item, until)
		itemPeriods.set(item, periods)
		needsYou.set(item, mergeIntervals(periods.filter((p) => p.status === 'needs_you')))
	}
	const prIndex = new Map<PrFact, PrIndex>()
	for (const pr of data.prs) prIndex.set(pr, indexPr(pr, until))
	const botItems = new Map<string, ItemFact[]>()
	for (const item of data.orca.items) {
		const key = botProject(item.bot)
		botItems.set(key, [...(botItems.get(key) ?? []), item])
	}
	const coordinatorDispatches = new Map<ProcessSession, DispatchFact[]>()
	for (const dispatch of data.orca.dispatches) {
		const coordinator = dispatch.coordinatorOrcaSessionId === null ? undefined : data.coordinators.get(dispatch.coordinatorOrcaSessionId)
		if (coordinator === undefined) continue
		coordinatorDispatches.set(coordinator, [...(coordinatorDispatches.get(coordinator) ?? []), dispatch])
	}
	return { data, until, itemPeriods, needsYou, prIndex, botItems, coordinatorDispatches }
}

function linkedItems(ctx: Context, session: ProcessSession): ItemFact[] {
	return session.role === 'bot_chat' ? (ctx.botItems.get(session.project) ?? []) : session.items
}

function callSignals(call: ToolCall): CallSignals {
	return {
		tool: call.tool,
		program: call.program,
		sub: call.sub,
		browser: call.browser,
		subagentType: call.subagentType,
		background: call.background,
		sleepSec: call.sleepSec,
		durationMs: call.end === null ? 0 : call.end - call.start,
	}
}

function wakeCauseOf(ctx: Context, session: ProcessSession, at: number): WakeCause {
	type Candidate = { at: number; cause: Exclude<WakeCause, null> }
	const candidates: Candidate[] = []
	const ids = new Set(session.orcaSessionIds)
	const dispatchIds = new Set(session.dispatches.map((d) => d.id))
	const from = at - WAKE_LOOKBACK_MS
	const to = at + 5_000
	if (session.role === 'bot_chat') {
		for (const item of ctx.botItems.get(session.project) ?? []) {
			for (const event of item.events) {
				if (event.at < from || event.at > to) continue
				if (event.actor === 'owner') candidates.push({ at: event.at, cause: 'owner_reply' })
			}
		}
	}
	for (const message of ctx.data.messages) {
		if (message.at < from || message.at > to) continue
		const toMe = (message.toOrcaSessionId !== null && ids.has(message.toOrcaSessionId)) || (message.toKind === 'dispatch' && message.dispatchId !== null && dispatchIds.has(message.dispatchId))
		if (!toMe) continue
		if (message.fromKind === 'system') candidates.push({ at: message.at, cause: 'item_notice' })
		else if (session.role === 'bot_chat') candidates.push({ at: message.at, cause: 'worker_message' })
		else candidates.push({ at: message.at, cause: 'coordinator_message' })
	}
	candidates.sort((a, b) => a.at - b.at)
	return candidates.at(-1)?.cause ?? null
}

function turnCauseOf(slice: TimelineSlice, wake: WakeCause): TurnCause {
	if (slice.wokenBy === 'human' || wake === 'owner_reply') return 'owner'
	if (wake === 'worker_message') return 'worker_message'
	if (wake === 'coordinator_message') return 'coordinator_message'
	switch (slice.wokenBy) {
		case 'dispatch':
			return 'dispatch'
		case 'task_notification':
			return 'background'
		case 'scheduled':
			return 'scheduled'
		default:
			return 'system'
	}
}

/** See `Pending.quota`: the rejection must also come before the wait ended. */
function quotaPendingAt(session: ProcessSession, start: number, end: number): boolean {
	const errors = session.fact.errors.some(
		(e) => e.kind === 'quota_rejected' && e.resetsAtMs !== undefined && e.at <= start + MIN && e.at < end && e.at >= start - 30 * MIN && e.resetsAtMs > start,
	)
	const hits = session.fact.codex?.limitHits.some((hit) => hit.resetsAt !== null && hit.at <= start + MIN && hit.at < end && hit.resetsAt > start) ?? false
	return errors || hits
}

function pendingFor(ctx: Context, session: ProcessSession, start: number, end: number, launchedRuns: Interval[]): Pending {
	const ci = mergeIntervals(session.prs.flatMap((pr) => ctx.prIndex.get(pr)?.ci ?? []))
	const coderabbit = mergeIntervals(session.prs.flatMap((pr) => ctx.prIndex.get(pr)?.coderabbit ?? []))
	const owner = mergeIntervals(linkedItems(ctx, session).flatMap((item) => ctx.needsYou.get(item) ?? []))
	const workers = mergeIntervals((ctx.coordinatorDispatches.get(session) ?? []).flatMap((d) => dispatchWorking(d, ctx.until) ?? []))
	return {
		ci: mostly(ci, start, end),
		coderabbit: mostly(coderabbit, start, end),
		gptRun: mostly(launchedRuns, start, end),
		ownerItem: mostly(owner, start, end),
		workers: mostly(workers, start, end),
		quota: quotaPendingAt(session, start, end),
	}
}

function startCause(session: ProcessSession): TurnCause {
	switch (session.fact.startedBy) {
		case 'human':
			return 'owner'
		case 'dispatch':
			return 'dispatch'
		case 'orca_message':
			return session.role === 'bot_chat' ? 'worker_message' : 'coordinator_message'
		default:
			return 'start'
	}
}

function sessionRecords(ctx: Context, session: ProcessSession): SliceRecord[] {
	const { since, until } = ctx.data.window
	const fact = session.fact
	const launchedByCall = new Map<ToolCall, CodexKind>()
	for (const run of session.launched) {
		if (run.launcher !== null && run.fact.codex !== undefined) launchedByCall.set(run.launcher.call, run.fact.codex.kind)
	}
	const launchedRuns = mergeIntervals(session.launched.map((run) => ({ start: run.fact.startedAt, end: run.fact.endedAt })))
	const backgroundCalls = fact.toolCalls.filter((call) => call.background === true).sort((a, b) => a.start - b.start)
	const consumed = new Set<ToolCall>()
	const mainRequests = fact.requests.filter((r) => r.thread === 0).sort((a, b) => a.at - b.at)
	const codexKind = fact.codex?.kind ?? null
	const agentPrompted = fact.codex !== undefined && (fact.codex.oneShot || fact.codex.parentSessionId !== null || fact.codex.source === 'subagent')
	const dispatchDoneAt = session.dispatches.length === 0 ? null : Math.max(...session.dispatches.map((d) => d.workerDoneAt ?? d.settledAt ?? Number.POSITIVE_INFINITY))
	const base = {
		role: session.role,
		project: session.project,
		worktree: session.worktree,
		codexKind,
	}
	const records: SliceRecord[] = []
	let turnCause = startCause(session)
	let requestCursor = 0
	for (const slice of fact.timeline) {
		const start = Math.max(slice.start, since)
		const end = Math.min(slice.end, until)
		const inWindow = end > start
		if (slice.state === 'wait_input') {
			const wakeCause = slice.end <= until ? wakeCauseOf(ctx, session, slice.end) : null
			const background = slice.end <= until && slice.wokenBy === 'task_notification' ? pickBackground(backgroundCalls, consumed, slice.start) : null
			if (inWindow) {
				const pending = pendingFor(ctx, session, start, end, launchedRuns)
				const signals: PhaseSignals = { ...base, state: 'wait_input', skill: null, call: null, launchedKind: null, turnCause, waitOwner: null }
				const backgroundKind = background === null ? null : (launchedByCall.get(background) ?? null)
				const { owner, rule } = attributeWait({
					kind: 'wait_input',
					provider: session.provider,
					role: session.role,
					agentPrompted,
					wokenBy: slice.end > until ? null : (slice.wokenBy ?? 'unknown'),
					wakeCause,
					durationMs: slice.end - slice.start,
					openAtEnd: slice.end > until,
					dispatchDone: dispatchDoneAt !== null && dispatchDoneAt <= slice.start,
					background: background === null ? null : { ...callSignals(background), launchedKind: backgroundKind },
					poll: null,
					pending,
				})
				const launchedKind = owner === 'gpt_review' ? (backgroundKind ?? launchedKindDuring(session, start, end)) : null
				records.push(waitRecord(session, slice, start, end, 'wait', { ...signals, launchedKind, waitOwner: owner }, owner, rule, pending, wakeCause))
			}
			turnCause = turnCauseOf(slice, wakeCause)
			continue
		}
		if (!inWindow) continue
		if (slice.state === 'tool' && slice.call !== undefined) {
			const call = fact.toolCalls[slice.call]
			const signals = callSignals(call)
			const kind: WaitKind | null = call.tool === 'AskUserQuestion' ? 'ask_user' : isPollingCall(signals) ? 'polling' : null
			const phaseSignals: PhaseSignals = { ...base, state: 'tool', skill: null, call: signals, launchedKind: launchedByCall.get(call) ?? null, turnCause, waitOwner: null }
			if (kind !== null) {
				const pending = pendingFor(ctx, session, start, end, launchedRuns)
				const { owner, rule } = attributeWait({
					kind,
					provider: session.provider,
					role: session.role,
					agentPrompted,
					wokenBy: null,
					wakeCause: null,
					durationMs: slice.end - slice.start,
					openAtEnd: false,
					dispatchDone: false,
					background: null,
					poll: signals,
					pending,
				})
				records.push(waitRecord(session, slice, start, end, kind === 'ask_user' ? 'ask_user' : 'polling', { ...phaseSignals, waitOwner: owner }, owner, rule, pending, null))
				continue
			}
			records.push(activeRecord(session, slice, start, end, phaseSignals))
			continue
		}
		while (requestCursor < mainRequests.length && mainRequests[requestCursor].at < slice.start) requestCursor++
		const request = mainRequests[requestCursor]
		const skill = request !== undefined && request.at <= slice.end ? request.skill : null
		records.push(activeRecord(session, slice, start, end, { ...base, state: slice.state, skill, call: null, launchedKind: null, turnCause, waitOwner: null }))
	}
	return records
}

/** Kind of the launched Codex run that overlaps `[start, end)` the most, or null when none does. */
function launchedKindDuring(session: ProcessSession, start: number, end: number): CodexKind | null {
	let best: { kind: CodexKind; ms: number } | null = null
	for (const run of session.launched) {
		const ms = Math.min(end, run.fact.endedAt) - Math.max(start, run.fact.startedAt)
		if (run.fact.codex !== undefined && ms > 0 && (best === null || ms > best.ms)) best = { kind: run.fact.codex.kind, ms }
	}
	return best?.kind ?? null
}

/** The latest unconsumed background call started before the wait: the notification usually answers the newest task. */
function pickBackground(calls: readonly ToolCall[], consumed: Set<ToolCall>, before: number): ToolCall | null {
	for (let i = calls.length - 1; i >= 0; i--) {
		const call = calls[i]
		if (call.start > before || consumed.has(call)) continue
		consumed.add(call)
		return call
	}
	return null
}

function activeRecord(session: ProcessSession, slice: TimelineSlice, start: number, end: number, signals: PhaseSignals): SliceRecord {
	const { phase, rule } = classifyPhase(signals)
	return {
		session,
		start,
		end,
		fullStart: slice.start,
		fullEnd: slice.end,
		bucket: 'active',
		phase,
		phaseRule: rule,
		owner: null,
		ownerRule: null,
		overnight: false,
		overCap: false,
		pending: null,
		wakeCause: null,
		signals,
		model: slice.model ?? null,
	}
}

function waitRecord(
	session: ProcessSession,
	slice: TimelineSlice,
	start: number,
	end: number,
	bucket: Bucket,
	signals: PhaseSignals,
	owner: WaitOwner,
	ownerRule: string,
	pending: Pending,
	wakeCause: WakeCause,
): SliceRecord {
	const { phase, rule } = classifyPhase(signals)
	return {
		session,
		start,
		end,
		fullStart: slice.start,
		fullEnd: slice.end,
		bucket,
		phase,
		phaseRule: rule,
		owner,
		ownerRule,
		overnight: isOvernight(slice.start, slice.end),
		overCap: slice.end - slice.start > IDLE_CAP_MS,
		pending,
		wakeCause,
		signals,
		model: null,
	}
}

function assertSessionReconciles(session: ProcessSession, records: readonly SliceRecord[], window: { since: number; until: number }): number {
	const wall = Math.max(0, Math.min(session.fact.endedAt, window.until) - Math.max(session.fact.startedAt, window.since))
	let sum = 0
	let previousEnd = Number.NEGATIVE_INFINITY
	for (const record of records) {
		if (record.start < previousEnd) throw new Error(`reconcile: overlapping slices in session ${prefix(session)}`)
		if (record.start < session.fact.startedAt || record.end > session.fact.endedAt) throw new Error(`reconcile: slice outside session ${prefix(session)}`)
		previousEnd = record.end
		sum += record.end - record.start
	}
	const untracked = wall - sum
	if (untracked < -1) throw new Error(`reconcile: session ${prefix(session)} slices exceed wall time by ${-untracked} ms`)
	return untracked
}

// ---------- requests ----------

interface RequestRecord {
	session: ProcessSession
	request: RequestPoint
	phase: Phase
	family: string
	uncached: number
	cacheRead: number
	cacheWrite: number
	output: number
	usd: number | null
}

function requestRecords(session: ProcessSession, records: readonly SliceRecord[], window: { since: number; until: number }): RequestRecord[] {
	const out: RequestRecord[] = []
	const sorted = [...records].sort((a, b) => a.start - b.start)
	for (const request of session.fact.requests) {
		if (request.at < window.since || request.at >= window.until) continue
		const slice = findSlice(sorted, request.at)
		const base: PhaseSignals = slice?.signals ?? {
			role: session.role,
			project: session.project,
			worktree: session.worktree,
			codexKind: session.fact.codex?.kind ?? null,
			state: 'request',
			skill: null,
			call: null,
			launchedKind: null,
			turnCause: 'start',
			waitOwner: null,
		}
		// A request during a wait is subagent or background work, not the waited-on Codex run: drop the run kind with the owner.
		const launchedKind = slice !== null && slice.bucket !== 'active' ? null : base.launchedKind
		const { phase } = classifyPhase({ ...base, state: 'request', skill: request.skill ?? base.skill, launchedKind, waitOwner: null })
		const nonCached = Math.max(0, request.promptTokens - request.cacheReadTokens)
		const totals = session.fact.threads[request.thread]?.models.find((m) => m.model === request.model)?.tokens
		const writeShare = totals === undefined ? 0 : ratio(totals.cacheWrite5m + totals.cacheWrite1h, totals.uncached + totals.cacheWrite5m + totals.cacheWrite1h)
		out.push({
			session,
			request,
			phase,
			family: modelFamily(request.model),
			uncached: nonCached * (1 - writeShare),
			cacheRead: request.cacheReadTokens,
			cacheWrite: nonCached * writeShare,
			output: request.outputTokens,
			usd: request.costUsd,
		})
	}
	return out
}

function ratio(part: number, whole: number): number {
	return whole <= 0 ? 0 : part / whole
}

function findSlice(sorted: readonly SliceRecord[], at: number): SliceRecord | null {
	let lo = 0
	let hi = sorted.length - 1
	let best: SliceRecord | null = null
	while (lo <= hi) {
		const mid = (lo + hi) >> 1
		if (sorted[mid].start <= at) {
			best = sorted[mid]
			lo = mid + 1
		} else hi = mid - 1
	}
	return best
}

// ---------- wait episodes ----------

interface WaitEpisode {
	session: ProcessSession
	owner: WaitOwner
	start: number
	end: number
	fullStart: number
	fullEnd: number
	ms: number
	overnight: boolean
	overCap: boolean
	pending: Pending | null
	rules: Set<string>
}

/** Consecutive waits of one session and owner, split by under 2 min of activity, are one episode (a poll loop). */
function waitEpisodes(records: readonly SliceRecord[]): WaitEpisode[] {
	const episodes: WaitEpisode[] = []
	let open: WaitEpisode | null = null
	for (const record of records) {
		if (record.owner === null) continue
		if (open !== null && open.session === record.session && open.owner === record.owner && record.start - open.end <= EPISODE_JOIN_GAP_MS) {
			open.end = record.end
			open.fullEnd = record.fullEnd
			open.ms += record.end - record.start
			open.overnight ||= record.overnight
			open.overCap ||= record.overCap
			open.rules.add(record.ownerRule ?? '')
			continue
		}
		open = {
			session: record.session,
			owner: record.owner,
			start: record.start,
			end: record.end,
			fullStart: record.fullStart,
			fullEnd: record.fullEnd,
			ms: record.end - record.start,
			overnight: record.overnight,
			overCap: record.overCap,
			pending: record.pending,
			rules: new Set([record.ownerRule ?? '']),
		}
		episodes.push(open)
	}
	for (const episode of episodes) episode.overnight ||= isOvernight(episode.fullStart, episode.fullEnd)
	return episodes
}

function pendingText(pending: Pending | null): string {
	if (pending === null) return '-'
	const names = (Object.keys(pending) as (keyof Pending)[]).filter((key) => pending[key])
	return names.length === 0 ? 'none' : names.join('+')
}

// ---------- owner notification audit ----------

interface OwnerEpisode {
	sources: Set<string>
	project: string
	items: Set<ItemFact>
	prs: Set<PrFact>
	sessions: Set<ProcessSession>
	blockedAt: number
	answeredAt: number | null
	notifiedAt: number | null
	answeredBy: string | null
}

function ownerEpisodes(ctx: Context, episodes: readonly WaitEpisode[]): OwnerEpisode[] {
	const { since, until } = ctx.data.window
	const raw: OwnerEpisode[] = []
	const asks = ctx.data.messages.filter((m) => m.type === 'ask')

	for (const item of ctx.data.items) {
		const periods = (ctx.itemPeriods.get(item) ?? []).filter((p) => p.status === 'needs_you' && p.end > since && p.start < until)
		for (const period of periods) {
			const answered = period.endActor === null ? null : period.end
			raw.push({
				sources: new Set(['item_needs_you']),
				project: itemProject(item),
				items: new Set([item]),
				prs: new Set(),
				sessions: new Set(),
				blockedAt: blockingAskAt(ctx, item, period.start, asks) ?? period.start,
				answeredAt: answered,
				notifiedAt: null,
				answeredBy: period.endActor,
			})
		}
	}

	for (const episode of episodes) {
		if (episode.owner !== 'owner') continue
		const direct = [...episode.rules].some((rule) => rule === 'owner.human_wake' || rule === 'owner.ask_user')
		if (!direct) continue
		const items = linkedItems(ctx, episode.session).filter((item) => overlapMs(ctx.needsYou.get(item) ?? [], episode.fullStart - NOTIFY_TOLERANCE_MS, episode.fullEnd) > 0)
		raw.push({
			sources: new Set([episode.rules.has('owner.ask_user') ? 'session_ask_user' : 'session_human_prompt']),
			project: episode.session.project,
			items: new Set(items),
			prs: new Set(),
			sessions: new Set([episode.session]),
			blockedAt: episode.fullStart,
			answeredAt: episode.fullEnd <= until ? episode.fullEnd : null,
			notifiedAt: null,
			answeredBy: 'owner',
		})
	}

	for (const pr of ctx.data.prs) {
		const ready = ctx.prIndex.get(pr)?.readyAt ?? null
		const state = prStateAt(pr, until)
		if (ready === null || state === 'closed') continue
		const mergedAt = state === 'merged' ? pr.mergedAt : null
		const end = mergedAt ?? until
		if (end <= since || ready >= until) continue
		const items = ctx.data.orca.items.filter((item) => item.prs.some((ref) => prKey(ref.repo, ref.number) === prKey(pr.repo, pr.number)))
		raw.push({
			sources: new Set(['pr_ready']),
			project: repoName(pr.repo),
			items: new Set(items),
			prs: new Set([pr]),
			sessions: new Set(),
			blockedAt: ready,
			answeredAt: mergedAt,
			notifiedAt: null,
			answeredBy: mergedAt === null ? null : 'merge',
		})
	}

	const merged = mergeOwnerEpisodes(raw, until)
	for (const episode of merged) episode.notifiedAt = firstNotice(ctx, episode, until)
	return merged
}

/**
 * The worker's `ask` counts as the start of the block only when the asking session was still in a
 * wait that began within 10 min of the ask and lasted past the move to Needs you: the coordinator's
 * immediate reply (median 6 s here) would otherwise hide that the worker kept waiting.
 */
function blockingAskAt(ctx: Context, item: ItemFact, movedAt: number, asks: readonly OrcaMessage[]): number | null {
	let best: number | null = null
	for (const ask of asks) {
		if (ask.dispatchId === null || !item.dispatchIds.includes(ask.dispatchId) || ask.at > movedAt || movedAt - ask.at > 3 * 3_600_000) continue
		const worker = ctx.data.sessions.find((s) => s.dispatches.some((d) => d.id === ask.dispatchId) && s.role === 'worker')
		const waiting = worker?.fact.timeline.some((slice) => slice.state === 'wait_input' && slice.start >= ask.at - MIN && slice.start <= ask.at + 10 * MIN && slice.end >= movedAt)
		if (waiting === true && (best === null || ask.at < best)) best = ask.at
	}
	return best
}

function mergeOwnerEpisodes(raw: OwnerEpisode[], until: number): OwnerEpisode[] {
	const parent = raw.map((_, index) => index)
	const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
	for (let i = 0; i < raw.length; i++) {
		for (let j = i + 1; j < raw.length; j++) {
			const a = raw[i]
			const b = raw[j]
			const samePr = [...a.prs].some((pr) => b.prs.has(pr))
			const itemEpisode = a.prs.size === 0 || b.prs.size === 0
			const shared = samePr || (itemEpisode && [...a.items].some((item) => b.items.has(item)))
			if (!shared) continue
			const aEnd = a.answeredAt ?? until
			const bEnd = b.answeredAt ?? until
			if (a.blockedAt < bEnd && b.blockedAt < aEnd) parent[find(i)] = find(j)
		}
	}
	const groups = new Map<number, OwnerEpisode>()
	raw.forEach((episode, index) => {
		const root = find(index)
		const group = groups.get(root)
		if (group === undefined) {
			groups.set(root, { ...episode, sources: new Set(episode.sources), items: new Set(episode.items), prs: new Set(episode.prs), sessions: new Set(episode.sessions) })
			return
		}
		for (const source of episode.sources) group.sources.add(source)
		for (const item of episode.items) group.items.add(item)
		for (const pr of episode.prs) group.prs.add(pr)
		for (const session of episode.sessions) group.sessions.add(session)
		group.blockedAt = Math.min(group.blockedAt, episode.blockedAt)
		group.answeredAt = group.answeredAt === null || episode.answeredAt === null ? null : Math.max(group.answeredAt, episode.answeredAt)
		if (group.answeredAt === null) group.answeredBy = null
	})
	return [...groups.values()]
}

function firstNotice(ctx: Context, episode: OwnerEpisode, until: number): number | null {
	const from = episode.blockedAt - NOTIFY_TOLERANCE_MS
	const to = episode.answeredAt ?? until
	let first: number | null = null
	for (const item of episode.items) {
		for (const period of ctx.needsYou.get(item) ?? []) {
			if (period.end <= from || period.start > to) continue
			const at = Math.max(period.start, episode.blockedAt)
			if (first === null || at < first) first = at
		}
	}
	return first
}

// ---------- quota stops ----------

interface QuotaStop {
	provider: string
	projects: Set<string>
	firstAt: number
	resetsAt: number
	rejections: number
	/** Per session: its first rejection and the next model call after it (Codex: the next exec run with requests, account-wide). */
	sessions: Map<ProcessSession, { at: number; resumedAt: number | null }>
}

const RESET_SAME_MS = 2 * MIN

/**
 * One row per provider and reset time (within 2 min: Codex names the same reset as 10:56:00 and
 * 10:56:12). Codex `quota_rejected` errors carry no reset, so Codex rows come from `limitHits`.
 */
function quotaStops(ctx: Context): QuotaStop[] {
	const { since, until } = ctx.data.window
	const groups: QuotaStop[] = []
	const add = (provider: string, session: ProcessSession, at: number, resetsAt: number, resumedAt: number | null): void => {
		const group = groups.find((g) => g.provider === provider && Math.abs(g.resetsAt - resetsAt) <= RESET_SAME_MS) ?? { provider, projects: new Set<string>(), firstAt: at, resetsAt, rejections: 0, sessions: new Map() }
		group.firstAt = Math.min(group.firstAt, at)
		group.rejections++
		group.projects.add(session.project)
		const seen = group.sessions.get(session)
		if (seen === undefined || at < seen.at) group.sessions.set(session, { at, resumedAt })
		if (!groups.includes(group)) groups.push(group)
	}
	const codexRuns = ctx.data.sessions
		.filter((s) => s.provider === 'codex' && s.fact.codex?.oneShot === true && s.fact.startedAt < until && s.fact.requests.some((r) => r.at < until))
		.sort((a, b) => a.fact.startedAt - b.fact.startedAt)
	for (const session of ctx.data.sessions) {
		if (session.provider === 'codex') {
			for (const hit of session.fact.codex?.limitHits ?? []) {
				if (hit.resetsAt === null || hit.at < since || hit.at >= until) continue
				const resetsAt = hit.resetsAt
				add('codex', session, hit.at, resetsAt, codexRuns.find((run) => run.fact.startedAt >= resetsAt)?.fact.startedAt ?? null)
			}
			continue
		}
		for (const error of session.fact.errors) {
			if (error.kind !== 'quota_rejected' || error.resetsAtMs === undefined || error.at < since || error.at >= until) continue
			add(session.provider, session, error.at, error.resetsAtMs, modelResumeAt(session.fact.timeline, error.at, until))
		}
	}
	return groups.sort((a, b) => a.firstAt - b.firstAt)
}

/** The first model slice after a rejection, if it started before `until`. */
export function modelResumeAt(timeline: readonly TimelineSlice[], at: number, until: number): number | null {
	const start = timeline.find((slice) => slice.state === 'model' && slice.start > at)?.start ?? null
	return start !== null && start < until ? start : null
}

/** Time a session sat between its rejection and its resume; a session that never resumed in the window parks nothing. */
function quotaParks(stops: readonly QuotaStop[]): Map<ProcessSession, Interval[]> {
	const parks = new Map<ProcessSession, Interval[]>()
	for (const stop of stops) {
		for (const [session, hit] of stop.sessions) {
			if (hit.resumedAt === null) continue
			parks.set(session, [...(parks.get(session) ?? []), { start: hit.at, end: Math.max(hit.at, hit.resumedAt) }])
		}
	}
	return parks
}

// ---------- PR lead time ----------

/**
 * Precedence of the PR partition. Owner outranks quota: a rejected Codex run parks its launcher
 * only if the launcher waits for it, and a ready PR or an item in Needs you waits on the owner
 * whatever GPT's window says.
 */
const PR_PARTS = ['agent_active', 'gpt_run', 'ci', 'coderabbit', 'owner', 'quota', 'fix_idle', 'idle'] as const
type PrPart = (typeof PR_PARTS)[number]

interface PrBreakdown {
	pr: PrFact
	project: string
	kind: 'impl' | 'arena_docs' | 'retro'
	state: string
	leadMs: number
	parts: Record<PrPart, number>
	rawCodeRabbitMs: number
	rawOwnerReadyMs: number
	needsYouMs: number
	rounds: number | null
	sessions: ProcessSession[]
	lines: number
	requests: number
	usd: number
	tokens: number
}

function prKind(pr: PrFact): PrBreakdown['kind'] {
	if (/retro/.test(pr.branch)) return 'retro'
	if (/^grill\/|arena|^docs\/|research|proposal/.test(pr.branch)) return 'arena_docs'
	return 'impl'
}

function prBreakdowns(ctx: Context, records: readonly SliceRecord[], requests: readonly RequestRecord[], parks: Map<ProcessSession, Interval[]>): PrBreakdown[] {
	const { since, until } = ctx.data.window
	const activeBySession = new Map<ProcessSession, Interval[]>()
	for (const record of records) {
		if (record.bucket !== 'active') continue
		activeBySession.set(record.session, [...(activeBySession.get(record.session) ?? []), { start: record.start, end: record.end }])
	}
	const share = sessionPrShares(ctx)
	const out: PrBreakdown[] = []
	for (const pr of ctx.data.prs) {
		if (pr.createdAt < since || pr.createdAt >= until) continue
		const index = ctx.prIndex.get(pr) as PrIndex
		const lead: Interval = { start: pr.createdAt, end: index.end }
		const sessions = ctx.data.sessions.filter((s) => s.prs.includes(pr))
		const items = ctx.data.orca.items.filter((item) => item.prs.some((ref) => prKey(ref.repo, ref.number) === prKey(pr.repo, pr.number)))
		const state = prStateAt(pr, until)
		const ownerSet = mergeIntervals([
			...(index.readyAt !== null && state !== 'closed' ? [{ start: index.readyAt, end: index.end }] : []),
			...items.flatMap((item) => ctx.needsYou.get(item) ?? []),
		])
		const sets: Record<Exclude<PrPart, 'idle'>, Interval[]> = {
			agent_active: mergeIntervals(sessions.filter((s) => s.provider !== 'codex').flatMap((s) => activeBySession.get(s) ?? [])),
			gpt_run: mergeIntervals(sessions.filter((s) => s.provider === 'codex').map((s) => ({ start: s.start, end: s.end }))),
			ci: index.ci,
			coderabbit: index.coderabbit,
			quota: mergeIntervals(sessions.flatMap((s) => parks.get(s) ?? [])),
			owner: ownerSet,
			fix_idle: index.fix,
		}
		const parts = partition(lead, sets)
		const leadMs = lead.end - lead.start
		const sum = PR_PARTS.reduce((total, part) => total + parts[part], 0)
		if (Math.abs(sum - leadMs) > 1) throw new Error(`reconcile: PR ${prKey(pr.repo, pr.number)} parts ${sum} != lead ${leadMs}`)
		const rawCodeRabbitMs = reportsAt(pr, until).reduce((total, report) => total + (report.latencyMin ?? 0) * MIN, 0)
		const prRequests = requests.filter((r) => share.get(r.session)?.has(pr) === true)
		out.push({
			pr,
			project: repoName(pr.repo),
			kind: prKind(pr),
			state,
			leadMs,
			parts,
			rawCodeRabbitMs,
			rawOwnerReadyMs: index.readyAt !== null && state === 'merged' && pr.mergedAt !== null ? Math.max(0, pr.mergedAt - index.readyAt) : 0,
			needsYouMs: overlapMs(mergeIntervals(items.flatMap((item) => ctx.needsYou.get(item) ?? [])), lead.start, lead.end),
			rounds: roundsAt(pr, until),
			sessions,
			lines: pr.additions + pr.deletions,
			requests: prRequests.reduce((total, r) => total + (share.get(r.session)?.get(pr) ?? 0), 0),
			usd: prRequests.reduce((total, r) => total + (r.usd ?? 0) * (share.get(r.session)?.get(pr) ?? 0), 0),
			tokens: prRequests.reduce((total, r) => total + (r.uncached + r.cacheRead + r.cacheWrite + r.output) * (share.get(r.session)?.get(pr) ?? 0), 0),
		})
	}
	return out
}

/** A session linked to several PRs splits its requests evenly among them (allocated). */
function sessionPrShares(ctx: Context): Map<ProcessSession, Map<PrFact, number>> {
	const shares = new Map<ProcessSession, Map<PrFact, number>>()
	for (const session of ctx.data.sessions) {
		if (session.prs.length === 0) continue
		shares.set(session, new Map(session.prs.map((pr) => [pr, 1 / session.prs.length])))
	}
	return shares
}

/** Splits an interval by precedence: each instant goes to the first set (in `PR_PARTS` order) that covers it. */
function partition(lead: Interval, sets: Record<Exclude<PrPart, 'idle'>, Interval[]>): Record<PrPart, number> {
	const parts = Object.fromEntries(PR_PARTS.map((part) => [part, 0])) as Record<PrPart, number>
	const cuts = new Set<number>([lead.start, lead.end])
	for (const intervals of Object.values(sets)) {
		for (const i of intervals) {
			if (i.start > lead.start && i.start < lead.end) cuts.add(i.start)
			if (i.end > lead.start && i.end < lead.end) cuts.add(i.end)
		}
	}
	const points = [...cuts].sort((a, b) => a - b)
	for (let k = 0; k + 1 < points.length; k++) {
		const mid = (points[k] + points[k + 1]) / 2
		const part = (PR_PARTS.slice(0, -1) as Exclude<PrPart, 'idle'>[]).find((name) => contains(sets[name], mid)) ?? 'idle'
		parts[part] += points[k + 1] - points[k]
	}
	return parts
}

// ---------- items ----------

/** Status columns of the item table: every non-done state `statusPeriods` yields, so the columns add up to the lead. */
export const ITEM_STATUS_COLUMNS: readonly string[] = ['planned', 'in_progress', 'waiting', 'needs_you', ANSWERED]

interface ItemLead {
	item: ItemFact
	leadMs: number
	done: boolean
	statusMs: Record<string, number>
	dispatches: number
	prs: number
	usd: number
	tokens: number
	requests: number
}

function itemLeads(ctx: Context, requests: readonly RequestRecord[]): ItemLead[] {
	const { since, until } = ctx.data.window
	const out: ItemLead[] = []
	const itemShare = new Map<ProcessSession, number>()
	for (const session of ctx.data.sessions) if (session.items.length > 0) itemShare.set(session, 1 / session.items.length)
	for (const item of ctx.data.items) {
		const periods = ctx.itemPeriods.get(item) ?? []
		const statusMs: Record<string, number> = {}
		for (const period of periods) {
			const ms = Math.max(0, Math.min(period.end, until) - Math.max(period.start, since))
			if (period.status === 'done') continue
			statusMs[period.status] = (statusMs[period.status] ?? 0) + ms
		}
		// `statusPeriods` stops at `until`, so the last period is the status as of the window end.
		const doneAt = periods.find((p, index) => p.status === 'done' && index === periods.length - 1)?.start ?? null
		const end = Math.min(doneAt ?? until, until)
		const linked = requests.filter((r) => r.session.items.includes(item))
		const weight = (r: RequestRecord): number => itemShare.get(r.session) ?? 0
		out.push({
			item,
			leadMs: Math.max(0, end - Math.max(item.createdAt, since)),
			done: doneAt !== null,
			statusMs,
			dispatches: item.dispatchIds.length,
			prs: item.prs.length,
			usd: linked.reduce((t, r) => t + (r.usd ?? 0) * weight(r), 0),
			tokens: linked.reduce((t, r) => t + (r.uncached + r.cacheRead + r.cacheWrite + r.output) * weight(r), 0),
			requests: linked.reduce((t, r) => t + weight(r), 0),
		})
	}
	return out
}

// ---------- stalls and reactions ----------

interface Stall {
	session: ProcessSession
	dispatch: DispatchFact
	episode: WaitEpisode
}

const WORKER_SIGNALS: ReadonlySet<string> = new Set(['ask', 'status', 'escalation', 'worker_done'])

function stalls(ctx: Context, episodes: readonly WaitEpisode[]): Stall[] {
	const out: Stall[] = []
	for (const episode of episodes) {
		if (episode.session.role !== 'worker' || episode.ms < STALL_MIN_MS || episode.owner === 'idle_done') continue
		const dispatch = episode.session.dispatches.find((d) => {
			const working = dispatchWorking(d, ctx.until)
			return working !== null && working.start <= episode.start && working.end >= episode.end
		})
		if (dispatch === undefined) continue
		const ids = new Set(episode.session.orcaSessionIds)
		const spoke = ctx.data.messages.some((m) => isWorkerSignal(m, dispatch.id, ids) && m.at >= episode.start - STALL_QUIET_BEFORE_MS && m.at <= episode.end)
		if (!spoke) out.push({ session: episode.session, dispatch, episode })
	}
	return out.sort((a, b) => b.episode.ms - a.episode.ms)
}

/**
 * A message the worker sent: from one of its Orca session ids, or tagged with its dispatch from a
 * worker-side endpoint (`dispatch` for asks, `structured` for status, escalation, and `worker_done`).
 * A coordinator's `status` to the dispatch carries the dispatch id too, so the id alone does not name the sender.
 */
export function isWorkerSignal(message: OrcaMessage, dispatchId: string, workerIds: ReadonlySet<string>): boolean {
	if (!WORKER_SIGNALS.has(message.type)) return false
	if (message.fromOrcaSessionId !== null && workerIds.has(message.fromOrcaSessionId)) return true
	return message.dispatchId === dispatchId && (message.fromKind === 'dispatch' || message.fromKind === 'structured')
}

interface Reaction {
	type: string
	at: number
	reactMs: number | null
}

/** Time from a worker message to the coordinator's next turn start (the end of its next wait), or 0 if it was mid-turn and picked it up then. */
function reactions(ctx: Context): { reactions: Reaction[]; unlinked: number } {
	const out: Reaction[] = []
	let unlinked = 0
	for (const message of ctx.data.messages) {
		if (!['worker_done', 'ask', 'escalation'].includes(message.type) || message.toOrcaSessionId === null) continue
		const coordinator = ctx.data.coordinators.get(message.toOrcaSessionId)
		if (coordinator === undefined) {
			unlinked++
			continue
		}
		out.push({ type: message.type, at: message.at, reactMs: reactionMs(coordinator.fact.timeline, message.at, message.deliveredAt ?? message.at, ctx.until) })
	}
	return { reactions: out, unlinked }
}

/** 0 when delivery falls in an active turn; otherwise the end of the wait it fell in (or the next one), if that end is before `until`. Null for a delivery at or after `until`. */
export function reactionMs(timeline: readonly TimelineSlice[], sentAt: number, deliveredAt: number, until: number): number | null {
	if (deliveredAt >= until) return null
	if (timeline.some((slice) => slice.state !== 'wait_input' && slice.start <= deliveredAt && deliveredAt < slice.end)) return 0
	const wake = timeline.find((slice) => slice.state === 'wait_input' && slice.end >= deliveredAt)
	if (wake === undefined || wake.end >= until) return null
	return Math.max(0, wake.end - sentAt)
}

// ---------- report ----------

function sum<T>(values: readonly T[], pick: (value: T) => number): number {
	return values.reduce((total, value) => total + pick(value), 0)
}

function distMin(values: readonly number[]): { n: number; median: number | null; p90: number | null; max: number | null } {
	const d = dist(values.map((v) => v / MIN))
	return d
}

function pctTotals(session: ProcessSession, windowMinutes: number): number {
	return sum(session.fact.codex?.windowBurn.filter((w) => w.windowMinutes === windowMinutes) ?? [], (w) => w.attributedPct ?? 0)
}

export interface FlowReport {
	window: { since: string; until: string }
	/** One note per collected file that starts after the window start. */
	coverage: string[]
	markdown: string
	counts: Record<string, number>
}

export function buildFlowReport(data: ProcessData): FlowReport {
	const ctx = buildContext(data)
	const { since, until } = data.window
	const out: string[] = []
	const allRecords: SliceRecord[] = []
	const allRequests: RequestRecord[] = []
	let untrackedMs = 0
	for (const session of data.sessions) {
		const records = sessionRecords(ctx, session)
		untrackedMs += assertSessionReconciles(session, records, data.window)
		allRecords.push(...records)
		allRequests.push(...requestRecords(session, records, data.window))
	}
	const episodes = waitEpisodes(allRecords)
	const stops = quotaStops(ctx)
	const parks = quotaParks(stops)
	const coverage = Object.entries(data.collectedSince).flatMap(([name, fileSince]) => {
		const file = name === 'orca' || name === 'github' ? `${name}.json` : `${name}-sessions.json`
		const note = fileSince === null ? null : coverageNote(file, fileSince, since)
		return note === null ? [] : [note]
	})

	out.push(`# Flow report ${fmtUtc(since)}Z → ${fmtUtc(until)}Z (local UTC-3: ${fmtLocal(since)} → ${fmtLocal(until)})\n`)
	for (const note of coverage) out.push(`> Coverage: ${note}\n`)
	out.push(
		`Sessions in window: ${data.sessions.length} (claude ${data.sessions.filter((s) => s.provider === 'claude').length}, codex ${data.sessions.filter((s) => s.provider === 'codex').length}, gemini ${data.sessions.filter((s) => s.provider === 'gemini').length}). Untracked session time (after the last slice): ${fmtNum(untrackedMs / MIN)} min.\n`,
	)

	// ---- phase × project
	const projects = [...new Set(data.sessions.map((s) => s.project))].sort()
	const phaseRows: (string | number)[][] = []
	for (const phase of PHASES) {
		for (const project of projects) {
			const recs = allRecords.filter((r) => r.phase === phase && r.session.project === project)
			const reqs = allRequests.filter((r) => r.phase === phase && r.session.project === project)
			if (recs.length === 0 && reqs.length === 0) continue
			const touched = new Set([...recs.map((r) => r.session), ...reqs.map((r) => r.session)])
			const codexSessions = [...touched].filter((s) => s.provider === 'codex')
			const codexShare = (s: ProcessSession): number => ratio(reqs.filter((r) => r.session === s).length, allRequests.filter((r) => r.session === s).length)
			phaseRows.push([
				phase,
				project,
				touched.size,
				fmtNum(sum(recs.filter((r) => r.bucket === 'active'), (r) => r.end - r.start) / MIN),
				fmtNum(sum(recs.filter((r) => r.bucket !== 'active'), (r) => r.end - r.start) / MIN),
				reqs.length,
				fmtNum(sum(reqs, (r) => r.uncached) / 1e6, 2),
				fmtNum(sum(reqs, (r) => r.cacheRead) / 1e6, 1),
				fmtNum(sum(reqs, (r) => r.cacheWrite) / 1e6, 2),
				fmtNum(sum(reqs, (r) => r.output) / 1e6, 2),
				fmtNum(sum(reqs, (r) => r.usd ?? 0), 0),
				codexSessions.length === 0 ? '-' : `${fmtNum(sum(codexSessions, (s) => pctTotals(s, 300) * codexShare(s)), 0)} / ${fmtNum(sum(codexSessions, (s) => pctTotals(s, 10080) * codexShare(s)), 0)}`,
			])
		}
	}
	out.push(
		table(
			'Phase × project. Basis: minutes exact (clipped timeline slices); phase allocated by the rule table; tokens exact per request except the uncached/cache-write split, allocated by each thread-model ratio; USD is API-equivalent list price for Claude only. Active = model + tool excluding polling and AskUserQuestion; wait = wait_input + polling + AskUserQuestion. Codex % = 5h / weekly window share attributed by the collector, allocated to phases by request share. Excludes time after a session\'s last record.',
			['phase', 'project', 'sessions', 'active min', 'wait min', 'requests', 'uncached M', 'cache read M', 'cache write M', 'output M', 'USD', 'codex 5h/wk %'],
			phaseRows,
		),
	)

	const families = ['fable', 'opus', 'sonnet', 'haiku', 'gpt', 'gemini', 'other']
	const familyRows: (string | number)[][] = []
	for (const phase of PHASES) {
		for (const family of families) {
			const reqs = allRequests.filter((r) => r.phase === phase && r.family === family)
			const modelMs = sum(allRecords.filter((r) => r.phase === phase && r.model !== null && modelFamily(r.model) === family), (r) => r.end - r.start)
			if (reqs.length === 0) continue
			familyRows.push([phase, family, new Set(reqs.map((r) => r.session)).size, reqs.length, fmtNum(modelMs / MIN), fmtNum(sum(reqs, (r) => r.uncached + r.cacheWrite) / 1e6, 2), fmtNum(sum(reqs, (r) => r.cacheRead) / 1e6, 1), fmtNum(sum(reqs, (r) => r.output) / 1e6, 2), fmtNum(sum(reqs, (r) => r.usd ?? 0), 0)])
		}
	}
	out.push(table('Phase × model family. Basis: requests exact (main and subagent threads), phase allocated from the main-thread slice at request time; model min = main-thread model slices only (subagent time is inside its parent\'s tool or wait slice).', ['phase', 'family', 'sessions', 'requests', 'model min', 'input M (uncached+write)', 'cache read M', 'output M', 'USD'], familyRows))

	// ---- wait table
	const waitRows: (string | number)[][] = []
	for (const owner of WAIT_OWNERS) {
		for (const project of projects) {
			const eps = episodes.filter((e) => e.owner === owner && e.session.project === project)
			if (eps.length === 0) continue
			const process = eps.filter((e) => !e.overnight && !e.overCap)
			const d = distMin(eps.map((e) => e.ms))
			const dp = distMin(process.map((e) => e.ms))
			waitRows.push([owner, project, eps.length, fmtNum(sum(eps, (e) => e.ms) / MIN), fmtNum(d.median, 1), fmtNum(d.p90, 1), fmtNum(d.max), process.length, fmtNum(sum(process, (e) => e.ms) / MIN), fmtNum(dp.median, 1), fmtNum(dp.p90, 1), fmtNum(dp.max)])
		}
	}
	out.push(
		table(
			`Wait owners × project. Basis: exact durations (clipped to the window), owner allocated by the wait rule table; an episode joins waits of one session and owner split by ≤2 min of activity. "Process" columns drop episodes flagged overnight (>3 h overlapping 01:00-09:00 local) or over the ${IDLE_CAP_MS / 3_600_000} h cap. Excludes time after a session's last record.`,
			['owner', 'project', 'episodes', 'total min', 'median', 'p90', 'max', 'process eps', 'process min', 'p. median', 'p. p90', 'p. max'],
			waitRows,
		),
	)

	const longest = episodes.filter((e) => e.owner !== 'idle_done').sort((a, b) => b.ms - a.ms).slice(0, 25)
	out.push(
		table(
			'25 longest waits (idle_done excluded). Basis: exact durations, owner allocated. Minutes are clipped to the window; start is the true start.',
			['project', 'worktree', 'session', 'owner', 'start UTC', 'start local', 'min', 'flags', 'pending', 'rule', 'items', 'PRs'],
			longest.map((e) => [
				e.session.project,
				e.session.worktree ?? '-',
				prefix(e.session),
				e.owner,
				fmtUtc(e.fullStart),
				fmtLocal(e.fullStart),
				fmtNum(e.ms / MIN),
				[e.overnight ? 'overnight' : '', e.overCap ? 'over-cap' : ''].filter(Boolean).join(' ') || '-',
				pendingText(e.pending),
				[...e.rules].join(','),
				e.session.items.map((i) => `#${i.number}`).join(' ') || '-',
				e.session.prs.map((p) => prKey(p.repo, p.number)).join(' ') || '-',
			]),
		),
	)

	// ---- owner notification audit
	const owners = ownerEpisodes(ctx, episodes)
	const ownerView = owners.map((e) => {
		const answered = e.answeredAt
		const notified = e.notifiedAt !== null && (answered === null || e.notifiedAt <= answered) ? e.notifiedAt : null
		const blockedEnd = Math.min(answered ?? until, until)
		return {
			e,
			notified,
			silent: notified === null,
			notifyDelayMs: notified === null ? null : notified - e.blockedAt,
			answerDelayMs: answered === null ? null : answered - (notified ?? e.blockedAt),
			blockedMs: Math.max(0, blockedEnd - Math.max(e.blockedAt, since)),
			overnight: isOvernight(e.blockedAt, answered ?? until),
		}
	})
	const auditRows: (string | number)[][] = []
	for (const project of [...new Set(ownerView.map((v) => v.e.project))].sort()) {
		for (const night of [false, true]) {
			const group = ownerView.filter((v) => v.e.project === project && v.overnight === night)
			if (group.length === 0) continue
			const notify = distMin(group.flatMap((v) => (v.notifyDelayMs === null ? [] : [v.notifyDelayMs])))
			const answer = distMin(group.flatMap((v) => (v.answerDelayMs === null ? [] : [v.answerDelayMs])))
			auditRows.push([project, night ? 'overnight' : 'day', group.length, group.filter((v) => v.silent).length, `${fmtNum((100 * group.filter((v) => v.silent).length) / group.length)}%`, fmtNum(notify.median, 1), fmtNum(notify.p90, 1), fmtNum(answer.median, 1), fmtNum(answer.p90, 1), group.filter((v) => v.e.answeredAt === null).length, fmtNum(sum(group, (v) => v.blockedMs) / MIN)])
		}
	}
	const bySource: Record<string, number> = {}
	for (const v of ownerView) for (const s of v.e.sources) bySource[s] = (bySource[s] ?? 0) + 1
	out.push(
		table(
			`Owner notification audit. Basis: exact timestamps; blockedAt inferred (earliest of the worker's still-pending ask, the session wait start, or PR ready time), notifiedAt = first moment ≥ blockedAt−2 min that a linked item was in Needs you. Episodes merged across sources when they share an item or PR and overlap: sources ${Object.entries(bySource).map(([k, v]) => `${k} ${v}`).join(', ')}. Silent = no Needs-you on a linked item before the answer (GitHub emails and chat replies are not visible). Blocked min clipped to the window.`,
			['project', 'when', 'episodes', 'silent', 'silent %', 'notify med', 'notify p90', 'answer med', 'answer p90', 'unanswered', 'blocked min'],
			auditRows,
		),
	)
	const worst = ownerView
		.filter((v) => v.silent || (v.notifyDelayMs ?? 0) > 5 * MIN)
		.sort((a, b) => (b.silent ? b.blockedMs : (b.notifyDelayMs ?? 0)) - (a.silent ? a.blockedMs : (a.notifyDelayMs ?? 0)))
		.slice(0, 15)
	out.push(
		table(
			'15 worst silent or late-notified owner episodes. Basis: as above.',
			['project', 'sources', 'items', 'PRs', 'sessions', 'blocked UTC', 'local', 'notify delay min', 'answered UTC', 'blocked min', 'silent', 'overnight'],
			worst.map((v) => [
				v.e.project,
				[...v.e.sources].join('+'),
				[...v.e.items].map((i) => `#${i.number}`).join(' ') || '-',
				[...v.e.prs].map((p) => prKey(p.repo, p.number)).join(' ') || '-',
				[...v.e.sessions].map(prefix).join(' ') || '-',
				fmtUtc(v.e.blockedAt),
				fmtLocal(v.e.blockedAt),
				v.notifyDelayMs === null ? '-' : fmtNum(v.notifyDelayMs / MIN, 1),
				v.e.answeredAt === null ? 'open' : fmtUtc(v.e.answeredAt),
				fmtNum(v.blockedMs / MIN),
				v.silent ? 'yes' : 'no',
				v.overnight ? 'yes' : 'no',
			]),
		),
	)

	// ---- stalls nobody saw
	const stallList = stalls(ctx, episodes)
	const stallByOwner: Record<string, { n: number; ms: number }> = {}
	for (const s of stallList) {
		const entry = (stallByOwner[s.episode.owner] ??= { n: 0, ms: 0 })
		entry.n++
		entry.ms += s.episode.ms
	}
	out.push(
		table(
			`Stalls nobody saw: a worker wait or poll ≥${STALL_MIN_MS / MIN} min while its dispatch was still working, with no ask/status/escalation/worker_done from it from ${STALL_QUIET_BEFORE_MS / MIN} min before to the end. Basis: exact times, owner allocated.`,
			['owner', 'stalls', 'minutes'],
			Object.entries(stallByOwner).sort((a, b) => b[1].ms - a[1].ms).map(([owner, v]) => [owner, v.n, fmtNum(v.ms / MIN)]),
		),
	)
	out.push(
		table(
			'Longest 12 stalls.',
			['project', 'worktree', 'session', 'owner', 'start UTC', 'local', 'min', 'pending', 'items', 'PRs'],
			stallList.slice(0, 12).map((s) => [s.session.project, s.session.worktree ?? '-', prefix(s.session), s.episode.owner, fmtUtc(s.episode.fullStart), fmtLocal(s.episode.fullStart), fmtNum(s.episode.ms / MIN), pendingText(s.episode.pending), s.session.items.map((i) => `#${i.number}`).join(' ') || '-', s.session.prs.map((p) => prKey(p.repo, p.number)).join(' ') || '-']),
		),
	)
	const react = reactions(ctx)
	const reactRows = ['worker_done', 'ask', 'escalation'].map((type) => {
		const values = react.reactions.filter((r) => r.type === type && r.reactMs !== null).map((r) => r.reactMs as number)
		const d = distMin(values)
		return [type, values.length, fmtNum(d.median, 1), fmtNum(d.p90, 1), fmtNum(d.max, 1)]
	})
	out.push(table(`Coordinator reaction to worker messages: message time → end of the coordinator's next wait (0 when it was mid-turn). Basis: exact times, estimated pickup. ${react.unlinked} messages went to a coordinator with no joined session.`, ['type', 'n', 'median min', 'p90 min', 'worst min'], reactRows))
	out.push(
		table(
			'Quota stops. Basis: reset time exact from the provider; resume = the session\'s next model call (Claude, Gemini) or the next Codex exec run with requests, account-wide (Codex); beyond reset = latest resume − reset; parked = union over sessions of [rejection, resume]. Sessions that never resumed in the window park nothing here.',
			['provider', 'projects', 'first hit UTC', 'local', 'resets UTC', 'rejections', 'sessions', 'resumed', 'never resumed', 'latest resume UTC', 'beyond reset min', 'parked min'],
			stops.map((stop) => {
				const hits = [...stop.sessions.values()]
				const resumed = hits.flatMap((hit) => (hit.resumedAt === null ? [] : [hit.resumedAt]))
				const latest = resumed.length === 0 ? null : Math.max(...resumed)
				return [
					stop.provider,
					[...stop.projects].join(', '),
					fmtUtc(stop.firstAt),
					fmtLocal(stop.firstAt),
					fmtUtc(stop.resetsAt),
					stop.rejections,
					hits.length,
					resumed.length,
					hits.length - resumed.length,
					latest === null ? '-' : fmtUtc(latest),
					latest === null ? '-' : fmtNum((latest - stop.resetsAt) / MIN, 1),
					fmtNum(sum(mergeIntervals(hits.flatMap((hit) => (hit.resumedAt === null ? [] : [{ start: hit.at, end: hit.resumedAt }]))), (i) => i.end - i.start) / MIN),
				]
			}),
		),
	)

	// ---- PR lead time
	const prs = prBreakdowns(ctx, allRecords, allRequests, parks)
	const incompleteChecks = prs.filter((p) => p.pr.incompleteChecks === true).length
	const prRows: (string | number)[][] = []
	for (const project of [...new Set(prs.map((p) => p.project))].sort()) {
		for (const kind of ['impl', 'arena_docs', 'retro'] as const) {
			const group = prs.filter((p) => p.project === project && p.kind === kind)
			if (group.length === 0) continue
			const lead = distMin(group.map((p) => p.leadMs))
			const row: (string | number)[] = [project, kind, group.length, group.filter((p) => p.state === 'merged').length, fmtNum(lead.median), fmtNum(lead.p90), fmtNum(sum(group, (p) => p.leadMs) / MIN)]
			for (const part of PR_PARTS) row.push(`${fmtNum(distMin(group.map((p) => p.parts[part])).median)} / ${fmtNum(sum(group, (p) => p.parts[part]) / MIN)}`)
			row.push(fmtNum(distMin(group.map((p) => p.rawCodeRabbitMs)).median), `${fmtNum((100 * sum(group, (p) => p.parts.agent_active)) / Math.max(1, sum(group, (p) => p.leadMs)))}%`)
			prRows.push(row)
		}
	}
	out.push(
		table(
			`PR lead time by project and kind (created in window; open PRs run to ${fmtUtc(until)}Z). Cells: median / sum minutes. Basis: exact intervals, partitioned by precedence agent_active > gpt_run > ci > coderabbit > owner > quota > fix_idle > idle (each minute counted once); agent_active = model/tool slices of linked non-Codex sessions; gpt_run = linked Codex runs; owner = ready→merge plus linked item Needs-you; fix_idle = CodeRabbit result → next push with no agent active. "raw CR" = push→CodeRabbit result summed over rounds before the partition. Flow eff. = agent_active / lead. Incomplete CI data: ${incompleteChecks} of ${prs.length} PRs have more checks than the collector read, so their ci minutes undercount.`,
			['project', 'kind', 'PRs', 'merged', 'lead med', 'lead p90', 'lead sum', ...PR_PARTS, 'raw CR med', 'flow eff.'],
			prRows,
		),
	)
	const unlinkedPrs = prs.filter((p) => p.sessions.length === 0)
	out.push(`PRs created in window: ${prs.length}; with no linked session: ${unlinkedPrs.length} (${unlinkedPrs.map((p) => prKey(p.pr.repo, p.pr.number)).join(', ') || 'none'}). Their agent_active is 0 and their time falls to the external parts or idle.\n`)
	out.push(
		table(
			'10 slowest PRs. Minutes; basis as above.',
			['PR', 'kind', 'state', 'lead', 'active', 'gpt', 'ci', 'CR', 'owner', 'quota', 'fix_idle', 'idle', 'raw CR', 'rounds', 'lines', 'sessions'],
			[...prs].sort((a, b) => b.leadMs - a.leadMs).slice(0, 10).map((p) => [prKey(p.pr.repo, p.pr.number), p.kind, p.state, fmtNum(p.leadMs / MIN), ...PR_PARTS.map((k) => fmtNum(p.parts[k] / MIN)), fmtNum(p.rawCodeRabbitMs / MIN), p.rounds ?? '-', p.lines, p.sessions.length]),
		),
	)

	// ---- items
	const items = itemLeads(ctx, allRequests)
	const statuses = ITEM_STATUS_COLUMNS
	out.push(
		table(
			'Item lead time (Orca items touched in window). Minutes clipped to the window; lead = created (or window start) → last move to done (or window end); answered = in Needs you after the owner replied, before the next move. USD/tokens: Claude sessions linked through dispatches, split evenly when a session serves several items (allocated); Codex runs inherit their launcher\'s items (tokens only).',
			['item', 'bot', 'project', 'done', 'lead', ...statuses.map((s) => (s === ANSWERED ? 'answered' : s)), 'dispatches', 'PRs', 'requests', 'tokens M', 'USD'],
			[...items].sort((a, b) => a.item.number - b.item.number).map((i) => [`#${i.item.number}`, i.item.bot, i.item.project, i.done ? 'yes' : 'no', fmtNum(i.leadMs / MIN), ...statuses.map((s) => fmtNum((i.statusMs[s] ?? 0) / MIN)), i.dispatches, i.prs, fmtNum(i.requests), fmtNum(i.tokens / 1e6, 1), fmtNum(i.usd)]),
		),
	)

	// ---- project comparison
	const compRows: (string | number)[][] = []
	for (const project of KNOWN_PROJECTS) {
		for (const kind of ['impl', 'arena_docs', 'retro'] as const) {
			const group = prs.filter((p) => p.project === project && p.kind === kind && p.state === 'merged')
			if (group.length === 0) continue
			const med = (pick: (p: PrBreakdown) => number): number | null => dist(group.map(pick)).median
			const per100 = (pick: (p: PrBreakdown) => number): number | null => dist(group.filter((p) => p.lines > 0).map((p) => (pick(p) * 100) / p.lines)).median
			compRows.push([
				project,
				kind,
				group.length,
				fmtNum(med((p) => p.lines)),
				fmtNum(med((p) => p.leadMs / MIN)),
				fmtNum(med((p) => p.parts.agent_active / MIN)),
				fmtNum(med((p) => p.parts.gpt_run / MIN)),
				fmtNum(med((p) => p.parts.ci / MIN)),
				fmtNum(med((p) => p.parts.coderabbit / MIN)),
				fmtNum(med((p) => p.parts.owner / MIN)),
				fmtNum(med((p) => (p.parts.idle + p.parts.fix_idle) / MIN)),
				fmtNum(med((p) => p.rounds ?? 0), 1),
				fmtNum(med((p) => p.requests)),
				fmtNum(med((p) => p.usd), 1),
				fmtNum(per100((p) => p.leadMs / MIN)),
				fmtNum(per100((p) => p.parts.agent_active / MIN), 1),
				fmtNum(per100((p) => p.usd), 2),
			])
		}
		const projectItems = items.filter((i) => i.item.project === project && i.done)
		if (projectItems.length > 0) {
			compRows.push([project, 'items done', projectItems.length, '-', fmtNum(dist(projectItems.map((i) => i.leadMs / MIN)).median), '-', '-', '-', '-', fmtNum(dist(projectItems.map((i) => (i.statusMs.needs_you ?? 0) / MIN)).median), '-', '-', fmtNum(dist(projectItems.map((i) => i.requests)).median), fmtNum(dist(projectItems.map((i) => i.usd)).median, 1), '-', '-', '-'])
		}
	}
	out.push(
		table(
			'Project comparison, merged PRs created in window (medians per PR) and done items. Basis: lead and parts exact/partitioned as in the PR table; requests and USD allocated (a session linked to n PRs gives 1/n to each); per-100-lines columns are medians of per-PR ratios (lines = additions + deletions).',
			['project', 'unit', 'n', 'lines', 'lead min', 'active', 'gpt', 'ci', 'CR', 'owner', 'idle+fix_idle', 'rounds', 'requests', 'USD', 'lead /100 lines', 'active /100 lines', 'USD /100 lines'],
			compRows,
		),
	)

	// ---- linkage
	const workers = data.sessions.filter((s) => s.role === 'worker')
	const codexExec = data.sessions.filter((s) => s.fact.codex?.oneShot === true)
	const windowDispatches = data.dispatches
	const dispatchLinked = windowDispatches.filter((d) => data.sessions.some((s) => s.dispatches.includes(d)))
	const projectSessions = data.sessions.filter((s) => (KNOWN_PROJECTS as readonly string[]).includes(s.project))
	out.push(
		table(
			'Linkage coverage. Basis: exact counts.',
			['what', 'linked', 'total', 'unlinked %'],
			[
				['worker sessions → dispatch', workers.filter((s) => s.dispatches.length > 0).length, workers.length],
				['dispatches (window) → session', dispatchLinked.length, windowDispatches.length],
				['codex exec runs → launcher', codexExec.filter((s) => s.launcher !== null).length, codexExec.length],
				['project sessions (3 repos) → PR', projectSessions.filter((s) => s.prs.length > 0).length, projectSessions.length],
				['project sessions (3 repos) → item', projectSessions.filter((s) => s.items.length > 0).length, projectSessions.length],
				['PRs created in window → session', prs.length - unlinkedPrs.length, prs.length],
			].map(([what, linked, total]) => [what, linked, total, `${fmtNum((100 * ((total as number) - (linked as number))) / Math.max(1, total as number))}%`]),
		),
	)
	const ruleCounts: Record<string, number> = {}
	for (const r of allRecords) {
		ruleCounts[`phase:${r.phaseRule}`] = (ruleCounts[`phase:${r.phaseRule}`] ?? 0) + 1
		if (r.ownerRule !== null) ruleCounts[`wait:${r.ownerRule}`] = (ruleCounts[`wait:${r.ownerRule}`] ?? 0) + 1
	}
	out.push(table('Rule hits (slices). Basis: exact counts.', ['rule', 'slices'], Object.entries(ruleCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v])))

	return {
		window: { since: new Date(since).toISOString(), until: new Date(until).toISOString() },
		coverage,
		markdown: out.join('\n'),
		counts: { sessions: data.sessions.length, slices: allRecords.length, requests: allRequests.length, waitEpisodes: episodes.length, ownerEpisodes: owners.length, prs: prs.length, items: items.length, untrackedMin: untrackedMs / MIN },
	}
}

async function main(argv: readonly string[]): Promise<void> {
	const since = parseSince(argValue(argv, '--since') ?? DEFAULT_REPORT_SINCE)
	const untilRaw = argValue(argv, '--until')
	const data = await loadProcessData({ since, until: untilRaw === undefined ? undefined : parseSince(untilRaw) })
	const report = buildFlowReport(data)
	for (const note of report.coverage) process.stderr.write(`coverage: ${note}\n`)
	const target = await writeProcessFile('report-flow.json', report)
	process.stderr.write(`wrote ${target}\n`)
	if (argv.includes('--summary')) process.stdout.write(`${report.markdown}\n`)
}

if (isMainModule(import.meta.url)) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
		process.exitCode = 1
	})
}
