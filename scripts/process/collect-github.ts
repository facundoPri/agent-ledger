import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { argValue, isMainModule, listOrcaRepos, parseSince, writeProcessFile } from './shared.ts'
import type {
	EpochMs,
	GithubFile,
	PrCheck,
	PrCommit,
	PrComment,
	PrFact,
	PrReview,
} from './types.ts'

const execFileAsync = promisify(execFile)

const DEFAULT_REPO_NAMES = ['account-entry-manager', 'agent-ledger', 'link-log'] as const
const REVIEW_BOT_LOGIN = 'coderabbitai'
const REVIEW_BOT_APPS: ReadonlySet<string> = new Set(['coderabbitai'])
const REVIEW_BOT_CHECK_NAME = /coderabbit/i
const DETAIL_CONCURRENCY = 4
const MAX_ATTEMPTS = 4
const BACKOFF_STEP_MS = 1500
/** Longest single wait honored from a `Retry-After` header; a longer window still fails the run after the last attempt. */
const MAX_RETRY_WAIT_MS = 120_000

// ---------- comment classification ----------

interface CommentRule {
	kind: string
	/** Only rules for the author's side apply: bot notices never match a human, and `@coderabbitai` commands never match a bot. */
	from: 'bot' | 'human'
	pattern: RegExp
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

const SKIP_REASONS: readonly { reason: string; pattern: RegExp }[] = [
	{ reason: 'paused', pattern: /Reviews paused/ },
	{ reason: 'draft', pattern: /draft/i },
	{ reason: 'no_reviewable_changes', pattern: /reviewable changes|no files? (?:to|for) review/i },
	{ reason: 'disabled', pattern: /disabled|ignore/i },
]

const DURATION_UNIT_SEC: Readonly<Record<string, number>> = { hour: 3600, minute: 60, second: 1 }

export interface ClassifiedComment {
	kind: string
	reason?: string
	rateLimitWaitSec?: number
}

/** The wait a rate-limit notice names: `Please wait **1 hour, 2 minutes and 30 seconds** before ...`. */
export function parseRateLimitWaitSec(text: string): number | undefined {
	const named = /wait\s+\*{0,2}([^\n]{1,80}?)\*{0,2}\s+before/i.exec(text)
	if (named === null) return undefined
	let total = 0
	let found = false
	for (const part of named[1].matchAll(/(\d+)\s*(hour|minute|second)s?/gi)) {
		total += Number(part[1]) * DURATION_UNIT_SEC[part[2].toLowerCase()]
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
	/** GitHub declares `CheckSuite.checkRuns` nullable. */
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
		/** GitHub declares `Commit.checkSuites` nullable. */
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
	mergedBy: { login: string } | null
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
	number headRefName baseRefName state createdAt mergedAt closedAt mergedBy{login} additions deletions changedFiles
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

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms))
}

/** Read-only: every call is a GraphQL `query`, never a mutation. */
async function graphql<T>(query: string, variables: Readonly<Record<string, string | null>>): Promise<T> {
	const args = ['api', 'graphql', '-f', `query=${query}`]
	for (const [key, value] of Object.entries(variables)) {
		if (value !== null) args.push('-f', `${key}=${value}`)
	}
	for (let attempt = 1; ; attempt++) {
		try {
			const { stdout } = await execFileAsync('gh', args, { maxBuffer: 256 * 1024 * 1024 })
			const parsed = JSON.parse(stdout) as { data?: T; errors?: { message: string }[] }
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

interface PrListEntry {
	id: string
	number: number
	updatedAt: string
}

async function listPrs(repo: string, since: EpochMs): Promise<PrListEntry[]> {
	const [owner, name] = repo.split('/')
	const found: PrListEntry[] = []
	let after: string | null = null
	for (;;) {
		const data: { repository: { pullRequests: Page<PrListEntry> } } = await graphql(LIST_QUERY, { owner, name, after })
		for (const node of data.repository.pullRequests.nodes) {
			if (node === null) continue
			if (Date.parse(node.updatedAt) < since) return found
			found.push(node)
		}
		const { hasNextPage, endCursor } = data.repository.pullRequests.pageInfo
		if (!hasNextPage) return found
		after = endCursor
	}
}

async function pageRest<T>(id: string, name: ConnectionName, first: Page<T>): Promise<T[]> {
	const items = first.nodes.filter((node): node is T => node !== null)
	let page = first
	while (page.pageInfo.hasNextPage) {
		const data: { node: Record<string, Page<T>> } = await graphql(
			`query($id:ID!){node(id:$id){... on PullRequest{${connection(name, page.pageInfo.endCursor)}}}}`,
			{ id },
		)
		page = data.node[name]
		items.push(...page.nodes.filter((node): node is T => node !== null))
	}
	return items
}

async function fetchRawPr(entry: PrListEntry): Promise<RawPr> {
	const { node } = await graphql<{ node: RawPrDetail }>(DETAIL_QUERY, { id: entry.id })
	const [commits, reviews, comments, reviewThreads, forcePushes] = await Promise.all([
		pageRest(entry.id, 'commits', node.commits),
		pageRest(entry.id, 'reviews', node.reviews),
		pageRest(entry.id, 'comments', node.comments),
		pageRest(entry.id, 'reviewThreads', node.reviewThreads),
		pageRest(entry.id, 'timelineItems', node.timelineItems),
	])
	return { ...node, commits, reviews, comments, reviewThreads, forcePushes }
}

// ---------- raw to facts ----------

function ms(iso: string): EpochMs {
	const value = Date.parse(iso)
	if (Number.isNaN(value)) throw new Error(`unparseable timestamp: ${iso}`)
	return value
}

function msOrNull(iso: string | null): EpochMs | null {
	return iso === null ? null : ms(iso)
}

/** The app slug decides when GitHub supplies one; the name is the fallback for a commit status, which has no app. */
function isReviewBotCheck(app: string | undefined, name: string): boolean {
	return app === undefined ? REVIEW_BOT_CHECK_NAME.test(name) : REVIEW_BOT_APPS.has(app)
}

/** Check suites of a commit; GitHub may return a null connection. */
function suitesOf(commit: RawCommit['commit']): RawCheckSuite[] {
	return (commit.checkSuites?.nodes ?? []).filter((suite): suite is RawCheckSuite => suite !== null)
}

/** True when a nested check connection has a next page that this collector does not request. */
function hasIncompleteChecks(raw: RawPr): boolean {
	return raw.commits.some(
		({ commit }) =>
			commit.checkSuites?.pageInfo.hasNextPage === true || suitesOf(commit).some((suite) => suite.checkRuns?.pageInfo.hasNextPage === true),
	)
}

const PENDING_STATES: ReadonlySet<string> = new Set(['PENDING', 'EXPECTED'])

/**
 * Reduces a review bot's result text to one fixed label. The text itself is never stored: it comes
 * from GitHub and can carry free text, so only the class survives.
 */
export function classifyBotResult(...texts: readonly (string | null)[]): NonNullable<PrCheck['result']> {
	const text = texts.filter((part): part is string => part !== null).join('\n')
	if (parseRateLimitWaitSec(text) !== undefined || /rate.?limit/i.test(text)) return 'rate_limited'
	if (/paused/i.test(text)) return 'paused'
	if (/skipped/i.test(text)) return 'skipped'
	if (/finished|review completed/i.test(text)) return 'finished'
	return 'other'
}

/**
 * Push time per commit, strongest source first. The timeline has no per-commit push event, and
 * `Commit.pushedDate` is null on github.com, so: the `HeadRefForcePushedEvent` time for a force-push
 * head; else the earliest check suite created for the sha (any app creates one within seconds of
 * the push, and only the head of a push gets one); else the next commit's push time (the commits
 * of one push share it); else the committer date.
 */
function resolveCommits(raw: RawPr): PrCommit[] {
	const forcePushAt = new Map<string, EpochMs>()
	for (const event of raw.forcePushes) {
		if (event.createdAt !== undefined && event.afterCommit != null) forcePushAt.set(event.afterCommit.oid, ms(event.createdAt))
	}
	const commits: PrCommit[] = raw.commits.map(({ commit }) => {
		const base = { sha: commit.oid, authoredAt: ms(commit.authoredDate), committedAt: ms(commit.committedDate) }
		const forced = forcePushAt.get(commit.oid)
		if (forced !== undefined) return { ...base, pushedAt: forced, pushedSource: 'force_push' as const }
		const suiteTimes = suitesOf(commit).map((suite) => ms(suite.createdAt))
		if (suiteTimes.length > 0) return { ...base, pushedAt: Math.min(...suiteTimes), pushedSource: 'check_suite' as const }
		return { ...base, pushedAt: base.committedAt, pushedSource: 'committer_date' as const }
	})
	for (let index = commits.length - 2; index >= 0; index--) {
		const own = commits[index]
		const next = commits[index + 1]
		if (own.pushedSource === 'committer_date' && next.pushedSource !== 'committer_date' && next.pushedAt >= own.committedAt) {
			commits[index] = { ...own, pushedAt: next.pushedAt, pushedSource: 'same_push' }
		}
	}
	return commits
}

function resolveChecks(raw: RawPr): PrCheck[] {
	const checks: PrCheck[] = []
	for (const { commit } of raw.commits) {
		for (const suite of suitesOf(commit)) {
			const app = suite.app?.slug
			for (const run of suite.checkRuns?.nodes ?? []) {
				if (run === null) continue
				const isReviewBot = isReviewBotCheck(app, run.name)
				const check: PrCheck = {
					name: run.name,
					headSha: commit.oid,
					startedAt: msOrNull(run.startedAt),
					completedAt: msOrNull(run.completedAt),
					conclusion: run.conclusion,
					isReviewBot,
				}
				if (app !== undefined) check.app = app
				if (isReviewBot) {
					check.result = classifyBotResult(run.title, run.summary)
					const wait = parseRateLimitWaitSec(run.summary ?? '')
					if (wait !== undefined) check.rateLimitWaitSec = wait
				}
				checks.push(check)
			}
		}
		for (const status of commit.status?.contexts ?? []) {
			const at = ms(status.createdAt)
			const isReviewBot = isReviewBotCheck(undefined, status.context)
			const check: PrCheck = {
				name: status.context,
				headSha: commit.oid,
				startedAt: at,
				completedAt: PENDING_STATES.has(status.state) ? null : at,
				conclusion: status.state,
				isReviewBot,
			}
			if (isReviewBot) {
				check.result = classifyBotResult(status.description)
				const wait = parseRateLimitWaitSec(status.description ?? '')
				if (wait !== undefined) check.rateLimitWaitSec = wait
			}
			checks.push(check)
		}
	}
	return checks
}

function actorOf(actor: RawActor | null): { author: string; isBot: boolean } {
	return actor === null ? { author: 'ghost', isBot: false } : { author: actor.login, isBot: actor.__typename === 'Bot' }
}

function resolveReviews(raw: RawPr): PrReview[] {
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

/** Issue comments by their last classification, plus every non-empty review body. */
function resolveComments(raw: RawPr): PrComment[] {
	const comments: PrComment[] = raw.comments.map((comment) => {
		const actor = actorOf(comment.author)
		const classified = classifyComment(comment.body, actor.isBot)
		const fact: PrComment = { ...actor, at: ms(comment.createdAt), kind: classified.kind, chars: comment.body.length }
		if (comment.lastEditedAt !== null) fact.editedAt = ms(comment.lastEditedAt)
		if (classified.reason !== undefined) fact.reason = classified.reason
		if (classified.rateLimitWaitSec !== undefined) fact.rateLimitWaitSec = classified.rateLimitWaitSec
		return fact
	})
	for (const review of raw.reviews) {
		if (review.submittedAt === null || review.body === '') continue
		comments.push({ ...actorOf(review.author), at: ms(review.submittedAt), kind: 'review_body', chars: review.body.length })
	}
	return comments.sort((a, b) => a.at - b.at)
}

const STATE_BY_GITHUB: Readonly<Record<RawPrScalars['state'], PrFact['state']>> = {
	OPEN: 'open',
	MERGED: 'merged',
	CLOSED: 'closed',
}

export function buildPrFact(repo: string, raw: RawPr): PrFact {
	const fact: PrFact = {
		repo,
		number: raw.number,
		branch: raw.headRefName,
		baseBranch: raw.baseRefName,
		state: STATE_BY_GITHUB[raw.state],
		createdAt: ms(raw.createdAt),
		mergedAt: msOrNull(raw.mergedAt),
		closedAt: msOrNull(raw.closedAt),
		mergedBy: raw.mergedBy?.login ?? null,
		additions: raw.additions,
		deletions: raw.deletions,
		changedFiles: raw.changedFiles,
		commits: resolveCommits(raw),
		checks: resolveChecks(raw),
		reviews: resolveReviews(raw),
		comments: resolveComments(raw),
		reviewThreads: { total: raw.reviewThreads.length, resolved: raw.reviewThreads.filter((thread) => thread.isResolved).length },
		forcePushes: raw.forcePushes.flatMap((event) => (event.createdAt === undefined ? [] : [ms(event.createdAt)])),
	}
	if (hasIncompleteChecks(raw)) fact.incompleteChecks = true
	return fact
}

// ---------- pure summaries ----------

const MIN_MS = 60_000
const HOUR_MS = 3_600_000
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ERROR'])
const NOT_A_RUN: ReadonlySet<string> = new Set(['SKIPPED', 'NEUTRAL'])

export function quantile(sorted: readonly number[], q: number): number | null {
	if (sorted.length === 0) return null
	const position = (sorted.length - 1) * q
	const low = Math.floor(position)
	const high = Math.ceil(position)
	return sorted[low] + (sorted[high] - sorted[low]) * (position - low)
}

export interface Dist {
	n: number
	median: number | null
	p90: number | null
	max: number | null
}

export function dist(values: readonly number[]): Dist {
	const sorted = [...values].sort((a, b) => a - b)
	return { n: sorted.length, median: quantile(sorted, 0.5), p90: quantile(sorted, 0.9), max: sorted.at(-1) ?? null }
}

export interface Push {
	/** Last commit of the push: the sha that CI and CodeRabbit ran on. */
	headSha: string
	pushedAt: EpochMs
	shas: string[]
}

/** Commits that share a `pushedAt` were pushed together. */
export function pushesOf(pr: PrFact): Push[] {
	const byTime = new Map<EpochMs, Push>()
	for (const commit of pr.commits) {
		const push = byTime.get(commit.pushedAt)
		if (push === undefined) byTime.set(commit.pushedAt, { headSha: commit.sha, pushedAt: commit.pushedAt, shas: [commit.sha] })
		else {
			push.headSha = commit.sha
			push.shas.push(commit.sha)
		}
	}
	return [...byTime.values()].sort((a, b) => a.pushedAt - b.pushedAt)
}

export function isCodeRabbitReview(review: PrReview): boolean {
	return review.author === REVIEW_BOT_LOGIN
}

function earliest(values: readonly number[]): EpochMs | null {
	return values.length === 0 ? null : Math.min(...values)
}

/**
 * A successful bot check is a review only when its result class says it finished. A check
 * collected before `result` existed has none and keeps counting, so old data still reads.
 */
function countsAsFinished(check: PrCheck): boolean {
	return check.result === undefined || check.result === 'finished'
}

/**
 * When CodeRabbit finished reviewing a push: its first review on any commit of the push, or its
 * check run completing successfully (a review with nothing to say posts no review object).
 */
export function codeRabbitResultAt(pr: PrFact, push: Push): EpochMs | null {
	const shas = new Set(push.shas)
	// A result older than the push belongs to an earlier push of the same sha (a force push can restore one).
	const reviewed = pr.reviews.filter(
		(review) => isCodeRabbitReview(review) && review.commitSha !== null && shas.has(review.commitSha) && review.submittedAt >= push.pushedAt,
	)
	const passed = pr.checks.filter(
		(check) =>
			check.isReviewBot &&
			check.conclusion === 'SUCCESS' &&
			countsAsFinished(check) &&
			check.completedAt !== null &&
			check.completedAt >= push.pushedAt &&
			shas.has(check.headSha),
	)
	return earliest([...reviewed.map((review) => review.submittedAt), ...passed.map((check) => check.completedAt as EpochMs)])
}

/** `closed_first`: the PR closed or merged while CodeRabbit was still reviewing. `no_bot`: CodeRabbit never touched the PR. */
export type PushOutcome =
	| 'reviewed'
	| 'no_bot'
	| 'rate_limited'
	| 'skipped'
	| 'superseded'
	| 'closed_first'
	| 'running'
	| 'none'

export interface PushReport {
	push: Push
	resultAt: EpochMs | null
	outcome: PushOutcome
	/** Minutes from the push to CodeRabbit's result, or null without one. */
	latencyMin: number | null
}

interface NoResultContext {
	pr: PrFact
	push: Push
	/** Window end: the next push, or open-ended for the final head. */
	until: number
	hasNext: boolean
}

/** Bot checks on the push's shas that did not finish before the push; an older one belongs to an earlier push of a restored sha. */
function botChecksOf(ctx: NoResultContext): PrCheck[] {
	const shas = new Set(ctx.push.shas)
	return ctx.pr.checks.filter((check) => {
		if (!check.isReviewBot || !shas.has(check.headSha)) return false
		const at = check.completedAt ?? check.startedAt
		return at === null || at >= ctx.push.pushedAt
	})
}

function noticesOf(ctx: NoResultContext, kind: string): PrComment[] {
	return ctx.pr.comments.filter((comment) => {
		const touched = Math.max(comment.at, comment.editedAt ?? comment.at)
		return comment.isBot && comment.kind === kind && touched >= ctx.push.pushedAt && touched < ctx.until
	})
}

/**
 * Why a push got no CodeRabbit result. Check-run evidence about this exact sha outranks a PR-level
 * notice, because a paused banner stays on the walkthrough across many later pushes.
 */
const NO_RESULT_CAUSES: readonly { outcome: PushOutcome; test: (ctx: NoResultContext) => boolean }[] = [
	{ outcome: 'rate_limited', test: (ctx) => botChecksOf(ctx).some(isRateLimitedCheck) },
	{ outcome: 'skipped', test: (ctx) => botChecksOf(ctx).some(isSkippedCheck) },
	{ outcome: 'superseded', test: (ctx) => ctx.hasNext && botChecksOf(ctx).some((check) => check.conclusion === 'CANCELLED') },
	{
		outcome: 'closed_first',
		test: (ctx) => !ctx.hasNext && ctx.pr.closedAt !== null && botChecksOf(ctx).some((check) => check.conclusion === 'CANCELLED'),
	},
	{ outcome: 'rate_limited', test: (ctx) => noticesOf(ctx, 'rate_limited').length > 0 },
	{ outcome: 'skipped', test: (ctx) => noticesOf(ctx, 'review_skipped').length > 0 },
	{ outcome: 'superseded', test: (ctx) => ctx.hasNext },
	{ outcome: 'running', test: (ctx) => botChecksOf(ctx).some((check) => check.completedAt === null) },
	{ outcome: 'none', test: () => true },
]

/** A skipped check run, or a successful status whose description says the review was skipped or paused. */
function isSkippedCheck(check: PrCheck): boolean {
	return check.conclusion === 'SKIPPED' || check.result === 'skipped' || check.result === 'paused'
}

function isRateLimitedCheck(check: PrCheck): boolean {
	return check.rateLimitWaitSec !== undefined || check.result === 'rate_limited'
}

/** True when CodeRabbit left any trace on the PR, so a missing result is the bot's doing and not a repo without it. */
export function hasCodeRabbit(pr: PrFact): boolean {
	return (
		pr.checks.some((check) => check.isReviewBot) ||
		pr.reviews.some(isCodeRabbitReview) ||
		pr.comments.some((comment) => comment.author === REVIEW_BOT_LOGIN)
	)
}

export function pushReports(pr: PrFact): PushReport[] {
	const pushes = pushesOf(pr)
	if (!hasCodeRabbit(pr)) return pushes.map((push) => ({ push, resultAt: null, outcome: 'no_bot', latencyMin: null }))
	return pushes.map((push, index) => {
		const resultAt = codeRabbitResultAt(pr, push)
		if (resultAt !== null) {
			return { push, resultAt, outcome: 'reviewed', latencyMin: Math.max(0, resultAt - push.pushedAt) / MIN_MS }
		}
		const next = pushes[index + 1]
		const ctx: NoResultContext = { pr, push, until: next?.pushedAt ?? Infinity, hasNext: next !== undefined }
		const outcome = NO_RESULT_CAUSES.find((cause) => cause.test(ctx))?.outcome ?? 'none'
		return { push, resultAt: null, outcome, latencyMin: null }
	})
}

/** Minutes the PR spent between a push and CodeRabbit's result, summed over pushes it did review. */
export function codeRabbitWaitMin(pr: PrFact): number {
	return pushReports(pr).reduce((total, report) => total + (report.latencyMin ?? 0), 0)
}

export function rateLimitNotices(pr: PrFact): { count: number; waitMin: number } {
	const notices = pr.comments.filter((comment) => comment.isBot && comment.kind === 'rate_limited')
	const waitSec = notices.reduce((total, notice) => total + (notice.rateLimitWaitSec ?? 0), 0)
	return { count: notices.length, waitMin: waitSec / 60 }
}

export function finalPush(pr: PrFact): Push | null {
	return pushesOf(pr).at(-1) ?? null
}

/** Pushes made after CodeRabbit's first result on the PR. */
export function reviewRounds(pr: PrFact): number | null {
	const reports = pushReports(pr)
	const first = earliest(reports.flatMap((report) => (report.resultAt === null ? [] : [report.resultAt])))
	if (first === null) return null
	return reports.filter((report) => report.push.pushedAt > first).length
}

/** The later of the last check completion and the last bot review on the final head. */
export function readyAt(pr: PrFact): EpochMs | null {
	const head = finalPush(pr)
	if (head === null) return null
	const shas = new Set(head.shas)
	const cutoff = pr.mergedAt ?? Infinity
	const times: number[] = []
	for (const check of pr.checks) {
		if (shas.has(check.headSha) && check.completedAt !== null) times.push(check.completedAt)
	}
	for (const review of pr.reviews) {
		if (review.isBot && review.commitSha !== null && shas.has(review.commitSha)) times.push(review.submittedAt)
	}
	const before = times.filter((time) => time <= cutoff)
	return before.length === 0 ? null : Math.max(...before)
}

/** Minutes a merged PR waited between ready and merge. `readyAt` ignores checks that finished after the merge. */
export function readyToMergeMin(pr: PrFact): number | null {
	if (pr.mergedAt === null) return null
	const ready = readyAt(pr)
	return ready === null ? null : (pr.mergedAt - ready) / MIN_MS
}

export interface RepoSummary {
	repo: string
	prs: { total: number; merged: number; open: number; closed: number }
	/** PRs whose nested check connections have pages this collector never requested. */
	incompleteChecks: number
	createdToMergedHours: Dist
	ci: { runs: number; minutes: Dist; failed: number }
	codeRabbit: {
		prsWithout: number
		reviews: number
		pushes: number
		latencyMin: Dist
		rateLimitNotices: number
		rateLimitWaitMin: number
		skipNotices: number
		noResultOnFinalHead: number
		rounds: Dist
		waitMinPerPr: Dist
	}
	readyToMergeMin: Dist
}

export function summarizeRepo(repo: string, prs: readonly PrFact[]): RepoSummary {
	const ciRuns = prs.flatMap((pr) => pr.checks).filter((check) => !check.isReviewBot && check.app !== undefined && !NOT_A_RUN.has(check.conclusion ?? ''))
	const withBot = prs.filter(hasCodeRabbit)
	const reports = withBot.map((pr) => pushReports(pr))
	const botNotices = prs.flatMap((pr) => pr.comments).filter((comment) => comment.isBot)
	const rateLimits = prs.map((pr) => rateLimitNotices(pr))
	return {
		repo,
		prs: {
			total: prs.length,
			merged: prs.filter((pr) => pr.state === 'merged').length,
			open: prs.filter((pr) => pr.state === 'open').length,
			closed: prs.filter((pr) => pr.state === 'closed').length,
		},
		incompleteChecks: prs.filter((pr) => pr.incompleteChecks === true).length,
		createdToMergedHours: dist(prs.flatMap((pr) => (pr.mergedAt === null ? [] : [(pr.mergedAt - pr.createdAt) / HOUR_MS]))),
		ci: {
			runs: ciRuns.length,
			minutes: dist(ciRuns.flatMap((run) => (run.startedAt === null || run.completedAt === null ? [] : [(run.completedAt - run.startedAt) / MIN_MS]))),
			failed: ciRuns.filter((run) => FAILED_CONCLUSIONS.has(run.conclusion ?? '')).length,
		},
		codeRabbit: {
			prsWithout: prs.length - withBot.length,
			reviews: prs.flatMap((pr) => pr.reviews).filter(isCodeRabbitReview).length,
			pushes: reports.flat().length,
			latencyMin: dist(reports.flat().flatMap((report) => (report.latencyMin === null ? [] : [report.latencyMin]))),
			rateLimitNotices: rateLimits.reduce((total, entry) => total + entry.count, 0),
			rateLimitWaitMin: rateLimits.reduce((total, entry) => total + entry.waitMin, 0),
			skipNotices: botNotices.filter((comment) => comment.kind === 'review_skipped').length,
			noResultOnFinalHead: reports.filter((list) => list.at(-1)?.resultAt === null).length,
			rounds: dist(prs.flatMap((pr) => reviewRounds(pr) ?? [])),
			waitMinPerPr: dist(withBot.map((pr) => codeRabbitWaitMin(pr))),
		},
		readyToMergeMin: dist(prs.flatMap((pr) => readyToMergeMin(pr) ?? [])),
	}
}

function num(value: number | null, digits = 1): string {
	return value === null ? '-' : value.toFixed(digits)
}

function medianP90(d: Dist): string {
	return `${num(d.median)} / ${num(d.p90)}`
}

const SUMMARY_ROWS: readonly { label: string; value: (summary: RepoSummary) => string }[] = [
	{ label: 'PRs total / merged / open', value: (s) => `${s.prs.total} / ${s.prs.merged} / ${s.prs.open}` },
	{ label: 'created->merged h (med / p90)', value: (s) => medianP90(s.createdToMergedHours) },
	{ label: 'PRs with incomplete checks', value: (s) => String(s.incompleteChecks) },
	{ label: 'CI runs', value: (s) => String(s.ci.runs) },
	{ label: 'CI min per run (med / p90)', value: (s) => medianP90(s.ci.minutes) },
	{ label: 'CI failed runs', value: (s) => String(s.ci.failed) },
	{ label: 'PRs with no CodeRabbit at all', value: (s) => String(s.codeRabbit.prsWithout) },
	{ label: 'CodeRabbit reviews', value: (s) => String(s.codeRabbit.reviews) },
	{ label: 'pushes (CodeRabbit result)', value: (s) => `${s.codeRabbit.latencyMin.n} of ${s.codeRabbit.pushes}` },
	{ label: 'push->result min (med / p90)', value: (s) => medianP90(s.codeRabbit.latencyMin) },
	{ label: 'rate-limit notices / wait min', value: (s) => `${s.codeRabbit.rateLimitNotices} / ${num(s.codeRabbit.rateLimitWaitMin)}` },
	{ label: 'skip or pause notices', value: (s) => String(s.codeRabbit.skipNotices) },
	{ label: 'PRs, no result on final head', value: (s) => String(s.codeRabbit.noResultOnFinalHead) },
	{ label: 'review rounds (med / max)', value: (s) => `${num(s.codeRabbit.rounds.median)} / ${num(s.codeRabbit.rounds.max, 0)}` },
	{ label: 'ready->merge min (med / p90)', value: (s) => medianP90(s.readyToMergeMin) },
]

export function formatSummaries(summaries: readonly RepoSummary[]): string {
	const labelWidth = Math.max(...SUMMARY_ROWS.map((row) => row.label.length))
	const columns = summaries.map((summary) => ({
		header: summary.repo,
		cells: SUMMARY_ROWS.map((row) => row.value(summary)),
	}))
	const widths = columns.map((column) => Math.max(column.header.length, ...column.cells.map((cell) => cell.length)))
	const line = (label: string, cells: readonly string[]) =>
		`${label.padEnd(labelWidth)}  ${cells.map((cell, index) => cell.padStart(widths[index])).join('  ')}`
	return [
		line('', columns.map((column) => column.header)),
		...SUMMARY_ROWS.map((row, index) => line(row.label, columns.map((column) => column.cells[index]))),
	].join('\n')
}

// ---------- CLI ----------

function argValues(argv: readonly string[], flag: string): string[] {
	return argv.flatMap((arg, index) => (arg === flag && argv[index + 1] !== undefined ? [argv[index + 1]] : []))
}

const REMOTE = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\s*$/

async function resolveDefaultRepos(): Promise<string[]> {
	const roots = await listOrcaRepos()
	const repos: string[] = []
	for (const name of DEFAULT_REPO_NAMES) {
		const root = roots.find((candidate) => candidate.name === name)
		if (root === undefined) throw new Error(`no Orca repo named ${name}; pass --repo owner/name`)
		const { stdout } = await execFileAsync('git', ['-C', root.path, 'remote', 'get-url', 'origin'])
		const match = REMOTE.exec(stdout)
		if (match === null) throw new Error(`${name}: origin is not a github.com remote`)
		repos.push(match[1])
	}
	return repos
}

async function mapPool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length)
	let next = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const index = next++
			results[index] = await work(items[index])
		}
	})
	await Promise.all(workers)
	return results
}

async function collectRepo(repo: string, since: EpochMs): Promise<PrFact[]> {
	const entries = await listPrs(repo, since)
	const facts = await mapPool(entries, DETAIL_CONCURRENCY, async (entry) => buildPrFact(repo, await fetchRawPr(entry)))
	process.stderr.write(`${repo}: ${facts.length} PRs\n`)
	return facts.sort((a, b) => a.number - b.number)
}

async function main(argv: readonly string[]): Promise<void> {
	const since = parseSince(argValue(argv, '--since'))
	const given = argValues(argv, '--repo')
	const repos = given.length > 0 ? given : await resolveDefaultRepos()
	const prs: PrFact[] = []
	for (const repo of repos) prs.push(...(await collectRepo(repo, since)))
	const file: GithubFile = { collectedAt: Date.now(), since, prs }
	const target = await writeProcessFile('github.json', file)
	const incomplete = prs.filter((pr) => pr.incompleteChecks === true).length
	if (incomplete > 0) process.stderr.write(`warning: ${incomplete} PRs have check connections beyond the first page; their checks are incomplete\n`)
	process.stdout.write(`wrote ${prs.length} PRs to ${target}\n`)
	if (argv.includes('--summary')) {
		const perRepo = repos.map((repo) => summarizeRepo(repo.split('/')[1], prs.filter((pr) => pr.repo === repo)))
		process.stdout.write(`${formatSummaries([...perRepo, summarizeRepo('all', prs)])}\n`)
	}
}

if (isMainModule(import.meta.url)) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
		process.exitCode = 1
	})
}
