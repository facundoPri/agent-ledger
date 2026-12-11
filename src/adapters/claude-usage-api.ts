import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { WindowSample } from '../domain.ts'
import { STATUSLINE_RETENTION_MS } from './claude-statusline.ts'
import { parseModelCaps, readStoredModelCaps, type ModelCapsReading } from './claude-model-caps.ts'
import { readConfig } from '../budget-config.ts'
import { withFileLock } from '../store.ts'

// Opt-in (`agent-ledger claude-usage-api enable`): asks Anthropic's usage endpoint for the Claude windows, the one fresh
// source when every Claude session runs in Orca or the SDK, which never draw the statusline. The endpoint is the one
// Claude Code polls; it is not documented. The OAuth token is read from the macOS Keychain item "Claude Code-credentials"
// (or `.credentials.json` elsewhere), held in memory for the one request, and sent only to api.anthropic.com. It is never
// written, logged, or put in an error. Errors are stored as short codes. At most one request runs per five minutes across
// every process, and a failure backs off up to an hour.

export const USAGE_API_URL = 'https://api.anthropic.com/api/oauth/usage'
export const USAGE_API_READINGS_FILENAME = 'claude-usage-api.jsonl'
export const USAGE_API_STATE_FILENAME = 'claude-usage-api.state.json'
const MINUTE = 60_000
export const USAGE_API_MIN_INTERVAL_MS = 5 * MINUTE
export const USAGE_API_MAX_BACKOFF_MS = 60 * MINUTE
/** A longer `Retry-After` than this is read as this. */
const RETRY_AFTER_CAP_MS = 24 * 60 * MINUTE
const REQUEST_TIMEOUT_MS = 10_000
/** A tick never waits long on the Keychain; `enable` waits for a person answering macOS's first dialog. */
const KEYCHAIN_TIMEOUT_MS = 5_000
export const KEYCHAIN_FOREGROUND_TIMEOUT_MS = 120_000
const READINGS_TRIM_BYTES = 64 * 1024
/** Plan calibrates over the last 7 days, so a day more is kept. */
const READINGS_RETENTION_MS = 8 * 24 * 60 * MINUTE

/** Why a refresh got no reading. Codes only: a message could carry a path or a response body. */
export type UsageApiFailure = 'local' | 'no_token' | 'token_expired' | 'keychain' | 'keychain_timeout' | 'timeout' | 'network' | `http_${number}` | 'bad_response'

export type UsageApiRefresh =
	| { readonly kind: 'disabled' }
	| { readonly kind: 'throttled'; readonly nextAt: number }
	| { readonly kind: 'stopped'; readonly code: 'keychain' }
	| { readonly kind: 'recorded'; readonly at: number } | { readonly kind: 'failed'; readonly code: UsageApiFailure }

/** One stored reading: percent 0 to 100 and reset in epoch ms, per window the answer carried. */
export interface UsageApiLine {
	readonly at: number
	/** The last time the same reading came back, on the newest line only. */
	readonly seen_at?: number
	/** `resets_at` null: the answer said the 5 h window has not started (no use since the last one ended). */
	readonly five_hour?: { readonly used_percentage: number; readonly resets_at: number | null }
	readonly seven_day?: { readonly used_percentage: number; readonly resets_at: number }
	/** Weekly caps on one model (Fable), from the answer's `limits[]`. Absent on lines written before it was kept. */
	readonly model_weekly?: readonly { readonly model: string; readonly used_percentage: number; readonly resets_at: number }[]
}

/** What the throttle remembers between processes. */
export interface UsageApiState {
	/** No request before this. */
	readonly nextAt: number
	readonly failures: number
	readonly lastOkAt: number | null
	readonly lastError: { readonly at: number; readonly code: UsageApiFailure } | null
	/**
	 * Set when the Keychain refused or asked: macOS would show its dialog again from the background on every retry, so no
	 * request runs until the owner runs `enable` again.
	 */
	readonly stopped: 'keychain' | null
	/** The slot a request in flight holds: its outcome is written only while the slot is still this one, so a reset wins. */
	readonly slot: string | null
}

export const NO_USAGE_API_STATE: UsageApiState = { nextAt: 0, failures: 0, lastOkAt: null, lastError: null, stopped: null, slot: null }
const NO_STATE = NO_USAGE_API_STATE

export class UsageApiError extends Error {
	readonly code: UsageApiFailure
	constructor(code: UsageApiFailure) {
		super(code)
		this.name = 'UsageApiError'
		this.code = code
	}
}

// ---------- config ----------

/** `claudeUsageApi.enabled` of `<ledgerHome>/config.json`. Off unless it is exactly `true`. */
export function usageApiEnabled(ledgerHome: string): boolean {
	const section = readConfig(ledgerHome).claudeUsageApi
	return typeof section === 'object' && section !== null && (section as { enabled?: unknown }).enabled === true
}

// ---------- token ----------

export interface OAuthToken {
	readonly accessToken: string
	readonly expiresAt: number | null
}

/** Pulls the access token out of Claude Code's credentials JSON. Throws `no_token` without one. */
export function parseCredentials(text: string): OAuthToken {
	let raw: unknown
	try {
		raw = JSON.parse(text)
	} catch {
		throw new UsageApiError('no_token')
	}
	const oauth = isRecord(raw) ? raw.claudeAiOauth : null
	if (!isRecord(oauth) || typeof oauth.accessToken !== 'string' || oauth.accessToken === '') throw new UsageApiError('no_token')
	return { accessToken: oauth.accessToken, expiresAt: typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null }
}

/**
 * Reads Claude Code's OAuth credentials without changing them: `security find-generic-password` on macOS (no shell, stdout
 * only), `<claude dir>/.credentials.json` elsewhere. The token is never refreshed here: an expired one waits for Claude
 * Code to refresh it.
 */
export async function readClaudeOAuthToken(
	options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<OAuthToken> {
	if (platform === 'darwin') {
		const text = await new Promise<string>((resolve, reject) => {
			const run = { timeout: options.timeoutMs ?? KEYCHAIN_TIMEOUT_MS, encoding: 'utf8' as const, ...(options.signal === undefined ? {} : { signal: options.signal }) }
			execFile('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], run, (error, stdout) => {
				if (error === null) return resolve(stdout)
				const failed = error as { code?: unknown; killed?: boolean }
				// Exit 44: no such item. Killed (our timeout or the tick's abort): an unanswered dialog, retried with the backoff.
				// Any other exit is a refusal, which stops the source.
				reject(new UsageApiError(failed.code === 44 ? 'no_token' : failed.killed === true || failed.code === 'ABORT_ERR' ? 'keychain_timeout' : 'keychain'))
			})
		})
		return parseCredentials(text)
	}
	const dir = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude')
	const path = join(dir, '.credentials.json')
	if (!existsSync(path)) throw new UsageApiError('no_token')
	return parseCredentials(readFileSync(path, 'utf8'))
}

// ---------- response ----------

/** The two windows of a usage answer: `utilization` 0 to 100 and `resets_at` as ISO text. `null` when neither is readable. */
export function parseUsageResponse(body: unknown, nowMs: number): UsageApiLine | null {
	if (!isRecord(body)) return null
	const window = (value: unknown) => {
		if (!isRecord(value) || typeof value.utilization !== 'number' || typeof value.resets_at !== 'string') return null
		const resetsAt = Date.parse(value.resets_at)
		if (!Number.isFinite(value.utilization) || value.utilization < 0 || value.utilization > 100 || !Number.isFinite(resetsAt) || resetsAt < nowMs - 2 * MINUTE) return null
		// The answer carries a reset that moves by up to a second from one request to the next (seen: .065, .215, .539, .840
		// past the hour); to the minute, it is one reset.
		return { used_percentage: value.utilization, resets_at: Math.round(resetsAt / MINUTE) * MINUTE }
	}
	// A 5 h window that has not started comes back as null or with no reset: a reading too, that no window is open.
	const five = notStarted(body.five_hour) ? { used_percentage: 0, resets_at: null } : window(body.five_hour)
	const seven = window(body.seven_day)
	if (five === null && seven === null) return null
	const caps = parseModelCaps(body, nowMs)
	const modelWeekly = caps === null ? null : caps.map((c) => ({ model: c.model, used_percentage: c.usedPercent, resets_at: c.resetsAt }))
	return { at: nowMs, ...(five === null ? {} : { five_hour: five }), ...(seven === null ? {} : { seven_day: seven }), ...(modelWeekly === null ? {} : { model_weekly: modelWeekly }) }
}

function notStarted(value: unknown): boolean {
	return value === null || (isRecord(value) && value.resets_at === null && (value.utilization === null || value.utilization === 0))
}

// ---------- refresh ----------

export interface UsageApiOptions {
	readonly ledgerHome: string
	readonly nowMs?: number
	readonly fetch?: typeof fetch
	readonly readToken?: () => Promise<OAuthToken>
	readonly signal?: AbortSignal
	/** How long the Keychain read may wait: short in a tick, long when a person runs `enable`. */
	readonly keychainTimeoutMs?: number
	/** `enable` asks once before the config says on, so no background tick can take that first request. */
	readonly enabling?: boolean
}

/**
 * One request when enabled and the throttle allows it. The slot is taken under the state lock before the request, so two
 * processes never both ask; the request itself runs outside the lock. Never throws: a failure is a result.
 */
export async function refreshClaudeUsageApi(options: UsageApiOptions): Promise<UsageApiRefresh> {
	try {
		return await refresh(options)
	} catch {
		// A config that is not JSON, or a lock or a write that failed: the local readings still answer.
		return { kind: 'failed', code: 'local' }
	}
}

async function refresh(options: UsageApiOptions): Promise<UsageApiRefresh> {
	const home = options.ledgerHome
	const nowMs = options.nowMs ?? Date.now()
	const clock = () => options.nowMs ?? Date.now()
	if (options.enabling !== true && !usageApiEnabled(home)) return { kind: 'disabled' }
	// Most ticks land inside the throttle: answered from the state file without taking the lock.
	const seen = readUsageApiState(home, nowMs)
	if (seen.stopped !== null) return { kind: 'stopped', code: seen.stopped }
	if (nowMs < seen.nextAt) return { kind: 'throttled', nextAt: seen.nextAt }
	const aborted = (): boolean => options.signal?.aborted === true
	if (aborted()) return { kind: 'throttled', nextAt: seen.nextAt }
	mkdirSync(home, { recursive: true, mode: 0o700 })
	const statePath = join(home, USAGE_API_STATE_FILENAME)
	const id = randomBytes(8).toString('hex')
	let slot: { readonly taken: boolean; readonly state: UsageApiState }
	try {
		slot = await withFileLock(`${statePath}.lock`, () => {
			const state = readUsageApiState(home, nowMs)
			if (state.stopped !== null || nowMs < state.nextAt) return { taken: false as const, state }
			writeState(home, { ...state, nextAt: nowMs + USAGE_API_MIN_INTERVAL_MS, slot: id })
			return { taken: true as const, state }
		}, { signal: options.signal })
	} catch (error) {
		// Cancelled while it waited on the lock: no slot was taken, and a cancel is not a source failure.
		if (aborted() && error instanceof Error && error.name === 'AbortError') return { kind: 'throttled', nextAt: seen.nextAt }
		throw error
	}
	if (!slot.taken) return slot.state.stopped !== null ? { kind: 'stopped', code: slot.state.stopped } : { kind: 'throttled', nextAt: slot.state.nextAt }
	/** Writes the outcome only while this request still holds the slot: `enable` or `disable` in the meantime wins. */
	const settle = (next: (state: UsageApiState) => UsageApiState) =>
		withFileLock(`${statePath}.lock`, () => {
			const state = readUsageApiState(home, clock())
			if (state.slot !== id) return false
			writeState(home, { ...next(state), slot: null })
			return true
		})
	let line: UsageApiLine
	let retryAfterMs = 0
	try {
		const token = await (options.readToken ?? (() => readClaudeOAuthToken({ timeoutMs: options.keychainTimeoutMs, signal: options.signal })))()
		if (token.expiresAt !== null && token.expiresAt <= nowMs) throw new UsageApiError('token_expired')
		let response: Response
		try {
			response = await (options.fetch ?? fetch)(USAGE_API_URL, {
				// A redirect is an error: the token goes to this URL and nowhere else, and no other host's answer is read as usage.
				redirect: 'error',
				headers: { Authorization: `Bearer ${token.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'agent-ledger' },
				signal: options.signal === undefined ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : AbortSignal.any([options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
			})
		} catch (error) {
			throw new UsageApiError(error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'network')
		}
		if (!response.ok) {
			retryAfterMs = retryAfter(response.headers.get('retry-after'), nowMs)
			throw new UsageApiError(`http_${response.status}`)
		}
		let body: unknown
		try {
			body = await response.json()
		} catch {
			throw new UsageApiError('bad_response')
		}
		const parsed = parseUsageResponse(body, nowMs)
		if (parsed === null) throw new UsageApiError('bad_response')
		line = parsed
	} catch (error) {
		const code: UsageApiFailure = error instanceof UsageApiError ? error.code : 'network'
		// The tick was cancelled (the worker stopping): no failure of the source, and the slot already waits five minutes.
		if (aborted()) return { kind: 'failed', code }
		const endMs = clock()
		await settle((state) => {
			const failures = state.failures + 1
			const backoff = Math.min(USAGE_API_MAX_BACKOFF_MS, USAGE_API_MIN_INTERVAL_MS * 2 ** (failures - 1))
			return { ...state, failures, nextAt: endMs + Math.max(backoff, retryAfterMs), lastError: { at: endMs, code }, stopped: code === 'keychain' ? 'keychain' : null }
		})
		return { kind: 'failed', code }
	}
	const held = await settle((state) => {
		// Under the state lock and only while the slot is held, so the reading and `lastOkAt` land together or not at all.
		recordReading(home, line)
		return { ...state, failures: 0, nextAt: clock() + USAGE_API_MIN_INTERVAL_MS, lastOkAt: nowMs }
	})
	if (!held) return { kind: 'disabled' }
	return { kind: 'recorded', at: nowMs }
}

/** `Retry-After` as seconds or an HTTP date, capped at a day; 0 when absent or unreadable. */
function retryAfter(value: string | null, nowMs: number): number {
	if (value === null) return 0
	const seconds = Number(value)
	const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - nowMs
	return Number.isFinite(ms) && ms > 0 ? Math.min(ms, RETRY_AFTER_CAP_MS) : 0
}

/** The throttle state, clamped so a hand-edited or corrupt file can neither skip the floor nor silence the source for long. */
export function readUsageApiState(ledgerHome: string, nowMs: number = Date.now()): UsageApiState {
	const path = join(ledgerHome, USAGE_API_STATE_FILENAME)
	if (!existsSync(path)) return NO_STATE
	try {
		const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
		if (!isRecord(raw)) return NO_STATE
		const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
		const lastError = isRecord(raw.lastError) && typeof raw.lastError.code === 'string' && /^[a-z_0-9]{1,32}$/.test(raw.lastError.code) ? { at: num(raw.lastError.at, 0), code: raw.lastError.code as UsageApiFailure } : null
		return {
			nextAt: Math.min(num(raw.nextAt, 0), nowMs + RETRY_AFTER_CAP_MS),
			failures: Math.max(0, Math.floor(num(raw.failures, 0))),
			lastOkAt: typeof raw.lastOkAt === 'number' && Number.isFinite(raw.lastOkAt) ? raw.lastOkAt : null,
			lastError,
			stopped: raw.stopped === 'keychain' ? 'keychain' : null,
			slot: typeof raw.slot === 'string' ? raw.slot : null,
		}
	} catch {
		return NO_STATE
	}
}

function writeState(ledgerHome: string, state: UsageApiState): void {
	const path = join(ledgerHome, USAGE_API_STATE_FILENAME)
	const temp = join(ledgerHome, `.${USAGE_API_STATE_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
	try {
		writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx' })
		renameSync(temp, path)
	} catch (error) {
		rmSync(temp, { force: true })
		throw error
	}
}

/**
 * Keeps one line per distinct reading, stamped when it was first seen; `seen_at` on the newest line says when it was last
 * confirmed, so a flat reading still proves it is current without a line every five minutes. Past 64 KB only the last
 * 8 days are kept. The file is rewritten through a private temp file and `rename()`, under the state lock.
 */
function recordReading(ledgerHome: string, line: UsageApiLine): void {
	const path = join(ledgerHome, USAGE_API_READINGS_FILENAME)
	const lines = readUsageApiLines(ledgerHome)
	const last = lines.at(-1)
	const same = last !== undefined && JSON.stringify([last.five_hour, last.seven_day, last.model_weekly]) === JSON.stringify([line.five_hour, line.seven_day, line.model_weekly])
	const next = same ? [...lines.slice(0, -1), { ...last, seen_at: line.at }] : [...lines, line]
	const kept = existsSync(path) && statSync(path).size > READINGS_TRIM_BYTES ? next.filter((l) => line.at - (l.seen_at ?? l.at) <= READINGS_RETENTION_MS) : next
	const temp = join(ledgerHome, `.${USAGE_API_READINGS_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
	try {
		writeFileSync(temp, kept.map((l) => `${JSON.stringify(l)}\n`).join(''), { mode: 0o600, flag: 'wx' })
		renameSync(temp, path)
	} catch (error) {
		rmSync(temp, { force: true })
		throw error
	}
}

// ---------- reading ----------

export function readUsageApiLines(ledgerHome: string): UsageApiLine[] {
	const path = join(ledgerHome, USAGE_API_READINGS_FILENAME)
	if (!existsSync(path)) return []
	const lines: UsageApiLine[] = []
	for (const row of readFileSync(path, 'utf8').split('\n')) {
		if (row === '') continue
		try {
			const raw: unknown = JSON.parse(row)
			if (!isRecord(raw) || typeof raw.at !== 'number') continue
			const window = (v: unknown) => (isRecord(v) && typeof v.used_percentage === 'number' && typeof v.resets_at === 'number' ? { used_percentage: v.used_percentage, resets_at: v.resets_at } : null)
			const five = isRecord(raw.five_hour) && raw.five_hour.resets_at === null ? { used_percentage: 0, resets_at: null } : window(raw.five_hour)
			const seven = window(raw.seven_day)
			const caps = readStoredModelCaps(raw.model_weekly)
			const modelWeekly = caps === null ? {} : { model_weekly: caps.map((c) => ({ model: c.model, used_percentage: c.usedPercent, resets_at: c.resetsAt })) }
			lines.push({ at: raw.at, ...(typeof raw.seen_at === 'number' ? { seen_at: raw.seen_at } : {}), ...(five === null ? {} : { five_hour: five }), ...(seven === null ? {} : { seven_day: seven }), ...modelWeekly })
		} catch {
			// A torn line: skip it.
		}
	}
	return lines
}

/** Window samples from the stored readings, on the current Claude login's account (the token is that login's). */
export function usageApiSamples(lines: readonly UsageApiLine[], account: string, nowMs: number): WindowSample[] {
	const samples: WindowSample[] = []
	for (const line of lines) {
		// A reading counts from the last time it was confirmed, so a flat value stays current.
		const at = Math.min(line.seen_at ?? line.at, nowMs)
		if (nowMs - at > STATUSLINE_RETENTION_MS || line.at > nowMs) continue
		for (const [windowMinutes, reading] of [
			[300, line.five_hour],
			[10080, line.seven_day],
		] as const) {
			if (reading === undefined) continue
			// Not started: stored as the provider's own idle shape, 0% resetting 5 h after the reading, which Plan reads as no window.
			const resetsAt = reading.resets_at ?? at + 300 * MINUTE
			samples.push({ provider: 'claude', account, windowMinutes, at, usedPercent: reading.used_percentage, resetsAt, source: 'usage_api' })
		}
	}
	return samples.sort((a, b) => a.at - b.at || a.windowMinutes - b.windowMinutes)
}

/** The model caps of the newest stored line, confirmed as late as its `seen_at`; `null` when that line carries none, so an older cap never comes back. */
export function usageApiModelCaps(lines: readonly UsageApiLine[], nowMs: number): ModelCapsReading | null {
	const line = lines.findLast((l) => l.at <= nowMs)
	if (line === undefined || line.model_weekly === undefined) return null
	const at = Math.min(line.seen_at ?? line.at, nowMs)
	if (nowMs - at > STATUSLINE_RETENTION_MS) return null
	return { at, source: 'usage_api', caps: line.model_weekly.map((c) => ({ model: c.model, usedPercent: c.used_percentage, resetsAt: c.resets_at })) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ---------- CLI text ----------

export const USAGE_API_ENABLE_NOTE = [
	'claude usage api: on. Plan and the status bar now read the Claude windows from Anthropic every 5 minutes at most.',
	'What this does:',
	'- It calls https://api.anthropic.com/api/oauth/usage, the endpoint Claude Code polls. It is not documented and can change.',
	'- It reads your Claude Code OAuth token from the macOS Keychain ("Claude Code-credentials") or ~/.claude/.credentials.json.',
	'  The token is never stored, logged or sent anywhere but api.anthropic.com. If macOS asks for Keychain access now, choose',
	'  "Always Allow": "Allow" asks again on every request, and "Deny" stops this source until you run enable again.',
	'- It uses the network. On a failure it backs off up to an hour and Plan falls back to the statusline and the Claude app.',
	'- Using your OAuth token outside Claude Code is subject to Anthropic\'s terms: https://code.claude.com/docs/en/legal-and-compliance',
	'Turn it off with: agent-ledger claude-usage-api disable',
].join('\n')

/** Turning it on or off clears a stop, the backoff and any slot in flight (whose outcome is then dropped). */
export async function resetUsageApiState(ledgerHome: string): Promise<void> {
	mkdirSync(ledgerHome, { recursive: true, mode: 0o700 })
	const statePath = join(ledgerHome, USAGE_API_STATE_FILENAME)
	await withFileLock(`${statePath}.lock`, () => rmSync(statePath, { force: true }))
}

export function formatUsageApiStatus(enabled: boolean, state: UsageApiState, nowMs: number): string {
	const iso = (ms: number | null) => (ms === null ? 'never' : new Date(ms).toISOString())
	const lines = [`claude usage api: ${enabled ? 'on' : 'off'}`, `  last_ok=${iso(state.lastOkAt)}`]
	if (state.lastError !== null) lines.push(`  last_error=${state.lastError.code} at ${iso(state.lastError.at)} failures=${state.failures}`)
	if (state.stopped === 'keychain') lines.push('  stopped: the Keychain refused the token read. Allow access when macOS asks, then run agent-ledger claude-usage-api enable')
	if (enabled && state.nextAt > nowMs) lines.push(`  next_request_after=${iso(state.nextAt)}`)
	return lines.join('\n')
}
