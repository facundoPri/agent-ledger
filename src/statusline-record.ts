import { randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
	recentStatuslineLines,
	parseStatuslineLine,
	sanitizeRateLimits,
	statuslineDiagnosticsFile,
	statuslineFile,
	type NoReadingReason,
	type Shape,
	type StatuslineDiagnostic,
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
 * What one statusline document holds: the line to store, or why there is none. `shape` names the fields that were there,
 * key names and value types only, so a changed format can be read from the diagnostics without storing any value.
 */
export type RecordInput =
	| { readonly kind: 'reading'; readonly line: StatuslineLine }
	| { readonly kind: 'no_reading'; readonly reason: NoReadingReason; readonly shape: Shape | null }

const SHAPE_KEY = /^[A-Za-z0-9_]{1,64}$/
const SHAPE_KEYS = 40

/** Key names and value types, two levels deep. A key that is not a plain name is left out. */
function shapeOf(value: Record<string, unknown>, depth = 2): Shape {
	const out: Record<string, string | Shape> = {}
	for (const key of Object.keys(value).filter((k) => SHAPE_KEY.test(k)).slice(0, SHAPE_KEYS)) {
		const v = value[key]
		out[key] = depth > 1 && isRecord(v) ? shapeOf(v, depth - 1) : v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
	}
	return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads one statusline document. The line keeps only the session id, the model id and `rate_limits`: no cwd, no
 * transcript path, no prompt text. Claude Code leaves `rate_limits` out before a session's first response and for an
 * API-key login.
 */
export function parseRecordInput(stdin: string, nowMs: number): RecordInput {
	const none = (reason: NoReadingReason, shape: Shape | null = null): RecordInput => ({ kind: 'no_reading', reason, shape })
	if (stdin.trim() === '') return none('empty')
	let raw: unknown
	try {
		raw = JSON.parse(stdin)
	} catch {
		return none('not_json')
	}
	if (!isRecord(raw)) return none('not_object')
	if (raw.rate_limits === undefined) return none('no_rate_limits', shapeOf(raw, 1))
	const rateLimits = sanitizeRateLimits(raw.rate_limits)
	if (rateLimits === null) return none('unreadable_rate_limits', isRecord(raw.rate_limits) ? shapeOf(raw.rate_limits) : { rate_limits: raw.rate_limits === null ? 'null' : typeof raw.rate_limits })
	const model = isRecord(raw.model) ? raw.model.id : null
	// Stored through the reader's own parser so a line that is written is always a line that can be read.
	const line = parseStatuslineLine(JSON.stringify({ at: nowMs, session: raw.session_id ?? null, model, rate_limits: rateLimits }))
	return line === null ? none('unreadable_rate_limits', shapeOf(raw.rate_limits as Record<string, unknown>)) : { kind: 'reading', line }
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

export type StatuslineRecordResult = 'recorded' | 'unchanged' | 'stale' | Extract<RecordInput, { kind: 'no_reading' }>

/**
 * Appends the reading unless it equals the newest stored one and that one is under two minutes old. The check and the
 * append run under `statusline.jsonl.lock`, the lock the trim in `sync` also takes.
 */
export async function recordStatusline(stdin: string, options: StatuslineRecordOptions = {}): Promise<StatuslineRecordResult> {
	const nowMs = options.nowMs ?? Date.now()
	const input = parseRecordInput(stdin, nowMs)
	if (input.kind === 'no_reading') return input
	const line = input.line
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

/**
 * The `statusline record` command. Always returns 0 and prints nothing: a document with no reading, or a record that
 * fails, is written to the diagnostics file instead, which `doctor` reports.
 */
export async function runStatuslineRecord(options: StatuslineRecordOptions = {}, stdin: () => Promise<string> = readStdin): Promise<number> {
	const nowMs = options.nowMs ?? Date.now()
	try {
		const result = await recordStatusline(await stdin(), { ...options, nowMs })
		if (typeof result === 'object') writeDiagnostic(options, { at: nowMs, reason: result.reason, ...(result.shape === null ? {} : { shape: result.shape }) })
	} catch (error) {
		// The code or the name only: an fs message carries the ledger home's path.
		const code = (error as { code?: unknown } | null)?.code
		writeDiagnostic(options, { at: nowMs, reason: 'error', message: typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown' })
	}
	return 0
}

/** Past this size the diagnostics file is moved to `.1`, so a statusline that never carries a reading cannot grow it without end. */
export const DIAGNOSTICS_LIMIT_BYTES = 256 * 1024

function writeDiagnostic(options: StatuslineRecordOptions, entry: StatuslineDiagnostic): void {
	try {
		const home = resolveLedgerHome(options)
		mkdirSync(home, { recursive: true, mode: 0o700 })
		const path = statuslineDiagnosticsFile(home)
		// No lock: two runs that rotate at once can lose a few diagnostic lines, which is harmless.
		if (existsSync(path) && statSync(path).size > DIAGNOSTICS_LIMIT_BYTES) renameSync(path, `${path}.1`)
		const prefix = existsSync(path) && !endsWithNewline(path) ? '\n' : ''
		appendFileSync(path, `${prefix}${JSON.stringify(entry)}\n`, { mode: 0o600 })
	} catch {
		// A home that cannot be written takes no diagnostics either; the prompt line is still never touched.
	}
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
