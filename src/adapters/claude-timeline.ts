import type {
	CompactionEvent,
	ErrorEvent,
	ErrorKind,
	ThreadId,
	TimelineFacts,
	ToolSpan,
	Wake,
	WakeSource,
} from '../domain.ts'
import { extractBashProgramKey, extractBashSubcommand, extractMcpServerKey } from './claude.ts'

// P3: one pass over the records of one Claude transcript. It pairs tool calls into spans, classifies the record that
// starts each turn into a Wake, and keeps compactions and errors. It never keeps message, tool input, or tool result text.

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

// ---------- Wake classification ----------

const HEAD_CHARS = 200

interface PromptFacts {
	readonly meta: boolean
	readonly companion: boolean
	readonly compactSummary: boolean
	readonly fromTool: boolean
	readonly entrypoint: string | null
	readonly origin: string | null
	readonly promptSource: string | null
	readonly turnOrigin: string | null
	readonly wakeupSource: string | null
	readonly head: string
}

type WakeOutcome = WakeSource | 'ignore' | 'end_turn'

interface WakeRule {
	readonly detail: string
	readonly outcome: WakeOutcome
	readonly error?: ErrorKind
	readonly test: (prompt: PromptFacts) => boolean
}

/** First match wins. Companions and harness echoes come before wakes, and wakes before typed prompts. */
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

function headOf(content: unknown): string {
	if (typeof content === 'string') return content.slice(0, HEAD_CHARS)
	let head = ''
	for (const block of asArray(content)) {
		const text = asString(asObject(block)?.text)
		if (text === null) continue
		head += head === '' ? text : `\n${text}`
		if (head.length >= HEAD_CHARS) break
	}
	return head.slice(0, HEAD_CHARS)
}

function promptFacts(record: JsonObject, content: unknown): PromptFacts {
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
		head: headOf(content),
	}
}

// ---------- Tool spans ----------

const SAFE_TOOL_NAME = /^[A-Za-z0-9._:-]{1,64}$/
const SAFE_AGENT_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,63}$/

function safeValue(value: unknown, pattern: RegExp): string | null {
	const text = asString(value)
	return text !== null && pattern.test(text) ? text : null
}

function toolNameOf(name: string): string {
	const server = extractMcpServerKey(name)
	const label = server === null ? name : `mcp:${server}`
	return SAFE_TOOL_NAME.test(label) ? label : 'other'
}

const SAFE_MCP_TOOL_NAME = /^[A-Za-z0-9._:-]{1,128}$/

/** `mcp__claude_ai_Linear__save_issue` becomes `save_issue`. The tool name is a name, never an argument. */
function mcpToolOf(name: string): string | null {
	if (extractMcpServerKey(name) === null) return null
	const tool = name.split('__').slice(2).join('__')
	return SAFE_MCP_TOOL_NAME.test(tool) ? tool : null
}

const HUMAN_APPROVAL_SOURCES: ReadonlySet<string> = new Set(['user_temporary', 'user_permanent'])

/**
 * A call a human approved just now carries `permissionDecision.source` of `user_temporary` or `user_permanent` and no
 * `reasonType`. A decision with a `reasonType` came from a rule (also a rule the human saved earlier), a mode, a
 * classifier or a hook, so nobody was asked and no wait is recorded. The transcript has no timestamp for the prompt, so
 * the wait is the time from the call to its result and also holds the run time of the call. A call or a result without a
 * timestamp of its own records nothing.
 */
function approveSpan(span: SpanDraft, decision: unknown, startedAt: number | undefined, answeredAt: number | null): void {
	const facts = asObject(decision)
	const source = asString(facts?.source)
	if (facts?.decision !== 'accept' || source === null || !HUMAN_APPROVAL_SOURCES.has(source)) return
	if (facts.reasonType !== undefined) return
	// Both records need a timestamp of their own: a carried-over clock would invent the wait.
	if (startedAt === undefined || answeredAt === null || answeredAt < startedAt) return
	// Timestamps that ran backwards clamp the span, and a wait longer than the span cannot be true.
	if (span.end === null || answeredAt - startedAt > span.end - span.start) return
	span.permissionSource = source
	span.permissionWaitMs = answeredAt - startedAt
}

function resultChars(content: unknown): number {
	if (typeof content === 'string') return content.length
	let chars = 0
	for (const block of asArray(content)) {
		const text = asString(asObject(block)?.text)
		if (text !== null) chars += text.length
	}
	return chars
}

type SpanDraft = { -readonly [K in keyof ToolSpan]: ToolSpan[K] }

function openSpan(thread: ThreadId, id: string, name: string, input: JsonObject, rawInput: unknown, start: number): SpanDraft {
	const span: SpanDraft = {
		thread,
		toolUseId: id,
		tool: toolNameOf(name),
		program: null,
		sub: null,
		start,
		end: null,
		background: input.run_in_background === true,
		resultChars: 0,
		isError: false,
		subagentType: null,
		subagentModel: null,
	}
	// Only the length of the serialized input is kept, as the context additions do (`callChars`).
	if (rawInput !== undefined) span.inputChars = JSON.stringify(rawInput).length
	const mcpTool = mcpToolOf(name)
	if (mcpTool !== null) span.mcpTool = mcpTool
	if (name === 'Bash') {
		const command = asString(input.command)
		if (command !== null) {
			span.program = extractBashProgramKey(command).key
			span.sub = extractBashSubcommand(command)
		}
	} else if (name === 'Agent' || name === 'Task') {
		span.subagentType = safeValue(input.subagent_type, SAFE_AGENT_VALUE)
		span.subagentModel = safeValue(input.model, SAFE_AGENT_VALUE)
	}
	return span
}

// ---------- Recorder ----------

interface ApiErrorFacts {
	readonly status: number | null
	readonly code: string | null
	readonly hasQuota: boolean
	readonly resetsAtMs: number | null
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

const API_ERROR_KINDS: readonly { readonly kind: ErrorKind; readonly test: (error: ApiErrorFacts) => boolean }[] = [
	{ kind: 'quota_rejected', test: (e) => e.hasQuota || e.code === 'usage_limit_reached' },
	{ kind: 'rate_limit_429', test: (e) => e.status === 429 },
	{ kind: 'overloaded_529', test: (e) => e.status === 529 },
	{ kind: 'api_error', test: () => true },
]

type TurnMode = 'wait_input' | 'model' | 'tool'

export interface TimelineRecorder {
	/** Feed every parsed transcript record in file order. Records of other types are ignored. */
	accept(record: JsonObject): void
	finish(): TimelineFacts
}

/**
 * `main` is true for a main-thread transcript. Only main-thread records that are not sidechains drive the turn state,
 * so only they produce Wakes. Spans, compactions, and errors are recorded for every thread.
 */
/** An unprompted answer starts at the ignored prompt before it only when it came this soon after. A longer gap is a wait. */
const UNPROMPTED_LEAD_MS = 30 * 60_000

function hasToolResult(record: JsonObject): boolean {
	return asArray(asObject(record.message)?.content).some((raw) => asObject(raw)?.type === 'tool_result')
}

export function createTimelineRecorder(thread: ThreadId, main: boolean): TimelineRecorder {
	const spans: SpanDraft[] = []
	const spanById = new Map<string, SpanDraft>()
	const stampedStart = new Map<string, number>()
	const wakes: Wake[] = []
	const compactions: CompactionEvent[] = []
	const errors: ErrorEvent[] = []
	const pending = new Set<string>()
	let mode: TurnMode = 'wait_input'
	let endedMessage: string | null = null
	let companionWake = false
	// The last ignored prompt of a wait, such as the meta prompt a headless run sends. An unprompted answer starts its turn there.
	let ignoredPrompt: number | null = null
	let clock = 0
	let outOfOrder = 0

	const addError = (at: number, kind: ErrorKind, resetsAtMs: number | null = null) => {
		errors.push({ thread, at, kind, resetsAtMs })
	}

	const wake = (at: number, source: WakeSource, detail: string) => {
		if (mode === 'wait_input') {
			wakes.push({ thread, at, source, detail, end: at })
			ignoredPrompt = null
			mode = 'model'
			companionWake = detail === 'companion'
			return
		}
		// A companion record can precede the prompt it belongs to, so the prompt's class replaces it.
		const last = wakes.at(-1)
		if (companionWake && detail !== 'companion' && last !== undefined) wakes[wakes.length - 1] = { ...last, source, detail }
		companionWake = false
	}

	const extendTurn = (at: number) => {
		const last = wakes.at(-1)
		if (last !== undefined && (last.end === null || at > last.end)) wakes[wakes.length - 1] = { ...last, end: at }
	}

	const endTurn = () => {
		companionWake = false
		ignoredPrompt = null
		if (mode !== 'wait_input') {
			pending.clear()
			mode = 'wait_input'
		}
	}

	const onAssistant = (record: JsonObject, at: number, recordAt: number | null, timed: boolean) => {
		const message = asObject(record.message)
		const messageId = asString(message?.id)
		const started: string[] = []
		for (const raw of asArray(message?.content)) {
			const block = asObject(raw)
			if (block === null || block.type !== 'tool_use') continue
			const id = asString(block.id)
			const name = asString(block.name)
			if (id === null || name === null || spanById.has(id)) continue
			const span = openSpan(thread, id, name, asObject(block.input) ?? {}, block.input, at)
			spanById.set(id, span)
			if (recordAt !== null) stampedStart.set(id, recordAt)
			spans.push(span)
			started.push(id)
		}
		const apiError = parseApiError(record)
		if (apiError !== null) {
			const kind = API_ERROR_KINDS.find((entry) => entry.test(apiError))!.kind
			addError(at, kind, kind === 'quota_rejected' ? apiError.resetsAtMs : null)
		}
		if (!timed) return

		companionWake = false
		if (mode === 'wait_input') {
			if (messageId !== null && messageId === endedMessage) {
				// A later block of the message that ended the turn: the turn ran until it was written.
				extendTurn(recordAt ?? at)
				return
			}
			const start = ignoredPrompt !== null && at - ignoredPrompt <= UNPROMPTED_LEAD_MS ? ignoredPrompt : at
			wakes.push({ thread, at: start, source: 'unknown', detail: 'assistant_unprompted', end: at })
			ignoredPrompt = null
			mode = 'model'
		}
		for (const id of started) pending.add(id)
		const stop = asString(message?.stop_reason)
		const ended = apiError !== null || (stop !== null && stop !== 'tool_use')
		if (started.length > 0 && mode === 'model') mode = 'tool'
		else if (ended && mode === 'model' && pending.size === 0) {
			mode = 'wait_input'
			endedMessage = messageId
		} else if (ended && mode === 'tool' && started.length === 0) {
			// A final message or an API error ends the turn with calls still unanswered. They stay open: no result time is invented.
			pending.clear()
			mode = 'wait_input'
			endedMessage = messageId
		}
	}

	const onUser = (record: JsonObject, at: number, recordAt: number | null, timed: boolean) => {
		const content = asObject(record.message)?.content
		let results = 0
		const resultBlocks = asArray(content).filter((raw) => asObject(raw)?.type === 'tool_result').length
		for (const raw of asArray(content)) {
			const block = asObject(raw)
			if (block === null || block.type !== 'tool_result') continue
			const id = asString(block.tool_use_id)
			if (id === null) continue
			results += 1
			const span = spanById.get(id)
			if (span === undefined) continue
			span.resultChars = resultChars(block.content)
			span.isError = block.is_error === true
			if (span.end === null) {
				span.end = Math.max(at, span.start)
				// The decision sits on the record, not on a block, so it names a call only when the record carries one result.
				if (resultBlocks === 1) approveSpan(span, record.permissionDecision, stampedStart.get(id), recordAt)
			}
			if (span.isError) addError(at, 'tool_error')
			if (timed) pending.delete(id)
		}
		if (timed && results > 0) {
			companionWake = false
			if (mode === 'tool' && pending.size === 0) mode = 'model'
		}

		if (content === undefined || (typeof content !== 'string' && asArray(content).length === 0)) return
		const rule = classifyPrompt(promptFacts(record, content))
		if (rule.error !== undefined) addError(at, rule.error)
		if (!timed) return
		if (rule.outcome === 'end_turn') endTurn()
		else if (rule.outcome !== 'ignore' && results === 0) wake(at, rule.outcome, rule.detail)
		else if (rule.outcome === 'ignore' && mode === 'wait_input') ignoredPrompt = at
	}

	return {
		accept(record) {
			const type = asString(record.type)
			if (type !== 'assistant' && type !== 'user' && type !== 'system') return
			const timestamp = asString(record.timestamp)
			const parsedAt = timestamp === null ? Number.NaN : Date.parse(timestamp)
			const recordAt = Number.isNaN(parsedAt) ? null : parsedAt
			const at = recordAt === null ? clock : Math.max(recordAt, clock)
			if (recordAt !== null && recordAt < clock) outOfOrder += 1
			clock = at

			if (type === 'system') {
				if (record.subtype === 'compact_boundary') {
					const meta = asObject(record.compactMetadata)
					compactions.push({
						thread,
						at,
						trigger: safeValue(meta?.trigger, SAFE_TOOL_NAME),
						preTokens: asNumber(meta?.preTokens),
						postTokens: asNumber(meta?.postTokens),
					})
				} else if (record.subtype === 'api_error') {
					const attempt = asNumber(record.retryAttempt)
					if (attempt === null || attempt === 1) addError(at, 'api_error')
				}
				return
			}

			const timed = main && record.isSidechain !== true
			const open = mode !== 'wait_input'
			if (type === 'assistant') onAssistant(record, at, recordAt, timed)
			else onUser(record, at, recordAt, timed)
			// The turn's end moves with the model and tool records of an open turn, the closing one included.
			// A typed prompt does not move it: one that comes mid-turn, hours after a killed tool, is not work.
			if (timed && (open || mode !== 'wait_input') && (type === 'assistant' || hasToolResult(record))) extendTurn(recordAt ?? at)
		},
		finish() {
			return { toolSpans: spans, wakes, compactions, errors, outOfOrder }
		},
	}
}
