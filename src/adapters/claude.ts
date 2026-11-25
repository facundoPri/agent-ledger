import { existsSync, statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type {
	ClaudeThreadClass,
	CostStateObservation,
	ModelId,
	ParseErrorRecord,
	Request,
	RequestId,
	Thread,
	ThreadId,
	TokenCounts,
	UsageTrust,
} from '../domain.ts'

export interface ClaudeAdapterOptions {
	readonly claudeDir?: string
	readonly signal?: AbortSignal
}

export interface ClaudeCorpusResult {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly costStates: readonly CostStateObservation[]
	readonly parseErrors: readonly ParseErrorRecord[]
	readonly filesScanned: number
	readonly durationMs: number
}

interface DiscoveredTranscript {
	readonly fullPath: string
	readonly relPath: string
	readonly threadId: ThreadId
	readonly sessionId: string
	readonly source: ClaudeThreadClass
	readonly parentThreadId: ThreadId | null
	readonly metaFullPath: string | null
	readonly metaRelPath: string | null
}

interface RequestDraft {
	readonly id: RequestId
	readonly seq: number
	at: number
	model: ModelId
	tokens: TokenCounts
	usageTrust: UsageTrust
	skill: string | null
	branch: string | null
	cwd: string | null
}

const PREFIX_SCAN_BYTES = 200
const LEADING_TYPE_PATTERN = /^\{\s*"type"\s*:\s*"([^"]+)"/
const SYNTHETIC_MODEL = '<synthetic>'
const MODEL_CONTEXT_SUFFIX = /\[1m\]$/i
const MODEL_DATE_SUFFIX = /-\d{8}$/

const SKIPPED_PREFIX_TYPES: ReadonlySet<string> = new Set([
	'api-request',
	'api-request-blob',
	'api-request-shape',
	'last-prompt',
	'file-history-snapshot',
	'file-history-delta',
	'queue-operation',
	'ai-title',
	'custom-title',
	'atis-latch',
	'session-owner',
	'permission-mode',
	'agent-name',
	'agent-setting',
	'pr-link',
	'frame-link',
	'bridge-session',
	'tools-used',
	'artifact-autoreact-ledger',
	'artifact-comment-monitor',
	'data-flow-records',
	'continued-in',
	'derived-from',
	'fork-context-ref',
	'worktree-state',
	'control_response',
])

function toErrorName(error: unknown): string {
	if (error instanceof Error && error.name.length > 0) {
		return error.name
	}
	return 'Error'
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null
}

function asNonNegativeNumber(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function parseTimestampMs(value: unknown): number | null {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
		return Math.trunc(value)
	}
	if (typeof value === 'string' && value.length > 0) {
		const parsed = Date.parse(value)
		if (Number.isFinite(parsed)) return parsed
	}
	return null
}

export function normalizeModelId(raw: string): ModelId {
	const cleaned = raw.trim().replace(MODEL_CONTEXT_SUFFIX, '').replace(MODEL_DATE_SUFFIX, '')
	return cleaned as ModelId
}

export function isClaudeFamilyModel(model: string): boolean {
	return model.startsWith('claude-')
}

function resolveClaudeDirInfo(
	options?: Pick<ClaudeAdapterOptions, 'claudeDir'>,
	env: NodeJS.ProcessEnv = process.env,
): { readonly dir: string; readonly explicit: boolean } {
	if (options?.claudeDir !== undefined) {
		const trimmed = options.claudeDir.trim()
		if (trimmed.length === 0) {
			const error = new Error('Configured Claude directory is empty')
			error.name = 'ClaudeDirNotFoundError'
			throw error
		}
		return { dir: resolve(trimmed), explicit: true }
	}
	if (env.AGENT_LEDGER_CLAUDE_DIR !== undefined) {
		const trimmed = env.AGENT_LEDGER_CLAUDE_DIR.trim()
		if (trimmed.length === 0) {
			const error = new Error('Configured Claude directory is empty')
			error.name = 'ClaudeDirNotFoundError'
			throw error
		}
		return { dir: resolve(trimmed), explicit: true }
	}
	return { dir: join(homedir(), '.claude'), explicit: false }
}

export function resolveClaudeDir(
	options?: Pick<ClaudeAdapterOptions, 'claudeDir'>,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return resolveClaudeDirInfo(options, env).dir
}

async function discoverClaudeTranscripts(projectsDir: string): Promise<DiscoveredTranscript[]> {
	if (!existsSync(projectsDir)) return []

	const discovered: DiscoveredTranscript[] = []
	const slugs = await readdir(projectsDir, { withFileTypes: true })

	for (const slugEntry of slugs) {
		if (!slugEntry.isDirectory() || slugEntry.name.startsWith('.')) continue
		const slug = slugEntry.name
		const slugDir = join(projectsDir, slug)
		const entries = await readdir(slugDir, { withFileTypes: true })

		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue

			if (entry.isFile() && entry.name.endsWith('.jsonl')) {
				const sessionId = entry.name.slice(0, -6)
				if (sessionId.length === 0) continue
				const relPath = `${slug}/${entry.name}`
				discovered.push({
					fullPath: join(slugDir, entry.name),
					relPath,
					threadId: `${slug}/${sessionId}` as ThreadId,
					sessionId,
					source: 'main',
					parentThreadId: null,
					metaFullPath: null,
					metaRelPath: null,
				})
				continue
			}

			if (!entry.isDirectory()) continue
			const parentSessionId = entry.name
			const parentThreadId = `${slug}/${parentSessionId}` as ThreadId
			const subagentsDir = join(slugDir, parentSessionId, 'subagents')
			if (!existsSync(subagentsDir)) continue

			const subEntries = await readdir(subagentsDir, { withFileTypes: true })
			for (const subEntry of subEntries) {
				if (subEntry.isFile() && subEntry.name.startsWith('agent-') && subEntry.name.endsWith('.jsonl')) {
					const stem = subEntry.name.slice(0, -6)
					const relPath = `${slug}/${parentSessionId}/subagents/${subEntry.name}`
					const metaRelPath = `${slug}/${parentSessionId}/subagents/${stem}.meta.json`
					discovered.push({
						fullPath: join(subagentsDir, subEntry.name),
						relPath,
						threadId: `${slug}/${parentSessionId}/subagents/${stem}` as ThreadId,
						sessionId: parentSessionId,
						source: 'subagent',
						parentThreadId,
						metaFullPath: join(subagentsDir, `${stem}.meta.json`),
						metaRelPath,
					})
					continue
				}

				if (subEntry.isDirectory() && subEntry.name === 'workflows') {
					const workflowsDir = join(subagentsDir, 'workflows')
					const workflowDirs = await readdir(workflowsDir, { withFileTypes: true })
					for (const wfDir of workflowDirs) {
						if (!wfDir.isDirectory() || wfDir.name.startsWith('.')) continue
						const wfFullDir = join(workflowsDir, wfDir.name)
						const wfFiles = await readdir(wfFullDir, { withFileTypes: true })
						for (const wfFile of wfFiles) {
							if (!wfFile.isFile() || !wfFile.name.startsWith('agent-') || !wfFile.name.endsWith('.jsonl')) {
								continue
							}
							const stem = wfFile.name.slice(0, -6)
							const relPath = `${slug}/${parentSessionId}/subagents/workflows/${wfDir.name}/${wfFile.name}`
							const metaRelPath = `${slug}/${parentSessionId}/subagents/workflows/${wfDir.name}/${stem}.meta.json`
							discovered.push({
								fullPath: join(wfFullDir, wfFile.name),
								relPath,
								threadId: `${slug}/${parentSessionId}/subagents/workflows/${wfDir.name}/${stem}` as ThreadId,
								sessionId: parentSessionId,
								source: 'workflow',
								parentThreadId,
								metaFullPath: join(wfFullDir, `${stem}.meta.json`),
								metaRelPath,
							})
						}
					}
				}
			}
		}
	}

	discovered.sort((a, b) => a.relPath.localeCompare(b.relPath))
	return discovered
}

async function readAgentMeta(
	metaFullPath: string | null,
	metaRelPath: string | null,
	parseErrors: ParseErrorRecord[],
): Promise<{ readonly toolUseId: string | null; readonly agentType: string | null }> {
	if (!metaFullPath || !metaRelPath || !existsSync(metaFullPath)) {
		return { toolUseId: null, agentType: null }
	}

	let rawText: string
	try {
		rawText = await readFile(metaFullPath, 'utf8')
	} catch {
		return { toolUseId: null, agentType: null }
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(rawText)
	} catch (error) {
		parseErrors.push({
			file: metaRelPath,
			line: 1,
			errorName: toErrorName(error),
		})
		return { toolUseId: null, agentType: null }
	}

	if (!isRecord(parsed)) {
		return { toolUseId: null, agentType: null }
	}

	return {
		toolUseId: asNonEmptyString(parsed.toolUseId),
		agentType: asNonEmptyString(parsed.agentType),
	}
}

const SKIPPED_INLINE_TYPES: readonly string[] = [
	'"type":"user"',
	'"type": "user"',
	'"type":"system"',
	'"type": "system"',
	'"type":"progress"',
	'"type": "progress"',
	'"type":"attachment"',
	'"type": "attachment"',
	'"type":"summary"',
	'"type": "summary"',
]

function shouldParseLine(line: string): boolean {
	const head = line.slice(0, PREFIX_SCAN_BYTES)
	const leading = LEADING_TYPE_PATTERN.exec(head)
	if (leading) {
		const recordType = leading[1]!
		if (SKIPPED_PREFIX_TYPES.has(recordType)) {
			return false
		}
		if (recordType === 'assistant' || recordType === 'cost-state') {
			return true
		}
		return !line.endsWith('}')
	}

	if (
		line.includes('"type":"assistant"') ||
		line.includes('"type": "assistant"') ||
		line.includes('"type":"cost-state"') ||
		line.includes('"type": "cost-state"')
	) {
		return true
	}

	if (line.endsWith('}')) {
		for (const marker of SKIPPED_INLINE_TYPES) {
			if (line.includes(marker)) {
				return false
			}
		}
	}

	// Lines with no recognized type marker (including torn lines ending in a nested '}') fall through to JSON.parse.
	return true
}

function parseUsageTokens(usage: Record<string, unknown>): TokenCounts {
	const uncached = asNonNegativeNumber(usage.input_tokens)
	const cacheRead = asNonNegativeNumber(usage.cache_read_input_tokens)
	const output = asNonNegativeNumber(usage.output_tokens)

	const totalCacheWrite = asNonNegativeNumber(usage.cache_creation_input_tokens)
	let cacheWrite5m = 0
	let cacheWrite1h = 0

	if (isRecord(usage.cache_creation)) {
		cacheWrite5m = asNonNegativeNumber(usage.cache_creation.ephemeral_5m_input_tokens)
		cacheWrite1h = asNonNegativeNumber(usage.cache_creation.ephemeral_1h_input_tokens)
		const remainder = totalCacheWrite - (cacheWrite5m + cacheWrite1h)
		if (remainder > 0) {
			cacheWrite5m += remainder
		}
	} else if (totalCacheWrite > 0) {
		cacheWrite5m = totalCacheWrite
	}

	let reasoning = 0
	if (isRecord(usage.output_tokens_details)) {
		reasoning = asNonNegativeNumber(usage.output_tokens_details.thinking_tokens)
	}

	return {
		uncached,
		cacheRead,
		cacheWrite5m,
		cacheWrite1h,
		output,
		reasoning,
	}
}

function extractCostStateObservations(
	record: Record<string, unknown>,
	fallbackAt: number,
): CostStateObservation[] {
	if (!isRecord(record.modelUsage)) return []

	const at = parseTimestampMs(record.startTime) ?? fallbackAt
	const observations: CostStateObservation[] = []

	for (const [rawModel, rawEntry] of Object.entries(record.modelUsage)) {
		if (rawModel === SYNTHETIC_MODEL || rawModel.trim().length === 0) continue
		if (!isRecord(rawEntry)) continue

		const costUsd = rawEntry.costUSD
		if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd <= 0) continue

		const uncached = asNonNegativeNumber(rawEntry.inputTokens)
		const output = asNonNegativeNumber(rawEntry.outputTokens)
		const cacheRead = asNonNegativeNumber(rawEntry.cacheReadInputTokens)
		const totalCacheWrite = asNonNegativeNumber(rawEntry.cacheCreationInputTokens)
		const hasExplicitSplit =
			rawEntry.cacheCreationEphemeral5mInputTokens !== undefined ||
			rawEntry.cacheCreationEphemeral1hInputTokens !== undefined
		const hasWriteSplit = hasExplicitSplit || totalCacheWrite === 0

		let cacheWrite5m = 0
		let cacheWrite1h = 0
		if (hasExplicitSplit) {
			cacheWrite5m = asNonNegativeNumber(rawEntry.cacheCreationEphemeral5mInputTokens)
			cacheWrite1h = asNonNegativeNumber(rawEntry.cacheCreationEphemeral1hInputTokens)
			const remainder = totalCacheWrite - (cacheWrite5m + cacheWrite1h)
			if (remainder > 0) {
				cacheWrite5m += remainder
			}
		} else {
			cacheWrite5m = totalCacheWrite
		}

		observations.push({
			model: normalizeModelId(rawModel),
			at,
			tokens: {
				uncached,
				cacheRead,
				cacheWrite5m,
				cacheWrite1h,
				output,
				reasoning: asNonNegativeNumber(rawEntry.thinkingTokens),
			},
			costUsd,
			hasWriteSplit,
			webSearchRequests: asNonNegativeNumber(rawEntry.webSearchRequests),
		})
	}

	return observations
}

async function parseTranscriptFile(
	item: DiscoveredTranscript,
	parseErrors: ParseErrorRecord[],
): Promise<{
	readonly thread: Thread
	readonly requests: readonly Request[]
	readonly costStates: readonly CostStateObservation[]
}> {
	const [content, fileInfo, meta] = await Promise.all([
		readFile(item.fullPath, 'utf8'),
		stat(item.fullPath),
		readAgentMeta(item.metaFullPath, item.metaRelPath, parseErrors),
	])

	const draftsByMsgId = new Map<string, RequestDraft>()
	let nextSeq = 0
	let earliestAt = Number.POSITIVE_INFINITY
	let latestAt = 0
	let lastCostStateRecord: Record<string, unknown> | null = null

	let lineNumber = 0
	let pos = 0
	const len = content.length

	while (pos < len) {
		lineNumber += 1
		let end = content.indexOf('\n', pos)
		if (end === -1) {
			end = len
		}

		let lineEnd = end
		while (lineEnd > pos && (content.charCodeAt(lineEnd - 1) === 0x0d || content.charCodeAt(lineEnd - 1) === 0x20 || content.charCodeAt(lineEnd - 1) === 0x09)) {
			lineEnd -= 1
		}
		let lineStart = pos
		while (lineStart < lineEnd && (content.charCodeAt(lineStart) === 0x20 || content.charCodeAt(lineStart) === 0x09)) {
			lineStart += 1
		}
		pos = end + 1

		if (lineStart >= lineEnd) continue

		const line = content.slice(lineStart, lineEnd)
		if (!shouldParseLine(line)) continue

		let parsed: unknown
		try {
			parsed = JSON.parse(line)
		} catch (error) {
			parseErrors.push({
				file: item.relPath,
				line: lineNumber,
				errorName: toErrorName(error),
			})
			continue
		}

		if (!isRecord(parsed)) continue

		if (parsed.type === 'cost-state') {
			lastCostStateRecord = parsed
			continue
		}

		if (parsed.type !== 'assistant') continue

		const message = parsed.message
		if (!isRecord(message)) continue

		const rawModel = asNonEmptyString(message.model)
		if (!rawModel || rawModel === SYNTHETIC_MODEL) continue

		const msgId = asNonEmptyString(message.id)
		const usage = message.usage
		if (!msgId || !isRecord(usage)) continue

		const model = normalizeModelId(rawModel)
		if (model.length === 0) continue

		const at = parseTimestampMs(parsed.timestamp) ?? 0
		if (at > 0) {
			if (at < earliestAt) earliestAt = at
			if (at > latestAt) latestAt = at
		}

		const tokens = parseUsageTokens(usage)
		const usageTrust: UsageTrust = isClaudeFamilyModel(model) ? 'exact' : 'partial'
		const skill = asNonEmptyString(parsed.attributionSkill)
		const branch = asNonEmptyString(parsed.gitBranch)
		const cwd = asNonEmptyString(parsed.cwd)

		const existing = draftsByMsgId.get(msgId)
		if (existing) {
			// Later content blocks sharing message.id carry the cumulative final usage.
			existing.tokens = tokens
			existing.model = model
			existing.usageTrust = usageTrust
			if (existing.at === 0 && at > 0) existing.at = at
			if (existing.skill === null && skill !== null) existing.skill = skill
			if (existing.branch === null && branch !== null) existing.branch = branch
			if (existing.cwd === null && cwd !== null) existing.cwd = cwd
		} else {
			draftsByMsgId.set(msgId, {
				id: msgId as RequestId,
				seq: nextSeq,
				at,
				model,
				tokens,
				usageTrust,
				skill,
				branch,
				cwd,
			})
			nextSeq += 1
		}
	}

	const fallbackTime = Math.trunc(fileInfo.mtimeMs)
	const startedAt = Number.isFinite(earliestAt) ? earliestAt : fallbackTime

	const requests: Request[] = []
	for (const draft of draftsByMsgId.values()) {
		requests.push({
			id: draft.id,
			thread: item.threadId,
			seq: draft.seq,
			segment: 0,
			at: draft.at,
			model: draft.model,
			tokens: draft.tokens,
			usageTrust: draft.usageTrust,
			skill: draft.skill,
			branch: draft.branch,
			cwd: draft.cwd,
			replayOf: null,
			window: null,
		})
	}

	const thread: Thread = {
		id: item.threadId,
		provider: 'claude',
		sessionId: item.sessionId,
		parent:
			item.parentThreadId !== null && meta.toolUseId !== null
				? { thread: item.parentThreadId, toolUseId: meta.toolUseId }
				: null,
		agentType: meta.agentType,
		source: item.source,
		startedAt,
		file: item.relPath,
	}

	const costStates = lastCostStateRecord
		? extractCostStateObservations(lastCostStateRecord, latestAt > 0 ? latestAt : fallbackTime)
		: []

	return { thread, requests, costStates }
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolveYield) => {
		setImmediate(resolveYield)
	})
}

export async function readClaudeCorpus(
	options?: ClaudeAdapterOptions,
): Promise<ClaudeCorpusResult> {
	const started = performance.now()
	const { dir: claudeDir, explicit } = resolveClaudeDirInfo(options)

	if (explicit) {
		if (!existsSync(claudeDir) || !statSync(claudeDir).isDirectory()) {
			const error = new Error('Configured Claude directory does not exist')
			error.name = 'ClaudeDirNotFoundError'
			throw error
		}
	}

	const projectsDir = join(claudeDir, 'projects')
	const discovered = await discoverClaudeTranscripts(projectsDir)

	const threads: Thread[] = []
	const requests: Request[] = []
	const costStates: CostStateObservation[] = []
	const parseErrors: ParseErrorRecord[] = []

	for (let i = 0; i < discovered.length; i += 1) {
		if (options?.signal?.aborted) {
			const abortError = new Error('Claude sync aborted')
			abortError.name = 'AbortError'
			throw abortError
		}

		const parsed = await parseTranscriptFile(discovered[i]!, parseErrors)
		threads.push(parsed.thread)
		for (const req of parsed.requests) {
			requests.push(req)
		}
		for (const cs of parsed.costStates) {
			costStates.push(cs)
		}

		if ((i + 1) % 16 === 0) {
			await yieldToEventLoop()
		}
	}

	return {
		threads,
		requests,
		costStates,
		parseErrors,
		filesScanned: discovered.length,
		durationMs: Math.round(performance.now() - started),
	}
}
