import { existsSync, readFileSync } from 'node:fs'
import type { WindowSample } from '../domain.ts'
import { STATUSLINE_RETENTION_MS, formatAge } from './claude-statusline.ts'
import { parseModelCaps, type ModelCapsReading } from './claude-model-caps.ts'
import { readClaudeAccount, resolveClaudeJsonPath, type ClaudeAccountOptions } from './subscriptions.ts'

// Claude Code keeps its last `/api/oauth/usage` answer in `~/.claude.json` under `cachedUsageUtilization`:
// `{ fetchedAtMs, accountUuid, utilization: { five_hour, seven_day, limits } }`, each window `{ utilization (0 to 100), resets_at (ISO) }`;
// `limits` carries the weekly caps on one model (see `claude-model-caps.ts`).
// It is written only when Claude Code fetches usage, so it can be days old. This module reads that one key, offline, and
// turns it into window samples stamped at `fetchedAtMs`. It reads no other key of the file: not the email, the name or the
// organization. The `oauthAccount.accountUuid` is compared and never returned or stored.

const MINUTE = 60_000
/** A cached reading younger than this counts as fresh in `doctor`. */
export const CLAUDE_USAGE_FRESH_MS = 15 * MINUTE

export interface ClaudeUsageCache {
	/** `fetchedAtMs`, or `null` when the file has no usable cache. */
	readonly fetchedAt: number | null
	/** Empty when the cache belongs to another login (`otherAccount`) or holds no usable window. */
	readonly samples: readonly WindowSample[]
	readonly otherAccount: boolean
	/** The weekly caps on one model, `null` under the same conditions as an empty `samples`, or when the answer has no `limits`. */
	readonly modelCaps: ModelCapsReading | null
}

const NO_CACHE: ClaudeUsageCache = { fetchedAt: null, samples: [], otherAccount: false, modelCaps: null }

/** The cached reading of the current login. Throws only like `readClaudeAccount` does: the file is unreadable or not JSON. */
export function readClaudeUsageCache(options: ClaudeAccountOptions | undefined, nowMs: number, env: NodeJS.ProcessEnv = process.env): ClaudeUsageCache {
	const login = readClaudeAccount(options, env)
	const path = resolveClaudeJsonPath(options, env)
	if (login === null || path === null || !existsSync(path)) return NO_CACHE
	let raw: unknown
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		// The parser's message can quote the file, which holds the owner's email.
		throw new Error('Claude account file is not valid JSON (Claude Code may be writing it; retry)')
	}
	return parseClaudeUsageCache(raw, login.account, nowMs)
}

export function parseClaudeUsageCache(raw: unknown, account: string, nowMs: number): ClaudeUsageCache {
	const cache = isRecord(raw) ? raw.cachedUsageUtilization : null
	if (!isRecord(cache) || typeof cache.fetchedAtMs !== 'number' || !Number.isFinite(cache.fetchedAtMs) || cache.fetchedAtMs <= 0) return NO_CACHE
	const at = cache.fetchedAtMs
	const loginUuid = isRecord(raw) && isRecord(raw.oauthAccount) ? raw.oauthAccount.accountUuid : null
	if (typeof loginUuid !== 'string' || loginUuid === '' || cache.accountUuid !== loginUuid) return { fetchedAt: at, samples: [], otherAccount: true, modelCaps: null }
	if (nowMs - at > STATUSLINE_RETENTION_MS || !isRecord(cache.utilization)) return { fetchedAt: at, samples: [], otherAccount: false, modelCaps: null }
	const samples: WindowSample[] = []
	for (const [windowMinutes, window] of [
		[300, cache.utilization.five_hour],
		[10080, cache.utilization.seven_day],
	] as const) {
		if (!isRecord(window) || typeof window.utilization !== 'number' || typeof window.resets_at !== 'string') continue
		const resetsAt = Date.parse(window.resets_at)
		if (!Number.isFinite(window.utilization) || window.utilization < 0 || window.utilization > 100 || !Number.isFinite(resetsAt) || resetsAt < at - 2 * MINUTE) continue
		samples.push({ provider: 'claude', account, windowMinutes, at, usedPercent: window.utilization, resetsAt, source: 'claude_json' })
	}
	const caps = parseModelCaps(cache.utilization, at)
	return { fetchedAt: at, samples, otherAccount: false, modelCaps: caps === null ? null : { at, source: 'claude_json', caps } }
}

// ---------- doctor ----------

export interface ClaudeUsageCacheDoctor {
	readonly fetchedAt: number | null
	readonly ageMs: number | null
	readonly fresh: boolean
	/** The cache is there but belongs to another login, so no window uses it. */
	readonly otherAccount: boolean
}

export function readClaudeUsageCacheDoctor(options: ClaudeAccountOptions | undefined, nowMs: number): ClaudeUsageCacheDoctor {
	let cache = NO_CACHE
	try {
		cache = readClaudeUsageCache(options, nowMs)
	} catch {
		// An unreadable `~/.claude.json` is already named by the subscriptions error: here it is "no cached reading".
	}
	const ageMs = cache.fetchedAt === null ? null : Math.max(0, nowMs - cache.fetchedAt)
	return { fetchedAt: cache.fetchedAt, ageMs, fresh: ageMs !== null && ageMs < CLAUDE_USAGE_FRESH_MS && !cache.otherAccount, otherAccount: cache.otherAccount }
}

export function withClaudeUsageCacheDoctor(output: string, format: 'text' | 'json' | 'summary', stats: ClaudeUsageCacheDoctor): string {
	if (format === 'json') return JSON.stringify({ ...(JSON.parse(output) as object), claudeUsageCache: stats }, null, 2)
	if (stats.fetchedAt === null) return `${output}\nclaude_json: no cached usage reading`
	const age = `fetched_at=${new Date(stats.fetchedAt).toISOString()} age=${formatAge(stats.ageMs!)}`
	return `${output}\nclaude_json: ${age} ${stats.otherAccount ? 'ignored (another account)' : stats.fresh ? 'fresh' : 'stale'}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
