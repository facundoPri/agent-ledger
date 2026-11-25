import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import {
	discoverClaudeFiles,
	extractBashProgramKey,
	extractMcpServerKey,
	parseClaudeFile,
	type DiscoveredClaudeFile,
} from '../../src/adapters/claude.ts'
import type { PrefixMutationEvent, Request, Thread, ThreadId } from '../../src/domain.ts'
import { analyzeCacheBreaks } from '../../src/engine/breaks.ts'
import { priceRequest, promptTokens } from '../../src/engine/cost.ts'
import { dedupeRequests } from '../../src/engine/dedupe.ts'
import { loadPriceSnapshots } from '../../src/prices/load.ts'
import {
	argValue,
	isMainModule,
	listOrcaRepos,
	parseSince,
	resolveProject,
	writeProcessFile,
	type RepoRoot,
} from './shared.ts'
import type {
	CacheBreakPoint,
	CompactionEvent,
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

// ---------- Edge: raw records to typed facts ----------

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

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : []
}

interface PromptFacts {
	meta: boolean
	companion: boolean
	compactSummary: boolean
	fromTool: boolean
	entrypoint: string | null
	origin: string | null
	promptSource: string | null
	turnOrigin: string | null
	wakeupSource: string | null
	chars: number
	head: string
	text: string
}

interface ToolUseFacts {
	id: string
	name: string
	input: JsonObject
}

interface ToolResultFacts {
	id: string
	isError: boolean
	chars: number
}

interface ApiErrorFacts {
	status: number | null
	code: string | null
	hasQuota: boolean
	resetsAtMs: number | null
}

type RecordBody =
	| {
			kind: 'assistant'
			messageId: string | null
			model: string | null
			stop: string | null
			toolUses: ToolUseFacts[]
			apiError: ApiErrorFacts | null
	  }
	| { kind: 'user'; results: ToolResultFacts[]; prompt: PromptFacts | null }
	| { kind: 'compact'; trigger: string | null; preTokens: number | null; postTokens: number | null }
	| { kind: 'api_retry'; attempt: number | null }
	| { kind: 'skill_listing'; skillCount: number | null }
	| { kind: 'other' }

interface ParsedRecord {
	at: number | null
	cwd: string | null
	branch: string | null
	sidechain: boolean
	entrypoint: string | null
	body: RecordBody
}

const HEAD_CHARS = 200
const CONVERSATION_LINE = /^\{"type":"(user|assistant|system|attachment)"/

function contentChars(content: unknown): number {
	if (typeof content === 'string') return content.length
	let chars = 0
	for (const block of asArray(content)) {
		const text = asString(asObject(block)?.text)
		if (text !== null) chars += text.length
	}
	return chars
}

function parsePrompt(record: JsonObject, content: unknown): PromptFacts | null {
	const texts: string[] = []
	if (typeof content === 'string') texts.push(content)
	else {
		for (const block of asArray(content)) {
			const text = asString(asObject(block)?.text)
			if (text !== null) texts.push(text)
		}
	}
	if (texts.length === 0 && typeof content !== 'string' && asArray(content).length === 0) return null
	const text = texts.join('\n')
	const origin = asObject(record.origin)
	return {
		meta: record.isMeta === true,
		companion: record.turnCompanion === true,
		compactSummary: record.isCompactSummary === true,
		fromTool: asString(record.sourceToolUseID) !== null,
		entrypoint: asString(record.entrypoint),
		origin: asString(origin?.kind),
		promptSource: asString(record.promptSource),
		turnOrigin: asString(record.turnOrigin),
		wakeupSource: asString(record.wakeupSource),
		chars: text.length,
		head: text.slice(0, HEAD_CHARS),
		text,
	}
}

function parseApiError(record: JsonObject): ApiErrorFacts | null {
	const quota = asObject(record.quotaLimits)
	if (record.isApiErrorMessage !== true && quota === null) return null
	const resetsAt = asNumber(quota?.resetsAt)
	return {
		status: asNumber(record.apiErrorStatus),
		code: asString(record.apiError) ?? asString(record.error),
		hasQuota: quota !== null,
		resetsAtMs: resetsAt === null ? null : resetsAt * 1000,
	}
}

function parseBody(record: JsonObject): RecordBody {
	const type = asString(record.type)
	const message = asObject(record.message)

	if (type === 'assistant') {
		const toolUses: ToolUseFacts[] = []
		for (const raw of asArray(message?.content)) {
			const block = asObject(raw)
			if (block === null || block.type !== 'tool_use') continue
			const id = asString(block.id)
			const name = asString(block.name)
			if (id !== null && name !== null) toolUses.push({ id, name, input: asObject(block.input) ?? {} })
		}
		return {
			kind: 'assistant',
			messageId: asString(message?.id),
			model: asString(message?.model),
			stop: asString(message?.stop_reason),
			toolUses,
			apiError: parseApiError(record),
		}
	}

	if (type === 'user') {
		const content = message?.content
		const results: ToolResultFacts[] = []
		for (const raw of asArray(content)) {
			const block = asObject(raw)
			if (block === null || block.type !== 'tool_result') continue
			const id = asString(block.tool_use_id)
			if (id !== null) results.push({ id, isError: block.is_error === true, chars: contentChars(block.content) })
		}
		return { kind: 'user', results, prompt: parsePrompt(record, content) }
	}

	if (type === 'system') {
		if (record.subtype === 'compact_boundary') {
			const meta = asObject(record.compactMetadata)
			return {
				kind: 'compact',
				trigger: asString(meta?.trigger),
				preTokens: asNumber(meta?.preTokens),
				postTokens: asNumber(meta?.postTokens),
			}
		}
		if (record.subtype === 'api_error') return { kind: 'api_retry', attempt: asNumber(record.retryAttempt) }
		return { kind: 'other' }
	}

	if (type === 'attachment') {
		const attachment = asObject(record.attachment)
		if (attachment?.type === 'skill_listing') return { kind: 'skill_listing', skillCount: asNumber(attachment.skillCount) }
	}

	return { kind: 'other' }
}

export function parseRecord(raw: unknown): ParsedRecord | null {
	const record = asObject(raw)
	if (record === null) return null
	const timestamp = asString(record.timestamp)
	const at = timestamp === null ? null : Date.parse(timestamp)
	return {
		at: at === null || Number.isNaN(at) ? null : at,
		cwd: asString(record.cwd),
		branch: asString(record.gitBranch),
		sidechain: record.isSidechain === true,
		entrypoint: asString(record.entrypoint),
		body: parseBody(record),
	}
}

// ---------- Wake classification ----------

type WakeOutcome = WakeSource | 'ignore' | 'end_turn'

interface WakeRule {
	detail: string
	outcome: WakeOutcome
	/** Error kind to record when the rule matches. */
	error?: string
	test: (prompt: PromptFacts) => boolean
}

/** First match wins. Order encodes precedence: companions and harness echoes before wakes, wakes before typed prompts. */
const WAKE_RULES: readonly WakeRule[] = [
	{ detail: 'stop_hook', outcome: 'system', test: (p) => p.companion && /^Stop hook feedback/.test(p.head) },
	{ detail: 'companion', outcome: 'system', test: (p) => p.companion },
	{ detail: 'compact_summary', outcome: 'ignore', test: (p) => p.compactSummary },
	{ detail: 'skill_body', outcome: 'ignore', test: (p) => p.fromTool },
	{
		detail: 'local_output',
		outcome: 'end_turn',
		test: (p) => /^<(local-command-std(out|err)|bash-std(out|err))>/.test(p.head),
	},
	{ detail: 'local_caveat', outcome: 'ignore', test: (p) => /^<local-command-caveat>/.test(p.head) },
	{ detail: 'interrupt', outcome: 'end_turn', error: 'interrupted', test: (p) => /^\[Request interrupted/.test(p.head) },
	{
		detail: 'task_notification',
		outcome: 'task_notification',
		test: (p) => p.origin === 'task-notification' || /^<task-notification>/.test(p.head),
	},
	{ detail: 'scheduled', outcome: 'scheduled', test: (p) => p.wakeupSource !== null || p.turnOrigin === 'scheduled' },
	{ detail: 'peer', outcome: 'orca_message', test: (p) => p.origin === 'peer' },
	{
		detail: 'auto_continuation',
		outcome: 'system',
		test: (p) => p.origin === 'auto-continuation' || p.turnOrigin === 'auto_continuation',
	},
	{ detail: 'dispatch', outcome: 'dispatch', test: (p) => p.head.startsWith('You are working inside Orca') },
	{ detail: 'orca_inbox', outcome: 'orca_message', test: (p) => /^(──── From:|<relay )/.test(p.head) },
	{ detail: 'orca_note', outcome: 'system', test: (p) => /^(\[Orca|\[Your (SOUL|MEMORY)\.md)/.test(p.head) },
	{ detail: 'system_prompt', outcome: 'system', test: (p) => p.promptSource === 'system' || p.turnOrigin === 'system' },
	{ detail: 'meta_context', outcome: 'ignore', test: (p) => p.meta },
	{
		detail: 'typed',
		outcome: 'human',
		test: (p) => p.origin === 'human' || p.promptSource === 'typed' || p.promptSource === 'queued' || p.promptSource === 'suggestion_accepted',
	},
	{ detail: 'command', outcome: 'human', test: (p) => /^<(command-name|command-message|bash-input)>/.test(p.head) },
	{
		detail: 'sdk_prompt',
		outcome: 'human',
		test: (p) => p.promptSource === 'sdk' || p.turnOrigin === 'sdk' || (p.entrypoint?.startsWith('sdk') ?? false),
	},
	{
		detail: 'plain_prompt',
		outcome: 'human',
		test: (p) => p.entrypoint === 'cli' || p.entrypoint === 'claude-desktop' || p.entrypoint === 'orca',
	},
]

const UNMATCHED_WAKE: WakeRule = { detail: 'unmatched', outcome: 'unknown', test: () => true }

export function classifyPrompt(prompt: PromptFacts): WakeRule {
	return WAKE_RULES.find((rule) => rule.test(prompt)) ?? UNMATCHED_WAKE
}

// ---------- Tool calls ----------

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

const PREAMBLE_HEADS: ReadonlySet<string> = new Set(['cd', 'export', 'set', 'source', '.', 'unset', 'pushd', 'popd', 'shopt', 'trap'])
const LEADING_KEYWORDS: ReadonlySet<string> = new Set(['until', 'while', 'if', 'elif', 'do', 'then', 'else', '!', '{'])
const SKIPPED_KEYWORDS: ReadonlySet<string> = new Set(['for', 'case', 'select', 'done', 'fi', 'esac', '}'])
const SHELL_VARIABLE = /^"?\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?"?$/
const DEFAULTED_VALUE = /^\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]+)\}$/

/** The tokens of the first real command: leading assignments, `cd`, and loop keywords are skipped, `$VAR` heads resolve through earlier assignments. */
function firstCommandTokens(segments: readonly (readonly string[])[]): string[] | null {
	const variables = new Map<string, string>()
	for (const segment of segments) {
		let tokens = stripWrappers(segment)
		while (tokens.length > 0 && LEADING_KEYWORDS.has(tokens[0]!)) tokens = stripWrappers(tokens.slice(1))
		if (tokens.length === 0) {
			// Only a segment that is assignments from the start (`RUNNER=gh`) defines variables. `FOO=1 git log` and `env RUNNER=gh` define none.
			if (!segment.every((token) => ENV_ASSIGNMENT.test(token))) continue
			for (const token of segment) {
				const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token)
				if (assignment !== null) variables.set(assignment[1]!, assignment[2]!)
			}
			continue
		}
		const head = tokens[0]!
		if (SKIPPED_KEYWORDS.has(head) || PREAMBLE_HEADS.has(basename(head))) continue
		const reference = SHELL_VARIABLE.exec(head)
		const value = reference === null ? undefined : variables.get(reference[1]!)
		if (value === undefined) return tokens
		return [DEFAULTED_VALUE.exec(value)?.[1] ?? value, ...tokens.slice(1)]
	}
	return null
}

export function bashFacts(input: JsonObject): Partial<ToolCall> {
	const command = asString(input.command)
	const facts: Partial<ToolCall> = {}
	if (input.run_in_background === true) facts.background = true
	if (command === null) return facts
	const sleepSec = maxSleepSeconds(command.slice(0, COMMAND_SCAN_CHARS * 4))
	if (sleepSec !== undefined) facts.sleepSec = sleepSec

	const segments = tokenizeSegments(command.slice(0, COMMAND_SCAN_CHARS))
	const first = firstCommandTokens(segments)
	const program = extractBashProgramKey(first === null ? command : first.join(' ')).key
	facts.program = program

	const head = program.split(' ')[0]!
	if (!SUBCOMMAND_PROGRAMS.has(head)) return facts
	const segment =
		first !== null && basename(first[0]!) === head
			? first
			: segments.map(stripWrappers).find((tokens) => tokens.length > 0 && basename(tokens[0]!) === head)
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

function agentFacts(input: JsonObject): Partial<ToolCall> {
	const facts: Partial<ToolCall> = {}
	const type = asString(input.subagent_type)
	const model = asString(input.model)
	if (type !== null) facts.subagentType = type
	if (model !== null) facts.subagentModel = model
	if (input.run_in_background === true) facts.background = true
	return facts
}

const TOOL_FACTS: Readonly<Record<string, (input: JsonObject) => Partial<ToolCall>>> = {
	Bash: bashFacts,
	Agent: agentFacts,
	Task: agentFacts,
}

function toolNameOf(name: string): string {
	const server = extractMcpServerKey(name)
	return server === null ? name : `mcp:${server}`
}

function buildToolCall(use: ToolUseFacts, thread: number, start: number): ToolCall {
	const extra = TOOL_FACTS[use.name]?.(use.input) ?? {}
	return { thread, tool: toolNameOf(use.name), start, end: null, resultChars: 0, isError: false, ...extra }
}

// ---------- Main-thread timeline ----------

interface Timeline {
	wake: (at: number, source: WakeSource, detail: string) => void
	endTurn: (at: number) => void
	results: (at: number, ids: readonly string[]) => void
	assistant: (at: number, model: string | null, messageId: string | null, startedCalls: readonly number[], ended: boolean, apiError?: boolean) => void
	finish: (at: number) => TimelineSlice[]
}

interface SliceExtra {
	call?: number
	wokenBy?: WakeSource
	wakeDetail?: string
	model?: string
}

function createTimeline(calls: ToolCall[], callIndexById: ReadonlyMap<string, number>): Timeline {
	const slices: TimelineSlice[] = []
	const pending = new Set<number>()
	let mode: SliceState = 'wait_input'
	let cursor: number | null = null
	let lastCleared = -1
	let endedMessage: string | null = null
	let lastModel: string | undefined
	let companionWake = false

	const endOfPending = () => (pending.size > 0 ? Math.max(...pending) : lastCleared)

	const switchTo = (next: SliceState, at: number, extra: SliceExtra) => {
		if (cursor !== null && at > cursor) slices.push({ state: mode, start: cursor, end: at, ...extra })
		cursor = at
		mode = next
	}

	return {
		wake(at, source, detail) {
			if (cursor === null) cursor = at
			if (mode === 'wait_input') {
				switchTo('model', at, { wokenBy: source, wakeDetail: detail })
				companionWake = detail === 'companion'
				return
			}
			// A companion record can precede the prompt it belongs to, so the prompt's class replaces it.
			const last = slices.at(-1)
			if (companionWake && detail !== 'companion' && last?.state === 'wait_input') {
				last.wokenBy = source
				last.wakeDetail = detail
			}
			companionWake = false
		},
		endTurn(at) {
			companionWake = false
			if (mode === 'model') switchTo('wait_input', at, { model: lastModel })
			else if (mode === 'tool') {
				const call = endOfPending()
				pending.clear()
				switchTo('wait_input', at, { call })
			}
		},
		results(at, ids) {
			companionWake = false
			for (const id of ids) {
				const index = callIndexById.get(id)
				if (index === undefined) continue
				const call = calls[index]!
				if (call.end === null) call.end = Math.max(at, call.start)
				if (pending.delete(index)) lastCleared = index
			}
			if (mode === 'tool' && pending.size === 0) switchTo('model', at, { call: lastCleared })
		},
		assistant(at, model, messageId, startedCalls, ended, apiError = false) {
			companionWake = false
			if (cursor === null) cursor = at
			if (mode === 'wait_input') {
				if (messageId !== null && messageId === endedMessage) return
				switchTo('model', at, { wokenBy: 'unknown', wakeDetail: 'assistant_unprompted' })
			}
			if (model !== null && model !== '<synthetic>') lastModel = model
			for (const index of startedCalls) pending.add(index)
			if (startedCalls.length > 0 && mode === 'model') switchTo('tool', at, { model: lastModel })
			else if (ended && mode === 'model' && pending.size === 0) {
				switchTo('wait_input', at, { model: lastModel })
				endedMessage = messageId
			} else if (apiError && mode === 'tool') {
				// An API error ends the turn with calls still unanswered. They stay open: no result time is invented.
				const call = endOfPending()
				pending.clear()
				switchTo('wait_input', at, { call })
				endedMessage = messageId
			}
		},
		finish(at) {
			if (mode !== 'wait_input') switchTo('wait_input', at, mode === 'tool' ? { call: endOfPending() } : { model: lastModel })
			return slices
		},
	}
}

// ---------- Transcript scan ----------

interface FileScan {
	firstAt: number | null
	lastAt: number | null
	cwd: string | null
	branch: string | null
	entrypoint: string | null
	calls: ToolCall[]
	timeline: TimelineSlice[]
	skills: SkillUse[]
	compactions: CompactionEvent[]
	errors: ErrorEvent[]
	firstPrompt: PromptFacts | null
	startedBy: WakeSource | null
	catalogSkills: number | null
	outOfOrder: number
	parseErrors: number[]
}

const ENDED_STOP_REASONS_EXCLUDED: ReadonlySet<string> = new Set(['tool_use'])

const API_ERROR_KINDS: readonly { kind: string; test: (error: ApiErrorFacts) => boolean }[] = [
	{ kind: 'quota_rejected', test: (e) => e.hasQuota || e.code === 'usage_limit_reached' },
	{ kind: 'rate_limit_429', test: (e) => e.status === 429 },
	{ kind: 'overloaded_529', test: (e) => e.status === 529 },
	{ kind: 'api_error', test: () => true },
]

export async function scanTranscript(path: string, thread: number, isMain: boolean): Promise<FileScan> {
	const scan: FileScan = {
		firstAt: null,
		lastAt: null,
		cwd: null,
		branch: null,
		entrypoint: null,
		calls: [],
		timeline: [],
		skills: [],
		compactions: [],
		errors: [],
		firstPrompt: null,
		startedBy: null,
		catalogSkills: null,
		outOfOrder: 0,
		parseErrors: [],
	}
	const callIndexById = new Map<string, number>()
	const timeline = createTimeline(scan.calls, callIndexById)
	let clock = 0
	let conversationEnd: number | null = null

	const lines = (await readFile(path, 'utf8')).split('\n')
	for (let n = 0; n < lines.length; n += 1) {
		const line = lines[n]!
		if (line === '' || (line.startsWith('{"type":"') && !CONVERSATION_LINE.test(line))) continue
		const isAttachment = line.includes('"type":"attachment"')
		if (isAttachment && (scan.catalogSkills !== null || !line.includes('"skill_listing"'))) continue
		const isSystem = !isAttachment && line.includes('"type":"system"')
		if (isSystem && !line.includes('"compact_boundary"') && !line.includes('"api_error"')) continue

		let raw: unknown
		try {
			raw = JSON.parse(line)
		} catch {
			scan.parseErrors.push(n + 1)
			continue
		}
		const record = parseRecord(raw)
		if (record === null) continue

		if (record.cwd !== null && scan.cwd === null) scan.cwd = record.cwd
		if (record.branch !== null && scan.branch === null) scan.branch = record.branch
		if (record.entrypoint !== null && scan.entrypoint === null) scan.entrypoint = record.entrypoint
		if (record.at !== null) {
			if (scan.firstAt === null || record.at < scan.firstAt) scan.firstAt = record.at
			if (scan.lastAt === null || record.at > scan.lastAt) scan.lastAt = record.at
		}
		const at = record.at === null ? clock : Math.max(record.at, clock)
		if (record.at !== null && record.at < clock) scan.outOfOrder += 1
		const body = record.body
		const timed = isMain && !record.sidechain

		if (body.kind === 'skill_listing') {
			if (scan.catalogSkills === null) scan.catalogSkills = body.skillCount
		} else if (body.kind === 'compact') {
			scan.compactions.push({ at, thread, trigger: body.trigger, preTokens: body.preTokens, postTokens: body.postTokens })
		} else if (body.kind === 'api_retry') {
			if (body.attempt === null || body.attempt === 1) scan.errors.push({ at, thread, kind: 'api_error' })
		} else if (body.kind === 'assistant') {
			clock = at
			conversationEnd = at
			const started: number[] = []
			for (const use of body.toolUses) {
				if (callIndexById.has(use.id)) continue
				const call = buildToolCall(use, thread, at)
				callIndexById.set(use.id, scan.calls.length)
				started.push(scan.calls.length)
				scan.calls.push(call)
				if (use.name === 'Skill') {
					const name = asString(use.input.skill)
					if (name !== null) scan.skills.push({ name, at, thread })
				}
			}
			if (body.apiError !== null) {
				const kind = API_ERROR_KINDS.find((entry) => entry.test(body.apiError!))!.kind
				const error: ErrorEvent = { at, thread, kind }
				if (kind === 'quota_rejected' && body.apiError.resetsAtMs !== null) error.resetsAtMs = body.apiError.resetsAtMs
				scan.errors.push(error)
			}
			if (timed) {
				const ended = body.apiError !== null || (body.stop !== null && !ENDED_STOP_REASONS_EXCLUDED.has(body.stop))
				timeline.assistant(at, body.model, body.messageId, started, ended, body.apiError !== null)
			}
		} else if (body.kind === 'user') {
			clock = at
			conversationEnd = at
			for (const result of body.results) {
				const index = callIndexById.get(result.id)
				if (index === undefined) continue
				const call = scan.calls[index]!
				call.resultChars = result.chars
				call.isError = result.isError
				if (result.isError) scan.errors.push({ at, thread, kind: 'tool_error' })
			}
			if (timed && body.results.length > 0) timeline.results(at, body.results.map((result) => result.id))
			else if (!timed && body.results.length > 0) {
				for (const result of body.results) {
					const index = callIndexById.get(result.id)
					if (index !== undefined && scan.calls[index]!.end === null) scan.calls[index]!.end = Math.max(at, scan.calls[index]!.start)
				}
			}

			const prompt = body.prompt
			if (prompt !== null) {
				const rule = classifyPrompt(prompt)
				// The first prompt feeds the Orca join and the spec, so sidechain records, companion records and ignored echoes never count as it. A companion also never sets `startedBy`.
				if (!record.sidechain && !prompt.meta && !prompt.companion && rule.outcome !== 'ignore' && scan.firstPrompt === null && body.results.length === 0) scan.firstPrompt = prompt
				if (rule.error !== undefined) scan.errors.push({ at, thread, kind: rule.error })
				if (timed && (body.results.length === 0 || rule.outcome === 'end_turn')) {
					if (rule.outcome === 'end_turn') timeline.endTurn(at)
					else if (rule.outcome !== 'ignore' && body.results.length === 0) {
						if (!prompt.companion) scan.startedBy ??= rule.outcome
						timeline.wake(at, rule.outcome, rule.detail)
					}
				}
			}
		}
	}

	if (isMain && conversationEnd !== null) scan.timeline = timeline.finish(conversationEnd)
	return scan
}

// ---------- Orca join and spec ----------

const TASK_ID = /\btask_[0-9a-f]{12}\b/g
const LABELLED_TASK_ID = /Your task ID is:?\s*(task_[0-9a-f]{12})\b/
const DISPATCH_ID = /\bctx_[0-9a-f]{12}\b/g
const ORCA_SESSION_ID = /Your Orca session ID is:?\s*(?:orca_session_id:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/
const BOT_HOME = /\/\.orca\/bots\/([^/]+)/
const TASK_MARKER = '=== TASK ==='

function unique(values: Iterable<string>): string[] {
	return [...new Set(values)]
}

export function buildOrcaJoin(firstText: string | null, cwd: string | null): OrcaJoin {
	const text = firstText ?? ''
	const labelled = LABELLED_TASK_ID.exec(text)
	const taskIds = labelled !== null ? [labelled[1]!] : unique(text.match(TASK_ID) ?? [])
	const bot = cwd === null ? null : (BOT_HOME.exec(cwd)?.[1] ?? null)
	const role: OrcaJoin['role'] = taskIds.length > 0 ? 'worker' : bot !== null ? 'bot_chat' : 'plain'
	return {
		taskIds,
		dispatchIds: unique(text.match(DISPATCH_ID) ?? []),
		orcaSessionId: ORCA_SESSION_ID.exec(text)?.[1] ?? null,
		role,
		bot: role === 'worker' ? null : bot,
	}
}

const SPEC_FEATURES: readonly { name: string; test: RegExp }[] = [
	{ name: 'poteto_mode', test: /poteto[- ]?mode/i },
	{ name: 'one_pr_per_ticket', test: /(un solo pr|pr:\s*uno solo|\bone (single )?pr\b|single pr|un pr por|one pr per)/i },
	{ name: 'no_merge', test: /(no (mergees|merge|mergear|mergeés)|do not merge|don'?t merge|must not merge|never merge|nunca merge)/i },
	{ name: 'babysit', test: /(babysit|due[ñn][oa] del pr|owner of the pr|merge[- ]ready|listo para merge|lista para merge)/i },
	{ name: 'coderabbit', test: /code\s?rabbit/i },
	{
		name: 'coderabbit_cap',
		test: /(code\s?rabbit[^\n]{0,200}(\bcap\b|l[ií]mite|quota|cuota|m[aá]ximo|rate.?limit|\d+\s*(min|minutos|rondas|rounds|veces|times))|(\bcap\b|l[ií]mite|quota|cuota|m[aá]ximo|rate.?limit)[^\n]{0,200}code\s?rabbit)/i,
	},
	{ name: 'gpt_review', test: /(codex exec|gpt-?[\d.]+-?sol|gpt[- ]?6\.2|gpt review|revisi[oó]n gpt|review(?:ar)? con gpt)/i },
	{ name: 'browser_gpt', test: /(chatgpt\.com|gpt[- ]?pro\b|browser[^\n]{0,60}gpt|gpt[^\n]{0,60}(browser|navegador)|navegador[^\n]{0,60}gpt)/i },
	{
		name: 'status_before_wait',
		test: /(status (line|update)|l[ií]nea de estado|avis[aá][^\n]{0,60}(antes|espera)|before (a |any )?long wait|antes de (una )?(espera|esperar)|orchestration send[^\n]{0,60}--type status)/i,
	},
	{ name: 'model_named', test: /(--model\b|\s-m\s+\S|\b(model|modelo)\b[^\n]{0,40}\b(opus|fable|sonnet|haiku|gpt|gemini|neon)|\b(opus|fable|sonnet|haiku|gemini|neon)\b[^\n]{0,40}\b(model|modelo))/i },
	{ name: 'subagent_rules', test: /(sub-?agent|subagente)/i },
	{ name: 'linear_ticket', test: /\b[A-Z]{2,6}-\d{1,5}\b/ },
	{ name: 'acceptance_criteria', test: /(acceptance criteria|criterios? de aceptaci[oó]n|definition of done|definici[oó]n de (hecho|terminado)|criterios? de [eé]xito)/i },
	{ name: 'retro_reflect', test: /(\bretro\b|\breflect\b|reflexi[oó]n|lessons? learned|lecciones)/i },
	{
		name: 'local_suite_gate',
		test: /(npm run check|local (suite|check|test)|suite (local|completa)|tests? locales|full (local )?(suite|test)|antes de (hacer )?(push|pushear|abrir el pr)[^\n]{0,80}(test|check|suite))/i,
	},
	{
		name: 'privacy_rule',
		test: /(privacy|privacidad|datos personales|personal data|(never|nunca|no) (commit|commitees|subas)[^\n]{0,60}(secret|token|credential|credencial|transcript|log|personal))/i,
	},
]

const LANGUAGE_STOPWORDS: readonly { name: string; test: RegExp }[] = [
	{ name: 'language_es', test: /\b(el|la|los|las|de|del|que|para|con|una|por|sos|hac[eé]|c[oó]mo|si|no|y|en)\b/gi },
	{ name: 'language_en', test: /\b(the|and|to|of|with|for|is|are|you|must|if|not|in|a)\b/gi },
]
const LANGUAGE_MIN_SHARE = 0.25
const HEADING_LINE = /^(#{1,6}\s|\*\*[^*\n]{1,80}\*\*:?\s*$|[A-ZÁÉÍÓÚ][^\n.]{1,60}:\s*$|={3,})/

export function specOf(firstText: string): NonNullable<SessionFact['spec']> {
	const marker = firstText.indexOf(TASK_MARKER)
	const spec = marker === -1 ? firstText : firstText.slice(marker + TASK_MARKER.length)
	const features = SPEC_FEATURES.filter((feature) => feature.test.test(spec)).map((feature) => feature.name)
	const stopwords = LANGUAGE_STOPWORDS.map((entry) => ({ name: entry.name, hits: (spec.match(entry.test) ?? []).length }))
	const total = stopwords.reduce((sum, entry) => sum + entry.hits, 0)
	if (total > 0) {
		for (const entry of stopwords) if (entry.hits / total >= LANGUAGE_MIN_SHARE) features.push(entry.name)
	}
	const headings = spec.split('\n').filter((line) => HEADING_LINE.test(line)).length
	return { chars: spec.length, headings, features }
}

// ---------- Session assembly ----------

interface ParsedThread {
	file: DiscoveredClaudeFile
	thread: Thread
	prefixMutations: readonly PrefixMutationEvent[]
}

interface SessionDraft {
	sessionId: string
	parsed: ParsedThread[]
	scans: Map<ThreadId, FileScan>
}

const THREAD_KINDS: readonly ThreadFact['kind'][] = ['main', 'subagent', 'workflow']

function emptyTokens(): TokenTotals {
	return { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0 }
}

function buildThreadFact(
	parsed: ParsedThread,
	scan: FileScan,
	requests: readonly Request[],
	replayRequests: number,
	points: readonly RequestPoint[],
	breaks: readonly CacheBreakPoint[],
	threadIndex: number,
): ThreadFact {
	const models = new Map<string, ModelUsage>()
	let firstPromptTokens = 0
	let maxPromptTokens = 0
	let firstSeq = Number.POSITIVE_INFINITY
	for (const [i, request] of requests.entries()) {
		const point = points[i]!
		const usage = models.get(request.model) ?? { model: request.model, requests: 0, tokens: emptyTokens(), costUsd: null }
		usage.requests += 1
		for (const key of Object.keys(usage.tokens) as (keyof TokenTotals)[]) usage.tokens[key] += request.tokens[key]
		if (point.costUsd !== null) usage.costUsd = (usage.costUsd ?? 0) + point.costUsd
		models.set(request.model, usage)
		if (request.seq < firstSeq) {
			firstSeq = request.seq
			firstPromptTokens = point.promptTokens
		}
		maxPromptTokens = Math.max(maxPromptTokens, point.promptTokens)
	}
	const mine = breaks.filter((entry) => entry.thread === threadIndex)
	const kind = THREAD_KINDS.find((candidate) => candidate === parsed.thread.source) ?? 'subagent'
	return {
		threadId: parsed.thread.id,
		kind,
		agentType: parsed.thread.agentType,
		parentToolUseId: parsed.thread.parent?.toolUseId ?? null,
		startedAt: scan.firstAt ?? parsed.thread.startedAt,
		endedAt: scan.lastAt ?? parsed.thread.startedAt,
		models: [...models.values()],
		requests: requests.length,
		firstPromptTokens,
		maxPromptTokens,
		compactions: scan.compactions.length,
		cacheBreaks: mine.length,
		cacheWasteUsd: mine.reduce((sum, entry) => sum + (entry.wasteUsd ?? 0), 0),
		replayRequests,
	}
}

// ---------- Summary ----------

const HOUR_MS = 3_600_000
const LONG_WAIT_MS = 6 * HOUR_MS

function hours(ms: number): string {
	return (ms / HOUR_MS).toFixed(1)
}

function table(header: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
	const all = [header, ...rows.map((row) => row.map(String))]
	const widths = header.map((_, column) => Math.max(...all.map((row) => row[column]!.length)))
	return all.map((row) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join('  ')).join('\n')
}

function printSummary(sessions: readonly SessionFact[], skipped: SkippedStats): void {
	const byProject = new Map<string, SessionFact[]>()
	for (const session of sessions) {
		const bucket = byProject.get(session.project)
		if (bucket === undefined) byProject.set(session.project, [session])
		else bucket.push(session)
	}
	const stateMs = (list: readonly SessionFact[], state: SliceState, filter: (slice: TimelineSlice) => boolean = () => true) =>
		list.reduce((sum, s) => sum + s.timeline.filter((slice) => slice.state === state && filter(slice)).reduce((a, slice) => a + slice.end - slice.start, 0), 0)
	const costOf = (list: readonly SessionFact[]) => list.reduce((sum, s) => sum + s.requests.reduce((a, r) => a + (r.costUsd ?? 0), 0), 0)

	const projectRows = [...byProject.entries()]
		.map(([project, list]) => ({ project, list, cost: costOf(list) }))
		.sort((a, b) => b.cost - a.cost)
		.map(({ project, list, cost }) => [
			project,
			list.length,
			list.reduce((sum, s) => sum + s.threads.length, 0),
			list.reduce((sum, s) => sum + s.requests.length, 0),
			cost.toFixed(2),
			hours(list.reduce((sum, s) => sum + (s.endedAt - s.startedAt), 0)),
			hours(stateMs(list, 'model')),
			hours(stateMs(list, 'tool')),
			hours(stateMs(list, 'wait_input')),
			hours(stateMs(list, 'wait_input', (slice) => slice.end - slice.start > LONG_WAIT_MS)),
		])
	console.log(table(['project', 'sess', 'threads', 'reqs', 'usd', 'wall_h', 'model_h', 'tool_h', 'wait_h', 'wait>6h_h'], projectRows))
	console.log(`total sessions ${sessions.length}, usd ${costOf(sessions).toFixed(2)}, wall_h ${hours(sessions.reduce((sum, s) => sum + (s.endedAt - s.startedAt), 0))}`)

	const wakes = new Map<string, { count: number; ms: number }>()
	const details = new Map<string, number>()
	for (const session of sessions) {
		for (const slice of session.timeline) {
			if (slice.state !== 'wait_input') continue
			const entry = wakes.get(slice.wokenBy ?? 'none') ?? { count: 0, ms: 0 }
			entry.count += 1
			entry.ms += slice.end - slice.start
			wakes.set(slice.wokenBy ?? 'none', entry)
			const key = `${slice.wokenBy}/${slice.wakeDetail}`
			details.set(key, (details.get(key) ?? 0) + 1)
		}
	}
	const waitTotal = [...wakes.values()].reduce((sum, entry) => sum + entry.count, 0)
	console.log('\nwake sources (wait_input slices)')
	console.log(table(['source', 'count', 'share', 'hours'], [...wakes.entries()].sort((a, b) => b[1].count - a[1].count).map(([source, entry]) => [source, entry.count, `${((entry.count / waitTotal) * 100).toFixed(1)}%`, hours(entry.ms)])))
	console.log('wake details: ' + [...details.entries()].sort((a, b) => b[1] - a[1]).map(([key, count]) => `${key}=${count}`).join(' '))

	const programs = new Map<string, { count: number; ms: number; errors: number }>()
	let toolCalls = 0
	for (const session of sessions) {
		for (const call of session.toolCalls) {
			toolCalls += 1
			const key = call.tool === 'Bash' ? `${call.program ?? 'other'}${call.sub !== undefined ? ` ${call.sub}` : ''}` : call.tool
			const entry = programs.get(key) ?? { count: 0, ms: 0, errors: 0 }
			entry.count += 1
			entry.ms += call.end === null ? 0 : call.end - call.start
			if (call.isError) entry.errors += 1
			programs.set(key, entry)
		}
	}
	console.log(`\ntool calls ${toolCalls}; top keys by hours (Bash keys are "program sub", others the tool name)`)
	console.log(table(['key', 'calls', 'hours', 'errors'], [...programs.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 12).map(([key, entry]) => [key, entry.count, hours(entry.ms), entry.errors])))

	const roles = new Map<string, number>()
	for (const session of sessions) roles.set(session.orca.role, (roles.get(session.orca.role) ?? 0) + 1)
	const errors = new Map<string, number>()
	for (const session of sessions) for (const error of session.errors) errors.set(error.kind, (errors.get(error.kind) ?? 0) + 1)
	console.log(
		`\ncompactions ${sessions.reduce((sum, s) => sum + s.compactions.length, 0)}, cache breaks ${sessions.reduce((sum, s) => sum + s.cacheBreaks.length, 0)} (waste usd ${sessions.reduce((sum, s) => sum + s.cacheBreaks.reduce((a, b) => a + (b.wasteUsd ?? 0), 0), 0).toFixed(2)})`,
	)
	console.log('roles: ' + [...roles.entries()].map(([role, count]) => `${role}=${count}`).join(' '))
	console.log('errors: ' + [...errors.entries()].map(([kind, count]) => `${kind}=${count}`).join(' '))

	const workers = sessions.filter((s) => s.spec !== undefined)
	const featureCounts = new Map<string, number>()
	for (const session of workers) for (const feature of session.spec!.features) featureCounts.set(feature, (featureCounts.get(feature) ?? 0) + 1)
	const chars = workers.map((s) => s.spec!.chars).sort((a, b) => a - b)
	console.log(`\nworker specs ${workers.length}, chars median ${chars[chars.length >> 1] ?? 0}, p90 ${chars[Math.floor(chars.length * 0.9)] ?? 0}`)
	console.log(table(['feature', 'sessions', 'share'], [...featureCounts.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => [name, count, `${((count / workers.length) * 100).toFixed(0)}%`])))
	console.log(`\nout-of-order records ${skipped.outOfOrder}, parse errors ${skipped.parseErrors}, sessions without main file ${skipped.noMain}`)
}

interface SkippedStats {
	outOfOrder: number
	parseErrors: number
	noMain: number
}

// ---------- Main ----------

async function loadRepos(): Promise<RepoRoot[]> {
	try {
		return await listOrcaRepos()
	} catch {
		console.error('orca repo list failed; resolving projects from cwd paths only')
		return []
	}
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2)
	const startedMs = Date.now()
	const since = parseSince(argValue(argv, '--since'))
	const untilRaw = argValue(argv, '--until')
	const until = untilRaw === undefined ? Number.POSITIVE_INFINITY : parseSince(untilRaw)
	const home = homedir()

	const [repos, discovered] = await Promise.all([loadRepos(), discoverClaudeFiles()])
	const snapshots = loadPriceSnapshots()

	const allThreads: Thread[] = []
	const allRequests: Request[] = []
	const parsedByThread = new Map<ThreadId, ParsedThread>()
	for (const file of discovered) {
		const parsed = await parseClaudeFile(file)
		if (parsed === null) continue
		allThreads.push(parsed.thread)
		for (const request of parsed.requests) allRequests.push(request)
		parsedByThread.set(parsed.thread.id, { file, thread: parsed.thread, prefixMutations: parsed.prefixMutations })
	}
	const deduped = dedupeRequests(allThreads, allRequests).requests
	const requestsByThread = new Map<ThreadId, Request[]>()
	for (const request of deduped) {
		const bucket = requestsByThread.get(request.thread)
		if (bucket === undefined) requestsByThread.set(request.thread, [request])
		else bucket.push(request)
	}

	const drafts = new Map<string, SessionDraft>()
	for (const parsed of parsedByThread.values()) {
		const draft: SessionDraft = drafts.get(parsed.thread.sessionId) ?? { sessionId: parsed.thread.sessionId, parsed: [], scans: new Map() }
		draft.parsed.push(parsed)
		drafts.set(parsed.thread.sessionId, draft)
	}

	const candidates = [...drafts.values()].filter((draft) => draft.parsed.some((entry) => entry.file.mtimeMs >= since))
	for (const draft of candidates) {
		draft.parsed.sort((a, b) => Number(b.thread.source === 'main') - Number(a.thread.source === 'main') || a.thread.startedAt - b.thread.startedAt)
		for (const [index, entry] of draft.parsed.entries()) {
			draft.scans.set(entry.thread.id, await scanTranscript(entry.file.fullPath, index, index === 0 && entry.thread.source === 'main'))
		}
	}

	const selected = candidates.filter((draft) => {
		const scans = [...draft.scans.values()]
		const lastAt = Math.max(...scans.map((scan) => scan.lastAt ?? 0))
		const firstAt = Math.min(...scans.map((scan) => scan.firstAt ?? Number.POSITIVE_INFINITY))
		return lastAt >= since && firstAt <= until
	})

	const selectedThreads = selected.flatMap((draft) => draft.parsed.map((entry) => entry.thread))
	const selectedRequests = selected.flatMap((draft) => draft.parsed.flatMap((entry) => requestsByThread.get(entry.thread.id) ?? []))
	const selectedMutations = selected.flatMap((draft) => draft.parsed.flatMap((entry) => entry.prefixMutations))
	const analysis = analyzeCacheBreaks({ threads: selectedThreads, requests: selectedRequests, prefixMutations: selectedMutations, snapshots })
	const breaksByThread = new Map<ThreadId, (typeof analysis.breaks)[number][]>()
	for (const event of analysis.breaks) {
		const bucket = breaksByThread.get(event.thread)
		if (bucket === undefined) breaksByThread.set(event.thread, [event])
		else bucket.push(event)
	}

	const skipped: SkippedStats = { outOfOrder: 0, parseErrors: 0, noMain: 0 }
	const sessions: SessionFact[] = []
	for (const draft of selected) {
		const threadIndex = new Map<ThreadId, number>(draft.parsed.map((entry, index) => [entry.thread.id, index]))
		const scans = draft.parsed.map((entry) => draft.scans.get(entry.thread.id)!)
		const main = draft.parsed[0]!.thread.source === 'main' ? scans[0]! : null
		if (main === null) skipped.noMain += 1

		const requests: RequestPoint[] = []
		const cacheBreaks: CacheBreakPoint[] = []
		const threads: ThreadFact[] = []
		for (const [index, entry] of draft.parsed.entries()) {
			const all = requestsByThread.get(entry.thread.id) ?? []
			const real = all.filter((request) => request.replayOf === null)
			const points = real.map((request): RequestPoint => ({
				at: request.at,
				thread: index,
				model: request.model,
				costUsd: priceRequest(snapshots, request).costUsd,
				promptTokens: promptTokens(request.tokens),
				cacheReadTokens: request.tokens.cacheRead,
				outputTokens: request.tokens.output,
				skill: request.skill,
			}))
			requests.push(...points)
			const breaks = (breaksByThread.get(entry.thread.id) ?? []).map((event): CacheBreakPoint => ({
				at: event.at,
				thread: index,
				cause: event.cause,
				kind: event.kind,
				gapMs: event.gapMs ?? 0,
				rewriteTokens: event.rewriteTokens,
				wasteUsd: event.wasteUsd,
			}))
			cacheBreaks.push(...breaks)
			threads.push(buildThreadFact(entry, scans[index]!, real, all.length - real.length, points, breaks, index))
		}

		const toolCalls: ToolCall[] = []
		const callBase = scans.map((scan) => {
			const base = toolCalls.length
			toolCalls.push(...scan.calls)
			return base
		})
		const timeline = main === null ? [] : main.timeline.map((slice) => (slice.call === undefined ? slice : { ...slice, call: slice.call + callBase[0]! }))

		const firstScanWithCwd = scans.find((scan) => scan.cwd !== null)
		const cwd = main?.cwd ?? firstScanWithCwd?.cwd ?? null
		const { project, worktree } = resolveProject(cwd, repos)
		const firstText = main?.firstPrompt?.text ?? null
		const orca = buildOrcaJoin(firstText, cwd)
		const session: SessionFact = {
			provider: 'claude',
			sessionId: draft.sessionId,
			file: draft.parsed[0]!.file.fullPath,
			cwd,
			project,
			worktree,
			branch: main?.branch ?? scans.find((scan) => scan.branch !== null)?.branch ?? null,
			startedAt: Math.min(...scans.map((scan) => scan.firstAt ?? Number.POSITIVE_INFINITY)),
			endedAt: Math.max(...scans.map((scan) => scan.lastAt ?? 0)),
			orca,
			firstUserChars: main?.firstPrompt?.chars ?? 0,
			catalogSkills: main?.catalogSkills ?? scans.find((scan) => scan.catalogSkills !== null)?.catalogSkills ?? null,
			threads,
			requests,
			toolCalls,
			timeline,
			skills: scans.flatMap((scan) => scan.skills),
			compactions: scans.flatMap((scan) => scan.compactions),
			cacheBreaks,
			errors: scans.flatMap((scan) => scan.errors),
			entrypoint: main?.entrypoint ?? null,
			startedBy: main?.startedBy ?? undefined,
		}
		if (orca.role === 'worker' && firstText !== null) session.spec = specOf(firstText)
		for (const [index, scan] of scans.entries()) {
			skipped.outOfOrder += scan.outOfOrder
			for (const line of scan.parseErrors) {
				skipped.parseErrors += 1
				console.error(`parse error: ${draft.parsed[index]!.file.relPath.replace(home, '~')} line ${line}`)
			}
		}
		sessions.push(session)
	}
	sessions.sort((a, b) => a.startedAt - b.startedAt)

	const file: SessionsFile = { provider: 'claude', collectedAt: Date.now(), since, sessions }
	const target = await writeProcessFile('claude-sessions.json', file)
	console.error(`wrote ${sessions.length} sessions to ${target} in ${((Date.now() - startedMs) / 1000).toFixed(1)}s`)
	if (argv.includes('--summary')) printSummary(sessions, skipped)
}

if (isMainModule(import.meta.url)) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.name : 'error')
		process.exitCode = 1
	})
}
