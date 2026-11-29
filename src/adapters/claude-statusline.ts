import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { WindowSample } from '../domain.ts'

// Claude Code runs the user's `statusLine` command on every assistant message and hands it a JSON document on stdin. For a
// claude.ai subscriber that document carries `rate_limits`: the 5 h and weekly windows with `used_percentage` (0 to 100) and
// `resets_at` (Unix epoch seconds). `agent-ledger statusline record` appends the part of it the ledger needs to
// `<ledger home>/statusline.jsonl`, one line per reading. This module reads that file back into window samples.
//
// A line holds the time of the reading, the session id, the model id and `rate_limits`. It never holds a path, a prompt or
// an account id: the statusline JSON has no account, so the reader gives every reading the account of the current Claude
// login.

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

export const STATUSLINE_FILENAME = 'statusline.jsonl'
export const STATUSLINE_RETENTION_MS = 30 * DAY
/** A statusline reading younger than this counts as fresh in `doctor`. */
export const STATUSLINE_FRESH_MS = 15 * MINUTE

export type ClaudeWindowsSource = 'statusline' | 'usage_api' | 'claude_json' | 'imported' | 'estimated'

export interface StatuslineWindowReading {
	/** 0 to 100, as the statusline wrote it. */
	readonly used_percentage: number
	/** Unix epoch seconds. */
	readonly resets_at: number
}

export interface StatuslineSpendLimit {
	readonly used_percentage: number
	readonly resets_at: number
	readonly used_usd?: number
	readonly limit_usd?: number
	readonly period?: 'daily' | 'weekly' | 'monthly'
}

export interface StatuslineRateLimits {
	readonly five_hour?: StatuslineWindowReading
	readonly seven_day?: StatuslineWindowReading
	readonly spend_limit?: StatuslineSpendLimit
}

/** One line of `statusline.jsonl`. */
export interface StatuslineLine {
	/** Epoch ms when the reading was recorded. */
	readonly at: number
	readonly session: string | null
	readonly model: string | null
	readonly rate_limits: StatuslineRateLimits
}

export function statuslineFile(ledgerHome: string): string {
	return join(ledgerHome, STATUSLINE_FILENAME)
}

/** Why a statusline document gave no reading. Each one is written to the diagnostics file, so a silent exit leaves a trace. */
export type NoReadingReason = 'empty' | 'not_json' | 'not_object' | 'no_rate_limits' | 'unreadable_rate_limits'

/** Key names and value types of a document, never its values. */
export type Shape = { readonly [key: string]: string | Shape }

/** One statusline run that stored nothing: why, and the shape of what it got. Never a value from the document. */
export interface StatuslineDiagnostic {
	/** Epoch ms of the run. */
	readonly at: number
	/** Why the document held no reading, or `error` when the record itself failed. */
	readonly reason: NoReadingReason | 'error'
	readonly shape?: Shape
	/** With `error`: the error's code or name, never its message (which can hold a path). */
	readonly message?: string
}

export const STATUSLINE_DIAGNOSTICS_FILENAME = 'statusline-diagnostics.jsonl'

export function statuslineDiagnosticsFile(ledgerHome: string): string {
	return join(ledgerHome, STATUSLINE_DIAGNOSTICS_FILENAME)
}

/** The newest diagnostic, or `null` with none. Reads only the tail of the file. */
export function lastStatuslineDiagnostic(ledgerHome: string): StatuslineDiagnostic | null {
	const path = statuslineDiagnosticsFile(ledgerHome)
	let fd: number
	try {
		fd = openSync(path, 'r')
	} catch {
		// Missing, or moved to `.1` by a rotation since: no diagnostic to report.
		return null
	}
	try {
		const size = fstatSync(fd).size
		const length = Math.min(size, TAIL_BYTES)
		const buffer = Buffer.alloc(length)
		readSync(fd, buffer, 0, length, size - length)
		for (const row of buffer.toString('utf8').split('\n').reverse()) {
			try {
				const raw: unknown = JSON.parse(row)
				if (isRecord(raw) && finite(raw.at) && typeof raw.reason === 'string') return raw as unknown as StatuslineDiagnostic
			} catch {
				// A torn or cut row: try the one before it.
			}
		}
		return null
	} finally {
		closeSync(fd)
	}
}

const IDENTIFIER = /^[A-Za-z0-9_.:\-\[\]]{1,128}$/

function identifier(value: unknown): string | null {
	return typeof value === 'string' && IDENTIFIER.test(value) ? value : null
}

function finite(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function windowReading(value: unknown): StatuslineWindowReading | null {
	if (!isRecord(value)) return null
	const used = value.used_percentage
	const resets = value.resets_at
	if (!finite(used) || !finite(resets) || used < 0 || used > 100 || resets <= 0) return null
	return { used_percentage: used, resets_at: resets }
}

function spendLimit(value: unknown): StatuslineSpendLimit | null {
	if (!isRecord(value)) return null
	const used = value.used_percentage
	const resets = value.resets_at
	if (!finite(used) || !finite(resets) || used < 0 || resets <= 0) return null
	const period = value.period
	return {
		used_percentage: used,
		resets_at: resets,
		...(finite(value.used_usd) ? { used_usd: value.used_usd } : {}),
		...(finite(value.limit_usd) ? { limit_usd: value.limit_usd } : {}),
		...(period === 'daily' || period === 'weekly' || period === 'monthly' ? { period } : {}),
	}
}

/** Keeps only the fields the ledger stores, each checked. `null` when no window is left. */
export function sanitizeRateLimits(raw: unknown): StatuslineRateLimits | null {
	if (!isRecord(raw)) return null
	const five = windowReading(raw.five_hour)
	const seven = windowReading(raw.seven_day)
	const spend = spendLimit(raw.spend_limit)
	if (five === null && seven === null && spend === null) return null
	return { ...(five === null ? {} : { five_hour: five }), ...(seven === null ? {} : { seven_day: seven }), ...(spend === null ? {} : { spend_limit: spend }) }
}

/** One stored line back into a typed record; a torn or foreign line returns `null`. */
export function parseStatuslineLine(text: string): StatuslineLine | null {
	let raw: unknown
	try {
		raw = JSON.parse(text)
	} catch {
		return null
	}
	if (!isRecord(raw) || !finite(raw.at) || raw.at <= 0) return null
	const rateLimits = sanitizeRateLimits(raw.rate_limits)
	if (rateLimits === null) return null
	return { at: raw.at, session: identifier(raw.session), model: identifier(raw.model), rate_limits: rateLimits }
}

/** Every valid line of the file, oldest first. A missing file is no lines. */
export function readStatuslineLines(ledgerHome: string): readonly StatuslineLine[] {
	const path = statuslineFile(ledgerHome)
	if (!existsSync(path)) return []
	const lines: StatuslineLine[] = []
	for (const text of readFileSync(path, 'utf8').split('\n')) {
		if (text === '') continue
		const line = parseStatuslineLine(text)
		if (line !== null) lines.push(line)
	}
	return lines.sort((a, b) => a.at - b.at)
}

const TAIL_BYTES = 8192

/** The complete lines in the last few KB of the file, oldest first. Lines are about 250 bytes. */
export function recentStatuslineLines(path: string): readonly StatuslineLine[] {
	const fd = openSync(path, 'r')
	try {
		const size = statSync(path).size
		const length = Math.min(size, TAIL_BYTES)
		if (length === 0) return []
		const buffer = Buffer.alloc(length)
		readSync(fd, buffer, 0, length, size - length)
		const rows = buffer.toString('utf8').split('\n')
		// The first row of a tail read can be cut in the middle; the last can be a torn append.
		const lines: StatuslineLine[] = []
		for (let i = size > length ? 1 : 0; i < rows.length; i += 1) {
			if (rows[i] === '') continue
			const line = parseStatuslineLine(rows[i]!)
			if (line !== null) lines.push(line)
		}
		return lines
	} finally {
		closeSync(fd)
	}
}

/** The newest complete line of the file, or `null`. */
export function lastStatuslineLine(path: string): StatuslineLine | null {
	return recentStatuslineLines(path).at(-1) ?? null
}

/**
 * Window samples from the recorded lines. One sample per distinct (window, reset, percentage), stamped with the last time
 * that reading was seen: a percentage that holds for an hour is one sample at the end of that hour, so the change to the
 * next one is attributed to the time after it was last seen. Lines older than 30 days and readings of a window that had
 * already reset when they were taken are dropped.
 */
export function statuslineSamples(lines: readonly StatuslineLine[], account: string, nowMs: number): readonly WindowSample[] {
	const byKey = new Map<string, WindowSample>()
	// Oldest first, so a reading that a later line repeats from a cache is told from the real one it copies.
	const seen = new Map<string, { top: number; values: Set<number> }>()
	for (const line of [...lines].sort((a, b) => a.at - b.at)) {
		if (nowMs - line.at > STATUSLINE_RETENTION_MS) continue
		for (const [windowMinutes, reading] of [
			[300, line.rate_limits.five_hour],
			[10080, line.rate_limits.seven_day],
		] as const) {
			if (reading === undefined) continue
			const resetsAt = reading.resets_at * 1000
			if (resetsAt < line.at - 2 * MINUTE) continue
			const resetKey = JSON.stringify([windowMinutes, resetsAt])
			let history = seen.get(resetKey)
			if (history === undefined) seen.set(resetKey, (history = { top: -Infinity, values: new Set() }))
			// A lower value that an earlier line already carried is a redraw of that old reading. A lower value never seen
			// before is a real drop (a plan change) and starts the new level.
			if (reading.used_percentage < history.top && history.values.has(reading.used_percentage)) continue
			history.top = reading.used_percentage
			history.values.add(reading.used_percentage)
			const key = JSON.stringify([windowMinutes, resetsAt, reading.used_percentage])
			const known = byKey.get(key)
			if (known !== undefined && known.at >= line.at) continue
			byKey.set(key, { provider: 'claude', account, windowMinutes, at: line.at, usedPercent: reading.used_percentage, resetsAt, source: 'statusline' })
		}
	}
	return [...byKey.values()].sort((a, b) => a.at - b.at || a.windowMinutes - b.windowMinutes)
}

/** On a tie in time the more direct source wins: the statusline, then the usage API, then Claude Code's own cache (`claude_json`). */
const rank = (sample: WindowSample): number => (sample.source === 'statusline' ? 2 : sample.source === 'usage_api' ? 1 : 0)

/**
 * Every Claude reading as one series, oldest first, so the freshest reading of each window is its newest sample whatever
 * its source. At the same instant the more direct source sorts last. `null` when no source has one.
 */
export function mergeClaudeSamples(...sources: readonly (readonly WindowSample[])[]): readonly WindowSample[] | null {
	const all = sources.flat()
	if (all.length === 0) return null
	return all.sort((a, b) => a.at - b.at || rank(a) - rank(b))
}

export interface ClaudeWindowsSourceView {
	readonly fiveHour: ClaudeWindowsSource
	readonly weekly: ClaudeWindowsSource
	/** Epoch ms of that reading, `null` when the window is estimated. The age is `now` minus this. */
	readonly fiveHourAt: number | null
	readonly weeklyAt: number | null
}

/**
 * Where each Claude window comes from: the source of its freshest reading, whichever source that is, with the tie order of
 * `mergeClaudeSamples`. `estimated` when no source has a reading, so the view is local spend carried forward.
 */
export function claudeWindowsSource(samples: readonly WindowSample[] | null, nowMs: number): ClaudeWindowsSourceView {
	const of = (windowMinutes: 300 | 10080): { readonly source: ClaudeWindowsSource; readonly at: number | null } => {
		let newest: WindowSample | null = null
		for (const sample of samples ?? []) {
			if (sample.windowMinutes !== windowMinutes || sample.at > nowMs) continue
			if (newest === null || sample.at > newest.at || (sample.at === newest.at && rank(sample) >= rank(newest))) newest = sample
		}
		if (newest === null) return { source: 'estimated', at: null }
		return { source: newest.source === 'statusline' || newest.source === 'usage_api' || newest.source === 'imported' ? newest.source : 'claude_json', at: newest.at }
	}
	const fiveHour = of(300)
	const weekly = of(10080)
	return { fiveHour: fiveHour.source, weekly: weekly.source, fiveHourAt: fiveHour.at, weeklyAt: weekly.at }
}

// ---------- doctor ----------

export interface StatuslineDoctor {
	readonly lines: number
	readonly lastReadingAt: number | null
	readonly ageMs: number | null
	readonly fresh: boolean
	/** The newest run that stored nothing, so a statusline that runs without a reading is told from one that never runs. */
	readonly lastSkip: { readonly at: number; readonly reason: StatuslineDiagnostic['reason'] } | null
}

export function readStatuslineDoctor(ledgerHome: string, nowMs: number): StatuslineDoctor {
	const path = statuslineFile(ledgerHome)
	let lines = 0
	let lastReadingAt: number | null = null
	if (existsSync(path)) {
		const all = readStatuslineLines(ledgerHome)
		lines = all.length
		lastReadingAt = all.at(-1)?.at ?? null
	}
	const ageMs = lastReadingAt === null ? null : Math.max(0, nowMs - lastReadingAt)
	const skip = lastStatuslineDiagnostic(ledgerHome)
	return { lines, lastReadingAt, ageMs, fresh: ageMs !== null && ageMs < STATUSLINE_FRESH_MS, lastSkip: skip === null ? null : { at: skip.at, reason: skip.reason } }
}

export function formatAge(ms: number): string {
	if (ms < MINUTE) return `${Math.round(ms / 1000)}s`
	if (ms < 60 * MINUTE) return `${Math.round(ms / MINUTE)}m`
	if (ms < DAY) return `${(ms / (60 * MINUTE)).toFixed(1)}h`
	return `${(ms / DAY).toFixed(1)}d`
}

export function withStatuslineDoctor(output: string, format: 'text' | 'json' | 'summary', stats: StatuslineDoctor): string {
	if (format === 'json') return JSON.stringify({ ...(JSON.parse(output) as object), statusline: stats }, null, 2)
	// Every session's first draw comes before its first response and has no reading, so a skip older than the last reading is routine.
	const skip = stats.lastSkip === null || (stats.lastReadingAt !== null && stats.lastSkip.at <= stats.lastReadingAt) ? '' : ` last_skip=${new Date(stats.lastSkip.at).toISOString()} reason=${stats.lastSkip.reason}`
	if (stats.lastReadingAt === null)
		return stats.lastSkip === null
			? `${output}\nstatusline: no readings (run \`agent-ledger statusline install\`, then open an interactive claude session: Orca and SDK sessions do not run the statusline)`
			: `${output}\nstatusline: no readings${skip} (see ${STATUSLINE_DIAGNOSTICS_FILENAME} in the ledger home)`
	return `${output}\nstatusline: last_reading=${new Date(stats.lastReadingAt).toISOString()} age=${formatAge(stats.ageMs!)} ${stats.fresh ? 'fresh' : 'stale'} lines=${stats.lines}${skip}`
}
