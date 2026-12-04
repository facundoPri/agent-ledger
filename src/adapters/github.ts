import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
	DEFAULT_REVIEW_BOTS,
	type BotResultClass,
	type CachedPrCursor,
	type FetchedPr,
	type PrCommentKind,
	type PrSkipReason,
	type PullRequest,
	type PullRequestCheck,
	type PullRequestComment,
	type PullRequestCommit,
	type PullRequestReview,
	type PullRequestState,
} from '../domain.ts'

const execFileAsync = promisify(execFile)

export const CONFIG_FILENAME = 'config.json'
export { DEFAULT_REVIEW_BOTS }

const CODERABBIT_STATUS_NAME = /coderabbit/i
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BOT_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/
const DETAIL_CONCURRENCY = 4
const MAX_ATTEMPTS = 4
const BACKOFF_STEP_MS = 1500
const MAX_RETRY_WAIT_MS = 120_000

// ---------- config ----------

export class GithubConfigError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'GithubConfigError'
	}
}

function readGithubKey(ledgerHome: string, key: string): { path: string; value: unknown } {
	const path = join(ledgerHome, CONFIG_FILENAME)
	if (!existsSync(path)) return { path, value: undefined }
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		throw new GithubConfigError(`${path} is not valid JSON`)
	}
	const github = (parsed as { github?: unknown } | null)?.github
	return { path, value: (github as Record<string, unknown> | null | undefined)?.[key] }
}

/** `github.repos` of `<ledgerHome>/config.json`. A missing file means no repo is listed. */
export function readGithubRepos(ledgerHome: string): readonly string[] {
	const { path, value: repos } = readGithubKey(ledgerHome, 'repos')
	if (repos === undefined) return []
	if (!Array.isArray(repos) || !repos.every((repo) => typeof repo === 'string' && REPO_PATTERN.test(repo))) {
		throw new GithubConfigError(`${path}: github.repos must be a list of "owner/name" strings`)
	}
	return [...new Set(repos as string[])]
}

/** `github.reviewBots` of `<ledgerHome>/config.json`: GitHub logins, case-insensitive, `[bot]` optional. Unset means CodeRabbit. */
export function readReviewBots(ledgerHome: string): readonly string[] {
	const { path, value: bots } = readGithubKey(ledgerHome, 'reviewBots')
	if (bots === undefined) return DEFAULT_REVIEW_BOTS
	if (!Array.isArray(bots) || !bots.every((bot) => typeof bot === 'string' && BOT_LOGIN_PATTERN.test(bot))) {
		throw new GithubConfigError(`${path}: github.reviewBots must be a list of GitHub logins such as "coderabbitai"`)
	}
	return [...new Set((bots as string[]).map((bot) => bot.replace(/\[bot\]$/, '').toLowerCase()))]
}

/** The repos a sync may fetch. A repo that the config does not list is refused, so no call reaches the network. */
export function resolveSyncRepos(configured: readonly string[], requested: readonly string[]): readonly string[] {
	if (requested.length === 0) {
		if (configured.length === 0) {
			throw new GithubConfigError('no repo is listed under github.repos in config.json')
		}
		return configured
	}
	const refused = requested.filter((repo) => !configured.includes(repo))
	if (refused.length > 0) {
		throw new GithubConfigError(`${refused.join(', ')} is not listed under github.repos in config.json`)
	}
	return requested
}

// ---------- comment classification ----------

interface CommentRule {
	readonly kind: PrCommentKind
	readonly from: 'bot' | 'human'
	readonly pattern: RegExp
}

/** First match wins, so banners that sit above a walkthrough must precede `review_summary`. */
const COMMENT_RULES: readonly CommentRule[] = [
	{ kind: 'rate_limited', from: 'bot', pattern: /^>\s*##\s*Rate limit exceeded/im },
	{ kind: 'review_failed', from: 'bot', pattern: /^>\s*##\s*Review failed|^>\s*CodeRabbit couldn't post its review summary/im },
	{ kind: 'review_skipped', from: 'bot', pattern: /^>\s*##\s*Reviews? (?:skipped|paused)/im },
	{ kind: 'review_in_progress', from: 'bot', pattern: /^>\s*##?\s*(?:Currently processing new changes|Review in progress)/im },
	{ kind: 'verify', from: 'bot', pattern: /^\s*<!-- coderabbit-qa-agent/ },
	{ kind: 'bot_reply', from: 'bot', pattern: /^\s*<!-- coderabbit-ai-generated:v1 -->\s*<!-- This is an auto-generated reply by CodeRabbit/ },
	{ kind: 'review_summary', from: 'bot', pattern: /^\s*<!-- coderabbit-ai-generated:v1/ },
	{ kind: 'command', from: 'human', pattern: /@coderabbitai\b/i },
]

const SKIP_REASONS: readonly { readonly reason: PrSkipReason; readonly pattern: RegExp }[] = [
	{ reason: 'paused', pattern: /Reviews paused/ },
	{ reason: 'draft', pattern: /draft/i },
	{ reason: 'no_reviewable_changes', pattern: /reviewable changes|no files? (?:to|for) review/i },
	{ reason: 'disabled', pattern: /disabled|ignore/i },
]

const DURATION_UNIT_SEC: Readonly<Record<string, number>> = { hour: 3600, minute: 60, second: 1 }

export interface ClassifiedComment {
	readonly kind: PrCommentKind
	readonly reason?: PrSkipReason
	readonly rateLimitWaitSec?: number
}

/** The wait a rate-limit notice names: `Please wait **1 hour, 2 minutes and 30 seconds** before ...`. */
export function parseRateLimitWaitSec(text: string): number | undefined {
	const named = /wait\s+\*{0,2}([^\n]{1,80}?)\*{0,2}\s+before/i.exec(text)
	if (named === null) return undefined
	let total = 0
	let found = false
	for (const part of named[1]!.matchAll(/(\d+)\s*(hour|minute|second)s?/gi)) {
		total += Number(part[1]) * DURATION_UNIT_SEC[part[2]!.toLowerCase()]!
		found = true
	}
	return found ? total : undefined
}

export function classifyComment(body: string, isBot: boolean): ClassifiedComment {
	const side = isBot ? 'bot' : 'human'
	for (const rule of COMMENT_RULES) {
		if (rule.from !== side) continue
		const hit = rule.pattern.exec(body)
		if (hit === null) continue
		if (rule.kind === 'review_skipped') {
			const banner = body.slice(hit.index, hit.index + 600)
			const reason = SKIP_REASONS.find((entry) => entry.pattern.test(banner))?.reason ?? 'other'
			return { kind: rule.kind, reason }
		}
		if (rule.kind === 'rate_limited') {
			const wait = parseRateLimitWaitSec(body.slice(hit.index))
			return wait === undefined ? { kind: rule.kind } : { kind: rule.kind, rateLimitWaitSec: wait }
		}
		return { kind: rule.kind }
	}
	return { kind: 'other' }
}

/** Reduces a review bot's result text to one fixed label. The text itself is never stored. */
export function classifyBotResult(...texts: readonly (string | null)[]): BotResultClass {
	const text = texts.filter((part): part is string => part !== null).join('\n')
	if (parseRateLimitWaitSec(text) !== undefined || /rate.?limit/i.test(text)) return 'rate_limited'
	if (/paused/i.test(text)) return 'paused'
	if (/skipped/i.test(text)) return 'skipped'
	if (/finished|review completed/i.test(text)) return 'finished'
	return 'other'
}

// ---------- GraphQL boundary ----------

interface Page<T> {
	pageInfo: { hasNextPage: boolean; endCursor: string | null }
	nodes: (T | null)[]
}

interface RawActor {
	login: string
	__typename: string
}

interface RawCheckRun {
	name: string
	title: string | null
	summary: string | null
	startedAt: string | null
	completedAt: string | null
	conclusion: string | null
}

interface RawCheckSuite {
	createdAt: string
	app: { slug: string } | null
	checkRuns: Page<RawCheckRun> | null
}

interface RawStatusContext {
	context: string
	state: string
	description: string | null
	createdAt: string
}

interface RawCommit {
	commit: {
		oid: string
		authoredDate: string
		committedDate: string
		checkSuites: Page<RawCheckSuite> | null
		status: { contexts: RawStatusContext[] } | null
	}
}

interface RawReview {
	author: RawActor | null
	state: string
	submittedAt: string | null
	body: string
	commit: { oid: string } | null
	comments: { totalCount: number }
}

interface RawComment {
	author: RawActor | null
	createdAt: string
	lastEditedAt: string | null
	body: string
}

interface RawForcePush {
	createdAt?: string
	afterCommit?: { oid: string } | null
}

interface RawThread {
	isResolved: boolean
}

interface RawPrScalars {
	number: number
	headRefName: string
	baseRefName: string
	state: 'OPEN' | 'MERGED' | 'CLOSED'
	createdAt: string
	mergedAt: string | null
	closedAt: string | null
	additions: number
	deletions: number
	changedFiles: number
}

interface RawPrDetail extends RawPrScalars {
	commits: Page<RawCommit>
	reviews: Page<RawReview>
	comments: Page<RawComment>
	reviewThreads: Page<RawThread>
	timelineItems: Page<RawForcePush>
}

/** Raw facts of one PR after every connection is fully paged. */
export interface RawPr extends RawPrScalars {
	commits: RawCommit[]
	reviews: RawReview[]
	comments: RawComment[]
	reviewThreads: RawThread[]
	forcePushes: RawForcePush[]
}

const ACTOR = 'author{login __typename}'

const CONNECTIONS = {
	commits: {
		args: 'first:100',
		select: `commit{oid authoredDate committedDate
			checkSuites(first:20){pageInfo{hasNextPage endCursor} nodes{createdAt app{slug}
				checkRuns(first:50){pageInfo{hasNextPage endCursor} nodes{name title summary startedAt completedAt conclusion}}}}
			status{contexts{context state description createdAt}}}`,
	},
	reviews: {
		args: 'first:100',
		select: `${ACTOR} state submittedAt body commit{oid} comments{totalCount}`,
	},
	comments: { args: 'first:100', select: `${ACTOR} createdAt lastEditedAt body` },
	reviewThreads: { args: 'first:100', select: 'isResolved' },
	timelineItems: {
		args: 'first:100,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]',
		select: '... on HeadRefForcePushedEvent{createdAt afterCommit{oid}}',
	},
} as const

type ConnectionName = keyof typeof CONNECTIONS

function connection(name: ConnectionName, after: string | null): string {
	const { args, select } = CONNECTIONS[name]
	const cursor = after === null ? '' : `,after:"${after}"`
	return `${name}(${args}${cursor}){pageInfo{hasNextPage endCursor} nodes{${select}}}`
}

const LIST_QUERY = `query($owner:String!,$name:String!,$after:String){
	repository(owner:$owner,name:$name){
		pullRequests(first:50,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){
			pageInfo{hasNextPage endCursor}
			nodes{id number updatedAt}
		}
	}
}`

const DETAIL_QUERY = `query($id:ID!){node(id:$id){... on PullRequest{
	number headRefName baseRefName state createdAt mergedAt closedAt additions deletions changedFiles
	${(Object.keys(CONNECTIONS) as ConnectionName[]).map((name) => connection(name, null)).join('\n')}
}}}`

const RETRYABLE = /\b(?:502|503|504)\b|timeout|timed out|rate limit|retry-after|ECONNRESET|EOF|abuse/i

/**
 * Wait before the next attempt: the `Retry-After` seconds when the `gh` error output carries
 * them, capped at `MAX_RETRY_WAIT_MS`, else a short linear backoff for transient gateway errors.
 */
export function retryDelayMs(errorText: string, attempt: number): number {
	const named = /retry-after[:=\s]+(\d+)/i.exec(errorText)
	if (named !== null) return Math.min(Number(named[1]) * 1000, MAX_RETRY_WAIT_MS)
	return BACKOFF_STEP_MS * attempt
}

/** Runs `gh` with these arguments and returns stdout. Injected so tests never reach the network. */
export type GhRunner = (args: readonly string[]) => Promise<string>

export const runGh: GhRunner = async (args) => {
	const { stdout } = await execFileAsync('gh', [...args], { maxBuffer: 256 * 1024 * 1024 })
	return stdout
}

export interface GithubClientOptions {
	readonly gh?: GhRunner
	readonly sleep?: (ms: number) => Promise<void>
	readonly nowMs?: number
	/** Logins from `readReviewBots`. Unset means the default. */
	readonly reviewBots?: readonly string[]
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Read-only: every call is a GraphQL `query`, never a mutation. */
async function graphql<T>(
	options: GithubClientOptions,
	query: string,
	variables: Readonly<Record<string, string | null>>,
): Promise<T> {
	const gh = options.gh ?? runGh
	const sleep = options.sleep ?? defaultSleep
	const args = ['api', 'graphql', '-f', `query=${query}`]
	for (const [key, value] of Object.entries(variables)) {
		if (value !== null) args.push(key === 'number' ? '-F' : '-f', `${key}=${value}`)
	}
	for (let attempt = 1; ; attempt++) {
		try {
			const stdout = await gh(args)
			let parsed: { data?: T | null; errors?: { message: string }[] }
			try {
				parsed = JSON.parse(stdout) as typeof parsed
			} catch {
				// The parser message can quote the payload, so it is not passed on.
				throw new Error('graphql: gh returned invalid JSON')
			}
			if (parsed.data === undefined || parsed.data === null) {
				throw new Error(`graphql: ${parsed.errors?.map((error) => error.message).join('; ') ?? 'no data'}`)
			}
			return parsed.data
		} catch (error) {
			const text = `${(error as { stderr?: string }).stderr ?? ''} ${(error as Error).message}`
			if (attempt >= MAX_ATTEMPTS || !RETRYABLE.test(text)) throw new Error(`gh api graphql failed: ${text.trim().slice(0, 400)}`)
			await sleep(retryDelayMs(text, attempt))
		}
	}
}

export interface PrListEntry {
	readonly id: string
	readonly number: number
	readonly updatedAt: string
}

/** PRs of a repo updated at or after `sinceMs`, newest first. */
export async function listPrs(options: GithubClientOptions, repo: string, sinceMs: number): Promise<PrListEntry[]> {
	const [owner, name] = repo.split('/') as [string, string]
	const found: PrListEntry[] = []
	let after: string | null = null
	for (;;) {
		const data: { repository: { pullRequests: Page<PrListEntry> } } = await graphql(options, LIST_QUERY, { owner, name, after })
		for (const node of data.repository.pullRequests.nodes) {
			if (node === null) continue
			if (Date.parse(node.updatedAt) < sinceMs) return found
			found.push(node)
		}
		const { hasNextPage, endCursor } = data.repository.pullRequests.pageInfo
		if (!hasNextPage) return found
		after = endCursor
	}
}

const LOOKUP_QUERY = `query($owner:String!,$name:String!,$number:Int!){
	repository(owner:$owner,name:$name){pullRequest(number:$number){id number updatedAt}}
}`

async function lookupPr(options: GithubClientOptions, repo: string, number: number): Promise<PrListEntry | null> {
	const [owner, name] = repo.split('/') as [string, string]
	const data = await graphql<{ repository: { pullRequest: PrListEntry | null } }>(options, LOOKUP_QUERY, { owner, name, number: String(number) })
	return data.repository.pullRequest
}

async function pageRest<T>(options: GithubClientOptions, id: string, name: ConnectionName, first: Page<T>): Promise<T[]> {
	const items = first.nodes.filter((node): node is T => node !== null)
	let page = first
	while (page.pageInfo.hasNextPage) {
		const data: { node: Record<string, Page<T>> } = await graphql(
			options,
			`query($id:ID!){node(id:$id){... on PullRequest{${connection(name, page.pageInfo.endCursor)}}}}`,
			{ id },
		)
		page = data.node[name]!
		items.push(...page.nodes.filter((node): node is T => node !== null))
	}
	return items
}

export async function fetchRawPr(options: GithubClientOptions, entry: PrListEntry): Promise<RawPr> {
	const { node } = await graphql<{ node: RawPrDetail }>(options, DETAIL_QUERY, { id: entry.id })
	const [commits, reviews, comments, reviewThreads, forcePushes] = await Promise.all([
		pageRest(options, entry.id, 'commits', node.commits),
		pageRest(options, entry.id, 'reviews', node.reviews),
		pageRest(options, entry.id, 'comments', node.comments),
		pageRest(options, entry.id, 'reviewThreads', node.reviewThreads),
		pageRest(options, entry.id, 'timelineItems', node.timelineItems),
	])
	return { ...node, commits, reviews, comments, reviewThreads, forcePushes }
}

// ---------- raw to facts ----------

function ms(iso: string): number {
	const value = Date.parse(iso)
	if (Number.isNaN(value)) throw new Error(`unparseable timestamp: ${iso}`)
	return value
}

function msOrNull(iso: string | null): number | null {
	return iso === null ? null : ms(iso)
}

/**
 * The app slug decides when GitHub supplies one. A commit status has no app, so its name is matched to the login
 * exactly (case-insensitive, `[bot]` optional); CodeRabbit's own status name, "CodeRabbit", is kept for it.
 */
function isReviewBotCheck(app: string | undefined, name: string, reviewBots: readonly string[]): boolean {
	if (app !== undefined) return reviewBots.includes(app.toLowerCase())
	const lower = name.toLowerCase()
	return reviewBots.some((bot) => lower === bot || lower === `${bot}[bot]` || (bot === 'coderabbitai' && CODERABBIT_STATUS_NAME.test(name)))
}

function suitesOf(commit: RawCommit['commit']): RawCheckSuite[] {
	return (commit.checkSuites?.nodes ?? []).filter((suite): suite is RawCheckSuite => suite !== null)
}

function hasIncompleteChecks(raw: RawPr): boolean {
	return raw.commits.some(
		({ commit }) =>
			commit.checkSuites?.pageInfo.hasNextPage === true || suitesOf(commit).some((suite) => suite.checkRuns?.pageInfo.hasNextPage === true),
	)
}

const PENDING_STATES: ReadonlySet<string> = new Set(['PENDING', 'EXPECTED'])

/**
 * Push time per commit, strongest source first. The timeline has no per-commit push event, and
 * `Commit.pushedDate` is null on github.com, so: the `HeadRefForcePushedEvent` time for a force-push
 * head; else the earliest check suite created for the sha (any app creates one within seconds of
 * the push, and only the head of a push gets one); else the next commit's push time (the commits
 * of one push share it); else the committer date.
 */
function resolveCommits(raw: RawPr): PullRequestCommit[] {
	const forcePushAt = new Map<string, number>()
	for (const event of raw.forcePushes) {
		if (event.createdAt !== undefined && event.afterCommit != null) forcePushAt.set(event.afterCommit.oid, ms(event.createdAt))
	}
	const commits: PullRequestCommit[] = raw.commits.map(({ commit }) => {
		const base = { sha: commit.oid, authoredAt: ms(commit.authoredDate), committedAt: ms(commit.committedDate) }
		const forced = forcePushAt.get(commit.oid)
		if (forced !== undefined) return { ...base, pushedAt: forced, pushedSource: 'force_push' as const }
		const suiteTimes = suitesOf(commit).map((suite) => ms(suite.createdAt))
		if (suiteTimes.length > 0) return { ...base, pushedAt: Math.min(...suiteTimes), pushedSource: 'check_suite' as const }
		return { ...base, pushedAt: base.committedAt, pushedSource: 'committer_date' as const }
	})
	for (let index = commits.length - 2; index >= 0; index--) {
		const own = commits[index]!
		const next = commits[index + 1]!
		if (own.pushedSource === 'committer_date' && next.pushedSource !== 'committer_date' && next.pushedAt >= own.committedAt) {
			commits[index] = { ...own, pushedAt: next.pushedAt, pushedSource: 'same_push' }
		}
	}
	return commits
}

function resolveChecks(raw: RawPr, reviewBots: readonly string[]): PullRequestCheck[] {
	const checks: PullRequestCheck[] = []
	for (const { commit } of raw.commits) {
		for (const suite of suitesOf(commit)) {
			const app = suite.app?.slug
			for (const run of suite.checkRuns?.nodes ?? []) {
				if (run === null) continue
				const isReviewBot = isReviewBotCheck(app, run.name, reviewBots)
				checks.push({
					name: run.name,
					headSha: commit.oid,
					startedAt: msOrNull(run.startedAt),
					completedAt: msOrNull(run.completedAt),
					conclusion: run.conclusion,
					isReviewBot,
					app: app ?? null,
					result: isReviewBot ? classifyBotResult(run.title, run.summary) : null,
					rateLimitWaitSec: isReviewBot ? (parseRateLimitWaitSec(run.summary ?? '') ?? null) : null,
				})
			}
		}
		for (const status of commit.status?.contexts ?? []) {
			const at = ms(status.createdAt)
			const isReviewBot = isReviewBotCheck(undefined, status.context, reviewBots)
			checks.push({
				name: status.context,
				headSha: commit.oid,
				startedAt: at,
				completedAt: PENDING_STATES.has(status.state) ? null : at,
				conclusion: status.state,
				isReviewBot,
				app: null,
				result: isReviewBot ? classifyBotResult(status.description) : null,
				rateLimitWaitSec: isReviewBot ? (parseRateLimitWaitSec(status.description ?? '') ?? null) : null,
			})
		}
	}
	return checks
}

function actorOf(actor: RawActor | null): { author: string | null; isBot: boolean } {
	if (actor === null) return { author: null, isBot: false }
	const isBot = actor.__typename === 'Bot'
	return { author: isBot ? actor.login : null, isBot }
}

function resolveReviews(raw: RawPr): PullRequestReview[] {
	return raw.reviews.flatMap((review) => {
		if (review.submittedAt === null) return []
		return [
			{
				...actorOf(review.author),
				state: review.state,
				submittedAt: ms(review.submittedAt),
				commitSha: review.commit?.oid ?? null,
				inlineComments: review.comments.totalCount,
			},
		]
	})
}

/** Issue comments by their classification, plus every non-empty review body. Only the kind and the length survive. */
function resolveComments(raw: RawPr): PullRequestComment[] {
	const comments: PullRequestComment[] = raw.comments.map((comment) => {
		const actor = actorOf(comment.author)
		const classified = classifyComment(comment.body, actor.isBot)
		return {
			...actor,
			at: ms(comment.createdAt),
			editedAt: msOrNull(comment.lastEditedAt),
			kind: classified.kind,
			chars: comment.body.length,
			rateLimitWaitSec: classified.rateLimitWaitSec ?? null,
			reason: classified.reason ?? null,
		}
	})
	for (const review of raw.reviews) {
		if (review.submittedAt === null || review.body === '') continue
		comments.push({
			...actorOf(review.author),
			at: ms(review.submittedAt),
			editedAt: null,
			kind: 'review_body',
			chars: review.body.length,
			rateLimitWaitSec: null,
			reason: null,
		})
	}
	return comments.sort((a, b) => a.at - b.at)
}

const STATE_BY_GITHUB: Readonly<Record<RawPrScalars['state'], PullRequestState>> = {
	OPEN: 'open',
	MERGED: 'merged',
	CLOSED: 'closed',
}

export function buildPullRequest(repo: string, raw: RawPr, reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): PullRequest {
	return {
		repo,
		number: raw.number,
		branch: raw.headRefName,
		baseBranch: raw.baseRefName,
		state: STATE_BY_GITHUB[raw.state],
		createdAt: ms(raw.createdAt),
		mergedAt: msOrNull(raw.mergedAt),
		closedAt: msOrNull(raw.closedAt),
		additions: raw.additions,
		deletions: raw.deletions,
		changedFiles: raw.changedFiles,
		commits: resolveCommits(raw),
		checks: resolveChecks(raw, reviewBots),
		reviews: resolveReviews(raw),
		comments: resolveComments(raw),
		reviewThreads: { total: raw.reviewThreads.length, resolved: raw.reviewThreads.filter((thread) => thread.isResolved).length },
		forcePushes: raw.forcePushes.flatMap((event) => (event.createdAt === undefined ? [] : [ms(event.createdAt)])),
		incompleteChecks: hasIncompleteChecks(raw),
	}
}

// ---------- sync ----------

async function mapPool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length)
	let next = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const index = next++
			results[index] = await work(items[index]!)
		}
	})
	await Promise.all(workers)
	return results
}

export interface FetchRepoResult {
	readonly fetched: readonly FetchedPr[]
	readonly unchanged: number
}

/**
 * Fetches the PRs of one repo updated since `sinceMs`. A cached PR that is merged or closed and
 * whose `updatedAt` did not move is kept as is. An open PR is always refetched, because a check
 * can finish without moving `updatedAt`.
 */
export async function fetchRepoPrs(
	options: GithubClientOptions,
	repo: string,
	sinceMs: number,
	cached: ReadonlyMap<number, CachedPrCursor>,
): Promise<FetchRepoResult> {
	const listed = await listPrs(options, repo, sinceMs)
	const seen = new Set(listed.map((entry) => entry.number))
	// An open PR that fell out of the update window still needs its checks refreshed.
	const outside = [...cached].filter(([number, known]) => known.state === 'open' && !seen.has(number))
	const looked = await mapPool(outside, DETAIL_CONCURRENCY, ([number]) => lookupPr(options, repo, number))
	const entries = [...listed, ...looked.filter((entry): entry is PrListEntry => entry !== null)]
	const stale = entries.filter((entry) => {
		const known = cached.get(entry.number)
		return known === undefined || known.state === 'open' || known.updatedAt !== Date.parse(entry.updatedAt)
	})
	const fetched = await mapPool(stale, DETAIL_CONCURRENCY, async (entry) => {
		const observedAt = options.nowMs ?? Date.now()
		return { pr: buildPullRequest(repo, await fetchRawPr(options, entry), options.reviewBots), updatedAt: Date.parse(entry.updatedAt), observedAt }
	})
	return { fetched, unchanged: entries.length - stale.length }
}
