import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { orcaUserDataDir } from './platform-paths.ts'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
	BotWorkJournalPayload,
	Dispatch,
	DispatchJournalPayload,
	Evidence,
	ItemLinkJournalPayload,
	OrcaJournalPayload,
	ParseErrorRecord,
	ProviderSessionRef,
	Request,
	RunJournalPayload,
	TaskJournalPayload,
	Thread,
	ThreadId,
	WorkRef,
} from '../domain.ts'
import {
	normalizeItemRef,
	normalizeLinearIssueRef,
	normalizeOriginRef,
	normalizePrRefString,
	normalizeRepoSlug,
} from '../engine/work.ts'
import { matchesWorkspacePath, normalizePathPrefix } from '../engine/workspace.ts'

export interface OrcaAdapterOptions {
	readonly orcaDir?: string
}

export interface OrcaSnapshotStats {
	readonly dispatches: number
	readonly dispatchesJoined: number
	readonly tasks: number
	readonly runs: number
	readonly runsJoined: number
	readonly itemLinks: number
	readonly botWork: number
	readonly parseErrors: number
}

export interface OrcaSnapshot {
	readonly records: readonly OrcaJournalPayload[]
	readonly parseErrors: readonly ParseErrorRecord[]
	readonly stats: OrcaSnapshotStats
}

const ORCHESTRATION_DB = 'orchestration.db'
const SESSION_DOMAIN_DB = 'agent-session-domain.db'
const BOT_WORK_DB = 'bot-work.sqlite'
const BOT_ITEMS_DB = 'bot-items.sqlite'
const ORCA_SESSION_PREFIX = 'orca_session_id:'

const DISPATCH_ALLOWLIST = [
	'id',
	'task_id',
	'run_id',
	'status',
	'failure_count',
	'retry_of_dispatch_id',
	'creator_dispatch_id',
	'follow_up_of_dispatch_id',
	'origin_ref',
	'assignee_orca_session_id',
	'creator_orca_session_id',
	'depth',
	'created_at',
	'dispatched_at',
	'completed_at',
	'last_heartbeat_at',
] as const

const TASK_ALLOWLIST = ['id', 'parent_id', 'run_id', 'status', 'created_at', 'completed_at'] as const

const RUN_ALLOWLIST = ['id', 'coordinator_orca_session_id', 'created_at', 'updated_at'] as const

const ITEM_LINK_ALLOWLIST = ['item_uid', 'kind', 'ref'] as const

const BOT_WORK_ALLOWLIST = ['id', 'bot_id', 'task_id', 'dispatch_id', 'created_at', 'closed_at'] as const

type SqlRow = Record<string, unknown>

function resolveOrcaDirInfo(
	options?: OrcaAdapterOptions,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
): { readonly dir: string; readonly explicit: boolean } {
	if (options?.orcaDir !== undefined) {
		const trimmed = options.orcaDir.trim()
		if (trimmed.length === 0) {
			const error = new Error('Configured Orca directory is empty')
			error.name = 'OrcaDirNotFoundError'
			throw error
		}
		return { dir: resolve(trimmed), explicit: true }
	}
	if (env.AGENT_LEDGER_ORCA_DIR !== undefined) {
		const trimmed = env.AGENT_LEDGER_ORCA_DIR.trim()
		if (trimmed.length === 0) {
			const error = new Error('Configured Orca directory is empty')
			error.name = 'OrcaDirNotFoundError'
			throw error
		}
		return { dir: resolve(trimmed), explicit: true }
	}
	return { dir: orcaUserDataDir({ platform, home, env }), explicit: false }
}

export function resolveOrcaDir(
	options?: OrcaAdapterOptions,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
): string {
	return resolveOrcaDirInfo(options, env, platform, home).dir
}

export function openOrcaDatabaseReadOnly(dbPath: string): DatabaseSync {
	const db = new DatabaseSync(dbPath, { readOnly: true })
	db.exec('PRAGMA busy_timeout = 5000')
	return db
}

function toErrorName(error: unknown): string {
	if (error instanceof Error && error.name.length > 0) {
		return error.name
	}
	return 'Error'
}

function asString(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null
}

function asNumber(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asTimestamp(value: unknown): number | string | null {
	if (typeof value === 'number' && Number.isFinite(value)) return value
	if (typeof value === 'string' && value.length > 0) return value
	return null
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
	const row = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(tableName) as SqlRow | undefined
	return row?.name === tableName
}

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
	const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as SqlRow[]
	const columns = new Set<string>()
	for (const row of rows) {
		if (typeof row.name === 'string') {
			columns.add(row.name)
		}
	}
	return columns
}

function selectAllowlistedRows(
	db: DatabaseSync,
	tableName: string,
	allowlist: readonly string[],
): SqlRow[] {
	if (!tableExists(db, tableName)) return []
	const existing = getTableColumns(db, tableName)
	const selected = allowlist.filter((col) => existing.has(col))
	if (selected.length === 0) return []
	const projection = selected.map((col) => `"${col}"`).join(', ')
	return db.prepare(`SELECT ${projection} FROM "${tableName}"`).all() as SqlRow[]
}

function makeItemLinkId(itemUid: string | null, linkKind: string, ref: string): string {
	const digest = createHash('sha256')
		.update(JSON.stringify([itemUid, linkKind, ref]))
		.digest('hex')
		.slice(0, 24)
	return `item_link_${digest}`
}

function extractProviderSession(parsed: unknown): ProviderSessionRef | null {
	if (typeof parsed !== 'object' || parsed === null || !('providerHandleChain' in parsed)) {
		return null
	}
	const chain = (parsed as { providerHandleChain?: unknown }).providerHandleChain
	if (!Array.isArray(chain)) return null

	// Walk from the tail so the latest adopted handle wins, matching Orca's generated column.
	for (let i = chain.length - 1; i >= 0; i -= 1) {
		const entry = chain[i]
		if (typeof entry !== 'object' || entry === null || !('handle' in entry)) continue
		const handle = (entry as { handle?: unknown }).handle
		if (typeof handle !== 'object' || handle === null) continue

		const record = handle as Record<string, unknown>
		const provider = asString(record.provider)
		const sessionId = asString(record.sessionId)
		const threadId = asString(record.threadId)
		if (provider && (sessionId || threadId)) {
			return { provider, sessionId, threadId }
		}
	}

	return null
}

function readProviderSessionMap(
	dbPath: string,
	parseErrors: ParseErrorRecord[],
): Map<string, ProviderSessionRef> {
	const map = new Map<string, ProviderSessionRef>()
	if (!existsSync(dbPath)) return map

	let db: DatabaseSync | undefined
	try {
		db = openOrcaDatabaseReadOnly(dbPath)
		if (!tableExists(db, 'agent_session_records')) return map
		const rows = db
			.prepare('SELECT "session_id", "record_json" FROM "agent_session_records"')
			.all() as SqlRow[]

		for (let i = 0; i < rows.length; i += 1) {
			const row = rows[i]
			const sessionId = asString(row?.session_id)
			const rawJson = row?.record_json
			if (!sessionId || typeof rawJson !== 'string') continue

			try {
				const parsed: unknown = JSON.parse(rawJson)
				const ref = extractProviderSession(parsed)
				if (ref) {
					map.set(sessionId, ref)
				}
			} catch (error) {
				parseErrors.push({
					file: SESSION_DOMAIN_DB,
					line: i + 1,
					errorName: toErrorName(error),
				})
			}
		}
	} finally {
		db?.close()
	}

	return map
}

function lookupProviderSession(
	sessionMap: ReadonlyMap<string, ProviderSessionRef>,
	orcaSessionId: string | null,
): ProviderSessionRef | null {
	if (!orcaSessionId) return null
	const exact = sessionMap.get(orcaSessionId)
	if (exact) return exact
	if (orcaSessionId.startsWith(ORCA_SESSION_PREFIX)) {
		return sessionMap.get(orcaSessionId.slice(ORCA_SESSION_PREFIX.length)) ?? null
	}
	return null
}

function readOrchestrationDb(
	dbPath: string,
	sessionMap: ReadonlyMap<string, ProviderSessionRef>,
): {
	runs: RunJournalPayload[]
	dispatches: DispatchJournalPayload[]
	tasks: TaskJournalPayload[]
} {
	const runs: RunJournalPayload[] = []
	const dispatches: DispatchJournalPayload[] = []
	const tasks: TaskJournalPayload[] = []
	if (!existsSync(dbPath)) {
		return { runs, dispatches, tasks }
	}

	let db: DatabaseSync | undefined
	try {
		db = openOrcaDatabaseReadOnly(dbPath)

		const runCoordinatorById = new Map<string, string | null>()
		for (const row of selectAllowlistedRows(db, 'runs', RUN_ALLOWLIST)) {
			const id = asString(row.id)
			const createdAt = asString(row.created_at)
			if (!id || !createdAt) continue

			const coordinatorSessionId = asString(row.coordinator_orca_session_id)
			runCoordinatorById.set(id, coordinatorSessionId)

			runs.push({
				kind: 'run',
				id,
				coordinator_orca_session_id: coordinatorSessionId,
				coordinator_session: lookupProviderSession(sessionMap, coordinatorSessionId),
				created_at: createdAt,
				updated_at: asString(row.updated_at),
			})
		}

		for (const row of selectAllowlistedRows(db, 'dispatch_contexts', DISPATCH_ALLOWLIST)) {
			const id = asString(row.id)
			const taskId = asString(row.task_id)
			const status = asString(row.status)
			const createdAt = asString(row.created_at)
			if (!id || !taskId || !status || !createdAt) continue

			const runId = asString(row.run_id)
			const assigneeSessionId = asString(row.assignee_orca_session_id)
			const creatorSessionId = asString(row.creator_orca_session_id)
			const coordinatorSessionId = runId ? (runCoordinatorById.get(runId) ?? null) : null

			dispatches.push({
				kind: 'dispatch',
				id,
				task_id: taskId,
				run_id: runId,
				status,
				failure_count: asNumber(row.failure_count, 0),
				retry_of_dispatch_id: asString(row.retry_of_dispatch_id),
				creator_dispatch_id: asString(row.creator_dispatch_id),
				follow_up_of_dispatch_id: asString(row.follow_up_of_dispatch_id),
				origin_ref: asString(row.origin_ref),
				assignee_orca_session_id: assigneeSessionId,
				creator_orca_session_id: creatorSessionId,
				coordinator_orca_session_id: coordinatorSessionId,
				depth: asNumber(row.depth, 1),
				created_at: createdAt,
				dispatched_at: asString(row.dispatched_at),
				completed_at: asString(row.completed_at),
				last_heartbeat_at: asString(row.last_heartbeat_at),
				worker_session: lookupProviderSession(sessionMap, assigneeSessionId),
				creator_session: lookupProviderSession(sessionMap, creatorSessionId),
				coordinator_session: lookupProviderSession(sessionMap, coordinatorSessionId),
			})
		}

		for (const row of selectAllowlistedRows(db, 'tasks', TASK_ALLOWLIST)) {
			const id = asString(row.id)
			const status = asString(row.status)
			const createdAt = asString(row.created_at)
			if (!id || !status || !createdAt) continue

			tasks.push({
				kind: 'task',
				id,
				parent_id: asString(row.parent_id),
				run_id: asString(row.run_id),
				status,
				created_at: createdAt,
				completed_at: asString(row.completed_at),
			})
		}
	} finally {
		db?.close()
	}

	return { runs, dispatches, tasks }
}

function readBotDb(dbPath: string): {
	itemLinks: ItemLinkJournalPayload[]
	botWork: BotWorkJournalPayload[]
} {
	const itemLinks: ItemLinkJournalPayload[] = []
	const botWork: BotWorkJournalPayload[] = []
	if (!existsSync(dbPath)) {
		return { itemLinks, botWork }
	}

	let db: DatabaseSync | undefined
	try {
		db = openOrcaDatabaseReadOnly(dbPath)

		for (const row of selectAllowlistedRows(db, 'item_links', ITEM_LINK_ALLOWLIST)) {
			const linkKind = asString(row.kind)
			const ref = asString(row.ref)
			if (!linkKind || !ref) continue

			const itemUid = asString(row.item_uid)
			itemLinks.push({
				kind: 'item_link',
				id: makeItemLinkId(itemUid, linkKind, ref),
				item_uid: itemUid,
				link_kind: linkKind,
				ref,
			})
		}

		for (const row of selectAllowlistedRows(db, 'bot_work', BOT_WORK_ALLOWLIST)) {
			const id = asString(row.id)
			const botId = asString(row.bot_id)
			const taskId = asString(row.task_id)
			const dispatchId = asString(row.dispatch_id)
			const createdAt = asTimestamp(row.created_at)
			if (!id || !botId || !taskId || !dispatchId || createdAt === null) continue

			botWork.push({
				kind: 'bot_work',
				id,
				bot_id: botId,
				task_id: taskId,
				dispatch_id: dispatchId,
				created_at: createdAt,
				closed_at: asTimestamp(row.closed_at),
			})
		}
	} finally {
		db?.close()
	}

	return { itemLinks, botWork }
}

export function readOrcaSnapshot(options?: OrcaAdapterOptions): OrcaSnapshot {
	const { dir: orcaDir, explicit } = resolveOrcaDirInfo(options)
	if (explicit) {
		if (!existsSync(orcaDir) || !statSync(orcaDir).isDirectory()) {
			const error = new Error('Configured Orca directory does not exist')
			error.name = 'OrcaDirNotFoundError'
			throw error
		}
	}

	const parseErrors: ParseErrorRecord[] = []
	const sessionMap = readProviderSessionMap(join(orcaDir, SESSION_DOMAIN_DB), parseErrors)
	const { runs, dispatches, tasks } = readOrchestrationDb(
		join(orcaDir, ORCHESTRATION_DB),
		sessionMap,
	)

	const botItems = readBotDb(join(orcaDir, BOT_ITEMS_DB))
	const botWorkDb = readBotDb(join(orcaDir, BOT_WORK_DB))

	const seenItemLinks = new Set<string>()
	const itemLinks: ItemLinkJournalPayload[] = []
	for (const link of [...botItems.itemLinks, ...botWorkDb.itemLinks]) {
		if (seenItemLinks.has(link.id)) continue
		seenItemLinks.add(link.id)
		itemLinks.push(link)
	}

	const botWork = [...botWorkDb.botWork, ...botItems.botWork]
	const records: OrcaJournalPayload[] = [
		...runs,
		...tasks,
		...dispatches,
		...itemLinks,
		...botWork,
	]

	let dispatchesJoined = 0
	for (const dispatch of dispatches) {
		if (dispatch.worker_session !== null) {
			dispatchesJoined += 1
		}
	}

	let runsJoined = 0
	for (const run of runs) {
		if (run.coordinator_session !== null) {
			runsJoined += 1
		}
	}

	return {
		records,
		parseErrors,
		stats: {
			dispatches: dispatches.length,
			dispatchesJoined,
			tasks: tasks.length,
			runs: runs.length,
			runsJoined,
			itemLinks: itemLinks.length,
			botWork: botWork.length,
			parseErrors: parseErrors.length,
		},
	}
}

const ORCA_WORKTREE_DATA_REL_PATH = join('profiles', 'local-default', 'orca-data.json')

export interface WorktreeMetaLink {
	readonly path: string
	readonly ref: WorkRef
}

export type OrcaWorktreeMetaStat =
	| {
			readonly kind: 'exists'
			readonly fullPath: string
			readonly size: number
			readonly mtimeMs: number
	  }
	| {
			readonly kind: 'missing'
			readonly fullPath: string
	  }
	| {
			readonly kind: 'error'
			readonly fullPath: string
			readonly errorName: string
	  }

export type OrcaWorktreeMetaResult =
	| {
			readonly kind: 'ok'
			readonly links: readonly WorktreeMetaLink[]
			readonly parseErrors: readonly ParseErrorRecord[]
	  }
	| {
			readonly kind: 'missing'
			readonly links: readonly []
			readonly parseErrors: readonly []
	  }
	| {
			readonly kind: 'error'
			readonly links: readonly []
			readonly parseErrors: readonly ParseErrorRecord[]
	  }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractRepoSlugFromRemoteIdentity(identity: unknown): string | null {
	if (!isPlainRecord(identity)) return null
	const canonicalKey = asString(identity.canonicalKey)
	if (canonicalKey) {
		const slug = normalizeRepoSlug(canonicalKey)
		if (slug) return slug
	}
	const remoteUrl = asString(identity.remoteUrl)
	if (remoteUrl) {
		const cleaned = remoteUrl.replace(/^[a-z]+:\/\/[^/]+\//i, '').replace(/^[^@]+@[^:]+:/, '')
		const slug = normalizeRepoSlug(cleaned)
		if (slug) return slug
	}
	return null
}

function extractWorktreePathFromKey(rawKey: string): { readonly projectId: string | null; readonly path: string | null } {
	const sepIdx = rawKey.indexOf('::')
	const projectId = sepIdx > 0 ? rawKey.slice(0, sepIdx) : null
	const rawPath = sepIdx >= 0 ? rawKey.slice(sepIdx + 2) : rawKey
	const normalized = normalizePathPrefix(rawPath)
	if (normalized.length === 0) {
		return { projectId, path: null }
	}
	if (!normalized.startsWith('/') && !/^[A-Za-z]:\//.test(normalized)) {
		return { projectId, path: null }
	}
	return { projectId, path: normalized }
}

export function statOrcaWorktreeMeta(
	options?: OrcaAdapterOptions,
	env: NodeJS.ProcessEnv = process.env,
): OrcaWorktreeMetaStat {
	const orcaDir = resolveOrcaDir(options, env)
	const fullPath = join(orcaDir, ORCA_WORKTREE_DATA_REL_PATH)
	try {
		const info = statSync(fullPath)
		if (!info.isFile()) {
			return { kind: 'missing', fullPath }
		}
		return { kind: 'exists', fullPath, size: info.size, mtimeMs: info.mtimeMs }
	} catch (error) {
		const code =
			typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
				? error.code
				: null
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return { kind: 'missing', fullPath }
		}
		return {
			kind: 'error',
			fullPath,
			errorName: toErrorName(error),
		}
	}
}

export function readOrcaWorktreeMeta(
	options?: OrcaAdapterOptions,
	env: NodeJS.ProcessEnv = process.env,
): OrcaWorktreeMetaResult {
	const info = statOrcaWorktreeMeta(options, env)
	if (info.kind === 'missing') {
		return { kind: 'missing', links: [], parseErrors: [] }
	}
	if (info.kind === 'error') {
		return {
			kind: 'error',
			links: [],
			parseErrors: [
				{
					file: 'profiles/local-default/orca-data.json',
					line: 1,
					errorName: info.errorName,
				},
			],
		}
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(info.fullPath, 'utf8'))
	} catch (error) {
		const code =
			typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
				? error.code
				: null
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return { kind: 'missing', links: [], parseErrors: [] }
		}
		return {
			kind: 'error',
			links: [],
			parseErrors: [
				{
					file: 'profiles/local-default/orca-data.json',
					line: 1,
					errorName: toErrorName(error),
				},
			],
		}
	}

	if (!isPlainRecord(parsed)) {
		return { kind: 'ok', links: [], parseErrors: [] }
	}

	const repoSlugByProjectId = new Map<string, string>()
	if (Array.isArray(parsed.projects)) {
		for (const item of parsed.projects) {
			if (!isPlainRecord(item)) continue
			const id = asString(item.id)
			const slug = extractRepoSlugFromRemoteIdentity(item.gitRemoteIdentity)
			if (id && slug) {
				repoSlugByProjectId.set(id, slug)
			}
		}
	}
	if (Array.isArray(parsed.repos)) {
		for (const item of parsed.repos) {
			if (!isPlainRecord(item)) continue
			const id = asString(item.id)
			const slug = extractRepoSlugFromRemoteIdentity(item.gitRemoteIdentity)
			if (id && slug && !repoSlugByProjectId.has(id)) {
				repoSlugByProjectId.set(id, slug)
			}
		}
	}

	const rawWorktreeMeta = parsed.worktreeMeta
	if (!isPlainRecord(rawWorktreeMeta)) {
		return { kind: 'ok', links: [], parseErrors: [] }
	}

	const linksByPath = new Map<string, WorkRef>()
	for (const [rawKey, rawValue] of Object.entries(rawWorktreeMeta)) {
		if (!isPlainRecord(rawValue)) continue
		const hostId = asString(rawValue.hostId)
		if (hostId !== null && hostId !== 'local') continue

		const { projectId: keyProjectId, path } = extractWorktreePathFromKey(rawKey)
		if (!path) continue

		const projectId = asString(rawValue.projectId) ?? keyProjectId
		const repoSlug = projectId ? (repoSlugByProjectId.get(projectId) ?? null) : null

		const linearRef = normalizeLinearIssueRef(asString(rawValue.linkedLinearIssue))
		const prRaw =
			typeof rawValue.linkedPR === 'number' || typeof rawValue.linkedPR === 'string'
				? rawValue.linkedPR
				: null
		const prRef = normalizePrRefString(prRaw, repoSlug)

		// Prefer linkedLinearIssue when a worktree sets both issue and PR so rank 3 stays deterministic.
		const ref = linearRef ?? prRef
		if (ref !== null) {
			linksByPath.set(path, ref)
		}
	}

	const links: WorktreeMetaLink[] = [...linksByPath.entries()]
		.map(([path, ref]): WorktreeMetaLink => ({ path, ref }))
		.sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path))

	return { kind: 'ok', links, parseErrors: [] }
}

function resolveWorkerThreadIds(
	threads: readonly Thread[],
	workerRef: ThreadId | null,
): readonly ThreadId[] {
	if (!workerRef) return []
	const exact: ThreadId[] = []
	const bySession: ThreadId[] = []
	for (const thread of threads) {
		if (thread.id === workerRef) {
			exact.push(thread.id)
		} else if (thread.source === 'main' && thread.sessionId === workerRef) {
			bySession.push(thread.id)
		}
	}
	return exact.length > 0 ? exact : bySession
}

export function deriveOrcaJournalEvidence(params: {
	readonly threads: readonly Thread[]
	readonly dispatches: readonly Dispatch[]
	readonly itemLinks: readonly ItemLinkJournalPayload[]
}): readonly Evidence[] {
	const dispatchById = new Map<string, Dispatch>()
	for (const d of params.dispatches) {
		dispatchById.set(d.id, d)
	}

	const out: Evidence[] = []
	const seen = new Set<string>()
	const pushEvidence = (ev: Evidence) => {
		const key = `${ev.thread}\0${ev.fromSeq}\0${ev.source}\0${ev.ref}`
		if (!seen.has(key)) {
			seen.add(key)
			out.push(ev)
		}
	}

	// Rank 1: orca_item_link (bot-items item_links linking an item to a dispatch whose worker is this thread).
	for (const link of params.itemLinks) {
		if (link.link_kind !== 'dispatch' || !link.item_uid) continue
		const ref = normalizeItemRef(link.item_uid)
		if (!ref) continue
		const dispatch = dispatchById.get(link.ref)
		if (!dispatch) continue
		for (const threadId of resolveWorkerThreadIds(params.threads, dispatch.worker)) {
			pushEvidence({
				thread: threadId,
				fromSeq: 0,
				ref,
				source: 'orca_item_link',
			})
		}
	}

	// Rank 2: dispatch_origin (origin_ref on the thread's dispatch).
	for (const dispatch of params.dispatches) {
		const ref = normalizeOriginRef(dispatch.originRef)
		if (!ref) continue
		for (const threadId of resolveWorkerThreadIds(params.threads, dispatch.worker)) {
			pushEvidence({
				thread: threadId,
				fromSeq: 0,
				ref,
				source: 'dispatch_origin',
			})
		}
	}

	return out
}

export function deriveWorktreeMetaEvidence(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly worktreeLinks: readonly WorktreeMetaLink[]
}): readonly Evidence[] {
	if (params.worktreeLinks.length === 0) return []

	// Links sorted longest path first so nested worktrees pick the most specific match.
	const sortedLinks = params.worktreeLinks
		.slice()
		.sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path))

	const threadById = new Map<ThreadId, Thread>()
	for (const t of params.threads) threadById.set(t.id, t)

	const reqsByThread = new Map<ThreadId, Request[]>()
	for (const req of params.requests) {
		const thread = threadById.get(req.thread)
		if (thread?.parent !== null && thread?.parent !== undefined) continue
		const list = reqsByThread.get(req.thread)
		if (list) list.push(req)
		else reqsByThread.set(req.thread, [req])
	}

	const out: Evidence[] = []
	for (const [threadId, reqs] of reqsByThread.entries()) {
		reqs.sort((a, b) => a.seq - b.seq)
		let active: { readonly fromSeq: number; readonly ref: WorkRef } | null = null
		let prevSeq = -1
		for (const req of reqs) {
			if (req.cwd !== null && req.cwd.trim().length > 0) {
				let matchedRef: WorkRef | null = null
				for (const link of sortedLinks) {
					if (matchesWorkspacePath(req.cwd, link.path)) {
						matchedRef = link.ref
						break
					}
				}
				if (matchedRef === null) {
					if (active !== null && prevSeq >= active.fromSeq) {
						out.push({
							thread: threadId,
							fromSeq: active.fromSeq,
							untilSeq: prevSeq,
							ref: active.ref,
							source: 'worktree_meta',
						})
						active = null
					}
				} else if (active === null) {
					active = { fromSeq: req.seq, ref: matchedRef }
				} else if (active.ref !== matchedRef) {
					out.push({
						thread: threadId,
						fromSeq: active.fromSeq,
						untilSeq: prevSeq >= active.fromSeq ? prevSeq : active.fromSeq,
						ref: active.ref,
						source: 'worktree_meta',
					})
					active = { fromSeq: req.seq, ref: matchedRef }
				}
			}
			prevSeq = req.seq
		}
		if (active !== null) {
			out.push({
				thread: threadId,
				fromSeq: active.fromSeq,
				ref: active.ref,
				source: 'worktree_meta',
			})
		}
	}

	return out
}
