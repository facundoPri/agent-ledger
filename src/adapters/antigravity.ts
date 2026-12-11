import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type {
	AntigravityThreadFacts,
	ErrorEvent,
	ModelId,
	ParseErrorRecord,
	QuotaAttachment,
	QuotaAttachMethod,
	Request,
	RequestId,
	Thread,
	ThreadId,
	TimelineFacts,
	ToolSpan,
	Wake,
	WakeSource,
} from '../domain.ts'
import { extractBashProgramKey, extractBashSubcommand } from './claude.ts'

// P8: reads the Antigravity CLI (`agy`) transcripts and quota logs. One transcript is one thread. Message text, thinking,
// tool arguments, and titles are inspected in memory to classify a record and are never kept.
//
// `created_at` is the time a step started. Tool durations are not recorded, so a tool step lasts until the next step
// and its span is `estimated`. A planner step's model time shows up as the gap before its first tool step.

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : null
}

function asString(value: unknown): string | null {
	return typeof value === 'string' ? value : null
}

function asNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export interface AntigravityAdapterOptions {
	readonly geminiDir?: string
	readonly signal?: AbortSignal
}

export function resolveGeminiDir(options?: Pick<AntigravityAdapterOptions, 'geminiDir'>, env: NodeJS.ProcessEnv = process.env): string {
	const configured = options?.geminiDir ?? env.AGENT_LEDGER_GEMINI_DIR
	if (configured !== undefined && configured.trim().length > 0) return resolve(configured.trim())
	return join(homedir(), '.gemini')
}

// ---------- Steps ----------

type Role = 'model' | 'tool' | 'user' | 'system' | 'noise'

const ROLE_BY_TYPE: Readonly<Record<string, Role>> = {
	PLANNER_RESPONSE: 'model',
	USER_INPUT: 'user',
	SYSTEM_MESSAGE: 'system',
	EPHEMERAL_MESSAGE: 'noise',
	CONVERSATION_HISTORY: 'noise',
	CHECKPOINT: 'noise',
}

/** Every other step the model itself ran is a tool step: `GENERIC`, `VIEW_FILE`, `SEARCH_WEB`, and the older `CODE_ACTION` family. */
function roleOf(type: string, source: string | null): Role {
	return ROLE_BY_TYPE[type] ?? (source === 'MODEL' ? 'tool' : 'noise')
}

/** The step wrapper cuts long text and leaves `<truncated N bytes>` where it cut: N more bytes existed. */
const TRUNCATION_MARKER = /<truncated (\d+) bytes>/

function charsOf(content: string): number {
	const marker = TRUNCATION_MARKER.exec(content)
	return marker === null ? content.length : content.length - marker[0].length + Number(marker[1])
}

interface WakeFacts {
	readonly wake: WakeSource
	readonly detail: string
}

interface UserWakeRule {
	readonly facts: WakeFacts
	readonly test: (head: string, text: string) => boolean
}

const USER_REQUEST_OPEN = '<USER_REQUEST>\n'

/** First match wins. The `Orca:` note and inbox header shapes are the ones Orca writes into a chat. */
const USER_WAKE_RULES: readonly UserWakeRule[] = [
	{ facts: { wake: 'dispatch', detail: 'dispatch' }, test: (head) => head.startsWith('You are working inside Orca') },
	{
		facts: { wake: 'orca_message', detail: 'orca_inbox' },
		test: (head, text) => head.startsWith('<relay ') || /^──── From:/m.test(text),
	},
	{ facts: { wake: 'system', detail: 'orca_note' }, test: (head) => /^(\[Orca|\[Your (SOUL|MEMORY)\.md)/.test(head) },
	{ facts: { wake: 'human', detail: 'typed' }, test: () => true },
]

interface SystemWakeRule {
	readonly facts: WakeFacts
	readonly test: (sender: string, body: string) => boolean
}

/** `[Message]` envelopes the harness injects. A timer's sender is `<conversation>/task-<n>`, the same shape a finished background task uses. */
const SYSTEM_WAKE_RULES: readonly SystemWakeRule[] = [
	{ facts: { wake: 'task_notification', detail: 'task_result' }, test: (_sender, body) => body.startsWith('Task id ') },
	{ facts: { wake: 'scheduled', detail: 'timer' }, test: (sender) => /^[0-9a-f-]{36}\/task-\d+$/.test(sender) },
	{ facts: { wake: 'system', detail: 'harness_notice' }, test: (sender) => sender === 'system' },
	{ facts: { wake: 'unknown', detail: 'other_sender' }, test: () => true },
]

const SYSTEM_MESSAGE_ENVELOPE = /\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=(.{0,40})/s

function classifyUserInput(text: string): WakeFacts {
	const head = text.startsWith(USER_REQUEST_OPEN) ? text.slice(USER_REQUEST_OPEN.length).trimStart() : text.trimStart()
	return USER_WAKE_RULES.find((rule) => rule.test(head, text))!.facts
}

/** `null` for the "work efficiently" reminder and any other system text that is not a message. */
function classifySystemMessage(text: string): WakeFacts | null {
	const envelope = SYSTEM_MESSAGE_ENVELOPE.exec(text)
	if (envelope === null) return null
	return SYSTEM_WAKE_RULES.find((rule) => rule.test(envelope[1]!, envelope[2]!))!.facts
}

/** Tool name to the argument that holds its shell command. */
const SHELL_COMMAND_ARG: Readonly<Record<string, string>> = { run_command: 'CommandLine' }

interface ToolIntent {
	readonly name: string
	readonly program: string | null
	readonly sub: string | null
}

/** String arguments arrive JSON-encoded (`"cd x && ls"`). A cut one stays unparsed: drop the opening quote and use it as is. */
function argText(value: unknown): string | null {
	const text = asString(value)
	if (text === null || !text.startsWith('"')) return text
	try {
		const decoded: unknown = JSON.parse(text)
		return typeof decoded === 'string' ? decoded : text
	} catch {
		return text.slice(1)
	}
}

function parseToolIntent(raw: unknown): ToolIntent | null {
	const call = asObject(raw)
	const name = call === null ? null : asString(call.name)
	if (call === null || name === null) return null
	const args = asObject(call.args)
	const commandArg = SHELL_COMMAND_ARG[name]
	const command = args !== null && commandArg !== undefined ? argText(args[commandArg]) : null
	if (command === null) return { name, program: null, sub: null }
	return { name, program: extractBashProgramKey(command).key, sub: extractBashSubcommand(command) }
}

interface Usage {
	readonly input: number
	readonly cacheRead: number
	readonly output: number
}

interface DispatchIds {
	readonly taskIds: readonly string[]
	readonly dispatchIds: readonly string[]
	readonly orcaSessionId: string | null
}

export interface Step {
	readonly index: number
	readonly role: Role
	/** Milliseconds. Raised to the latest earlier step when the file steps back by a second. */
	at: number
	readonly running: boolean
	readonly isError: boolean
	readonly model: string | null
	readonly usage: Usage | null
	readonly tools: readonly ToolIntent[]
	readonly chars: number
	readonly wake: WakeFacts | null
	readonly dispatch: DispatchIds | null
}

const TASK_ID = /\btask_[0-9a-f]{12}\b/g
const LABELLED_TASK_ID = /Your task ID is:?\s*(task_[0-9a-f]{12})\b/
const DISPATCH_ID = /\bctx_[0-9a-f]{12}\b/g
const ORCA_SESSION_ID = /Your Orca session ID is:?\s*(?:orca_session_id:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/

function unique(values: Iterable<string>): string[] {
	return [...new Set(values)]
}

function dispatchIdsOf(text: string): DispatchIds {
	const labelled = LABELLED_TASK_ID.exec(text)
	return {
		taskIds: labelled !== null ? [labelled[1]!] : unique(text.match(TASK_ID) ?? []),
		dispatchIds: unique(text.match(DISPATCH_ID) ?? []),
		orcaSessionId: ORCA_SESSION_ID.exec(text)?.[1] ?? null,
	}
}

function parseUsage(record: JsonObject): Usage | null {
	const input = asNumber(record.input_tokens)
	const cacheRead = asNumber(record.cache_read_tokens)
	const output = asNumber(record.output_tokens)
	return input === null || cacheRead === null || output === null ? null : { input, cacheRead, output }
}

export function parseStep(raw: unknown): Step | null {
	const record = asObject(raw)
	if (record === null) return null
	const type = asString(record.type)
	const index = asNumber(record.step_index)
	const created = asString(record.created_at)
	const at = created === null ? Number.NaN : Date.parse(created)
	if (type === null || index === null || Number.isNaN(at)) return null

	const role = roleOf(type, asString(record.source))
	const content = asString(record.content) ?? ''
	let wake: WakeFacts | null = null
	let dispatch: DispatchIds | null = null
	if (role === 'user') {
		wake = classifyUserInput(content)
		if (wake.wake === 'dispatch') dispatch = dispatchIdsOf(content)
	} else if (role === 'system') {
		wake = classifySystemMessage(content)
	}
	const status = asString(record.status)
	return {
		index,
		role,
		at,
		running: status === 'RUNNING',
		isError: status === 'ERROR' || record.error !== undefined,
		model: asString(record.model),
		usage: role === 'model' ? parseUsage(record) : null,
		tools: (Array.isArray(record.tool_calls) ? record.tool_calls : []).flatMap((call) => parseToolIntent(call) ?? []),
		chars: charsOf(content),
		wake,
		dispatch,
	}
}

export interface ParsedTranscript {
	readonly steps: readonly Step[]
	readonly badLines: readonly number[]
	/** Steps whose `created_at` stepped back. They keep the earlier step's time. */
	readonly outOfOrder: number
}

export function parseTranscript(text: string): ParsedTranscript {
	const steps: Step[] = []
	const badLines: number[] = []
	let outOfOrder = 0
	let latest = Number.NEGATIVE_INFINITY
	for (const [position, line] of text.split('\n').entries()) {
		if (line === '') continue
		let step: Step | null = null
		try {
			step = parseStep(JSON.parse(line))
		} catch {
			step = null
		}
		if (step === null) {
			badLines.push(position + 1)
			continue
		}
		// created_at has 1 s resolution and occasionally steps back by a second: keep the chain monotonic and count it.
		if (step.at < latest) {
			outOfOrder += 1
			step.at = latest
		}
		latest = step.at
		steps.push(step)
	}
	return { steps, badLines, outOfOrder }
}

// ---------- Thread ----------

/** The slowest tool step followed by another step was 64 s. A longer gap before a wake is idle time, such as a model call that failed on quota and left no step. */
export const TOOL_STEP_CAP_MS = 60_000

const UNKNOWN_MODEL = 'unknown' as ModelId

export interface BuiltAntigravityThread {
	readonly thread: Thread
	readonly requests: readonly Request[]
	readonly timeline: TimelineFacts
	readonly facts: AntigravityThreadFacts
	/** Time of the first and last boundary step, for attaching quota log lines. Null for a transcript of only noise, which still gets an empty thread so the cache can tell it was read. */
	readonly range: { readonly start: number; readonly end: number } | null
}

export function buildAntigravityThread(
	sessionId: string,
	relPath: string,
	parsed: ParsedTranscript,
	workspace: string | null,
	fallbackAt = 0,
): BuiltAntigravityThread {
	const { steps } = parsed
	const threadId = sessionId as ThreadId
	// Reminders and noise are not boundaries: their time belongs to the step before them.
	const chain = steps.filter((step) => step.role !== 'noise' && !(step.role === 'system' && step.wake === null))

	const toolSpans: ToolSpan[] = []
	const wakes: Wake[] = []
	const errors: ErrorEvent[] = []
	let pending: readonly ToolIntent[] = []
	for (const [position, step] of chain.entries()) {
		const next = chain[position + 1]
		if (step.wake !== null) wakes.push({ thread: threadId, at: step.at, source: step.wake.wake, detail: step.wake.detail, end: null })
		if (step.role === 'model') {
			pending = step.tools
			continue
		}
		if (step.role !== 'tool') continue
		const intent = pending[0]
		pending = pending.slice(1)
		const gap = next === undefined ? null : next.at - step.at
		const end = gap === null ? null : step.at + (next!.wake !== null ? Math.min(gap, TOOL_STEP_CAP_MS) : gap)
		toolSpans.push({
			thread: threadId,
			toolUseId: `step:${step.index}`,
			tool: intent?.name ?? 'unknown',
			program: intent?.program ?? null,
			sub: intent?.sub ?? null,
			start: step.at,
			end,
			background: step.running,
			resultChars: step.chars,
			isError: step.isError,
			subagentType: null,
			subagentModel: null,
		})
		if (step.isError) errors.push({ thread: threadId, at: step.at, kind: 'tool_error', resetsAtMs: null })
	}

	const requests: Request[] = []
	let plannerStepsWithoutModel = 0
	for (const step of steps) {
		if (step.usage === null) continue
		if (step.model === null) plannerStepsWithoutModel += 1
		// input_tokens excludes cached tokens: cache_read_tokens exceeds it on most requests.
		requests.push({
			id: `${sessionId}:${step.index}` as RequestId,
			thread: threadId,
			seq: requests.length,
			segment: 0,
			at: step.at,
			model: step.model === null ? UNKNOWN_MODEL : (step.model as ModelId),
			tokens: { uncached: step.usage.input, cacheRead: step.usage.cacheRead, cacheWrite5m: 0, cacheWrite1h: 0, output: step.usage.output, reasoning: 0 },
			usageTrust: 'exact',
			skill: null,
			branch: null,
			cwd: workspace,
			replayOf: null,
			window: null,
		})
	}

	const dispatches = steps.flatMap((step) => step.dispatch ?? [])
	const startedAt = steps[0]?.at ?? fallbackAt
	return {
		thread: { id: threadId, provider: 'gemini', sessionId, parent: null, agentType: null, source: 'main', startedAt, file: relPath },
		requests,
		timeline: { toolSpans, wakes, compactions: [], errors, outOfOrder: parsed.outOfOrder },
		facts: {
			thread: threadId,
			workspace,
			orcaSessionId: dispatches.find((d) => d.orcaSessionId !== null)?.orcaSessionId ?? null,
			taskIds: unique(dispatches.flatMap((d) => d.taskIds)),
			dispatchIds: unique(dispatches.flatMap((d) => d.dispatchIds)),
			plannerSteps: requests.length,
			plannerStepsWithoutModel,
		},
		range: chain.length === 0 ? null : { start: startedAt, end: chain.at(-1)!.at },
	}
}

// ---------- Stores ----------

/** The live CLI store comes first: a conversation present in several stores keeps the first copy. */
const STORES = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const

function workspaceOf(raw: unknown): string | null {
	if (typeof raw !== 'string') return null
	try {
		const uris: unknown = JSON.parse(raw)
		const first = Array.isArray(uris) ? uris.find((uri) => typeof uri === 'string' && uri.startsWith('file://')) : undefined
		return typeof first === 'string' ? fileURLToPath(first) : null
	} catch {
		return null
	}
}

function readWorkspaces(geminiDir: string, store: string): Map<string, string | null> {
	const rows = new Map<string, string | null>()
	let db: DatabaseSync
	try {
		db = new DatabaseSync(join(geminiDir, store, 'conversation_summaries.db'), { readOnly: true })
	} catch {
		return rows
	}
	try {
		for (const row of db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all()) {
			if (typeof row.conversation_id === 'string') rows.set(row.conversation_id, workspaceOf(row.workspace_uris))
		}
	} catch {
		// A store without the table has no workspaces to report.
	} finally {
		db.close()
	}
	return rows
}

async function readdirOrEmpty(path: string): Promise<string[]> {
	try {
		return await readdir(path)
	} catch {
		return []
	}
}

export interface DiscoveredAntigravityFile {
	readonly fullPath: string
	/** Relative to the Gemini directory. The cache keys the source file by this path. */
	readonly relPath: string
	readonly sessionId: string
	readonly store: string
	readonly size: number
	readonly mtimeMs: number
}

export async function discoverAntigravityFiles(options?: AntigravityAdapterOptions): Promise<DiscoveredAntigravityFile[]> {
	const geminiDir = resolveGeminiDir(options)
	const found: DiscoveredAntigravityFile[] = []
	const seen = new Set<string>()
	for (const store of STORES) {
		for (const conversation of await readdirOrEmpty(join(geminiDir, store, 'brain'))) {
			if (seen.has(conversation)) continue
			const relPath = join(store, 'brain', conversation, '.system_generated', 'logs', 'transcript.jsonl')
			const fullPath = join(geminiDir, relPath)
			try {
				const info = await stat(fullPath)
				seen.add(conversation)
				found.push({ fullPath, relPath, sessionId: conversation, store, size: info.size, mtimeMs: info.mtimeMs })
			} catch {
				continue
			}
		}
	}
	return found.sort((a, b) => a.relPath.localeCompare(b.relPath))
}

export interface LogSignature {
	readonly size: number
	readonly mtimeMs: number
}

/** A quota line can attach to any conversation and a summary row names its workspace, so one signature of the logs and summary databases stands in for every transcript's sidecar. */
export async function readLogSignature(options?: AntigravityAdapterOptions): Promise<LogSignature> {
	const dir = join(resolveGeminiDir(options), 'antigravity-cli', 'log')
	let size = 0
	let mtimeMs = 0
	const inputs = (await readdirOrEmpty(dir)).filter((name) => name.endsWith('.log')).map((name) => join(dir, name))
	for (const store of STORES) inputs.push(join(resolveGeminiDir(options), store, 'conversation_summaries.db'))
	for (const path of inputs) {
		try {
			const info = await stat(path)
			size += info.size
			mtimeMs = Math.max(mtimeMs, info.mtimeMs)
		} catch {
			continue
		}
	}
	return { size, mtimeMs }
}

export interface ParsedAntigravityFile {
	readonly sourcePath: string
	readonly size: number
	readonly mtimeMs: number
	readonly built: BuiltAntigravityThread
	readonly quotaAttachments: readonly QuotaAttachment[]
	readonly parseErrors: readonly ParseErrorRecord[]
}

export async function parseAntigravityFiles(
	files: readonly DiscoveredAntigravityFile[],
	options?: AntigravityAdapterOptions,
): Promise<ParsedAntigravityFile[]> {
	const geminiDir = resolveGeminiDir(options)
	const workspaces = new Map<string, ReadonlyMap<string, string | null>>()
	const parsed: ParsedAntigravityFile[] = []
	for (const file of files) {
		let text: string
		try {
			text = await readFile(file.fullPath, 'utf8')
		} catch {
			continue
		}
		if (!workspaces.has(file.store)) workspaces.set(file.store, readWorkspaces(geminiDir, file.store))
		const transcript = parseTranscript(text)
		const built = buildAntigravityThread(file.sessionId, file.relPath, transcript, workspaces.get(file.store)!.get(file.sessionId) ?? null, file.mtimeMs)
		parsed.push({
			sourcePath: file.relPath,
			size: file.size,
			mtimeMs: file.mtimeMs,
			built,
			quotaAttachments: [],
			parseErrors: transcript.badLines.map((line) => ({ file: file.relPath, line, errorName: 'InvalidTranscriptLine' })),
		})
	}
	return parsed
}

// ---------- Quota errors from the CLI logs ----------

/** A quota error log line follows its session's activity within seconds. */
const LOG_ID_LOOKBACK_MS = 180_000
/** A session can end on the quota error, so its last step precedes the error. */
const SESSION_END_SLACK_MS = 600_000
const SESSION_START_SLACK_MS = 60_000
/** `agent executor error` and `generating and executing` both log one rejection. */
const SAME_ERROR_MS = 5_000

const GLOG_TIME = /^[EWIF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})/
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const RESETS_IN = /Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/

export interface QuotaEvent {
	readonly at: number
	readonly resetsAtMs: number | null
	readonly sessionId: string | null
	readonly method: QuotaAttachMethod | null
}

export interface QuotaSessionRange {
	readonly sessionId: string
	readonly start: number
	readonly end: number
}

/** glog stamps carry no year and use local time: take the year from the file's mtime, one back if that lands after it. */
function glogEpoch(match: RegExpExecArray, mtimeMs: number): number {
	const [month, day, hour, minute, second, milli] = match.slice(1).map(Number) as [number, number, number, number, number, number]
	const year = new Date(mtimeMs).getFullYear()
	const at = new Date(year, month - 1, day, hour, minute, second, milli).getTime()
	return at > mtimeMs + 86_400_000 ? new Date(year - 1, month - 1, day, hour, minute, second, milli).getTime() : at
}

function plausible(session: QuotaSessionRange, at: number): boolean {
	return at >= session.start - SESSION_START_SLACK_MS && at <= session.end + SESSION_END_SLACK_MS
}

function nearestByTime(sessions: readonly QuotaSessionRange[], at: number): QuotaSessionRange | null {
	let best: QuotaSessionRange | null = null
	let bestDistance = Number.POSITIVE_INFINITY
	for (const session of sessions) {
		if (!plausible(session, at)) continue
		const distance = at < session.start ? session.start - at : Math.max(0, at - session.end)
		if (distance < bestDistance || (distance === bestDistance && session.start > (best?.start ?? 0))) {
			best = session
			bestDistance = distance
		}
	}
	return best
}

interface MutableQuotaEvent {
	at: number
	resetsAtMs: number | null
	sessionId: string | null
	method: QuotaAttachMethod | null
}

/** Attaches by session id on the line, then the id seen just before, then the only id in the file, then by time. */
export function scanQuotaLog(lines: readonly string[], mtimeMs: number, sessions: readonly QuotaSessionRange[]): QuotaEvent[] {
	const byId = new Map(sessions.map((session) => [session.sessionId, session]))
	const idsInFile = new Set(lines.flatMap((line) => (line.match(UUID) ?? []).filter((id) => byId.has(id))))
	const events: MutableQuotaEvent[] = []
	let lastSeen: { sessionId: string; at: number } | null = null
	const recent = new Map<string | null, { event: MutableQuotaEvent; lastAt: number }>()
	for (const line of lines) {
		const time = GLOG_TIME.exec(line)
		if (time === null) continue
		const at = glogEpoch(time, mtimeMs)
		const lineSessions = (line.match(UUID) ?? []).filter((id) => byId.has(id))
		if (line.includes('ResourceExhausted')) {
			const resets = RESETS_IN.exec(line)
			const resetSec = resets === null ? 0 : Number(resets[1] ?? 0) * 3600 + Number(resets[2] ?? 0) * 60 + Number(resets[3] ?? 0)
			let sessionId: string | null = null
			let method: QuotaAttachMethod | null = null
			const direct = lineSessions.find((id) => plausible(byId.get(id)!, at))
			if (direct !== undefined) {
				sessionId = direct
				method = 'id_on_line'
			} else if (lastSeen !== null && at - lastSeen.at <= LOG_ID_LOOKBACK_MS && plausible(byId.get(lastSeen.sessionId)!, at)) {
				sessionId = lastSeen.sessionId
				method = 'id_nearby'
			} else if (idsInFile.size === 1 && plausible(byId.get([...idsInFile][0]!)!, at)) {
				sessionId = [...idsInFile][0]!
				method = 'id_in_file'
			} else {
				const overlap = nearestByTime(sessions, at)
				if (overlap !== null) {
					sessionId = overlap.sessionId
					method = 'time_overlap'
				}
			}
			// Two log lines for one rejection resolve to the same session, so each session keeps its own recent rejection.
			// A close line of another session is its own rejection, and a duplicate may supply the reset countdown the first line lacked.
			const resetsAtMs = resetSec > 0 ? at + resetSec * 1000 : null
			const previous = recent.get(sessionId)
			if (previous !== undefined && at - previous.lastAt <= SAME_ERROR_MS) {
				previous.lastAt = at
				previous.event.resetsAtMs ??= resetsAtMs
			} else {
				const event: MutableQuotaEvent = { at, resetsAtMs, sessionId, method }
				events.push(event)
				recent.set(sessionId, { event, lastAt: at })
			}
		}
		if (lineSessions.length > 0) lastSeen = { sessionId: lineSessions[0]!, at }
	}
	return events
}

export async function readQuotaEvents(sessions: readonly QuotaSessionRange[], options?: AntigravityAdapterOptions): Promise<QuotaEvent[]> {
	const dir = join(resolveGeminiDir(options), 'antigravity-cli', 'log')
	const events: QuotaEvent[] = []
	for (const name of (await readdirOrEmpty(dir)).filter((entry) => entry.endsWith('.log')).sort()) {
		const path = join(dir, name)
		let mtimeMs: number
		let text: string
		try {
			mtimeMs = (await stat(path)).mtimeMs
			text = await readFile(path, 'utf8')
		} catch {
			continue
		}
		// A quota line always names the failure, so a log without one needs no line scan.
		if (!text.includes('ResourceExhausted')) continue
		events.push(...scanQuotaLog(text.split('\n'), mtimeMs, sessions))
	}
	return events
}

/** Adds each attached event to its thread's errors as `quota_rejected`. An event no session claims is dropped. */
export function attachQuotaEvents(files: readonly ParsedAntigravityFile[], events: readonly QuotaEvent[]): ParsedAntigravityFile[] {
	const bySession = new Map<string, QuotaEvent[]>()
	for (const event of events) {
		if (event.sessionId === null || event.method === null) continue
		bySession.set(event.sessionId, [...(bySession.get(event.sessionId) ?? []), event])
	}
	return files.map((file): ParsedAntigravityFile => {
		const attached = bySession.get(file.built.thread.sessionId)
		if (attached === undefined) return file
		const threadId = file.built.thread.id
		const tagged = [
			...file.built.timeline.errors.map((error) => ({ error, method: null as QuotaAttachMethod | null })),
			...attached.map((event) => ({
				error: { thread: threadId, at: event.at, kind: 'quota_rejected', resetsAtMs: event.resetsAtMs } satisfies ErrorEvent,
				method: event.method,
			})),
		].sort((a, b) => a.error.at - b.error.at)
		const quotaAttachments = tagged.flatMap((entry, ord) => (entry.method === null ? [] : [{ thread: threadId, ord, method: entry.method }]))
		return {
			...file,
			quotaAttachments,
			built: { ...file.built, timeline: { ...file.built.timeline, errors: tagged.map((entry) => entry.error) } },
		}
	})
}

/** Reads the logs and attaches their quota lines. The one call both a sync and a test make after parsing. */
export async function withQuotaEvents(files: readonly ParsedAntigravityFile[], options?: AntigravityAdapterOptions): Promise<ParsedAntigravityFile[]> {
	const ranges = files.flatMap((file) =>
		file.built.range === null ? [] : [{ sessionId: file.built.thread.sessionId, start: file.built.range.start, end: file.built.range.end }],
	)
	return attachQuotaEvents(files, await readQuotaEvents(ranges, options))
}
