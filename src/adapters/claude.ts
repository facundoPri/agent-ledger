import { existsSync, statSync, type Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
	PREFIX_MUTATION_SIGNALS,
	type ClaudeThreadClass,
	type CostStateObservation,
	type ModelId,
	type ParseErrorRecord,
	type PrefixMutationEvent,
	type PrefixMutationSignal,
	type Request,
	type RequestId,
	type Thread,
	type ThreadId,
	type TokenCounts,
	type UsageTrust,
} from '../domain.ts'

export interface ClaudeAdapterOptions {
	readonly claudeDir?: string
	readonly signal?: AbortSignal
}

export interface ClaudeCorpusResult {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly prefixMutations: readonly PrefixMutationEvent[]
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
	readonly segment: number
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
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/g
const PREFIX_MUTATION_SIGNAL_SET: ReadonlySet<string> = new Set(PREFIX_MUTATION_SIGNALS)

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

function getErrnoCode(error: unknown): string | null {
	if (typeof error === 'object' && error !== null && 'code' in error) {
		const code = (error as { code?: unknown }).code
		return typeof code === 'string' ? code : null
	}
	return null
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		const abortError = new Error('Claude sync aborted')
		abortError.name = 'AbortError'
		throw abortError
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null
}

function asOptionalNonNegativeNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function asNonNegativeNumber(value: unknown): number {
	return asOptionalNonNegativeNumber(value) ?? 0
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
	const cleaned = raw
		.replace(CONTROL_CHAR_PATTERN, '')
		.trim()
		.replace(MODEL_CONTEXT_SUFFIX, '')
		.replace(MODEL_DATE_SUFFIX, '')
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

async function readOptionalDir(dirPath: string): Promise<Dirent[] | null> {
	try {
		return await readdir(dirPath, { withFileTypes: true })
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return null
		}
		throw error
	}
}

async function discoverClaudeTranscripts(
	projectsDir: string,
	signal?: AbortSignal,
): Promise<DiscoveredTranscript[]> {
	throwIfAborted(signal)
	const slugs = await readOptionalDir(projectsDir)
	if (!slugs) return []

	const discovered: DiscoveredTranscript[] = []

	for (const slugEntry of slugs) {
		throwIfAborted(signal)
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
			const subEntries = await readOptionalDir(subagentsDir)
			if (!subEntries) continue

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
	signal?: AbortSignal,
): Promise<{ readonly toolUseId: string | null; readonly agentType: string | null }> {
	if (!metaFullPath || !metaRelPath) {
		return { toolUseId: null, agentType: null }
	}

	let rawText: string
	try {
		rawText = await readFile(metaFullPath, { encoding: 'utf8', signal })
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return { toolUseId: null, agentType: null }
		}
		if (toErrorName(error) === 'AbortError' || signal?.aborted) {
			throw error
		}
		parseErrors.push({
			file: metaRelPath,
			line: 1,
			errorName: getErrnoCode(error) ?? toErrorName(error),
		})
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

function shouldParseLine(line: string): boolean {
	const head = line.slice(0, PREFIX_SCAN_BYTES)
	const leading = LEADING_TYPE_PATTERN.exec(head)
	if (leading && SKIPPED_PREFIX_TYPES.has(leading[1]!)) {
		return false
	}
	return true
}

function parseUsageTokens(usage: Record<string, unknown>): TokenCounts | null {
	const inputRaw = asOptionalNonNegativeNumber(usage.input_tokens)
	const outputRaw = asOptionalNonNegativeNumber(usage.output_tokens)
	const cacheReadRaw = asOptionalNonNegativeNumber(usage.cache_read_input_tokens)
	const totalCacheWriteRaw = asOptionalNonNegativeNumber(usage.cache_creation_input_tokens)

	const cc = isRecord(usage.cache_creation) ? usage.cache_creation : null
	const write5mRaw = cc ? asOptionalNonNegativeNumber(cc.ephemeral_5m_input_tokens) : null
	const write1hRaw = cc ? asOptionalNonNegativeNumber(cc.ephemeral_1h_input_tokens) : null

	// Require at least one observed numeric counter so empty usage: {} is never treated as exact zero.
	if (
		inputRaw === null &&
		outputRaw === null &&
		cacheReadRaw === null &&
		totalCacheWriteRaw === null &&
		write5mRaw === null &&
		write1hRaw === null
	) {
		return null
	}

	const uncached = inputRaw ?? 0
	const cacheRead = cacheReadRaw ?? 0
	const output = outputRaw ?? 0
	const totalCacheWrite = totalCacheWriteRaw ?? 0

	let cacheWrite5m = 0
	let cacheWrite1h = 0
	if (cc !== null && (write5mRaw !== null || write1hRaw !== null)) {
		cacheWrite5m = write5mRaw ?? 0
		cacheWrite1h = write1hRaw ?? 0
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
		if (rawModel === SYNTHETIC_MODEL) continue
		const normalizedModel = normalizeModelId(rawModel)
		if (normalizedModel.length === 0) continue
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
			model: normalizedModel,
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
	signal?: AbortSignal,
): Promise<{
	readonly thread: Thread
	readonly requests: readonly Request[]
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly costStates: readonly CostStateObservation[]
}> {
	const [content, fileInfo, meta] = await Promise.all([
		readFile(item.fullPath, { encoding: 'utf8', signal }),
		stat(item.fullPath),
		readAgentMeta(item.metaFullPath, item.metaRelPath, parseErrors, signal),
	])
	throwIfAborted(signal)

	const draftsByMsgId = new Map<string, RequestDraft>()
	const prefixMutations: PrefixMutationEvent[] = []
	const pendingPrefixSignals = new Set<PrefixMutationSignal>()
	let nextSeq = 0
	let currentSegment = 0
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
		while (
			lineEnd > pos &&
			(content.charCodeAt(lineEnd - 1) === 0x0d ||
				content.charCodeAt(lineEnd - 1) === 0x20 ||
				content.charCodeAt(lineEnd - 1) === 0x09)
		) {
			lineEnd -= 1
		}
		let lineStart = pos
		while (
			lineStart < lineEnd &&
			(content.charCodeAt(lineStart) === 0x20 || content.charCodeAt(lineStart) === 0x09)
		) {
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

		if (parsed.type === 'system') {
			if (parsed.subtype === 'compact_boundary') {
				currentSegment += 1
			}
			continue
		}

		if (parsed.type === 'attachment') {
			const attachment = parsed.attachment
			if (
				isRecord(attachment) &&
				typeof attachment.type === 'string' &&
				PREFIX_MUTATION_SIGNAL_SET.has(attachment.type)
			) {
				pendingPrefixSignals.add(attachment.type as PrefixMutationSignal)
			}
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

		const tokens = parseUsageTokens(usage)
		if (!tokens) continue

		const model = normalizeModelId(rawModel)
		if (model.length === 0) continue

		const at = parseTimestampMs(parsed.timestamp) ?? 0
		if (at > 0) {
			if (at < earliestAt) earliestAt = at
			if (at > latestAt) latestAt = at
		}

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
			if (pendingPrefixSignals.size > 0) {
				for (const signalName of pendingPrefixSignals) {
					prefixMutations.push({
						thread: item.threadId,
						seq: nextSeq,
						signal: signalName,
					})
				}
				pendingPrefixSignals.clear()
			}
			draftsByMsgId.set(msgId, {
				id: msgId as RequestId,
				seq: nextSeq,
				segment: currentSegment,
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
			segment: draft.segment,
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

	return { thread, requests, prefixMutations, costStates }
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
	throwIfAborted(options?.signal)
	const { dir: claudeDir, explicit } = resolveClaudeDirInfo(options)

	if (explicit) {
		if (!existsSync(claudeDir) || !statSync(claudeDir).isDirectory()) {
			const error = new Error('Configured Claude directory does not exist')
			error.name = 'ClaudeDirNotFoundError'
			throw error
		}
	}

	const projectsDir = join(claudeDir, 'projects')
	const discovered = await discoverClaudeTranscripts(projectsDir, options?.signal)

	const threads: Thread[] = []
	const requests: Request[] = []
	const prefixMutations: PrefixMutationEvent[] = []
	const costStates: CostStateObservation[] = []
	const parseErrors: ParseErrorRecord[] = []

	for (let i = 0; i < discovered.length; i += 1) {
		throwIfAborted(options?.signal)

		const parsed = await parseTranscriptFile(discovered[i]!, parseErrors, options?.signal)
		threads.push(parsed.thread)
		for (const req of parsed.requests) {
			requests.push(req)
		}
		for (const mutation of parsed.prefixMutations) {
			prefixMutations.push(mutation)
		}
		for (const cs of parsed.costStates) {
			costStates.push(cs)
		}

		if ((i + 1) % 16 === 0) {
			await yieldToEventLoop()
		}
	}

	throwIfAborted(options?.signal)

	return {
		threads,
		requests,
		prefixMutations,
		costStates,
		parseErrors,
		filesScanned: discovered.length,
		durationMs: Math.round(performance.now() - started),
	}
}
