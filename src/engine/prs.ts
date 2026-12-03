import { DEFAULT_REVIEW_BOTS, type PrItemLink, type PullRequest, type PullRequestCheck, type PullRequestComment, type PullRequestReview } from '../domain.ts'

/** The one bot whose comment text the notice rules read. Other review bots count by authorship alone. */
const CODERABBIT_LOGIN = 'coderabbitai'
const MIN_MS = 60_000
const HOUR_MS = 3_600_000
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ERROR'])
const NOT_A_RUN: ReadonlySet<string> = new Set(['SKIPPED', 'NEUTRAL'])

export function quantile(sorted: readonly number[], q: number): number | null {
	if (sorted.length === 0) return null
	const position = (sorted.length - 1) * q
	const low = Math.floor(position)
	const high = Math.ceil(position)
	return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low)
}

export interface Dist {
	readonly n: number
	readonly median: number | null
	readonly p90: number | null
	readonly max: number | null
}

export function dist(values: readonly number[]): Dist {
	const sorted = [...values].sort((a, b) => a - b)
	return { n: sorted.length, median: quantile(sorted, 0.5), p90: quantile(sorted, 0.9), max: sorted.at(-1) ?? null }
}

export interface Push {
	/** Last commit of the push: the sha that CI and CodeRabbit ran on. */
	readonly headSha: string
	readonly pushedAt: number
	readonly shas: readonly string[]
}

/** Commits that share a `pushedAt` were pushed together. */
export function pushesOf(pr: PullRequest): Push[] {
	const byTime = new Map<number, { headSha: string; pushedAt: number; shas: string[] }>()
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

/** A login as GitHub shows it in GraphQL or REST: case and a trailing `[bot]` do not matter. */
function loginKey(login: string): string {
	return login.toLowerCase().replace(/\[bot\]$/, '')
}

/** True when `author` is one of the configured review bots. */
export function isReviewBotAuthor(author: string | null, reviewBots: readonly string[]): boolean {
	if (author === null) return false
	const key = loginKey(author)
	return reviewBots.some((bot) => loginKey(bot) === key)
}

/** A review by any configured review bot. The name predates the list. */
export function isCodeRabbitReview(review: PullRequestReview, reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): boolean {
	return isReviewBotAuthor(review.author, reviewBots)
}

/** A bot comment whose text the notice rules (rate limit, skipped, paused) can read: CodeRabbit's, when CodeRabbit is configured. */
function isNoticeComment(comment: PullRequestComment, reviewBots: readonly string[]): boolean {
	return comment.isBot && isReviewBotAuthor(comment.author, [CODERABBIT_LOGIN]) && isReviewBotAuthor(CODERABBIT_LOGIN, reviewBots)
}

function earliest(values: readonly number[]): number | null {
	return values.length === 0 ? null : Math.min(...values)
}

/** A successful bot check is a review only when its result class says it finished. */
function countsAsFinished(check: PullRequestCheck): boolean {
	return check.result === null || check.result === 'finished'
}

/**
 * When CodeRabbit finished reviewing a push: its first review on any commit of the push, or its
 * check run completing successfully (a review with nothing to say posts no review object).
 */
export function codeRabbitResultAt(pr: PullRequest, push: Push, reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): number | null {
	const shas = new Set(push.shas)
	// A result older than the push belongs to an earlier push of the same sha (a force push can restore one).
	const reviewed = pr.reviews.filter(
		(review) => isCodeRabbitReview(review, reviewBots) && review.commitSha !== null && shas.has(review.commitSha) && review.submittedAt >= push.pushedAt,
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
	return earliest([...reviewed.map((review) => review.submittedAt), ...passed.map((check) => check.completedAt as number)])
}

/** `closed_first`: the PR closed or merged while CodeRabbit was still reviewing. `no_bot`: CodeRabbit never touched the PR. */
export type PushOutcome = 'reviewed' | 'no_bot' | 'rate_limited' | 'skipped' | 'superseded' | 'closed_first' | 'running' | 'none'

export interface PushReport {
	readonly push: Push
	readonly resultAt: number | null
	readonly outcome: PushOutcome
	/** Minutes from the push to CodeRabbit's result, or null without one. */
	readonly latencyMin: number | null
}

interface NoResultContext {
	readonly reviewBots: readonly string[]
	readonly pr: PullRequest
	readonly push: Push
	/** Window end: the next push, or open-ended for the final head. */
	readonly until: number
	readonly hasNext: boolean
}

/** Bot checks on the push's shas that did not finish before the push; an older one belongs to an earlier push of a restored sha. */
function botChecksOf(ctx: NoResultContext): PullRequestCheck[] {
	const shas = new Set(ctx.push.shas)
	return ctx.pr.checks.filter((check) => {
		if (!check.isReviewBot || !shas.has(check.headSha)) return false
		const at = check.completedAt ?? check.startedAt
		return at === null || at >= ctx.push.pushedAt
	})
}

function noticesOf(ctx: NoResultContext, kind: PullRequestComment['kind']): PullRequestComment[] {
	return ctx.pr.comments.filter((comment) => {
		const touched = Math.max(comment.at, comment.editedAt ?? comment.at)
		return isNoticeComment(comment, ctx.reviewBots) && comment.kind === kind && touched >= ctx.push.pushedAt && touched < ctx.until
	})
}

/** A skipped check run, or a successful status whose description says the review was skipped or paused. */
function isSkippedCheck(check: PullRequestCheck): boolean {
	return check.conclusion === 'SKIPPED' || check.result === 'skipped' || check.result === 'paused'
}

function isRateLimitedCheck(check: PullRequestCheck): boolean {
	return check.rateLimitWaitSec !== null || check.result === 'rate_limited'
}

/**
 * Why a push got no CodeRabbit result, first match wins. Check-run evidence about this exact sha
 * outranks a PR-level notice, because a paused banner stays on the walkthrough across many later
 * pushes.
 */
const NO_RESULT_CAUSES: readonly { readonly outcome: PushOutcome; readonly test: (ctx: NoResultContext) => boolean }[] = [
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

/** True when CodeRabbit left any trace on the PR, so a missing result is the bot's doing and not a repo without it. */
export function hasCodeRabbit(pr: PullRequest, reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): boolean {
	return (
		pr.checks.some((check) => check.isReviewBot) ||
		pr.reviews.some((review) => isCodeRabbitReview(review, reviewBots)) ||
		pr.comments.some((comment) => isReviewBotAuthor(comment.author, reviewBots))
	)
}

export function pushReports(pr: PullRequest, reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): PushReport[] {
	const pushes = pushesOf(pr)
	if (!hasCodeRabbit(pr, reviewBots)) return pushes.map((push) => ({ push, resultAt: null, outcome: 'no_bot', latencyMin: null }))
	return pushes.map((push, index) => {
		const resultAt = codeRabbitResultAt(pr, push, reviewBots)
		if (resultAt !== null) {
			return { push, resultAt, outcome: 'reviewed', latencyMin: Math.max(0, resultAt - push.pushedAt) / MIN_MS }
		}
		const next = pushes[index + 1]
		const ctx: NoResultContext = { reviewBots, pr, push, until: next?.pushedAt ?? Infinity, hasNext: next !== undefined }
		const outcome = NO_RESULT_CAUSES.find((cause) => cause.test(ctx))?.outcome ?? 'none'
		return { push, resultAt: null, outcome, latencyMin: null }
	})
}

/** Minutes the PR spent between a push and CodeRabbit's result, summed over pushes it did review. */
export function codeRabbitWaitMin(pr: PullRequest, reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): number {
	return pushReports(pr, reviewBots).reduce((total, report) => total + (report.latencyMin ?? 0), 0)
}

export function rateLimitNotices(pr: PullRequest, reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): { count: number; waitMin: number } {
	const notices = pr.comments.filter((comment) => isNoticeComment(comment, reviewBots) && comment.kind === 'rate_limited')
	const waitSec = notices.reduce((total, notice) => total + (notice.rateLimitWaitSec ?? 0), 0)
	return { count: notices.length, waitMin: waitSec / 60 }
}

export function finalPush(pr: PullRequest): Push | null {
	return pushesOf(pr).at(-1) ?? null
}

/** Pushes made after CodeRabbit's first result on the PR. */
export function reviewRounds(pr: PullRequest, reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): number | null {
	const reports = pushReports(pr, reviewBots)
	const first = earliest(reports.flatMap((report) => (report.resultAt === null ? [] : [report.resultAt])))
	if (first === null) return null
	return reports.filter((report) => report.push.pushedAt > first).length
}

/** The later of the last check completion and the last bot review on the final head. */
export function readyAt(pr: PullRequest): number | null {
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
	const before = times.filter((time) => time >= head.pushedAt && time <= cutoff)
	return before.length === 0 ? null : Math.max(...before)
}

/** Minutes a merged PR waited between ready and merge. `readyAt` ignores checks that finished after the merge. */
export function readyToMergeMin(pr: PullRequest): number | null {
	if (pr.mergedAt === null) return null
	const ready = readyAt(pr)
	return ready === null ? null : (pr.mergedAt - ready) / MIN_MS
}

export interface RepoSummary {
	readonly repo: string
	readonly prs: { readonly total: number; readonly merged: number; readonly open: number; readonly closed: number }
	readonly incompleteChecks: number
	readonly createdToMergedHours: Dist
	readonly ci: { readonly runs: number; readonly minutes: Dist; readonly failed: number }
	readonly codeRabbit: {
		readonly prsWithout: number
		readonly reviews: number
		readonly pushes: number
		readonly latencyMin: Dist
		readonly rateLimitNotices: number
		readonly rateLimitWaitMin: number
		readonly skipNotices: number
		readonly noResultOnFinalHead: number
		readonly rounds: Dist
		readonly waitMinPerPr: Dist
	}
	readonly readyToMergeMin: Dist
}

export function summarizeRepo(repo: string, prs: readonly PullRequest[], reviewBots: readonly string[] = DEFAULT_REVIEW_BOTS): RepoSummary {
	const ciRuns = prs.flatMap((pr) => pr.checks).filter((check) => !check.isReviewBot && check.app !== null && !NOT_A_RUN.has(check.conclusion ?? ''))
	const withBot = prs.filter((pr) => hasCodeRabbit(pr, reviewBots))
	const reports = withBot.map((pr) => pushReports(pr, reviewBots))
	const botNotices = prs.flatMap((pr) => pr.comments).filter((comment) => isNoticeComment(comment, reviewBots))
	const rateLimits = prs.map((pr) => rateLimitNotices(pr, reviewBots))
	return {
		repo,
		prs: {
			total: prs.length,
			merged: prs.filter((pr) => pr.state === 'merged').length,
			open: prs.filter((pr) => pr.state === 'open').length,
			closed: prs.filter((pr) => pr.state === 'closed').length,
		},
		incompleteChecks: prs.filter((pr) => pr.incompleteChecks).length,
		createdToMergedHours: dist(prs.flatMap((pr) => (pr.mergedAt === null ? [] : [(pr.mergedAt - pr.createdAt) / HOUR_MS]))),
		ci: {
			runs: ciRuns.length,
			minutes: dist(ciRuns.flatMap((run) => (run.startedAt === null || run.completedAt === null ? [] : [(run.completedAt - run.startedAt) / MIN_MS]))),
			failed: ciRuns.filter((run) => FAILED_CONCLUSIONS.has(run.conclusion ?? '')).length,
		},
		codeRabbit: {
			prsWithout: prs.length - withBot.length,
			reviews: prs.flatMap((pr) => pr.reviews).filter((review) => isCodeRabbitReview(review, reviewBots)).length,
			pushes: reports.flat().length,
			latencyMin: dist(reports.flat().flatMap((report) => (report.latencyMin === null ? [] : [report.latencyMin]))),
			rateLimitNotices: rateLimits.reduce((total, entry) => total + entry.count, 0),
			rateLimitWaitMin: rateLimits.reduce((total, entry) => total + entry.waitMin, 0),
			skipNotices: botNotices.filter((comment) => comment.kind === 'review_skipped').length,
			noResultOnFinalHead: reports.filter((list) => list.at(-1)?.resultAt === null).length,
			rounds: dist(prs.flatMap((pr) => reviewRounds(pr, reviewBots) ?? [])),
			waitMinPerPr: dist(withBot.map((pr) => codeRabbitWaitMin(pr, reviewBots))),
		},
		readyToMergeMin: dist(prs.flatMap((pr) => readyToMergeMin(pr) ?? [])),
	}
}

// ---------- PR to item join ----------

const PR_REF = /^(?:([^/#\s]+)\/)?([^/#\s]+)#(\d+)$/

function repoMatches(prRepo: string, refOwner: string | undefined, refName: string): boolean {
	const [owner, name] = prRepo.split('/') as [string, string]
	return name === refName && (refOwner === undefined || refOwner === owner)
}

export interface PrItemLinkInput {
	readonly itemUid: string | null
	readonly linkKind: string
	readonly ref: string
}

export interface PrItemJoin {
	/** One entry per PR↔item link found in `pr` item links. */
	readonly links: readonly PrItemLink[]
	/** PRs that no item links to. */
	readonly unlinked: readonly PullRequest[]
}

/**
 * Joins PRs to Orca items through `pr` item links. A ref `owner/name#N` matches that repo only,
 * and `name#N` matches any repo with that name. A PR that no item links is reported in `unlinked`.
 */
export function joinPrsToItems(prs: readonly PullRequest[], itemLinks: readonly PrItemLinkInput[]): PrItemJoin {
	const links: PrItemLink[] = []
	const seen = new Set<string>()
	for (const link of itemLinks) {
		if (link.linkKind !== 'pr') continue
		const match = PR_REF.exec(link.ref)
		if (match === null) continue
		const number = Number(match[3])
		for (const pr of prs) {
			if (pr.number !== number || !repoMatches(pr.repo, match[1], match[2]!)) continue
			const key = `${pr.repo}#${pr.number}|${link.itemUid ?? ''}`
			if (seen.has(key)) continue
			seen.add(key)
			links.push({ repo: pr.repo, number: pr.number, itemUid: link.itemUid })
		}
	}
	const linked = new Set(links.map((link) => `${link.repo}#${link.number}`))
	return { links, unlinked: prs.filter((pr) => !linked.has(`${pr.repo}#${pr.number}`)) }
}
