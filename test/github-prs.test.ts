import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
	buildPullRequest,
	fetchRepoPrs,
	classifyComment,
	GithubConfigError,
	parseRateLimitWaitSec,
	readGithubRepos,
	readReviewBots,
	resolveSyncRepos,
	type RawPr,
} from '../src/adapters/github.ts'
import { runCli } from '../src/cli.ts'
import { codeRabbitWaitMin, joinPrsToItems, pushReports, pushesOf, rateLimitNotices, readyToMergeMin, reviewRounds, summarizeRepo } from '../src/engine/prs.ts'
import { syncGithub } from '../src/github-sync.ts'
import { CACHE_SCHEMA_VERSION, CacheStore } from '../src/store.ts'
import { syncAll } from '../src/sync.ts'
import { carryOverPullRequests } from '../src/store-prs.ts'
import { createClaudeFixture, createOrcaFixture, SENTINEL_PRIVATE } from './fixtures/make.ts'

const T0 = Date.parse('2026-11-24T22:00:00Z')
const MIN = 60_000
const iso = (offsetMin: number) => new Date(T0 + offsetMin * MIN).toISOString()

const RATE_LIMIT_BODY = `> ## Rate limit exceeded\n> ${SENTINEL_PRIVATE}\n> Please wait **12 minutes and 30 seconds** before requesting another review.`

function rawPr(number: number, overrides?: Partial<RawPr>): RawPr {
	const page = <T>(nodes: T[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes })
	const commit = (oid: string, committed: number, suiteAt: number | null) => ({
		commit: {
			oid,
			authoredDate: iso(committed),
			committedDate: iso(committed),
			checkSuites:
				suiteAt === null
					? null
					: page([
							{ createdAt: iso(suiteAt), app: { slug: 'github-actions' }, checkRuns: page([]) },
							{
								createdAt: iso(suiteAt),
								app: { slug: 'coderabbitai' },
								checkRuns: page([
									{ name: 'CodeRabbit', title: `${SENTINEL_PRIVATE} title`, summary: `${SENTINEL_PRIVATE} summary`, startedAt: iso(suiteAt), completedAt: iso(suiteAt + 1), conclusion: 'SUCCESS' },
								]),
							},
						]),
			status: suiteAt === null ? null : { contexts: [{ context: 'CodeRabbit', state: 'SUCCESS', description: `${SENTINEL_PRIVATE} description`, createdAt: iso(suiteAt + 1) }] },
		},
	})
	return {
		number,
		headRefName: `feat/pr-${number}`,
		baseRefName: 'main',
		state: 'MERGED',
		createdAt: iso(-5),
		mergedAt: iso(90),
		closedAt: iso(90),
		additions: 10,
		deletions: 2,
		changedFiles: 3,
		commits: [commit('aaa', 0, 0.5), commit('bbb', 40, null)],
		reviews: [
			{
				author: { login: 'coderabbitai', __typename: 'Bot' },
				state: 'COMMENTED',
				submittedAt: iso(4.5),
				body: `${SENTINEL_PRIVATE} review text`,
				commit: { oid: 'aaa' },
				comments: { totalCount: 3 },
			},
			{
				author: { login: 'coderabbitai', __typename: 'Bot' },
				state: 'COMMENTED',
				submittedAt: iso(60),
				body: '',
				commit: { oid: 'bbb' },
				comments: { totalCount: 0 },
			},
		],
		comments: [{ author: { login: 'coderabbitai', __typename: 'Bot' }, createdAt: iso(20), lastEditedAt: null, body: RATE_LIMIT_BODY }],
		reviewThreads: [{ isResolved: true }, { isResolved: false }],
		forcePushes: [{ createdAt: iso(50), afterCommit: { oid: 'bbb' } }],
		...overrides,
	}
}

test('a force push moves the pushed time and CodeRabbit wait is measured per push', () => {
	const pr = buildPullRequest('owner/repo', rawPr(1))
	const pushes = pushesOf(pr)
	assert.equal(pushes.length, 2)
	assert.equal(pr.commits[0]!.pushedSource, 'check_suite')
	assert.equal(pr.commits[0]!.pushedAt, T0 + 0.5 * MIN)
	assert.equal(pr.commits[1]!.pushedSource, 'force_push')
	assert.equal(pr.commits[1]!.pushedAt, T0 + 50 * MIN)

	const reports = pushReports(pr)
	assert.deepEqual(
		reports.map((report) => report.latencyMin),
		[4, 10],
	)
	assert.equal(codeRabbitWaitMin(pr), 14)
	assert.equal(reviewRounds(pr), 1)
	assert.equal(readyToMergeMin(pr), 30)
})

test('without the force-push event the second push falls back to the committer date', () => {
	const pr = buildPullRequest('owner/repo', rawPr(2, { forcePushes: [] }))
	assert.equal(pr.commits[1]!.pushedSource, 'committer_date')
	assert.equal(pr.commits[1]!.pushedAt, T0 + 40 * MIN)
	assert.deepEqual(
		pushReports(pr).map((report) => report.latencyMin),
		[4, 20],
	)
})

test('rate-limit notices are counted with the wait they name', () => {
	const pr = buildPullRequest('owner/repo', rawPr(3))
	assert.deepEqual(rateLimitNotices(pr), { count: 1, waitMin: 12.5 })
	assert.equal(parseRateLimitWaitSec('Please wait **1 hour, 2 minutes and 30 seconds** before x'), 3750)
	assert.deepEqual(classifyComment(RATE_LIMIT_BODY, true), { kind: 'rate_limited', rateLimitWaitSec: 750 })
	assert.deepEqual(classifyComment('@coderabbitai review', false), { kind: 'command' })
	assert.deepEqual(classifyComment('@coderabbitai review', true), { kind: 'other' })
})

test('a rate-limited push without a result reports the cause', () => {
	const raw = rawPr(4)
	const limited: RawPr = {
		...raw,
		reviews: [],
		commits: [raw.commits[0]!],
		forcePushes: [],
		comments: [{ author: { login: 'coderabbitai', __typename: 'Bot' }, createdAt: iso(2), lastEditedAt: null, body: RATE_LIMIT_BODY }],
	}
	const reports = pushReports(buildPullRequest('owner/repo', limited))
	assert.equal(reports[0]!.outcome, 'rate_limited')
	assert.equal(reports[0]!.latencyMin, null)
})

test('PR facts store no title, body, or comment text and no human login', () => {
	const raw = rawPr(5)
	const withText: RawPr = {
		...raw,
		reviews: [
			...raw.reviews,
			{
				author: { login: `human-${SENTINEL_PRIVATE}`, __typename: 'User' },
				state: 'APPROVED',
				submittedAt: iso(70),
				body: `${SENTINEL_PRIVATE} approve`,
				commit: { oid: 'bbb' },
				comments: { totalCount: 0 },
			},
		],
		comments: [
			...raw.comments,
			{ author: { login: `human-${SENTINEL_PRIVATE}`, __typename: 'User' }, createdAt: iso(10), lastEditedAt: null, body: `${SENTINEL_PRIVATE} @coderabbitai please` },
		],
	}
	const pr = buildPullRequest('owner/repo', withText)
	const serialized = JSON.stringify(pr)
	assert.ok(!serialized.includes(SENTINEL_PRIVATE))
	assert.ok(!serialized.includes('human-'))
	const kinds = pr.comments.map((comment) => comment.kind)
	assert.ok(kinds.includes('command') && kinds.includes('review_body'))
	assert.ok(pr.comments.every((comment) => comment.chars > 0))
})

test('config lists the repos, and a repo that is not listed is refused', () => {
	const home = mkdtempSync(join(tmpdir(), 'ledger-gh-config-'))
	assert.deepEqual(readGithubRepos(home), [])
	writeFileSync(join(home, 'config.json'), JSON.stringify({ github: { repos: ['owner/a', 'owner/b', 'owner/a'] } }))
	assert.deepEqual(readGithubRepos(home), ['owner/a', 'owner/b'])
	assert.deepEqual(resolveSyncRepos(['owner/a', 'owner/b'], []), ['owner/a', 'owner/b'])
	assert.deepEqual(resolveSyncRepos(['owner/a', 'owner/b'], ['owner/b']), ['owner/b'])
	assert.throws(() => resolveSyncRepos(['owner/a'], ['owner/z']), GithubConfigError)
	assert.throws(() => resolveSyncRepos([], []), GithubConfigError)
	writeFileSync(join(home, 'config.json'), JSON.stringify({ github: { repos: ['not a repo'] } }))
	assert.throws(() => readGithubRepos(home), GithubConfigError)
	writeFileSync(join(home, 'config.json'), '{')
	assert.throws(() => readGithubRepos(home), GithubConfigError)
})

test('review bots come from config, default to CodeRabbit, and each listed bot marks its checks', () => {
	const home = mkdtempSync(join(tmpdir(), 'ledger-gh-bots-'))
	assert.deepEqual(readReviewBots(home), ['coderabbitai'])
	writeFileSync(join(home, 'config.json'), JSON.stringify({ github: { repos: ['owner/a'] } }))
	assert.deepEqual(readReviewBots(home), ['coderabbitai'])
	writeFileSync(join(home, 'config.json'), JSON.stringify({ github: { reviewBots: ['CodeRabbitAI', 'review-helper[bot]', 'coderabbitai'] } }))
	assert.deepEqual(readReviewBots(home), ['coderabbitai', 'review-helper'])
	for (const bad of ['coderabbitai', ['not a login'], [1], ['-x']]) {
		writeFileSync(join(home, 'config.json'), JSON.stringify({ github: { reviewBots: bad } }))
		assert.throws(() => readReviewBots(home), GithubConfigError)
	}

	const raw = rawPr(7)
	const extra = {
		createdAt: iso(1),
		app: { slug: 'review-helper' },
		checkRuns: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ name: 'Helper review', title: null, summary: null, startedAt: iso(1), completedAt: iso(2), conclusion: 'SUCCESS' }] },
	}
	raw.commits[0]!.commit.checkSuites!.nodes.push(extra as never)
	const botApps = (bots?: readonly string[]) =>
		buildPullRequest('owner/repo', raw, bots).checks.filter((check) => check.isReviewBot && check.app !== null).map((check) => check.app)
	assert.deepEqual(botApps(), ['coderabbitai'])
	assert.deepEqual(botApps(['coderabbitai', 'review-helper']), ['coderabbitai', 'review-helper'])
	assert.deepEqual(botApps(['review-helper']), ['review-helper'])
})

test('with no review bots configured the output for a fixture PR is what main produced', () => {
	const prs = [1, 2, 3].map((n) => buildPullRequest('owner/repo', rawPr(n, n === 3 ? { comments: [] } : undefined)))
	const golden = JSON.parse(readFileSync(new URL('./fixtures/github-prs-main-output.json', import.meta.url), 'utf8'))
	const actual = JSON.parse(JSON.stringify({ prs, reports: prs.map((pr) => pushReports(pr)), summary: summarizeRepo('owner/repo', prs) }))
	assert.deepEqual(actual, golden)
	const explicit = JSON.parse(JSON.stringify({ prs: prs.map((pr, i) => buildPullRequest('owner/repo', rawPr(i + 1, i === 2 ? { comments: [] } : undefined), ['coderabbitai'])) }))
	assert.deepEqual(explicit.prs, golden.prs)
})

test('a commit status is matched to a review bot by its exact name, not by a piece of the login', () => {
	const statusBot = (context: string, bots?: readonly string[]) => {
		const raw = rawPr(8)
		raw.commits[0]!.commit.checkSuites = null
		raw.commits[0]!.commit.status = { contexts: [{ context, state: 'SUCCESS', description: null, createdAt: iso(1) }] }
		return buildPullRequest('owner/repo', raw, bots).checks.find((check) => check.name === context)!.isReviewBot
	}
	assert.equal(statusBot('CodeRabbit'), true)
	assert.equal(statusBot('CodeRabbit', ['xai']), false)
	assert.equal(statusBot('xai', ['xai']), true)
	assert.equal(statusBot('XAI[bot]', ['xai']), true)
	assert.equal(statusBot('Lint (x64)', ['xai']), false)
	assert.equal(statusBot('Maxim tests', ['xai']), false)
	assert.equal(statusBot('ci/helper-ai', ['helper-ai']), false)
	assert.equal(statusBot('Helper-AI', ['helper-ai', 'coderabbitai']), true)
	assert.equal(statusBot('ci/helper', ['helper-ai']), false)
})

test('reviews and comments by any listed bot count, and CodeRabbit notices stay CodeRabbit-only', () => {
	const bot = (login: string) => ({ login, __typename: 'Bot' as const })
	const raw = rawPr(9)
	const second: RawPr = {
		...raw,
		reviews: [{ author: bot('review-helper'), state: 'COMMENTED', submittedAt: iso(5), body: '', commit: { oid: 'aaa' }, comments: { totalCount: 1 } }],
		comments: [{ author: bot('review-helper'), createdAt: iso(20), lastEditedAt: null, body: RATE_LIMIT_BODY }],
		commits: [raw.commits[0]!],
		forcePushes: [],
	}
	second.commits[0]!.commit.checkSuites = null
	second.commits[0]!.commit.status = null
	const pr = buildPullRequest('owner/repo', second, ['review-helper'])
	const both = ['coderabbitai', 'review-helper']
	assert.equal(summarizeRepo('r', [pr]).codeRabbit.prsWithout, 1, 'default list does not know the bot')
	assert.equal(summarizeRepo('r', [pr], ['review-helper']).codeRabbit.reviews, 1)
	assert.deepEqual(pushReports(pr, both).map((report) => [report.outcome, report.latencyMin]), [['reviewed', 5]])
	assert.equal(summarizeRepo('r', [pr], both).codeRabbit.rateLimitNotices, 0, 'another bot text is not read as a CodeRabbit notice')
	assert.deepEqual(rateLimitNotices(pr, both), { count: 0, waitMin: 0 })

	const textOnly: RawPr = { ...second, reviews: [], comments: [{ author: bot('CodeRabbitAI[bot]'), createdAt: iso(20), lastEditedAt: null, body: RATE_LIMIT_BODY }] }
	const limited = buildPullRequest('owner/repo', textOnly, both)
	assert.deepEqual(rateLimitNotices(limited, both), { count: 1, waitMin: 12.5 })
	assert.equal(pushReports(limited, both)[0]!.outcome, 'rate_limited')
	assert.deepEqual(rateLimitNotices(limited, ['review-helper']), { count: 0, waitMin: 0 }, 'CodeRabbit is not configured')
})

test('PRs join to items by pr item links and PRs with no item are reported', () => {
	const prs = [1, 2, 3].map((n) => buildPullRequest('owner/repo', rawPr(n)))
	const join = joinPrsToItems(prs, [
		{ itemUid: 'item_a', linkKind: 'pr', ref: 'owner/repo#1' },
		{ itemUid: 'item_b', linkKind: 'pr', ref: 'repo#2' },
		{ itemUid: 'item_c', linkKind: 'pr', ref: 'other/repo#3' },
		{ itemUid: 'item_d', linkKind: 'dispatch', ref: 'owner/repo#3' },
		{ itemUid: 'item_e', linkKind: 'pr', ref: 'garbage' },
		{ itemUid: 'item_a', linkKind: 'pr', ref: 'owner/repo#1' },
	])
	assert.deepEqual(join.links, [
		{ repo: 'owner/repo', number: 1, itemUid: 'item_a' },
		{ repo: 'owner/repo', number: 2, itemUid: 'item_b' },
	])
	assert.deepEqual(
		join.unlinked.map((pr) => pr.number),
		[3],
	)
})

interface Harness {
	readonly home: string
	readonly claudeDir: string
	readonly orcaDir: string
	readonly binDir: string
	readonly callLog: string
	readonly options: { readonly claudeDir: string; readonly orcaDir: string; readonly ledgerHome: string }
}

/** A `gh` stub on PATH that records every call and answers the list and detail queries from files. */
function createHarness(repos: readonly string[]): Harness {
	const root = mkdtempSync(join(tmpdir(), 'ledger-gh-'))
	const home = join(root, 'home')
	const claudeDir = join(root, 'claude')
	const orcaDir = join(root, 'orca')
	const binDir = join(root, 'bin')
	mkdirSync(home, { recursive: true })
	mkdirSync(binDir, { recursive: true })
	createClaudeFixture(claudeDir)
	createOrcaFixture(orcaDir)
	writeFileSync(join(home, 'config.json'), JSON.stringify({ github: { repos } }))
	const callLog = join(root, 'gh-calls.log')
	const stub = [
		'#!/bin/sh',
		`echo "$*" | head -c 80 >> "${callLog}"; echo >> "${callLog}"`,
		`case "$*" in`,
		`  *pullRequests\\(*) cat "${root}/list.json" ;;`,
		`  *) cat "${root}/detail.json" ;;`,
		'esac',
	].join('\n')
	writeFileSync(join(binDir, 'gh'), stub)
	chmodSync(join(binDir, 'gh'), 0o755)
	writePrFixture(root, [{ number: 42, raw: rawPr(42) }])
	return { home, claudeDir, orcaDir, binDir, callLog, options: { claudeDir, orcaDir, ledgerHome: home } }
}

function writePrFixture(root: string, prs: readonly { readonly number: number; readonly raw: RawPr }[], updatedMin = 100): void {
	const list = {
		data: {
			repository: {
				pullRequests: {
					pageInfo: { hasNextPage: false, endCursor: null },
					nodes: prs.map((pr) => ({ id: `PR_${pr.number}`, number: pr.number, updatedAt: iso(updatedMin) })),
				},
			},
		},
	}
	writeFileSync(join(root, 'list.json'), JSON.stringify(list))
	// The stub answers every detail query with the first PR, so these tests use one PR per detail file.
	const first = prs[0]!
	const { forcePushes, ...rest } = first.raw
	const page = <T>(nodes: T[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes })
	const node = {
		...rest,
		title: `${SENTINEL_PRIVATE} title`,
		bodyText: `${SENTINEL_PRIVATE} body`,
		commits: page(rest.commits),
		reviews: page(rest.reviews),
		comments: page(rest.comments),
		reviewThreads: page(rest.reviewThreads),
		timelineItems: page(forcePushes),
	}
	writeFileSync(join(root, 'detail.json'), JSON.stringify({ data: { node } }))
}

function rootOf(harness: Harness): string {
	return join(harness.home, '..')
}

async function capture(argv: readonly string[], harness: Harness): Promise<{ code: number; stdout: string; stderr: string }> {
	const stdout: string[] = []
	const stderr: string[] = []
	const previous = process.env.PATH
	process.env.PATH = `${harness.binDir}:${previous ?? ''}`
	try {
		const code = await runCli(argv, { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) }, harness.options)
		return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
	} finally {
		process.env.PATH = previous
	}
}

test('without --github no sync calls gh', async () => {
	const harness = createHarness(['owner/repo'])
	for (const argv of [['sync'], ['sync', '--rebuild'], ['sync', '--orca'], ['doctor'], ['prs']]) {
		const result = await capture(argv, harness)
		assert.ok(result.code === 0 || argv[0] === 'doctor', `${argv.join(' ')}: ${result.stderr}`)
	}
	assert.ok(!existsSync(harness.callLog), 'gh stub was called')
})

test('sync --github refuses a repo that config.json does not list, before any gh call', async () => {
	const harness = createHarness(['owner/repo'])
	const result = await capture(['sync', '--github', '--repo', 'owner/unlisted'], harness)
	assert.equal(result.code, 2)
	assert.match(result.stderr, /owner\/unlisted is not listed under github\.repos/)
	assert.ok(!existsSync(harness.callLog), 'gh stub was called')
	assert.ok(!existsSync(join(harness.home, 'cache.db')), 'the refusal ran a sync first')

	const none = createHarness([])
	const refusedAll = await capture(['sync', '--github'], none)
	assert.equal(refusedAll.code, 2)
	assert.ok(!existsSync(none.callLog))
})

test('sync --github stores PR facts, prs reads them, and a rebuild keeps them', async () => {
	const harness = createHarness(['owner/repo'])
	const synced = await capture(['sync', '--github', '--repo', 'owner/repo', '--json'], harness)
	assert.equal(synced.code, 0, synced.stderr)
	assert.deepEqual(JSON.parse(synced.stdout), { repos: [{ repo: 'owner/repo', fetched: 1, unchanged: 0 }] })

	const view = JSON.parse((await capture(['prs', '--json'], harness)).stdout) as {
		repos: { repo: string; prs: { total: number }; codeRabbit: { latencyMin: { median: number }; rounds: { median: number } } }[]
		itemLinks: { links: { number: number; itemUid: string }[]; linkedPrs: number; unlinked: unknown[] }
	}
	assert.equal(view.repos[0]!.repo, 'owner/repo')
	assert.equal((view as unknown as { all: unknown }).all, null, 'one repo needs no pooled column')
	assert.equal(view.repos[0]!.prs.total, 1)
	assert.equal(view.repos[0]!.codeRabbit.latencyMin.median, 7)
	assert.equal(view.repos[0]!.codeRabbit.rounds.median, 1)
	assert.deepEqual(view.itemLinks.links, [{ repo: 'owner/repo', number: 42, itemUid: 'item_001' }])
	assert.equal(view.itemLinks.linkedPrs, 1)
	assert.equal(view.itemLinks.unlinked.length, 0)

	const summary = (await capture(['prs', '--summary'], harness)).stdout
	assert.match(summary, /owner\/repo/)
	assert.match(summary, /push->result min \(med \/ p90\)\s+7\.0 \/ 9\.4/)
	assert.match(summary, /prs_with_no_item: 0 of 1/)

	const before = new CacheStore({ ledgerHome: harness.home })
	const facts = before.loadPullRequests()
	const fetchedAt = before.getPullRequestStats().newestFetchedAt
	before.close()
	assert.equal(facts.length, 1)

	const rebuilt = await syncAll({ ...harness.options, rebuild: true })
	assert.equal(rebuilt.cache.mode, 'rebuild')
	const afterRebuild = new CacheStore({ ledgerHome: harness.home })
	assert.deepEqual(afterRebuild.loadPullRequests(), facts)
	assert.equal(afterRebuild.getPullRequestStats().newestFetchedAt, fetchedAt)
	afterRebuild.close()

	const db = new DatabaseSync(join(harness.home, 'cache.db'))
	db.prepare('UPDATE schema_version SET version = ? WHERE id = 1').run(CACHE_SCHEMA_VERSION - 1)
	db.close()
	const migrated = await syncAll({ ...harness.options })
	assert.equal(migrated.cache.mode, 'schema_rebuild')
	const afterSchema = new CacheStore({ ledgerHome: harness.home })
	assert.deepEqual(afterSchema.loadPullRequests(), facts)
	afterSchema.close()
})

test('no row of the cache holds title, body, or comment text', async () => {
	const harness = createHarness(['owner/repo'])
	assert.equal((await capture(['sync', '--github'], harness)).code, 0)
	const db = new DatabaseSync(join(harness.home, 'cache.db'), { readOnly: true })
	const rows = db.prepare('SELECT * FROM pull_request').all() as Record<string, unknown>[]
	db.close()
	assert.equal(rows.length, 1)
	assert.ok(!JSON.stringify(rows).includes(SENTINEL_PRIVATE))
	const everything = readFileSync(join(harness.home, 'cache.db'))
	const needle = Buffer.from(`${SENTINEL_PRIVATE} title`)
	assert.ok(!everything.includes(needle))
	const text = (await capture(['prs'], harness)).stdout + (await capture(['prs', '--json'], harness)).stdout
	assert.ok(!text.includes(SENTINEL_PRIVATE))
})

test('a second sync skips a merged PR whose updatedAt did not move and refetches an open one', async () => {
	const harness = createHarness(['owner/repo'])
	const gh = async (args: readonly string[]): Promise<string> => {
		const isList = args.some((arg) => arg.includes('pullRequests('))
		return readFileSync(join(rootOf(harness), isList ? 'list.json' : 'detail.json'), 'utf8')
	}
	await syncAll(harness.options)
	const first = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	assert.deepEqual(first.repos, [{ repo: 'owner/repo', fetched: 1, unchanged: 0 }])
	const second = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	assert.deepEqual(second.repos, [{ repo: 'owner/repo', fetched: 0, unchanged: 1 }])

	writePrFixture(rootOf(harness), [{ number: 42, raw: rawPr(42, { state: 'OPEN', mergedAt: null, closedAt: null }) }], 120)
	const third = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	assert.deepEqual(third.repos, [{ repo: 'owner/repo', fetched: 1, unchanged: 0 }])
	const fourth = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	assert.deepEqual(fourth.repos, [{ repo: 'owner/repo', fetched: 1, unchanged: 0 }], 'an open PR is always refetched')
})

test('prs reports PRs with no item and doctor reports the age of the PR cache', async () => {
	const harness = createHarness(['owner/repo'])
	const root = rootOf(harness)
	const gh = async (args: readonly string[]): Promise<string> => {
		const isList = args.some((arg) => arg.includes('pullRequests('))
		return readFileSync(join(root, isList ? 'list.json' : 'detail.json'), 'utf8')
	}
	await syncAll(harness.options)
	writePrFixture(root, [{ number: 99, raw: rawPr(99) }])
	await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	const view = JSON.parse((await capture(['prs', '--json'], harness)).stdout) as {
		itemLinks: { unlinked: { number: number }[]; links: unknown[] }
	}
	assert.deepEqual(
		view.itemLinks.unlinked.map((pr) => pr.number),
		[99],
	)
	assert.deepEqual(view.itemLinks.links, [])
	const text = (await capture(['prs'], harness)).stdout
	assert.match(text, /prs_with_no_item: 1 of 1/)
	assert.match(text, /owner\/repo#99 merged feat\/pr-99/)

	const doctor = await capture(['doctor', '--summary'], harness)
	assert.match(doctor.stdout, /github_prs: 1 \(oldest_fetch=\d{4}-/)
	const json = JSON.parse((await capture(['doctor', '--json'], harness)).stdout) as { github: { pullRequests: number } }
	assert.equal(json.github.pullRequests, 1)
})

test('prs filters by repo and range, and says so when the cache has no PR', async () => {
	const harness = createHarness(['owner/repo'])
	const empty = await capture(['prs', '--summary'], harness)
	assert.equal(empty.code, 0)
	assert.match(empty.stdout, /prs: none/)

	assert.equal((await capture(['sync', '--github'], harness)).code, 0)
	const other = await capture(['prs', '--repo', 'owner/other', '--json'], harness)
	assert.deepEqual((JSON.parse(other.stdout) as { repos: unknown[] }).repos, [])
	const outside = await capture(['prs', '--since', '2030-01-01', '--json'], harness)
	assert.deepEqual((JSON.parse(outside.stdout) as { repos: unknown[] }).repos, [])
	const bad = await capture(['prs', '--bogus'], harness)
	assert.equal(bad.code, 2)
	const dup = await capture(['sync', '--github', '--until', '2026-01-01'], harness)
	assert.equal(dup.code, 2)
})


test('readiness ignores evidence from before the final push', () => {
	const raw = rawPr(10)
	const pr = buildPullRequest('owner/repo', {
		...raw,
		reviews: [{ ...raw.reviews[0]!, submittedAt: iso(10), commit: { oid: 'bbb' } }],
		mergedAt: iso(60),
	})
	assert.equal(readyToMergeMin({ ...pr, checks: [] }), null)
})

test('prs and sync reject a --repo operand that is a flag or not owner/name', async () => {
	const harness = createHarness(['owner/repo'])
	for (const argv of [['prs', '--repo', '--json'], ['prs', '--repo', 'norepo'], ['sync', '--github', '--repo', '--json']]) {
		const result = await capture(argv, harness)
		assert.equal(result.code, 2, argv.join(' '))
		assert.match(result.stderr, /Invalid value for --repo/)
	}
	assert.ok(!existsSync(harness.callLog))
})

test('an open cached PR outside the update window is still refetched', async () => {
	const harness = createHarness(['owner/repo'])
	const root = rootOf(harness)
	const gh = async (args: readonly string[]): Promise<string> => {
		const text = args.join(' ')
		if (text.includes('pullRequest(number')) {
			return JSON.stringify({ data: { repository: { pullRequest: { id: 'PR_42', number: 42, updatedAt: iso(-1000) } } } })
		}
		return readFileSync(join(root, text.includes('pullRequests(') ? 'list.json' : 'detail.json'), 'utf8')
	}
	await syncAll(harness.options)
	writePrFixture(root, [{ number: 42, raw: rawPr(42, { state: 'OPEN', mergedAt: null, closedAt: null }) }])
	await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	writeFileSync(join(root, 'list.json'), JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } }))
	const again = await syncGithub({ ledgerHome: harness.home, sinceMs: T0, gh })
	assert.deepEqual(again.repos, [{ repo: 'owner/repo', fetched: 1, unchanged: 0 }])
	const store = new CacheStore({ ledgerHome: harness.home })
	const cursors = await fetchRepoPrs({ gh }, 'owner/repo', T0, store.getPullRequestCursors('owner/repo'))
	store.close()
	assert.equal(cursors.fetched.length, 1)
})

test('an older snapshot never replaces a row from a later fetch', async () => {
	const harness = createHarness(['owner/repo'])
	await syncAll(harness.options)
	const store = new CacheStore({ ledgerHome: harness.home })
	const done = buildPullRequest('owner/repo', rawPr(42))
	const pending = { ...done, checks: [] }
	await store.withWriteLock((writer) => writer.upsertPullRequests([{ pr: done, updatedAt: 5, observedAt: 2000 }]))
	await store.withWriteLock((writer) => writer.upsertPullRequests([{ pr: pending, updatedAt: 5, observedAt: 1000 }]))
	assert.deepEqual(store.loadPullRequests(), [done])
	await store.withWriteLock((writer) => writer.upsertPullRequests([{ pr: pending, updatedAt: 5, observedAt: 3000 }]))
	assert.deepEqual(store.loadPullRequests(), [pending])
	store.close()
})

test('a rebuild copy tolerates a missing, corrupt, or table-less cache and stops on an unreadable one', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ledger-carry-'))
	const target = join(dir, 'new.db')
	const created = new DatabaseSync(target)
	created.exec('CREATE TABLE pull_request (repo TEXT NOT NULL, number INTEGER NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, fetched_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (repo, number))')
	created.close()
	assert.equal(carryOverPullRequests(join(dir, 'missing.db'), target), 0)
	writeFileSync(join(dir, 'corrupt.db'), 'x'.repeat(4096))
	assert.equal(carryOverPullRequests(join(dir, 'corrupt.db'), target), 0)
	const bare = new DatabaseSync(join(dir, 'bare.db'))
	bare.exec('CREATE TABLE other (a INTEGER)')
	bare.close()
	assert.equal(carryOverPullRequests(join(dir, 'bare.db'), target), 0)
	mkdirSync(join(dir, 'unreadable.db'))
	assert.throws(() => carryOverPullRequests(join(dir, 'unreadable.db'), target))
})

test('an invalid gh payload fails without quoting it', async () => {
	await assert.rejects(
		() => fetchRepoPrs({ gh: async () => `{"data": ${SENTINEL_PRIVATE}` }, 'owner/repo', 0, new Map()),
		(error: Error) => {
			assert.ok(!error.message.includes(SENTINEL_PRIVATE))
			return true
		},
	)
})

test('doctor still prints when the PR cache cannot be opened', async () => {
	const harness = createHarness(['owner/repo'])
	mkdirSync(join(harness.home, 'cache.db'))
	const result = await capture(['doctor', '--no-cache', '--summary'], harness)
	assert.match(result.stdout, /status:/)
	assert.match(result.stdout, /github_prs: 0 \(oldest_fetch=never/)
})

test('each detail fetch records its own observation time', async () => {
	const harness = createHarness(['owner/repo'])
	const root = rootOf(harness)
	let clock = 1000
	const gh = async (args: readonly string[]): Promise<string> =>
		readFileSync(join(root, args.join(' ').includes('pullRequests(') ? 'list.json' : 'detail.json'), 'utf8')
	const options = {
		gh,
		get nowMs() {
			clock += 10
			return clock
		},
	}
	const { fetched } = await fetchRepoPrs(options, 'owner/repo', 0, new Map())
	assert.equal(fetched.length, 1)
	assert.equal(fetched[0]!.observedAt, 1010)
})

function addSessionIn(harness: Harness, sessionId: string, cwd: string): void {
	const dir = join(harness.claudeDir, 'projects', `proj-${sessionId}`)
	mkdirSync(dir, { recursive: true })
	const line = JSON.stringify({
		parentUuid: null,
		type: 'assistant',
		sessionId,
		cwd,
		timestamp: '2026-11-24T10:00:00.000Z',
		message: {
			id: `msg_${sessionId}`,
			type: 'message',
			role: 'assistant',
			model: 'claude-opus-5-5',
			content: [{ type: 'text', text: 'ok' }],
			usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 },
		},
	})
	writeFileSync(join(dir, `${sessionId}.jsonl`), `${line}\n`)
}

function fakeCheckout(root: string, name: string, remote: string): string {
	const dir = join(root, name)
	mkdirSync(join(dir, '.git'), { recursive: true })
	writeFileSync(join(dir, '.git', 'config'), `[remote "origin"]\n\turl = ${remote}\n`)
	return dir
}

test('the GitHub repo list comes from sessions in repos with a github.com remote, and config.json overrides it', async () => {
	const harness = createHarness([])
	const root = rootOf(harness)
	addSessionIn(harness, 'res-a', fakeCheckout(root, 'a', 'git@github.com:owner/resolved-a.git'))
	addSessionIn(harness, 'res-b', fakeCheckout(root, 'b', 'https://github.com/owner/resolved-b'))
	addSessionIn(harness, 'res-c', fakeCheckout(root, 'c', 'git@gitlab.example.com:team/elsewhere.git'))
	const gh = async (args: readonly string[]): Promise<string> => {
		const isList = args.some((arg) => arg.includes('pullRequests('))
		return readFileSync(join(root, isList ? 'list.json' : 'detail.json'), 'utf8')
	}
	await syncAll(harness.options)

	const resolved = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	assert.deepEqual(resolved.repos.map((entry) => entry.repo), ['owner/resolved-a', 'owner/resolved-b'])
	const one = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh, repos: ['owner/resolved-b'] })
	assert.deepEqual(one.repos.map((entry) => entry.repo), ['owner/resolved-b'])
	await assert.rejects(syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh, repos: ['owner/not-a-session-repo'] }), GithubConfigError)

	writeFileSync(join(harness.home, 'config.json'), JSON.stringify({ github: { repos: ['owner/pinned'] } }))
	const pinned = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	assert.deepEqual(pinned.repos.map((entry) => entry.repo), ['owner/pinned'])
	await assert.rejects(syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh, repos: ['owner/resolved-a'] }), GithubConfigError)
})

test('a resolved repo that gh cannot read is reported and skipped, while a pinned repo that fails stops the sync', async () => {
	const harness = createHarness([])
	const root = rootOf(harness)
	addSessionIn(harness, 'res-a', fakeCheckout(root, 'a', 'git@github.com:owner/no-access.git'))
	addSessionIn(harness, 'res-b', fakeCheckout(root, 'b', 'git@github.com:owner/fine.git'))
	const gh = async (args: readonly string[]): Promise<string> => {
		if (args.some((arg) => arg.includes('no-access'))) throw new Error('gh: Could not resolve to a Repository')
		const isList = args.some((arg) => arg.includes('pullRequests('))
		return readFileSync(join(root, isList ? 'list.json' : 'detail.json'), 'utf8')
	}
	await syncAll(harness.options)
	const result = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })
	assert.equal(result.repos.length, 2)
	assert.match(result.repos.find((entry) => entry.repo === 'owner/no-access')!.error ?? '', /Could not resolve/)
	assert.equal(result.repos.find((entry) => entry.repo === 'owner/fine')!.error, undefined)

	writeFileSync(join(harness.home, 'config.json'), JSON.stringify({ github: { repos: ['owner/no-access'] } }))
	await assert.rejects(syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh }), /Could not resolve/)
})

test('sync --github with no session repo and no config exits 2 without a gh call', async () => {
	const harness = createHarness([])
	const result = await capture(['sync', '--github'], harness)
	assert.equal(result.code, 2)
	assert.match(result.stderr, /github\.com remote/)
	assert.equal(existsSync(harness.callLog), false)
})

test('a requested repo matches the discovered one without regard to case, and a foreign GH_HOST stops discovery', async () => {
	const harness = createHarness([])
	const root = rootOf(harness)
	addSessionIn(harness, 'res-a', fakeCheckout(root, 'a', 'git@github.com:Owner/Mixed-Case.git'))
	const gh = async (args: readonly string[]): Promise<string> => {
		const isList = args.some((arg) => arg.includes('pullRequests('))
		return readFileSync(join(root, isList ? 'list.json' : 'detail.json'), 'utf8')
	}
	await syncAll(harness.options)
	const result = await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh, repos: ['owner/mixed-case'] })
	assert.deepEqual(result.repos.map((entry) => entry.repo), ['Owner/Mixed-Case'])

	const previous = process.env.GH_HOST
	process.env.GH_HOST = 'ghe.example.com'
	try {
		await assert.rejects(syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh }), /GH_HOST is ghe\.example\.com/)
		writeFileSync(join(harness.home, 'config.json'), JSON.stringify({ github: { repos: ['owner/pinned'] } }))
		assert.deepEqual((await syncGithub({ ledgerHome: harness.home, sinceMs: 0, gh })).repos.map((entry) => entry.repo), ['owner/pinned'])
	} finally {
		if (previous === undefined) delete process.env.GH_HOST
		else process.env.GH_HOST = previous
	}
})
