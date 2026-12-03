import { GithubConfigError, readGithubRepos, readReviewBots, resolveSyncRepos } from './adapters/github.ts'
import type { CliOutputFormat } from './cli.ts'
import type { PrItemLinkInput } from './engine/prs.ts'
import { resolveTimeRange } from './engine/range.ts'
import { syncGithub, type GithubSyncResult } from './github-sync.ts'
import { buildPrsView, formatPrsView } from './prs-view.ts'
import type { TimeRange } from './domain.ts'
import { CacheSchemaMismatchError, CacheStore, readOrcaJournal, resolveLedgerHome, type JournalOptions } from './store.ts'
import { syncAll, type SyncAllOptions } from './sync.ts'

const DEFAULT_SYNC_WINDOW = '30d'
const REPO_OPERAND = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export type GithubCliCommand =
	| {
			readonly kind: 'sync-github'
			readonly repos: readonly string[]
			readonly range: TimeRange
			readonly format: CliOutputFormat
	  }
	| {
			readonly kind: 'prs'
			readonly repos: readonly string[]
			readonly range: TimeRange
			readonly format: CliOutputFormat
	  }
	| { readonly kind: 'error'; readonly message: string }

interface ParsedFlags {
	readonly repos: string[]
	readonly since: string | null
	readonly until: string | null
	readonly format: CliOutputFormat
}

function parseFlags(tokens: readonly string[], label: string, allowed: ReadonlySet<string>): ParsedFlags | string {
	const repos: string[] = []
	let since: string | null = null
	let until: string | null = null
	let format: CliOutputFormat | null = null
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]!
		const eq = token.indexOf('=')
		const name = eq >= 0 ? token.slice(0, eq) : token
		if (allowed.has(token)) continue
		if (token === '--json' || token === '--summary') {
			const next = token === '--json' ? 'json' : 'summary'
			if (format !== null && format !== next) return 'Cannot combine --json and --summary'
			format = next
			continue
		}
		if (name === '--repo' || name === '--since' || name === '--until') {
			const value = eq >= 0 ? token.slice(eq + 1) : tokens[i + 1]
			if (eq < 0) i += 1
			if (value === undefined || value.length === 0) return `Missing value for ${name}`
			if (name === '--repo') {
				if (!REPO_OPERAND.test(value)) return `Invalid value for --repo: ${value} (expected owner/name)`
				repos.push(value)
			}
			else if (name === '--since') {
				if (since !== null) return 'Duplicate option: --since'
				since = value
			} else {
				if (until !== null) return 'Duplicate option: --until'
				until = value
			}
			continue
		}
		return `Unknown option for ${label}: ${token}`
	}
	return { repos, since, until, format: format ?? 'text' }
}

function rangeOf(flags: ParsedFlags, defaultSince: string | null, nowMs: number): TimeRange | string {
	const resolved = resolveTimeRange({ since: flags.since ?? defaultSince, until: flags.until }, nowMs)
	return resolved.ok ? resolved.range : resolved.message
}

/** `sync --github [--repo owner/name] [--since 7d|30d|all|<ISO>]`. The caller routes here only when `--github` is present. */
export function parseSyncGithubArgs(rest: readonly string[], nowMs: number): GithubCliCommand {
	const flags = parseFlags(rest, 'sync', new Set(['--github']))
	if (typeof flags === 'string') return { kind: 'error', message: flags }
	if (flags.until !== null) return { kind: 'error', message: 'Unknown option for sync: --until' }
	const range = rangeOf(flags, DEFAULT_SYNC_WINDOW, nowMs)
	if (typeof range === 'string') return { kind: 'error', message: range }
	return { kind: 'sync-github', repos: flags.repos, range, format: flags.format }
}

/** `prs [--repo owner/name] [--since ...] [--until ...] [--json|--summary]`. */
export function parsePrsArgs(rest: readonly string[], nowMs: number): GithubCliCommand {
	const flags = parseFlags(rest, 'prs', new Set())
	if (typeof flags === 'string') return { kind: 'error', message: flags }
	const range = rangeOf(flags, null, nowMs)
	if (typeof range === 'string') return { kind: 'error', message: range }
	return { kind: 'prs', repos: flags.repos, range, format: flags.format }
}

export function formatGithubSync(result: GithubSyncResult, format: CliOutputFormat): string {
	if (format === 'json') return JSON.stringify(result, null, 2)
	return result.repos
		.map((entry) => `github_repo: ${entry.repo} fetched=${entry.fetched} unchanged=${entry.unchanged}${entry.error === undefined ? '' : ` error=${entry.error}`}`)
		.join('\n')
}

export interface GithubCommandIo {
	readonly stdout: (line: string) => void
	readonly stderr: (line: string) => void
}

type SyncGithubCommand = Extract<GithubCliCommand, { kind: 'sync-github' }>
type PrsCommand = Extract<GithubCliCommand, { kind: 'prs' }>

export async function runSyncGithub(
	command: SyncGithubCommand,
	options: (SyncAllOptions & { readonly nowMs?: number }) | undefined,
	io: GithubCommandIo,
): Promise<number> {
	const ledgerHome = resolveLedgerHome(options)
	try {
		// Refuse before any sync or network call when config.json overrides the list and omits a repo. Without an
		// override the list comes from the synced sessions, and `syncGithub` refuses before its first call.
		const configured = readGithubRepos(ledgerHome)
		if (configured.length > 0) resolveSyncRepos(configured, command.repos)
	} catch (error) {
		if (error instanceof GithubConfigError) {
			io.stderr(error.message)
			return 2
		}
		throw error
	}
	await syncAll({ ...options, rebuild: false })
	try {
		const result = await syncGithub({
			...options,
			repos: command.repos,
			sinceMs: command.range.sinceMs ?? 0,
		})
		io.stdout(formatGithubSync(result, command.format))
		return 0
	} catch (error) {
		if (error instanceof GithubConfigError) {
			io.stderr(error.message)
			return 2
		}
		throw error
	}
}

async function readItemLinks(options: JournalOptions): Promise<readonly PrItemLinkInput[]> {
	const journal = await readOrcaJournal(options)
	const latest = new Map<string, { readonly observedAt: number; readonly link: PrItemLinkInput }>()
	for (const entry of journal.entries) {
		if (entry.kind !== 'item_link') continue
		const known = latest.get(entry.id)
		if (known === undefined || entry.observed_at >= known.observedAt) {
			latest.set(entry.id, {
				observedAt: entry.observed_at,
				link: { itemUid: entry.item_uid, linkKind: entry.link_kind, ref: entry.ref },
			})
		}
	}
	return [...latest.values()].map((entry) => entry.link)
}

export async function runPrs(
	command: PrsCommand,
	options: (SyncAllOptions & { readonly nowMs?: number }) | undefined,
	io: GithubCommandIo,
): Promise<number> {
	const nowMs = options?.nowMs ?? Date.now()
	let reviewBots: readonly string[]
	try {
		reviewBots = readReviewBots(resolveLedgerHome(options))
	} catch (error) {
		if (error instanceof GithubConfigError) {
			io.stderr(error.message)
			return 2
		}
		throw error
	}
	const store = new CacheStore(options)
	try {
		let prs: Awaited<ReturnType<CacheStore['loadPullRequests']>> = []
		let stats = { count: 0, oldestFetchedAt: null as number | null, newestFetchedAt: null as number | null }
		try {
			prs = store.loadPullRequests()
			stats = store.getPullRequestStats()
		} catch (error) {
			if (!(error instanceof CacheSchemaMismatchError)) throw error
		}
		const view = buildPrsView({
			prs,
			itemLinks: await readItemLinks(options ?? {}),
			repos: command.repos,
			range: command.range,
			stats,
			nowMs,
			reviewBots,
		})
		io.stdout(formatPrsView(view, command.format))
		return 0
	} finally {
		store.close()
	}
}

export interface GithubDoctorStats {
	readonly pullRequests: number
	readonly oldestFetchedAt: number | null
	readonly newestFetchedAt: number | null
}

/** Age of the cached PR facts, which a rebuild cannot refill offline. A cache that cannot be read counts as zero rows, so `doctor` still prints. */
export function readGithubDoctorStats(options: JournalOptions | undefined): GithubDoctorStats {
	const store = new CacheStore(options)
	try {
		const stats = store.getPullRequestStats()
		return { pullRequests: stats.count, oldestFetchedAt: stats.oldestFetchedAt, newestFetchedAt: stats.newestFetchedAt }
	} catch {
		return { pullRequests: 0, oldestFetchedAt: null, newestFetchedAt: null }
	} finally {
		store.close()
	}
}

/** Adds the PR cache age to a rendered `doctor` output. */
export function withGithubDoctor(output: string, format: CliOutputFormat, stats: GithubDoctorStats): string {
	if (format === 'json') {
		return JSON.stringify({ ...(JSON.parse(output) as object), github: stats }, null, 2)
	}
	const at = (value: number | null) => (value === null ? 'never' : new Date(value).toISOString())
	return `${output}\ngithub_prs: ${stats.pullRequests} (oldest_fetch=${at(stats.oldestFetchedAt)} newest_fetch=${at(stats.newestFetchedAt)})`
}
