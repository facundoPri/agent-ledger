import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Provider, WindowSample } from '../domain.ts'
import { resolveLedgerHome } from '../store.ts'
import { readStatuslineLines, statuslineAccount, statuslineSamples, type StatuslineLine } from './claude-statusline.ts'
import { parseCodexbarHistory, resolveCodexbarDir, type CodexbarOptions } from './codexbar.ts'
import { opencodeEnabled, openOpencode, type OpencodeAdapterOptions, type OpencodeSummary } from './opencode.ts'

// A Subscription is a plan found on this machine: one per harness, account and limit bucket. It is detected from account
// facts (never the email) and from the window readings the ledger already holds, and it is rebuilt on every read, so a
// plan that changes is never stale. Nothing here is stored.
//
// Kind rule:
//   windows  any window reading in the last 14 days (the provider reports 5 h and weekly windows for this account).
//   monthly  no recent window reading, the owner set a monthly cap (`budget set`), and this subscription is the one that
//            cap belongs to (below). A company seat (Claude Team or Enterprise) lands here: those plans report no
//            5 h or weekly window, so the only limit the owner can state is a monthly one. No enterprise reading exists on
//            the author's Mac, so this branch is covered by fixtures only.
//   payg     everything else. opencode is always payg: it bills per token, so a cap never turns it into a plan.
// The cap is one number for the whole ledger, so exactly one subscription takes it: the active one, with no windows, of a
// harness that sells plans (Claude, Codex, Antigravity), that answered most recently.

const HOUR = 3_600_000
const DAY = 24 * HOUR
export const WINDOW_LOOKBACK_MS = 14 * DAY
export const INACTIVE_AFTER_MS = 30 * DAY

export type SubscriptionKind = 'windows' | 'monthly' | 'payg'
export type SubscriptionWindowMinutes = 300 | 10080

export interface Subscription {
	/** Stable across reads while the account and bucket are: `<harness>:<account>:<bucket>`. Holds no email. */
	readonly id: string
	readonly harness: Provider
	/** Opaque: a short hash of the account key, never the key or the email. */
	readonly account: string
	/** The provider's rate limit this plan is metered by: Codex's `limit_id`, else `default`. */
	readonly limitBucket: string
	/** Plan type and tier as people say them: "Max 20x", "Pro", "Enterprise". The harness name when the plan is unknown. */
	readonly label: string
	/** The plan type as the source wrote it (`claude_max`, `pro`), or null. */
	readonly planType: string | null
	readonly kind: SubscriptionKind
	/** Window lengths read in the last 14 days. Empty unless `kind` is `windows`. */
	readonly windows: readonly SubscriptionWindowMinutes[]
	/** Time of the newest window reading of this bucket, or null. */
	readonly lastWindowAt: number | null
	/** The newest sign of use: a window reading or, for the harness's main bucket, a request. */
	readonly lastActivityAt: number | null
	/** No activity in 30 days. A flag only: the subscription stays in the list. */
	readonly inactive: boolean
	/** The monthly cap, only on the one `monthly` subscription. */
	readonly capUsd: number | null
	/** What the harness itself charged, for pay-per-token harnesses that record it (opencode). Else null. */
	readonly ownCostUsd: number | null
}

// ---------- account facts ----------

/** What `~/.claude.json` `oauthAccount` says about the plan. The email, name and ids are never read into this. */
export interface ClaudeAccountFacts {
	/** `organizationType`: `claude_max`, `claude_pro`, `claude_team`, `claude_enterprise`. */
	readonly planType: string | null
	/** `organizationRateLimitTier`: `default_claude_max_20x`. */
	readonly tier: string | null
	/** `seatTier`, when the organization sets one. */
	readonly seatTier: string | null
	/** Opaque hash of `accountUuid`. Used only when no CodexBar account exists for this login. */
	readonly account: string
}

export interface ClaudeAccountOptions {
	/** Path of `.claude.json`. Tests point it at a synthetic file. */
	readonly claudeJsonPath?: string
	readonly claudeDir?: string
}

export function resolveClaudeJsonPath(options?: ClaudeAccountOptions, env: NodeJS.ProcessEnv = process.env): string | null {
	const configured = (options?.claudeJsonPath ?? env.AGENT_LEDGER_CLAUDE_JSON)?.trim()
	if (configured !== undefined && configured !== '') {
		const path = resolve(configured)
		if (!existsSync(path)) {
			const error = new Error(`Claude account file not found: ${path}`)
			error.name = 'ClaudeAccountFileNotFoundError'
			throw error
		}
		return path
	}
	// A run pointed at a synthetic Claude directory must not read the owner's real login.
	if (options?.claudeDir !== undefined || env.AGENT_LEDGER_CLAUDE_DIR !== undefined) return null
	return join(homedir(), '.claude.json')
}

const accountCache = new Map<string, { readonly key: string; readonly facts: ClaudeAccountFacts | null }>()

/** Reads the plan facts of the logged-in Claude account. `null` when there is no file or no `oauthAccount`. */
export function readClaudeAccount(options?: ClaudeAccountOptions, env: NodeJS.ProcessEnv = process.env): ClaudeAccountFacts | null {
	const path = resolveClaudeJsonPath(options, env)
	if (path === null || !existsSync(path)) return null
	const stat = statSync(path)
	const key = `${stat.size}:${stat.mtimeMs}`
	const cached = accountCache.get(path)
	if (cached?.key === key) return cached.facts
	let raw: unknown
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		// The parser's message can quote the file, which holds the owner's email; say only which file failed.
		const error = new Error('Claude account file is not valid JSON (Claude Code may be writing it; retry)')
		error.name = 'ClaudeAccountParseError'
		throw error
	}
	const facts = parseClaudeAccount(raw)
	accountCache.set(path, { key, facts })
	return facts
}

export function parseClaudeAccount(raw: unknown): ClaudeAccountFacts | null {
	const oauth = isRecord(raw) ? raw.oauthAccount : null
	if (!isRecord(oauth)) return null
	const uuid = typeof oauth.accountUuid === 'string' && oauth.accountUuid !== '' ? oauth.accountUuid : null
	const planType = text(oauth.organizationType)
	const tier = text(oauth.organizationRateLimitTier)
	if (uuid === null && planType === null && tier === null) return null
	return { planType, tier, seatTier: text(oauth.seatTier), account: shortHash(uuid ?? 'claude') }
}

const CLAUDE_PLAN_NAMES: Readonly<Record<string, string>> = { max: 'Max', pro: 'Pro', team: 'Team', enterprise: 'Enterprise', free: 'Free' }

/** "Max 20x" from `claude_max` and `default_claude_max_20x`; "Enterprise" from `claude_enterprise`. Never the email or name. */
export function claudePlanLabel(account: Pick<ClaudeAccountFacts, 'planType' | 'tier' | 'seatTier'>): string {
	const kind = account.planType?.replace(/^claude[_-]?/, '') ?? null
	if (kind === null || kind === '') return 'Claude'
	const name = Object.hasOwn(CLAUDE_PLAN_NAMES, kind) ? CLAUDE_PLAN_NAMES[kind]! : words(kind)
	const multiplier = /(\d+)x$/.exec(account.tier ?? '')?.[1]
	const parts = [name, multiplier === undefined ? null : `${multiplier}x`, account.seatTier !== null ? words(account.seatTier) : null]
	return parts.filter((part): part is string => part !== null).join(' ')
}

/** "Pro" from `pro`, "Pro Lite" from `pro_lite`. */
export function codexPlanLabel(planType: string | null): string {
	return planType === null ? 'Codex' : words(planType)
}

function words(value: string): string {
	const spaced = value.replace(/[_-]+/g, ' ').trim()
	return spaced.replace(/\b\w/g, (letter) => letter.toUpperCase())
}

// ---------- CodexBar accounts ----------

const CODEXBAR_FILES: Readonly<Record<'claude' | 'gemini', string>> = { claude: 'claude.json', gemini: 'antigravity.json' }

/**
 * Every account in a CodexBar history file, with its window readings. `readCodexbarHistory` returns only the preferred
 * account; a plan change or a second login leaves older accounts in the same file, and each is its own subscription.
 * Only `history/<provider>.json` is read: a sibling snapshot in that folder holds an email address.
 */
export function readCodexbarAccounts(provider: 'claude' | 'gemini', options?: CodexbarOptions): readonly WindowSample[] {
	return codexbarAccountSamples(provider, readCodexbarFile(provider, options))
}

/** The parsed `history/<provider>.json`, or `null` when there is none. */
function readCodexbarFile(provider: 'claude' | 'gemini', options?: CodexbarOptions): unknown {
	const { dir } = resolveCodexbarDir(options)
	const file = CODEXBAR_FILES[provider]
	const path = join(dir, file)
	if (!existsSync(path)) return null
	try {
		return JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		const error = new Error(`CodexBar history ${file} is not valid JSON (CodexBar may be writing it; retry)`)
		error.name = 'CodexbarParseError'
		throw error
	}
}

const RESET_MATCH_MS = 2 * 60_000
const LIVE_RESETS_LOOKBACK_MS = 24 * 3_600_000

/**
 * The one CodexBar Claude account that is the login Claude Code uses; the others (a second login, an old plan) are not
 * shown. CodexBar keys are opaque hashes, not the `accountUuid` of `~/.claude.json`, so the login is found by what it did:
 * the account whose 5 h windows equal the ones the statusline reported in its last day, when one account matches the most.
 * A window that just opened has no CodexBar reading yet, which is why every recent window counts, not only the newest.
 * Otherwise CodexBar's own `preferredAccountKey`, else the account with the newest reading.
 */
export function activeClaudeAccount(samples: readonly WindowSample[], preferredKey: string | null, statusline: readonly StatuslineLine[]): string | null {
	const accounts = new Set(samples.map((sample) => sample.account))
	if (accounts.size === 0) return null
	let newestLine = 0
	for (const line of statusline) if (line.rate_limits.five_hour !== undefined) newestLine = Math.max(newestLine, line.at)
	const live = new Set<number>()
	for (const line of statusline) {
		if (line.rate_limits.five_hour !== undefined && newestLine - line.at <= LIVE_RESETS_LOOKBACK_MS) live.add(Math.round((line.rate_limits.five_hour.resets_at * 1000) / RESET_MATCH_MS))
	}
	if (live.size > 0) {
		const matches = new Map<string, Set<number>>()
		for (const sample of samples) {
			if (sample.windowMinutes !== 300) continue
			for (const bucket of [Math.floor(sample.resetsAt / RESET_MATCH_MS), Math.ceil(sample.resetsAt / RESET_MATCH_MS)]) {
				if (!live.has(bucket)) continue
				let hit = matches.get(sample.account)
				if (hit === undefined) matches.set(sample.account, (hit = new Set()))
				hit.add(bucket)
			}
		}
		const ranked = [...matches].sort((a, b) => b[1].size - a[1].size)
		if (ranked.length > 0 && (ranked.length === 1 || ranked[0]![1].size > ranked[1]![1].size)) return ranked[0]![0]
	}
	if (preferredKey !== null && accounts.has(preferredKey)) return preferredKey
	let newest: WindowSample | null = null
	for (const sample of samples) if (newest === null || sample.at > newest.at) newest = sample
	return newest!.account
}

export function codexbarAccountSamples(provider: Provider, raw: unknown): readonly WindowSample[] {
	if (!isRecord(raw) || !isRecord(raw.accounts)) return []
	const samples: WindowSample[] = []
	for (const key of Object.keys(raw.accounts)) {
		const history = parseCodexbarHistory(provider, { ...raw, preferredAccountKey: key })
		if (history?.account === key) samples.push(...history.samples)
	}
	return samples
}

// ---------- sources ----------

/** What is read from the machine, before time or the cap are applied. */
export interface SubscriptionSources {
	readonly claudeAccount: ClaudeAccountFacts | null
	/** Window readings per account of Claude and Antigravity (CodexBar). Codex readings come from the cache. */
	readonly codexbarSamples: readonly WindowSample[]
	/** Claude window readings the statusline recorded (`statusline.jsonl`), on the account of the current login. */
	readonly statuslineSamples: readonly WindowSample[]
	/** `null` when opencode is not installed or not read. */
	readonly opencode: OpencodeSummary | null
}

export const NO_SUBSCRIPTION_SOURCES: SubscriptionSources = { claudeAccount: null, codexbarSamples: [], statuslineSamples: [], opencode: null }

export interface SubscriptionSourceOptions extends ClaudeAccountOptions, CodexbarOptions, OpencodeAdapterOptions {
	/** Where `statusline.jsonl` lives. Defaults to the ledger home. */
	readonly ledgerHome?: string
	readonly nowMs?: number
}

export interface SubscriptionSourceResult {
	readonly sources: SubscriptionSources
	/** The first source that failed to read, with the others still filled in. */
	readonly error: string | null
}

/** Reads each source on its own: one that fails leaves the others in place and names itself in `error`. */
export function readSubscriptionSources(options?: SubscriptionSourceOptions): SubscriptionSourceResult {
	const errors: string[] = []
	const attempt = <T>(fallback: T, read: () => T): T => {
		try {
			return read()
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error))
			return fallback
		}
	}
	// A run that names its own CodexBar directory (a fixture) must not read the owner's real login or opencode database.
	const synthetic = options?.codexbarDir !== undefined || process.env.AGENT_LEDGER_CODEXBAR_DIR !== undefined
	const namesClaudeJson = options?.claudeJsonPath !== undefined || process.env.AGENT_LEDGER_CLAUDE_JSON !== undefined
	const namesOpencode = options?.opencodeDir !== undefined || process.env.AGENT_LEDGER_OPENCODE_DIR !== undefined
	const namesLedgerHome = options?.ledgerHome !== undefined || process.env.AGENT_LEDGER_HOME !== undefined
	const claudeAccount = attempt<ClaudeAccountFacts | null>(null, () => (synthetic && !namesClaudeJson ? null : readClaudeAccount(options)))
	// The same guard for the statusline readings: a fixture run must not read the owner's real `~/.agent-ledger`.
	const statuslineLines = attempt<readonly StatuslineLine[]>([], () => (synthetic && !namesLedgerHome ? [] : readStatuslineLines(resolveLedgerHome(options))))
	// Only the login Claude Code uses is a Claude subscription: the other CodexBar accounts are ignored.
	let codexbarClaudeFailed = false
	const claudeCodexbar = attempt<readonly WindowSample[]>([], () => {
		const raw = (() => {
			try {
				return readCodexbarFile('claude', options)
			} catch (error) {
				codexbarClaudeFailed = true
				throw error
			}
		})()
		const all = codexbarAccountSamples('claude', raw)
		const preferred = isRecord(raw) && typeof raw.preferredAccountKey === 'string' ? raw.preferredAccountKey : null
		const active = activeClaudeAccount(all, preferred, statuslineLines)
		return all.filter((sample) => sample.account === active)
	})
	const codexbarSamples = [...claudeCodexbar, ...attempt<readonly WindowSample[]>([], () => readCodexbarAccounts('gemini', options))]
	// With CodexBar unreadable (it is writing the file) the account cannot be told, and a guess would rename the subscription for one read.
	const statusline = codexbarClaudeFailed ? [] : statuslineSamples(statuslineLines, statuslineAccount(claudeCodexbar, claudeAccount), options?.nowMs ?? Date.now())
	const opencode = attempt<OpencodeSummary | null>(null, () => {
		if (!opencodeEnabled(options ?? {}) || (synthetic && !namesOpencode)) return null
		const reader = openOpencode(options)
		if (reader === null) return null
		try {
			return reader.summary()
		} finally {
			reader.close()
		}
	})
	return { sources: { claudeAccount, codexbarSamples, statuslineSamples: statusline, opencode }, error: errors[0] ?? null }
}

// ---------- detection ----------

export interface SubscriptionInputs {
	readonly nowMs: number
	readonly sources: SubscriptionSources
	/** Codex readings from the cache, every bucket. Claude and Antigravity readings come from `sources`. */
	readonly codexSamples: readonly WindowSample[]
	/** Newest request per harness, from the transcripts. */
	readonly lastRequestAt: ReadonlyMap<Provider, number>
	readonly capUsd: number | null
}

const PLAN_HARNESSES: readonly Provider[] = ['claude', 'codex', 'gemini']
const HARNESS_NAMES: Readonly<Record<Provider, string>> = { claude: 'Claude', codex: 'Codex', gemini: 'Antigravity', opencode: 'opencode', pi: 'Pi' }
const HARNESS_ORDER: readonly Provider[] = ['claude', 'codex', 'gemini', 'opencode', 'pi']
const MAIN_BUCKETS: ReadonlySet<string> = new Set(['default', 'codex'])

interface Bucket {
	readonly harness: Provider
	readonly accountKey: string
	readonly limitBucket: string
	readonly samples: WindowSample[]
}

/** One subscription per (harness, account, limit bucket). Sorted by harness, then newest activity first. */
export function detectSubscriptions(input: SubscriptionInputs): readonly Subscription[] {
	const { nowMs, sources } = input
	const buckets = groupBuckets([...sources.codexbarSamples, ...sources.statuslineSamples, ...input.codexSamples])
	const drafts: Draft[] = []

	for (const harness of ['claude', 'codex', 'gemini'] as const) {
		const own = buckets.filter((bucket) => bucket.harness === harness)
		const mains = mainBuckets(own)
		const requestAt = input.lastRequestAt.get(harness) ?? null
		if (own.length === 0 && requestAt === null && !(harness === 'claude' && sources.claudeAccount !== null)) continue
		if (own.length === 0) {
			drafts.push(draft({ harness, accountKey: harness === 'claude' ? (sources.claudeAccount?.account ?? harness) : harness, limitBucket: 'default', samples: [] }, nowMs, requestAt, sources.claudeAccount))
			continue
		}
		for (const bucket of own) {
			// The harness's requests say nothing about an old account or a side bucket, only about the current main one.
			const current = mains.has(bucket)
			drafts.push(draft(bucket, nowMs, current ? requestAt : null, current ? sources.claudeAccount : null))
		}
	}
	if (sources.opencode !== null) drafts.push(opencodeDraft(sources.opencode))

	const owner = capOwner(drafts, nowMs, input.capUsd)
	const subscriptions = drafts.map((d): Subscription => {
		const inactive = d.lastActivityAt === null || nowMs - d.lastActivityAt > INACTIVE_AFTER_MS
		const windows = d.windows
		const kind: SubscriptionKind = windows.length > 0 ? 'windows' : d === owner ? 'monthly' : 'payg'
		return {
			id: `${d.harness}:${d.account}:${d.limitBucket}`,
			harness: d.harness,
			account: d.account,
			limitBucket: d.limitBucket,
			label: d.label,
			planType: d.planType,
			kind,
			windows,
			lastWindowAt: d.lastWindowAt,
			lastActivityAt: d.lastActivityAt,
			inactive,
			capUsd: kind === 'monthly' ? input.capUsd : null,
			ownCostUsd: d.ownCostUsd,
		}
	})
	return subscriptions.sort(
		(a, b) => HARNESS_ORDER.indexOf(a.harness) - HARNESS_ORDER.indexOf(b.harness) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || (a.id < b.id ? -1 : 1),
	)
}

interface Draft {
	readonly harness: Provider
	readonly account: string
	readonly limitBucket: string
	readonly label: string
	readonly planType: string | null
	readonly windows: readonly SubscriptionWindowMinutes[]
	readonly lastWindowAt: number | null
	readonly lastActivityAt: number | null
	readonly ownCostUsd: number | null
}

function groupBuckets(samples: readonly WindowSample[]): Bucket[] {
	const groups = new Map<string, Bucket>()
	for (const sample of samples) {
		const limitBucket = sample.limitId ?? 'default'
		const key = JSON.stringify([sample.provider, sample.account, limitBucket])
		let bucket = groups.get(key)
		if (bucket === undefined) groups.set(key, (bucket = { harness: sample.provider, accountKey: sample.account, limitBucket, samples: [] }))
		bucket.samples.push(sample)
	}
	return [...groups.values()]
}

/**
 * The buckets that stand for the harness's current login: of the newest account, its main bucket (`default`, or Codex's own
 * `codex`), else its newest bucket. Older accounts and side buckets keep only their own readings as activity.
 */
function mainBuckets(buckets: readonly Bucket[]): Set<Bucket> {
	const newest = (bucket: Bucket) => lastAt(bucket.samples) ?? -Infinity
	const account = [...buckets].sort((a, b) => newest(b) - newest(a))[0]?.accountKey
	const ofAccount = buckets.filter((bucket) => bucket.accountKey === account)
	const main = ofAccount.find((bucket) => MAIN_BUCKETS.has(bucket.limitBucket)) ?? [...ofAccount].sort((a, b) => newest(b) - newest(a))[0]
	return new Set(main === undefined ? [] : [main])
}

function draft(bucket: Bucket, nowMs: number, requestAt: number | null, claude: ClaudeAccountFacts | null): Draft {
	const recent = bucket.samples.filter((sample) => nowMs - sample.at <= WINDOW_LOOKBACK_MS)
	const windows = [...new Set(recent.map((sample) => sample.windowMinutes))].sort((a, b) => a - b)
	const lastWindowAt = lastAt(bucket.samples)
	const newestSample = bucket.samples.reduce<WindowSample | null>((best, sample) => (best === null || sample.at >= best.at ? sample : best), null)
	const planType = bucket.harness === 'claude' ? (claude?.planType ?? null) : (newestSample?.planType ?? null)
	const base = bucket.harness === 'claude' ? (claude === null ? HARNESS_NAMES.claude : claudePlanLabel(claude)) : bucket.harness === 'codex' ? codexPlanLabel(planType) : HARNESS_NAMES[bucket.harness]
	const side = MAIN_BUCKETS.has(bucket.limitBucket) ? '' : ` (${bucket.limitBucket})`
	return {
		harness: bucket.harness,
		account: shortHash(bucket.accountKey),
		limitBucket: bucket.limitBucket,
		label: `${base}${side}`,
		planType,
		windows,
		lastWindowAt,
		lastActivityAt: maxOf(lastWindowAt, requestAt),
		ownCostUsd: null,
	}
}

function opencodeDraft(summary: OpencodeSummary): Draft {
	return {
		harness: 'opencode',
		account: shortHash('opencode'),
		limitBucket: 'default',
		label: HARNESS_NAMES.opencode,
		planType: null,
		windows: [],
		lastWindowAt: null,
		lastActivityAt: summary.lastActivityAt,
		ownCostUsd: summary.costUsd,
	}
}

/** The one subscription that takes the cap, or null when there is no cap or no plan without windows is active. A bucket that ever had a reading is a windowed plan gone stale, never a cap candidate. */
function capOwner(drafts: readonly Draft[], nowMs: number, capUsd: number | null): Draft | null {
	if (capUsd === null) return null
	const candidates = drafts.filter(
		(d) => d.windows.length === 0 && d.lastWindowAt === null && PLAN_HARNESSES.includes(d.harness) && d.lastActivityAt !== null && nowMs - d.lastActivityAt <= INACTIVE_AFTER_MS,
	)
	candidates.sort((a, b) => b.lastActivityAt! - a.lastActivityAt! || HARNESS_ORDER.indexOf(a.harness) - HARNESS_ORDER.indexOf(b.harness))
	return candidates[0] ?? null
}

// ---------- helpers ----------

function lastAt(samples: readonly WindowSample[]): number | null {
	let last: number | null = null
	for (const sample of samples) if (last === null || sample.at > last) last = sample.at
	return last
}

function maxOf(a: number | null, b: number | null): number | null {
	return a === null ? b : b === null ? a : Math.max(a, b)
}

/** A short stable id for an account key, so neither the key nor an email is ever shown. */
function shortHash(value: string): string {
	return createHash('sha256').update(JSON.stringify([value])).digest('hex').slice(0, 10)
}

/** A plan or tier name as the source writes it (`claude_max`, `default_claude_max_20x`). Anything else is dropped, so free text never reaches a label. */
function text(value: unknown): string | null {
	return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value.trim()) ? value.trim() : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
