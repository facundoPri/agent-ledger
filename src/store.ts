import { createHash, randomBytes } from 'node:crypto'
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
} from 'node:fs'
import { appendFile, link, mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
	JOURNAL_ENVELOPE_KEYS,
	JOURNAL_PAYLOAD_KEYS,
	PROVIDER_SESSION_KEYS,
	type Addition,
	type AdditionKind,
	type CachedPrCursor,
	type Catalog,
	type CatalogEntry,
	type CodexThreadFacts,
	type CompactionEvent,
	type CostStateObservation,
	type AntigravityCorpus,
	type Dispatch,
	type ItemEvent,
	type OrcaMessage,
	type DispatchJoin,
	type ErrorEvent,
	type ErrorKind,
	type Evidence,
	type EvidenceSource,
	type FetchedPr,
	type FileSkillCatalogStats,
	type ItemLinkJournalPayload,
	type ModelId,
	type OrcaJournalEntry,
	type OrcaJournalKind,
	type OrcaJournalPayload,
	type ParseErrorRecord,
	type PrefixMutationEvent,
	type PrefixMutationSignal,
	type Provider,
	type ProviderSessionRef,
	type PullRequest,
	type Request,
	type RepoResolution,
	type RequestId,
	type SkillCatalogStats,
	type SkillInvocation,
	type SkillVia,
	type SourceFileRecord,
	type SourceProvider,
	type Thread,
	type ThreadId,
	type TimelineFacts,
	type ToolSpan,
	type UsageTrust,
	type Wake,
	type WakeSource,
	type WindowSample,
	type WorkRef,
} from './domain.ts'
import {
	carryOverPullRequests,
	loadPullRequestCursors,
	loadPullRequests,
	PULL_REQUEST_DDL,
	pullRequestStats,
	upsertPullRequests,
	type PullRequestStats,
} from './store-prs.ts'
import { ANTIGRAVITY_DDL, readAntigravityFacts, writeAntigravityFacts, type AntigravityFileFacts } from './store-antigravity.ts'

export interface JournalOptions {
	readonly ledgerHome?: string
	readonly nowMs?: number
	readonly lockTimeoutMs?: number
	readonly staleLockMs?: number
	/** Stops the wait for the journal lock. */
	readonly signal?: AbortSignal
}

export interface JournalWriteResult {
	readonly journalFile: string
	readonly appended: number
	readonly unchanged: number
	readonly totalSeen: number
}

export interface JournalReadResult {
	readonly entries: readonly OrcaJournalEntry[]
	readonly parseErrors: readonly ParseErrorRecord[]
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000
const DEFAULT_CACHE_LOCK_TIMEOUT_MS = 30_000
const DEFAULT_BUSY_TIMEOUT_MS = 5_000
const DEFAULT_STALE_LOCK_MS = 30_000
const DEAD_OWNER_GRACE_MS = 500
const RECLAIM_LOCK_STALE_MS = 5_000
const JOURNAL_FILE_PATTERN = /^orca-\d{4}-\d{2}\.ndjson$/
const LOCK_FILENAME = '.orca.lock'
const CACHE_LOCK_FILENAME = '.cache.lock'
const CACHE_TMP_PREFIX = 'cache.db.tmp.'
const JOURNAL_DIR_MODE = 0o700
const JOURNAL_FILE_MODE = 0o600

export const CACHE_SCHEMA_VERSION = 12
export const CACHE_DB_FILENAME = 'cache.db'

export function resolveCacheDbPath(
	options?: Pick<JournalOptions, 'ledgerHome'>,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return join(resolveLedgerHome(options, env), CACHE_DB_FILENAME)
}

export function resolveLedgerHome(
	options?: Pick<JournalOptions, 'ledgerHome'>,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (options?.ledgerHome && options.ledgerHome.trim().length > 0) {
		return resolve(options.ledgerHome)
	}
	const configured = env.AGENT_LEDGER_HOME?.trim()
	if (configured && configured.length > 0) {
		return resolve(configured)
	}
	return join(homedir(), '.agent-ledger')
}

export function journalFileNameForTimestamp(nowMs: number): string {
	const date = new Date(nowMs)
	const year = String(date.getUTCFullYear())
	const month = String(date.getUTCMonth() + 1).padStart(2, '0')
	return `orca-${year}-${month}.ndjson`
}

function toErrorName(error: unknown): string {
	if (error instanceof Error && error.name.length > 0) {
		return error.name
	}
	return 'Error'
}

function sanitizeProviderSession(value: unknown): ProviderSessionRef | null {
	if (typeof value !== 'object' || value === null) return null
	const record = value as Record<string, unknown>
	const provider = typeof record.provider === 'string' && record.provider.length > 0 ? record.provider : null
	const sessionId = typeof record.sessionId === 'string' && record.sessionId.length > 0 ? record.sessionId : null
	const threadId = typeof record.threadId === 'string' && record.threadId.length > 0 ? record.threadId : null
	if (!provider || (!sessionId && !threadId)) return null
	return { provider, sessionId, threadId }
}

function sanitizePayload(payload: OrcaJournalPayload): OrcaJournalPayload {
	switch (payload.kind) {
		case 'dispatch':
			return {
				kind: 'dispatch',
				id: payload.id,
				task_id: payload.task_id,
				run_id: payload.run_id,
				status: payload.status,
				failure_count: payload.failure_count,
				retry_of_dispatch_id: payload.retry_of_dispatch_id,
				creator_dispatch_id: payload.creator_dispatch_id,
				follow_up_of_dispatch_id: payload.follow_up_of_dispatch_id,
				origin_ref: payload.origin_ref,
				assignee_orca_session_id: payload.assignee_orca_session_id,
				creator_orca_session_id: payload.creator_orca_session_id,
				coordinator_orca_session_id: payload.coordinator_orca_session_id,
				depth: payload.depth,
				created_at: payload.created_at,
				dispatched_at: payload.dispatched_at,
				completed_at: payload.completed_at,
				last_heartbeat_at: payload.last_heartbeat_at,
				worker_session: sanitizeProviderSession(payload.worker_session),
				creator_session: sanitizeProviderSession(payload.creator_session),
				coordinator_session: sanitizeProviderSession(payload.coordinator_session),
			}
		case 'task':
			return {
				kind: 'task',
				id: payload.id,
				parent_id: payload.parent_id,
				run_id: payload.run_id,
				status: payload.status,
				created_at: payload.created_at,
				completed_at: payload.completed_at,
			}
		case 'run':
			return {
				kind: 'run',
				id: payload.id,
				coordinator_orca_session_id: payload.coordinator_orca_session_id,
				coordinator_session: sanitizeProviderSession(payload.coordinator_session),
				created_at: payload.created_at,
				updated_at: payload.updated_at,
			}
		case 'item_link':
			return {
				kind: 'item_link',
				id: payload.id,
				item_uid: payload.item_uid,
				link_kind: payload.link_kind,
				ref: payload.ref,
			}
		case 'bot_work':
			return {
				kind: 'bot_work',
				id: payload.id,
				bot_id: payload.bot_id,
				task_id: payload.task_id,
				dispatch_id: payload.dispatch_id,
				created_at: payload.created_at,
				closed_at: payload.closed_at,
			}
		case 'item_event':
			return {
				kind: 'item_event',
				id: payload.id,
				item_uid: payload.item_uid,
				at: payload.at,
				event_kind: payload.event_kind,
				from: payload.from,
				to: payload.to,
				actor: payload.actor,
				chars: payload.chars,
				answers: payload.answers,
				cause: payload.cause,
				ref: payload.ref,
			}
		case 'message':
			return {
				kind: 'message',
				id: payload.id,
				message_type: payload.message_type,
				at: payload.at,
				delivered_at: payload.delivered_at,
				from: payload.from,
				to: payload.to,
				from_kind: payload.from_kind,
				to_kind: payload.to_kind,
				task_id: payload.task_id,
				dispatch_id: payload.dispatch_id,
				thread_id: payload.thread_id,
				chars: payload.chars,
				outcome: payload.outcome,
			}
	}
}

export function hashJournalPayload(payload: OrcaJournalPayload): string {
	const clean = sanitizePayload(payload)
	return createHash('sha256').update(JSON.stringify(clean)).digest('hex')
}

function recordKey(kind: OrcaJournalKind, id: string): string {
	return `${kind}\0${id}`
}

function isJournalKind(value: unknown): value is OrcaJournalKind {
	return typeof value === 'string' && Object.hasOwn(JOURNAL_PAYLOAD_KEYS, value)
}

function asNonEmptyString(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null
}

function asNullableString(value: unknown): string | null | undefined {
	if (value === null) return null
	return typeof value === 'string' ? value : undefined
}

function asFiniteNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asTimestamp(value: unknown): number | string | null {
	if (typeof value === 'number' && Number.isFinite(value)) return value
	if (typeof value === 'string' && value.length > 0) return value
	return null
}

function asNullableTimestamp(value: unknown): number | string | null | undefined {
	if (value === null) return null
	return asTimestamp(value) ?? undefined
}

const ALLOWED_PROVIDER_SESSION_KEYS: ReadonlySet<string> = new Set(PROVIDER_SESSION_KEYS)

function parseProviderSessionField(value: unknown): ProviderSessionRef | null | undefined {
	if (value === null) return null
	if (typeof value !== 'object') return undefined
	const record = value as Record<string, unknown>
	for (const key of Object.keys(record)) {
		if (!ALLOWED_PROVIDER_SESSION_KEYS.has(key)) {
			return undefined
		}
	}
	return sanitizeProviderSession(record) ?? undefined
}

function parseJournalPayload(
	record: Record<string, unknown>,
	kind: OrcaJournalKind,
	id: string,
): OrcaJournalPayload | null {
	switch (kind) {
		case 'dispatch': {
			const taskId = asNonEmptyString(record.task_id)
			const runId = asNullableString(record.run_id)
			const status = asNonEmptyString(record.status)
			const failureCount = asFiniteNumber(record.failure_count)
			const retryOf = asNullableString(record.retry_of_dispatch_id)
			const creatorDispatch = asNullableString(record.creator_dispatch_id)
			const followUp = asNullableString(record.follow_up_of_dispatch_id)
			const originRef = asNullableString(record.origin_ref)
			const assigneeSession = asNullableString(record.assignee_orca_session_id)
			const creatorSessionId = asNullableString(record.creator_orca_session_id)
			const coordinatorSessionId = asNullableString(record.coordinator_orca_session_id)
			const depth = asFiniteNumber(record.depth)
			const createdAt = asNonEmptyString(record.created_at)
			const dispatchedAt = asNullableString(record.dispatched_at)
			const completedAt = asNullableString(record.completed_at)
			const lastHeartbeatAt = asNullableString(record.last_heartbeat_at)
			const workerSession = parseProviderSessionField(record.worker_session)
			const creatorSession = parseProviderSessionField(record.creator_session)
			const coordinatorSession = parseProviderSessionField(record.coordinator_session)

			if (
				!taskId ||
				runId === undefined ||
				!status ||
				failureCount === null ||
				retryOf === undefined ||
				creatorDispatch === undefined ||
				followUp === undefined ||
				originRef === undefined ||
				assigneeSession === undefined ||
				creatorSessionId === undefined ||
				coordinatorSessionId === undefined ||
				depth === null ||
				!createdAt ||
				dispatchedAt === undefined ||
				completedAt === undefined ||
				lastHeartbeatAt === undefined ||
				workerSession === undefined ||
				creatorSession === undefined ||
				coordinatorSession === undefined
			) {
				return null
			}

			return {
				kind: 'dispatch',
				id,
				task_id: taskId,
				run_id: runId,
				status,
				failure_count: failureCount,
				retry_of_dispatch_id: retryOf,
				creator_dispatch_id: creatorDispatch,
				follow_up_of_dispatch_id: followUp,
				origin_ref: originRef,
				assignee_orca_session_id: assigneeSession,
				creator_orca_session_id: creatorSessionId,
				coordinator_orca_session_id: coordinatorSessionId,
				depth,
				created_at: createdAt,
				dispatched_at: dispatchedAt,
				completed_at: completedAt,
				last_heartbeat_at: lastHeartbeatAt,
				worker_session: workerSession,
				creator_session: creatorSession,
				coordinator_session: coordinatorSession,
			}
		}
		case 'task': {
			const parentId = asNullableString(record.parent_id)
			const runId = asNullableString(record.run_id)
			const status = asNonEmptyString(record.status)
			const createdAt = asNonEmptyString(record.created_at)
			const completedAt = asNullableString(record.completed_at)
			if (parentId === undefined || runId === undefined || !status || !createdAt || completedAt === undefined) {
				return null
			}
			return {
				kind: 'task',
				id,
				parent_id: parentId,
				run_id: runId,
				status,
				created_at: createdAt,
				completed_at: completedAt,
			}
		}
		case 'run': {
			const coordinatorSessionId = asNullableString(record.coordinator_orca_session_id)
			const coordinatorSession = parseProviderSessionField(record.coordinator_session)
			const createdAt = asNonEmptyString(record.created_at)
			const updatedAt = asNullableString(record.updated_at)
			if (
				coordinatorSessionId === undefined ||
				coordinatorSession === undefined ||
				!createdAt ||
				updatedAt === undefined
			) {
				return null
			}
			return {
				kind: 'run',
				id,
				coordinator_orca_session_id: coordinatorSessionId,
				coordinator_session: coordinatorSession,
				created_at: createdAt,
				updated_at: updatedAt,
			}
		}
		case 'item_link': {
			const itemUid = asNullableString(record.item_uid)
			const linkKind = asNonEmptyString(record.link_kind)
			const ref = asNonEmptyString(record.ref)
			if (itemUid === undefined || !linkKind || !ref) {
				return null
			}
			return {
				kind: 'item_link',
				id,
				item_uid: itemUid,
				link_kind: linkKind,
				ref,
			}
		}
		case 'bot_work': {
			const botId = asNonEmptyString(record.bot_id)
			const taskId = asNonEmptyString(record.task_id)
			const dispatchId = asNonEmptyString(record.dispatch_id)
			const createdAt = asTimestamp(record.created_at)
			const closedAt = asNullableTimestamp(record.closed_at)
			if (!botId || !taskId || !dispatchId || createdAt === null || closedAt === undefined) {
				return null
			}
			return {
				kind: 'bot_work',
				id,
				bot_id: botId,
				task_id: taskId,
				dispatch_id: dispatchId,
				created_at: createdAt,
				closed_at: closedAt,
			}
		}
		case 'item_event': {
			const itemUid = asNonEmptyString(record.item_uid)
			const at = asFiniteNumber(record.at)
			const eventKind = asNonEmptyString(record.event_kind)
			const from = asNullableString(record.from)
			const to = asNullableString(record.to)
			const actor = asNonEmptyString(record.actor)
			const chars = asFiniteNumber(record.chars)
			const answers = asNullableString(record.answers)
			const cause = asNullableString(record.cause)
			const ref = asNullableString(record.ref)
			if (
				!itemUid ||
				at === null ||
				!eventKind ||
				from === undefined ||
				to === undefined ||
				!actor ||
				chars === null ||
				answers === undefined ||
				cause === undefined ||
				ref === undefined
			) {
				return null
			}
			return {
				kind: 'item_event',
				id,
				item_uid: itemUid,
				at,
				event_kind: eventKind,
				from,
				to,
				actor,
				chars,
				answers,
				cause,
				ref,
			}
		}
		case 'message': {
			const messageType = asNonEmptyString(record.message_type)
			const at = asFiniteNumber(record.at)
			const deliveredAt = record.delivered_at === null ? null : asFiniteNumber(record.delivered_at)
			const from = asNullableString(record.from)
			const to = asNullableString(record.to)
			const fromKind = asNonEmptyString(record.from_kind)
			const toKind = asNonEmptyString(record.to_kind)
			const taskId = asNullableString(record.task_id)
			const dispatchId = asNullableString(record.dispatch_id)
			const threadId = asNullableString(record.thread_id)
			const chars = asFiniteNumber(record.chars)
			const outcome = asNullableString(record.outcome)
			if (
				!messageType ||
				at === null ||
				record.delivered_at === undefined ||
				(record.delivered_at !== null && deliveredAt === null) ||
				from === undefined ||
				to === undefined ||
				!fromKind ||
				!toKind ||
				taskId === undefined ||
				dispatchId === undefined ||
				threadId === undefined ||
				chars === null ||
				outcome === undefined
			) {
				return null
			}
			return {
				kind: 'message',
				id,
				message_type: messageType,
				at,
				delivered_at: deliveredAt,
				from,
				to,
				from_kind: fromKind,
				to_kind: toKind,
				task_id: taskId,
				dispatch_id: dispatchId,
				thread_id: threadId,
				chars,
				outcome,
			}
		}
	}
}

function parseJournalEntry(raw: unknown): OrcaJournalEntry | null {
	if (typeof raw !== 'object' || raw === null) return null
	const record = raw as Record<string, unknown>
	if (!isJournalKind(record.kind)) return null
	const id = asNonEmptyString(record.id)
	const hash = asNonEmptyString(record.hash)
	const observedAt = asFiniteNumber(record.observed_at)
	if (!id || !hash || observedAt === null) return null

	const allowed = new Set<string>([...JOURNAL_ENVELOPE_KEYS, ...JOURNAL_PAYLOAD_KEYS[record.kind]])
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) return null
	}

	const payload = parseJournalPayload(record, record.kind, id)
	if (!payload) return null

	return {
		...payload,
		hash,
		observed_at: observedAt,
	}
}

async function listJournalFiles(journalDir: string): Promise<string[]> {
	if (!existsSync(journalDir)) return []
	const entries = await readdir(journalDir)
	return entries
		.filter((name) => JOURNAL_FILE_PATTERN.test(name))
		.sort((a, b) => a.localeCompare(b))
		.map((name) => join(journalDir, name))
}

export async function readOrcaJournal(
	options?: Pick<JournalOptions, 'ledgerHome'>,
): Promise<JournalReadResult> {
	const ledgerHome = resolveLedgerHome(options)
	const journalDir = join(ledgerHome, 'journal')
	const files = await listJournalFiles(journalDir)

	const entries: OrcaJournalEntry[] = []
	const parseErrors: ParseErrorRecord[] = []
	const lastHashByKey = new Map<string, string>()

	for (const filePath of files) {
		const content = await readFile(filePath, 'utf8')
		const lines = content.split('\n')
		const fileName = basename(filePath)

		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i]?.trim()
			if (!line) continue

			let parsed: unknown
			try {
				parsed = JSON.parse(line)
			} catch (error) {
				parseErrors.push({
					file: fileName,
					line: i + 1,
					errorName: toErrorName(error),
				})
				continue
			}

			const entry = parseJournalEntry(parsed)
			if (!entry) {
				parseErrors.push({
					file: fileName,
					line: i + 1,
					errorName: 'InvalidJournalEntryError',
				})
				continue
			}

			// Deduplicate consecutive replays per (kind, id) while preserving A -> B -> A transitions.
			const key = recordKey(entry.kind, entry.id)
			if (lastHashByKey.get(key) === entry.hash) continue
			lastHashByKey.set(key, entry.hash)
			entries.push(entry)
		}
	}

	return { entries, parseErrors }
}

function parseLockPid(token: string): number | null {
	const firstPart = token.split(':')[0]
	if (!firstPart || !/^\d+$/.test(firstPart)) return null
	const pid = Number.parseInt(firstPart, 10)
	return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== 'ESRCH'
	}
}

interface StaleLockInspection {
	readonly stale: boolean
	readonly ino: number | null
	readonly instanceId: string | null
}

/** `abandonedToken` names one lock instance whose owner is known to be gone though its PID lives on: a sync thread that died. */
async function isLockStaleAndAbandoned(
	lockPath: string,
	staleLockMs: number,
	abandonedToken?: string,
): Promise<StaleLockInspection> {
	try {
		const info = await stat(lockPath)
		const ageMs = Date.now() - info.mtimeMs
		const raw = await readFile(lockPath, 'utf8')
		const contentHash = createHash('sha256').update(raw).digest('hex').slice(0, 12)
		const instanceId = `${info.ino}-${contentHash}`
		if (abandonedToken !== undefined) return { stale: raw === abandonedToken, ino: info.ino, instanceId }
		const pid = parseLockPid(raw)

		if (pid !== null) {
			if (isPidAlive(pid)) {
				return { stale: false, ino: info.ino, instanceId }
			}
			return {
				stale: ageMs >= Math.min(DEAD_OWNER_GRACE_MS, staleLockMs),
				ino: info.ino,
				instanceId,
			}
		}

		// Empty or malformed lock file with no PID is only reclaimed after staleLockMs.
		return { stale: ageMs >= staleLockMs, ino: info.ino, instanceId }
	} catch {
		return { stale: false, ino: null, instanceId: null }
	}
}

interface AcquiredLock {
	readonly lockPath: string
	readonly token: string
	readonly ino: number
}

/**
 * Hears every lock file this thread may hold, before it can exist and after it is gone, so the thread's parent can
 * release what a thread that dies leaves behind. Its token carries the PID it shares with the parent, which no
 * stale-lock reclaim ever takes.
 */
export interface LockWatcher {
	held(lockPath: string, token: string): void
	freed(lockPath: string, token: string): void
}

let lockWatcher: LockWatcher | null = null

/** Sets this thread's lock watcher; `null` removes it. */
export function watchLocks(watcher: LockWatcher | null): void {
	lockWatcher = watcher
}

async function tryCreateExclusiveLock(lockPath: string): Promise<AcquiredLock | null> {
	const nonce = randomBytes(8).toString('hex')
	const token = `${process.pid}:${Date.now()}:${nonce}`
	const lockDir = resolve(lockPath, '..')
	const lockBase = basename(lockPath)
	const tempPath = join(lockDir, `${lockBase}.tmp.${process.pid}.${nonce}`)

	// Write and close the owner payload in a private temp file, then publish it with link()
	// so the lock path never exists empty and close failures cannot strand a live-PID lock.
	const handle = await open(tempPath, 'wx', JOURNAL_FILE_MODE)
	let createdIno: number
	try {
		await handle.writeFile(token, 'utf8')
		createdIno = (await handle.stat()).ino
	} catch (error) {
		await handle.close().catch(() => {})
		await unlink(tempPath).catch(() => {})
		throw error
	}

	try {
		await handle.close()
	} catch (error) {
		await unlink(tempPath).catch(() => {})
		throw error
	}

	// Told before the lock can exist, so a thread that dies right after the link still leaves its token behind.
	lockWatcher?.held(lockPath, token)
	try {
		await link(tempPath, lockPath)
		return { lockPath, token, ino: createdIno }
	} catch (error) {
		lockWatcher?.freed(lockPath, token)
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
			return null
		}
		throw error
	} finally {
		await unlink(tempPath).catch(() => {})
	}
}

async function tryRemoveStaleLock(
	lockPath: string,
	staleLockMs: number,
	deadline: number,
	abandonedToken?: string,
): Promise<boolean> {
	const initial = await isLockStaleAndAbandoned(lockPath, staleLockMs, abandonedToken)
	if (!initial.stale || initial.ino === null || initial.instanceId === null) return false

	const lockDir = resolve(lockPath, '..')
	const lockBase = basename(lockPath)
	const reclaimPathFor = (generation: number) =>
		join(lockDir, `${lockBase}.reclaim.${initial.instanceId}.${generation}`)

	let reclaimLock: AcquiredLock | null = null
	let acquiredGeneration = -1

	// Bind each reclaim lock to this exact dead lock instance and advance generation
	// only when a previous reclaimer crashed, so a live reclaim file is never unlinked.
	for (let generation = 0; Date.now() < deadline; generation += 1) {
		const candidatePath = reclaimPathFor(generation)
		const created = await tryCreateExclusiveLock(candidatePath)
		if (created) {
			reclaimLock = created
			acquiredGeneration = generation
			break
		}

		const existingReclaim = await isLockStaleAndAbandoned(candidatePath, RECLAIM_LOCK_STALE_MS)
		if (!existingReclaim.stale) {
			return false
		}
	}

	if (!reclaimLock) return false

	try {
		const verified = await isLockStaleAndAbandoned(lockPath, staleLockMs, abandonedToken)
		if (!verified.stale || verified.ino !== initial.ino || verified.instanceId !== initial.instanceId) {
			return false
		}
		await verifyLockOwnership(reclaimLock)
		await unlink(lockPath)

		for (let gen = 0; gen < acquiredGeneration; gen += 1) {
			const priorPath = reclaimPathFor(gen)
			const priorCheck = await isLockStaleAndAbandoned(priorPath, RECLAIM_LOCK_STALE_MS)
			if (priorCheck.stale) {
				await unlink(priorPath).catch(() => {})
			}
		}
		return true
	} catch {
		return false
	} finally {
		await releaseLock(reclaimLock)
	}
}

async function acquireLock(
	lockPath: string,
	timeoutMs: number,
	staleLockMs: number,
	signal?: AbortSignal,
): Promise<AcquiredLock> {
	const deadline = Date.now() + timeoutMs

	while (true) {
		signal?.throwIfAborted()
		const created = await tryCreateExclusiveLock(lockPath)
		if (created) return created

		const cleared = await tryRemoveStaleLock(lockPath, staleLockMs, deadline)
		if (cleared) continue

		if (Date.now() >= deadline) {
			const timeoutError = new Error('JournalLockTimeoutError')
			timeoutError.name = 'JournalLockTimeoutError'
			throw timeoutError
		}

		await sleep(10 + Math.floor(Math.random() * 15), undefined, { signal })
	}
}

/**
 * Removes the lock at `lockPath` when it still holds `token`, a lock a thread of this process took and can no longer
 * release because it died. Goes through the same reclaim steps as a dead PID, so it never removes a lock that a live
 * writer took after the token left. Returns whether it removed one.
 */
export async function releaseAbandonedLock(lockPath: string, token: string, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS): Promise<boolean> {
	return tryRemoveStaleLock(lockPath, 0, Date.now() + timeoutMs, token)
}

/** Runs `fn` while holding the exclusive lock file at `lockPath`, with the journal's acquisition and stale-lock rules. */
export async function withFileLock<T>(
	lockPath: string,
	fn: () => T | Promise<T>,
	options?: { readonly lockTimeoutMs?: number; readonly staleLockMs?: number; readonly signal?: AbortSignal },
): Promise<T> {
	const lock = await acquireLock(lockPath, options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS, options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS, options?.signal)
	try {
		return await fn()
	} finally {
		await releaseLock(lock)
	}
}

async function verifyLockOwnership(lock: AcquiredLock): Promise<void> {
	try {
		const [info, current] = await Promise.all([stat(lock.lockPath), readFile(lock.lockPath, 'utf8')])
		if (info.ino === lock.ino && current === lock.token) {
			return
		}
	} catch {
		// Fall through to throw JournalLockLostError.
	}
	const error = new Error('JournalLockLostError')
	error.name = 'JournalLockLostError'
	throw error
}

async function releaseLock(lock: AcquiredLock): Promise<void> {
	try {
		const [info, current] = await Promise.all([stat(lock.lockPath), readFile(lock.lockPath, 'utf8')])
		if (info.ino === lock.ino && current === lock.token) {
			await unlink(lock.lockPath)
		}
	} catch {
		// Lock was already removed or expired.
	}
	lockWatcher?.freed(lock.lockPath, lock.token)
}

async function needsLeadingNewline(filePath: string): Promise<boolean> {
	if (!existsSync(filePath)) return false
	const info = await stat(filePath)
	if (info.size === 0) return false

	const handle = await open(filePath, 'r')
	try {
		const buf = Buffer.alloc(1)
		await handle.read(buf, 0, 1, info.size - 1)
		return buf[0] !== 0x0a
	} finally {
		await handle.close()
	}
}

async function appendRecordsUnderLock(
	records: readonly OrcaJournalPayload[],
	lock: AcquiredLock,
	ledgerHome: string,
	journalDir: string,
	nowMs: number,
): Promise<JournalWriteResult> {
	const fileName = journalFileNameForTimestamp(nowMs)
	const targetPath = join(journalDir, fileName)

	const existing = await readOrcaJournal({ ledgerHome })
	const latestHashByKey = new Map<string, string>()
	for (const entry of existing.entries) {
		latestHashByKey.set(recordKey(entry.kind, entry.id), entry.hash)
	}

	const linesToAppend: string[] = []
	let unchanged = 0

	for (const rawRecord of records) {
		const clean = sanitizePayload(rawRecord)
		const hash = hashJournalPayload(clean)
		const key = recordKey(clean.kind, clean.id)
		if (latestHashByKey.get(key) === hash) {
			unchanged += 1
			continue
		}

		const entry: OrcaJournalEntry = {
			...clean,
			hash,
			observed_at: nowMs,
		}
		linesToAppend.push(JSON.stringify(entry))
		latestHashByKey.set(key, hash)
	}

	if (linesToAppend.length > 0) {
		await verifyLockOwnership(lock)
		const prefix = (await needsLeadingNewline(targetPath)) ? '\n' : ''
		await appendFile(targetPath, `${prefix}${linesToAppend.join('\n')}\n`, {
			encoding: 'utf8',
			mode: JOURNAL_FILE_MODE,
		})
	}

	return {
		journalFile: fileName,
		appended: linesToAppend.length,
		unchanged,
		totalSeen: records.length,
	}
}

export async function appendOrcaJournalFromSnapshot<T extends { readonly records: readonly OrcaJournalPayload[] }>(
	takeSnapshot: () => T | Promise<T>,
	options?: JournalOptions,
): Promise<{ readonly snapshot: T; readonly written: JournalWriteResult }> {
	const ledgerHome = resolveLedgerHome(options)
	const journalDir = join(ledgerHome, 'journal')
	const lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
	const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS
	const lockPath = join(journalDir, LOCK_FILENAME)

	await mkdir(journalDir, { recursive: true, mode: JOURNAL_DIR_MODE })
	const lock = await acquireLock(lockPath, lockTimeoutMs, staleLockMs, options?.signal)

	try {
		const snapshot = await takeSnapshot()
		const nowMs = options?.nowMs ?? Date.now()
		const written = await appendRecordsUnderLock(snapshot.records, lock, ledgerHome, journalDir, nowMs)
		return { snapshot, written }
	} finally {
		await releaseLock(lock)
	}
}

export async function appendOrcaJournal(
	records: readonly OrcaJournalPayload[],
	options?: JournalOptions,
): Promise<JournalWriteResult> {
	const { written } = await appendOrcaJournalFromSnapshot(() => ({ records }), options)
	return written
}

function sessionRefToThreadId(ref: ProviderSessionRef | null): ThreadId | null {
	if (!ref) return null
	const raw = ref.sessionId ?? ref.threadId
	return raw ? (raw as ThreadId) : null
}

export function projectDispatches(entries: readonly OrcaJournalEntry[]): Dispatch[] {
	const byId = new Map<string, Dispatch>()

	for (const entry of entries) {
		if (entry.kind !== 'dispatch') continue
		const existing = byId.get(entry.id)
		const firstSeen = existing ? Math.min(existing.firstSeen, entry.observed_at) : entry.observed_at
		const lastSeen = existing ? Math.max(existing.lastSeen, entry.observed_at) : entry.observed_at

		byId.set(entry.id, {
			id: entry.id,
			task: entry.task_id,
			run: entry.run_id,
			status: entry.status,
			failures: entry.failure_count,
			retryOf: entry.retry_of_dispatch_id,
			originRef: entry.origin_ref,
			worker: sessionRefToThreadId(entry.worker_session),
			coordinator: sessionRefToThreadId(entry.coordinator_session),
			join: 'exact',
			firstSeen,
			lastSeen,
		})
	}

	return [...byId.values()]
}

function latestEntries<K extends OrcaJournalKind>(
	entries: readonly OrcaJournalEntry[],
	kind: K,
): { readonly entry: Extract<OrcaJournalEntry, { readonly kind: K }>; readonly firstSeen: number }[] {
	const byId = new Map<string, { entry: Extract<OrcaJournalEntry, { readonly kind: K }>; firstSeen: number }>()
	for (const entry of entries) {
		if (entry.kind !== kind) continue
		const typed = entry as Extract<OrcaJournalEntry, { readonly kind: K }>
		const existing = byId.get(entry.id)
		byId.set(entry.id, {
			entry: existing && existing.entry.observed_at > typed.observed_at ? existing.entry : typed,
			firstSeen: existing ? Math.min(existing.firstSeen, typed.observed_at) : typed.observed_at,
		})
	}
	return [...byId.values()]
}

export function projectItemLinks(entries: readonly OrcaJournalEntry[]): ItemLinkJournalPayload[] {
	const byId = new Map<string, ItemLinkJournalPayload>()
	for (const entry of entries) {
		if (entry.kind !== 'item_link') continue
		byId.set(entry.id, {
			kind: 'item_link',
			id: entry.id,
			item_uid: entry.item_uid,
			link_kind: entry.link_kind,
			ref: entry.ref,
		})
	}
	return [...byId.values()]
}

export function projectItemEvents(entries: readonly OrcaJournalEntry[]): ItemEvent[] {
	return latestEntries(entries, 'item_event')
		.map(({ entry, firstSeen }) => ({
			id: entry.id,
			itemUid: entry.item_uid,
			at: entry.at,
			kind: entry.event_kind,
			from: entry.from,
			to: entry.to,
			actor: entry.actor,
			chars: entry.chars,
			answers: entry.answers,
			cause: entry.cause,
			ref: entry.ref,
			firstSeen,
		}))
		.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

export function projectMessages(entries: readonly OrcaJournalEntry[]): OrcaMessage[] {
	const latest = latestEntries(entries, 'message')
	const askIds = new Set(latest.filter(({ entry }) => entry.message_type === 'ask').map(({ entry }) => entry.id))
	// Orca may prune a provenance row before its message. A later line with a null id must not erase
	// the id an earlier line carried, so the latest non-null value wins.
	const lastKnown = new Map<string, { taskId: string | null; dispatchId: string | null }>()
	for (const entry of [...entries].sort((a, b) => a.observed_at - b.observed_at)) {
		if (entry.kind !== 'message') continue
		const known = lastKnown.get(entry.id)
		lastKnown.set(entry.id, {
			taskId: entry.task_id ?? known?.taskId ?? null,
			dispatchId: entry.dispatch_id ?? known?.dispatchId ?? null,
		})
	}
	return latest
		.map(({ entry, firstSeen }) => ({
			id: entry.id,
			type:
				entry.message_type === 'status' && entry.thread_id !== null && askIds.has(entry.thread_id)
					? 'reply'
					: entry.message_type,
			at: entry.at,
			deliveredAt: entry.delivered_at,
			from: entry.from,
			to: entry.to,
			fromKind: entry.from_kind,
			toKind: entry.to_kind,
			taskId: lastKnown.get(entry.id)?.taskId ?? null,
			dispatchId: lastKnown.get(entry.id)?.dispatchId ?? null,
			threadId: entry.thread_id,
			chars: entry.chars,
			outcome: entry.outcome,
			firstSeen,
		}))
		.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

export interface DiscoveredJournalFile {
	readonly sourcePath: string
	readonly fileName: string
	readonly fullPath: string
	readonly size: number
	readonly mtimeMs: number
}

export async function discoverJournalFiles(
	options?: Pick<JournalOptions, 'ledgerHome'>,
): Promise<readonly DiscoveredJournalFile[]> {
	const ledgerHome = resolveLedgerHome(options)
	const journalDir = join(ledgerHome, 'journal')
	const files = await listJournalFiles(journalDir)
	const discovered: DiscoveredJournalFile[] = []

	for (const fullPath of files) {
		try {
			const info = await stat(fullPath)
			const fileName = basename(fullPath)
			discovered.push({
				sourcePath: `journal/${fileName}`,
				fileName,
				fullPath,
				size: info.size,
				mtimeMs: info.mtimeMs,
			})
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				continue
			}
			throw error
		}
	}

	return discovered
}

export interface CacheStoreOptions {
	readonly ledgerHome?: string
	readonly busyTimeoutMs?: number
	readonly lockTimeoutMs?: number
	readonly staleLockMs?: number
}

export type CacheDbState =
	| { readonly kind: 'missing' }
	| { readonly kind: 'ready'; readonly version: number; readonly dev: number; readonly ino: number }
	| {
			readonly kind: 'schema_mismatch'
			readonly foundVersion: number | null
			readonly expectedVersion: number
	  }

export interface CacheHandleIdentity {
	readonly dev: number
	readonly ino: number
	readonly dataVersion: number
	readonly writeGeneration: number
	readonly schemaVersion: number
}

export interface CacheClaudeFileInput {
	readonly sourcePath: string
	readonly size: number
	readonly mtimeMs: number
	readonly metaSize: number | null
	readonly metaMtimeMs: number | null
	readonly thread: Thread
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly catalogStats: FileSkillCatalogStats
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly costStates: readonly CostStateObservation[]
	readonly timeline: TimelineFacts
	readonly parseErrors: readonly ParseErrorRecord[]
	/** P8. Set only for an Antigravity transcript. */
	readonly antigravity?: AntigravityFileFacts
	readonly evidence?: readonly Evidence[]
	readonly windowSamples?: readonly WindowSample[]
	/** P7. Present for a Codex thread. */
	readonly codex?: CodexThreadFacts
}

export interface CacheJournalInput {
	readonly files: readonly DiscoveredJournalFile[]
	readonly dispatches: readonly Dispatch[]
	readonly parseErrors: readonly ParseErrorRecord[]
}

export interface CacheDerivedEvidenceInput {
	readonly sourcePath: string
	readonly provider: SourceProvider
	readonly size: number
	readonly mtimeMs: number
	readonly revision?: string | null
	readonly evidence: readonly Evidence[]
	readonly parseErrors?: readonly ParseErrorRecord[]
}

export interface CacheDerivedReadFailureInput {
	readonly sourcePath: string
	readonly provider: SourceProvider
	readonly revision?: string | null
	readonly parseErrors: readonly ParseErrorRecord[]
}

export interface LoadClaudeDataOptions {
	readonly includeAdditions?: boolean
	readonly includeCatalogs?: boolean
	readonly includePrefixMutations?: boolean
	readonly includeSkillInvocations?: boolean
	readonly includeCostStates?: boolean
	readonly includeParseErrors?: boolean
	/** P3. Off by default: the facts run to tens of thousands of rows. */
	readonly includeTimeline?: boolean
	/** P7. Which provider's rows to load. Defaults to `claude`. */
	readonly provider?: 'claude' | 'codex' | 'opencode' | 'omp'
	readonly includeEvidence?: boolean
	readonly includeDispatches?: boolean
}

export interface CachedClaudeData {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly skillCatalogStats: SkillCatalogStats
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly evidence: readonly Evidence[]
	readonly dispatches: readonly Dispatch[]
	readonly costStates: readonly CostStateObservation[]
	readonly timeline: TimelineFacts
	readonly parseErrors: readonly ParseErrorRecord[]
}

export interface CacheClaudeStats {
	readonly files: number
	readonly threads: number
	readonly requests: number
	readonly replays: number
	readonly costStateObservations: number
	readonly parseErrors: number
	readonly dispatches: number
}

export interface CacheBatchWriter {
	getSourceFiles(provider?: SourceProvider): Map<string, SourceFileRecord>
	replaceClaudeFile(input: CacheClaudeFileInput, parsedAt?: number): void
	removeSourceFiles(paths: readonly string[]): number
	replaceOrcaJournal(input: CacheJournalInput, parsedAt?: number): void
	replaceDerivedEvidence(input: CacheDerivedEvidenceInput, parsedAt?: number): void
	recordDerivedReadFailure(input: CacheDerivedReadFailureInput, parsedAt?: number): void
	removeDerivedSourceFiles(provider: SourceProvider, keepPaths?: ReadonlySet<string>): number
	loadThreadAndRequestHints(): {
		readonly threads: readonly Thread[]
		readonly requests: readonly Request[]
	}
	pruneOrphanCatalogs(): number
	upsertPullRequests(items: readonly FetchedPr[]): void
}

const CACHE_SCHEMA_DDL = `
CREATE TABLE schema_version (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	version INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE source_file (
	path TEXT PRIMARY KEY,
	provider TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime REAL NOT NULL,
	meta_size INTEGER,
	meta_mtime REAL,
	revision TEXT,
	parsed_at INTEGER NOT NULL,
	listings_seen INTEGER NOT NULL DEFAULT 0,
	compared_listings INTEGER NOT NULL DEFAULT 0,
	parsed_entries INTEGER NOT NULL DEFAULT 0,
	expected_names INTEGER NOT NULL DEFAULT 0,
	compared_entries INTEGER NOT NULL DEFAULT 0,
	mismatched_listings INTEGER NOT NULL DEFAULT 0,
	mismatched_entries INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE thread (
	id TEXT PRIMARY KEY,
	source_path TEXT NOT NULL REFERENCES source_file(path) ON DELETE CASCADE,
	provider TEXT NOT NULL,
	session_id TEXT NOT NULL,
	parent_thread TEXT,
	parent_tool_use_id TEXT,
	agent_type TEXT,
	source TEXT NOT NULL,
	started_at INTEGER NOT NULL,
	file TEXT NOT NULL,
	repo_key TEXT,
	repo_resolution TEXT,
	worktree TEXT
);
CREATE INDEX idx_thread_source_path ON thread(source_path);
CREATE INDEX idx_thread_provider ON thread(provider);

CREATE TABLE request (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	id TEXT NOT NULL,
	segment INTEGER NOT NULL,
	at INTEGER NOT NULL,
	model TEXT NOT NULL,
	uncached INTEGER NOT NULL,
	cache_read INTEGER NOT NULL,
	cache_write_5m INTEGER NOT NULL,
	cache_write_1h INTEGER NOT NULL,
	output INTEGER NOT NULL,
	reasoning INTEGER NOT NULL,
	usage_trust TEXT NOT NULL,
	skill TEXT,
	branch TEXT,
	cwd TEXT,
	replay_of TEXT,
	non_thinking_output_chars INTEGER,
	window_provider TEXT,
	window_account TEXT,
	window_minutes INTEGER,
	window_at INTEGER,
	window_used_percent REAL,
	window_resets_at INTEGER,
	window_source TEXT,
	effort TEXT,
	thinking_ms INTEGER,
	PRIMARY KEY (thread, seq)
);
CREATE INDEX idx_request_id ON request(id);
CREATE INDEX idx_request_at ON request(at);

CREATE TABLE addition (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	seq INTEGER NOT NULL,
	kind TEXT NOT NULL,
	name TEXT,
	key TEXT,
	tool_use_id TEXT,
	chars INTEGER NOT NULL,
	call_chars INTEGER NOT NULL,
	image INTEGER NOT NULL,
	persisted INTEGER NOT NULL,
	piped INTEGER,
	persisted_bytes INTEGER,
	PRIMARY KEY (thread, ord)
);

CREATE TABLE catalog (
	hash TEXT PRIMARY KEY
);

CREATE TABLE catalog_entry (
	catalog_hash TEXT NOT NULL REFERENCES catalog(hash) ON DELETE CASCADE,
	entry_idx INTEGER NOT NULL,
	name TEXT NOT NULL,
	chars INTEGER NOT NULL,
	PRIMARY KEY (catalog_hash, entry_idx)
);

CREATE TABLE source_catalog (
	source_path TEXT NOT NULL REFERENCES source_file(path) ON DELETE CASCADE,
	catalog_hash TEXT NOT NULL REFERENCES catalog(hash),
	PRIMARY KEY (source_path, catalog_hash)
);
CREATE INDEX idx_source_catalog_hash ON source_catalog(catalog_hash);

CREATE TABLE prefix_mutation (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	seq INTEGER NOT NULL,
	signal TEXT NOT NULL,
	PRIMARY KEY (thread, ord)
);

CREATE TABLE skill_invocation (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	seq INTEGER NOT NULL,
	name TEXT NOT NULL,
	tool_use_id TEXT,
	via TEXT,
	PRIMARY KEY (thread, ord)
);

-- P3: timeline facts. Names, lengths, and times only.
CREATE TABLE tool_span (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	tool_use_id TEXT NOT NULL,
	tool TEXT NOT NULL,
	program TEXT,
	sub TEXT,
	start_at INTEGER NOT NULL,
	end_at INTEGER,
	background INTEGER NOT NULL,
	result_chars INTEGER NOT NULL,
	is_error INTEGER NOT NULL,
	subagent_type TEXT,
	subagent_model TEXT,
	browser INTEGER NOT NULL DEFAULT 0,
	cls TEXT,
	mcp_tool TEXT,
	chain INTEGER,
	shape TEXT,
	permission_source TEXT,
	permission_wait_ms INTEGER,
	input_chars INTEGER,
	PRIMARY KEY (thread, ord)
);

CREATE TABLE wake (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	at INTEGER NOT NULL,
	source TEXT NOT NULL,
	detail TEXT NOT NULL,
	end_at INTEGER,
	PRIMARY KEY (thread, ord)
);

CREATE TABLE compaction_event (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	at INTEGER NOT NULL,
	trigger_kind TEXT,
	pre_tokens INTEGER,
	post_tokens INTEGER,
	PRIMARY KEY (thread, ord)
);

CREATE TABLE error_event (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	at INTEGER NOT NULL,
	kind TEXT NOT NULL,
	resets_at_ms INTEGER,
	PRIMARY KEY (thread, ord)
);

CREATE TABLE codex_thread (
	thread TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
	originator TEXT,
	source TEXT,
	thread_source TEXT,
	parent_session_id TEXT,
	one_shot INTEGER NOT NULL,
	plan_type TEXT,
	cwd TEXT,
	branch TEXT,
	ended_at INTEGER NOT NULL,
	first_user_chars INTEGER NOT NULL,
	first_user_class TEXT,
	orca_session_id TEXT,
	task_ids TEXT NOT NULL,
	dispatch_ids TEXT NOT NULL
);

CREATE TABLE timeline_file (
	source_path TEXT PRIMARY KEY REFERENCES source_file(path) ON DELETE CASCADE,
	out_of_order INTEGER NOT NULL
);

CREATE TABLE cost_state (
	source_path TEXT NOT NULL REFERENCES source_file(path) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	model TEXT NOT NULL,
	at INTEGER NOT NULL,
	uncached INTEGER NOT NULL,
	cache_read INTEGER NOT NULL,
	cache_write_5m INTEGER NOT NULL,
	cache_write_1h INTEGER NOT NULL,
	output INTEGER NOT NULL,
	reasoning INTEGER NOT NULL,
	cost_usd REAL NOT NULL,
	has_write_split INTEGER NOT NULL,
	web_search_requests INTEGER NOT NULL,
	PRIMARY KEY (source_path, ord)
);

CREATE TABLE parse_error (
	source_path TEXT NOT NULL REFERENCES source_file(path) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	file TEXT NOT NULL,
	line INTEGER NOT NULL,
	error_name TEXT NOT NULL,
	PRIMARY KEY (source_path, ord)
);

CREATE TABLE evidence (
	thread TEXT NOT NULL,
	from_seq INTEGER NOT NULL,
	until_seq INTEGER NOT NULL DEFAULT -1,
	ref TEXT NOT NULL,
	source TEXT NOT NULL,
	source_path TEXT NOT NULL REFERENCES source_file(path) ON DELETE CASCADE,
	PRIMARY KEY (thread, from_seq, until_seq, ref, source, source_path)
);
CREATE INDEX idx_evidence_source_path ON evidence(source_path);

CREATE TABLE window_sample (
	source_path TEXT NOT NULL REFERENCES source_file(path) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	provider TEXT NOT NULL,
	account TEXT NOT NULL,
	window_minutes INTEGER NOT NULL,
	at INTEGER NOT NULL,
	used_percent REAL NOT NULL,
	resets_at INTEGER NOT NULL,
	source TEXT NOT NULL,
	limit_id TEXT,
	plan_type TEXT,
	credits_json TEXT,
	PRIMARY KEY (source_path, ord)
);
CREATE INDEX idx_window_sample_lookup ON window_sample(provider, account, window_minutes, at);

CREATE TABLE dispatch (
	id TEXT PRIMARY KEY,
	task TEXT NOT NULL,
	run TEXT,
	status TEXT NOT NULL,
	failures INTEGER NOT NULL,
	retry_of TEXT,
	origin_ref TEXT,
	worker TEXT,
	coordinator TEXT,
	join_basis TEXT NOT NULL,
	first_seen INTEGER NOT NULL,
	last_seen INTEGER NOT NULL
);
${ANTIGRAVITY_DDL}`

const CACHE_SCHEMA_DDL_FULL = CACHE_SCHEMA_DDL + PULL_REQUEST_DDL

function ensureLedgerHomeDir(ledgerHome: string): void {
	if (!existsSync(ledgerHome)) {
		mkdirSync(ledgerHome, { recursive: true, mode: JOURNAL_DIR_MODE })
		try {
			chmodSync(ledgerHome, JOURNAL_DIR_MODE)
		} catch {
			// Best-effort permission tightening on newly created directory.
		}
	}
}

function precreatePrivateFile(filePath: string): void {
	const fd = openSync(
		filePath,
		fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR,
		JOURNAL_FILE_MODE,
	)
	closeSync(fd)
}

function enforcePrivateFileMode(filePath: string): void {
	try {
		chmodSync(filePath, JOURNAL_FILE_MODE)
	} catch {
		// Ignore missing sidecar files or unsupported platforms.
	}
}

function enforceDbSidecarModes(dbPath: string): void {
	enforcePrivateFileMode(dbPath)
	enforcePrivateFileMode(`${dbPath}-wal`)
	enforcePrivateFileMode(`${dbPath}-shm`)
}

function unlinkIfExists(filePath: string): void {
	try {
		unlinkSync(filePath)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error
		}
	}
}

function fsyncPath(targetPath: string): void {
	let fd: number | null = null
	try {
		fd = openSync(targetPath, fsConstants.O_RDONLY)
		fsyncSync(fd)
	} catch {
		// Best-effort fsync (directory fsync may be unsupported on some filesystems).
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd)
			} catch {
				// Ignore close error after fsync.
			}
		}
	}
}

function runImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
	db.exec('BEGIN IMMEDIATE')
	try {
		const result = fn()
		db.exec('COMMIT')
		return result
	} catch (error) {
		try {
			db.exec('ROLLBACK')
		} catch {
			// Ignore rollback failure when SQLite already aborted the transaction.
		}
		throw error
	}
}

function isSchemaOrCorruptionError(error: unknown): boolean {
	if (!(error instanceof Error)) return false
	const errCode = (error as { errcode?: unknown }).errcode
	// SQLITE_CORRUPT (11), SQLITE_NOTADB (26), SQLITE_SCHEMA (17)
	if (errCode === 11 || errCode === 26 || errCode === 17) {
		return true
	}
	const msg = error.message.toLowerCase()
	return (
		msg.includes('no such table') ||
		msg.includes('no such column') ||
		msg.includes('file is not a database') ||
		msg.includes('database disk image is malformed')
	)
}

function readSchemaVersionFromDb(db: DatabaseSync): number | null {
	try {
		const row = db
			.prepare('SELECT version FROM schema_version WHERE id = 1')
			.get() as { version?: unknown } | undefined
		if (row && typeof row.version === 'number' && Number.isInteger(row.version)) {
			return row.version
		}
		return null
	} catch (error) {
		if (isSchemaOrCorruptionError(error)) {
			return null
		}
		throw error
	}
}

function readDataVersionFromDb(db: DatabaseSync): number {
	const row = db.prepare('PRAGMA data_version').get() as { data_version?: unknown } | undefined
	return typeof row?.data_version === 'number' ? row.data_version : 0
}

function ensureWalJournalMode(db: DatabaseSync, dbPath: string): void {
	const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined
	const current = typeof row?.journal_mode === 'string' ? row.journal_mode.toLowerCase() : ''
	if (current !== 'wal') {
		// While the DB is in DELETE mode, any leftover -wal/-shm on disk belongs to a prior replaced inode.
		// Remove those orphans before transitioning this inode to WAL so SQLite cannot replay stale WAL frames.
		unlinkIfExists(`${dbPath}-wal`)
		unlinkIfExists(`${dbPath}-shm`)
		db.exec('PRAGMA journal_mode = WAL')
	}
	db.exec('PRAGMA synchronous = NORMAL')
}

function sweepStaleTempFiles(ledgerHome: string): void {
	let names: string[]
	try {
		names = readdirSync(ledgerHome)
	} catch {
		return
	}
	const now = Date.now()
	for (const name of names) {
		if (!name.startsWith(CACHE_TMP_PREFIX)) continue
		const rest = name.slice(CACHE_TMP_PREFIX.length)
		const pidPart = rest.split('.')[0]
		if (!pidPart || !/^\d+$/.test(pidPart)) continue
		const pid = Number.parseInt(pidPart, 10)
		if (!Number.isSafeInteger(pid) || pid <= 0 || isPidAlive(pid)) continue
		const fullPath = join(ledgerHome, name)
		try {
			const info = statSync(fullPath)
			if (now - info.mtimeMs >= DEAD_OWNER_GRACE_MS) {
				unlinkIfExists(fullPath)
			}
		} catch {
			// Ignore concurrent removal.
		}
	}
}

interface PreparedWriteStatements {
	readonly deleteSourceFile: StatementSync
	readonly insertSourceFile: StatementSync
	readonly updateSourceFileFailure: StatementSync
	readonly deleteParseErrorsForSource: StatementSync
	readonly insertThread: StatementSync
	readonly insertRequest: StatementSync
	readonly insertAddition: StatementSync
	readonly insertCatalog: StatementSync
	readonly insertCatalogEntry: StatementSync
	readonly insertSourceCatalog: StatementSync
	readonly insertPrefixMutation: StatementSync
	readonly insertSkillInvocation: StatementSync
	readonly insertCostState: StatementSync
	readonly insertToolSpan: StatementSync
	readonly insertWake: StatementSync
	readonly insertCompaction: StatementSync
	readonly insertErrorEvent: StatementSync
	readonly insertCodexThread: StatementSync
	readonly insertTimelineFile: StatementSync
	readonly insertParseError: StatementSync
	readonly insertEvidence: StatementSync
	readonly insertWindowSample: StatementSync
	readonly deleteJournalSourceFiles: StatementSync
	readonly deleteAllDispatches: StatementSync
	readonly insertDispatch: StatementSync
	readonly pruneOrphanCatalogs: StatementSync
}

function prepareWriteStatements(db: DatabaseSync): PreparedWriteStatements {
	return {
		deleteSourceFile: db.prepare('DELETE FROM source_file WHERE path = ?'),
		insertSourceFile: db.prepare(`
			INSERT INTO source_file (
				path, provider, size, mtime, meta_size, meta_mtime, revision, parsed_at,
				listings_seen, compared_listings, parsed_entries, expected_names,
				compared_entries, mismatched_listings, mismatched_entries
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		updateSourceFileFailure: db.prepare(
			'UPDATE source_file SET size = -1, mtime = -1, revision = ?, parsed_at = ? WHERE path = ?',
		),
		deleteParseErrorsForSource: db.prepare('DELETE FROM parse_error WHERE source_path = ?'),
		insertThread: db.prepare(`
			INSERT INTO thread (
				id, source_path, provider, session_id, parent_thread, parent_tool_use_id,
				agent_type, source, started_at, file, repo_key, repo_resolution, worktree
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		insertRequest: db.prepare(`
			INSERT INTO request (
				thread, seq, id, segment, at, model,
				uncached, cache_read, cache_write_5m, cache_write_1h, output, reasoning,
				usage_trust, skill, branch, cwd, replay_of, non_thinking_output_chars,
				window_provider, window_account, window_minutes, window_at,
				window_used_percent, window_resets_at, window_source, effort, thinking_ms
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		insertAddition: db.prepare(`
			INSERT INTO addition (
				thread, ord, seq, kind, name, key, tool_use_id,
				chars, call_chars, image, persisted, piped, persisted_bytes
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		insertCatalog: db.prepare('INSERT OR IGNORE INTO catalog (hash) VALUES (?)'),
		insertCatalogEntry: db.prepare(
			'INSERT INTO catalog_entry (catalog_hash, entry_idx, name, chars) VALUES (?, ?, ?, ?)',
		),
		insertSourceCatalog: db.prepare(
			'INSERT OR IGNORE INTO source_catalog (source_path, catalog_hash) VALUES (?, ?)',
		),
		insertPrefixMutation: db.prepare(
			'INSERT INTO prefix_mutation (thread, ord, seq, signal) VALUES (?, ?, ?, ?)',
		),
		insertSkillInvocation: db.prepare(
			'INSERT INTO skill_invocation (thread, ord, seq, name, tool_use_id, via) VALUES (?, ?, ?, ?, ?, ?)',
		),
		insertCostState: db.prepare(`
			INSERT INTO cost_state (
				source_path, ord, model, at,
				uncached, cache_read, cache_write_5m, cache_write_1h, output, reasoning,
				cost_usd, has_write_split, web_search_requests
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		insertToolSpan: db.prepare(`
			INSERT INTO tool_span (
				thread, ord, tool_use_id, tool, program, sub, start_at, end_at,
				background, result_chars, is_error, subagent_type, subagent_model, browser,
				cls, mcp_tool, chain, shape, permission_source, permission_wait_ms, input_chars
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		insertWake: db.prepare('INSERT INTO wake (thread, ord, at, source, detail, end_at) VALUES (?, ?, ?, ?, ?, ?)'),
		insertCompaction: db.prepare(
			'INSERT INTO compaction_event (thread, ord, at, trigger_kind, pre_tokens, post_tokens) VALUES (?, ?, ?, ?, ?, ?)',
		),
		insertErrorEvent: db.prepare(
			'INSERT INTO error_event (thread, ord, at, kind, resets_at_ms) VALUES (?, ?, ?, ?, ?)',
		),
		insertCodexThread: db.prepare(`
			INSERT INTO codex_thread (
				thread, originator, source, thread_source, parent_session_id, one_shot, plan_type, cwd, branch,
				ended_at, first_user_chars, first_user_class, orca_session_id, task_ids, dispatch_ids
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		insertTimelineFile: db.prepare('INSERT INTO timeline_file (source_path, out_of_order) VALUES (?, ?)'),
		insertParseError: db.prepare(
			'INSERT INTO parse_error (source_path, ord, file, line, error_name) VALUES (?, ?, ?, ?, ?)',
		),
		insertEvidence: db.prepare(
			'INSERT OR REPLACE INTO evidence (thread, from_seq, until_seq, ref, source, source_path) VALUES (?, ?, ?, ?, ?, ?)',
		),
		insertWindowSample: db.prepare(`
			INSERT INTO window_sample (
				source_path, ord, provider, account, window_minutes,
				at, used_percent, resets_at, source, limit_id, plan_type, credits_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		deleteJournalSourceFiles: db.prepare("DELETE FROM source_file WHERE provider = 'orca_journal'"),
		deleteAllDispatches: db.prepare('DELETE FROM dispatch'),
		insertDispatch: db.prepare(`
			INSERT INTO dispatch (
				id, task, run, status, failures, retry_of, origin_ref,
				worker, coordinator, join_basis, first_seen, last_seen
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		pruneOrphanCatalogs: db.prepare(`
			DELETE FROM catalog
			WHERE NOT EXISTS (
				SELECT 1 FROM source_catalog sc WHERE sc.catalog_hash = catalog.hash
			)
		`),
	}
}

function querySourceFilesFromDb(
	db: DatabaseSync,
	provider?: SourceProvider,
): Map<string, SourceFileRecord> {
	const rows = (
		provider
			? db.prepare('SELECT * FROM source_file WHERE provider = ?').all(provider)
			: db.prepare('SELECT * FROM source_file').all()
	) as Record<string, unknown>[]

	const map = new Map<string, SourceFileRecord>()
	for (const row of rows) {
		const path = row.path as string
		map.set(path, {
			path,
			provider: row.provider as SourceProvider,
			size: row.size as number,
			mtime: row.mtime as number,
			metaSize: (row.meta_size as number | null) ?? null,
			metaMtime: (row.meta_mtime as number | null) ?? null,
			revision: (row.revision as string | null) ?? null,
			parsedAt: row.parsed_at as number,
			catalogStats: {
				listingsSeen: row.listings_seen as number,
				comparedListings: row.compared_listings as number,
				parsedEntries: row.parsed_entries as number,
				expectedNames: row.expected_names as number,
				comparedEntries: row.compared_entries as number,
				mismatchedListings: row.mismatched_listings as number,
				mismatchedEntries: row.mismatched_entries as number,
			},
		})
	}
	return map
}

/** v2 columns are nullable. A NULL reads back as an absent field, so a row an adapter never set matches one written before v2. */
function optionalText<K extends string>(key: K, value: unknown): Partial<Record<K, string>> {
	return typeof value === 'string' ? ({ [key]: value } as Record<K, string>) : {}
}

function optionalNumber<K extends string>(key: K, value: unknown): Partial<Record<K, number>> {
	return typeof value === 'number' ? ({ [key]: value } as Record<K, number>) : {}
}

function threadV2Fields(row: Record<string, unknown>): Pick<Thread, 'repoKey' | 'repoResolution' | 'worktree'> {
	return {
		...optionalText('repoKey', row.repo_key),
		...(optionalText('repoResolution', row.repo_resolution) as { repoResolution?: RepoResolution }),
		...optionalText('worktree', row.worktree),
	}
}

function requestV2Fields(row: Record<string, unknown>): Pick<Request, 'effort' | 'thinkingMs'> {
	return { ...optionalText('effort', row.effort), ...optionalNumber('thinkingMs', row.thinking_ms) }
}

const EMPTY_TIMELINE: TimelineFacts = { toolSpans: [], wakes: [], compactions: [], errors: [], outOfOrder: 0 }

function readTimelineFacts(db: DatabaseSync, provider: Provider = 'claude'): TimelineFacts {
	const claudeThreads = `thread IN (SELECT id FROM thread WHERE provider = '${provider}')`
	const toolSpans = (
		db
			.prepare(`SELECT * FROM tool_span WHERE ${claudeThreads} ORDER BY thread ASC, ord ASC`)
			.all() as Record<string, unknown>[]
	).map(
		(row): ToolSpan => ({
			...((row.browser as number) === 1 ? { browser: true } : {}),
			...optionalText('cls', row.cls),
			...optionalText('mcpTool', row.mcp_tool),
			...(row.chain === null ? {} : { chain: (row.chain as number) === 1 }),
			...optionalText('shape', row.shape),
			...optionalText('permissionSource', row.permission_source),
			...optionalNumber('permissionWaitMs', row.permission_wait_ms),
			...optionalNumber('inputChars', row.input_chars),
			thread: row.thread as ThreadId,
			toolUseId: row.tool_use_id as string,
			tool: row.tool as string,
			program: (row.program as string | null) ?? null,
			sub: (row.sub as string | null) ?? null,
			start: row.start_at as number,
			end: (row.end_at as number | null) ?? null,
			background: (row.background as number) === 1,
			resultChars: row.result_chars as number,
			isError: (row.is_error as number) === 1,
			subagentType: (row.subagent_type as string | null) ?? null,
			subagentModel: (row.subagent_model as string | null) ?? null,
		}),
	)
	const wakes = (
		db
			.prepare(`SELECT * FROM wake WHERE ${claudeThreads} ORDER BY thread ASC, ord ASC`)
			.all() as Record<string, unknown>[]
	).map(
		(row): Wake => ({
			thread: row.thread as ThreadId,
			at: row.at as number,
			source: row.source as WakeSource,
			detail: row.detail as string,
			end: (row.end_at as number | null) ?? null,
		}),
	)
	const compactions = (
		db
			.prepare(`SELECT * FROM compaction_event WHERE ${claudeThreads} ORDER BY thread ASC, ord ASC`)
			.all() as Record<string, unknown>[]
	).map(
		(row): CompactionEvent => ({
			thread: row.thread as ThreadId,
			at: row.at as number,
			trigger: (row.trigger_kind as string | null) ?? null,
			preTokens: (row.pre_tokens as number | null) ?? null,
			postTokens: (row.post_tokens as number | null) ?? null,
		}),
	)
	const errors = (
		db
			.prepare(`SELECT * FROM error_event WHERE ${claudeThreads} ORDER BY thread ASC, ord ASC`)
			.all() as Record<string, unknown>[]
	).map(
		(row): ErrorEvent => ({
			thread: row.thread as ThreadId,
			at: row.at as number,
			kind: row.kind as ErrorKind,
			resetsAtMs: (row.resets_at_ms as number | null) ?? null,
		}),
	)
	const outOfOrder = (
		db
			.prepare(
				`SELECT COALESCE(SUM(tf.out_of_order), 0) AS total FROM timeline_file tf
				JOIN source_file sf ON sf.path = tf.source_path WHERE sf.provider = '${provider}'`,
			)
			.get() as { total: number }
	).total
	return { toolSpans, wakes, compactions, errors, outOfOrder }
}

function queryThreadAndRequestHintsFromDb(db: DatabaseSync): {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
} {
	const threadRows = db
		.prepare("SELECT * FROM thread WHERE provider = 'claude' ORDER BY file ASC")
		.all() as Record<string, unknown>[]
	const threads: Thread[] = threadRows.map((row): Thread => {
		const parentThread = row.parent_thread as ThreadId | null
		const parentToolUseId = row.parent_tool_use_id as string | null
		return {
			id: row.id as ThreadId,
			provider: row.provider as Provider,
			sessionId: row.session_id as string,
			parent:
				parentThread !== null && parentToolUseId !== null
					? { thread: parentThread, toolUseId: parentToolUseId }
					: null,
			agentType: (row.agent_type as string | null) ?? null,
			source: row.source as string,
			startedAt: row.started_at as number,
			file: row.file as string,
			...threadV2Fields(row),
		}
	})

	const reqRows = db
		.prepare(`
			SELECT thread, seq, id, segment, at, model, usage_trust, cwd
			FROM request
			WHERE thread IN (SELECT id FROM thread WHERE provider = 'claude')
			ORDER BY thread ASC, seq ASC
		`)
		.all() as Record<string, unknown>[]
	const zeroTokens = {
		uncached: 0,
		cacheRead: 0,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output: 0,
		reasoning: 0,
	}
	const requests: Request[] = reqRows.map((row): Request => ({
		id: row.id as RequestId,
		thread: row.thread as ThreadId,
		seq: row.seq as number,
		segment: row.segment as number,
		at: row.at as number,
		model: row.model as ModelId,
		tokens: zeroTokens,
		usageTrust: row.usage_trust as UsageTrust,
		skill: null,
		branch: null,
		cwd: (row.cwd as string | null) ?? null,
		replayOf: null,
		window: null,
	}))

	return { threads, requests }
}

function queryDeduplicatedEvidenceFromDb(db: DatabaseSync): Evidence[] {
	const evRows = db
		.prepare(
			'SELECT thread, from_seq, until_seq, ref, source FROM evidence ORDER BY thread ASC, from_seq ASC, until_seq ASC, source ASC, ref ASC',
		)
		.all() as {
			thread: ThreadId
			from_seq: number
			until_seq: number
			ref: WorkRef
			source: EvidenceSource
		}[]
	const seen = new Set<string>()
	const evidence: Evidence[] = []
	for (const row of evRows) {
		const normalizedUntil = row.until_seq >= 0 ? row.until_seq : null
		const key = `${row.thread}\0${row.from_seq}\0${normalizedUntil ?? ''}\0${row.source}\0${row.ref}`
		if (seen.has(key)) continue
		seen.add(key)
		evidence.push({
			thread: row.thread,
			fromSeq: row.from_seq,
			...(normalizedUntil !== null ? { untilSeq: normalizedUntil } : {}),
			ref: row.ref,
			source: row.source,
		})
	}
	return evidence
}

function createBatchWriter(
	db: DatabaseSync,
	onWrite?: () => void,
): CacheBatchWriter {
	const stmts = prepareWriteStatements(db)

	return {
		getSourceFiles(provider?: SourceProvider): Map<string, SourceFileRecord> {
			return querySourceFilesFromDb(db, provider)
		},

		replaceClaudeFile(input: CacheClaudeFileInput, parsedAt = Date.now()): void {
			runImmediateTransaction(db, () => {
				stmts.deleteSourceFile.run(input.sourcePath)
				stmts.insertSourceFile.run(
					input.sourcePath,
					input.thread.provider,
					input.size,
					input.mtimeMs,
					input.metaSize,
					input.metaMtimeMs,
					null,
					parsedAt,
					input.catalogStats.listingsSeen,
					input.catalogStats.comparedListings,
					input.catalogStats.parsedEntries,
					input.catalogStats.expectedNames,
					input.catalogStats.comparedEntries,
					input.catalogStats.mismatchedListings,
					input.catalogStats.mismatchedEntries,
				)

				stmts.insertThread.run(
					input.thread.id,
					input.sourcePath,
					input.thread.provider,
					input.thread.sessionId,
					input.thread.parent?.thread ?? null,
					input.thread.parent?.toolUseId ?? null,
					input.thread.agentType,
					input.thread.source,
					input.thread.startedAt,
					input.thread.file,
					input.thread.repoKey ?? null,
					input.thread.repoResolution ?? null,
					input.thread.worktree ?? null,
				)

				for (const req of input.requests) {
					const win = req.window
					stmts.insertRequest.run(
						req.thread,
						req.seq,
						req.id,
						req.segment,
						req.at,
						req.model,
						req.tokens.uncached,
						req.tokens.cacheRead,
						req.tokens.cacheWrite5m,
						req.tokens.cacheWrite1h,
						req.tokens.output,
						req.tokens.reasoning,
						req.usageTrust,
						req.skill,
						req.branch,
						req.cwd,
						req.replayOf,
						req.nonThinkingOutputChars ?? null,
						win?.provider ?? null,
						win?.account ?? null,
						win?.windowMinutes ?? null,
						win?.at ?? null,
						win?.usedPercent ?? null,
						win?.resetsAt ?? null,
						win?.source ?? null,
						req.effort ?? null,
						req.thinkingMs ?? null,
					)
				}

				for (let ord = 0; ord < input.additions.length; ord += 1) {
					const add = input.additions[ord]!
					stmts.insertAddition.run(
						add.thread,
						ord,
						add.seq,
						add.kind,
						add.name,
						add.key,
						add.toolUseId,
						add.chars,
						add.callChars,
						add.image ? 1 : 0,
						add.persisted ? 1 : 0,
						add.piped === undefined ? null : add.piped ? 1 : 0,
						add.persistedBytes ?? null,
					)
				}

				for (const catalog of input.catalogs) {
					const inserted = stmts.insertCatalog.run(catalog.hash)
					if (Number(inserted.changes) > 0) {
						for (let idx = 0; idx < catalog.entries.length; idx += 1) {
							const entry = catalog.entries[idx]!
							stmts.insertCatalogEntry.run(catalog.hash, idx, entry.name, entry.chars)
						}
					}
					stmts.insertSourceCatalog.run(input.sourcePath, catalog.hash)
				}

				for (let ord = 0; ord < input.prefixMutations.length; ord += 1) {
					const pm = input.prefixMutations[ord]!
					stmts.insertPrefixMutation.run(pm.thread, ord, pm.seq, pm.signal)
				}

				for (let ord = 0; ord < input.skillInvocations.length; ord += 1) {
					const inv = input.skillInvocations[ord]!
					stmts.insertSkillInvocation.run(inv.thread, ord, inv.seq, inv.name, inv.toolUseId, inv.via ?? null)
				}

				for (let ord = 0; ord < input.costStates.length; ord += 1) {
					const cs = input.costStates[ord]!
					stmts.insertCostState.run(
						input.sourcePath,
						ord,
						cs.model,
						cs.at,
						cs.tokens.uncached,
						cs.tokens.cacheRead,
						cs.tokens.cacheWrite5m,
						cs.tokens.cacheWrite1h,
						cs.tokens.output,
						cs.tokens.reasoning,
						cs.costUsd,
						cs.hasWriteSplit ? 1 : 0,
						cs.webSearchRequests,
					)
				}

				const timeline = input.timeline
				for (let ord = 0; ord < timeline.toolSpans.length; ord += 1) {
					const span = timeline.toolSpans[ord]!
					stmts.insertToolSpan.run(
						span.thread,
						ord,
						span.toolUseId,
						span.tool,
						span.program,
						span.sub,
						span.start,
						span.end,
						span.background ? 1 : 0,
						span.resultChars,
						span.isError ? 1 : 0,
						span.subagentType,
						span.subagentModel,
						span.browser === true ? 1 : 0,
						span.cls ?? null,
						span.mcpTool ?? null,
						span.chain === undefined ? null : span.chain ? 1 : 0,
						span.shape ?? null,
						span.permissionSource ?? null,
						span.permissionWaitMs ?? null,
						span.inputChars ?? null,
					)
				}
				for (let ord = 0; ord < timeline.wakes.length; ord += 1) {
					const wake = timeline.wakes[ord]!
					stmts.insertWake.run(wake.thread, ord, wake.at, wake.source, wake.detail, wake.end)
				}
				for (let ord = 0; ord < timeline.compactions.length; ord += 1) {
					const event = timeline.compactions[ord]!
					stmts.insertCompaction.run(event.thread, ord, event.at, event.trigger, event.preTokens, event.postTokens)
				}
				for (let ord = 0; ord < timeline.errors.length; ord += 1) {
					const event = timeline.errors[ord]!
					stmts.insertErrorEvent.run(event.thread, ord, event.at, event.kind, event.resetsAtMs)
				}
				stmts.insertTimelineFile.run(input.sourcePath, timeline.outOfOrder)
				if (input.antigravity) writeAntigravityFacts(db, input.antigravity)

				for (let ord = 0; ord < input.parseErrors.length; ord += 1) {
					const err = input.parseErrors[ord]!
					stmts.insertParseError.run(input.sourcePath, ord, err.file, err.line, err.errorName)
				}

				if (input.evidence) {
					for (const ev of input.evidence) {
						stmts.insertEvidence.run(
							ev.thread,
							ev.fromSeq,
							ev.untilSeq ?? -1,
							ev.ref,
							ev.source,
							input.sourcePath,
						)
					}
				}

				if (input.codex) {
					const c = input.codex
					stmts.insertCodexThread.run(
						c.thread,
						c.originator,
						c.source,
						c.threadSource,
						c.parentSessionId,
						c.oneShot ? 1 : 0,
						c.planType,
						c.cwd,
						c.branch,
						c.endedAt,
						c.firstUserChars,
						c.firstUserClass,
						c.orcaSessionId,
						JSON.stringify(c.taskIds),
						JSON.stringify(c.dispatchIds),
					)
				}

				if (input.windowSamples) {
					for (let ord = 0; ord < input.windowSamples.length; ord += 1) {
						const ws = input.windowSamples[ord]!
						stmts.insertWindowSample.run(
							input.sourcePath,
							ord,
							ws.provider,
							ws.account,
							ws.windowMinutes,
							ws.at,
							ws.usedPercent,
							ws.resetsAt,
							ws.source,
							ws.limitId ?? null,
							ws.planType ?? null,
							ws.creditsJson ?? null,
						)
					}
				}
			})
			onWrite?.()
		},

		removeSourceFiles(paths: readonly string[]): number {
			if (paths.length === 0) return 0
			const removed = runImmediateTransaction(db, () => {
				let total = 0
				for (const path of paths) {
					const res = stmts.deleteSourceFile.run(path)
					total += Number(res.changes)
				}
				return total
			})
			if (removed > 0) onWrite?.()
			return removed
		},

		replaceOrcaJournal(input: CacheJournalInput, parsedAt = Date.now()): void {
			runImmediateTransaction(db, () => {
				stmts.deleteJournalSourceFiles.run()
				stmts.deleteAllDispatches.run()

				const errorsByFileName = new Map<string, ParseErrorRecord[]>()
				for (const err of input.parseErrors) {
					const list = errorsByFileName.get(err.file)
					if (list) list.push(err)
					else errorsByFileName.set(err.file, [err])
				}

				for (const file of input.files) {
					stmts.insertSourceFile.run(
						file.sourcePath,
						'orca_journal',
						file.size,
						file.mtimeMs,
						null,
						null,
						null,
						parsedAt,
						0,
						0,
						0,
						0,
						0,
						0,
						0,
					)
					const fileErrors = errorsByFileName.get(file.fileName)
					if (fileErrors) {
						for (let ord = 0; ord < fileErrors.length; ord += 1) {
							const err = fileErrors[ord]!
							stmts.insertParseError.run(file.sourcePath, ord, err.file, err.line, err.errorName)
						}
					}
				}

				for (const dispatch of input.dispatches) {
					stmts.insertDispatch.run(
						dispatch.id,
						dispatch.task,
						dispatch.run,
						dispatch.status,
						dispatch.failures,
						dispatch.retryOf,
						dispatch.originRef,
						dispatch.worker,
						dispatch.coordinator,
						dispatch.join,
						dispatch.firstSeen,
						dispatch.lastSeen,
					)
				}
			})
			onWrite?.()
		},

		replaceDerivedEvidence(input: CacheDerivedEvidenceInput, parsedAt = Date.now()): void {
			runImmediateTransaction(db, () => {
				stmts.deleteSourceFile.run(input.sourcePath)
				stmts.insertSourceFile.run(
					input.sourcePath,
					input.provider,
					input.size,
					input.mtimeMs,
					null,
					null,
					input.revision ?? null,
					parsedAt,
					0,
					0,
					0,
					0,
					0,
					0,
					0,
				)
				for (const ev of input.evidence) {
					stmts.insertEvidence.run(
						ev.thread,
						ev.fromSeq,
						ev.untilSeq ?? -1,
						ev.ref,
						ev.source,
						input.sourcePath,
					)
				}
				if (input.parseErrors) {
					for (let ord = 0; ord < input.parseErrors.length; ord += 1) {
						const err = input.parseErrors[ord]!
						stmts.insertParseError.run(input.sourcePath, ord, err.file, err.line, err.errorName)
					}
				}
			})
			onWrite?.()
		},

		recordDerivedReadFailure(input: CacheDerivedReadFailureInput, parsedAt = Date.now()): void {
			const revision = input.revision ?? null
			runImmediateTransaction(db, () => {
				const updated = stmts.updateSourceFileFailure.run(revision, parsedAt, input.sourcePath)
				if (Number(updated.changes) === 0) {
					stmts.insertSourceFile.run(
						input.sourcePath,
						input.provider,
						-1,
						-1,
						null,
						null,
						revision,
						parsedAt,
						0,
						0,
						0,
						0,
						0,
						0,
						0,
					)
				}
				stmts.deleteParseErrorsForSource.run(input.sourcePath)
				for (let ord = 0; ord < input.parseErrors.length; ord += 1) {
					const err = input.parseErrors[ord]!
					stmts.insertParseError.run(input.sourcePath, ord, err.file, err.line, err.errorName)
				}
			})
			onWrite?.()
		},

		removeDerivedSourceFiles(provider: SourceProvider, keepPaths?: ReadonlySet<string>): number {
			const existing = querySourceFilesFromDb(db, provider)
			const toRemove: string[] = []
			for (const path of existing.keys()) {
				if (!keepPaths || !keepPaths.has(path)) {
					toRemove.push(path)
				}
			}
			if (toRemove.length === 0) return 0
			const removed = runImmediateTransaction(db, () => {
				let total = 0
				for (const path of toRemove) {
					const res = stmts.deleteSourceFile.run(path)
					total += Number(res.changes)
				}
				return total
			})
			if (removed > 0) onWrite?.()
			return removed
		},

		loadThreadAndRequestHints(): {
			readonly threads: readonly Thread[]
			readonly requests: readonly Request[]
		} {
			return queryThreadAndRequestHintsFromDb(db)
		},

		pruneOrphanCatalogs(): number {
			const res = runImmediateTransaction(db, () => stmts.pruneOrphanCatalogs.run())
			const pruned = Number(res.changes)
			if (pruned > 0) onWrite?.()
			return pruned
		},

		upsertPullRequests(items: readonly FetchedPr[]): void {
			if (items.length === 0) return
			runImmediateTransaction(db, () => upsertPullRequests(db, items))
			onWrite?.()
		},
	}
}

export class CacheSchemaMismatchError extends Error {
	readonly foundVersion: number | null
	readonly expectedVersion: number

	constructor(foundVersion: number | null, expectedVersion: number) {
		super(`Cache schema version mismatch: found ${String(foundVersion)}, expected ${expectedVersion}`)
		this.name = 'CacheSchemaMismatchError'
		this.foundVersion = foundVersion
		this.expectedVersion = expectedVersion
	}
}

/** The cache on disk is at a newer schema than this code: an older process must not rebuild it down. */
export class CacheSchemaNewerError extends Error {
	readonly foundVersion: number
	readonly supportedVersion: number

	constructor(foundVersion: number, supportedVersion: number) {
		super(`Cache schema version ${foundVersion} is newer than ${supportedVersion}; update agent-ledger or run --rebuild`)
		this.name = 'CacheSchemaNewerError'
		this.foundVersion = foundVersion
		this.supportedVersion = supportedVersion
	}
}

export class CacheStore {
	readonly ledgerHome: string
	readonly dbPath: string
	readonly busyTimeoutMs: number
	readonly lockTimeoutMs: number
	readonly staleLockMs: number

	private db: DatabaseSync | null = null
	private openedDev: number | null = null
	private openedIno: number | null = null
	private openedSchemaVersion: number | null = null
	private writeGeneration = 0

	constructor(options?: CacheStoreOptions) {
		this.ledgerHome = resolveLedgerHome(options)
		this.dbPath = join(this.ledgerHome, CACHE_DB_FILENAME)
		const rawBusy = options?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
		this.busyTimeoutMs = Number.isFinite(rawBusy) && rawBusy >= 0 ? Math.trunc(rawBusy) : DEFAULT_BUSY_TIMEOUT_MS
		this.lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_CACHE_LOCK_TIMEOUT_MS
		this.staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS
	}

	close(): void {
		if (this.db !== null) {
			try {
				this.db.close()
			} catch {
				// Ignore close error on already-closed handle.
			}
			this.db = null
		}
		this.openedDev = null
		this.openedIno = null
		this.openedSchemaVersion = null
	}

	private openExistingVerified(): CacheDbState {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			let beforeStat: { readonly dev: number; readonly ino: number }
			try {
				const st = statSync(this.dbPath)
				beforeStat = { dev: st.dev, ino: st.ino }
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					return { kind: 'missing' }
				}
				throw error
			}

			let candidate: DatabaseSync | null = null
			try {
				candidate = new DatabaseSync(this.dbPath)
				candidate.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)
				candidate.exec('PRAGMA foreign_keys = ON')

				let afterStat: { readonly dev: number; readonly ino: number }
				try {
					const st = statSync(this.dbPath)
					afterStat = { dev: st.dev, ino: st.ino }
				} catch (error) {
					candidate.close()
					if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
						return { kind: 'missing' }
					}
					throw error
				}

				if (afterStat.dev !== beforeStat.dev || afterStat.ino !== beforeStat.ino) {
					candidate.close()
					continue
				}

				const version = readSchemaVersionFromDb(candidate)
				if (version !== CACHE_SCHEMA_VERSION) {
					candidate.close()
					return {
						kind: 'schema_mismatch',
						foundVersion: version,
						expectedVersion: CACHE_SCHEMA_VERSION,
					}
				}

				this.db = candidate
				this.openedDev = afterStat.dev
				this.openedIno = afterStat.ino
				this.openedSchemaVersion = version
				return { kind: 'ready', version, dev: afterStat.dev, ino: afterStat.ino }
			} catch (error) {
				if (candidate) {
					try {
						candidate.close()
					} catch {
						// Ignore close failure on corrupt database.
					}
				}
				if (isSchemaOrCorruptionError(error)) {
					return {
						kind: 'schema_mismatch',
						foundVersion: null,
						expectedVersion: CACHE_SCHEMA_VERSION,
					}
				}
				throw error
			}
		}

		return {
			kind: 'schema_mismatch',
			foundVersion: null,
			expectedVersion: CACHE_SCHEMA_VERSION,
		}
	}

	inspect(): CacheDbState {
		if (this.db === null) {
			return this.openExistingVerified()
		}

		let currentStat: { readonly dev: number; readonly ino: number }
		try {
			const st = statSync(this.dbPath)
			currentStat = { dev: st.dev, ino: st.ino }
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				this.close()
				return { kind: 'missing' }
			}
			throw error
		}

		if (currentStat.dev !== this.openedDev || currentStat.ino !== this.openedIno) {
			this.close()
			return this.openExistingVerified()
		}

		const version = readSchemaVersionFromDb(this.db)
		if (version !== CACHE_SCHEMA_VERSION) {
			this.close()
			return {
				kind: 'schema_mismatch',
				foundVersion: version,
				expectedVersion: CACHE_SCHEMA_VERSION,
			}
		}

		if (version !== this.openedSchemaVersion) {
			this.close()
			return this.openExistingVerified()
		}

		return {
			kind: 'ready',
			version,
			dev: currentStat.dev,
			ino: currentStat.ino,
		}
	}

	getHandleIdentity(): CacheHandleIdentity | null {
		const state = this.inspect()
		if (state.kind !== 'ready' || this.db === null) {
			return null
		}
		return this.withReadSnapshot((db) => ({
			dev: this.openedDev!,
			ino: this.openedIno!,
			dataVersion: readDataVersionFromDb(db),
			writeGeneration: this.writeGeneration,
			schemaVersion: this.openedSchemaVersion!,
		}))
	}

	private withReadSnapshot<T>(fn: (db: DatabaseSync) => T): T {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const state = this.inspect()
			if (state.kind === 'missing') {
				throw new CacheSchemaMismatchError(null, CACHE_SCHEMA_VERSION)
			}
			if (state.kind === 'schema_mismatch') {
				throw new CacheSchemaMismatchError(state.foundVersion, state.expectedVersion)
			}
			const db = this.db!
			try {
				db.exec('BEGIN DEFERRED')
				try {
					const result = fn(db)
					db.exec('COMMIT')
					return result
				} catch (error) {
					try {
						db.exec('ROLLBACK')
					} catch {
						// Ignore rollback error.
					}
					throw error
				}
			} catch (error) {
				if (attempt === 0) {
					try {
						const st = statSync(this.dbPath)
						if (st.dev !== this.openedDev || st.ino !== this.openedIno) {
							this.close()
							continue
						}
					} catch {
						// Fall through to error classification.
					}
				}
				if (isSchemaOrCorruptionError(error)) {
					this.close()
					throw new CacheSchemaMismatchError(null, CACHE_SCHEMA_VERSION)
				}
				throw error
			}
		}
		throw new CacheSchemaMismatchError(null, CACHE_SCHEMA_VERSION)
	}

	getSourceFiles(provider?: SourceProvider): Map<string, SourceFileRecord> {
		return this.withReadSnapshot((db) => querySourceFilesFromDb(db, provider))
	}

	loadThreadAndRequestHints(): {
		readonly threads: readonly Thread[]
		readonly requests: readonly Request[]
	} {
		return this.withReadSnapshot((db) => queryThreadAndRequestHintsFromDb(db))
	}

	getClaudeStats(): CacheClaudeStats {
		return this.withReadSnapshot((db) => {
			const fileRow = db
				.prepare("SELECT COUNT(*) AS count FROM source_file WHERE provider = 'claude'")
				.get() as { count: number }
			const threadRow = db
				.prepare("SELECT COUNT(*) AS count FROM thread WHERE provider = 'claude'")
				.get() as { count: number }
			const reqRow = db
				.prepare(`
					SELECT
						COUNT(*) AS total_rows,
						COUNT(DISTINCT CASE WHEN r.replay_of IS NULL THEN r.id END) AS unique_non_replay
					FROM request r
					JOIN thread t ON t.id = r.thread
					WHERE t.provider = 'claude'
				`)
				.get() as { total_rows: number; unique_non_replay: number }
			const costStateRow = db
				.prepare(`
					SELECT COUNT(*) AS count
					FROM cost_state cs
					JOIN source_file sf ON sf.path = cs.source_path
					WHERE sf.provider = 'claude'
				`)
				.get() as { count: number }
			const parseErrRow = db
				.prepare(`
					SELECT COUNT(*) AS count
					FROM parse_error pe
					JOIN source_file sf ON sf.path = pe.source_path
					WHERE sf.provider = 'claude'
				`)
				.get() as { count: number }
			const dispatchRow = db.prepare('SELECT COUNT(*) AS count FROM dispatch').get() as { count: number }

			const uniqueRequests = reqRow.unique_non_replay
			const replays = reqRow.total_rows - uniqueRequests
			return {
				files: fileRow.count,
				threads: threadRow.count,
				requests: uniqueRequests,
				replays,
				costStateObservations: costStateRow.count,
				parseErrors: parseErrRow.count,
				dispatches: dispatchRow.count,
			}
		})
	}

	loadClaudeData(options?: LoadClaudeDataOptions): CachedClaudeData {
		const includeAdditions = options?.includeAdditions ?? true
		const includeCatalogs = options?.includeCatalogs ?? true
		const includePrefixMutations = options?.includePrefixMutations ?? true
		const includeSkillInvocations = options?.includeSkillInvocations ?? true
		const includeCostStates = options?.includeCostStates ?? true
		const includeParseErrors = options?.includeParseErrors ?? true
		const includeTimeline = options?.includeTimeline ?? false
		const provider = options?.provider ?? 'claude'
		const includeEvidence = options?.includeEvidence ?? true
		const includeDispatches = options?.includeDispatches ?? true

		return this.withReadSnapshot((db) => {
			const threadRows = db
				.prepare(`SELECT * FROM thread WHERE provider = '${provider}'`)
				.all() as Record<string, unknown>[]

			const threads: Thread[] = threadRows
				.map((row): Thread => {
					const parentThread = row.parent_thread as ThreadId | null
					const parentToolUseId = row.parent_tool_use_id as string | null
					return {
						id: row.id as ThreadId,
						provider: row.provider as Provider,
						sessionId: row.session_id as string,
						parent:
							parentThread !== null && parentToolUseId !== null
								? { thread: parentThread, toolUseId: parentToolUseId }
								: null,
						agentType: (row.agent_type as string | null) ?? null,
						source: row.source as string,
						startedAt: row.started_at as number,
						file: row.file as string,
						...threadV2Fields(row),
					}
				})
				.sort((a, b) => a.file.localeCompare(b.file))

			const threadIndexById = new Map<ThreadId, number>()
			const sourceIndexByPath = new Map<string, number>()
			for (let i = 0; i < threads.length; i += 1) {
				const t = threads[i]!
				threadIndexById.set(t.id, i)
				sourceIndexByPath.set(t.file, i)
			}

			const requestBuckets: Request[][] = Array.from({ length: threads.length }, () => [])
			const reqRows = db
				.prepare(`
					SELECT r.*
					FROM request r
					JOIN thread t ON t.id = r.thread
					WHERE t.provider = '${provider}'
					ORDER BY r.thread ASC, r.seq ASC
				`)
				.all() as Record<string, unknown>[]

			for (const row of reqRows) {
				const threadId = row.thread as ThreadId
				const bucketIdx = threadIndexById.get(threadId)
				if (bucketIdx === undefined) continue
				const winProvider = row.window_provider as Provider | null
				const win: WindowSample | null =
					winProvider !== null
						? {
								provider: winProvider,
								account: row.window_account as string,
								windowMinutes: row.window_minutes as 300 | 10080,
								at: row.window_at as number,
								usedPercent: row.window_used_percent as number,
								resetsAt: row.window_resets_at as number,
								source: row.window_source as WindowSample['source'],
							}
						: null
				const nonThinking = row.non_thinking_output_chars as number | null
				requestBuckets[bucketIdx]!.push({
					id: row.id as RequestId,
					thread: threadId,
					seq: row.seq as number,
					segment: row.segment as number,
					at: row.at as number,
					model: row.model as ModelId,
					tokens: {
						uncached: row.uncached as number,
						cacheRead: row.cache_read as number,
						cacheWrite5m: row.cache_write_5m as number,
						cacheWrite1h: row.cache_write_1h as number,
						output: row.output as number,
						reasoning: row.reasoning as number,
					},
					usageTrust: row.usage_trust as UsageTrust,
					skill: (row.skill as string | null) ?? null,
					branch: (row.branch as string | null) ?? null,
					cwd: (row.cwd as string | null) ?? null,
					replayOf: (row.replay_of as RequestId | null) ?? null,
					window: win,
					...(nonThinking !== null ? { nonThinkingOutputChars: nonThinking } : {}),
					...requestV2Fields(row),
				})
			}
			const requests: Request[] = []
			for (const bucket of requestBuckets) {
				for (const item of bucket) requests.push(item)
			}

			const additions: Addition[] = []
			if (includeAdditions) {
				const additionBuckets: Addition[][] = Array.from({ length: threads.length }, () => [])
				const addRows = db
					.prepare(`
						SELECT a.*
						FROM addition a
						JOIN thread t ON t.id = a.thread
						WHERE t.provider = '${provider}'
						ORDER BY a.thread ASC, a.ord ASC
					`)
					.all() as Record<string, unknown>[]
				for (const row of addRows) {
					const threadId = row.thread as ThreadId
					const bucketIdx = threadIndexById.get(threadId)
					if (bucketIdx === undefined) continue
					const persisted = (row.persisted as number) === 1
					const pipedRaw = row.piped as number | null
					additionBuckets[bucketIdx]!.push({
						thread: threadId,
						seq: row.seq as number,
						kind: row.kind as AdditionKind,
						name: (row.name as string | null) ?? null,
						key: (row.key as string | null) ?? null,
						toolUseId: (row.tool_use_id as string | null) ?? null,
						chars: row.chars as number,
						callChars: row.call_chars as number,
						image: (row.image as number) === 1,
						persisted,
						...(pipedRaw !== null ? { piped: pipedRaw === 1 } : {}),
						...(persisted ? { persistedBytes: (row.persisted_bytes as number | null) ?? null } : {}),
					})
				}
				for (const bucket of additionBuckets) {
					for (const item of bucket) additions.push(item)
				}
			}

			let catalogs: Catalog[] = []
			let skillCatalogStats: SkillCatalogStats = {
				listingsSeen: 0,
				comparedListings: 0,
				distinctCatalogs: 0,
				parsedEntries: 0,
				expectedNames: 0,
				comparedEntries: 0,
				mismatchedListings: 0,
				mismatchedEntries: 0,
			}
			if (includeCatalogs) {
				const catalogHashes = db
					.prepare(`
						SELECT DISTINCT sc.catalog_hash AS hash
						FROM source_catalog sc
						JOIN source_file sf ON sf.path = sc.source_path
						WHERE sf.provider = '${provider}'
					`)
					.all() as { hash: string }[]

				const entriesByHash = new Map<string, CatalogEntry[]>()
				for (const row of catalogHashes) {
					entriesByHash.set(row.hash, [])
				}

				const entryRows = db
					.prepare(`
						SELECT e.catalog_hash, e.name, e.chars
						FROM catalog_entry e
						WHERE EXISTS (
							SELECT 1
							FROM source_catalog sc
							JOIN source_file sf ON sf.path = sc.source_path
							WHERE sc.catalog_hash = e.catalog_hash AND sf.provider = '${provider}'
						)
						ORDER BY e.catalog_hash ASC, e.entry_idx ASC
					`)
					.all() as { catalog_hash: string; name: string; chars: number }[]

				for (const row of entryRows) {
					const list = entriesByHash.get(row.catalog_hash)
					if (list) {
						list.push({ name: row.name, chars: row.chars })
					}
				}

				catalogs = [...entriesByHash.entries()]
					.map(([hash, entries]): Catalog => ({ hash, entries }))
					.sort((a, b) => a.hash.localeCompare(b.hash))

				const statsRow = db
					.prepare(`
						SELECT
							COALESCE(SUM(listings_seen), 0) AS listings_seen,
							COALESCE(SUM(compared_listings), 0) AS compared_listings,
							COALESCE(SUM(parsed_entries), 0) AS parsed_entries,
							COALESCE(SUM(expected_names), 0) AS expected_names,
							COALESCE(SUM(compared_entries), 0) AS compared_entries,
							COALESCE(SUM(mismatched_listings), 0) AS mismatched_listings,
							COALESCE(SUM(mismatched_entries), 0) AS mismatched_entries
						FROM source_file
						WHERE provider = '${provider}'
					`)
					.get() as Record<string, number>

				skillCatalogStats = {
					listingsSeen: statsRow.listings_seen ?? 0,
					comparedListings: statsRow.compared_listings ?? 0,
					distinctCatalogs: catalogs.length,
					parsedEntries: statsRow.parsed_entries ?? 0,
					expectedNames: statsRow.expected_names ?? 0,
					comparedEntries: statsRow.compared_entries ?? 0,
					mismatchedListings: statsRow.mismatched_listings ?? 0,
					mismatchedEntries: statsRow.mismatched_entries ?? 0,
				}
			}

			const prefixMutations: PrefixMutationEvent[] = []
			if (includePrefixMutations) {
				const pmBuckets: PrefixMutationEvent[][] = Array.from({ length: threads.length }, () => [])
				const pmRows = db
					.prepare(`
						SELECT p.thread, p.seq, p.signal
						FROM prefix_mutation p
						JOIN thread t ON t.id = p.thread
						WHERE t.provider = '${provider}'
						ORDER BY p.thread ASC, p.ord ASC
					`)
					.all() as { thread: ThreadId; seq: number; signal: PrefixMutationSignal }[]
				for (const row of pmRows) {
					const bucketIdx = threadIndexById.get(row.thread)
					if (bucketIdx === undefined) continue
					pmBuckets[bucketIdx]!.push({
						thread: row.thread,
						seq: row.seq,
						signal: row.signal,
					})
				}
				for (const bucket of pmBuckets) {
					for (const item of bucket) prefixMutations.push(item)
				}
			}

			const skillInvocations: SkillInvocation[] = []
			if (includeSkillInvocations) {
				const invBuckets: SkillInvocation[][] = Array.from({ length: threads.length }, () => [])
				const invRows = db
					.prepare(`
						SELECT s.thread, s.seq, s.name, s.tool_use_id, s.via
						FROM skill_invocation s
						JOIN thread t ON t.id = s.thread
						WHERE t.provider = '${provider}'
						ORDER BY s.thread ASC, s.ord ASC
					`)
					.all() as { thread: ThreadId; seq: number; name: string; tool_use_id: string | null; via: SkillVia | null }[]
				for (const row of invRows) {
					const bucketIdx = threadIndexById.get(row.thread)
					if (bucketIdx === undefined) continue
					invBuckets[bucketIdx]!.push({
						thread: row.thread,
						seq: row.seq,
						name: row.name,
						toolUseId: row.tool_use_id,
						...(row.via === null ? {} : { via: row.via }),
					})
				}
				for (const bucket of invBuckets) {
					for (const item of bucket) skillInvocations.push(item)
				}
			}

			const costStates: CostStateObservation[] = []
			if (includeCostStates) {
				const csBuckets: CostStateObservation[][] = Array.from({ length: threads.length }, () => [])
				const csRows = db
					.prepare(`
						SELECT cs.*
						FROM cost_state cs
						JOIN source_file sf ON sf.path = cs.source_path
						WHERE sf.provider = '${provider}'
						ORDER BY cs.source_path ASC, cs.ord ASC
					`)
					.all() as Record<string, unknown>[]
				for (const row of csRows) {
					const bucketIdx = sourceIndexByPath.get(row.source_path as string)
					if (bucketIdx === undefined) continue
					csBuckets[bucketIdx]!.push({
						model: row.model as ModelId,
						at: row.at as number,
						tokens: {
							uncached: row.uncached as number,
							cacheRead: row.cache_read as number,
							cacheWrite5m: row.cache_write_5m as number,
							cacheWrite1h: row.cache_write_1h as number,
							output: row.output as number,
							reasoning: row.reasoning as number,
						},
						costUsd: row.cost_usd as number,
						hasWriteSplit: (row.has_write_split as number) === 1,
						webSearchRequests: row.web_search_requests as number,
					})
				}
				for (const bucket of csBuckets) {
					for (const item of bucket) costStates.push(item)
				}
			}

			const parseErrors: ParseErrorRecord[] = []
			if (includeParseErrors) {
				const peBuckets: ParseErrorRecord[][] = Array.from({ length: threads.length }, () => [])
				const derivedParseErrors: ParseErrorRecord[] = []
				const peRows = db
					.prepare(`
						SELECT sf.provider, pe.source_path, pe.file, pe.line, pe.error_name
						FROM parse_error pe
						JOIN source_file sf ON sf.path = pe.source_path
						WHERE sf.provider IN (${provider === 'claude' ? "'claude', 'orca_worktree'" : `'${provider}'`})
						ORDER BY pe.source_path ASC, pe.ord ASC
					`)
					.all() as {
						provider: SourceProvider
						source_path: string
						file: string
						line: number
						error_name: string
					}[]
				for (const row of peRows) {
					const record: ParseErrorRecord = {
						file: row.file,
						line: row.line,
						errorName: row.error_name,
					}
					if (row.provider === 'claude') {
						const bucketIdx = sourceIndexByPath.get(row.source_path)
						if (bucketIdx === undefined) continue
						peBuckets[bucketIdx]!.push(record)
					} else {
						derivedParseErrors.push(record)
					}
				}
				for (const bucket of peBuckets) {
					for (const item of bucket) parseErrors.push(item)
				}
				for (const item of derivedParseErrors) {
					parseErrors.push(item)
				}
			}

			const evidence: Evidence[] = includeEvidence ? queryDeduplicatedEvidenceFromDb(db) : []

			const dispatches: Dispatch[] = []
			if (includeDispatches) {
				const dispatchRows = db
					.prepare('SELECT * FROM dispatch ORDER BY first_seen ASC, id ASC')
					.all() as Record<string, unknown>[]
				for (const row of dispatchRows) {
					dispatches.push({
						id: row.id as string,
						task: row.task as string,
						run: (row.run as string | null) ?? null,
						status: row.status as string,
						failures: row.failures as number,
						retryOf: (row.retry_of as string | null) ?? null,
						originRef: (row.origin_ref as string | null) ?? null,
						worker: (row.worker as ThreadId | null) ?? null,
						coordinator: (row.coordinator as ThreadId | null) ?? null,
						join: row.join_basis as DispatchJoin,
						firstSeen: row.first_seen as number,
						lastSeen: row.last_seen as number,
					})
				}
			}

			return {
				threads,
				requests,
				additions,
				catalogs,
				skillInvocations,
				skillCatalogStats,
				prefixMutations,
				evidence,
				dispatches,
				costStates,
				timeline: includeTimeline ? readTimelineFacts(db, provider) : EMPTY_TIMELINE,
				parseErrors,
			}
		})
	}

	/** P7. One row per Codex thread. */
	loadCodexThreads(): readonly CodexThreadFacts[] {
		return this.withReadSnapshot((db) => {
			const rows = db.prepare('SELECT * FROM codex_thread ORDER BY thread ASC').all() as Record<string, unknown>[]
			return rows.map(
				(row): CodexThreadFacts => ({
					thread: row.thread as ThreadId,
					originator: (row.originator as string | null) ?? null,
					source: (row.source as string | null) ?? null,
					threadSource: (row.thread_source as string | null) ?? null,
					parentSessionId: (row.parent_session_id as string | null) ?? null,
					oneShot: (row.one_shot as number) === 1,
					planType: (row.plan_type as string | null) ?? null,
					cwd: (row.cwd as string | null) ?? null,
					branch: (row.branch as string | null) ?? null,
					endedAt: row.ended_at as number,
					firstUserChars: row.first_user_chars as number,
					firstUserClass: (row.first_user_class as CodexThreadFacts['firstUserClass']) ?? null,
					orcaSessionId: (row.orca_session_id as string | null) ?? null,
					taskIds: JSON.parse(row.task_ids as string) as string[],
					dispatchIds: JSON.parse(row.dispatch_ids as string) as string[],
				}),
			)
		})
	}

	/** P8. The Antigravity corpus: threads, requests, timeline facts, and the side facts of each transcript. */
	loadAntigravityData(options?: { readonly includeTimeline?: boolean }): AntigravityCorpus {
		return this.withReadSnapshot((db) => {
			const threads = (
				db.prepare("SELECT * FROM thread WHERE provider = 'gemini' ORDER BY file ASC").all() as Record<string, unknown>[]
			).map(
				(row): Thread => ({
					id: row.id as ThreadId,
					provider: row.provider as Provider,
					sessionId: row.session_id as string,
					parent: null,
					agentType: (row.agent_type as string | null) ?? null,
					source: row.source as string,
					startedAt: row.started_at as number,
					file: row.file as string,
					...threadV2Fields(row),
				}),
			)
			const requests = (
				db
					.prepare(
						`SELECT r.* FROM request r JOIN thread t ON t.id = r.thread
						WHERE t.provider = 'gemini' ORDER BY r.thread ASC, r.seq ASC`,
					)
					.all() as Record<string, unknown>[]
			).map(
				(row): Request => ({
					id: row.id as RequestId,
					thread: row.thread as ThreadId,
					seq: row.seq as number,
					segment: row.segment as number,
					at: row.at as number,
					model: row.model as ModelId,
					tokens: {
						uncached: row.uncached as number,
						cacheRead: row.cache_read as number,
						cacheWrite5m: row.cache_write_5m as number,
						cacheWrite1h: row.cache_write_1h as number,
						output: row.output as number,
						reasoning: row.reasoning as number,
					},
					usageTrust: row.usage_trust as UsageTrust,
					skill: (row.skill as string | null) ?? null,
					branch: (row.branch as string | null) ?? null,
					cwd: (row.cwd as string | null) ?? null,
					replayOf: null,
					window: null,
					...requestV2Fields(row),
				}),
			)
			return {
				threads,
				requests,
				timeline: options?.includeTimeline === false ? EMPTY_TIMELINE : readTimelineFacts(db, 'gemini'),
				...readAntigravityFacts(db),
			}
		})
	}

	loadDispatches(): readonly Dispatch[] {
		return this.withReadSnapshot((db) => {
			const rows = db
				.prepare('SELECT * FROM dispatch ORDER BY first_seen ASC, id ASC')
				.all() as Record<string, unknown>[]
			return rows.map((row): Dispatch => ({
				id: row.id as string,
				task: row.task as string,
				run: (row.run as string | null) ?? null,
				status: row.status as string,
				failures: row.failures as number,
				retryOf: (row.retry_of as string | null) ?? null,
				originRef: (row.origin_ref as string | null) ?? null,
				worker: (row.worker as ThreadId | null) ?? null,
				coordinator: (row.coordinator as ThreadId | null) ?? null,
				join: row.join_basis as DispatchJoin,
				firstSeen: row.first_seen as number,
				lastSeen: row.last_seen as number,
			}))
		})
	}

	loadEvidence(): readonly Evidence[] {
		return this.withReadSnapshot((db) => queryDeduplicatedEvidenceFromDb(db))
	}

	/** Usage-limit rejections of one provider's threads that carry a reset time. */
	loadQuotaRejections(provider: Provider): readonly { readonly at: number; readonly resetsAt: number }[] {
		return this.withReadSnapshot((db) => {
			const rows = db
				.prepare(
					"SELECT at, resets_at_ms FROM error_event WHERE kind = 'quota_rejected' AND resets_at_ms IS NOT NULL AND thread IN (SELECT id FROM thread WHERE provider = ?) ORDER BY at ASC",
				)
				.all(provider) as Record<string, unknown>[]
			return rows.map((row) => ({ at: row.at as number, resetsAt: row.resets_at_ms as number }))
		})
	}

	loadWindowSamples(): readonly WindowSample[] {
		return this.withReadSnapshot((db) => {
			const rows = db
				.prepare(
					'SELECT provider, account, window_minutes, at, used_percent, resets_at, source, limit_id, plan_type, credits_json FROM window_sample ORDER BY at ASC',
				)
				.all() as Record<string, unknown>[]
			return rows.map((row): WindowSample => ({
				provider: row.provider as Provider,
				account: row.account as string,
				windowMinutes: row.window_minutes as 300 | 10080,
				at: row.at as number,
				usedPercent: row.used_percent as number,
				resetsAt: row.resets_at as number,
				source: row.source as WindowSample['source'],
				...optionalText('limitId', row.limit_id),
				...optionalText('planType', row.plan_type),
				...optionalText('creditsJson', row.credits_json),
			}))
		})
	}

	loadPullRequests(): readonly PullRequest[] {
		return this.withReadSnapshot((db) => loadPullRequests(db))
	}

	getPullRequestCursors(repo: string): Map<number, CachedPrCursor> {
		return this.withReadSnapshot((db) => loadPullRequestCursors(db, repo))
	}

	getPullRequestStats(): PullRequestStats {
		return this.withReadSnapshot((db) => pullRequestStats(db))
	}

	/** `signal` stops the wait for the lock; once held, `fn` decides when to stop. */
	async withWriteLock<T>(
		fn: (writer: CacheBatchWriter) => Promise<T> | T,
		options?: { readonly signal?: AbortSignal },
	): Promise<T> {
		ensureLedgerHomeDir(this.ledgerHome)
		const lockPath = join(this.ledgerHome, CACHE_LOCK_FILENAME)
		const lock = await acquireLock(lockPath, this.lockTimeoutMs, this.staleLockMs, options?.signal)
		try {
			await verifyLockOwnership(lock)
			const state = this.inspect()
			if (state.kind === 'missing') {
				throw new CacheSchemaMismatchError(null, CACHE_SCHEMA_VERSION)
			}
			if (state.kind === 'schema_mismatch') {
				throw new CacheSchemaMismatchError(state.foundVersion, state.expectedVersion)
			}
			const db = this.db!
			try {
				ensureWalJournalMode(db, this.dbPath)
				enforceDbSidecarModes(this.dbPath)
				const writer = createBatchWriter(db, () => {
					this.writeGeneration += 1
				})
				const result = await fn(writer)
				enforceDbSidecarModes(this.dbPath)
				return result
			} catch (error) {
				if (isSchemaOrCorruptionError(error)) {
					this.close()
					throw new CacheSchemaMismatchError(null, CACHE_SCHEMA_VERSION)
				}
				throw error
			}
		} finally {
			await releaseLock(lock)
		}
	}

	/** Without `replaceNewer` (an explicit --rebuild), a cache at a newer schema than this code stays as it is. */
	private assertNotNewer(replaceNewer: boolean): void {
		if (replaceNewer || !existsSync(this.dbPath)) return
		const db = new DatabaseSync(this.dbPath, { readOnly: true })
		try {
			db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)
			const version = readSchemaVersionFromDb(db)
			if (version !== null && version > CACHE_SCHEMA_VERSION) throw new CacheSchemaNewerError(version, CACHE_SCHEMA_VERSION)
		} finally {
			db.close()
		}
	}

	async rebuildWith(
		populate: (writer: CacheBatchWriter) => Promise<void> | void,
		options?: { readonly signal?: AbortSignal; readonly replaceNewer?: boolean },
	): Promise<void> {
		ensureLedgerHomeDir(this.ledgerHome)
		// Checked before the build to skip the work, and again under the lock because another process may publish meanwhile.
		this.assertNotNewer(options?.replaceNewer === true)
		const nonce = randomBytes(6).toString('hex')
		const tmpPath = join(this.ledgerHome, `${CACHE_TMP_PREFIX}${process.pid}.${nonce}`)
		let tmpDb: DatabaseSync | null = null
		let swapped = false

		try {
			precreatePrivateFile(tmpPath)
			tmpDb = new DatabaseSync(tmpPath)
			tmpDb.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)
			tmpDb.exec('PRAGMA foreign_keys = ON')
			// Build in DELETE mode so the temp DB is a single self-contained file with no WAL sidecar.
			tmpDb.exec('PRAGMA journal_mode = DELETE')
			tmpDb.exec('PRAGMA synchronous = OFF')
			tmpDb.exec(CACHE_SCHEMA_DDL_FULL)
			tmpDb
				.prepare('INSERT INTO schema_version (id, version, updated_at) VALUES (1, ?, ?)')
				.run(CACHE_SCHEMA_VERSION, Date.now())

			const writer = createBatchWriter(tmpDb)
			await populate(writer)
			if (options?.signal?.aborted) {
				const abortError = new Error('Cache rebuild aborted')
				abortError.name = 'AbortError'
				throw abortError
			}
			writer.pruneOrphanCatalogs()

			tmpDb.close()
			tmpDb = null
			enforcePrivateFileMode(tmpPath)
			fsyncPath(tmpPath)

			const lockPath = join(this.ledgerHome, CACHE_LOCK_FILENAME)
			const lock = await acquireLock(lockPath, this.lockTimeoutMs, this.staleLockMs, options?.signal)
			try {
				await verifyLockOwnership(lock)
				this.assertNotNewer(options?.replaceNewer === true)
				if (options?.signal?.aborted) {
					const abortError = new Error('Cache rebuild aborted')
					abortError.name = 'AbortError'
					throw abortError
				}
				this.close()
				// A rebuild cannot refill PR facts offline, so carry them over under the lock, before the swap.
				carryOverPullRequests(this.dbPath, tmpPath)
				fsyncPath(tmpPath)
				// Publish tmpPath (built in DELETE mode) atomically BEFORE touching any WAL/SHM sidecars.
				// If renameSync fails or the process stops before rename, the live DB and its WAL stay intact.
				// Once renamed, the new inode has DELETE journal mode, so SQLite ignores any leftover sidecars
				// from the old inode until ensureWalJournalMode removes them and enables WAL on the new inode.
				renameSync(tmpPath, this.dbPath)
				swapped = true
				unlinkIfExists(`${this.dbPath}-wal`)
				unlinkIfExists(`${this.dbPath}-shm`)
				fsyncPath(this.ledgerHome)

				const reopened = this.openExistingVerified()
				if (reopened.kind !== 'ready' || this.db === null) {
					throw new CacheSchemaMismatchError(null, CACHE_SCHEMA_VERSION)
				}
				ensureWalJournalMode(this.db, this.dbPath)
				enforceDbSidecarModes(this.dbPath)
				this.writeGeneration += 1
				sweepStaleTempFiles(this.ledgerHome)
			} finally {
				await releaseLock(lock)
			}
		} finally {
			if (tmpDb !== null) {
				try {
					tmpDb.close()
				} catch {
					// Ignore close error during cleanup.
				}
			}
			if (!swapped) {
				unlinkIfExists(tmpPath)
				unlinkIfExists(`${tmpPath}-journal`)
				unlinkIfExists(`${tmpPath}-wal`)
				unlinkIfExists(`${tmpPath}-shm`)
			}
		}
	}
}
