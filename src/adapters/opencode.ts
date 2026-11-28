import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CostStateObservation, ModelId, Request, RequestId, Thread, ThreadId, TimelineFacts, TokenCounts } from '../domain.ts'

// opencode keeps its sessions in one SQLite database. A session is one thread and an assistant message is one request.
// Only the numeric and identifier fields of a message are read, through `json_extract`: prompts, tool arguments, titles
// and credentials never leave the database. opencode records its own cost per message, so the ledger keeps that figure
// (pay per token) instead of repricing it from a table that does not list these models.

export interface OpencodeAdapterOptions {
	/** Where opencode keeps `opencode.db`. Tests point it at a synthetic directory. */
	readonly opencodeDir?: string
}

const DB_FILENAME = 'opencode.db'

/** One field of a message's JSON. A row whose JSON is torn reads as null instead of failing the whole query. */
const field = (path: string): string => `CASE WHEN json_valid(data) THEN json_extract(data, '${path}') END`
const IS_ASSISTANT = `${field('$.role')} = 'assistant'`

/**
 * The real opencode directory is read only when nothing points the sync elsewhere: a run with an explicit Claude directory,
 * such as a fixture, must not pick up the owner's sessions unless an opencode directory is named too.
 */
export function opencodeEnabled(options: OpencodeAdapterOptions & { readonly claudeDir?: string }, env: NodeJS.ProcessEnv = process.env): boolean {
	if (options.opencodeDir !== undefined || env.AGENT_LEDGER_OPENCODE_DIR !== undefined) return true
	return options.claudeDir === undefined && env.AGENT_LEDGER_CLAUDE_DIR === undefined
}

/** An explicit directory that does not exist throws; the default one may be absent (opencode not installed). */
export function resolveOpencodeDir(options?: OpencodeAdapterOptions, env: NodeJS.ProcessEnv = process.env): { dir: string; explicit: boolean } {
	const configured = (options?.opencodeDir ?? env.AGENT_LEDGER_OPENCODE_DIR)?.trim()
	if (configured !== undefined) {
		const dir = resolve(configured)
		if (configured === '' || !existsSync(dir) || !statSync(dir).isDirectory()) {
			const error = new Error(`opencode data directory not found: ${dir}`)
			error.name = 'OpencodeDirNotFoundError'
			throw error
		}
		return { dir, explicit: true }
	}
	const base = env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== '' ? env.XDG_DATA_HOME : join(homedir(), '.local', 'share')
	return { dir: join(base, 'opencode'), explicit: false }
}

export interface DiscoveredOpencodeSession {
	/** `opencode/<session id>`, the cache's `source_file.path` for the session. */
	readonly relPath: string
	readonly sessionId: string
	/** Assistant messages: with `mtimeMs` it says whether the session changed. */
	readonly size: number
	readonly mtimeMs: number
}

export interface ParsedOpencodeSession {
	readonly thread: Thread
	readonly requests: readonly Request[]
	/** opencode's own cost of each request, in `requests` order. */
	readonly costStates: readonly CostStateObservation[]
	readonly timeline: TimelineFacts
}

/** What the subscription list needs from opencode: when it last answered and what it charged. */
export interface OpencodeSummary {
	readonly lastActivityAt: number | null
	/** Sum of the cost opencode recorded on its assistant messages, in USD. */
	readonly costUsd: number
	readonly requests: number
}

export interface OpencodeReader {
	summary(): OpencodeSummary
	discover(): readonly DiscoveredOpencodeSession[]
	parse(session: DiscoveredOpencodeSession): ParsedOpencodeSession | null
	close(): void
}

const EMPTY_TIMELINE: TimelineFacts = { toolSpans: [], wakes: [], compactions: [], errors: [], outOfOrder: 0 }

export function opencodeRelPath(sessionId: string): string {
	return `opencode/${sessionId}`
}

/** Opens `opencode.db` read-only. `null` when opencode is not installed (no database in the default directory). */
export function openOpencode(options?: OpencodeAdapterOptions, env: NodeJS.ProcessEnv = process.env): OpencodeReader | null {
	const { dir } = resolveOpencodeDir(options, env)
	const path = join(dir, DB_FILENAME)
	if (!existsSync(path)) return null
	const db = new DatabaseSync(path, { readOnly: true })
	return {
		summary: () => summarize(db),
		discover: () => discoverSessions(db),
		parse: (session) => parseSession(db, session),
		close: () => db.close(),
	}
}

function summarize(db: DatabaseSync): OpencodeSummary {
	const row = db
		.prepare(
			`SELECT COUNT(*) AS requests, MAX(time_created) AS last, SUM(COALESCE(${field('$.cost')}, 0)) AS cost
			FROM message WHERE ${IS_ASSISTANT}`,
		)
		.get() as { requests: number; last: number | null; cost: number | null }
	return { lastActivityAt: row.last, costUsd: typeof row.cost === 'number' && Number.isFinite(row.cost) ? row.cost : 0, requests: row.requests }
}

function discoverSessions(db: DatabaseSync): readonly DiscoveredOpencodeSession[] {
	const rows = db
		.prepare(
			`SELECT s.id AS id, MAX(s.time_updated, COALESCE(m.updated, 0)) AS updated, COALESCE(m.assistants, 0) AS assistants
			FROM session s
			LEFT JOIN (
				SELECT session_id, MAX(time_updated) AS updated, SUM(CASE WHEN ${IS_ASSISTANT} THEN 1 ELSE 0 END) AS assistants
				FROM message GROUP BY session_id
			) m ON m.session_id = s.id
			ORDER BY s.id`,
		)
		.all() as { id: string; updated: number; assistants: number }[]
	return rows.map((row) => ({ relPath: opencodeRelPath(row.id), sessionId: row.id, size: row.assistants, mtimeMs: row.updated }))
}

interface MessageRow {
	readonly id: string
	readonly created: number | null
	readonly model: string | null
	readonly variant: string | null
	readonly cwd: string | null
	readonly cost: number | null
	readonly input: number | null
	readonly output: number | null
	readonly reasoning: number | null
	readonly cacheRead: number | null
	readonly cacheWrite: number | null
}

function count(value: number | null): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function parseSession(db: DatabaseSync, session: DiscoveredOpencodeSession): ParsedOpencodeSession | null {
	const head = db.prepare('SELECT parent_id AS parent, time_created AS created FROM session WHERE id = ?').get(session.sessionId) as
		| { parent: string | null; created: number }
		| undefined
	if (head === undefined) return null
	const rows = db
		.prepare(
			`SELECT id, time_created AS created,
				${field('$.modelID')} AS model, ${field('$.variant')} AS variant,
				${field('$.path.cwd')} AS cwd, ${field('$.cost')} AS cost,
				${field('$.tokens.input')} AS input, ${field('$.tokens.output')} AS output,
				${field('$.tokens.reasoning')} AS reasoning,
				${field('$.tokens.cache.read')} AS cacheRead, ${field('$.tokens.cache.write')} AS cacheWrite
			FROM message WHERE session_id = ? AND ${IS_ASSISTANT}
			ORDER BY time_created, id`,
		)
		.all(session.sessionId) as unknown as MessageRow[]

	const thread = session.sessionId as ThreadId
	const requests: Request[] = []
	const costStates: CostStateObservation[] = []
	for (const row of rows) {
		if (typeof row.model !== 'string' || row.model === '') continue
		const reasoning = count(row.reasoning)
		// opencode's `output` excludes reasoning; the ledger's `output` includes it, as Codex's does.
		const tokens: TokenCounts = {
			uncached: count(row.input),
			cacheRead: count(row.cacheRead),
			cacheWrite5m: count(row.cacheWrite),
			cacheWrite1h: 0,
			output: count(row.output) + reasoning,
			reasoning,
		}
		const costUsd = typeof row.cost === 'number' && Number.isFinite(row.cost) && row.cost >= 0 ? row.cost : 0
		if (tokens.uncached + tokens.cacheRead + tokens.cacheWrite5m + tokens.output === 0 && costUsd === 0) continue
		const at = typeof row.created === 'number' ? row.created : head.created
		const model = row.model as ModelId
		requests.push({
			id: row.id as RequestId,
			thread,
			seq: requests.length,
			segment: 0,
			at,
			model,
			tokens,
			usageTrust: 'exact',
			skill: null,
			branch: null,
			cwd: typeof row.cwd === 'string' && row.cwd !== '' ? row.cwd : null,
			replayOf: null,
			window: null,
			...(typeof row.variant === 'string' && row.variant !== '' ? { effort: row.variant } : {}),
		})
		costStates.push({ model, at, tokens, costUsd, hasWriteSplit: false, webSearchRequests: 0 })
	}

	return {
		thread: {
			id: thread,
			provider: 'opencode',
			sessionId: session.sessionId,
			parent: null,
			agentType: null,
			source: head.parent === null ? 'opencode' : 'subagent',
			startedAt: head.created,
			file: session.relPath,
		},
		requests,
		costStates,
		timeline: EMPTY_TIMELINE,
	}
}
