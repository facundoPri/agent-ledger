import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveClaudeDir } from './claude.ts'

// The one place the ledger reads message content, and only to answer one request: the input and output text of one tool
// call, read from the transcript at the moment the drawer asks. It returns the text and keeps none of it: no cache, no
// memo, no log. Errors leave this file as their name only, because a JSON error message can quote the line it failed on.

/** Characters kept of each side. 2 x 20,000 characters weigh at most about 120 KB in `answerSize`, far under Orca's 1 MiB. */
export const CALL_TEXT_CAP = 20_000

/** Longest transcript line read, in characters. A longer line (a pasted file, a base64 image) is skipped, not loaded. */
export const MAX_LINE_CHARS = 16_000_000

/** `cut` is the characters left out. `binary` is a result with no text in it (an image). `none` is a side the transcript does not have. */
export type CallTextPart =
	| { readonly kind: 'text'; readonly text: string; readonly cut: number }
	| { readonly kind: 'binary' }
	| { readonly kind: 'none' }

export interface CallText {
	readonly input: CallTextPart
	readonly output: CallTextPart
}

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : null
}

function capped(text: string, cap: number): CallTextPart {
	if (text.length <= cap) return { kind: 'text', text, cut: 0 }
	// Never end on half of a surrogate pair.
	const end = /[\ud800-\udbff]/.test(text[cap - 1]!) ? cap - 1 : cap
	return { kind: 'text', text: text.slice(0, end), cut: text.length - end }
}

function inputPart(value: unknown, cap: number): CallTextPart {
	if (value === undefined) return { kind: 'none' }
	return capped(JSON.stringify(value, null, 2) ?? '', cap)
}

function outputPart(content: unknown, cap: number): CallTextPart {
	if (typeof content === 'string') return capped(content, cap)
	if (!Array.isArray(content)) return { kind: 'none' }
	const texts = content.flatMap((block) => {
		const text = asObject(block)?.text
		return typeof text === 'string' ? [text] : []
	})
	if (texts.length > 0) return capped(texts.join('\n'), cap)
	return content.length > 0 ? { kind: 'binary' } : { kind: 'text', text: '', cut: 0 }
}

/**
 * The full path of a transcript the ledger indexed, from its path relative to the Claude `projects` directory. `null`
 * when the path would leave that directory or is not a transcript. The path comes from the corpus, never from the panel.
 */
export function claudeTranscriptPath(relPath: string, env: NodeJS.ProcessEnv = process.env): string | null {
	const projects = join(resolveClaudeDir(undefined, env), 'projects')
	const full = resolve(projects, relPath)
	return isInside(projects, full) && full.endsWith('.jsonl') ? full : null
}

function isInside(root: string, path: string): boolean {
	const inside = relative(root, path)
	return inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)
}

/**
 * `claudeTranscriptPath` plus the filesystem: the path after resolving symlinks must still be a regular `.jsonl` file under
 * the real `projects` directory. A link inside `projects` that points outside it is refused, not followed. `null` when the
 * file is missing or refused.
 */
export async function resolveClaudeTranscript(relPath: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
	const lexical = claudeTranscriptPath(relPath, env)
	if (lexical === null) return null
	try {
		const real = await realpath(lexical)
		if (!isInside(await realpath(join(resolveClaudeDir(undefined, env), 'projects')), real) || !real.endsWith('.jsonl')) return null
		return (await stat(real)).isFile() ? real : null
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		if (code === 'ENOENT' || code === 'ENOTDIR') return null
		throw error
	}
}

/** The lines of a text stream, each at most `max` characters: a longer one is skipped to its end, never held whole. */
async function* boundedLines(stream: AsyncIterable<string>, max: number): AsyncGenerator<string> {
	let line = ''
	let skipping = false
	for await (const chunk of stream) {
		let start = 0
		for (;;) {
			const newline = chunk.indexOf('\n', start)
			const end = newline === -1 ? chunk.length : newline
			if (!skipping) {
				line += chunk.slice(start, end)
				if (line.length > max) {
					line = ''
					skipping = true
				}
			}
			if (newline === -1) break
			if (!skipping) yield line
			line = ''
			skipping = false
			start = newline + 1
		}
	}
	if (!skipping && line !== '') yield line
}

/**
 * Finds the `tool_use` and its `tool_result` by id in one transcript and returns their text. `null` when the file is gone
 * or neither record is in it. Lines that cannot be parsed are skipped. Only a line that carries the id is parsed.
 */
export async function readClaudeCallText(fullPath: string, toolUseId: string, cap: number = CALL_TEXT_CAP): Promise<CallText | null> {
	let handle
	try {
		handle = await open(fullPath, 'r')
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		if (code === 'ENOENT' || code === 'ENOTDIR') return null
		throw error
	}
	let input: CallTextPart | null = null
	let output: CallTextPart | null = null
	const stream = handle.createReadStream({ encoding: 'utf8' })
	try {
		for await (const line of boundedLines(stream, MAX_LINE_CHARS)) {
			if (!line.includes(toolUseId)) continue
			let record: JsonObject | null
			try {
				record = asObject(JSON.parse(line))
			} catch {
				continue
			}
			const content = asObject(record?.message)?.content
			if (!Array.isArray(content)) continue
			for (const raw of content) {
				const block = asObject(raw)
				if (block === null) continue
				if (input === null && record?.type === 'assistant' && block.type === 'tool_use' && block.id === toolUseId) input = inputPart(block.input, cap)
				else if (output === null && record?.type === 'user' && block.type === 'tool_result' && block.tool_use_id === toolUseId) output = outputPart(block.content, cap)
			}
			if (output !== null) break
		}
	} finally {
		stream.destroy()
		await handle.close().catch(() => undefined)
	}
	if (input === null && output === null) return null
	return { input: input ?? { kind: 'none' }, output: output ?? { kind: 'none' } }
}
