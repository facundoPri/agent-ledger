import { basename } from 'node:path'
import { classifyCommand } from '../engine/command-class.ts'
import { branchKey } from '../engine/project.ts'
import { extractBashProgramKey } from './claude.ts'

// P7: one Codex rollout record in, one typed event out. A parser keeps lengths, names, ids, classes, and times only.
// Message text, tool input, and tool output never leave this file.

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

export interface CodexUsage {
	readonly input: number
	readonly cached: number
	readonly output: number
	readonly reasoning: number
}

export interface CodexRateWindow {
	readonly minutes: number
	readonly usedPct: number
	readonly resetsAt: number
}

export interface CodexTokenCount {
	readonly total: CodexUsage | null
	readonly last: CodexUsage | null
	/** Empty when the record's `primary` and `secondary` are both missing: such a reading carries no window. */
	readonly windows: readonly CodexRateWindow[]
	readonly planType: string | null
	/** The rate limit the reading belongs to (`codex`, ...). */
	readonly limitId: string | null
	/** The `credits` block as JSON text: `has_credits`, `unlimited` and `balance` only. */
	readonly creditsJson: string | null
}

export interface CodexSessionMeta {
	readonly id: string
	readonly cwd: string | null
	readonly branch: string | null
	readonly originator: string | null
	readonly source: string | null
	readonly threadSource: string | null
	readonly parentThreadId: string | null
	readonly historyStart: number | null
}

export interface ClockTime {
	readonly hour: number
	readonly minute: number
	readonly month: number | null
	readonly day: number | null
}

export interface ShellFacts {
	readonly program: string
	readonly sub?: string
	readonly sleepSec: number | null
	/** Command class, chain flag and shape from the shared classifier (`src/engine/command-class.ts`). */
	readonly cls: string
	readonly chain: boolean
	readonly shape: string | null
}

export type CodexUserClass = 'dispatch' | 'orca_message' | 'human' | 'system'

export interface UserFacts {
	readonly chars: number
	readonly cls: CodexUserClass
	readonly taskIds: readonly string[]
	readonly dispatchIds: readonly string[]
	readonly orcaSessionId: string | null
}

export type ScriptHeader = 'completed' | 'failed' | 'running'

export interface CallFacts {
	readonly name: string
	/** Tool name as the ledger sees it: the call name, or `mcp:<server>`. */
	readonly tool: string
	readonly shell: ShellFacts | null
	readonly browserVia: string | null
	readonly inputChars: number
}

export type CodexEvent =
	| { kind: 'meta'; at: number; meta: CodexSessionMeta }
	| { kind: 'turn_context'; at: number; model: string | null; effort: string | null }
	| { kind: 'turn_start'; at: number; trigger: string | null }
	| { kind: 'turn_end'; at: number; aborted: boolean; errorCode: string | null; resetClock: ClockTime | null }
	| { kind: 'usage_record'; at: number; usage: CodexUsage }
	| { kind: 'token_count'; at: number; count: CodexTokenCount }
	| { kind: 'call'; at: number; callId: string; call: CallFacts }
	| { kind: 'call_output'; at: number; callId: string; chars: number; header: ScriptHeader | null }
	| { kind: 'command'; at: number; start: number; end: number; shell: ShellFacts; failed: boolean }
	| { kind: 'mcp_item'; at: number; start: number; end: number; server: string; isError: boolean }
	| { kind: 'user_message'; at: number; origin: 'item' | 'response' | 'event'; user: UserFacts }
	| { kind: 'agent_message'; at: number; user: UserFacts }
	| { kind: 'skills_catalog'; at: number; count: number; chars: number }
	| { kind: 'skill_use'; at: number; name: string; chars: number }
	| { kind: 'compacted'; at: number }

export function parseUsage(value: unknown): CodexUsage | null {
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

export function sameUsage(a: CodexUsage, b: CodexUsage): boolean {
	return a.input === b.input && a.cached === b.cached && a.output === b.output && a.reasoning === b.reasoning
}

function parseRateWindow(value: unknown): CodexRateWindow | null {
	if (!isRec(value)) return null
	const minutes = num(value.window_minutes)
	const usedPct = num(value.used_percent)
	const resetsAt = num(value.resets_at)
	if (minutes === null || minutes <= 0 || usedPct === null || resetsAt === null) return null
	return { minutes, usedPct, resetsAt: resetsAt * 1000 }
}

/** Only the three named fields of the credits block are kept; anything else in it is dropped. */
function creditsJsonOf(value: unknown): string | null {
	if (!isRec(value)) return null
	const hasCredits = typeof value.has_credits === 'boolean' ? value.has_credits : null
	const unlimited = typeof value.unlimited === 'boolean' ? value.unlimited : null
	// A balance is a number written as text; anything else is not a balance and is not stored.
	const balance = typeof value.balance === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.balance) ? value.balance : null
	if (hasCredits === null && unlimited === null && balance === null) return null
	return JSON.stringify({ has_credits: hasCredits, unlimited, balance })
}

/** Limit ids and plan names are short identifiers; anything else in those fields is not stored. */
function identifier(value: unknown): string | null {
	const text = str(value)
	return text !== null && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(text) ? text : null
}

export function parseTokenCount(payload: Rec): CodexTokenCount {
	const info = isRec(payload.info) ? payload.info : null
	const limits = isRec(payload.rate_limits) ? payload.rate_limits : null
	const windows = [parseRateWindow(limits?.primary), parseRateWindow(limits?.secondary)]
	return {
		total: parseUsage(info?.total_token_usage),
		last: parseUsage(info?.last_token_usage),
		windows: windows.filter((window): window is CodexRateWindow => window !== null),
		planType: identifier(limits?.plan_type),
		limitId: identifier(limits?.limit_id),
		creditsJson: creditsJsonOf(limits?.credits),
	}
}

export function parseSessionMeta(payload: Rec): CodexSessionMeta | null {
	const id = str(payload.id)
	if (id === null) return null
	const git = isRec(payload.git) ? payload.git : null
	// The raw branch can carry private text; only its key leaves the parser, as with Claude.
	const rawBranch = str(git?.branch)
	const source = payload.source
	const threadSpawn =
		isRec(source) && isRec(source.subagent) && isRec(source.subagent.thread_spawn) ? source.subagent.thread_spawn : null
	return {
		id,
		cwd: str(payload.cwd),
		branch: rawBranch === null ? null : branchKey(rawBranch),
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
	const groups = RESET_CLOCK.exec(message)?.groups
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
export function resolveClock(clock: ClockTime, afterMs: number, offsetMin: number): number {
	const shifted = new Date(afterMs + offsetMin * 60_000)
	const year = shifted.getUTCFullYear()
	const month = clock.month ?? shifted.getUTCMonth()
	const day = clock.day ?? shifted.getUTCDate()
	let local = Date.UTC(year, month, day, clock.hour, clock.minute)
	if (local <= shifted.getTime()) {
		local = clock.day === null ? local + 86_400_000 : Date.UTC(year + 1, month, day, clock.hour, clock.minute)
	}
	return local - offsetMin * 60_000
}

/** Rollout names carry local wall-clock time while records carry UTC. */
export function localOffsetMinutes(file: string, firstAt: number): number {
	const match = /rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-/.exec(basename(file))
	if (match === null) return 0
	const [, y, mo, d, h, mi, s] = match.map(Number)
	return Math.round((Date.UTC(y!, mo! - 1, d!, h!, mi!, s!) - firstAt) / 900_000) * 15
}

const SUBCOMMAND_PROGRAMS: ReadonlySet<string> = new Set(['gh', 'git', 'orca', 'codex', 'npm', 'bun', 'pnpm'])
const SHELL_WRAPPER = /(?:^|\/)(?:ba|z|da)?sh$/
const SLEEP_ARG = /\b(?:sleep|timeout)\s+(\d+(?:\.\d+)?)([smhd]?)/g
const SLEEP_UNIT_SEC: Readonly<Record<string, number>> = { '': 1, s: 1, m: 60, h: 3600, d: 86_400 }

export function shellScriptOf(command: readonly string[]): string {
	const [shell, flag, script] = command
	if (command.length === 3 && shell !== undefined && SHELL_WRAPPER.test(shell) && /^-\w*c$/.test(flag ?? '') && script !== undefined) {
		return script
	}
	// Words with spaces or shell characters are quoted, so a literal `a|b` argument is not read as a pipe.
	return command.map((word) => (/^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(' ')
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
		const seconds = Number(match[1]) * (SLEEP_UNIT_SEC[match[2] ?? ''] ?? 1)
		if (longest === null || seconds > longest) longest = seconds
	}
	return longest
}

export function parseShellScript(script: string): ShellFacts {
	const program = extractBashProgramKey(script).key
	const sleepSec = maxSleepSec(script)
	const sub = SUBCOMMAND_PROGRAMS.has(program) ? subcommandWords(script, program) : undefined
	const { cls, chain, shape } = classifyCommand(script)
	return sub === undefined ? { program, sleepSec, cls, chain, shape } : { program, sub, sleepSec, cls, chain, shape }
}

/** First match wins. `playwright` is last because its patterns also appear in CDP and CLI-driven code. */
const BROWSER_CODE_SIGNALS: readonly { via: string; pattern: RegExp }[] = [
	{ via: 'orca_browser', pattern: /\borca\s+(?:browser|tab)\b/ },
	{ via: 'agent_browser', pattern: /\b(?:agent|ego)-browser\b/ },
	{ via: 'cdp', pattern: /\bnewCDPSession\b|\bpage\.cdp\(|--remote-debugging-port/ },
	{
		via: 'playwright',
		pattern: /\bchromium\.launch\b|(?:from|require\(|import\()\s*['"]playwright|\.newPage\(|\bpage\.(?:goto|getByRole|getByText|getByLabel|locator|screenshot|waitForSelector)\(/,
	},
]

/** Servers whose tools drive a browser or the desktop on their own. */
export const BROWSER_MCP_SERVERS: ReadonlySet<string> = new Set([
	'computer_use',
	'cua_repl',
	'glance',
	'playwright',
	'browser',
	'chrome_devtools',
	'puppeteer',
])

function mcpServerOf(namespace: string | null): string | null {
	if (namespace === null || !namespace.startsWith('mcp__')) return null
	return namespace.slice('mcp__'.length).split('__')[0] || null
}

const SHELL_CALLS: ReadonlySet<string> = new Set(['exec_command', 'shell', 'local_shell'])

function jsonRecord(text: string | null): Rec | null {
	if (text === null) return null
	try {
		const parsed: unknown = JSON.parse(text)
		return isRec(parsed) ? parsed : null
	} catch {
		return null
	}
}

export function parseCall(payload: Rec): { callId: string; call: CallFacts } | null {
	const callId = str(payload.call_id)
	const name = str(payload.name)
	if (callId === null || name === null) return null
	const server = mcpServerOf(str(payload.namespace))
	const input = str(payload.input) ?? str(payload.arguments) ?? ''
	const args = payload.type === 'function_call' ? jsonRecord(input) : null
	let shell: ShellFacts | null = null
	// Browser signals read the decoded command: in the raw JSON a newline is `\n`, which hides a word boundary.
	let code = input
	if (server === null && SHELL_CALLS.has(name)) {
		const cmd = args?.cmd ?? args?.command
		const script = typeof cmd === 'string' ? cmd : Array.isArray(cmd) ? shellScriptOf(cmd.map(String)) : null
		if (script !== null) {
			shell = parseShellScript(script)
			code = script
		}
	}
	const mcpBrowser = server !== null && BROWSER_MCP_SERVERS.has(server) ? `mcp:${server}` : null
	// A patch edits files; it does not drive a browser, even when the file is a browser test.
	const codeBrowser = name === 'apply_patch' || /^\s*apply_patch\b/.test(code) ? null : BROWSER_CODE_SIGNALS.find((signal) => signal.pattern.test(code))?.via ?? null
	return {
		callId,
		call: {
			name,
			tool: server === null ? name : `mcp:${server}`,
			shell,
			browserVia: mcpBrowser ?? codeBrowser,
			inputChars: input.length,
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
	const first =
		typeof output === 'string' ? output : (arr(output).find((part) => isRec(part) && typeof part.text === 'string') as Rec | undefined)?.text
	const header = typeof first === 'string' ? (SCRIPT_HEADER.exec(first)?.[1] as ScriptHeader | undefined) : undefined
	return { callId, chars: textChars(output), header: header ?? null }
}

/** The Orca preamble and inbox notice are Orca-written text; anything else typed is `human`. */
const USER_CLASS_RULES: readonly { cls: CodexUserClass; pattern: RegExp }[] = [
	{ cls: 'dispatch', pattern: /^\s*You are working inside Orca/ },
	{ cls: 'orca_message', pattern: /^\s*You have \d+ [\w ]*messages?\b/ },
]
const TASK_ID = /\btask_[0-9a-f]{12}\b/g
const DISPATCH_ID = /\bctx_[0-9a-f]{12}\b/g
const ORCA_SESSION = /orca_session_id:\s*([0-9a-f-]{36})/

export function parseUserText(text: string, fallbackClass: CodexUserClass = 'human'): UserFacts {
	const rule = USER_CLASS_RULES.find((candidate) => candidate.pattern.test(text))
	return {
		chars: text.length,
		cls: rule?.cls ?? fallbackClass,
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

function parseMessage(payload: Rec, at: number): CodexEvent | null {
	const role = str(payload.role)
	const provenance = provenanceTypes(payload)
	if (role === 'developer') {
		const catalog = arr(payload.content).findIndex(
			(part, index) => provenance[index] === 'skills' || (isRec(part) && typeof part.text === 'string' && part.text.startsWith('<skills_instructions>')),
		)
		if (catalog === -1) return null
		const text = joinedText(payload.content, new Set([catalog]))
		const count = (text.match(SKILL_ENTRY) ?? []).length
		return count > 0 ? { kind: 'skills_catalog', at, count, chars: text.length } : null
	}
	if (role !== 'user') return null
	const body = joinedText(payload.content)
	const skill = SKILL_BLOCK.exec(body)?.[1]
	if (skill !== undefined) return { kind: 'skill_use', at, name: skill.trim(), chars: body.length }
	const typed = new Set(provenance.flatMap((type, index) => (type === 'user' ? [index] : [])))
	if (typed.size === 0) return null
	return { kind: 'user_message', at, origin: 'response', user: parseUserText(joinedText(payload.content, typed)) }
}

function parseAgentMessage(payload: Rec, at: number): CodexEvent | null {
	const text = joinedText(payload.content)
	return text === '' ? null : { kind: 'agent_message', at, user: parseUserText(text, 'system') }
}

function parseCompleted(payload: Rec, at: number): CodexEvent | null {
	const item = isRec(payload.item) ? payload.item : null
	if (item === null) return null
	const start = num(payload.started_at_ms) ?? at
	const end = num(payload.completed_at_ms) ?? at
	switch (item.type) {
		case 'UserMessage':
			return { kind: 'user_message', at, origin: 'item', user: parseUserText(joinedText(item.content)) }
		case 'CommandExecution': {
			const command = arr(item.command).map(String)
			const exit = num(item.exit_code)
			return {
				kind: 'command',
				at,
				start,
				end,
				shell: parseShellScript(shellScriptOf(command)),
				failed: str(item.status) === 'failed' || (exit !== null && exit !== 0),
			}
		}
		case 'McpToolCall': {
			const result = isRec(item.result) ? item.result : null
			return { kind: 'mcp_item', at, start, end, server: str(item.server) ?? 'unknown', isError: result?.isError === true || str(item.status) === 'failed' }
		}
		default:
			return null
	}
}

function parseTurnEnd(payload: Rec, at: number, aborted: boolean): CodexEvent {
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

type Parser = (payload: Rec, at: number) => CodexEvent | null

function callParser(payload: Rec, at: number): CodexEvent | null {
	const parsed = parseCall(payload)
	return parsed === null ? null : { kind: 'call', at, ...parsed }
}

function outputParser(payload: Rec, at: number): CodexEvent | null {
	const parsed = parseCallOutput(payload)
	return parsed === null ? null : { kind: 'call_output', at, ...parsed }
}

/** Keyed by `type` or `type/payload.type`. Unlisted record types carry nothing the ledger reads. */
const PARSERS: Readonly<Record<string, Parser>> = {
	session_meta: (payload, at) => {
		const meta = parseSessionMeta(payload)
		return meta === null ? null : { kind: 'meta', at, meta }
	},
	turn_context: (payload, at) => ({ kind: 'turn_context', at, model: str(payload.model), effort: str(payload.effort) }),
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
	'response_item/function_call': callParser,
	'response_item/custom_tool_call': callParser,
	'response_item/function_call_output': outputParser,
	'response_item/custom_tool_call_output': outputParser,
	'response_item/message': parseMessage,
	'response_item/agent_message': parseAgentMessage,
	compacted: (_payload, at) => ({ kind: 'compacted', at }),
}

const SUBTYPED_ENVELOPES: ReadonlySet<string> = new Set(['event_msg', 'response_item'])
/** Record types that are large or irrelevant; rejected on the line prefix before `JSON.parse`. */
const SKIPPED_HEAD =
	/"type":"(?:world_state|realtime_item|inter_agent_communication_metadata)"|"payload":\{"type":"(?:reasoning|additional_tools|thread_settings_applied|compaction)"/

export interface ParsedCodexLine {
	readonly ordinal: number | null
	readonly event: CodexEvent
}

/** Returns `null` for a line that parses but carries nothing, and `'bad'` for a line that fails to parse. */
export function parseCodexLine(line: string): ParsedCodexLine | null | 'bad' {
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
	return event === null ? null : { ordinal: num(envelope.ordinal), event }
}
