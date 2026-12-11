import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { orcaUserDataDir } from './platform-paths.ts'
import type {
	Addition,
	CodexThreadFacts,
	CompactionEvent,
	ErrorEvent,
	ErrorKind,
	ModelId,
	ParseErrorRecord,
	Request,
	RequestId,
	SkillInvocation,
	Thread,
	ThreadId,
	TimelineFacts,
	TokenCounts,
	ToolSpan,
	Wake,
	WakeSource,
	WindowSample,
} from '../domain.ts'
import {
	BROWSER_MCP_SERVERS,
	localOffsetMinutes,
	parseCodexLine,
	resolveClock,
	sameUsage,
	type CallFacts,
	type ClockTime,
	type CodexEvent,
	type CodexSessionMeta,
	type CodexUsage,
	type CodexUserClass,
	type ScriptHeader,
	type ShellFacts,
	type UserFacts,
} from './codex-parse.ts'

// P7: one Codex rollout in, the facts the cache stores out. Message text, tool input, and tool output never leave
// `codex-parse.ts`; parse errors keep the file, the line number, and the error name only.

export interface CodexAdapterOptions {
	/** Overrides the default rollout roots. Each root has a label that prefixes the stored source path. */
	readonly roots?: readonly CodexRoot[]
	readonly homeDir?: string
}

export interface CodexRoot {
	readonly label: string
	readonly dir: string
}

export interface DiscoveredCodexFile {
	readonly fullPath: string
	/** `<root label>/<path under the root>`: no home directory in it. */
	readonly relPath: string
	readonly sessionId: string
	readonly size: number
	readonly mtimeMs: number
}

export interface ParsedCodexFile {
	readonly sourcePath: string
	readonly size: number
	readonly mtimeMs: number
	readonly thread: Thread
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly timeline: TimelineFacts
	readonly parseErrors: readonly ParseErrorRecord[]
	readonly windowSamples: readonly WindowSample[]
	readonly codex: CodexThreadFacts
}

export function defaultCodexRoots(
	homeDir: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): readonly CodexRoot[] {
	const override = env.AGENT_LEDGER_ORCA_DIR?.trim()
	const orcaDir = override !== undefined && override !== '' ? resolve(override) : orcaUserDataDir({ platform, home: homeDir, env })
	return [
		{ label: 'sessions', dir: join(homeDir, '.codex', 'sessions') },
		{ label: 'archived', dir: join(homeDir, '.codex', 'archived_sessions') },
		{ label: 'multica', dir: join(homeDir, '.codex', 'multica-sessions') },
		{ label: 'orca', dir: join(orcaDir, 'codex-runtime-home', 'home', 'sessions') },
	]
}

const ROLLOUT_FILE = /(?:^|\/)rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/

/**
 * Every rollout under the roots. The same session in two roots (an archived copy, or a `.jsonl` next to its
 * `.jsonl.zst`) is one session: the copy with the later mtime wins, then the larger one.
 */
export async function discoverCodexFiles(options?: CodexAdapterOptions): Promise<DiscoveredCodexFile[]> {
	const roots = options?.roots ?? defaultCodexRoots(options?.homeDir)
	const bySession = new Map<string, DiscoveredCodexFile>()
	for (const root of roots) {
		let names: string[]
		try {
			names = await readdir(root.dir, { recursive: true })
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code === 'ENOENT' || code === 'ENOTDIR') continue
			throw error
		}
		for (const name of names) {
			const sessionId = ROLLOUT_FILE.exec(name)?.[1]
			if (sessionId === undefined) continue
			const fullPath = join(root.dir, name)
			let info
			try {
				info = await stat(fullPath)
			} catch {
				continue
			}
			if (!info.isFile()) continue
			const file: DiscoveredCodexFile = {
				fullPath,
				relPath: `${root.label}/${name}`,
				sessionId,
				size: info.size,
				mtimeMs: info.mtimeMs,
			}
			const known = bySession.get(sessionId)
			if (known === undefined || file.mtimeMs > known.mtimeMs || (file.mtimeMs === known.mtimeMs && file.size > known.size)) {
				bySession.set(sessionId, file)
			}
		}
	}
	return [...bySession.values()].sort((a, b) => a.relPath.localeCompare(b.relPath))
}

/** The whole rollout as one string; lines are cut by `eachLine`, so no second copy of the file is held as an array. */
export async function readCodexRollout(fullPath: string): Promise<string> {
	const raw = await readFile(fullPath)
	return (fullPath.endsWith('.zst') ? zstdDecompressSync(raw) : raw).toString('utf8')
}

function* eachLine(text: string): Generator<string> {
	let from = 0
	while (from <= text.length) {
		const to = text.indexOf('\n', from)
		if (to === -1) {
			yield text.slice(from)
			return
		}
		yield text.slice(from, to)
		from = to + 1
	}
}

// ---------- fold ----------

interface Turn {
	start: number
	end: number | null
	/** The `turn_end` time. Null when the next `turn_start` closed the turn, as after a crash. */
	closedAt: number | null
	wake: WakeSource
	detail: string
	model: string | null
}

interface CallDraft {
	readonly callId: string
	readonly call: CallFacts
	readonly start: number
	end: number | null
	chars: number
	header: ScriptHeader | null
}

interface UserEvent {
	readonly at: number
	readonly seq: number
	readonly origin: 'item' | 'response' | 'event'
	readonly user: UserFacts
}

interface Reading {
	readonly minutes: number
	readonly usedPct: number
	readonly resetsAt: number
	readonly at: number
	readonly limitId: string | null
	readonly planType: string | null
	readonly creditsJson: string | null
}

interface Folded {
	readonly meta: CodexSessionMeta
	firstAt: number
	lastAt: number
	cwd: string | null
	turns: Turn[]
	requests: Request[]
	drafts: CallDraft[]
	commands: Extract<CodexEvent, { kind: 'command' }>[]
	mcpItems: Extract<CodexEvent, { kind: 'mcp_item' }>[]
	userEvents: UserEvent[]
	agentPrompt: UserFacts | null
	additions: Omit<Addition, 'thread'>[]
	skills: { name: string; seq: number }[]
	compactions: CompactionEvent[]
	errors: ErrorEvent[]
	readings: Reading[]
	limitErrors: { at: number; clock: ClockTime | null }[]
	planType: string | null
	outOfOrder: number
}

interface Cursor {
	model: string | null
	/** The `effort` of the latest `turn_context`. Real rollouts do not repeat `turn_context` in every turn (resetting per turn left 2.4 % of requests unknown, against 0.3 % when it carries), so a turn without one keeps the last. */
	effort: string
	prevTotal: CodexUsage | null
	pendingUsage: { at: number; usage: CodexUsage }[]
	drafts: Map<string, CallDraft>
	lastPrompt: number
	seenCatalog: boolean
}

const TRIGGER_WAKE: Readonly<Record<string, WakeSource>> = {
	composer: 'human',
	queue: 'human',
	edit_user_message: 'human',
	exec: 'human',
	send_user_message_async_question: 'human',
	guardian_review: 'system',
	app_tool_create_thread: 'system',
}
const USER_CLASS_WAKE: Readonly<Record<CodexUserClass, WakeSource | null>> = {
	dispatch: 'dispatch',
	orca_message: 'orca_message',
	human: null,
	system: 'system',
}
const AUTOMATION_SOURCES: ReadonlySet<string> = new Set(['automation', 'pull_request_fix_automation'])

const ERROR_KINDS: Readonly<Record<string, ErrorKind>> = {
	usage_limit_exceeded: 'quota_rejected',
	server_overloaded: 'overloaded_529',
}
const SAME_WINDOW_TOLERANCE_MS = 15 * 60_000
const WINDOW_MINUTES: ReadonlySet<number> = new Set([300, 10080])
const ACCOUNT = 'codex'
/** A level is a short word. Anything else is not stored: it could be text. */
const EFFORT_WORD = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/

/** The effort as the harness wrote it (`low` to `ultra`, and whatever it adds later); `unknown` when the record has none. */
export function normalizeEffort(raw: string | null): string {
	return raw !== null && EFFORT_WORD.test(raw) ? raw : 'unknown'
}

function emptyTokens(): TokenCounts {
	return { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0 }
}

function tokensOf(usage: CodexUsage): TokenCounts {
	// `reasoning` is part of `output`; the ledger subtracts it where it prices output.
	return { ...emptyTokens(), uncached: Math.max(0, usage.input - usage.cached), cacheRead: usage.cached, output: usage.output, reasoning: usage.reasoning }
}

/** The id of a replayed request names the parent thread's history; the exact parent request is not derivable. */
export function replayMarker(parentThreadId: string | null): RequestId {
	return `${parentThreadId ?? 'unknown'}:history` as RequestId
}

type Handlers = {
	[K in CodexEvent['kind']]: (state: Folded, cursor: Cursor, event: Extract<CodexEvent, { kind: K }>, ordinal: number, replay: boolean) => void
}

/** The v2 fields of a window sample: each is present only when the record said it. */
function planFacts(facts: { limitId: string | null; planType: string | null; creditsJson: string | null }): Pick<WindowSample, 'limitId' | 'planType' | 'creditsJson'> {
	return {
		...(facts.limitId === null ? {} : { limitId: facts.limitId }),
		...(facts.planType === null ? {} : { planType: facts.planType }),
		...(facts.creditsJson === null ? {} : { creditsJson: facts.creditsJson }),
	}
}

function seqNow(state: Folded): number {
	return state.requests.length
}

function pushAddition(state: Folded, addition: Omit<Addition, 'thread' | 'seq'>): void {
	state.additions.push({ ...addition, seq: seqNow(state) })
}

const HANDLERS: Handlers = {
	meta: () => {},
	turn_context: (state, cursor, event) => {
		cursor.model = event.model ?? cursor.model
		cursor.effort = normalizeEffort(event.effort)
		const turn = state.turns.at(-1)
		if (turn !== undefined) turn.model = cursor.model
	},
	turn_start: (state, cursor, event, _ordinal, replay) => {
		if (replay) return
		const open = state.turns.at(-1)
		if (open !== undefined && open.end === null) open.end = event.at
		const known = event.trigger === null ? undefined : TRIGGER_WAKE[event.trigger]
		state.turns.push({
			start: event.at,
			end: null,
			closedAt: null,
			wake: known ?? 'system',
			detail: event.trigger === null ? 'no_trigger' : `trigger:${event.trigger}`,
			model: cursor.model,
		})
	},
	turn_end: (state, _cursor, event, _ordinal, replay) => {
		if (replay) return
		const turn = state.turns.findLast((candidate) => candidate.end === null)
		if (turn !== undefined) {
			turn.end = event.at
			turn.closedAt = event.at
		}
		if (event.aborted) state.errors.push({ thread: state.meta.id as ThreadId, at: event.at, kind: 'interrupted', resetsAtMs: null })
		if (event.errorCode === null) return
		const kind = ERROR_KINDS[event.errorCode] ?? 'api_error'
		if (kind === 'quota_rejected') state.limitErrors.push({ at: event.at, clock: event.resetClock })
		else state.errors.push({ thread: state.meta.id as ThreadId, at: event.at, kind, resetsAtMs: null })
	},
	usage_record: (_state, cursor, event) => {
		cursor.pendingUsage.push({ at: event.at, usage: event.usage })
	},
	token_count: (state, cursor, event, ordinal, replay) => {
		const { total, last, windows, planType, limitId, creditsJson } = event.count
		if (!replay) state.planType = planType ?? state.planType
		const repeated = total !== null && cursor.prevTotal !== null && sameUsage(cursor.prevTotal, total)
		const record = (at: number): void => {
			if (replay) return
			for (const window of windows) {
				if (!WINDOW_MINUTES.has(window.minutes)) continue
				state.readings.push({ minutes: window.minutes, usedPct: window.usedPct, resetsAt: window.resetsAt, at, limitId, planType, creditsJson })
			}
		}
		if (total === null || last === null || repeated) {
			record(event.at)
			return
		}
		cursor.prevTotal = total
		const matched = cursor.pendingUsage.findIndex((entry) => sameUsage(entry.usage, last))
		const at = matched === -1 ? event.at : cursor.pendingUsage[matched]!.at
		if (matched !== -1) cursor.pendingUsage.splice(0, matched + 1)
		record(event.at)
		const sample = replay
			? null
			: (windows
					.filter((window) => WINDOW_MINUTES.has(window.minutes))
					.map(
						(window): WindowSample => ({
							provider: 'codex',
							account: ACCOUNT,
							windowMinutes: window.minutes as 300 | 10080,
							at: event.at,
							usedPercent: window.usedPct,
							resetsAt: window.resetsAt,
							source: 'codex_rollout',
							...planFacts({ limitId, planType, creditsJson }),
						}),
					)
					.sort((a, b) => a.windowMinutes - b.windowMinutes)[0] ?? null)
		const thread = state.meta.id as ThreadId
		state.requests.push({
			id: `${thread}:${ordinal}` as RequestId,
			thread,
			seq: state.requests.length,
			segment: 0,
			at,
			model: (cursor.model ?? 'unknown') as ModelId,
			tokens: tokensOf(last),
			usageTrust: 'exact',
			skill: null,
			branch: state.meta.branch,
			cwd: state.cwd,
			replayOf: replay ? replayMarker(state.meta.parentThreadId) : null,
			window: sample,
			effort: cursor.effort,
		})
		cursor.lastPrompt = last.input
	},
	call: (state, cursor, event, _ordinal, replay) => {
		if (replay) return
		const draft: CallDraft = { callId: event.callId, call: event.call, start: event.at, end: null, chars: 0, header: null }
		state.drafts.push(draft)
		cursor.drafts.set(event.callId, draft)
	},
	call_output: (state, cursor, event, _ordinal, replay) => {
		if (replay) return
		const draft = cursor.drafts.get(event.callId)
		if (draft === undefined || draft.end !== null) return
		draft.end = event.at
		draft.chars = event.chars
		draft.header = event.header
		pushAddition(state, {
			kind: 'tool_result',
			name: draft.call.tool,
			key: draft.call.shell?.program ?? null,
			toolUseId: event.callId,
			chars: event.chars,
			callChars: draft.call.inputChars,
			image: false,
			persisted: false,
		})
	},
	command: (state, _cursor, event, _ordinal, replay) => {
		if (!replay) state.commands.push(event)
	},
	mcp_item: (state, _cursor, event, _ordinal, replay) => {
		if (!replay) state.mcpItems.push(event)
	},
	user_message: (state, _cursor, event, _ordinal, replay) => {
		if (!replay) state.userEvents.push({ at: event.at, seq: seqNow(state), origin: event.origin, user: event.user })
	},
	agent_message: (state, _cursor, event, _ordinal, replay) => {
		if (!replay) state.agentPrompt ??= event.user
	},
	skills_catalog: (state, cursor, event) => {
		// The catalog sits in the replayed history too; count it once.
		if (cursor.seenCatalog) return
		cursor.seenCatalog = true
		pushAddition(state, { kind: 'skill_catalog', name: null, key: null, toolUseId: null, chars: event.chars, callChars: 0, image: false, persisted: false })
	},
	skill_use: (state, _cursor, event, _ordinal, replay) => {
		if (replay) return
		state.skills.push({ name: event.name, seq: seqNow(state) })
		pushAddition(state, { kind: 'skill_body', name: event.name, key: null, toolUseId: null, chars: event.chars, callChars: 0, image: false, persisted: false })
	},
	compacted: (state, cursor, event, _ordinal, replay) => {
		if (replay) return
		state.compactions.push({
			thread: state.meta.id as ThreadId,
			at: event.at,
			trigger: null,
			preTokens: cursor.lastPrompt || null,
			postTokens: null,
		})
	},
}

function dispatchEvent(state: Folded, cursor: Cursor, event: CodexEvent, ordinal: number, replay: boolean): void {
	const handler = HANDLERS[event.kind] as (s: Folded, c: Cursor, e: CodexEvent, o: number, r: boolean) => void
	handler(state, cursor, event, ordinal, replay)
}

// ---------- tool spans ----------

const WINDOW_SLACK_MS = 100
const MAX_OVERLAP_LOOKBACK = 32

function attachByTime<T extends { start: number; end: number }>(drafts: readonly CallDraft[], items: readonly T[]): Map<CallDraft, T[]> {
	const attached = new Map<CallDraft, T[]>()
	// The index of the last draft that started at or before `limit`.
	const lastStartedBy = (limit: number): number => {
		let low = 0
		let high = drafts.length - 1
		let found = -1
		while (low <= high) {
			const mid = (low + high) >> 1
			if (drafts[mid]!.start <= limit) {
				found = mid
				low = mid + 1
			} else high = mid - 1
		}
		return found
	}
	for (const item of items) {
		// A call that was already running when the item started owns it; the slack only catches an item stamped just before its call.
		// Calls can overlap, so look back past a call that had already ended. A call that never ended owns nothing by this rule:
		// the item may belong to the call that follows it.
		let owner = -1
		for (let at = lastStartedBy(item.start), back = 0; at !== -1 && back < MAX_OVERLAP_LOOKBACK; at -= 1, back += 1) {
			const end = drafts[at]!.end
			if (end !== null && item.start <= end && item.end <= end + WINDOW_SLACK_MS) {
				owner = at
				break
			}
		}
		const found = owner !== -1 ? owner : lastStartedBy(item.start + WINDOW_SLACK_MS)
		const draft = found === -1 ? undefined : drafts[found]
		if (draft === undefined || item.start < draft.start - WINDOW_SLACK_MS) continue
		if (draft.end !== null && item.end > draft.end + WINDOW_SLACK_MS) continue
		const list = attached.get(draft) ?? []
		list.push(item)
		attached.set(draft, list)
	}
	return attached
}

function buildToolSpans(state: Folded): ToolSpan[] {
	const commands = attachByTime(state.drafts, state.commands)
	const mcps = attachByTime(state.drafts, state.mcpItems)
	const thread = state.meta.id as ThreadId
	return state.drafts.map((draft): ToolSpan => {
		const inner = commands.get(draft) ?? []
		const innerMcp = mcps.get(draft) ?? []
		const dominant = inner.reduce<(typeof inner)[number] | null>((best, item) => (best === null || item.end - item.start > best.end - best.start ? item : best), null)
		const shell: ShellFacts | null = draft.call.shell ?? dominant?.shell ?? null
		const onlyMcp = inner.length === 0 && innerMcp.length > 0 && draft.call.tool === draft.call.name
		// A call that carries its own command is one command; a wrapper that ran several is a chain.
		const chained = shell !== null && (shell.chain || (draft.call.shell === null && inner.length > 1))
		const browser = draft.call.browserVia !== null || innerMcp.some((item) => BROWSER_MCP_SERVERS.has(item.server))
		const span: ToolSpan = {
			thread,
			toolUseId: draft.callId,
			tool: onlyMcp ? `mcp:${innerMcp[0]!.server}` : draft.call.tool,
			program: shell?.program ?? null,
			sub: shell?.sub ?? null,
			start: draft.start,
			end: draft.end,
			background: draft.header === 'running',
			resultChars: draft.chars,
			inputChars: draft.call.inputChars,
			// Call-level status only: a failing inner command inside a completed script is not a failed call.
			isError: draft.header === 'failed' || innerMcp.some((item) => item.isError),
			subagentType: null,
			subagentModel: null,
			...(shell === null ? {} : { cls: shell.cls, chain: chained, ...(shell.shape === null ? {} : { shape: shell.shape }) }),
		}
		return browser ? { ...span, browser: true } : span
	})
}

// ---------- assembly ----------

function selectUserEvents(events: readonly UserEvent[]): UserEvent[] {
	for (const origin of ['item', 'response', 'event'] as const) {
		const chosen = events.filter((event) => event.origin === origin)
		if (chosen.length > 0) return chosen
	}
	return []
}

export interface FoldedCodex {
	readonly thread: Thread
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly timeline: TimelineFacts
	readonly parseErrors: readonly ParseErrorRecord[]
	readonly windowSamples: readonly WindowSample[]
	readonly codex: CodexThreadFacts
}

function hasOwnMeta(lines: Iterable<string>, id: string): boolean {
	for (const line of lines) {
		if (line.length > 0 && line.slice(0, 400).includes('"session_meta"') && line.includes(id)) return true
	}
	return false
}

/** Folds the lines of one rollout. Returns `null` when the file has no `session_meta` record. */
export function foldCodexRollout(sourcePath: string, rollout: string | readonly string[], fileSessionId?: string): FoldedCodex | null {
	const lines: Iterable<string> = typeof rollout === 'string' ? eachLine(rollout) : rollout
	let state: Folded | null = null
	// A fork can open with its parent's `session_meta`; the thread is the one the file name says, when a record says so too.
	const ownMeta = fileSessionId !== undefined && hasOwnMeta(typeof rollout === 'string' ? eachLine(rollout) : rollout, fileSessionId)
	const cursor: Cursor = { model: null, effort: 'unknown', prevTotal: null, pendingUsage: [], drafts: new Map(), lastPrompt: 0, seenCatalog: false }
	const parseErrors: ParseErrorRecord[] = []
	let previousAt = 0
	let index = -1
	for (const line of lines) {
		index += 1
		if (line === '') continue
		const parsed = parseCodexLine(line)
		if (parsed === 'bad') {
			parseErrors.push({ file: sourcePath, line: index + 1, errorName: 'SyntaxError' })
			continue
		}
		if (parsed === null) continue
		const { event } = parsed
		const ordinal = parsed.ordinal ?? index
		if (state === null) {
			if (event.kind !== 'meta') continue
			if (ownMeta && event.meta.id !== fileSessionId) continue
			state = {
				meta: fileSessionId === undefined ? event.meta : { ...event.meta, id: fileSessionId },
				firstAt: event.at,
				lastAt: event.at,
				cwd: event.meta.cwd,
				turns: [],
				requests: [],
				drafts: [],
				commands: [],
				mcpItems: [],
				userEvents: [],
				agentPrompt: null,
				additions: [],
				skills: [],
				compactions: [],
				errors: [],
				readings: [],
				limitErrors: [],
				planType: null,
				outOfOrder: 0,
			}
			previousAt = event.at
			continue
		}
		if (event.kind === 'meta') continue
		if (event.at < previousAt) state.outOfOrder += 1
		previousAt = Math.max(previousAt, event.at)
		const replay = ordinal < (state.meta.historyStart ?? 0)
		if (!replay) state.lastAt = Math.max(state.lastAt, event.at)
		dispatchEvent(state, cursor, event, ordinal, replay)
	}
	if (state === null) return null
	return assemble(sourcePath, state, parseErrors)
}

function assemble(sourcePath: string, state: Folded, parseErrors: ParseErrorRecord[]): FoldedCodex {
	const { meta } = state
	const thread = meta.id as ThreadId
	const userEvents = selectUserEvents(state.userEvents)
	const firstUser = userEvents[0]?.user ?? state.agentPrompt
	const startedAt = state.turns[0]?.start ?? state.firstAt
	const endedAt = Math.max(state.lastAt, startedAt)
	const automated = meta.threadSource !== null && AUTOMATION_SOURCES.has(meta.threadSource)

	const turns: Turn[] = state.turns.length > 0 ? state.turns : [{ start: startedAt, end: endedAt, closedAt: null, wake: 'system', detail: 'no_turn', model: null }]
	const wakes: Wake[] = turns.map((turn) => {
		const end = turn.closedAt
		const wakeUser = userEvents.find((event) => event.at >= turn.start && event.at < (turn.end ?? Number.POSITIVE_INFINITY))
		const fromUser = wakeUser === undefined ? null : USER_CLASS_WAKE[wakeUser.user.cls]
		if (wakeUser !== undefined && fromUser !== null) return { thread, at: turn.start, source: fromUser, detail: `user:${wakeUser.user.cls}`, end }
		if (wakeUser !== undefined) {
			return automated
				? { thread, at: turn.start, source: 'scheduled', detail: `automation:${meta.threadSource}`, end }
				: { thread, at: turn.start, source: 'human', detail: 'user:human', end }
		}
		return { thread, at: turn.start, source: turn.wake, detail: turn.detail, end }
	})

	const offset = localOffsetMinutes(sourcePath, state.firstAt)
	const errors: ErrorEvent[] = [...state.errors]
	const hits: { at: number; resetsAtMs: number | null }[] = state.limitErrors.map((hit) => ({
		at: hit.at,
		resetsAtMs: hit.clock === null ? null : resolveClock(hit.clock, hit.at, offset),
	}))
	// A window pinned at 100% is a hit too, once per reset window; an error hit near it already says so.
	const maxed = new Map<number, number[]>()
	for (const reading of state.readings) {
		if (reading.usedPct < 100) continue
		const seen = maxed.get(reading.minutes) ?? []
		if (seen.some((resetsAt) => Math.abs(resetsAt - reading.resetsAt) <= SAME_WINDOW_TOLERANCE_MS)) continue
		seen.push(reading.resetsAt)
		maxed.set(reading.minutes, seen)
		if (hits.some((hit) => Math.abs(hit.at - reading.at) <= SAME_WINDOW_TOLERANCE_MS)) continue
		hits.push({ at: reading.at, resetsAtMs: reading.resetsAt })
	}
	for (const hit of hits) errors.push({ thread, at: hit.at, kind: 'quota_rejected', resetsAtMs: hit.resetsAtMs })
	errors.sort((a, b) => a.at - b.at)

	// One WindowSample row per change of a window's reading; unchanged repeats add nothing. Each limit has its own windows.
	const windowSamples: WindowSample[] = []
	const lastReading = new Map<string, Reading>()
	for (const reading of state.readings) {
		const key = `${reading.limitId ?? ''}:${reading.minutes}`
		const previous = lastReading.get(key)
		if (previous !== undefined && previous.usedPct === reading.usedPct && previous.resetsAt === reading.resetsAt && previous.planType === reading.planType && previous.creditsJson === reading.creditsJson) continue
		lastReading.set(key, reading)
		windowSamples.push({
			provider: 'codex',
			account: ACCOUNT,
			windowMinutes: reading.minutes as 300 | 10080,
			at: reading.at,
			usedPercent: reading.usedPct,
			resetsAt: reading.resetsAt,
			source: 'codex_rollout',
			...planFacts(reading),
		})
	}

	const isChild = meta.threadSource === 'subagent' || meta.threadSource === 'guardian_review'
	const sessionThread: Thread = {
		id: thread,
		provider: 'codex',
		sessionId: meta.id,
		parent: null,
		agentType: meta.threadSource ?? meta.originator,
		source: meta.threadSource ?? meta.source ?? 'unknown',
		startedAt,
		file: sourcePath,
	}
	const userAdditions: Addition[] = userEvents.map((event) => ({
		thread,
		seq: event.seq,
		kind: 'user',
		name: null,
		key: null,
		toolUseId: null,
		chars: event.user.chars,
		callChars: 0,
		image: false,
		persisted: false,
	}))
	const additions = [...state.additions.map((addition): Addition => ({ ...addition, thread })), ...userAdditions].sort((a, b) => a.seq - b.seq)
	const timeline: TimelineFacts = {
		toolSpans: buildToolSpans(state),
		wakes,
		compactions: state.compactions,
		errors,
		outOfOrder: state.outOfOrder,
	}
	const codex: CodexThreadFacts = {
		thread,
		originator: meta.originator,
		source: meta.source,
		threadSource: meta.threadSource,
		parentSessionId: isChild ? meta.parentThreadId : null,
		oneShot: meta.source === 'exec',
		planType: state.planType,
		cwd: state.cwd,
		branch: meta.branch,
		endedAt,
		firstUserChars: firstUser?.chars ?? 0,
		firstUserClass: firstUser?.cls ?? null,
		orcaSessionId: firstUser?.orcaSessionId ?? null,
		taskIds: firstUser?.taskIds ?? [],
		dispatchIds: firstUser?.dispatchIds ?? [],
	}
	return {
		thread: sessionThread,
		requests: state.requests,
		additions,
		skillInvocations: state.skills.map((skill) => ({ thread, seq: skill.seq, name: skill.name, toolUseId: null })),
		timeline,
		parseErrors,
		windowSamples,
		codex,
	}
}

/** Reads and folds one discovered rollout. `null` when the file vanished or has no `session_meta`. */
export async function parseCodexFile(file: DiscoveredCodexFile): Promise<ParsedCodexFile | null> {
	let lines: string
	try {
		lines = await readCodexRollout(file.fullPath)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
		throw error
	}
	const folded = foldCodexRollout(file.relPath, lines, file.sessionId)
	if (folded === null) return null
	return { sourcePath: file.relPath, size: file.size, mtimeMs: file.mtimeMs, ...folded }
}
