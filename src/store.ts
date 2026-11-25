import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
	JOURNAL_ENVELOPE_KEYS,
	JOURNAL_PAYLOAD_KEYS,
	PROVIDER_SESSION_KEYS,
	type Dispatch,
	type OrcaJournalEntry,
	type OrcaJournalKind,
	type OrcaJournalPayload,
	type ParseErrorRecord,
	type ProviderSessionRef,
	type ThreadId,
} from './domain.ts'

export interface JournalOptions {
	readonly ledgerHome?: string
	readonly nowMs?: number
	readonly lockTimeoutMs?: number
	readonly staleLockMs?: number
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
const DEFAULT_STALE_LOCK_MS = 30_000
const JOURNAL_FILE_PATTERN = /^orca-\d{4}-\d{2}\.ndjson$/
const LOCK_FILENAME = '.orca.lock'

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
	return typeof value === 'string' && value in JOURNAL_PAYLOAD_KEYS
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

function parseJournalPayload(record: Record<string, unknown>, kind: OrcaJournalKind, id: string): OrcaJournalPayload | null {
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
	const seen = new Set<string>()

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

			const dedupeKey = `${entry.kind}\0${entry.id}\0${entry.hash}`
			if (seen.has(dedupeKey)) continue
			seen.add(dedupeKey)
			entries.push(entry)
		}
	}

	return { entries, parseErrors }
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => {
		const timer = setTimeout(resolveSleep, ms)
		timer.unref?.()
	})
}

async function tryRemoveStaleLock(lockPath: string, staleLockMs: number): Promise<boolean> {
	try {
		const info = await stat(lockPath)
		if (Date.now() - info.mtimeMs < staleLockMs) {
			return false
		}
		await unlink(lockPath)
		return true
	} catch {
		return false
	}
}

async function acquireLock(
	lockPath: string,
	timeoutMs: number,
	staleLockMs: number,
): Promise<string> {
	const token = `${process.pid}:${Date.now()}:${randomBytes(8).toString('hex')}`
	const deadline = Date.now() + timeoutMs

	while (true) {
		try {
			const handle = await open(lockPath, 'wx')
			try {
				await handle.writeFile(token, 'utf8')
			} finally {
				await handle.close()
			}
			return token
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code !== 'EEXIST') {
				throw error
			}

			const cleared = await tryRemoveStaleLock(lockPath, staleLockMs)
			if (cleared) continue

			if (Date.now() >= deadline) {
				const timeoutError = new Error('JournalLockTimeoutError')
				timeoutError.name = 'JournalLockTimeoutError'
				throw timeoutError
			}

			await sleep(10 + Math.floor(Math.random() * 15))
		}
	}
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
	try {
		const current = await readFile(lockPath, 'utf8')
		if (current === token) {
			await unlink(lockPath)
		}
	} catch {
		// Lock was already removed or expired.
	}
}

export async function appendOrcaJournal(
	records: readonly OrcaJournalPayload[],
	options?: JournalOptions,
): Promise<JournalWriteResult> {
	const ledgerHome = resolveLedgerHome(options)
	const journalDir = join(ledgerHome, 'journal')
	const nowMs = options?.nowMs ?? Date.now()
	const lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
	const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS
	const fileName = journalFileNameForTimestamp(nowMs)
	const targetPath = join(journalDir, fileName)
	const lockPath = join(journalDir, LOCK_FILENAME)

	await mkdir(journalDir, { recursive: true })
	const token = await acquireLock(lockPath, lockTimeoutMs, staleLockMs)

	try {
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
			await appendFile(targetPath, `${linesToAppend.join('\n')}\n`, 'utf8')
		}

		return {
			journalFile: fileName,
			appended: linesToAppend.length,
			unchanged,
			totalSeen: records.length,
		}
	} finally {
		await releaseLock(lockPath, token)
	}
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
		const coordinatorRef = entry.coordinator_session ?? entry.creator_session

		byId.set(entry.id, {
			id: entry.id,
			task: entry.task_id,
			run: entry.run_id,
			status: entry.status,
			failures: entry.failure_count,
			retryOf: entry.retry_of_dispatch_id,
			originRef: entry.origin_ref,
			worker: sessionRefToThreadId(entry.worker_session),
			coordinator: sessionRefToThreadId(coordinatorRef),
			join: 'exact',
			firstSeen,
			lastSeen,
		})
	}

	return [...byId.values()]
}
