import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type {
	CompactionEvent,
	CostStateObservation,
	ErrorEvent,
	ErrorKind,
	ModelId,
	Request,
	RequestId,
	Thread,
	ThreadId,
	TimelineFacts,
	TokenCounts,
	ToolSpan,
	Wake,
} from '../domain.ts'
import { parseShellScript } from './codex-parse.ts'

// OMP (oh-my-pi) writes one JSONL file per session under `<omp>/sessions/<cwd slug>/`. A task it spawns is its own
// session file in a folder named after the parent's file, at any depth (`<session>/<Task>.jsonl`,
// `<session>/<Task>/__advisor.jsonl`). Each assistant `message` and each side call (`model_usage`) is one request.
// Only numbers, ids, names, times and lengths are kept: prompts, tool arguments and results never leave this file.
// OMP records its own cost per call; the cache keeps it as a cost-state observation, and the panel prices the
// tokens from the ledger's table like every other harness.

export interface OmpAdapterOptions {
	/** OMP's agent directory, the one that holds `sessions/`. Tests point it at a synthetic directory. */
	readonly ompDir?: string
}

/** The real OMP directory is read only when nothing points the sync at a fixture, as for opencode. */
export function ompEnabled(options: OmpAdapterOptions & { readonly claudeDir?: string }, env: NodeJS.ProcessEnv = process.env): boolean {
	if (options.ompDir !== undefined || env.AGENT_LEDGER_OMP_DIR !== undefined) return true
	return options.claudeDir === undefined && env.AGENT_LEDGER_CLAUDE_DIR === undefined
}

/** An explicit directory that does not exist throws; the default one may be absent (OMP not installed). */
export function resolveOmpDir(options?: OmpAdapterOptions, env: NodeJS.ProcessEnv = process.env): string {
	const configured = (options?.ompDir ?? env.AGENT_LEDGER_OMP_DIR)?.trim()
	if (configured === undefined) return join(homedir(), '.omp', 'agent')
	const dir = resolve(configured)
	if (configured === '' || !existsSync(dir) || !statSync(dir).isDirectory()) {
		const error = new Error(`OMP data directory not found: ${dir}`)
		error.name = 'OmpDirNotFoundError'
		throw error
	}
	return dir
}

export interface DiscoveredOmpFile {
	/** `omp/<path under sessions/>`, the cache's `source_file.path`. */
	readonly relPath: string
	readonly absPath: string
	readonly size: number
	readonly mtimeMs: number
	/** The id in the file's `session` header, which becomes the thread id. */
	readonly sessionId: string
}

export interface OmpDiscovery {
	/** Session files, one per session id: a copy of a file already listed (same id, later path) is left out. */
	readonly files: readonly DiscoveredOmpFile[]
	/** False when a folder could not be listed: its cached sessions are not gone, so nothing is removed. */
	readonly complete: boolean
}

export interface ParsedOmpSession {
	readonly thread: Thread
	readonly requests: readonly Request[]
	/** OMP's own cost of each request, in `requests` order. */
	readonly costStates: readonly CostStateObservation[]
	readonly timeline: TimelineFacts
	/**
	 * True when the session ran in an isolated copy of the repo (`<omp>/../wt/<id>/<repo>`): a standalone checkout without a
	 * remote, so git would name the repo after the folder. Its repo is the one of the session above it.
	 */
	readonly isolated: boolean
	/** The cwds of the sessions above this one that are not isolated copies, nearest first. Empty for a top-level session. */
	readonly ancestorCwds: readonly string[]
}

const REL_PREFIX = 'omp/'

/**
 * Bumped when a parse of the same file would give different rows. The sync stores it in the source file's `meta_size`,
 * which OMP files do not otherwise use, and parses again every file cached under another version.
 */
export const OMP_PARSER_VERSION = 2
const ISOLATED_SEGMENT = `${sep}.omp${sep}wt${sep}`

const isIsolatedCwd = (cwd: string | null): boolean => cwd !== null && cwd.includes(ISOLATED_SEGMENT)

/** Session id by file path. A header never changes once written, so each file is peeked once per process. */
const sessionIdByPath = new Map<string, string | null>()

function sessionIdOf(path: string): string | null {
	const known = sessionIdByPath.get(path)
	if (known !== undefined) return known
	const lines = headLines(path)
	const id = headerOf(lines)?.id ?? null
	// A file OMP has just created may not hold its header yet; only a side log with complete lines is remembered as one.
	if (id !== null || lines.length > 3) sessionIdByPath.set(path, id)
	return id
}

/** Every session file under `<omp>/sessions`, at any depth. Lock files (dot names) and side logs are skipped. */
export function discoverOmpFiles(ompDir: string): OmpDiscovery {
	const root = join(ompDir, 'sessions')
	const out: DiscoveredOmpFile[] = []
	let complete = true
	const walk = (dir: string): void => {
		let entries
		try {
			entries = readdirSync(dir, { withFileTypes: true })
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') complete = false
			return
		}
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue
			const path = join(dir, entry.name)
			if (entry.isDirectory()) walk(path)
			else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
				const sessionId = sessionIdOf(path)
				if (sessionId === null) continue
				try {
					const stat = statSync(path)
					out.push({ relPath: REL_PREFIX + relative(root, path).split(sep).join('/'), absPath: path, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs), sessionId })
				} catch {
					// Removed between the listing and the stat: the next pass sees it gone.
				}
			}
		}
	}
	walk(root)
	out.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
	const seen = new Set<string>()
	const files = out.filter((file) => {
		if (seen.has(file.sessionId)) return false
		seen.add(file.sessionId)
		return true
	})
	return { files, complete }
}

type Rec = Record<string, unknown>
const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
const timeOf = (value: unknown): number | null => {
	if (typeof value === 'number' && Number.isFinite(value)) return value
	if (typeof value === 'string') {
		const ms = Date.parse(value)
		return Number.isNaN(ms) ? null : ms
	}
	return null
}

/** The `session` header of a file: its first records are a `title` and then the header. Null when the file is not a session. */
function headerOf(lines: readonly string[]): { id: string; cwd: string | null; at: number | null } | null {
	for (const line of lines.slice(0, 3)) {
		let record: unknown
		try {
			record = JSON.parse(line)
		} catch {
			continue
		}
		if (isRec(record) && record.type === 'session' && str(record.id) !== null) return { id: str(record.id)!, cwd: str(record.cwd), at: timeOf(record.timestamp) }
	}
	return null
}

const HEAD_BYTES = 8192

/** The first lines of a file, read without loading the rest. */
function headLines(path: string): string[] {
	let fd: number | null = null
	try {
		fd = openSync(path, 'r')
		const buffer = Buffer.alloc(HEAD_BYTES)
		const bytes = readSync(fd, buffer, 0, HEAD_BYTES, 0)
		return buffer.subarray(0, bytes).toString('utf8').split('\n')
	} catch {
		return []
	} finally {
		if (fd !== null) closeSync(fd)
	}
}

/** The session file that spawned this one: the `<name>.jsonl` beside the folder the file sits in. */
function parentFileOf(absPath: string): string | null {
	const folder = dirname(absPath)
	const candidate = join(dirname(folder), `${basename(folder)}.jsonl`)
	return existsSync(candidate) ? candidate : null
}

/** The headers of the sessions above a file, nearest first. */
function ancestorHeaders(absPath: string, depth: number): { id: string; cwd: string | null }[] {
	const out: { id: string; cwd: string | null }[] = []
	let path: string | null = absPath
	for (let i = 0; i < depth && path !== null; i += 1) {
		path = parentFileOf(path)
		const header = path === null ? null : headerOf(headLines(path))
		if (header === null) break
		out.push(header)
	}
	return out
}

const ERROR_BY_STATUS: Readonly<Record<number, ErrorKind>> = { 429: 'rate_limit_429', 529: 'overloaded_529' }

function tokensOf(usage: Rec): TokenCounts {
	const cacheWrite = num(usage.cacheWrite)
	const ttl = isRec(usage.cttl) ? usage.cttl : {}
	const write1h = Math.min(cacheWrite, num(ttl.ephemeral1h))
	const reasoning = num(usage.reasoningTokens)
	// OMP's `output` already holds the reasoning tokens, as the ledger's does.
	return { uncached: num(usage.input), cacheRead: num(usage.cacheRead), cacheWrite5m: cacheWrite - write1h, cacheWrite1h: write1h, output: num(usage.output), reasoning }
}

function costOf(usage: Rec): number {
	return isRec(usage.cost) ? num(usage.cost.total) : 0
}

function resultChars(content: unknown): number {
	if (!Array.isArray(content)) return 0
	let chars = 0
	for (const block of content) if (isRec(block) && typeof block.text === 'string') chars += block.text.length
	return chars
}

/** The wake a user message starts: what the owner typed, or what OMP or another agent injected. */
function wakeSourceOf(message: Rec): Wake['source'] {
	if (message.synthetic === true) return 'system'
	if (message.attribution === 'user') return 'human'
	if (message.attribution === 'agent') return 'system'
	return 'unknown'
}

/** One OMP session file in, the thread and its requests out. Null when the file holds no session header. */
export function parseOmpSession(text: string, file: DiscoveredOmpFile): ParsedOmpSession | null {
	const lines = text.split('\n')
	const header = headerOf(lines)
	if (header === null) return null
	// `omp/<slug>/<file>` is a top-level session; each folder below the slug is one session up.
	const ancestors = ancestorHeaders(file.absPath, file.relPath.split('/').length - 3)
	const parent = ancestors[0] ?? null
	const thread = header.id as ThreadId
	const requests: Request[] = []
	const costStates: CostStateObservation[] = []
	const toolSpans = new Map<string, { span: Omit<ToolSpan, 'end' | 'resultChars' | 'isError'>; end: number | null; resultChars: number; isError: boolean }>()
	const wakes: Wake[] = []
	const compactions: CompactionEvent[] = []
	const errors: ErrorEvent[] = []
	let effort: string | null = null
	let agentType: string | null = null
	let isolated = false
	let parentToolUseId: string | null = null
	let segment = 0
	let lastAt = Number.NEGATIVE_INFINITY
	let outOfOrder = 0

	// The provider's response id when OMP kept it, so a forked copy of a session reads as a replay, not new spend.
	const addRequest = (id: string, at: number, model: string, usage: Rec): void => {
		const tokens = tokensOf(usage)
		const costUsd = costOf(usage)
		if (tokens.uncached + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.output === 0 && costUsd === 0) return
		requests.push({
			id: id as RequestId,
			thread,
			seq: requests.length,
			segment,
			at,
			model: model as ModelId,
			tokens,
			usageTrust: 'exact',
			skill: null,
			branch: null,
			cwd: header.cwd,
			replayOf: null,
			window: null,
			...(effort === null ? {} : { effort }),
		})
		costStates.push({ model: model as ModelId, at, tokens, costUsd, hasWriteSplit: true, webSearchRequests: 0 })
	}

	for (const line of lines) {
		if (line === '') continue
		let record: unknown
		try {
			record = JSON.parse(line)
		} catch {
			// The last line of a file OMP is still writing.
			continue
		}
		if (!isRec(record)) continue
		const at = timeOf(record.timestamp)
		if (at !== null) {
			if (at < lastAt) outOfOrder += 1
			else lastAt = at
		}
		const id = str(record.id)
		switch (record.type) {
			case 'thinking_level_change':
				effort = str(record.thinkingLevel) ?? effort
				break
			case 'session_init':
				agentType = str(record.agent) ?? agentType
				isolated ||= record.isolated === true
				parentToolUseId = str(record.parentToolCallId) ?? parentToolUseId
				break
			case 'compaction':
				segment += 1
				if (at !== null) compactions.push({ thread, at, trigger: null, preTokens: num(record.tokensBefore) || null, postTokens: num(record.tokensAfter) || null })
				break
			case 'model_usage': {
				const model = str(record.model)
				if (id !== null && at !== null && model !== null && isRec(record.usage)) addRequest(`omp:${header.id}:${id}`, at, model, record.usage)
				break
			}
			case 'message': {
				const message = record.message
				if (!isRec(message) || at === null) break
				if (message.role === 'assistant') {
					const done = timeOf(message.completedAt) ?? at
					const model = str(message.model)
					const requestId = str(message.responseId) ?? (id === null ? null : `${header.id}:${id}`)
					if (requestId !== null && model !== null && isRec(message.usage)) addRequest(`omp:${requestId}`, done, model, message.usage)
					if (message.stopReason === 'error') {
						const status = typeof message.errorStatus === 'number' ? message.errorStatus : 0
						errors.push({ thread, at: done, kind: ERROR_BY_STATUS[status] ?? 'api_error', resetsAtMs: null })
					} else if (message.stopReason === 'aborted') errors.push({ thread, at: done, kind: 'interrupted', resetsAtMs: null })
					for (const block of Array.isArray(message.content) ? message.content : []) {
						if (!isRec(block) || block.type !== 'toolCall') continue
						const callId = str(block.id)
						const tool = str(block.name)
						if (callId === null || tool === null) continue
						const args = isRec(block.arguments) ? block.arguments : {}
						const shell = tool === 'bash' && typeof args.command === 'string' ? parseShellScript(args.command) : null
						toolSpans.set(callId, {
							span: {
								thread,
								toolUseId: callId,
								tool,
								program: shell?.program ?? null,
								sub: shell?.sub ?? null,
								start: done,
								background: args.async === true,
								inputChars: JSON.stringify(args).length,
								subagentType: null,
								subagentModel: null,
								...(shell === null ? {} : { cls: shell.cls, chain: shell.chain, ...(shell.shape === null ? {} : { shape: shell.shape }) }),
							},
							end: null,
							resultChars: 0,
							isError: false,
						})
					}
				} else if (message.role === 'toolResult') {
					const open = toolSpans.get(str(message.toolCallId) ?? '')
					if (open !== undefined) {
						open.end = timeOf(message.timestamp) ?? at
						open.resultChars = resultChars(message.content)
						open.isError = message.isError === true
						if (open.isError) errors.push({ thread, at: open.end, kind: 'tool_error', resetsAtMs: null })
					}
				} else if (message.role === 'user') {
					wakes.push({ thread, at, source: wakeSourceOf(message), detail: '', end: null })
				}
				break
			}
		}
	}

	const startedAt = header.at ?? requests[0]?.at ?? 0
	return {
		thread: {
			id: thread,
			provider: 'omp',
			// A task is a lane of the session at the top of its folder chain, as a Claude subagent is of its session.
			sessionId: ancestors.at(-1)?.id ?? header.id,
			parent: parent === null ? null : { thread: parent.id as ThreadId, toolUseId: parentToolUseId ?? '' },
			agentType,
			source: parent === null ? 'omp' : 'subagent',
			startedAt,
			file: file.relPath,
		},
		requests,
		costStates,
		timeline: {
			toolSpans: [...toolSpans.values()].map(({ span, end, resultChars, isError }) => ({ ...span, end, resultChars, isError })),
			wakes,
			compactions,
			errors: errors.sort((a, b) => a.at - b.at),
			outOfOrder,
		},
		isolated: isolated || isIsolatedCwd(header.cwd),
		ancestorCwds: ancestors.flatMap((a) => (a.cwd === null || isIsolatedCwd(a.cwd) ? [] : [a.cwd])),
	}
}

/** Reads and parses one discovered file. Null when it is gone or is not a session. */
export function readOmpSession(file: DiscoveredOmpFile): ParsedOmpSession | null {
	let text: string
	try {
		text = readFileSync(file.absPath, 'utf8')
	} catch {
		return null
	}
	return parseOmpSession(text, file)
}
