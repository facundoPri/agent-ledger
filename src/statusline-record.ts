import { randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
	recentStatuslineLines,
	parseStatuslineLine,
	sanitizeRateLimits,
	statuslineFile,
	STATUSLINE_RETENTION_MS,
	type StatuslineLine,
} from './adapters/claude-statusline.ts'
import { resolveLedgerHome, withFileLock } from './store.ts'

// `agent-ledger statusline record` is the one line the owner's statusline runs in the background. It must never hurt the
// prompt line: it writes nothing to stdout or stderr, exits 0 on every error, reads stdin under a size and time cap, and
// gives up on the lock after a second.

export interface StatuslineRecordOptions {
	readonly ledgerHome?: string
	readonly nowMs?: number
}

/** Same readings arrive on every message. One is kept at least this often, so a flat reading still proves it is current. */
export const HEARTBEAT_MS = 2 * 60_000
const STDIN_LIMIT_BYTES = 1_000_000
const STDIN_TIMEOUT_MS = 2_000
const LOCK_TIMEOUT_MS = 1_000

/**
 * The line to store for one statusline document, or `null` when it holds no reading (an API-key user, or before the first
 * response). Only the session id, the model id and `rate_limits` are copied: no cwd, no transcript path, no prompt text.
 */
export function buildRecordLine(stdin: string, nowMs: number): StatuslineLine | null {
	let raw: unknown
	try {
		raw = JSON.parse(stdin)
	} catch {
		return null
	}
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
	const doc = raw as Record<string, unknown>
	const rateLimits = sanitizeRateLimits(doc.rate_limits)
	if (rateLimits === null) return null
	const model = typeof doc.model === 'object' && doc.model !== null && !Array.isArray(doc.model) ? (doc.model as Record<string, unknown>).id : null
	// Stored through the reader's own parser so a line that is written is always a line that can be read.
	return parseStatuslineLine(JSON.stringify({ at: nowMs, session: doc.session_id ?? null, model, rate_limits: rateLimits }))
}

function sameReading(a: StatuslineLine, b: StatuslineLine): boolean {
	return JSON.stringify(a.rate_limits) === JSON.stringify(b.rate_limits)
}

/**
 * A reading that repeats an older value of its reset after a higher one was stored. Claude Code draws the statusline again
 * with the `rate_limits` its session received earlier (an idle session, a tool result, a timer), so another session's newer
 * reading is already stored and this one is old news, whatever time it is drawn at. A lower value that was never stored for
 * that reset is not a redraw (a plan change can lower it), so it is recorded. Judged per window; `recent` is the tail of the file.
 */
function staleWindows(recent: readonly StatuslineLine[], line: StatuslineLine): ReadonlySet<'five_hour' | 'seven_day'> {
	const stale = new Set<'five_hour' | 'seven_day'>()
	for (const key of ['five_hour', 'seven_day'] as const) {
		const now = line.rate_limits[key]
		if (now === undefined) continue
		const same = recent.flatMap((older) => {
			const reading = older.rate_limits[key]
			return reading !== undefined && reading.resets_at === now.resets_at ? [reading] : []
		})
		const newest = same.at(-1)
		if (newest !== undefined && now.used_percentage < newest.used_percentage && same.some((reading) => reading.used_percentage === now.used_percentage)) stale.add(key)
	}
	return stale
}

function endsWithNewline(path: string): boolean {
	const size = statSync(path).size
	if (size === 0) return true
	const fd = openSync(path, 'r')
	try {
		const last = Buffer.alloc(1)
		readSync(fd, last, 0, 1, size - 1)
		return last[0] === 0x0a
	} finally {
		closeSync(fd)
	}
}

export type StatuslineRecordResult = 'recorded' | 'unchanged' | 'stale' | 'no-reading'

/**
 * Appends the reading unless it equals the newest stored one and that one is under two minutes old. The check and the
 * append run under `statusline.jsonl.lock`, the lock the trim in `sync` also takes.
 */
export async function recordStatusline(stdin: string, options: StatuslineRecordOptions = {}): Promise<StatuslineRecordResult> {
	const nowMs = options.nowMs ?? Date.now()
	const line = buildRecordLine(stdin, nowMs)
	if (line === null) return 'no-reading'
	const home = resolveLedgerHome(options)
	mkdirSync(home, { recursive: true, mode: 0o700 })
	const path = statuslineFile(home)
	return await withFileLock(
		`${path}.lock`,
		() => {
			const exists = existsSync(path)
			const recent = exists ? recentStatuslineLines(path) : []
			const last = recent.at(-1) ?? null
			// A line is old news only when every window it carries is; a fresh weekly reading is kept with a stale 5 h one.
			const stale = staleWindows(recent, line)
			const carried = (['five_hour', 'seven_day'] as const).filter((key) => line.rate_limits[key] !== undefined)
			if (carried.length > 0 && carried.every((key) => stale.has(key))) return 'stale'
			if (last !== null && sameReading(last, line) && nowMs - last.at < HEARTBEAT_MS) return 'unchanged'
			const prefix = exists && !endsWithNewline(path) ? '\n' : ''
			appendFileSync(path, `${prefix}${JSON.stringify(line)}\n`, { mode: 0o600 })
			return 'recorded'
		},
		{ lockTimeoutMs: LOCK_TIMEOUT_MS },
	)
}

function readStdin(): Promise<string> {
	return new Promise((resolve) => {
		if (process.stdin.isTTY) return resolve('')
		const chunks: Buffer[] = []
		let size = 0
		const finish = () => {
			clearTimeout(timer)
			process.stdin.removeAllListeners()
			// A stdin that never closes would keep the process alive past the cap; a late error must not print a stack.
			process.stdin.on('error', () => {})
			process.stdin.destroy()
			resolve(Buffer.concat(chunks).toString('utf8'))
		}
		const timer = setTimeout(finish, STDIN_TIMEOUT_MS)
		process.stdin.on('data', (chunk: Buffer) => {
			size += chunk.length
			if (size > STDIN_LIMIT_BYTES) {
				chunks.length = 0
				return finish()
			}
			chunks.push(chunk)
		})
		process.stdin.on('end', finish)
		process.stdin.on('error', finish)
	})
}

/** The `statusline record` command. Always returns 0 and prints nothing. */
export async function runStatuslineRecord(options: StatuslineRecordOptions = {}, stdin: () => Promise<string> = readStdin): Promise<number> {
	try {
		await recordStatusline(await stdin(), options)
	} catch {
		// A broken record must never reach the prompt line.
	}
	return 0
}

/**
 * Drops lines older than 30 days (and any line that cannot be read). The first line is checked without the lock, so a file
 * with nothing to trim costs one small read. The rewrite happens under the record lock and is published with `rename()`.
 */
export async function trimStatusline(options: StatuslineRecordOptions = {}): Promise<number> {
	const nowMs = options.nowMs ?? Date.now()
	const path = statuslineFile(resolveLedgerHome(options))
	if (!existsSync(path) || firstLineIsKeepable(path, nowMs)) return 0
	return await withFileLock(`${path}.lock`, () => {
		if (!existsSync(path)) return 0
		const kept: string[] = []
		let dropped = 0
		for (const row of readFileSync(path, 'utf8').split('\n')) {
			if (row === '') continue
			const line = parseStatuslineLine(row)
			if (line !== null && nowMs - line.at <= STATUSLINE_RETENTION_MS) kept.push(row)
			else dropped += 1
		}
		if (dropped === 0) return 0
		const temp = join(resolveLedgerHome(options), `.statusline.jsonl.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
		try {
			writeFileSync(temp, kept.length === 0 ? '' : `${kept.join('\n')}\n`, { mode: 0o600 })
			renameSync(temp, path)
		} catch (error) {
			rmSync(temp, { force: true })
			throw error
		}
		return dropped
	})
}

function firstLineIsKeepable(path: string, nowMs: number): boolean {
	const fd = openSync(path, 'r')
	try {
		const buffer = Buffer.alloc(2048)
		const read = readSync(fd, buffer, 0, buffer.length, 0)
		if (read === 0) return true
		const row = buffer.toString('utf8', 0, read).split('\n')[0]!
		const line = parseStatuslineLine(row)
		return line !== null && nowMs - line.at <= STATUSLINE_RETENTION_MS
	} finally {
		closeSync(fd)
	}
}
