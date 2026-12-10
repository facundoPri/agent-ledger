import { createHash } from 'node:crypto'
import { existsSync, statSync, type Dirent } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
	PREFIX_MUTATION_SIGNALS,
	type Addition,
	type Catalog,
	type CatalogEntry,
	type ClaudeThreadClass,
	type CompactionEvent,
	type CostStateObservation,
	type ErrorEvent,
	type Evidence,
	type FileSkillCatalogStats,
	type ModelId,
	type ParseErrorRecord,
	type PrefixMutationEvent,
	type PrefixMutationSignal,
	type Request,
	type RequestId,
	type SkillCatalogStats,
	type SkillInvocation,
	type Thread,
	type ThreadId,
	type TimelineFacts,
	type TokenCounts,
	type ToolSpan,
	type UsageTrust,
	type Wake,
	type WorkRef,
} from '../domain.ts'
import { classifyCommand, type CommandShape } from '../engine/command-class.ts'
import { branchKey } from '../engine/project.ts'
import { createTimelineRecorder } from './claude-timeline.ts'
import {
	extractTicketKeyFromBranch,
	normalizePrRef,
	parsePrUrlRef,
} from '../engine/work.ts'

export interface ClaudeAdapterOptions {
	readonly claudeDir?: string
	readonly signal?: AbortSignal
}

export interface ClaudeCorpusResult {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly skillCatalogStats: SkillCatalogStats
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly evidence: readonly Evidence[]
	readonly costStates: readonly CostStateObservation[]
	readonly timeline: TimelineFacts
	readonly parseErrors: readonly ParseErrorRecord[]
	readonly filesScanned: number
	readonly durationMs: number
}

export interface DiscoveredClaudeFile {
	readonly fullPath: string
	readonly relPath: string
	readonly threadId: ThreadId
	readonly sessionId: string
	readonly source: ClaudeThreadClass
	readonly parentThreadId: ThreadId | null
	readonly metaFullPath: string | null
	readonly metaRelPath: string | null
	readonly size: number
	readonly mtimeMs: number
	readonly metaSize: number | null
	readonly metaMtimeMs: number | null
}

export interface ParsedClaudeFile {
	readonly sourcePath: string
	readonly size: number
	readonly mtimeMs: number
	readonly metaSize: number | null
	readonly metaMtimeMs: number | null
	readonly thread: Thread
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly catalogStats: FileSkillCatalogStats
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly evidence: readonly Evidence[]
	readonly costStates: readonly CostStateObservation[]
	readonly timeline: TimelineFacts
	readonly parseErrors: readonly ParseErrorRecord[]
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
	rawBranch: string | null
	cwd: string | null
	nonThinkingOutputChars: number
	readonly seenToolUseChars: Map<string, number>
	turnEffort: string | null
	sessionEffort: string | null
	thinkingMs: number | null
	/** Records already counted for thinking time. A transcript can repeat one record several times. */
	readonly thinkingRecords: Set<string>
}

interface PendingAddition {
	readonly kind: Addition['kind']
	readonly name: string | null
	readonly key: string | null
	readonly toolUseId: string | null
	readonly chars: number
	readonly callChars: number
	readonly image: boolean
	readonly persisted: boolean
	readonly piped?: boolean
	readonly persistedBytes?: number | null
}

interface ToolUseMeta {
	readonly name: string
	readonly callChars: number
	readonly key: string | null
	readonly piped?: boolean
	readonly skillName: string | null
}

const PREFIX_SCAN_BYTES = 200
const LEADING_TYPE_PATTERN = /^\{\s*"type"\s*:\s*"([^"]+)"/
const SYNTHETIC_MODEL = '<synthetic>'
const MODEL_CONTEXT_SUFFIX = /\[1m\]$/i
const MODEL_DATE_SUFFIX = /-\d{8}$/
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/g
export const VALID_SKILL_NAME_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/
const VALID_EFFORT_PATTERN = /^[a-z][a-z0-9_-]{0,15}$/
const SLASH_COMMAND_PATTERN =
	/^\s*(?:<command-message>[^<]{0,256}<\/command-message>\s*)?<command-name>\s*\/?([A-Za-z0-9._:@-][A-Za-z0-9._:@/-]{0,127})\s*<\/command-name>/
const SKILL_BODY_MARKER = 'Base directory for this skill'
const EFFORT_UNKNOWN = 'unknown'
const TRAILING_SKILL_QUALIFIER_PATTERN = /^([A-Za-z0-9._:@/-]{1,128})\s+\([^)]+\)$/
const PREFIX_MUTATION_SIGNAL_SET: ReadonlySet<string> = new Set(PREFIX_MUTATION_SIGNALS)
const SAFE_BASH_KEY_PATTERN = /^[A-Za-z0-9._-]{1,32}$/
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_META_PATTERN = /[$`();<>&{}*?]/
const PERSISTED_OUTPUT_WRAPPER_PATTERN =
	/^\s*<persisted-output>([\s\S]*?)(?:<\/persisted-output>|$)/
const PERSISTED_OUTPUT_SIZE_PATTERN = /Output too large \(([\d.]+)\s*(B|KB|MB|GB)\)/i

const INJECTED_ATTACHMENT_TYPES: ReadonlySet<string> = new Set([
	'deferred_tools_delta',
	'mcp_instructions_delta',
	'agent_listing_delta',
	'instructions',
	'environment',
])

const NPX_SKIP_FLAGS: ReadonlySet<string> = new Set([
	'-y',
	'--yes',
	'-q',
	'--quiet',
	'--no',
	'--no-install',
	'--prefer-offline',
	'--offline',
])

const BUNX_SKIP_FLAGS: ReadonlySet<string> = new Set(['--bun', '-y', '--yes', '-q', '--quiet'])

// Exclude -s and -c: both read commands from stdin or an argument, so following operands are positional args, not script paths.
const BASH_SKIP_FLAGS: ReadonlySet<string> = new Set(['-e', '-u', '-x', '-l', '--noprofile', '--norc'])

const NODE_EVAL_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-p', '--print'])
const NODE_VALUE_FLAGS: ReadonlySet<string> = new Set([
	'-r',
	'--require',
	'--import',
	'--loader',
	'--env-file',
	'-C',
	'--conditions',
])
const PYTHON_BOOL_FLAGS: ReadonlySet<string> = new Set(['-u', '-B', '-E', '-O', '-s', '-S', '-I'])

const TIMEOUT_VALUE_FLAGS: ReadonlySet<string> = new Set(['-k', '-s', '--kill-after', '--signal'])
const TIMEOUT_BOOL_FLAGS: ReadonlySet<string> = new Set(['--preserve-status', '--foreground', '-v', '--verbose'])

function hasUnquotedSinglePipe(command: string): boolean {
	let inSingle = false
	let inDouble = false
	let escaped = false
	let atWordBoundary = true

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!
		if (escaped) {
			escaped = false
			atWordBoundary = false
			continue
		}
		if (inSingle) {
			if (ch === "'") inSingle = false
			atWordBoundary = false
			continue
		}
		if (ch === '\\') {
			escaped = true
			atWordBoundary = false
			continue
		}
		if (inDouble) {
			if (ch === '"') inDouble = false
			atWordBoundary = false
			continue
		}
		if (ch === "'") {
			inSingle = true
			atWordBoundary = false
			continue
		}
		if (ch === '"') {
			inDouble = true
			atWordBoundary = false
			continue
		}
		if (ch === '#' && atWordBoundary) {
			while (i < command.length && command[i] !== '\n') i += 1
			atWordBoundary = true
			continue
		}
		if (ch === '|') {
			const prev = i > 0 ? command[i - 1] : ''
			const next = i + 1 < command.length ? command[i + 1] : ''
			if (prev !== '|' && next !== '|') {
				return true
			}
			atWordBoundary = true
			continue
		}
		atWordBoundary =
			ch === ' ' ||
			ch === '\t' ||
			ch === '\n' ||
			ch === '\r' ||
			ch === ';' ||
			ch === '&' ||
			ch === '('
	}
	return false
}

function tokenizeFirstCommandSegment(command: string): string[] {
	const segments: string[][] = []
	let current: string[] = []
	let token = ''
	let hasToken = false
	let inSingle = false
	let inDouble = false
	let escaped = false

	const flushToken = () => {
		if (hasToken) {
			current.push(token)
			token = ''
			hasToken = false
		}
	}

	const flushSegment = () => {
		flushToken()
		if (current.length > 0) {
			segments.push(current)
			current = []
		}
	}

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!
		if (escaped) {
			token += ch
			hasToken = true
			escaped = false
			continue
		}
		if (inSingle) {
			if (ch === "'") {
				inSingle = false
			} else {
				token += ch
				hasToken = true
			}
			continue
		}
		if (ch === '\\') {
			escaped = true
			hasToken = true
			continue
		}
		if (inDouble) {
			if (ch === '"') {
				inDouble = false
			} else {
				token += ch
				hasToken = true
			}
			continue
		}
		if (ch === "'") {
			inSingle = true
			hasToken = true
			continue
		}
		if (ch === '"') {
			inDouble = true
			hasToken = true
			continue
		}
		if (ch === '#' && !hasToken && current.length === 0) {
			while (i < command.length && command[i] !== '\n') i += 1
			continue
		}
		if (ch === '\n' || ch === ';') {
			flushSegment()
			if (segments.length >= 6) break
			continue
		}
		if (ch === '&' && command[i + 1] === '&') {
			flushSegment()
			i += 1
			if (segments.length >= 6) break
			continue
		}
		if (ch === '|') {
			flushSegment()
			break
		}
		if (ch === ' ' || ch === '\t' || ch === '\r') {
			flushToken()
			continue
		}
		token += ch
		hasToken = true
	}

	flushSegment()

	for (const seg of segments) {
		if (seg.length === 0) continue
		let start = 0
		while (start < seg.length && ENV_ASSIGNMENT_PATTERN.test(seg[start]!)) {
			start += 1
		}
		if (start < seg.length && pathBasename(seg[start]!) === 'cd') continue
		return seg
	}
	return []
}

function pathBasename(rawToken: string): string {
	const parts = rawToken.split(/[\\/]+/).filter((part) => part.length > 0)
	return parts.length > 0 ? parts[parts.length - 1]! : rawToken
}

function sanitizeKeyCandidate(rawToken: string): string {
	if (SHELL_META_PATTERN.test(rawToken)) return 'other'
	const base = pathBasename(rawToken)
	return SAFE_BASH_KEY_PATTERN.test(base) ? base : 'other'
}

export function extractBashProgramKey(command: string): {
	readonly key: string
	readonly piped: boolean
} {
	const piped = hasUnquotedSinglePipe(command)
	const tokens = tokenizeFirstCommandSegment(command)
	if (tokens.length === 0) {
		return { key: 'other', piped }
	}

	let idx = 0
	while (idx < tokens.length && ENV_ASSIGNMENT_PATTERN.test(tokens[idx]!)) {
		idx += 1
	}

	if (idx < tokens.length && pathBasename(tokens[idx]!) === 'env') {
		idx += 1
		while (idx < tokens.length) {
			const tok = tokens[idx]!
			if (tok === '-u' || tok === '--unset') {
				idx += 2
				continue
			}
			if (tok.startsWith('-') || ENV_ASSIGNMENT_PATTERN.test(tok)) {
				idx += 1
				continue
			}
			break
		}
	}

	if (idx >= tokens.length) {
		return { key: 'other', piped }
	}

	const firstRaw = tokens[idx]!
	if (SHELL_META_PATTERN.test(firstRaw)) {
		return { key: 'other', piped }
	}
	const first = pathBasename(firstRaw)

	if (first === 'npx') {
		let next = idx + 1
		while (next < tokens.length && NPX_SKIP_FLAGS.has(tokens[next]!)) {
			next += 1
		}
		if (next < tokens.length && !tokens[next]!.startsWith('-')) {
			return { key: sanitizeKeyCandidate(tokens[next]!), piped }
		}
		return { key: 'npx', piped }
	}

	if (first === 'bunx') {
		let next = idx + 1
		while (next < tokens.length && BUNX_SKIP_FLAGS.has(tokens[next]!)) {
			next += 1
		}
		if (next < tokens.length && !tokens[next]!.startsWith('-')) {
			return { key: sanitizeKeyCandidate(tokens[next]!), piped }
		}
		return { key: 'bunx', piped }
	}

	if (first === 'python3' || first === 'python') {
		let next = idx + 1
		while (next < tokens.length && PYTHON_BOOL_FLAGS.has(tokens[next]!)) {
			next += 1
		}
		if (tokens[next] === '-m' && next + 1 < tokens.length) {
			return { key: sanitizeKeyCandidate(tokens[next + 1]!), piped }
		}
		return { key: first, piped }
	}

	if (first === 'node') {
		let next = idx + 1
		while (next < tokens.length && tokens[next]!.startsWith('-')) {
			const flag = tokens[next]!
			if (NODE_EVAL_FLAGS.has(flag)) {
				return { key: 'node', piped }
			}
			if (NODE_VALUE_FLAGS.has(flag)) {
				next += 2
				continue
			}
			next += 1
		}
		if (next < tokens.length) {
			return { key: sanitizeKeyCandidate(tokens[next]!), piped }
		}
		return { key: 'node', piped }
	}

	if (first === 'bash' || first === 'sh') {
		let next = idx + 1
		while (next < tokens.length && BASH_SKIP_FLAGS.has(tokens[next]!)) {
			next += 1
		}
		if (next < tokens.length && !tokens[next]!.startsWith('-')) {
			return { key: sanitizeKeyCandidate(tokens[next]!), piped }
		}
		return { key: first, piped }
	}

	if (first === 'timeout') {
		let next = idx + 1
		while (next < tokens.length) {
			const tok = tokens[next]!
			if (TIMEOUT_VALUE_FLAGS.has(tok)) {
				next += 2
				continue
			}
			if (
				TIMEOUT_BOOL_FLAGS.has(tok) ||
				tok.startsWith('--kill-after=') ||
				tok.startsWith('--signal=')
			) {
				next += 1
				continue
			}
			break
		}
		// Skip duration token N, then take wrapped command X.
		if (next + 1 < tokens.length) {
			return { key: sanitizeKeyCandidate(tokens[next + 1]!), piped }
		}
		return { key: 'timeout', piped }
	}

	if (first === 'pnpm') {
		if (tokens[idx + 1] === 'run' && idx + 2 < tokens.length && !tokens[idx + 2]!.startsWith('-')) {
			const sub = sanitizeKeyCandidate(tokens[idx + 2]!)
			if (sub === 'other') return { key: 'other', piped }
			const combined = `pnpm ${sub}`
			return { key: combined.length <= 32 ? combined : 'other', piped }
		}
		return { key: 'pnpm', piped }
	}

	return { key: sanitizeKeyCandidate(firstRaw), piped }
}

/**
 * Known command paths per program: a first word maps to the second words it accepts, and an empty list means the first
 * word is a whole command. A word outside the grammar ends the path, and nothing follows a complete path, so a repository,
 * branch, or script name is never kept, even when it spells a known word.
 */
const SUBCOMMAND_GRAMMAR: ReadonlyMap<string, Readonly<Record<string, readonly string[]>>> = new Map<string, Record<string, readonly string[]>>([
	[
		'gh',
		{
			api: [],
			auth: ['login', 'status'],
			browse: [],
			cache: ['list'],
			issue: ['close', 'comment', 'create', 'edit', 'list', 'reopen', 'status', 'view'],
			pr: ['checkout', 'checks', 'close', 'comment', 'create', 'diff', 'edit', 'list', 'merge', 'ready', 'reopen', 'review', 'status', 'view'],
			release: ['create', 'download', 'list', 'view'],
			repo: ['clone', 'create', 'fork', 'list', 'view'],
			run: ['cancel', 'download', 'list', 'rerun', 'view', 'watch'],
			search: [],
			status: [],
			workflow: ['list', 'run', 'view'],
		},
	],
	[
		'orca',
		{
			automation: [],
			browser: [],
			computer: [],
			orchestration: ['ask', 'check', 'reply', 'send', 'worker-start'],
			repo: [],
			terminal: ['create', 'list', 'read', 'send', 'split', 'wait'],
			worktree: ['create', 'list'],
		},
	],
	[
		'git',
		Object.fromEntries(
			['add', 'branch', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'diff', 'fetch', 'init', 'log', 'merge', 'pull', 'push', 'rebase', 'remote', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'show', 'stash', 'status', 'switch', 'tag', 'worktree'].map((word) => [word, []]),
		),
	],
	['npm', Object.fromEntries(['ci', 'exec', 'install', 'ls', 'pack', 'publish', 'run', 'test', 'view'].map((word) => [word, []]))],
])

/** The known subcommand path of `gh`, `orca`, `git`, and `npm` (`gh pr checks`), or null. Arguments are never kept. */
export function extractBashSubcommand(command: string): string | null {
	const tokens = tokenizeFirstCommandSegment(command)
	let idx = 0
	while (idx < tokens.length && ENV_ASSIGNMENT_PATTERN.test(tokens[idx]!)) idx += 1
	if (idx < tokens.length && pathBasename(tokens[idx]!) === 'env') {
		idx += 1
		while (idx < tokens.length) {
			const tok = tokens[idx]!
			if (tok === '-u' || tok === '--unset') idx += 2
			else if (tok.startsWith('-') || ENV_ASSIGNMENT_PATTERN.test(tok)) idx += 1
			else break
		}
	}
	if (idx >= tokens.length) return null
	const grammar = SUBCOMMAND_GRAMMAR.get(pathBasename(tokens[idx]!))
	const first = tokens[idx + 1]
	if (grammar === undefined || first === undefined || !Object.hasOwn(grammar, first)) return null
	const second = tokens[idx + 2]
	return second !== undefined && grammar[first]!.includes(second) ? `${first} ${second}` : first
}

export function extractMcpServerKey(toolName: string): string | null {
	if (!toolName.startsWith('mcp__')) return null
	const parts = toolName.split('__')
	const server = parts[1]?.replace(CONTROL_CHAR_PATTERN, '').trim() ?? ''
	return server.length > 0 ? server : null
}

function sanitizeSkillName(raw: string): string | null {
	const cleaned = raw.replace(CONTROL_CHAR_PATTERN, '').trim()
	return VALID_SKILL_NAME_PATTERN.test(cleaned) ? cleaned : null
}

function isSupportedSkillName(name: string): boolean {
	return VALID_SKILL_NAME_PATTERN.test(name)
}

function readEffortLevel(raw: unknown): string | null {
	if (typeof raw !== 'string') return null
	const level = raw.trim().toLowerCase()
	return VALID_EFFORT_PATTERN.test(level) ? level : null
}

/** The name in a `<command-name>` tag of a user record, or null. Arguments and body text are never read. */
function readSlashCommandName(content: unknown): string | null {
	const head = firstText(content)
	if (head === null) return null
	const match = SLASH_COMMAND_PATTERN.exec(head.slice(0, 2048))
	if (match === null) return null
	const name = sanitizeSkillName(match[1]!)
	return name !== null && isSupportedSkillName(name) ? name : null
}

function firstText(content: unknown): string | null {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return null
	const first = content.find((block) => isRecord(block) && block.type === 'text')
	return isRecord(first) && typeof first.text === 'string' ? first.text : null
}

/** A skill started by a slash command injects its body as a meta record that opens with the skill marker. */
function isSkillBody(content: unknown): boolean {
	return firstText(content)?.startsWith(SKILL_BODY_MARKER) === true
}

export function parseSkillListingContent(content: string): readonly CatalogEntry[] {
	const lines = content.split(/\r?\n/)
	const entries: { name: string; chars: number }[] = []

	for (const line of lines) {
		if (line.startsWith('- ')) {
			const rest = line.slice(2)
			const sepIdx = rest.indexOf(': ')
			let rawName =
				sepIdx !== -1
					? rest.slice(0, sepIdx).trim()
					: rest.endsWith(':')
						? rest.slice(0, -1).trim()
						: rest.trim()
			const qualified = TRAILING_SKILL_QUALIFIER_PATTERN.exec(rawName)
			if (qualified) {
				rawName = qualified[1]!
			}
			const name = sanitizeSkillName(rawName)
			if (name !== null && isSupportedSkillName(name)) {
				entries.push({ name, chars: line.length })
			} else if (entries.length > 0) {
				// Reject prose bullets as skill names; count their characters as part of the preceding entry's description.
				entries[entries.length - 1]!.chars += 1 + line.length
			}
		} else if (entries.length > 0 && line.length > 0) {
			entries[entries.length - 1]!.chars += 1 + line.length
		}
	}

	return entries
}

function countCatalogEntryMismatches(
	entries: readonly CatalogEntry[],
	expectedNames: readonly string[],
): { readonly listingMismatched: boolean; readonly mismatchedEntries: number } {
	const exactPositional =
		entries.length === expectedNames.length &&
		entries.every((entry, idx) => entry.name === expectedNames[idx])
	if (exactPositional) {
		return { listingMismatched: false, mismatchedEntries: 0 }
	}

	const expectedCounts = new Map<string, number>()
	for (const name of expectedNames) {
		expectedCounts.set(name, (expectedCounts.get(name) ?? 0) + 1)
	}

	let matched = 0
	for (const entry of entries) {
		const remaining = expectedCounts.get(entry.name) ?? 0
		if (remaining > 0) {
			matched += 1
			expectedCounts.set(entry.name, remaining - 1)
		}
	}

	const maxLen = Math.max(entries.length, expectedNames.length)
	let mismatchedEntries = maxLen - matched
	if (mismatchedEntries === 0) {
		// Same multiset in a different order still counts positional mismatches.
		for (let i = 0; i < entries.length; i += 1) {
			if (entries[i]!.name !== expectedNames[i]) mismatchedEntries += 1
		}
	}
	return { listingMismatched: true, mismatchedEntries }
}

export function parsePersistedOutputBytes(text: string): number | null {
	const wrapper = PERSISTED_OUTPUT_WRAPPER_PATTERN.exec(text)
	if (!wrapper) return null
	const body = wrapper[1]!
	const match = PERSISTED_OUTPUT_SIZE_PATTERN.exec(body)
	if (!match) return null
	const amount = Number.parseFloat(match[1]!)
	if (!Number.isFinite(amount) || amount < 0) return null
	const unit = match[2]!.toUpperCase()
	const multiplier =
		unit === 'GB'
			? 1024 * 1024 * 1024
			: unit === 'MB'
				? 1024 * 1024
				: unit === 'KB'
					? 1024
					: 1
	return Math.round(amount * multiplier)
}

function isPersistedOutputWrapper(text: string): boolean {
	return PERSISTED_OUTPUT_WRAPPER_PATTERN.test(text)
}

function measureMessageTextChars(content: unknown): {
	readonly chars: number
	readonly image: boolean
} {
	if (typeof content === 'string') {
		return { chars: content.length, image: false }
	}
	if (!Array.isArray(content)) {
		return { chars: 0, image: false }
	}
	let chars = 0
	let image = false
	for (const block of content) {
		if (!isRecord(block)) continue
		if (block.type === 'text' && typeof block.text === 'string') {
			chars += block.text.length
		} else if (block.type === 'image') {
			image = true
		}
	}
	return { chars, image }
}

function measureRenderedChars(rendered: unknown): number {
	if (!Array.isArray(rendered)) return 0
	let chars = 0
	for (const entry of rendered) {
		if (!isRecord(entry)) continue
		const content = entry.content
		if (typeof content === 'string') {
			chars += content.length
		} else if (Array.isArray(content)) {
			chars += measureMessageTextChars(content).chars
		}
	}
	return chars
}

function measureFallbackAttachmentChars(attachment: Record<string, unknown>, type: string): number {
	if (type === 'skill_listing' && typeof attachment.content === 'string') {
		return attachment.content.length
	}
	if (Array.isArray(attachment.addedLines)) {
		let sum = 0
		for (const line of attachment.addedLines) {
			if (typeof line === 'string') sum += line.length
		}
		return sum
	}
	if (Array.isArray(attachment.addedBlocks)) {
		let sum = 0
		for (const block of attachment.addedBlocks) {
			if (typeof block === 'string') sum += block.length
		}
		return sum
	}
	if (Array.isArray(attachment.files)) {
		let sum = 0
		for (const file of attachment.files) {
			if (isRecord(file) && typeof file.content === 'string') {
				sum += file.content.length
			}
		}
		return sum
	}
	if (type === 'environment' && isRecord(attachment.snapshot)) {
		return JSON.stringify(attachment.snapshot).length
	}
	return 0
}

function measureToolResultContent(content: unknown): {
	readonly chars: number
	readonly image: boolean
	readonly persisted: boolean
	readonly persistedBytes: number | null
} {
	if (typeof content === 'string') {
		const persisted = isPersistedOutputWrapper(content)
		return {
			chars: content.length,
			image: false,
			persisted,
			persistedBytes: persisted ? parsePersistedOutputBytes(content) : null,
		}
	}
	if (!Array.isArray(content)) {
		return { chars: 0, image: false, persisted: false, persistedBytes: null }
	}

	let chars = 0
	let image = false
	let persisted = false
	let persistedBytes: number | null = null

	for (const block of content) {
		if (!isRecord(block)) continue
		if (block.type === 'text' && typeof block.text === 'string') {
			chars += block.text.length
			if (isPersistedOutputWrapper(block.text)) {
				persisted = true
				if (persistedBytes === null) {
					persistedBytes = parsePersistedOutputBytes(block.text)
				}
			}
		} else if (block.type === 'image') {
			image = true
		} else if (block.type === 'tool_reference' && typeof block.tool_name === 'string') {
			chars += block.tool_name.length
		}
	}

	return { chars, image, persisted, persistedBytes }
}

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

interface ReadAgentMetaResult {
	readonly toolUseId: string | null
	readonly agentType: string | null
	readonly metaSize: number | null
	readonly metaMtimeMs: number | null
}

// Sentinel fingerprint stored when a sidecar exists but could not be read (e.g. EACCES),
// forcing the next incremental sync to retry even if chmod does not alter size or mtime.
const RETRYABLE_META_FINGERPRINT = -1

async function readAgentMeta(
	metaFullPath: string | null,
	metaRelPath: string | null,
	parseErrors: ParseErrorRecord[],
	signal?: AbortSignal,
): Promise<ReadAgentMetaResult> {
	if (!metaFullPath || !metaRelPath) {
		return { toolUseId: null, agentType: null, metaSize: null, metaMtimeMs: null }
	}

	let rawText: string
	let metaSize: number
	let metaMtimeMs: number
	try {
		const handle = await open(metaFullPath, 'r')
		try {
			const info = await handle.stat()
			metaSize = info.size
			metaMtimeMs = info.mtimeMs
			rawText = await handle.readFile({ encoding: 'utf8', signal })
		} finally {
			await handle.close()
		}
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return { toolUseId: null, agentType: null, metaSize: null, metaMtimeMs: null }
		}
		if (toErrorName(error) === 'AbortError' || signal?.aborted) {
			throw error
		}
		parseErrors.push({
			file: metaRelPath,
			line: 1,
			errorName: getErrnoCode(error) ?? toErrorName(error),
		})
		return {
			toolUseId: null,
			agentType: null,
			metaSize: RETRYABLE_META_FINGERPRINT,
			metaMtimeMs: RETRYABLE_META_FINGERPRINT,
		}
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
		return { toolUseId: null, agentType: null, metaSize, metaMtimeMs }
	}

	if (!isRecord(parsed)) {
		return { toolUseId: null, agentType: null, metaSize, metaMtimeMs }
	}

	return {
		toolUseId: asNonEmptyString(parsed.toolUseId),
		agentType: asNonEmptyString(parsed.agentType),
		metaSize,
		metaMtimeMs,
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

interface MutableCatalogStats {
	listingsSeen: number
	comparedListings: number
	parsedEntries: number
	expectedNames: number
	comparedEntries: number
	mismatchedListings: number
	mismatchedEntries: number
}

const STAT_BATCH_SIZE = 64

async function statRequiredTranscript(
	filePath: string,
): Promise<{ readonly size: number; readonly mtimeMs: number } | null> {
	try {
		const info = await stat(filePath)
		return { size: info.size, mtimeMs: info.mtimeMs }
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return null
		}
		throw error
	}
}

async function statOptionalSidecar(
	filePath: string | null,
): Promise<{ readonly size: number | null; readonly mtimeMs: number | null; readonly unreadable: boolean }> {
	if (!filePath) return { size: null, mtimeMs: null, unreadable: false }
	try {
		const info = await stat(filePath)
		return { size: info.size, mtimeMs: info.mtimeMs, unreadable: false }
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return { size: null, mtimeMs: null, unreadable: false }
		}
		// Keep optional sidecar stat failures (e.g. EACCES symlink traversal) as per-file diagnostics during parse.
		return { size: null, mtimeMs: null, unreadable: true }
	}
}

export async function discoverClaudeFiles(
	options?: ClaudeAdapterOptions,
): Promise<readonly DiscoveredClaudeFile[]> {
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
	const results: DiscoveredClaudeFile[] = []

	for (let i = 0; i < discovered.length; i += STAT_BATCH_SIZE) {
		throwIfAborted(options?.signal)
		const batch = discovered.slice(i, i + STAT_BATCH_SIZE)
		const statted = await Promise.all(
			batch.map(async (item): Promise<DiscoveredClaudeFile | null> => {
				const [mainStat, metaStat] = await Promise.all([
					statRequiredTranscript(item.fullPath),
					statOptionalSidecar(item.metaFullPath),
				])
				if (!mainStat) return null
				return {
					...item,
					size: mainStat.size,
					mtimeMs: mainStat.mtimeMs,
					metaSize: metaStat.unreadable ? RETRYABLE_META_FINGERPRINT : metaStat.size,
					metaMtimeMs: metaStat.unreadable ? RETRYABLE_META_FINGERPRINT : metaStat.mtimeMs,
				}
			}),
		)
		for (const entry of statted) {
			if (entry !== null) {
				results.push(entry)
			}
		}
	}

	return results
}

export async function parseClaudeFile(
	item: DiscoveredClaudeFile,
	signal?: AbortSignal,
): Promise<ParsedClaudeFile | null> {
	throwIfAborted(signal)
	const parseErrors: ParseErrorRecord[] = []

	let content: string
	let meta: ReadAgentMetaResult
	try {
		;[content, meta] = await Promise.all([
			readFile(item.fullPath, { encoding: 'utf8', signal }),
			readAgentMeta(item.metaFullPath, item.metaRelPath, parseErrors, signal),
		])
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return null
		}
		throw error
	}
	throwIfAborted(signal)

	const draftsByMsgId = new Map<string, RequestDraft>()
	const toolUseById = new Map<string, ToolUseMeta>()
	const additions: Addition[] = []
	const fileCatalogs = new Map<string, Catalog>()
	const skillInvocations: SkillInvocation[] = []
	const seenSkillToolUseIds = new Set<string>()
	// A slash command waits for the record that follows it: a skill's body is injected as meta, a built-in's is not.
	let pendingSlashName: string | null = null
	let pendingSlashSkills: string[] = []
	const catalogSkillNames = new Set<string>()
	const commandFacts = new Map<string, CommandShape>()
	const catalogStats: MutableCatalogStats = {
		listingsSeen: 0,
		comparedListings: 0,
		parsedEntries: 0,
		expectedNames: 0,
		comparedEntries: 0,
		mismatchedListings: 0,
		mismatchedEntries: 0,
	}
	let pendingAdditions: PendingAddition[] = []
	const prefixMutations: PrefixMutationEvent[] = []
	const pendingPrefixSignals = new Set<PrefixMutationSignal>()
	const evidence: Evidence[] = []
	const seenEvidence = new Set<string>()
	const pushEvidence = (ev: Evidence) => {
		const key = `${ev.fromSeq}\0${ev.untilSeq ?? ''}\0${ev.source}\0${ev.ref}`
		if (!seenEvidence.has(key)) {
			seenEvidence.add(key)
			evidence.push(ev)
		}
	}
	let currentRawBranch: string | null = null
	let currentBranchStartSeq = 0
	let currentBranchEpoch = 0
	let lastPrRef: WorkRef | null = null
	let openPr: { readonly fromSeq: number; readonly ref: WorkRef } | null = null
	const closeOpenPr = (lastSeq: number | null) => {
		if (openPr === null) return
		if (lastSeq !== null && lastSeq < openPr.fromSeq) {
			openPr = null
			return
		}
		pushEvidence({
			thread: item.threadId,
			fromSeq: openPr.fromSeq,
			...(lastSeq !== null && lastSeq >= openPr.fromSeq ? { untilSeq: lastSeq } : {}),
			ref: openPr.ref,
			source: 'pr_link',
		})
		openPr = null
	}
	let lastPrBranchEpoch = -1
	let nextSeq = 0
	let currentSegment = 0
	let earliestAt = Number.POSITIVE_INFINITY
	let latestAt = 0
	let lastCostStateRecord: Record<string, unknown> | null = null
	const timeline = createTimelineRecorder(item.threadId, item.source === 'main')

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

		timeline.accept(parsed)
		if (parsed.type === 'pr-link') {
			const prNumber =
				typeof parsed.prNumber === 'number' && Number.isInteger(parsed.prNumber)
					? parsed.prNumber
					: null
			const prRepository = asNonEmptyString(parsed.prRepository)
			const prUrl = asNonEmptyString(parsed.prUrl)
			const repoQualified =
				prNumber !== null && prRepository !== null
					? normalizePrRef(prNumber, prRepository)
					: null
			const urlRef = parsePrUrlRef(prUrl)
			const prRef =
				repoQualified ??
				urlRef ??
				(prNumber !== null ? normalizePrRef(prNumber, null) : null)
			if (prRef !== null) {
				if (prRef !== lastPrRef || openPr === null) {
					const fromSeq =
						lastPrRef === null
							? currentBranchStartSeq
							: currentBranchEpoch > lastPrBranchEpoch
								? currentBranchStartSeq
								: nextSeq
					closeOpenPr(fromSeq - 1)
					openPr = { fromSeq, ref: prRef }
					lastPrRef = prRef
				}
				lastPrBranchEpoch = currentBranchEpoch
			}
			continue
		}

		if (parsed.type === 'system') {
			if (parsed.subtype === 'compact_boundary') {
				currentSegment += 1
				pendingSlashName = null
				pendingSlashSkills = []
				// Pre-compaction additions that never entered a request do not carry into the new segment.
				pendingAdditions = []
			}
			continue
		}

		if (parsed.type === 'attachment') {
			const attachment = parsed.attachment
			if (isRecord(attachment) && typeof attachment.type === 'string') {
				const attachmentType = attachment.type
				if (PREFIX_MUTATION_SIGNAL_SET.has(attachmentType)) {
					pendingPrefixSignals.add(attachmentType as PrefixMutationSignal)
				}

				const renderedChars = measureRenderedChars(parsed.rendered)
				if (attachmentType === 'invoked_skills') {
					const skills = Array.isArray(attachment.skills) ? attachment.skills : []
					let emittedSkill = false
					for (const entry of skills) {
						if (!isRecord(entry) || typeof entry.content !== 'string' || entry.content.length === 0) {
							continue
						}
						emittedSkill = true
						const rawName = asNonEmptyString(entry.name)
						pendingAdditions.push({
							kind: 'skill_body',
							name: rawName ? sanitizeSkillName(rawName) : null,
							key: null,
							toolUseId: null,
							chars: entry.content.length,
							callChars: 0,
							image: false,
							persisted: false,
						})
					}
					if (!emittedSkill && renderedChars > 0) {
						pendingAdditions.push({
							kind: 'skill_body',
							name: 'invoked_skills',
							key: null,
							toolUseId: null,
							chars: renderedChars,
							callChars: 0,
							image: false,
							persisted: false,
						})
					}
				} else if (attachmentType === 'skill_listing') {
					const rawContent =
						typeof attachment.content === 'string' && attachment.content.length > 0
							? attachment.content
							: null
					if (rawContent !== null) {
						let expectedNames: string[] | null = null
						if (Array.isArray(attachment.names)) {
							expectedNames = []
							for (const rawExpected of attachment.names) {
								const cleaned = typeof rawExpected === 'string' ? sanitizeSkillName(rawExpected) : null
								if (cleaned !== null) expectedNames.push(cleaned)
							}
						}
						const hash = createHash('sha256').update(rawContent).digest('hex')
						let catalog = fileCatalogs.get(hash)
						if (!catalog) {
							catalog = {
								hash,
								entries: parseSkillListingContent(rawContent),
							}
							fileCatalogs.set(hash, catalog)
							for (const entry of catalog.entries) catalogSkillNames.add(entry.name)
						}
						catalogStats.listingsSeen += 1
						catalogStats.parsedEntries += catalog.entries.length
						if (expectedNames !== null) {
							catalogStats.comparedListings += 1
							catalogStats.expectedNames += expectedNames.length
							catalogStats.comparedEntries += Math.max(expectedNames.length, catalog.entries.length)
							const mismatch = countCatalogEntryMismatches(catalog.entries, expectedNames)
							if (mismatch.listingMismatched) {
								catalogStats.mismatchedListings += 1
								catalogStats.mismatchedEntries += mismatch.mismatchedEntries
							}
						}
						pendingAdditions.push({
							kind: 'skill_catalog',
							name: attachmentType,
							key: hash,
							toolUseId: null,
							chars: rawContent.length,
							callChars: 0,
							image: false,
							persisted: false,
						})
					} else if (renderedChars > 0) {
						pendingAdditions.push({
							kind: 'skill_catalog',
							name: attachmentType,
							key: null,
							toolUseId: null,
							chars: renderedChars,
							callChars: 0,
							image: false,
							persisted: false,
						})
					}
				} else {
					const chars =
						renderedChars > 0
							? renderedChars
							: INJECTED_ATTACHMENT_TYPES.has(attachmentType)
								? measureFallbackAttachmentChars(attachment, attachmentType)
								: 0
					if (chars > 0) {
						pendingAdditions.push({
							kind: 'injected',
							name: attachmentType,
							key: null,
							toolUseId: null,
							chars,
							callChars: 0,
							image: false,
							persisted: false,
						})
					}
				}
			}
			continue
		}

		if (parsed.type === 'user') {
			const message = parsed.message
			if (!isRecord(message)) continue
			const msgContent = message.content

			if (parsed.isCompactSummary === true || parsed.isVisibleInTranscriptOnly === true) {
				pendingSlashName = null
			}

			if (parsed.isCompactSummary === true) {
				const measured = measureMessageTextChars(msgContent)
				if (measured.chars > 0) {
					pendingAdditions.push({
						kind: 'compaction_summary',
						name: null,
						key: null,
						toolUseId: null,
						chars: measured.chars,
						callChars: 0,
						image: measured.image,
						persisted: false,
					})
				}
				continue
			}

			if (parsed.isVisibleInTranscriptOnly === true) {
				continue
			}

			const isMeta = parsed.isMeta === true
			const sourceToolUseId = asNonEmptyString(parsed.sourceToolUseID)
			const slashName = readSlashCommandName(msgContent)
			if (
				pendingSlashName !== null &&
				isMeta &&
				sourceToolUseId === null &&
				slashName === null &&
				(isSkillBody(msgContent) || catalogSkillNames.has(pendingSlashName))
			) {
				pendingSlashSkills.push(pendingSlashName)
			}
			pendingSlashName = slashName
			if (isMeta && sourceToolUseId !== null) {
				const measured = measureMessageTextChars(msgContent)
				if (measured.chars > 0 || measured.image) {
					const sourceMeta = toolUseById.get(sourceToolUseId)
					const skillBodyName =
						sourceMeta?.skillName ??
						(sourceMeta && sourceMeta.name !== 'Skill' ? sourceMeta.name : null)
					pendingAdditions.push({
						kind: 'skill_body',
						name: skillBodyName,
						key: null,
						toolUseId: sourceToolUseId,
						chars: measured.chars,
						callChars: 0,
						image: measured.image,
						persisted: false,
					})
				}
				continue
			}

			if (typeof msgContent === 'string') {
				if (msgContent.length > 0) {
					pendingAdditions.push({
						kind: isMeta ? 'injected' : 'user',
						name: isMeta ? 'meta' : null,
						key: null,
						toolUseId: null,
						chars: msgContent.length,
						callChars: 0,
						image: false,
						persisted: false,
					})
				}
			} else if (Array.isArray(msgContent)) {
				let userTextChars = 0
				let userHasImage = false

				for (const block of msgContent) {
					if (!isRecord(block)) continue
					if (block.type === 'tool_result') {
						const toolUseId = asNonEmptyString(block.tool_use_id)
						const toolMeta = toolUseId ? toolUseById.get(toolUseId) : undefined
						const measured = measureToolResultContent(block.content)
						const entry: PendingAddition = {
							kind: 'tool_result',
							name: toolMeta?.name ?? null,
							key: toolMeta?.key ?? null,
							toolUseId,
							chars: measured.chars,
							callChars: toolMeta?.callChars ?? 0,
							image: measured.image,
							persisted: measured.persisted,
							...(toolMeta?.piped !== undefined ? { piped: toolMeta.piped } : {}),
							...(measured.persisted ? { persistedBytes: measured.persistedBytes } : {}),
						}
						pendingAdditions.push(entry)
					} else if (block.type === 'text' && typeof block.text === 'string') {
						userTextChars += block.text.length
					} else if (block.type === 'image') {
						userHasImage = true
					}
				}

				if (userTextChars > 0 || userHasImage) {
					pendingAdditions.push({
						kind: isMeta ? 'injected' : 'user',
						name: isMeta ? 'meta' : null,
						key: null,
						toolUseId: null,
						chars: userTextChars,
						callChars: 0,
						image: userHasImage,
						persisted: false,
					})
				}
			}
			continue
		}

		if (parsed.type !== 'assistant') continue
		pendingSlashName = null

		const message = parsed.message
		if (!isRecord(message)) continue

		const rawModel = asNonEmptyString(message.model)
		if (!rawModel || rawModel === SYNTHETIC_MODEL) continue

		// Extract tool_use metadata and non-thinking output chars across every content block.
		let blockTextChars = 0
		const blockToolUses: { readonly id: string | null; readonly chars: number }[] = []
		const blockSkillInvocations: { readonly name: string; readonly toolUseId: string | null }[] = []
		if (Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!isRecord(block)) continue
				if (block.type === 'text' && typeof block.text === 'string') {
					blockTextChars += block.text.length
				} else if (block.type === 'tool_use') {
					const toolId = asNonEmptyString(block.id)
					const toolName = asNonEmptyString(block.name)
					const callChars = block.input !== undefined ? JSON.stringify(block.input).length : 0
					blockToolUses.push({ id: toolId, chars: callChars })
					if (toolName === 'Skill') {
						const rawSkill = isRecord(block.input) ? asNonEmptyString(block.input.skill) : null
						const cleanedSkill = rawSkill ? sanitizeSkillName(rawSkill) : null
						if (cleanedSkill !== null) {
							blockSkillInvocations.push({ name: cleanedSkill, toolUseId: toolId })
						}
						if (toolId) {
							toolUseById.set(toolId, {
								name: toolName,
								callChars,
								key: null,
								piped: undefined,
								skillName: cleanedSkill,
							})
						}
					} else if (toolId && toolName) {
						let key: string | null = null
						let piped: boolean | undefined
						if (toolName === 'Bash') {
							const rawCmd =
								isRecord(block.input) && typeof block.input.command === 'string'
									? block.input.command
									: ''
							const bash = extractBashProgramKey(rawCmd)
							key = bash.key
							piped = bash.piped
							if (rawCmd.length > 0) commandFacts.set(toolId, classifyCommandSafely(rawCmd))
						} else if (toolName.startsWith('mcp__')) {
							key = extractMcpServerKey(toolName)
						}
						toolUseById.set(toolId, { name: toolName, callChars, key, piped, skillName: null })
					}
				}
			}
		}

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

		const addNonThinkingChars = (draft: RequestDraft) => {
			draft.nonThinkingOutputChars += blockTextChars
			for (const tu of blockToolUses) {
				if (tu.id === null) {
					draft.nonThinkingOutputChars += tu.chars
					continue
				}
				const prevChars = draft.seenToolUseChars.get(tu.id)
				if (prevChars === undefined) {
					draft.seenToolUseChars.set(tu.id, tu.chars)
					draft.nonThinkingOutputChars += tu.chars
				} else if (tu.chars > prevChars) {
					draft.seenToolUseChars.set(tu.id, tu.chars)
					draft.nonThinkingOutputChars += tu.chars - prevChars
				}
			}
		}

		const recordSkillInvocations = (seq: number) => {
			for (const inv of blockSkillInvocations) {
				if (inv.toolUseId !== null) {
					if (seenSkillToolUseIds.has(inv.toolUseId)) continue
					seenSkillToolUseIds.add(inv.toolUseId)
				}
				skillInvocations.push({
					thread: item.threadId,
					seq,
					name: inv.name,
					toolUseId: inv.toolUseId,
					via: 'tool',
				})
			}
		}

		const absorbRecordFacts = (draft: RequestDraft) => {
			draft.turnEffort ??= readEffortLevel(parsed.perTurnEffort)
			draft.sessionEffort ??= readEffortLevel(parsed.effort)
			const thinkingMs = asOptionalNonNegativeNumber(parsed.thinkingDurationMs)
			if (thinkingMs === null) return
			const recordKey = asNonEmptyString(parsed.uuid) ?? `${asNonEmptyString(parsed.timestamp) ?? ''}\0${thinkingMs}`
			if (draft.thinkingRecords.has(recordKey)) return
			draft.thinkingRecords.add(recordKey)
			draft.thinkingMs = (draft.thinkingMs ?? 0) + Math.round(thinkingMs)
		}

		const existing = draftsByMsgId.get(msgId)
		if (existing) {
			// Later content blocks sharing message.id carry the cumulative final usage.
			existing.tokens = tokens
			existing.model = model
			existing.usageTrust = usageTrust
			if (existing.at === 0 && at > 0) existing.at = at
			if (existing.skill === null && skill !== null) existing.skill = skill
			if (existing.rawBranch === null && branch !== null) {
				existing.rawBranch = branch
				if (currentRawBranch !== null && branch !== currentRawBranch) {
					currentBranchStartSeq = existing.seq
					currentBranchEpoch += 1
					closeOpenPr(existing.seq - 1)
				}
				currentRawBranch = branch
			}
			if (existing.cwd === null && cwd !== null) existing.cwd = cwd
			addNonThinkingChars(existing)
			absorbRecordFacts(existing)
			recordSkillInvocations(existing.seq)
		} else {
			if (branch !== null) {
				if (currentRawBranch !== null && branch !== currentRawBranch) {
					currentBranchStartSeq = nextSeq
					currentBranchEpoch += 1
					closeOpenPr(nextSeq - 1)
				}
				currentRawBranch = branch
			}
			for (const name of pendingSlashSkills) {
				skillInvocations.push({ thread: item.threadId, seq: nextSeq, name, toolUseId: null, via: 'slash' })
			}
			pendingSlashSkills = []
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
			if (pendingAdditions.length > 0) {
				for (const pending of pendingAdditions) {
					additions.push({
						thread: item.threadId,
						seq: nextSeq,
						...pending,
					})
				}
				pendingAdditions = []
			}
			const draft: RequestDraft = {
				id: msgId as RequestId,
				seq: nextSeq,
				segment: currentSegment,
				at,
				model,
				tokens,
				usageTrust,
				skill,
				rawBranch: branch,
				cwd,
				nonThinkingOutputChars: 0,
				seenToolUseChars: new Map(),
				turnEffort: null,
				sessionEffort: null,
				thinkingMs: null,
				thinkingRecords: new Set(),
			}
			addNonThinkingChars(draft)
			absorbRecordFacts(draft)
			recordSkillInvocations(draft.seq)
			draftsByMsgId.set(msgId, draft)
			nextSeq += 1
		}
	}

	const fallbackTime = Math.trunc(item.mtimeMs)
	const startedAt = Number.isFinite(earliestAt) ? earliestAt : fallbackTime

	const requests: Request[] = []
	let activeBranch: { readonly fromSeq: number; readonly ref: WorkRef } | null = null
	let prevSeq = -1
	for (const draft of draftsByMsgId.values()) {
		if (draft.rawBranch !== null) {
			const branchRef = extractTicketKeyFromBranch(draft.rawBranch)
			if (branchRef === null) {
				if (activeBranch !== null && prevSeq >= activeBranch.fromSeq) {
					pushEvidence({
						thread: item.threadId,
						fromSeq: activeBranch.fromSeq,
						untilSeq: prevSeq,
						ref: activeBranch.ref,
						source: 'branch',
					})
					activeBranch = null
				}
			} else if (activeBranch === null) {
				activeBranch = { fromSeq: draft.seq, ref: branchRef }
			} else if (activeBranch.ref !== branchRef) {
				pushEvidence({
					thread: item.threadId,
					fromSeq: activeBranch.fromSeq,
					untilSeq: prevSeq >= activeBranch.fromSeq ? prevSeq : activeBranch.fromSeq,
					ref: activeBranch.ref,
					source: 'branch',
				})
				activeBranch = { fromSeq: draft.seq, ref: branchRef }
			}
		}
		prevSeq = draft.seq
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
			// Raw branch slugs may carry private text; the request keeps a hash and Evidence keeps normalized ticket keys.
			branch: draft.rawBranch === null ? null : branchKey(draft.rawBranch),
			cwd: draft.cwd,
			replayOf: null,
			window: null,
			nonThinkingOutputChars: draft.nonThinkingOutputChars,
			effort: draft.turnEffort ?? draft.sessionEffort ?? EFFORT_UNKNOWN,
			...(draft.thinkingMs === null ? {} : { thinkingMs: draft.thinkingMs }),
		})
	}
	if (activeBranch !== null) {
		pushEvidence({
			thread: item.threadId,
			fromSeq: activeBranch.fromSeq,
			ref: activeBranch.ref,
			source: 'branch',
		})
	}
	closeOpenPr(null)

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

	return {
		sourcePath: item.relPath,
		size: item.size,
		mtimeMs: item.mtimeMs,
		metaSize: meta.metaSize,
		metaMtimeMs: meta.metaMtimeMs,
		thread,
		requests,
		additions,
		catalogs: [...fileCatalogs.values()],
		skillInvocations,
		catalogStats,
		prefixMutations,
		evidence,
		costStates,
		timeline: withCommandFacts(timeline.finish(), commandFacts),
		parseErrors,
	}
}

function classifyCommandSafely(command: string): CommandShape {
	try {
		return classifyCommand(command)
	} catch {
		return { cls: 'other', chain: false, shape: null }
	}
}

/** Adds the class, chain flag and shape of each Bash call to its span. The command text itself is never kept. */
function withCommandFacts(
	facts: TimelineFacts,
	commands: ReadonlyMap<string, CommandShape>,
): TimelineFacts {
	if (commands.size === 0) return facts
	return {
		...facts,
		toolSpans: facts.toolSpans.map((span) => {
			const command = commands.get(span.toolUseId)
			if (command === undefined) return span
			return {
				...span,
				cls: command.cls,
				chain: command.chain,
				...(command.shape === null ? {} : { shape: command.shape }),
			}
		}),
	}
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
	const discovered = await discoverClaudeFiles(options)

	const threads: Thread[] = []
	const requests: Request[] = []
	const additions: Addition[] = []
	const catalogsByHash = new Map<string, Catalog>()
	const skillInvocations: SkillInvocation[] = []
	const catalogStats: MutableCatalogStats = {
		listingsSeen: 0,
		comparedListings: 0,
		parsedEntries: 0,
		expectedNames: 0,
		comparedEntries: 0,
		mismatchedListings: 0,
		mismatchedEntries: 0,
	}
	const prefixMutations: PrefixMutationEvent[] = []
	const evidence: Evidence[] = []
	const costStates: CostStateObservation[] = []
	const parseErrors: ParseErrorRecord[] = []
	const timeline = { toolSpans: [], wakes: [], compactions: [], errors: [], outOfOrder: 0 } as {
		toolSpans: ToolSpan[]
		wakes: Wake[]
		compactions: CompactionEvent[]
		errors: ErrorEvent[]
		outOfOrder: number
	}
	let filesScanned = 0

	for (let i = 0; i < discovered.length; i += 1) {
		throwIfAborted(options?.signal)

		const parsed = await parseClaudeFile(discovered[i]!, options?.signal)
		if (!parsed) continue
		filesScanned += 1

		threads.push(parsed.thread)
		for (const req of parsed.requests) {
			requests.push(req)
		}
		for (const addition of parsed.additions) {
			additions.push(addition)
		}
		for (const catalog of parsed.catalogs) {
			if (!catalogsByHash.has(catalog.hash)) {
				catalogsByHash.set(catalog.hash, catalog)
			}
		}
		for (const inv of parsed.skillInvocations) {
			skillInvocations.push(inv)
		}
		catalogStats.listingsSeen += parsed.catalogStats.listingsSeen
		catalogStats.comparedListings += parsed.catalogStats.comparedListings
		catalogStats.parsedEntries += parsed.catalogStats.parsedEntries
		catalogStats.expectedNames += parsed.catalogStats.expectedNames
		catalogStats.comparedEntries += parsed.catalogStats.comparedEntries
		catalogStats.mismatchedListings += parsed.catalogStats.mismatchedListings
		catalogStats.mismatchedEntries += parsed.catalogStats.mismatchedEntries
		for (const mutation of parsed.prefixMutations) {
			prefixMutations.push(mutation)
		}
		for (const ev of parsed.evidence) {
			evidence.push(ev)
		}
		for (const cs of parsed.costStates) {
			costStates.push(cs)
		}
		for (const err of parsed.parseErrors) {
			parseErrors.push(err)
		}
		timeline.toolSpans.push(...parsed.timeline.toolSpans)
		timeline.wakes.push(...parsed.timeline.wakes)
		timeline.compactions.push(...parsed.timeline.compactions)
		timeline.errors.push(...parsed.timeline.errors)
		timeline.outOfOrder += parsed.timeline.outOfOrder

		if ((i + 1) % 16 === 0) {
			await yieldToEventLoop()
		}
	}

	throwIfAborted(options?.signal)

	const catalogs = [...catalogsByHash.values()].sort((a, b) => a.hash.localeCompare(b.hash))

	return {
		threads,
		requests,
		additions,
		catalogs,
		skillInvocations,
		skillCatalogStats: {
			listingsSeen: catalogStats.listingsSeen,
			comparedListings: catalogStats.comparedListings,
			distinctCatalogs: catalogs.length,
			parsedEntries: catalogStats.parsedEntries,
			expectedNames: catalogStats.expectedNames,
			comparedEntries: catalogStats.comparedEntries,
			mismatchedListings: catalogStats.mismatchedListings,
			mismatchedEntries: catalogStats.mismatchedEntries,
		},
		prefixMutations,
		evidence,
		costStates,
		timeline,
		parseErrors,
		filesScanned,
		durationMs: Math.round(performance.now() - started),
	}
}
