/**
 * Collects Antigravity CLI (`agy`) sessions into `gemini-sessions.json`.
 * Run: `node scripts/process/collect-gemini.ts --since 14d --summary`.
 *
 * Sources, all read-only: `brain/<conversation>/.system_generated/logs/transcript.jsonl` (one record per
 * step), `conversation_summaries.db` (workspace only), and `log/*.log` (quota errors). Message text,
 * thinking, tool arguments, and titles are inspected in memory to classify a record and are never kept.
 *
 * `created_at` is the time a step started. A planner step's model call lasts until the first tool
 * step it triggers, and a tool step lasts until the next step. Tool durations are not recorded, so
 * that gap is the tool's span.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { extractBashProgramKey } from '../../src/adapters/claude.ts'
import { argValue, isMainModule, listOrcaRepos, parseSince, resolveProject, writeProcessFile, type RepoRoot } from './shared.ts'
import type {
	EpochMs,
	ErrorEvent,
	ModelUsage,
	OrcaJoin,
	RequestPoint,
	SessionFact,
	SessionsFile,
	SkillUse,
	SliceState,
	ThreadFact,
	TimelineSlice,
	TokenTotals,
	ToolCall,
	WakeSource,
} from './types.ts'

// ---------- Edge: raw records to typed steps ----------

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

// ---------- Wake classification ----------

interface UserWakeRule {
	detail: string
	wake: WakeSource
	test: (head: string, text: string) => boolean
}

const USER_REQUEST_OPEN = '<USER_REQUEST>\n'

/** First match wins. The `Orca:` note and inbox header shapes are the ones Orca writes into a chat. */
const USER_WAKE_RULES: readonly UserWakeRule[] = [
	{ detail: 'dispatch', wake: 'dispatch', test: (head) => head.startsWith('You are working inside Orca') },
	{ detail: 'orca_inbox', wake: 'orca_message', test: (head, text) => head.startsWith('<relay ') || /^──── From:/m.test(text) },
	{ detail: 'orca_note', wake: 'system', test: (head) => /^(\[Orca|\[Your (SOUL|MEMORY)\.md)/.test(head) },
	{ detail: 'typed', wake: 'human', test: () => true },
]

interface SystemWakeRule {
	detail: string
	wake: WakeSource
	test: (sender: string, body: string) => boolean
}

/** `[Message]` envelopes the harness injects. A timer's sender is `<conversation>/task-<n>`, the same shape a finished background task uses. */
const SYSTEM_WAKE_RULES: readonly SystemWakeRule[] = [
	{ detail: 'task_result', wake: 'task_notification', test: (_sender, body) => body.startsWith('Task id ') },
	{ detail: 'timer', wake: 'scheduled', test: (sender) => /^[0-9a-f-]{36}\/task-\d+$/.test(sender) },
	{ detail: 'harness_notice', wake: 'system', test: (sender) => sender === 'system' },
	{ detail: 'other_sender', wake: 'unknown', test: () => true },
]

const SYSTEM_MESSAGE_ENVELOPE = /\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=(.{0,40})/s

interface WakeFacts {
	wake: WakeSource
	detail: string
}

function classifyUserInput(text: string): WakeFacts {
	const head = text.startsWith(USER_REQUEST_OPEN) ? text.slice(USER_REQUEST_OPEN.length).trimStart() : text.trimStart()
	const rule = USER_WAKE_RULES.find((candidate) => candidate.test(head, text))!
	return { wake: rule.wake, detail: rule.detail }
}

/** `null` for the "work efficiently" reminder and any other system text that is not a message. */
function classifySystemMessage(text: string): WakeFacts | null {
	const envelope = SYSTEM_MESSAGE_ENVELOPE.exec(text)
	if (envelope === null) return null
	const rule = SYSTEM_WAKE_RULES.find((candidate) => candidate.test(envelope[1]!, envelope[2]!))!
	return { wake: rule.wake, detail: rule.detail }
}

// ---------- Tool facts ----------

/** Tool name to the argument that holds its shell command. */
const SHELL_COMMAND_ARG: Readonly<Record<string, string>> = { run_command: 'CommandLine' }
/** Tool name to the argument that holds the file path it reads. */
const FILE_READ_ARG: Readonly<Record<string, string>> = { read_file: 'Path', view_file: 'AbsolutePath' }
const SKILL_FILE = /\/([^/]+)\/SKILL\.md$/

/** The shell rules below mirror collect-claude.ts on purpose: each prototype collector stays standalone until the product code shares one parser. */
const SUBCOMMAND_PROGRAMS: ReadonlySet<string> = new Set(['gh', 'git', 'orca', 'codex', 'claude', 'npm', 'bun', 'pnpm', 'agy'])
const CLI_MODEL_PROGRAMS: ReadonlySet<string> = new Set(['codex', 'claude', 'agy'])
const WRAPPER_PROGRAMS: ReadonlySet<string> = new Set(['time', 'env', 'nohup', 'command', 'exec', 'sudo', 'timeout', 'gtimeout'])
const SUBCOMMAND_WORD = /^[a-z][a-z0-9-]{0,23}$/
const MODEL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,59}$/
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const SLEEP_OR_TIMEOUT = /(?:^|[\s;&|(])(?:sleep|g?timeout)\s+(?:-[A-Za-z-]+\s+)*(\d+(?:\.\d+)?)([smhd]?)(?=[\s;&|)]|$)/g
const SLEEP_UNIT_SECONDS: Readonly<Record<string, number>> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }
const COMMAND_SCAN_CHARS = 8000

function tokenizeSegments(command: string): string[][] {
	const segments: string[][] = []
	let tokens: string[] = []
	let token = ''
	let hasToken = false
	let quote: string | null = null
	const flushToken = () => {
		if (hasToken) tokens.push(token)
		token = ''
		hasToken = false
	}
	const flushSegment = () => {
		flushToken()
		if (tokens.length > 0) segments.push(tokens)
		tokens = []
	}
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!
		if (quote !== null) {
			if (ch === quote) quote = null
			else if (ch === '\\' && quote === '"') token += command[++i] ?? ''
			else token += ch
			continue
		}
		if (ch === "'" || ch === '"') {
			quote = ch
			hasToken = true
		} else if (ch === '\\') {
			token += command[++i] ?? ''
			hasToken = true
		} else if (ch === ' ' || ch === '\t') flushToken()
		else if ('\n;&|()'.includes(ch)) flushSegment()
		else {
			token += ch
			hasToken = true
		}
	}
	flushSegment()
	return segments
}

/** Drops env assignments and wrappers (`timeout 30`, `env`, `nohup`) so the first token is the program. */
function stripWrappers(tokens: readonly string[]): string[] {
	let i = 0
	while (i < tokens.length) {
		const token = tokens[i]!
		if (ENV_ASSIGNMENT.test(token)) i += 1
		else if (WRAPPER_PROGRAMS.has(basename(token))) {
			const wrapper = basename(token)
			i += 1
			while (i < tokens.length && (tokens[i]!.startsWith('-') || (wrapper.endsWith('timeout') && /^\d/.test(tokens[i]!)))) i += 1
		} else break
	}
	return tokens.slice(i)
}

function maxSleepSeconds(command: string): number | undefined {
	let max: number | undefined
	for (const match of command.matchAll(SLEEP_OR_TIMEOUT)) {
		const seconds = Number(match[1]) * (SLEEP_UNIT_SECONDS[match[2]!] ?? 1)
		if (max === undefined || seconds > max) max = seconds
	}
	return max
}

function cliModelOf(tokens: readonly string[]): string | undefined {
	for (let i = 1; i < tokens.length; i += 1) {
		const token = tokens[i]!
		const inline = /^(?:-m|--model)=(.+)$/.exec(token)
		const value = inline !== null ? inline[1]! : token === '-m' || token === '--model' ? tokens[i + 1] : undefined
		if (value !== undefined) return MODEL_VALUE.test(value) ? value : undefined
	}
	return undefined
}

type ShellFacts = Pick<ToolCall, 'program' | 'sub' | 'sleepSec' | 'cliModel'>

function shellFacts(command: string): ShellFacts {
	const program = extractBashProgramKey(command).key
	const facts: ShellFacts = { program }
	const sleepSec = maxSleepSeconds(command.slice(0, COMMAND_SCAN_CHARS * 4))
	if (sleepSec !== undefined) facts.sleepSec = sleepSec

	const head = program.split(' ')[0]!
	if (!SUBCOMMAND_PROGRAMS.has(head)) return facts
	const segment = tokenizeSegments(command.slice(0, COMMAND_SCAN_CHARS))
		.map(stripWrappers)
		.find((tokens) => tokens.length > 0 && basename(tokens[0]!) === head)
	if (segment === undefined) return facts

	const words: string[] = []
	for (const token of segment.slice(1)) {
		if (words.length === 2 || !SUBCOMMAND_WORD.test(token)) break
		words.push(token)
	}
	if (words.length > 0) facts.sub = words.join(' ')
	if (CLI_MODEL_PROGRAMS.has(head)) {
		const model = cliModelOf(segment)
		if (model !== undefined) facts.cliModel = model
	}
	return facts
}

interface ToolIntent {
	name: string
	shell: ShellFacts | null
	skill: string | null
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
	const pathArg = FILE_READ_ARG[name]
	const path = args !== null && pathArg !== undefined ? argText(args[pathArg]) : null
	return {
		name,
		shell: command === null ? null : shellFacts(command),
		skill: path === null ? null : (SKILL_FILE.exec(path)?.[1] ?? null),
	}
}

// ---------- Steps ----------

interface Usage {
	input: number
	cacheRead: number
	output: number
}

interface DispatchIds {
	taskIds: string[]
	dispatchIds: string[]
	orcaSessionId: string | null
}

interface Step {
	index: number
	role: Role
	at: EpochMs
	running: boolean
	isError: boolean
	model: string | null
	usage: Usage | null
	tools: ToolIntent[]
	chars: number
	wake: WakeFacts | null
	dispatch: DispatchIds | null
}

const TASK_ID = /\btask_[0-9a-f]{12}\b/g
const LABELLED_TASK_ID = /Your task ID is:?\s*(task_[0-9a-f]{12})\b/
const DISPATCH_ID = /\bctx_[0-9a-f]{12}\b/g
const ORCA_SESSION_ID = /Your Orca session ID is:?\s*(?:orca_session_id:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/
const BOT_HOME = /\/\.orca\/bots\/([^/]+)/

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

interface Transcript {
	sessionId: string
	file: string
	steps: Step[]
	badLines: number[]
}

async function readTranscript(sessionId: string, file: string): Promise<Transcript> {
	const steps: Step[] = []
	const badLines: number[] = []
	const lines = (await readFile(file, 'utf8')).split('\n')
	let latest = Number.NEGATIVE_INFINITY
	for (const [position, line] of lines.entries()) {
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
		// created_at has 1 s resolution and occasionally steps back by a second: keep the chain monotonic.
		step.at = Math.max(step.at, latest)
		latest = step.at
		steps.push(step)
	}
	return { sessionId, file, steps, badLines }
}

// ---------- Timeline ----------

/** The slowest tool step followed by another step was 64 s. A longer gap before a wake is idle time, such as a model call that failed on quota and left no step. */
const TOOL_STEP_CAP_MS = 60_000

/**
 * Median seconds from a planner step to its first tool step, by output tokens, over the 786 such steps in
 * the live store. A planner that ends a turn has no tool step after it, so this bounds its model time.
 */
const MODEL_LATENCY_SEC: readonly (readonly [maxOutputTokens: number, seconds: number])[] = [
	[100, 9],
	[300, 10],
	[1000, 11],
	[3000, 18],
	[Number.POSITIVE_INFINITY, 31],
]

function modelLatencyMs(step: Step): number {
	const output = step.usage?.output ?? 0
	return (MODEL_LATENCY_SEC.find(([max]) => output <= max)![1]) * 1000
}

interface BuiltTimeline {
	slices: TimelineSlice[]
	toolCalls: ToolCall[]
	skills: SkillUse[]
	errors: ErrorEvent[]
	/** Null when no step is a boundary, such as a transcript of only noise. */
	endedAt: EpochMs | null
}

function mergeSlices(slices: readonly TimelineSlice[]): TimelineSlice[] {
	const merged: TimelineSlice[] = []
	for (const slice of slices) {
		const last = merged.at(-1)
		const joins =
			last !== undefined &&
			last.state === slice.state &&
			last.end === slice.start &&
			last.model === slice.model &&
			last.wokenBy === slice.wokenBy
		if (joins) {
			last.end = slice.end
			if (slice.call !== undefined) last.call = slice.call
		} else {
			merged.push({ ...slice })
		}
	}
	return merged
}

function buildTimeline(steps: readonly Step[], models: readonly string[]): BuiltTimeline {
	// Reminders and noise are not boundaries: their time belongs to the step before them.
	const chain = steps.map((step, position) => ({ step, model: models[position]! })).filter(({ step }) => step.role !== 'noise' && !(step.role === 'system' && step.wake === null))
	const slices: TimelineSlice[] = []
	const toolCalls: ToolCall[] = []
	const skills: SkillUse[] = []
	const errors: ErrorEvent[] = []
	let pending: ToolIntent[] = []
	let endedAt: EpochMs | null = chain.at(-1)?.step.at ?? null

	for (const [position, { step, model }] of chain.entries()) {
		const next = chain[position + 1]
		const nextWakes = next !== undefined && next.step.wake !== null
		const gap = next === undefined ? 0 : next.step.at - step.at
		let state: SliceState = 'model'
		let active = gap
		if (step.role === 'model') {
			pending = [...step.tools]
			if (next === undefined) active = modelLatencyMs(step)
			else if (nextWakes) active = Math.min(gap, modelLatencyMs(step))
		} else if (step.role === 'tool') {
			state = 'tool'
			if (nextWakes) active = Math.min(gap, TOOL_STEP_CAP_MS)
		} else if (nextWakes) {
			active = 0
		}

		const start = step.at
		const end = start + active
		endedAt = Math.max(endedAt ?? end, end)
		if (state === 'tool') {
			const intent = pending.shift()
			const call: ToolCall = {
				thread: 0,
				tool: intent?.name ?? 'unknown',
				start,
				end: next === undefined ? null : end,
				resultChars: step.chars,
				isError: step.isError,
				...intent?.shell,
			}
			if (step.running) call.background = true
			toolCalls.push(call)
			if (intent?.skill != null) skills.push({ name: intent.skill, at: start, thread: 0 })
			if (step.isError) errors.push({ at: start, thread: 0, kind: 'tool_error' })
			if (end > start) slices.push({ state, start, end, call: toolCalls.length - 1 })
		} else if (end > start) {
			const answering = step.role === 'model' ? model : next?.step.role === 'model' ? next.model : undefined
			slices.push({ state, start, end, ...(answering === undefined ? {} : { model: answering }) })
		}
		if (nextWakes && next.step.at > end) {
			slices.push({ state: 'wait_input', start: end, end: next.step.at, wokenBy: next.step.wake!.wake, wakeDetail: next.step.wake!.detail })
		}
	}
	return { slices: mergeSlices(slices), toolCalls, skills, errors, endedAt }
}

// ---------- Session assembly ----------

interface SummaryRow {
	cwd: string | null
}

function emptyTokens(): TokenTotals {
	return { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0 }
}

/**
 * The model that answered each step. A planner can omit `model`: it takes the nearest earlier planner's
 * model, else the nearest later one. Other steps take the model of the planner that follows them.
 */
function resolveModels(steps: readonly Step[]): string[] {
	const planners = steps.flatMap((step, position) => (step.role === 'model' ? [position] : []))
	const named = planners.filter((position) => steps[position]!.model !== null)
	const answers = new Map<number, string>()
	for (const position of planners) {
		const earlier = named.findLast((candidate) => candidate <= position)
		const later = named.find((candidate) => candidate >= position)
		const source = earlier ?? later
		answers.set(position, source === undefined ? 'unknown' : steps[source]!.model!)
	}
	let upcoming = 'unknown'
	const resolved: string[] = []
	for (let position = steps.length - 1; position >= 0; position -= 1) {
		upcoming = answers.get(position) ?? upcoming
		resolved[position] = upcoming
	}
	return resolved
}

function buildOrcaJoin(steps: readonly Step[], project: string): OrcaJoin {
	const dispatches = steps.flatMap((step) => step.dispatch ?? [])
	const taskIds = unique(dispatches.flatMap((d) => d.taskIds))
	const bot = project.startsWith('bot:') ? project.slice(4) : null
	const role: OrcaJoin['role'] = taskIds.length > 0 ? 'worker' : bot !== null ? 'bot_chat' : 'plain'
	return {
		taskIds,
		dispatchIds: unique(dispatches.flatMap((d) => d.dispatchIds)),
		orcaSessionId: dispatches.find((d) => d.orcaSessionId !== null)?.orcaSessionId ?? null,
		role,
		bot: role === 'worker' ? null : bot,
	}
}

export function buildSession(transcript: Transcript, summary: SummaryRow | undefined, repos: readonly RepoRoot[]): SessionFact | null {
	const { steps } = transcript
	const first = steps[0]
	if (first === undefined) return null
	const { sessionId } = transcript
	const cwd = summary?.cwd ?? null
	const { project, worktree } = resolveProject(cwd, repos)
	const models = resolveModels(steps)
	const timeline = buildTimeline(steps, models)
	const endedAt = timeline.endedAt
	if (endedAt === null) return null

	const requests: RequestPoint[] = []
	const usageByModel = new Map<string, ModelUsage>()
	for (const [position, step] of steps.entries()) {
		if (step.usage === null) continue
		const model = models[position]!
		// input_tokens excludes cached tokens: cache_read_tokens exceeds it on most requests.
		requests.push({
			at: step.at,
			thread: 0,
			model,
			costUsd: null,
			promptTokens: step.usage.input + step.usage.cacheRead,
			cacheReadTokens: step.usage.cacheRead,
			outputTokens: step.usage.output,
			skill: null,
		})
		const usage = usageByModel.get(model) ?? { model, requests: 0, tokens: emptyTokens(), costUsd: null }
		usage.requests += 1
		usage.tokens.uncached += step.usage.input
		usage.tokens.cacheRead += step.usage.cacheRead
		usage.tokens.output += step.usage.output
		usageByModel.set(model, usage)
	}

	const startedAt = first.at
	const prompts = requests.map((request) => request.promptTokens)
	const thread: ThreadFact = {
		threadId: sessionId,
		kind: 'main',
		agentType: null,
		parentToolUseId: null,
		startedAt,
		endedAt,
		models: [...usageByModel.values()],
		requests: requests.length,
		firstPromptTokens: prompts[0] ?? 0,
		maxPromptTokens: prompts.length === 0 ? 0 : Math.max(...prompts),
		compactions: 0,
		cacheBreaks: 0,
		cacheWasteUsd: 0,
	}
	return {
		provider: 'gemini',
		sessionId,
		file: transcript.file,
		cwd,
		project,
		worktree,
		branch: null,
		startedAt,
		endedAt,
		orca: buildOrcaJoin(steps, project),
		firstUserChars: steps.find((step) => step.role === 'user')?.chars ?? 0,
		catalogSkills: null,
		threads: [thread],
		requests,
		toolCalls: timeline.toolCalls,
		timeline: timeline.slices,
		skills: timeline.skills,
		compactions: [],
		cacheBreaks: [],
		errors: timeline.errors,
	}
}

// ---------- Stores ----------

const GEMINI_HOME = join(homedir(), '.gemini')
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

function readSummaries(store: string): Map<string, SummaryRow> {
	const rows = new Map<string, SummaryRow>()
	let db: DatabaseSync
	try {
		db = new DatabaseSync(join(GEMINI_HOME, store, 'conversation_summaries.db'), { readOnly: true })
	} catch {
		return rows
	}
	try {
		for (const row of db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all()) {
			if (typeof row.conversation_id === 'string') rows.set(row.conversation_id, { cwd: workspaceOf(row.workspace_uris) })
		}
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

interface Collected {
	sessions: SessionFact[]
	badLines: { file: string; line: number }[]
}

async function collectSessions(since: EpochMs, repos: readonly RepoRoot[]): Promise<Collected> {
	const sessions: SessionFact[] = []
	const badLines: Collected['badLines'] = []
	const seen = new Set<string>()
	for (const store of STORES) {
		const summaries = readSummaries(store)
		const brain = join(GEMINI_HOME, store, 'brain')
		for (const conversation of await readdirOrEmpty(brain)) {
			if (seen.has(conversation)) continue
			const file = join(brain, conversation, '.system_generated', 'logs', 'transcript.jsonl')
			let modified: number
			try {
				modified = (await stat(file)).mtimeMs
			} catch {
				continue
			}
			if (modified < since) continue
			seen.add(conversation)
			const transcript = await readTranscript(conversation, file)
			for (const line of transcript.badLines) badLines.push({ file, line })
			const session = buildSession(transcript, summaries.get(conversation), repos)
			if (session !== null && session.endedAt >= since) sessions.push(session)
		}
	}
	sessions.sort((a, b) => a.startedAt - b.startedAt)
	return { sessions, badLines }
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

type AttachMethod = 'id_on_line' | 'id_nearby' | 'id_in_file' | 'time_overlap'

interface QuotaEvent {
	at: EpochMs
	resetsAtMs: EpochMs | null
	file: string
	sessionId: string | null
	method: AttachMethod | null
}

/** glog stamps carry no year and use local time: take the year from the file's mtime, one back if that lands after it. */
function glogEpoch(match: RegExpExecArray, mtimeMs: number): EpochMs {
	const [month, day, hour, minute, second, milli] = match.slice(1).map(Number) as [number, number, number, number, number, number]
	const year = new Date(mtimeMs).getFullYear()
	const at = new Date(year, month - 1, day, hour, minute, second, milli).getTime()
	return at > mtimeMs + 86_400_000 ? new Date(year - 1, month - 1, day, hour, minute, second, milli).getTime() : at
}

function plausible(session: SessionFact, at: EpochMs): boolean {
	return at >= session.startedAt - SESSION_START_SLACK_MS && at <= session.endedAt + SESSION_END_SLACK_MS
}

function nearestByTime(sessions: readonly SessionFact[], at: EpochMs): SessionFact | null {
	let best: SessionFact | null = null
	let bestDistance = Number.POSITIVE_INFINITY
	for (const session of sessions) {
		if (!plausible(session, at)) continue
		const distance = at < session.startedAt ? session.startedAt - at : Math.max(0, at - session.endedAt)
		if (distance < bestDistance || (distance === bestDistance && session.startedAt > (best?.startedAt ?? 0))) {
			best = session
			bestDistance = distance
		}
	}
	return best
}

export async function readQuotaEvents(since: EpochMs, sessions: readonly SessionFact[], home: string = GEMINI_HOME): Promise<QuotaEvent[]> {
	const byId = new Map(sessions.map((session) => [session.sessionId, session]))
	const dir = join(home, 'antigravity-cli', 'log')
	const events: QuotaEvent[] = []
	for (const name of (await readdirOrEmpty(dir)).filter((entry) => entry.endsWith('.log')).sort()) {
		const path = join(dir, name)
		const { mtimeMs } = await stat(path)
		if (mtimeMs < since) continue
		const lines = (await readFile(path, 'utf8')).split('\n')
		const idsInFile = new Set(lines.flatMap((line) => (line.match(UUID) ?? []).filter((id) => byId.has(id))))
		let lastSeen: { sessionId: string; at: EpochMs } | null = null
		const recent = new Map<string | null, { event: QuotaEvent; lastAt: EpochMs }>()
		for (const line of lines) {
			const time = GLOG_TIME.exec(line)
			if (time === null) continue
			const at = glogEpoch(time, mtimeMs)
			const lineSessions = (line.match(UUID) ?? []).filter((id) => byId.has(id))
			if (line.includes('ResourceExhausted')) {
				if (at >= since) {
					const resets = RESETS_IN.exec(line)
					const resetSec = resets === null ? 0 : Number(resets[1] ?? 0) * 3600 + Number(resets[2] ?? 0) * 60 + Number(resets[3] ?? 0)
					let sessionId: string | null = null
					let method: AttachMethod | null = null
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
						const event: QuotaEvent = { at, resetsAtMs, file: name, sessionId, method }
						events.push(event)
						recent.set(sessionId, { event, lastAt: at })
					}
				}
			}
			if (lineSessions.length > 0) lastSeen = { sessionId: lineSessions[0]!, at }
		}
	}
	return events
}

function attachQuotaEvents(events: readonly QuotaEvent[], sessions: readonly SessionFact[]): void {
	const byId = new Map(sessions.map((session) => [session.sessionId, session]))
	for (const event of events) {
		const session = event.sessionId === null ? undefined : byId.get(event.sessionId)
		if (session === undefined) continue
		const error: ErrorEvent = { at: event.at, thread: 0, kind: 'quota_rejected' }
		if (event.resetsAtMs !== null) error.resetsAtMs = event.resetsAtMs
		session.errors.push(error)
		session.errors.sort((a, b) => a.at - b.at)
	}
}

// ---------- Summary ----------

const MINUTE_MS = 60_000

function minutes(ms: number): string {
	return (ms / MINUTE_MS).toFixed(1)
}

function stamp(at: EpochMs): string {
	return new Date(at).toISOString().replace('T', ' ').slice(0, 19)
}

function table(header: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
	const all = [header, ...rows.map((row) => row.map(String))]
	const widths = header.map((_, column) => Math.max(...all.map((row) => row[column]!.length)))
	return all.map((row) => row.map((cell, column) => (column < 3 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join('  ')).join('\n')
}

function stateMs(session: SessionFact, state: SliceState): number {
	return session.timeline.filter((slice) => slice.state === state).reduce((sum, slice) => sum + slice.end - slice.start, 0)
}

function toolKey(call: ToolCall): string {
	return call.tool === 'run_command' ? `${call.program ?? 'other'}${call.sub === undefined ? '' : ` ${call.sub}`}` : call.tool
}

function printSummary(sessions: readonly SessionFact[], events: readonly QuotaEvent[], badLines: Collected['badLines']): void {
	const groups = new Map<string, SessionFact[]>()
	for (const session of sessions) {
		const key = `${new Date(session.startedAt).toISOString().slice(0, 10)}\t${session.project}\t${session.worktree ?? '-'}`
		groups.set(key, [...(groups.get(key) ?? []), session])
	}
	const rows = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, group]) => {
		const [day, project, worktree] = key.split('\t') as [string, string, string]
		const sum = (pick: (session: SessionFact) => number) => group.reduce((total, session) => total + pick(session), 0)
		const tokens = (pick: (usage: TokenTotals) => number) => sum((session) => session.threads.flatMap((thread) => thread.models).reduce((total, model) => total + pick(model.tokens), 0))
		return [
			day,
			project,
			worktree,
			group.length,
			sum((session) => session.requests.length),
			tokens((usage) => usage.uncached),
			tokens((usage) => usage.cacheRead),
			tokens((usage) => usage.output),
			minutes(sum((session) => session.endedAt - session.startedAt)),
			minutes(sum((session) => stateMs(session, 'model'))),
			minutes(sum((session) => stateMs(session, 'tool'))),
			minutes(sum((session) => stateMs(session, 'wait_input'))),
			sum((session) => session.errors.filter((error) => error.kind === 'quota_rejected').length),
		]
	})
	console.log(table(['day(UTC)', 'project', 'worktree', 'runs', 'calls', 'input', 'cached', 'output', 'wall_min', 'model_min', 'tool_min', 'wait_min', 'quota'], rows))

	const wakes = new Map<string, { count: number; ms: number }>()
	for (const session of sessions) {
		for (const slice of session.timeline) {
			if (slice.state !== 'wait_input') continue
			const key = `${slice.wokenBy}/${slice.wakeDetail}`
			const entry = wakes.get(key) ?? { count: 0, ms: 0 }
			entry.count += 1
			entry.ms += slice.end - slice.start
			wakes.set(key, entry)
		}
	}
	console.log('\nwake sources (waits)')
	console.log(table(['wokenBy/detail', '', '', 'waits', 'minutes'], [...wakes].sort((a, b) => b[1].count - a[1].count).map(([key, entry]) => [key, '', '', entry.count, minutes(entry.ms)])))

	console.log('\nquota events')
	const byId = new Map(sessions.map((session) => [session.sessionId, session]))
	for (const event of events) {
		const session = event.sessionId === null ? undefined : byId.get(event.sessionId)
		const resume = session?.timeline.find((slice) => slice.state === 'wait_input' && slice.end > event.at)?.end
		const idle = resume === undefined ? 'no later wake' : `${minutes(resume - event.at)} min to next wake`
		const resets = event.resetsAtMs === null ? 'reset unknown' : `resets in ${minutes(event.resetsAtMs - event.at)} min`
		console.log(`${stamp(event.at)}Z  ${session === undefined ? 'unattached' : `${session.sessionId.slice(0, 8)} ${session.project}/${session.worktree ?? '-'}`}  via ${event.method ?? '-'}  ${resets}  ${idle}`)
	}

	const byTool = new Map<string, { calls: number; ms: number }>()
	for (const call of sessions.flatMap((session) => session.toolCalls)) {
		const entry = byTool.get(toolKey(call)) ?? { calls: 0, ms: 0 }
		entry.calls += 1
		entry.ms += call.end === null ? 0 : call.end - call.start
		byTool.set(toolKey(call), entry)
	}
	console.log('\ntop tool keys by minutes')
	console.log(table(['key', '', '', 'calls', 'minutes'], [...byTool].sort((a, b) => b[1].ms - a[1].ms).slice(0, 10).map(([key, entry]) => [key, '', '', entry.calls, minutes(entry.ms)])))

	const requests = sessions.flatMap((session) => session.requests)
	const exceeds = requests.filter((request) => request.cacheReadTokens > request.promptTokens - request.cacheReadTokens).length
	console.log(`\ncache_read_tokens > input_tokens on ${exceeds} of ${requests.length} requests`)
	console.log(`unparseable lines ${badLines.length}`)
	for (const { file, line } of badLines) console.log(`  ${file.replace(homedir(), '~')} line ${line}`)
}

// ---------- Main ----------

/** Without Orca the collector still works: projects then resolve from cwd paths only. */
async function loadRepos(): Promise<RepoRoot[]> {
	try {
		return await listOrcaRepos()
	} catch {
		console.error('orca repo list failed; resolving projects from cwd paths only')
		return []
	}
}

async function main(): Promise<void> {
	const startedClock = performance.now()
	const argv = process.argv.slice(2)
	const since = parseSince(argValue(argv, '--since'))
	const repos = await loadRepos()
	const { sessions, badLines } = await collectSessions(since, repos)
	const events = await readQuotaEvents(since, sessions)
	attachQuotaEvents(events, sessions)

	const file: SessionsFile = { provider: 'gemini', collectedAt: Date.now(), since, sessions }
	console.log(`wrote ${await writeProcessFile('gemini-sessions.json', file)}  sessions ${sessions.length}`)
	if (argv.includes('--summary')) printSummary(sessions, events, badLines)
	console.error(`done in ${((performance.now() - startedClock) / 1000).toFixed(1)}s`)
}

if (isMainModule(import.meta.url)) await main()
