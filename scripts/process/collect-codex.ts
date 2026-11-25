import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { extractBashProgramKey } from '../../src/adapters/claude.ts'
import { argValue, isMainModule, listOrcaRepos, parseSince, resolveProject, writeProcessFile } from './shared.ts'
import type { RepoRoot } from './shared.ts'
import type {
	CodexLimitHit,
	CodexSessionFacts,
	CodexWindowBurn,
	CompactionEvent,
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

// ---------- raw record boundary ----------
// Parsers below turn one rollout record into a typed event and keep only lengths, names, ids,
// classes, and times. Message text, tool input, and tool output never leave a parser.

type Rec = Record<string, unknown>

function isRec(value: unknown): value is Rec {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null
}

function num(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function arr(value: unknown): unknown[] {
	return Array.isArray(value) ? value : []
}

export interface Usage {
	input: number
	cached: number
	output: number
	reasoning: number
}

export interface RateWindow {
	minutes: number
	usedPct: number
	resetsAt: EpochMs
}

export interface TokenCountFacts {
	total: Usage | null
	last: Usage | null
	windows: RateWindow[]
	planType: string | null
}

export interface SessionMeta {
	id: string
	cwd: string | null
	branch: string | null
	originator: string | null
	source: string | null
	threadSource: string | null
	parentThreadId: string | null
	historyStart: number | null
}

export interface ClockTime {
	hour: number
	minute: number
	month: number | null
	day: number | null
}

export interface ShellFacts {
	program: string
	sub?: string
	sleepSec: number | null
	cliModel?: string
}

export type UserClass = 'dispatch' | 'orca_message' | 'human' | 'system'

export interface UserFacts {
	chars: number
	cls: UserClass
	reviewLike: boolean
	taskIds: string[]
	dispatchIds: string[]
	orcaSessionId: string | null
}

export type ScriptHeader = 'completed' | 'failed' | 'running'

export interface CallFacts {
	name: string
	/** Tool name as the report sees it: the call name, or `mcp:<server>`. */
	tool: string
	shell: ShellFacts | null
	sleepSec: number | null
	browserVia: string | null
	repoWrite: boolean
}

export type CodexEvent =
	| { kind: 'meta'; at: EpochMs; meta: SessionMeta }
	| { kind: 'turn_context'; at: EpochMs; model: string | null; cwd: string | null }
	| { kind: 'turn_start'; at: EpochMs; trigger: string | null }
	| { kind: 'turn_end'; at: EpochMs; aborted: boolean; errorCode: string | null; resetClock: ClockTime | null }
	| { kind: 'usage_record'; at: EpochMs; usage: Usage }
	| { kind: 'token_count'; at: EpochMs; count: TokenCountFacts }
	| { kind: 'call'; at: EpochMs; callId: string; call: CallFacts }
	| { kind: 'call_output'; at: EpochMs; callId: string; chars: number; header: ScriptHeader | null }
	| { kind: 'command'; at: EpochMs; start: EpochMs; end: EpochMs; shell: ShellFacts; failed: boolean }
	| { kind: 'mcp_item'; at: EpochMs; start: EpochMs; end: EpochMs; server: string; isError: boolean }
	| { kind: 'file_change'; at: EpochMs; start: EpochMs; end: EpochMs; repoWrite: boolean }
	| { kind: 'user_message'; at: EpochMs; origin: 'item' | 'response' | 'event'; user: UserFacts }
	| { kind: 'agent_message'; at: EpochMs; user: UserFacts }
	| { kind: 'skills_catalog'; at: EpochMs; count: number }
	| { kind: 'skill_use'; at: EpochMs; name: string }
	| { kind: 'compacted'; at: EpochMs }

export function parseUsage(value: unknown): Usage | null {
	if (!isRec(value)) return null
	const input = num(value.input_tokens)
	const output = num(value.output_tokens)
	if (input === null || output === null) return null
	return {
		input,
		cached: num(value.cached_input_tokens) ?? 0,
		output,
		reasoning: num(value.reasoning_output_tokens) ?? 0,
	}
}

function sameUsage(a: Usage, b: Usage): boolean {
	return a.input === b.input && a.cached === b.cached && a.output === b.output && a.reasoning === b.reasoning
}

function parseRateWindow(value: unknown): RateWindow | null {
	if (!isRec(value)) return null
	const minutes = num(value.window_minutes)
	const usedPct = num(value.used_percent)
	const resetsAt = num(value.resets_at)
	if (minutes === null || minutes <= 0 || usedPct === null || resetsAt === null) return null
	return { minutes, usedPct, resetsAt: resetsAt * 1000 }
}

export function parseTokenCount(payload: Rec): TokenCountFacts {
	const info = isRec(payload.info) ? payload.info : null
	const limits = isRec(payload.rate_limits) ? payload.rate_limits : null
	const windows = [parseRateWindow(limits?.primary), parseRateWindow(limits?.secondary)]
	return {
		total: parseUsage(info?.total_token_usage),
		last: parseUsage(info?.last_token_usage),
		windows: windows.filter((window): window is RateWindow => window !== null),
		planType: str(limits?.plan_type),
	}
}

export function parseSessionMeta(payload: Rec): SessionMeta | null {
	const id = str(payload.id)
	if (id === null) return null
	const git = isRec(payload.git) ? payload.git : null
	const source = payload.source
	const threadSpawn = isRec(source) && isRec(source.subagent) && isRec(source.subagent.thread_spawn) ? source.subagent.thread_spawn : null
	return {
		id,
		cwd: str(payload.cwd),
		branch: str(git?.branch),
		originator: str(payload.originator),
		source: typeof source === 'string' ? source : isRec(source) ? (Object.keys(source)[0] ?? null) : null,
		threadSource: str(payload.thread_source),
		parentThreadId: str(payload.parent_thread_id) ?? str(threadSpawn?.parent_thread_id),
		historyStart: num(payload.subagent_history_start_ordinal),
	}
}

/** The usage-limit message ends with `try again at 5:58 PM.` or `at Nov 29th, 2:12 PM.` in the machine's local time. */
const RESET_CLOCK =
	/try again at (?:(?<month>[A-Z][a-z]{2})[a-z]* (?<day>\d{1,2})(?:st|nd|rd|th)?,? )?(?<hour>\d{1,2}):(?<minute>\d{2}) ?(?<half>[AP]M)/i
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

export function parseResetClock(message: string): ClockTime | null {
	const match = RESET_CLOCK.exec(message)
	const groups = match?.groups
	if (groups === undefined) return null
	const month = groups.month === undefined ? -1 : MONTHS.indexOf(groups.month.toLowerCase())
	const hour12 = Number(groups.hour) % 12
	return {
		hour: groups.half.toUpperCase() === 'PM' ? hour12 + 12 : hour12,
		minute: Number(groups.minute),
		month: month === -1 ? null : month,
		day: groups.day === undefined ? null : Number(groups.day),
	}
}

/** Resolves a local wall-clock time to the first such moment after `afterMs`. `offsetMin` is local minus UTC. */
export function resolveClock(clock: ClockTime, afterMs: EpochMs, offsetMin: number): EpochMs {
	const shifted = new Date(afterMs + offsetMin * 60_000)
	const year = shifted.getUTCFullYear()
	const month = clock.month ?? shifted.getUTCMonth()
	const day = clock.day ?? shifted.getUTCDate()
	let local = Date.UTC(year, month, day, clock.hour, clock.minute)
	const shiftedMs = shifted.getTime()
	if (local <= shiftedMs) {
		local = clock.day === null ? local + 86_400_000 : Date.UTC(year + 1, month, day, clock.hour, clock.minute)
	}
	return local - offsetMin * 60_000
}

/** Rollout names carry local wall-clock time while records carry UTC. */
export function localOffsetMinutes(file: string, firstAt: EpochMs): number {
	const match = /rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-/.exec(basename(file))
	if (match === null) return 0
	const [, y, mo, d, h, mi, s] = match.map(Number)
	return Math.round((Date.UTC(y, mo - 1, d, h, mi, s) - firstAt) / 900_000) * 15
}

const WRITE_PATH_EXEMPT = /^(?:\/private)?\/tmp\/|^\/var\/folders\/|\/scratchpad\//

function isRepoPath(path: string): boolean {
	return !WRITE_PATH_EXEMPT.test(path)
}

const SUBCOMMAND_PROGRAMS: ReadonlySet<string> = new Set(['gh', 'git', 'orca', 'codex', 'npm', 'bun', 'pnpm'])
const SHELL_WRAPPER = /(?:^|\/)(?:ba|z|da)?sh$/
const SLEEP_ARG = /\b(?:sleep|timeout)\s+(\d+(?:\.\d+)?)([smhd]?)/g
const SLEEP_UNIT_SEC: Readonly<Record<string, number>> = { '': 1, s: 1, m: 60, h: 3600, d: 86_400 }
const CLI_MODEL = /\b(?:codex|claude)\b[^|;&\n]*?\s(?:-m|--model)[ =]['"]?([\w.:/-]+)/

export function shellScriptOf(command: readonly string[]): string {
	const [shell, flag, script] = command
	if (command.length === 3 && shell !== undefined && SHELL_WRAPPER.test(shell) && /^-\w*c$/.test(flag ?? '') && script !== undefined) return script
	return command.join(' ')
}

function subcommandWords(script: string, program: string): string | undefined {
	for (const segment of script.split(/&&|\|\||;|\n|\|/)) {
		const tokens = segment.trim().split(/\s+/)
		const at = tokens.findIndex((token) => token.split('/').pop() === program)
		if (at === -1) continue
		const words: string[] = []
		for (const token of tokens.slice(at + 1)) {
			if (token.startsWith('-')) continue
			if (!/^[a-z][a-z0-9:-]*$/.test(token) || words.length === 2) break
			words.push(token)
		}
		return words.length > 0 ? words.join(' ') : undefined
	}
	return undefined
}

function maxSleepSec(script: string): number | null {
	let longest: number | null = null
	for (const match of script.matchAll(SLEEP_ARG)) {
		const seconds = Number(match[1]) * (SLEEP_UNIT_SEC[match[2]] ?? 1)
		if (longest === null || seconds > longest) longest = seconds
	}
	return longest
}

export function parseShellScript(script: string): ShellFacts {
	const program = extractBashProgramKey(script).key
	const facts: ShellFacts = { program, sleepSec: maxSleepSec(script) }
	if (SUBCOMMAND_PROGRAMS.has(program)) {
		const sub = subcommandWords(script, program)
		if (sub !== undefined) facts.sub = sub
	}
	const cliModel = CLI_MODEL.exec(script)?.[1]
	if (cliModel !== undefined) facts.cliModel = cliModel
	return facts
}

/** First match wins. `playwright` is last because its patterns also appear in CDP and CLI-driven code. */
const BROWSER_CODE_SIGNALS: readonly { via: string; pattern: RegExp }[] = [
	{ via: 'orca_browser', pattern: /\borca\s+(?:browser|tab)\b/ },
	{ via: 'agent_browser', pattern: /\b(?:agent|ego)-browser\b/ },
	{ via: 'cdp', pattern: /\bnewCDPSession\b|\bpage\.cdp\(|--remote-debugging-port/ },
	{
		via: 'playwright',
		pattern: /\bchromium\.launch\b|\bplaywright\b|\.newPage\(|\bpage\.(?:goto|getByRole|getByText|getByLabel|locator|screenshot|waitForSelector)\(/,
	},
]

/** Servers whose tools drive a browser or the desktop on their own. `node_repl` only counts when its code shows it. */
const BROWSER_MCP_SERVERS: ReadonlySet<string> = new Set(['computer_use', 'cua_repl', 'glance', 'playwright', 'browser', 'chrome_devtools', 'puppeteer'])

function browserViaCode(code: string): string | null {
	return BROWSER_CODE_SIGNALS.find((signal) => signal.pattern.test(code))?.via ?? null
}

function mcpServerOf(namespace: string | null): string | null {
	if (namespace === null || !namespace.startsWith('mcp__')) return null
	return namespace.slice('mcp__'.length).split('__')[0] || null
}

const SHELL_CALLS: ReadonlySet<string> = new Set(['exec_command', 'shell', 'local_shell'])
const DURATION_MS_CALLS: Readonly<Record<string, string>> = { sleep: 'duration_ms' }

function jsonRecord(text: string | null): Rec | null {
	if (text === null) return null
	try {
		const parsed: unknown = JSON.parse(text)
		return isRec(parsed) ? parsed : null
	} catch {
		return null
	}
}

function patchTouchesRepo(patch: string): boolean {
	for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
		if (isRepoPath(match[1].trim())) return true
	}
	return false
}

export function parseCall(payload: Rec): { callId: string; call: CallFacts } | null {
	const callId = str(payload.call_id)
	const name = str(payload.name)
	if (callId === null || name === null) return null
	const namespace = str(payload.namespace)
	const server = mcpServerOf(namespace)
	const input = str(payload.input) ?? str(payload.arguments) ?? ''
	const args = payload.type === 'function_call' ? jsonRecord(input) : null

	let shell: ShellFacts | null = null
	let sleepSec: number | null = null
	if (SHELL_CALLS.has(name)) {
		const cmd = args?.cmd ?? args?.command
		const script = typeof cmd === 'string' ? cmd : Array.isArray(cmd) ? shellScriptOf(cmd.map(String)) : null
		if (script !== null) shell = parseShellScript(script)
	}
	const durationKey = DURATION_MS_CALLS[name]
	const durationMs = durationKey === undefined ? null : num(args?.[durationKey])
	if (durationMs !== null) sleepSec = durationMs / 1000

	const mcpBrowser = server !== null && BROWSER_MCP_SERVERS.has(server) ? `mcp:${server}` : null
	const browserVia = mcpBrowser ?? browserViaCode(input)
	return {
		callId,
		call: {
			name,
			tool: server === null ? name : `mcp:${server}`,
			shell,
			sleepSec,
			browserVia,
			repoWrite: name === 'apply_patch' && patchTouchesRepo(input),
		},
	}
}

function textChars(output: unknown): number {
	if (typeof output === 'string') return output.length
	return arr(output).reduce<number>((sum, part) => sum + (isRec(part) && typeof part.text === 'string' ? part.text.length : 0), 0)
}

const SCRIPT_HEADER = /^Script (completed|failed|running)\b/

export function parseCallOutput(payload: Rec): { callId: string; chars: number; header: ScriptHeader | null } | null {
	const callId = str(payload.call_id)
	if (callId === null) return null
	const output = payload.output
	const first = typeof output === 'string' ? output : (arr(output).find((part) => isRec(part) && typeof part.text === 'string') as Rec | undefined)?.text
	const header = typeof first === 'string' ? (SCRIPT_HEADER.exec(first)?.[1] as ScriptHeader | undefined) : undefined
	return { callId, chars: textChars(output), header: header ?? null }
}

interface UserClassRule {
	cls: UserClass
	pattern: RegExp
}

/** The Orca preamble and inbox notice are Orca-written text; anything else typed is `human`. */
const USER_CLASS_RULES: readonly UserClassRule[] = [
	{ cls: 'dispatch', pattern: /^\s*You are working inside Orca/ },
	{ cls: 'orca_message', pattern: /^\s*You have \d+ [\w ]*messages?\b/ },
]
const REVIEW_PROMPT = /\b(?:code[- ]review|review(?:er|ing)?|audit|critique|findings?|regressions?)\b/i
const TASK_ID = /\btask_[0-9a-f]{12}\b/g
const DISPATCH_ID = /\bctx_[0-9a-f]{12}\b/g
const ORCA_SESSION = /orca_session_id:\s*([0-9a-f-]{36})/

export function parseUserText(text: string, fallbackClass: UserClass = 'human'): UserFacts {
	const rule = USER_CLASS_RULES.find((candidate) => candidate.pattern.test(text))
	return {
		chars: text.length,
		cls: rule?.cls ?? fallbackClass,
		reviewLike: REVIEW_PROMPT.test(text),
		taskIds: [...new Set(text.match(TASK_ID) ?? [])],
		dispatchIds: [...new Set(text.match(DISPATCH_ID) ?? [])],
		orcaSessionId: ORCA_SESSION.exec(text)?.[1] ?? null,
	}
}

function joinedText(content: unknown, onlyIndexes?: ReadonlySet<number>): string {
	return arr(content)
		.map((part, index) => (isRec(part) && typeof part.text === 'string' && (onlyIndexes?.has(index) ?? true) ? part.text : ''))
		.join('')
}

function provenanceTypes(payload: Rec): (string | null)[] {
	const meta = isRec(payload.internal_chat_message_metadata_passthrough) ? payload.internal_chat_message_metadata_passthrough : null
	return arr(meta?.content_item_metadata).map((entry) => (isRec(entry) && isRec(entry.provenance) ? str(entry.provenance.type) : null))
}

const SKILL_ENTRY = /^- (?!`)[^\s:]+: /gm
const SKILL_BLOCK = /<skill>\s*<name>([^<]+)<\/name>/

function parseMessage(payload: Rec, at: EpochMs): CodexEvent | null {
	const role = str(payload.role)
	const provenance = provenanceTypes(payload)
	if (role === 'developer') {
		const catalog = arr(payload.content).findIndex(
			(part, index) => provenance[index] === 'skills' || (isRec(part) && typeof part.text === 'string' && part.text.startsWith('<skills_instructions>')),
		)
		if (catalog === -1) return null
		const count = (joinedText(payload.content, new Set([catalog])).match(SKILL_ENTRY) ?? []).length
		return count > 0 ? { kind: 'skills_catalog', at, count } : null
	}
	if (role !== 'user') return null
	const skill = SKILL_BLOCK.exec(joinedText(payload.content))?.[1]
	if (skill !== undefined) return { kind: 'skill_use', at, name: skill.trim() }
	const typed = new Set(provenance.flatMap((type, index) => (type === 'user' ? [index] : [])))
	if (typed.size === 0) return null
	return { kind: 'user_message', at, origin: 'response', user: parseUserText(joinedText(payload.content, typed)) }
}

function parseAgentMessage(payload: Rec, at: EpochMs): CodexEvent | null {
	const text = joinedText(payload.content)
	return text === '' ? null : { kind: 'agent_message', at, user: parseUserText(text, 'system') }
}

function parseCompleted(payload: Rec, at: EpochMs): CodexEvent | null {
	const item = isRec(payload.item) ? payload.item : null
	if (item === null) return null
	const start = num(payload.started_at_ms) ?? at
	const end = num(payload.completed_at_ms) ?? at
	switch (item.type) {
		case 'UserMessage':
			return { kind: 'user_message', at, origin: 'item', user: parseUserText(joinedText(item.content)) }
		case 'CommandExecution': {
			const command = arr(item.command).map(String)
			const status = str(item.status)
			const exit = num(item.exit_code)
			return { kind: 'command', at, start, end, shell: parseShellScript(shellScriptOf(command)), failed: status === 'failed' || (exit !== null && exit !== 0) }
		}
		case 'McpToolCall': {
			const result = isRec(item.result) ? item.result : null
			return { kind: 'mcp_item', at, start, end, server: str(item.server) ?? 'unknown', isError: result?.isError === true || str(item.status) === 'failed' }
		}
		case 'FileChange': {
			const paths = isRec(item.changes) ? Object.keys(item.changes) : []
			return { kind: 'file_change', at, start, end, repoWrite: paths.some(isRepoPath) }
		}
		default:
			return null
	}
}

function parseTurnEnd(payload: Rec, at: EpochMs, aborted: boolean): CodexEvent {
	const error = isRec(payload.error) ? payload.error : null
	const message = str(error?.message)
	return {
		kind: 'turn_end',
		at,
		aborted,
		errorCode: error === null ? null : (str(error.codex_error_info) ?? 'other'),
		resetClock: message === null ? null : parseResetClock(message),
	}
}

type Parser = (payload: Rec, at: EpochMs) => CodexEvent | null

/** Keyed by `type` or `type/payload.type`. Unlisted record types carry nothing the diagnosis reads. */
const PARSERS: Readonly<Record<string, Parser>> = {
	session_meta: (payload, at) => {
		const meta = parseSessionMeta(payload)
		return meta === null ? null : { kind: 'meta', at, meta }
	},
	turn_context: (payload, at) => ({ kind: 'turn_context', at, model: str(payload.model), cwd: str(payload.cwd) }),
	'event_msg/task_started': (payload, at) => ({
		kind: 'turn_start',
		at,
		trigger: str(isRec(payload.turn_attribution) ? payload.turn_attribution.turn_trigger : null),
	}),
	'event_msg/task_complete': (payload, at) => parseTurnEnd(payload, at, false),
	'event_msg/turn_aborted': (payload, at) => parseTurnEnd(payload, at, true),
	'event_msg/token_count': (payload, at) => ({ kind: 'token_count', at, count: parseTokenCount(payload) }),
	token_usage_record: (payload, at) => {
		const usage = parseUsage(payload.usage)
		return usage === null ? null : { kind: 'usage_record', at, usage }
	},
	'event_msg/item_completed': parseCompleted,
	'event_msg/user_message': (payload, at) => {
		const text = str(payload.message)
		return text === null ? null : { kind: 'user_message', at, origin: 'event', user: parseUserText(text) }
	},
	'response_item/function_call': (payload, at) => {
		const parsed = parseCall(payload)
		return parsed === null ? null : { kind: 'call', at, ...parsed }
	},
	'response_item/custom_tool_call': (payload, at) => {
		const parsed = parseCall(payload)
		return parsed === null ? null : { kind: 'call', at, ...parsed }
	},
	'response_item/function_call_output': (payload, at) => {
		const parsed = parseCallOutput(payload)
		return parsed === null ? null : { kind: 'call_output', at, ...parsed }
	},
	'response_item/custom_tool_call_output': (payload, at) => {
		const parsed = parseCallOutput(payload)
		return parsed === null ? null : { kind: 'call_output', at, ...parsed }
	},
	'response_item/message': parseMessage,
	'response_item/agent_message': parseAgentMessage,
	compacted: (_payload, at) => ({ kind: 'compacted', at }),
}

const SUBTYPED_ENVELOPES: ReadonlySet<string> = new Set(['event_msg', 'response_item'])
/** Record types that are large or irrelevant; rejected on the line prefix before `JSON.parse`. */
const SKIPPED_HEAD =
	/"type":"(?:world_state|realtime_item|inter_agent_communication_metadata)"|"payload":\{"type":"(?:reasoning|additional_tools|thread_settings_applied|compaction)"/

export interface ParsedLine {
	ordinal: number
	event: CodexEvent
}

/** Returns `null` for a line that parses but carries nothing, and `'bad'` for a line that fails to parse. */
export function parseLine(line: string): ParsedLine | null | 'bad' {
	if (SKIPPED_HEAD.test(line.slice(0, 160))) return null
	let envelope: unknown
	try {
		envelope = JSON.parse(line)
	} catch {
		return 'bad'
	}
	if (!isRec(envelope) || !isRec(envelope.payload)) return null
	const type = str(envelope.type)
	const at = Date.parse(str(envelope.timestamp) ?? '')
	if (type === null || Number.isNaN(at)) return null
	const subtype = SUBTYPED_ENVELOPES.has(type) ? str(envelope.payload.type) : null
	const parser = PARSERS[subtype === null ? type : `${type}/${subtype}`]
	const event = parser?.(envelope.payload, at) ?? null
	return event === null ? null : { ordinal: num(envelope.ordinal) ?? 0, event }
}

// ---------- folding events into a session ----------

interface Turn {
	start: EpochMs
	end: EpochMs | null
	wake: WakeSource
	model: string | null
	user: UserFacts | null
}

interface CallDraft {
	callId: string
	call: CallFacts
	start: EpochMs
	end: EpochMs | null
	chars: number
	header: ScriptHeader | null
}

interface WindowSample {
	/** Time of the matched usage record; the lower window bound and request time. */
	at: EpochMs
	/** When the reading that carried this quota value was observed; the upper window bound and limit-hit time. */
	observedAt: EpochMs
	minutes: number
	usedPct: number
	resetsAt: EpochMs
	/** False for a quota reading with no request of this session behind it; its steps stay unattributed. */
	fromRequest: boolean
}

interface UserEvent {
	at: EpochMs
	origin: 'item' | 'response' | 'event'
	user: UserFacts
}

interface Folded {
	file: string
	meta: SessionMeta
	firstAt: EpochMs
	lastAt: EpochMs
	cwd: string | null
	badLines: number[]
	turns: Turn[]
	models: Map<string, ModelUsage>
	requests: RequestPoint[]
	drafts: CallDraft[]
	commands: Extract<CodexEvent, { kind: 'command' }>[]
	mcpItems: Extract<CodexEvent, { kind: 'mcp_item' }>[]
	fileChangeRepoWrites: number
	userEvents: UserEvent[]
	agentPrompt: UserFacts | null
	catalogSkills: number | null
	skills: SkillUse[]
	compactions: CompactionEvent[]
	errors: ErrorEvent[]
	samples: WindowSample[]
	planType: string | null
	limitHits: CodexLimitHit[]
	clocks: { at: EpochMs; clock: ClockTime }[]
	firstPromptTokens: number
	maxPromptTokens: number
}

/** The turn that started a run reads as `human`, a worker preamble as `dispatch`; harness-made turns as `system`. */
const TRIGGER_WAKE: Readonly<Record<string, WakeSource>> = {
	composer: 'human',
	queue: 'human',
	edit_user_message: 'human',
	exec: 'human',
	send_user_message_async_question: 'human',
	guardian_review: 'system',
	app_tool_create_thread: 'system',
}
const USER_CLASS_WAKE: Readonly<Record<UserClass, WakeSource | null>> = {
	dispatch: 'dispatch',
	orca_message: 'orca_message',
	human: null,
	system: 'system',
}
const AUTOMATION_SOURCES: ReadonlySet<string> = new Set(['automation', 'pull_request_fix_automation'])

const ERROR_KINDS: Readonly<Record<string, string>> = {
	usage_limit_exceeded: 'quota_rejected',
	server_overloaded: 'overloaded_529',
}
const LIMIT_ERRORS: ReadonlySet<string> = new Set(['usage_limit_exceeded'])

function newFolded(file: string, meta: SessionMeta, at: EpochMs): Folded {
	return {
		file,
		meta,
		firstAt: at,
		lastAt: at,
		cwd: meta.cwd,
		badLines: [],
		turns: [],
		models: new Map(),
		requests: [],
		drafts: [],
		commands: [],
		mcpItems: [],
		fileChangeRepoWrites: 0,
		userEvents: [],
		agentPrompt: null,
		catalogSkills: null,
		skills: [],
		compactions: [],
		errors: [],
		samples: [],
		planType: null,
		limitHits: [],
		clocks: [],
		firstPromptTokens: 0,
		maxPromptTokens: 0,
	}
}

interface Cursor {
	model: string | null
	prevTotal: Usage | null
	pendingUsage: { at: EpochMs; usage: Usage }[]
	drafts: Map<string, CallDraft>
	lastRequestPrompt: number
}

type Handlers = { [K in CodexEvent['kind']]: (state: Folded, cursor: Cursor, event: Extract<CodexEvent, { kind: K }>) => void }

const HANDLERS: Handlers = {
	meta: () => {},
	turn_context: (state, cursor, event) => {
		cursor.model = event.model ?? cursor.model
		state.cwd ??= event.cwd
		const turn = state.turns.at(-1)
		if (turn !== undefined) turn.model = cursor.model
	},
	turn_start: (state, cursor, event) => {
		const open = state.turns.at(-1)
		if (open !== undefined && open.end === null) open.end = event.at
		const wake = event.trigger === null ? 'system' : (TRIGGER_WAKE[event.trigger] ?? 'system')
		state.turns.push({ start: event.at, end: null, wake, model: cursor.model, user: null })
	},
	turn_end: (state, _cursor, event) => {
		const turn = state.turns.findLast((candidate) => candidate.end === null)
		if (turn !== undefined) turn.end = event.at
		if (event.aborted) state.errors.push({ at: event.at, thread: 0, kind: 'interrupted' })
		if (event.errorCode === null) return
		state.errors.push({ at: event.at, thread: 0, kind: ERROR_KINDS[event.errorCode] ?? 'api_error' })
		if (LIMIT_ERRORS.has(event.errorCode)) {
			state.limitHits.push({ at: event.at, resetsAt: null, source: 'error' })
			if (event.resetClock !== null) state.clocks.push({ at: event.at, clock: event.resetClock })
		}
	},
	usage_record: (_state, cursor, event) => {
		cursor.pendingUsage.push({ at: event.at, usage: event.usage })
	},
	token_count: (state, cursor, event) => {
		const { total, last, windows, planType } = event.count
		state.planType = planType ?? state.planType
		const repeated = total !== null && cursor.prevTotal !== null && sameUsage(cursor.prevTotal, total)
		if (total === null || last === null || repeated) {
			for (const window of windows) state.samples.push({ at: event.at, observedAt: event.at, ...window, fromRequest: false })
			return
		}
		cursor.prevTotal = total
		const matched = cursor.pendingUsage.findIndex((entry) => sameUsage(entry.usage, last))
		const at = matched === -1 ? event.at : cursor.pendingUsage[matched].at
		if (matched !== -1) cursor.pendingUsage.splice(0, matched + 1)
		for (const window of windows) state.samples.push({ at, observedAt: event.at, ...window, fromRequest: true })
		const model = cursor.model ?? 'unknown'
		state.requests.push({
			at,
			thread: 0,
			model,
			costUsd: null,
			promptTokens: last.input,
			cacheReadTokens: last.cached,
			outputTokens: last.output,
			skill: null,
		})
		if (state.firstPromptTokens === 0) state.firstPromptTokens = last.input
		state.maxPromptTokens = Math.max(state.maxPromptTokens, last.input)
		cursor.lastRequestPrompt = last.input
		const usage = state.models.get(model) ?? { model, requests: 0, tokens: emptyTokens(), costUsd: null }
		usage.requests += 1
		usage.tokens.uncached += last.input - last.cached
		usage.tokens.cacheRead += last.cached
		usage.tokens.output += last.output
		usage.tokens.reasoning += last.reasoning
		state.models.set(model, usage)
	},
	call: (state, cursor, event) => {
		const draft: CallDraft = { callId: event.callId, call: event.call, start: event.at, end: null, chars: 0, header: null }
		state.drafts.push(draft)
		cursor.drafts.set(event.callId, draft)
	},
	call_output: (_state, cursor, event) => {
		const draft = cursor.drafts.get(event.callId)
		if (draft === undefined || draft.end !== null) return
		draft.end = event.at
		draft.chars = event.chars
		draft.header = event.header
	},
	command: (state, _cursor, event) => {
		state.commands.push(event)
	},
	mcp_item: (state, _cursor, event) => {
		state.mcpItems.push(event)
	},
	file_change: (state, _cursor, event) => {
		if (event.repoWrite) state.fileChangeRepoWrites += 1
	},
	user_message: (state, _cursor, event) => {
		state.userEvents.push({ at: event.at, origin: event.origin, user: event.user })
	},
	agent_message: (state, _cursor, event) => {
		state.agentPrompt ??= event.user
	},
	skills_catalog: (state, _cursor, event) => {
		state.catalogSkills ??= event.count
	},
	skill_use: (state, _cursor, event) => {
		state.skills.push({ name: event.name, at: event.at, thread: 0 })
	},
	compacted: (state, cursor, event) => {
		state.compactions.push({ at: event.at, thread: 0, trigger: null, preTokens: cursor.lastRequestPrompt || null, postTokens: null })
	},
}

function emptyTokens(): TokenTotals {
	return { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0 }
}

function dispatchEvent(state: Folded, cursor: Cursor, event: CodexEvent): void {
	const handler = HANDLERS[event.kind] as (state: Folded, cursor: Cursor, event: CodexEvent) => void
	handler(state, cursor, event)
}

/** User messages come three ways; prefer the `UserMessage` item and fall back only when a rollout has none. */
function selectUserEvents(events: readonly UserEvent[]): UserEvent[] {
	for (const origin of ['item', 'response', 'event'] as const) {
		const chosen = events.filter((event) => event.origin === origin)
		if (chosen.length > 0) return chosen
	}
	return []
}

// ---------- tool calls and timeline ----------

const WINDOW_SLACK_MS = 100

function attachByTime<T extends { start: EpochMs; end: EpochMs }>(drafts: readonly CallDraft[], items: readonly T[]): Map<CallDraft, T[]> {
	const attached = new Map<CallDraft, T[]>()
	for (const item of items) {
		let low = 0
		let high = drafts.length - 1
		let found = -1
		while (low <= high) {
			const mid = (low + high) >> 1
			if (drafts[mid].start <= item.start + WINDOW_SLACK_MS) {
				found = mid
				low = mid + 1
			} else high = mid - 1
		}
		const draft = found === -1 ? undefined : drafts[found]
		if (draft === undefined || item.start < draft.start - WINDOW_SLACK_MS) continue
		if (draft.end !== null && item.end > draft.end + WINDOW_SLACK_MS) continue
		const list = attached.get(draft) ?? []
		list.push(item)
		attached.set(draft, list)
	}
	return attached
}

function buildToolCalls(state: Folded): ToolCall[] {
	const commands = attachByTime(state.drafts, state.commands)
	const mcps = attachByTime(state.drafts, state.mcpItems)
	return state.drafts.map((draft): ToolCall => {
		const inner = commands.get(draft) ?? []
		const innerMcp = mcps.get(draft) ?? []
		const dominant = inner.reduce<(typeof inner)[number] | null>((best, item) => (best === null || item.end - item.start > best.end - best.start ? item : best), null)
		const shell = draft.call.shell ?? dominant?.shell ?? null
		const sleeps = [draft.call.sleepSec, draft.call.shell?.sleepSec ?? null, ...inner.map((item) => item.shell.sleepSec)].filter((value): value is number => value !== null)
		const cliModel = shell?.cliModel ?? inner.find((item) => item.shell.cliModel !== undefined)?.shell.cliModel
		const onlyMcp = inner.length === 0 && innerMcp.length > 0 && draft.call.tool === draft.call.name
		const call: ToolCall = {
			thread: 0,
			tool: onlyMcp ? `mcp:${innerMcp[0].server}` : draft.call.tool,
			start: draft.start,
			end: draft.end,
			resultChars: draft.chars,
			// Call-level status only: a failing inner command (such as `rg` with no match) inside a completed script is not a failed call.
			isError: draft.header === 'failed' || innerMcp.some((item) => item.isError),
		}
		if (shell !== null) {
			call.program = shell.program
			if (shell.sub !== undefined) call.sub = shell.sub
		}
		if (sleeps.length > 0) call.sleepSec = Math.max(...sleeps)
		if (cliModel !== undefined) call.cliModel = cliModel
		if (draft.header === 'running') call.background = true
		const browserVia = draft.call.browserVia ?? (innerMcp.some((item) => BROWSER_MCP_SERVERS.has(item.server)) ? 'mcp' : null)
		if (browserVia !== null) {
			call.browser = true
			call.browserVia = browserVia
		}
		return call
	})
}

function pushSlice(slices: TimelineSlice[], slice: TimelineSlice): void {
	if (slice.end > slice.start) slices.push(slice)
}

/** Within one turn: tool intervals win, merged where they overlap; the rest is the model's time. */
function turnSlices(turn: Turn, end: EpochMs, calls: readonly ToolCall[]): TimelineSlice[] {
	const intervals = calls
		.flatMap((call, index) => {
			// An unanswered call belongs to the turn it started in; later turns must not inherit it as tool time.
			if (call.end === null && (call.start < turn.start || call.start >= end)) return []
			const start = Math.max(call.start, turn.start)
			const stop = Math.min(call.end ?? end, end)
			return stop > start ? [{ start, end: stop, call: index }] : []
		})
		.sort((a, b) => a.start - b.start)
	const groups: { start: EpochMs; end: EpochMs; call: number }[] = []
	for (const interval of intervals) {
		const last = groups.at(-1)
		if (last !== undefined && interval.start < last.end) {
			if (interval.end > last.end) {
				last.end = interval.end
				last.call = interval.call
			}
		} else groups.push({ ...interval })
	}
	const slices: TimelineSlice[] = []
	let cursor = turn.start
	const model = turn.model ?? undefined
	for (const group of groups) {
		pushSlice(slices, { state: 'model', start: cursor, end: group.start, ...(model === undefined ? {} : { model }) })
		pushSlice(slices, { state: 'tool', start: group.start, end: group.end, call: group.call })
		cursor = group.end
	}
	pushSlice(slices, { state: 'model', start: cursor, end, ...(model === undefined ? {} : { model }) })
	return slices
}

function buildTimeline(turns: readonly Turn[], calls: readonly ToolCall[], endedAt: EpochMs): TimelineSlice[] {
	const slices: TimelineSlice[] = []
	turns.forEach((turn, index) => {
		const next = turns[index + 1]
		const end = Math.min(turn.end ?? next?.start ?? endedAt, next?.start ?? endedAt)
		slices.push(...turnSlices(turn, end, calls))
		if (next !== undefined) pushSlice(slices, { state: 'wait_input', start: end, end: next.start, wokenBy: next.wake })
	})
	return slices
}

// ---------- session assembly ----------

interface KindSignals {
	threadSource: string | null
	browserCalls: number
	reviewPrompt: boolean
	repoWrites: number
}

type Kind = CodexSessionFacts['kind']

/** Ordered: the first matching row wins, so browser driving beats a review-sounding prompt. */
const KIND_RULES: readonly { kind: Kind; when: (signals: KindSignals) => boolean }[] = [
	{ kind: 'other', when: (signals) => signals.threadSource === 'guardian_review' },
	{ kind: 'browser_qa', when: (signals) => signals.browserCalls > 0 },
	{ kind: 'review', when: (signals) => signals.reviewPrompt && signals.repoWrites === 0 },
	{ kind: 'implementation', when: (signals) => signals.repoWrites > 0 },
]

function classifyKind(signals: KindSignals): Kind {
	return KIND_RULES.find((rule) => rule.when(signals))?.kind ?? 'other'
}

function windowBurn(samples: readonly WindowSample[]): CodexWindowBurn[] {
	const byWindow = new Map<number, WindowSample[]>()
	for (const sample of samples) {
		const list = byWindow.get(sample.minutes) ?? []
		list.push(sample)
		byWindow.set(sample.minutes, list)
	}
	return [...byWindow]
		.sort(([a], [b]) => a - b)
		.map(([windowMinutes, list]) => ({
			windowMinutes,
			startPct: list[0].usedPct,
			endPct: list[list.length - 1].usedPct,
			resetsAt: list[list.length - 1].resetsAt,
		}))
}

export interface SessionDraft {
	fact: SessionFact
	samples: WindowSample[]
	firstUser: UserFacts | null
}

export function foldSession(file: string, lines: readonly string[]): SessionDraft | null {
	let state: Folded | null = null
	const cursor: Cursor = { model: null, prevTotal: null, pendingUsage: [], drafts: new Map(), lastRequestPrompt: 0 }
	const bad: number[] = []
	lines.forEach((line, index) => {
		if (line === '') return
		const parsed = parseLine(line)
		if (parsed === 'bad') {
			bad.push(index + 1)
			return
		}
		if (parsed === null) return
		const { event, ordinal } = parsed
		if (state === null) {
			if (event.kind !== 'meta') return
			state = newFolded(file, event.meta, event.at)
			return
		}
		if (event.kind === 'meta') return
		if (ordinal < (state.meta.historyStart ?? 0)) {
			if (event.kind === 'skills_catalog') dispatchEvent(state, cursor, event)
			return
		}
		state.lastAt = Math.max(state.lastAt, event.at)
		dispatchEvent(state, cursor, event)
	})
	if (state === null) return null
	const folded: Folded = state
	folded.badLines = bad
	return assemble(folded)
}

function assemble(state: Folded): SessionDraft {
	const { meta } = state
	const userEvents = selectUserEvents(state.userEvents)
	const firstUserEvent = userEvents[0]
	const firstUser = firstUserEvent?.user ?? state.agentPrompt
	const toolCalls = buildToolCalls(state)
	const startedAt = state.turns[0]?.start ?? state.firstAt
	const endedAt = Math.max(state.lastAt, startedAt)
	const turns: Turn[] = state.turns.length > 0 ? state.turns : [{ start: startedAt, end: endedAt, wake: 'system', model: null, user: null }]
	const automated = meta.threadSource !== null && AUTOMATION_SOURCES.has(meta.threadSource)
	for (const turn of turns) {
		const wakeUser = userEvents.find((event) => event.at >= turn.start && event.at < (turn.end ?? Infinity))
		turn.user = wakeUser?.user ?? null
		if (turn.user !== null) turn.wake = USER_CLASS_WAKE[turn.user.cls] ?? (automated ? 'scheduled' : 'human')
	}
	const timeline = buildTimeline(turns, toolCalls, endedAt)

	const offset = localOffsetMinutes(state.file, state.firstAt)
	const limitHits: CodexLimitHit[] = state.limitHits.map((hit) => {
		const clock = state.clocks.find((entry) => entry.at === hit.at)?.clock
		return clock === undefined ? hit : { ...hit, resetsAt: resolveClock(clock, hit.at, offset) }
	})
	const maxed = new Map<number, EpochMs[]>()
	for (const sample of state.samples) {
		if (sample.usedPct < 100) continue
		const seen = maxed.get(sample.minutes) ?? []
		// One hit per reset window; repeated polls near the same reset time are one hit.
		if (seen.some((resetsAt) => Math.abs(resetsAt - sample.resetsAt) <= SAME_WINDOW_TOLERANCE_MS)) continue
		seen.push(sample.resetsAt)
		maxed.set(sample.minutes, seen)
		limitHits.push({ at: sample.observedAt, resetsAt: sample.resetsAt, source: 'used_percent' })
	}

	const browserCalls = toolCalls.filter((call) => call.browser === true).length
	const repoWrites = Math.max(state.fileChangeRepoWrites, state.drafts.filter((draft) => draft.call.repoWrite).length)
	const isChild = meta.threadSource === 'subagent' || meta.threadSource === 'guardian_review'
	const kind = classifyKind({ threadSource: meta.threadSource, browserCalls, reviewPrompt: firstUser?.reviewLike ?? false, repoWrites })
	const requests = state.requests
	const thread: ThreadFact = {
		threadId: meta.id,
		kind: 'main',
		agentType: meta.threadSource ?? meta.originator,
		parentToolUseId: null,
		startedAt,
		endedAt,
		models: [...state.models.values()],
		requests: requests.length,
		firstPromptTokens: state.firstPromptTokens,
		maxPromptTokens: state.maxPromptTokens,
		compactions: state.compactions.length,
		cacheBreaks: 0,
		cacheWasteUsd: 0,
	}
	const orca: OrcaJoin = {
		taskIds: firstUser?.taskIds ?? [],
		dispatchIds: firstUser?.dispatchIds ?? [],
		orcaSessionId: firstUser?.orcaSessionId ?? null,
		role: (firstUser?.taskIds.length ?? 0) > 0 ? 'worker' : 'plain',
		bot: null,
	}
	const codex: CodexSessionFacts = {
		originator: meta.originator,
		source: meta.source,
		threadSource: meta.threadSource,
		parentSessionId: isChild ? meta.parentThreadId : null,
		oneShot: meta.source === 'exec',
		kind,
		planType: state.planType,
		windowBurn: windowBurn(state.samples),
		hitLimit: limitHits.length > 0,
		limitHits,
		badLines: state.badLines,
	}
	const fact: SessionFact = {
		provider: 'codex',
		sessionId: meta.id,
		file: state.file,
		cwd: state.cwd,
		project: 'other',
		worktree: null,
		branch: meta.branch,
		startedAt,
		endedAt,
		orca,
		firstUserChars: firstUser?.chars ?? 0,
		catalogSkills: state.catalogSkills,
		threads: [thread],
		requests,
		toolCalls,
		timeline,
		skills: state.skills,
		compactions: state.compactions,
		cacheBreaks: [],
		errors: state.errors,
		codex,
	}
	return { fact, samples: state.samples, firstUser }
}

// ---------- collection ----------

interface RolloutSource {
	label: string
	root: string
}

function rolloutSources(): RolloutSource[] {
	const home = homedir()
	return [
		{ label: 'sessions', root: join(home, '.codex', 'sessions') },
		{ label: 'archived', root: join(home, '.codex', 'archived_sessions') },
		{ label: 'orca', root: join(home, 'Library', 'Application Support', 'orca', 'codex-runtime-home', 'home', 'sessions') },
	]
}

const ROLLOUT_FILE = /(?:^|\/)rollout-.*\.jsonl(?:\.zst)?$/

async function listRollouts(root: string, sinceMs: EpochMs): Promise<string[]> {
	let names: string[]
	try {
		names = await readdir(root, { recursive: true })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
		throw error
	}
	const files: string[] = []
	for (const name of names) {
		if (!ROLLOUT_FILE.test(name)) continue
		const path = join(root, name)
		if ((await stat(path)).mtimeMs >= sinceMs) files.push(path)
	}
	return files
}

async function readRollout(path: string): Promise<string[]> {
	const raw = await readFile(path)
	return (path.endsWith('.zst') ? zstdDecompressSync(raw) : raw).toString('utf8').split('\n')
}

/** Same session in two roots (archived copy, `.jsonl` next to `.jsonl.zst`): keep the one that saw more. */
function dedupeSessions(drafts: readonly SessionDraft[]): SessionDraft[] {
	const bySession = new Map<string, SessionDraft>()
	for (const draft of drafts) {
		const known = bySession.get(draft.fact.sessionId)
		if (known === undefined || draft.fact.endedAt > known.fact.endedAt || draft.fact.requests.length > known.fact.requests.length) {
			bySession.set(draft.fact.sessionId, draft)
		}
	}
	return [...bySession.values()]
}

const SAME_WINDOW_TOLERANCE_MS = 15 * 60_000

/**
 * Steps `used_percent` through every collected session in time order. A step is credited to the
 * session whose request moved it, so shares add up to the window total. The first reading of a
 * window has no baseline and is credited nothing; the amount is returned as `unattributed`. A reading
 * with no request of its own session behind it moves the baseline but its step is also unattributed.
 */
export function attributeWindows(drafts: readonly SessionDraft[], since: EpochMs, until: EpochMs): { unattributed: Map<number, number> } {
	const samples = drafts
		.flatMap((draft, order) => draft.samples.map((sample) => ({ sample, draft, order })))
		.filter(({ sample }) => sample.at >= since && sample.observedAt <= until)
		.sort((a, b) => a.sample.at - b.sample.at || a.order - b.order)
	const state = new Map<number, { resetsAt: EpochMs; high: number }>()
	const credited = new Map<SessionDraft, Map<number, number>>()
	const unattributed = new Map<number, number>()
	for (const { sample, draft } of samples) {
		const known = state.get(sample.minutes)
		const sameWindow = known !== undefined && Math.abs(known.resetsAt - sample.resetsAt) <= SAME_WINDOW_TOLERANCE_MS
		if (!sameWindow) {
			state.set(sample.minutes, { resetsAt: sample.resetsAt, high: sample.usedPct })
			unattributed.set(sample.minutes, (unattributed.get(sample.minutes) ?? 0) + sample.usedPct)
			continue
		}
		const step = Math.max(0, sample.usedPct - known.high)
		known.high = Math.max(known.high, sample.usedPct)
		known.resetsAt = sample.resetsAt
		if (!sample.fromRequest) {
			unattributed.set(sample.minutes, (unattributed.get(sample.minutes) ?? 0) + step)
			continue
		}
		const perWindow = credited.get(draft) ?? new Map<number, number>()
		perWindow.set(sample.minutes, (perWindow.get(sample.minutes) ?? 0) + step)
		credited.set(draft, perWindow)
	}
	for (const draft of drafts) {
		const codex = draft.fact.codex
		if (codex === undefined) continue
		for (const burn of codex.windowBurn) burn.attributedPct = credited.get(draft)?.get(burn.windowMinutes) ?? 0
	}
	return { unattributed }
}

/** A subagent whose own signals say nothing takes the kind of the session that spawned it. */
function inheritKinds(drafts: readonly SessionDraft[]): void {
	const byId = new Map(drafts.map((draft) => [draft.fact.sessionId, draft.fact]))
	for (const { fact } of drafts) {
		const codex = fact.codex
		const parent = codex?.parentSessionId == null ? undefined : byId.get(codex.parentSessionId)
		if (codex !== undefined && codex.kind === 'other' && codex.threadSource === 'subagent' && parent?.codex !== undefined) codex.kind = parent.codex.kind
	}
}

export interface CollectOptions {
	since: EpochMs
	until: EpochMs
	repos: readonly RepoRoot[]
}

export async function collectCodex(options: CollectOptions): Promise<{ drafts: SessionDraft[]; unattributed: Map<number, number>; files: number }> {
	const paths: string[] = []
	for (const source of rolloutSources()) paths.push(...(await listRollouts(source.root, options.since)))
	const found: SessionDraft[] = []
	for (const path of paths) {
		const draft = foldSession(path, await readRollout(path))
		if (draft === null || draft.fact.endedAt < options.since || draft.fact.startedAt > options.until) continue
		const project = resolveProject(draft.fact.cwd, options.repos)
		draft.fact.project = project.project
		draft.fact.worktree = project.worktree
		if (project.project.startsWith('bot:')) {
			draft.fact.orca.role = 'bot_chat'
			draft.fact.orca.bot = project.project.slice('bot:'.length)
		}
		found.push(draft)
	}
	const drafts = dedupeSessions(found).sort((a, b) => a.fact.startedAt - b.fact.startedAt)
	inheritKinds(drafts)
	const { unattributed } = attributeWindows(drafts, options.since, options.until)
	return { drafts, unattributed, files: paths.length }
}

// ---------- summary ----------

const WINDOW_LABELS: Readonly<Record<number, string>> = { 300: '5h', 10080: 'wk' }

interface Group {
	name: string
	sessions: SessionFact[]
}

function groupBy(sessions: readonly SessionFact[], key: (fact: SessionFact) => string): Group[] {
	const groups = new Map<string, SessionFact[]>()
	for (const fact of sessions) {
		const list = groups.get(key(fact)) ?? []
		list.push(fact)
		groups.set(key(fact), list)
	}
	return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, list]) => ({ name, sessions: list }))
}

function percentile(sorted: readonly number[], fraction: number): number {
	if (sorted.length === 0) return 0
	return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]
}

function clippedMinutes(start: EpochMs, end: EpochMs, since: EpochMs, until: EpochMs): number {
	return Math.max(0, Math.min(end, until) - Math.max(start, since)) / 60_000
}

function stateMinutes(fact: SessionFact, state: SliceState, since: EpochMs, until: EpochMs): number {
	return fact.timeline.filter((slice) => slice.state === state).reduce((sum, slice) => sum + clippedMinutes(slice.start, slice.end, since, until), 0)
}

function groupRow(group: Group, since: EpochMs, until: EpochMs): string[] {
	const facts = group.sessions
	const requests = facts.flatMap((fact) => fact.requests.filter((request) => request.at >= since && request.at <= until))
	const cached = requests.reduce((sum, request) => sum + request.cacheReadTokens, 0)
	const input = requests.reduce((sum, request) => sum + request.promptTokens, 0)
	const output = requests.reduce((sum, request) => sum + request.outputTokens, 0)
	const wall = facts.map((fact) => clippedMinutes(fact.startedAt, fact.endedAt, since, until)).sort((a, b) => a - b)
	const burn = (minutes: number) => facts.reduce((sum, fact) => sum + (fact.codex?.windowBurn.find((entry) => entry.windowMinutes === minutes)?.attributedPct ?? 0), 0)
	const minutes = (state: SliceState) => facts.reduce((sum, fact) => sum + stateMinutes(fact, state, since, until), 0)
	const mega = (value: number) => (value / 1e6).toFixed(1)
	const total = wall.reduce((sum, value) => sum + value, 0)
	return [
		group.name,
		String(facts.length),
		String(requests.length),
		mega(input),
		mega(cached),
		mega(output),
		`${percentile(wall, 0.5).toFixed(1)}/${percentile(wall, 0.9).toFixed(1)}/${total.toFixed(0)}`,
		`${minutes('model').toFixed(0)}/${minutes('tool').toFixed(0)}/${minutes('wait_input').toFixed(0)}`,
		String(burn(300)),
		String(burn(10080)),
		String(facts.filter((fact) => fact.codex?.hitLimit === true).length),
	]
}

const SUMMARY_HEAD = ['', 'sess', 'req', 'in M', 'cached M', 'out M', 'wall min med/p90/tot', 'min model/tool/wait', '5h %', 'wk %', 'limit']

function formatTable(head: readonly string[], rows: readonly string[][]): string {
	const all = [head, ...rows]
	const widths = head.map((_, column) => Math.max(...all.map((row) => (row[column] ?? '').length)))
	return all.map((row) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  ')).join('\n')
}

function utcDate(at: EpochMs): string {
	return new Date(at).toISOString().slice(0, 10)
}

function utcTime(at: EpochMs): string {
	return new Date(at).toISOString().slice(0, 16).replace('T', ' ')
}

const PROBE_PROMPT_CHARS = 64

/** `exec` one-shots started by a person or Claude worker, their children, and everything else. */
function originClass(fact: SessionFact): string {
	const codex = fact.codex
	if (codex === undefined) return 'unknown'
	if (codex.threadSource === 'guardian_review') return `${codex.source === 'subagent' ? 'child' : 'top'}: guardian_review`
	if (codex.source === 'subagent') return 'child: subagent'
	if (codex.oneShot) return fact.requests.length === 0 && fact.firstUserChars <= PROBE_PROMPT_CHARS ? 'top: codex exec probe (no request)' : 'top: codex exec one-shot'
	return fact.orca.role === 'worker' ? 'top: Orca worker' : 'top: interactive'
}

function formatSummary(drafts: readonly SessionDraft[], since: EpochMs, until: EpochMs, unattributed: ReadonlyMap<number, number>): string {
	const sessions = drafts.map((draft) => draft.fact)
	const section = (title: string, body: string) => `\n${title}\n${body}`
	const table = (key: (fact: SessionFact) => string) =>
		formatTable(SUMMARY_HEAD, [...groupBy(sessions, key), { name: 'all', sessions: [...sessions] }].map((group) => groupRow(group, since, until)))
	const out: string[] = [`sessions ${sessions.length}, since ${utcTime(since)} UTC`]
	out.push(section('by project', table((fact) => fact.project)))
	out.push(section('by codex.kind', table((fact) => fact.codex?.kind ?? 'other')))
	out.push(section('by origin', table(originClass)))
	const perDay = new Map(groupBy(sessions, (fact) => utcDate(fact.startedAt)).map((group) => [group.name, group.sessions.length]))
	for (let day = until; day > until - 7 * 86_400_000; day -= 86_400_000) if (!perDay.has(utcDate(day))) perDay.set(utcDate(day), 0)
	out.push(section('by day (UTC start date)', [...perDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, count]) => `${day}  ${count}`).join('\n')))

	const browserCalls = sessions.flatMap((fact) => fact.toolCalls.filter((call) => call.browser === true).map((call) => ({ fact, via: call.browserVia ?? 'unknown' })))
	const viaCounts = new Map<string, number>()
	for (const { via } of browserCalls) viaCounts.set(via, (viaCounts.get(via) ?? 0) + 1)
	const browserSessions = new Set(browserCalls.map(({ fact }) => fact.sessionId))
	out.push(section('browser driving', `sessions ${browserSessions.size}, calls ${browserCalls.length}, via ${[...viaCounts].map(([via, n]) => `${via}=${n}`).join(' ')}`))

	const hits = sessions.flatMap((fact) => (fact.codex?.limitHits ?? []).map((hit) => ({ fact, hit }))).sort((a, b) => a.hit.at - b.hit.at)
	const hitRows = hits.map(({ fact, hit }) => {
		const wait = hit.resetsAt === null ? 'reset unknown' : `reset ${utcTime(hit.resetsAt)} (in ${((hit.resetsAt - hit.at) / 3_600_000).toFixed(1)} h)`
		return `${utcTime(hit.at)} UTC  ${hit.source.padEnd(12)}  ${wait}  ${fact.project}/${fact.codex?.kind}  ${fact.sessionId.slice(-6)}`
	})
	out.push(section(`limit hits (${hits.length})`, hitRows.join('\n') || 'none'))

	const longest = [...sessions].sort((a, b) => clippedMinutes(b.startedAt, b.endedAt, since, until) - clippedMinutes(a.startedAt, a.endedAt, since, until)).slice(0, 8)
	const longestRows = longest.map((fact) => {
		const tool = stateMinutes(fact, 'tool', since, until)
		const model = stateMinutes(fact, 'model', since, until)
		const wait = stateMinutes(fact, 'wait_input', since, until)
		const active = tool + model
		const share = active === 0 ? 'n/a' : `${((100 * tool) / active).toFixed(0)}% tool / ${((100 * model) / active).toFixed(0)}% model`
		return `${fact.project}/${fact.codex?.kind} ${clippedMinutes(fact.startedAt, fact.endedAt, since, until).toFixed(1)} min (active ${active.toFixed(1)}, wait ${wait.toFixed(0)}), ${share}, ${fact.sessionId.slice(-6)}`
	})
	out.push(section('longest 8', longestRows.join('\n')))
	out.push(
		section(
			'window readings not credited to a session (first reading of each window, and steps from readings with no request)',
			[...unattributed].map(([minutes, pct]) => `${WINDOW_LABELS[minutes] ?? `${minutes}m`}: ${pct}%`).join('  ') || 'none',
		),
	)
	const bad = sessions.reduce((sum, fact) => sum + (fact.codex?.badLines.length ?? 0), 0)
	out.push(section('parse', `${bad} lines failed to parse (line numbers kept in codex.badLines)`))
	return out.join('\n')
}

// ---------- main ----------

async function loadRepos(): Promise<RepoRoot[]> {
	try {
		return await listOrcaRepos()
	} catch {
		process.stderr.write('orca repo list failed; main checkouts resolve by workspace path only\n')
		return []
	}
}

async function main(argv: readonly string[]): Promise<void> {
	const now = Date.now()
	const since = parseSince(argValue(argv, '--since'), now)
	const untilRaw = argValue(argv, '--until')
	const until = untilRaw === undefined ? now : parseSince(untilRaw, now)
	const started = performance.now()
	const { drafts, unattributed, files } = await collectCodex({ since, until, repos: await loadRepos() })
	const file: SessionsFile = { provider: 'codex', collectedAt: now, since, sessions: drafts.map((draft) => draft.fact) }
	const target = await writeProcessFile('codex-sessions.json', file)
	process.stdout.write(`wrote ${drafts.length} sessions from ${files} rollouts to ${target} in ${((performance.now() - started) / 1000).toFixed(1)} s\n`)
	if (argv.includes('--summary')) process.stdout.write(`${formatSummary(drafts, since, until, unattributed)}\n`)
}

if (isMainModule(import.meta.url)) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.name : 'error'}\n`)
		process.exitCode = 1
	})
}
