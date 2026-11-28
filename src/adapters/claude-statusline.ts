import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { WindowSample } from '../domain.ts'

// Claude Code runs the user's `statusLine` command on every assistant message and hands it a JSON document on stdin. For a
// claude.ai subscriber that document carries `rate_limits`: the 5 h and weekly windows with `used_percentage` (0 to 100) and
// `resets_at` (Unix epoch seconds). `agent-ledger statusline record` appends the part of it the ledger needs to
// `<ledger home>/statusline.jsonl`, one line per reading. This module reads that file back into window samples.
//
// A line holds the time of the reading, the session id, the model id and `rate_limits`. It never holds a path, a prompt or
// an account id: the statusline JSON has no account, so the reader gives every reading the account of the current Claude
// login (see `statuslineAccount`).

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

export const STATUSLINE_FILENAME = 'statusline.jsonl'
export const STATUSLINE_RETENTION_MS = 30 * DAY
/** A statusline reading younger than this counts as fresh in `doctor`. */
export const STATUSLINE_FRESH_MS = 15 * MINUTE

export type ClaudeWindowsSource = 'statusline' | 'codexbar' | 'estimated'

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

/** The newest complete line, found by reading the last few KB. Lines are about 250 bytes. */
export function lastStatuslineLine(path: string): StatuslineLine | null {
	const fd = openSync(path, 'r')
	try {
		const size = statSync(path).size
		const length = Math.min(size, TAIL_BYTES)
		if (length === 0) return null
		const buffer = Buffer.alloc(length)
		readSync(fd, buffer, 0, length, size - length)
		const rows = buffer.toString('utf8').split('\n')
		// The first row of a tail read can be cut in the middle; the last can be a torn append.
		for (let i = rows.length - 1; i >= (size > length ? 1 : 0); i -= 1) {
			const row = rows[i]!
			if (row === '') continue
			const line = parseStatuslineLine(row)
			if (line !== null) return line
		}
		return null
	} finally {
		closeSync(fd)
	}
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
	const highest = new Map<string, number>()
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
			const top = highest.get(resetKey) ?? -Infinity
			if (reading.used_percentage < top - REGRESSION_EPSILON) continue
			highest.set(resetKey, Math.max(top, reading.used_percentage))
			const key = JSON.stringify([windowMinutes, resetsAt, reading.used_percentage])
			const known = byKey.get(key)
			if (known !== undefined && known.at >= line.at) continue
			byKey.set(key, { provider: 'claude', account, windowMinutes, at: line.at, usedPercent: reading.used_percentage, resetsAt, source: 'statusline' })
		}
	}
	return [...byKey.values()].sort((a, b) => a.at - b.at || a.windowMinutes - b.windowMinutes)
}

const RESET_TOLERANCE_MS = 2 * MINUTE
const REGRESSION_EPSILON = 0.05
const RECENT_RESETS = 50

/**
 * Drops a statusline reading that is lower than an earlier reading of the same window and reset. A window's percentage never
 * falls before its reset, so a lower one is a session that drew its statusline again from a cached `rate_limits` it got
 * earlier: the line is stamped with the time it was drawn, not the time the reading was made, and would pass for fresh.
 */
export function withoutRegressions(samples: readonly WindowSample[]): readonly WindowSample[] {
	const seen = new Map<number, { resetsAt: number; max: number }[]>()
	const kept: WindowSample[] = []
	for (const sample of samples) {
		let resets = seen.get(sample.windowMinutes)
		if (resets === undefined) seen.set(sample.windowMinutes, (resets = []))
		let known: { resetsAt: number; max: number } | undefined
		for (let i = resets.length - 1; i >= Math.max(0, resets.length - RECENT_RESETS) && known === undefined; i -= 1) {
			if (Math.abs(resets[i]!.resetsAt - sample.resetsAt) <= RESET_TOLERANCE_MS) known = resets[i]
		}
		if (known !== undefined && sample.source === 'statusline' && sample.usedPercent < known.max - REGRESSION_EPSILON) continue
		if (known === undefined) resets.push({ resetsAt: sample.resetsAt, max: sample.usedPercent })
		else known.max = Math.max(known.max, sample.usedPercent)
		kept.push(sample)
	}
	return kept
}

/**
 * The account the statusline readings belong to. The statusline JSON names none, so they take the current login's: the
 * CodexBar account with the newest Claude reading when CodexBar has one, else the account hash of `~/.claude.json`. A login
 * change inside the 30 days of readings moves the older readings to the new account.
 */
export function statuslineAccount(codexbarClaudeSamples: readonly WindowSample[], claudeAccount: { readonly account: string } | null): string {
	let newest: WindowSample | null = null
	for (const sample of codexbarClaudeSamples) {
		if (sample.provider === 'claude' && (newest === null || sample.at >= newest.at)) newest = sample
	}
	return newest?.account ?? claudeAccount?.account ?? 'claude'
}

/** On a tie in time the more direct source wins: the statusline, then (FAC-472) Claude Code's own cache, then CodexBar. */
const SOURCE_RANK: Readonly<Record<string, number>> = { codexbar: 0, statusline: 2 }

const rank = (sample: WindowSample): number => SOURCE_RANK[sample.source] ?? 0

/** CodexBar readings and statusline readings as one series, oldest first. At the same instant the better source sorts last. */
export function mergeClaudeSamples(codexbar: readonly WindowSample[] | null, statusline: readonly WindowSample[]): readonly WindowSample[] | null {
	if (statusline.length === 0) return codexbar
	return withoutRegressions([...(codexbar ?? []), ...statusline].sort((a, b) => a.at - b.at || rank(a) - rank(b)))
}

export interface ClaudeWindowsSourceView {
	readonly fiveHour: ClaudeWindowsSource
	readonly weekly: ClaudeWindowsSource
}

/**
 * Where each Claude window comes from: the source of its freshest reading, whichever source that is, with the tie order of
 * `mergeClaudeSamples`. `estimated` when no source has a reading, so the view is local spend carried forward.
 */
export function claudeWindowsSource(samples: readonly WindowSample[] | null, nowMs: number): ClaudeWindowsSourceView {
	const of = (windowMinutes: 300 | 10080): ClaudeWindowsSource => {
		let newest: WindowSample | null = null
		for (const sample of samples ?? []) {
			if (sample.windowMinutes !== windowMinutes || sample.at > nowMs) continue
			if (newest === null || sample.at > newest.at || (sample.at === newest.at && rank(sample) >= rank(newest))) newest = sample
		}
		return newest === null ? 'estimated' : newest.source === 'statusline' ? 'statusline' : 'codexbar'
	}
	return { fiveHour: of(300), weekly: of(10080) }
}

// ---------- doctor ----------

export interface StatuslineDoctor {
	readonly lines: number
	readonly lastReadingAt: number | null
	readonly ageMs: number | null
	readonly fresh: boolean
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
	return { lines, lastReadingAt, ageMs, fresh: ageMs !== null && ageMs < STATUSLINE_FRESH_MS }
}

function formatAge(ms: number): string {
	if (ms < MINUTE) return `${Math.round(ms / 1000)}s`
	if (ms < 60 * MINUTE) return `${Math.round(ms / MINUTE)}m`
	if (ms < DAY) return `${(ms / (60 * MINUTE)).toFixed(1)}h`
	return `${(ms / DAY).toFixed(1)}d`
}

export function withStatuslineDoctor(output: string, format: 'text' | 'json' | 'summary', stats: StatuslineDoctor): string {
	if (format === 'json') return JSON.stringify({ ...(JSON.parse(output) as object), statusline: stats }, null, 2)
	if (stats.lastReadingAt === null) return `${output}\nstatusline: no readings (run \`agent-ledger statusline install\`)`
	return `${output}\nstatusline: last_reading=${new Date(stats.lastReadingAt).toISOString()} age=${formatAge(stats.ageMs!)} ${stats.fresh ? 'fresh' : 'stale'} lines=${stats.lines}`
}
