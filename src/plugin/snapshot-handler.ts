// The v2 snapshot and session detail, on both sides of the thread split. The sync thread builds the snapshot once per
// version and answers parts and sessions from it; the request thread keeps the last answer of each part and session and
// never waits on a sync for them.
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { Addition, PrefixMutationEvent, Provider, Request, Thread, ThreadId, ToolSpan, Wake } from '../domain.ts'
import type { PriceSnapshot } from '../engine/cost.ts'
import { dedupeRequests } from '../engine/dedupe.ts'
import { answerSession, buildSessionModel, type SessionAnswer, type SessionModel, type SessionQuery } from '../engine/session-detail.ts'
import { pageSessions } from '../engine/sessions-pages.ts'
import { buildSnapshot, dedupeFacts, requestSubscriptions, SNAPSHOT_PARTS, answerSize, PART_BUDGET_BYTES, type Snapshot, type SessionsPart, type SnapshotPart, type SnapshotPartName, type SnapshotSubscription } from '../engine/snapshot.ts'
import type { PriceTable } from '../prices/load.ts'
import type { CacheStore } from '../store.ts'
import type { ClaudeSyncResult } from '../sync.ts'
import type { SessionRequestInput, SessionResponse, SnapshotRequestInput, SnapshotResponse } from './protocol.ts'
import type { ThreadJob, ThreadReply } from './sync-thread.ts'

// ---------- sync thread side ----------

/** The snapshot as the sync thread holds it: the parts, and the prices they were built with for session answers. */
export interface ThreadSnapshot extends Snapshot {
	readonly prices: readonly PriceSnapshot[]
	/** The corpus the parts were built from: session answers read it, so a drill-down matches its part row. */
	readonly full: ClaudeSyncResult
}

/**
 * The corpus the snapshot and session details read: what `loadClaudeFromCache` read (Claude and Codex) plus the
 * opencode and OMP rows, with requests deduplicated over all of it and the tool calls and skill runs that forks copied dropped.
 */
export function prepareCorpus(store: CacheStore, loaded: ClaudeSyncResult): ClaudeSyncResult {
	const others = (['opencode', 'omp'] as const).map((provider) =>
		store.loadClaudeData({ provider, includeTimeline: true, includeEvidence: false, includeDispatches: false, includeCostStates: false, includeParseErrors: false }),
	)
	const extra = {
		threads: others.flatMap((o) => o.threads),
		requests: others.flatMap((o) => o.requests),
		additions: others.flatMap((o) => o.additions),
		skillInvocations: others.flatMap((o) => o.skillInvocations),
		prefixMutations: others.flatMap((o) => o.prefixMutations),
		timeline: {
			toolSpans: others.flatMap((o) => o.timeline.toolSpans),
			wakes: others.flatMap((o) => o.timeline.wakes),
			compactions: others.flatMap((o) => o.timeline.compactions),
			errors: others.flatMap((o) => o.timeline.errors),
			outOfOrder: others.reduce((sum, o) => sum + o.timeline.outOfOrder, 0),
		},
	}
	const threads = [...loaded.threads, ...extra.threads]
	const deduped = dedupeRequests(threads, [...loaded.requests, ...extra.requests])
	const facts = dedupeFacts(threads, deduped.requests, [...loaded.timeline.toolSpans, ...extra.timeline.toolSpans], [...loaded.skillInvocations, ...extra.skillInvocations])
	return {
		...loaded,
		threads,
		requests: deduped.requests,
		replayCount: deduped.replayCount,
		additions: [...loaded.additions, ...extra.additions],
		skillInvocations: facts.skillInvocations,
		prefixMutations: [...loaded.prefixMutations, ...extra.prefixMutations],
		timeline: {
			toolSpans: facts.toolSpans,
			wakes: [...loaded.timeline.wakes, ...extra.timeline.wakes],
			compactions: [...loaded.timeline.compactions, ...extra.timeline.compactions],
			errors: [...loaded.timeline.errors, ...extra.timeline.errors],
			outOfOrder: loaded.timeline.outOfOrder + extra.timeline.outOfOrder,
		},
	}
}

/** Parts at or over the part budget, with their size as Orca measures it (`sessions`: its largest page). Empty when every part fits. */
export function oversizeParts(snapshot: Snapshot, sessionPages: readonly SessionsPart[] = pageSessions(snapshot.parts.sessions)): string[] {
	return SNAPSHOT_PARTS.flatMap((name) => {
		const size = name === 'sessions' ? Math.max(...sessionPages.map((page) => answerSize(page))) : answerSize(snapshot.parts[name])
		return size >= PART_BUDGET_BYTES ? [`${name} ${size} B`] : []
	})
}

/**
 * The part of the version that is not in the cache: the local day, the time zone, and the plans found on this machine.
 * Only what changes a row counts. Activity timestamps move with every usage sample and would rebuild each tick.
 */
export function snapshotContext(day: string, timeZone: string, subscriptions: readonly SnapshotSubscription[]): string {
	const plans = subscriptions.map(({ id, harness, label, limitBucket, kind, inactive }) => [id, harness, label, limitBucket, kind, inactive])
	const routed = [...requestSubscriptions(subscriptions)].sort()
	return createHash('sha256').update(JSON.stringify([day, timeZone, plans, routed])).digest('hex').slice(0, 12)
}

export interface PanelSnapshotOptions {
	readonly version: string
	readonly prices: PriceTable
	readonly subscriptions: readonly SnapshotSubscription[]
	readonly builtAt: number
	readonly timeZone: string
}

export function buildPanelSnapshot(store: CacheStore, full: ClaudeSyncResult, options: PanelSnapshotOptions): ThreadSnapshot {
	const snapshot = buildSnapshot({
		threads: full.threads,
		requests: full.requests,
		additions: full.additions,
		skillInvocations: full.skillInvocations,
		prefixMutations: full.prefixMutations,
		timeline: full.timeline,
		evidence: full.evidence,
		codexThreads: full.codex?.threads ?? [],
		pullRequests: store.loadPullRequests(),
		subscriptions: options.subscriptions,
		snapshots: options.prices.snapshots,
		priceWarnings: options.prices.warnings.map((warning) => warning.code),
		version: options.version,
		builtAt: options.builtAt,
		timeZone: options.timeZone,
		homeDir: homedir(),
	})
	return { ...snapshot, prices: options.prices.snapshots, full }
}

interface SessionSlice {
	readonly threads: Thread[]
	readonly requests: Request[]
	readonly additions: Addition[]
	readonly prefixMutations: PrefixMutationEvent[]
	readonly toolSpans: ToolSpan[]
	readonly wakes: Wake[]
}

export type SessionIndex = ReadonlyMap<string, SessionSlice>

export function indexSessions(full: ClaudeSyncResult): SessionIndex {
	const index = new Map<string, SessionSlice>()
	const sliceOf = new Map<ThreadId, SessionSlice>()
	for (const thread of full.threads) {
		let slice = index.get(thread.sessionId)
		if (slice === undefined) {
			slice = { threads: [], requests: [], additions: [], prefixMutations: [], toolSpans: [], wakes: [] }
			index.set(thread.sessionId, slice)
		}
		slice.threads.push(thread)
		sliceOf.set(thread.id, slice)
	}
	for (const request of full.requests) sliceOf.get(request.thread)?.requests.push(request)
	for (const addition of full.additions) sliceOf.get(addition.thread)?.additions.push(addition)
	for (const mutation of full.prefixMutations) sliceOf.get(mutation.thread)?.prefixMutations.push(mutation)
	for (const span of full.timeline.toolSpans) sliceOf.get(span.thread)?.toolSpans.push(span)
	for (const wake of full.timeline.wakes) sliceOf.get(wake.thread)?.wakes.push(wake)
	return index
}

/** The transcript of one tool call, as the ledger indexed it: its harness and its path relative to that harness's root. */
export interface SpanSource {
	readonly provider: Provider
	readonly file: string
}

/** Finds a call by session and `tool_use` id in the indexed corpus. A path only ever comes from here. */
export function locateSpan(index: SessionIndex, sessionId: string, toolUseId: string): SpanSource | null {
	const slice = index.get(sessionId)
	const span = slice?.toolSpans.find((candidate) => candidate.toolUseId === toolUseId)
	const thread = span === undefined ? undefined : slice!.threads.find((candidate) => candidate.id === span.thread)
	return thread === undefined ? null : { provider: thread.provider, file: thread.file }
}

const SESSION_MODELS_MAX = 4

/** Built session models of one snapshot version, most recent last, so walking a session's drill-downs builds it once. */
export type SessionModels = Map<string, SessionModel>

export function sessionAnswer(
	full: ClaudeSyncResult,
	index: SessionIndex,
	models: SessionModels,
	snapshot: ThreadSnapshot,
	query: SessionQuery,
): SessionAnswer | null {
	let model = models.get(query.id)
	if (model === undefined) {
		const slice = index.get(query.id)
		if (slice === undefined) return null
		model = buildSessionModel(sessionInput(full, slice, snapshot, query.id))
		if (models.size >= SESSION_MODELS_MAX) models.delete(models.keys().next().value!)
	}
	models.delete(query.id)
	models.set(query.id, model)
	return answerSession(model, query)
}

function sessionInput(full: ClaudeSyncResult, slice: SessionSlice, snapshot: ThreadSnapshot, sessionId: string) {
	const ids = new Set(slice.threads.map((thread) => thread.id))
	return (
		{
			sessionId,
			threads: slice.threads,
			codexThreads: (full.codex?.threads ?? []).filter((facts) => ids.has(facts.thread)),
			requests: slice.requests,
			additions: slice.additions,
			prefixMutations: slice.prefixMutations,
			timeline: { toolSpans: slice.toolSpans, wakes: slice.wakes, compactions: [], errors: [], outOfOrder: 0 },
			snapshots: snapshot.prices,
			version: snapshot.version,
		}
	)
}

// ---------- request thread side ----------

type SnapshotJob = Extract<ThreadJob, { type: 'snapshot' | 'session' }>

export interface SnapshotHandlerDeps {
	readonly call: (job: SnapshotJob) => Promise<{ seq: number; reply: ThreadReply }>
	/** A tick or journal sync is running: a job sent now would wait behind it. */
	readonly busy: () => boolean
	readonly disposed: () => boolean
	/** Tells open panels to refetch (`ledger.changed`). */
	readonly notify: () => void
}

interface PartEntry {
	readonly version: string
	readonly part: SnapshotPart
	readonly seq: number
}

interface SessionEntry {
	readonly version: string
	/** `null`: not in that snapshot. */
	readonly answer: SessionAnswer | null
	readonly seq: number
}

const SESSION_CACHE_MAX = 24
const MAX_ID_LENGTH = 256
const MAX_PAGES = 10_000

function makeHostError(message: string): Error & { code: string } {
	return Object.assign(new Error(message), { code: 'invalid_params' })
}

function toErrorName(error: unknown): string {
	return error instanceof Error && error.name.length > 0 ? error.name : 'Error'
}

const partKey = (name: SnapshotPartName, page: number): string => (name === 'sessions' ? `sessions:${page}` : name)

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null
}

function parseSnapshotInput(input: unknown): { part: SnapshotPartName; version: string | null; page: number } {
	if (!isRecord(input) || !SNAPSHOT_PARTS.includes(input.part as SnapshotPartName)) throw makeHostError(`part must be one of ${SNAPSHOT_PARTS.join(', ')}`)
	if (input.version !== undefined && input.version !== null && typeof input.version !== 'string') throw makeHostError('version must be a string')
	if (input.page !== undefined && !(Number.isInteger(input.page) && (input.page as number) >= 0 && (input.page as number) < MAX_PAGES)) throw makeHostError('page must be a page number')
	return { part: input.part as SnapshotPartName, version: (input.version as string | undefined) ?? null, page: input.part === 'sessions' ? ((input.page as number | undefined) ?? 0) : 0 }
}

function parseSessionInput(input: unknown): SessionQuery {
	const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
	if (!isRecord(input) || !isId(input.id)) throw makeHostError('id must be a session id')
	if (input.req !== undefined && !isId(input.req)) throw makeHostError('req must be a request id')
	if (input.span !== undefined && !isId(input.span)) throw makeHostError('span must be a tool call id')
	if (input.req !== undefined && input.span !== undefined) throw makeHostError('ask for req or span, not both')
	return { id: input.id, ...(input.req === undefined ? {} : { req: input.req }), ...(input.span === undefined ? {} : { span: input.span }) }
}

/**
 * Registers `snapshot` and `session`. Each answer comes from the last result the sync thread sent. When the thread is
 * idle the handler asks it first (a cheap version check when nothing changed); while it syncs, the handler answers
 * the last result at once, asks behind the sync, and posts `ledger.changed` when something newer lands.
 *
 * Every write after a thread call keeps only a reply newer (`seq`) than the entry it replaces, so a reply from before
 * a respawn or a slower job never overwrites a newer one.
 */
export function registerSnapshotHandlers(orca: OrcaWorkerApi, deps: SnapshotHandlerDeps): Disposable[] {
	/** By part name, and `sessions:<page>` for each page of the sessions part. */
	const parts = new Map<string, PartEntry>()
	const partFetches = new Map<string, Promise<boolean>>()
	const sessions = new Map<string, SessionEntry>()
	const sessionFetches = new Map<string, Promise<boolean>>()
	/** The newest snapshot version any reply reported, with its seq. */
	let current: { version: string | null; seq: number } = { version: null, seq: 0 }

	/** A reply with no version means the thread has no snapshot yet (a respawn): whatever is cached is stale. */
	const noteVersion = (version: string | null, seq: number): void => {
		if (seq > current.seq) current = { version, seq }
	}
	const stale = (version: string): boolean => deps.busy() || (current.seq > 0 && current.version !== version)
	const ask = async <T extends SnapshotJob['type']>(job: Extract<SnapshotJob, { type: T }>): Promise<{ seq: number; reply: Extract<ThreadReply, { type: T }> }> => {
		const { seq, reply } = await deps.call(job)
		if (reply.type !== job.type) throw Object.assign(new Error('unexpected reply'), { name: 'SyncThreadReply' })
		return { seq, reply: reply as Extract<ThreadReply, { type: T }> }
	}

	/** Asks the thread for one part. Resolves true when the cache now holds a version it did not hold before. */
	const fetchPart = (name: SnapshotPartName, page: number): Promise<boolean> => {
		const part = partKey(name, page)
		const running = partFetches.get(part)
		if (running !== undefined) return running
		const known = parts.get(part)
		const fetch = ask<'snapshot'>({ type: 'snapshot', part: name, known: known?.version ?? null, page })
			.then(({ seq, reply }) => {
				if (deps.disposed()) return false
				const entry = parts.get(part)
				if (entry !== undefined && seq <= entry.seq) return false
				noteVersion(reply.version, seq)
				if (reply.version === null && reply.errorName !== null) throw Object.assign(new Error(reply.errorName), { name: reply.errorName })
				if (reply.version === null) return false
				if (reply.part === null) {
					// `known` is still current; a newer entry written meanwhile already won the seq check above.
					if (entry !== undefined && entry.version === reply.version) parts.set(part, { ...entry, seq })
					return false
				}
				parts.set(part, { version: reply.version, part: reply.part, seq })
				return entry?.version !== reply.version
			})
			.finally(() => partFetches.delete(part))
		partFetches.set(part, fetch)
		return fetch
	}

	/** Fetches behind a sync notify once each, however many handlers joined them. */
	const notified = new WeakSet<Promise<boolean>>()
	const notifyWhenChanged = (fetch: Promise<boolean>, cached: () => boolean): void => {
		fetch.then(
			(changed) => {
				if (!changed || deps.disposed() || notified.has(fetch)) return
				notified.add(fetch)
				deps.notify()
			},
			() => {
				// Nothing cached to show: have the panel ask again once idle, where the error answers.
				if (cached() || deps.disposed() || notified.has(fetch)) return
				notified.add(fetch)
				deps.notify()
			},
		).catch(() => undefined)
	}

	const sessionKey = (query: SessionQuery): string => `${query.id}\0${query.req ?? ''}\0${query.span ?? ''}`

	const fetchSession = (query: SessionQuery): Promise<boolean> => {
		const key = sessionKey(query)
		const running = sessionFetches.get(key)
		if (running !== undefined) return running
		const run = (known: string | null): Promise<boolean> =>
			ask<'session'>({ type: 'session', query, known }).then(({ seq, reply }) => {
				if (deps.disposed()) return false
				const entry = sessions.get(key)
				if (entry !== undefined && seq <= entry.seq) return false
				noteVersion(reply.version, seq)
				if (reply.version === null) return false
				if (reply.found && reply.answer === null) {
					// `known` is current, but the entry was evicted or replaced meanwhile: ask for the whole answer,
					// behind the sync (and notify) when the thread went busy, so no handler waits on a sync.
					if (entry === undefined || entry.version !== reply.version) {
						if (!deps.busy()) return run(null)
						const again = run(null).finally(() => {
							if (sessionFetches.get(key) === again) sessionFetches.delete(key)
						})
						sessionFetches.set(key, again)
						notifyWhenChanged(again, () => sessions.has(key))
						return false
					}
					// Most recent last, so the session being read is the last one evicted.
					sessions.delete(key)
					sessions.set(key, { ...entry, seq })
					return false
				}
				sessions.delete(key)
				if (sessions.size >= SESSION_CACHE_MAX) {
					const oldest = sessions.keys().next().value
					if (oldest !== undefined) sessions.delete(oldest)
				}
				sessions.set(key, { version: reply.version, answer: reply.answer, seq })
				return entry?.version !== reply.version
			})
		const fetch: Promise<boolean> = run(sessions.get(key)?.version ?? null).finally(() => {
			if (sessionFetches.get(key) === fetch) sessionFetches.delete(key)
		})
		sessionFetches.set(key, fetch)
		return fetch
	}

	/** Idle: wait for the thread. Busy: ask behind the sync and notify if it brings something new. */
	const refresh = async (fetch: () => Promise<boolean>, cached: () => boolean): Promise<string | null> => {
		if (deps.disposed()) return null
		if (!deps.busy()) {
			try {
				await fetch()
				return null
			} catch (error) {
				return toErrorName(error)
			}
		}
		notifyWhenChanged(fetch(), cached)
		return null
	}

	const handleSnapshot = async (input: SnapshotRequestInput): Promise<SnapshotResponse> => {
		const { part: name, version, page } = parseSnapshotInput(input)
		const part = partKey(name, page)
		const errorName = await refresh(() => fetchPart(name, page), () => parts.has(part))
		const entry = parts.get(part) ?? null
		if (errorName !== null) return { status: 'error', errorName, version: entry?.version ?? null, unchanged: false, part: entry?.part ?? null }
		if (entry === null) return { status: 'syncing', version: null, unchanged: false, part: null }
		const status = stale(entry.version) ? 'syncing' : 'ready'
		if (version === entry.version) return { status, version: entry.version, unchanged: true, part: null }
		return { status, version: entry.version, unchanged: false, part: entry.part }
	}

	const handleSession = async (input: SessionRequestInput): Promise<SessionResponse> => {
		const query = parseSessionInput(input)
		const errorName = await refresh(() => fetchSession(query), () => sessions.has(sessionKey(query)))
		const entry = sessions.get(sessionKey(query)) ?? null
		if (errorName !== null) return { status: 'error', errorName, answer: entry?.answer ?? null }
		if (entry === null) return { status: 'syncing', answer: null }
		const old = stale(entry.version)
		if (entry.answer === null) return old ? { status: 'syncing', answer: null } : { status: 'not_found', answer: null }
		return { status: old ? 'syncing' : 'ready', answer: entry.answer }
	}

	return [orca.panels.handle('snapshot', handleSnapshot), orca.panels.handle('session', handleSession)]
}
