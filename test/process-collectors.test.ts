import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test } from 'node:test'
import {
	bashFacts,
	buildOrcaJoin,
	classifyPrompt,
	parseRecord,
	scanTranscript,
	specOf,
} from '../scripts/process/collect-claude.ts'
import {
	attributeWindows,
	foldSession,
	localOffsetMinutes,
	parseCall,
	parseCallOutput,
	parseLine,
	parseResetClock,
	parseSessionMeta,
	parseShellScript,
	parseTokenCount,
	parseUsage,
	parseUserText,
	resolveClock,
	shellScriptOf,
} from '../scripts/process/collect-codex.ts'
import { buildSession, parseStep, readQuotaEvents } from '../scripts/process/collect-gemini.ts'
import { buildSeries, holdMinutesAtOrAbove, parseHistory, steepestClimbs } from '../scripts/process/collect-windows.ts'
import {
	buildPrFact,
	classifyBotResult,
	classifyComment,
	codeRabbitWaitMin,
	dist,
	formatSummaries,
	pushesOf,
	pushReports,
	parseRateLimitWaitSec,
	quantile,
	rateLimitNotices,
	readyAt,
	readyToMergeMin,
	retryDelayMs,
	reviewRounds,
	summarizeRepo,
	type RawPr,
} from '../scripts/process/collect-github.ts'
import {
	buildItem,
	endpointKind,
	itemTouchesWindow,
	mapItemEvents,
	orcaJson,
	parseOrcaTime,
	periodMsInWindow,
	readAutomations,
	showItem,
	statusPeriods,
	windowedWaits,
} from '../scripts/process/collect-orca.ts'
import {
	buildCells,
	buildReport,
	buildViews,
	computeByModel,
	computeCache,
	computeCodexKinds,
	computeConcurrency,
	computeDegradation,
	computeSessionBreakdown,
	computeSkills,
	computeStandardization,
	computeSubagents,
	coverageNotes,
	parallelism,
	renderSummary,
	scanRetries,
	type Files,
	type Range,
	type RetryTally,
	type SubagentThread,
	usdPerMPrompt,
} from '../scripts/process/report-sessions.ts'
import { planRun } from '../scripts/process/run.ts'
import {
	argValue,
	coverageNote,
	DEFAULT_REPORT_SINCE,
	isMainModule,
	parseOrcaRepos,
	parseSince,
	readProcessFile,
	resolveProcessHome,
	resolveProject,
	writeProcessFile,
} from '../scripts/process/shared.ts'
import type {
	DispatchFact,
	ItemEvent,
	ItemFact,
	OrcaFile,
	OrcaMessage,
	PrCheck,
	PrComment,
	PrCommit,
	PrFact,
	PrReview,
	RequestPoint,
	SessionFact,
	SessionsFile,
	ThreadFact,
	TokenTotals,
	ToolCall,
} from '../scripts/process/types.ts'

const SENTINEL = 'SENTINEL-PRIVATE'
const MIN = 60_000
const HOUR = 3_600_000
const T0 = Date.UTC(2026, 10, 25, 12, 0, 0)

function close(actual: number | null, expected: number, message?: string): void {
	assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, message ?? `${actual} is not ${expected}`)
}

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-process-test-'))
	return fn(dir).finally(() => {
		rmSync(dir, { recursive: true, force: true })
	})
}

describe('shared', () => {
	test('parseSince reads relative spans back from now', () => {
		const now = Date.UTC(2026, 10, 25, 12, 0, 0)
		assert.equal(parseSince('36h', now), now - 36 * HOUR)
		assert.equal(parseSince('7d', now), now - 7 * 24 * HOUR)
		assert.equal(parseSince('2w', now), now - 14 * 24 * HOUR)
	})

	test('parseSince defaults to seven days, maps all to zero, and accepts an ISO date', () => {
		const now = Date.UTC(2026, 10, 25, 12, 0, 0)
		assert.equal(parseSince(undefined, now), now - 7 * 24 * HOUR)
		assert.equal(parseSince('', now), now - 7 * 24 * HOUR)
		assert.equal(parseSince('all', now), 0)
		assert.equal(parseSince('2026-11-01', now), Date.UTC(2026, 10, 1))
		assert.equal(parseSince('2026-11-01T10:00:00Z', now), Date.UTC(2026, 10, 1, 10))
	})

	test('parseSince throws on a value it cannot read', () => {
		assert.throws(() => parseSince('soon'), Error)
		assert.throws(() => parseSince('7 days'), Error)
	})

	test('argValue returns the token after a flag and undefined when the flag is absent', () => {
		assert.equal(argValue(['--since', '3d', '--summary'], '--since'), '3d')
		assert.equal(argValue(['--summary'], '--since'), undefined)
	})

	test('argValue throws when a flag is present without an operand or followed by another flag', () => {
		assert.throws(() => argValue(['--summary', '--since'], '--since'), /--since needs a value/)
		assert.throws(() => argValue(['--since', '--until', '1d'], '--since'), /--since needs a value/)
		assert.equal(argValue(['--since', '--until', '1d'], '--until'), '1d')
	})

	test('isMainModule is true only for the script Node was started with, also through a symlink', async () => {
		await withTempDir(async (dir) => {
			const script = join(dir, 'entry.ts')
			const other = join(dir, 'other.ts')
			const link = join(dir, 'link.ts')
			writeFileSync(script, '')
			writeFileSync(other, '')
			symlinkSync(script, link)
			const url = pathToFileURL(script).href
			assert.equal(isMainModule(url, script), true)
			assert.equal(isMainModule(url, link), true)
			assert.equal(isMainModule(url, other), false)
			assert.equal(isMainModule(url, undefined), false)
			assert.equal(isMainModule(pathToFileURL(join(dir, 'missing.ts')).href, script), false)
		})
	})

	test('coverageNote warns only when the file starts after the requested start', () => {
		const requested = Date.UTC(2026, 10, 1)
		assert.equal(coverageNote('orca.json', requested, requested), null)
		assert.equal(coverageNote('orca.json', requested - HOUR, requested), null)
		const note = coverageNote('orca.json', requested + HOUR, requested)
		assert.ok(note?.startsWith('orca.json was collected from 2026-11-01T01:00:00.000Z'))
		assert.ok(note?.includes('2026-11-01T00:00:00.000Z'))
	})

	test('parseOrcaRepos skips null and non-object rows without dropping the valid ones', () => {
		const stdout = JSON.stringify({ result: { repos: [{ displayName: 'widgets', path: '/w' }, null, 7, [], { displayName: 'gadgets', path: '/g' }] } })
		assert.deepEqual(parseOrcaRepos(stdout), [
			{ name: 'widgets', path: '/w' },
			{ name: 'gadgets', path: '/g' },
		])
		assert.deepEqual(parseOrcaRepos('null'), [])
		assert.deepEqual(parseOrcaRepos(JSON.stringify({ result: { repos: 'nope' } })), [])
	})

	async function withProcessHome<T>(fn: (dir: string) => Promise<T>): Promise<T> {
		return withTempDir(async (dir) => {
			const previous = process.env.AGENT_LEDGER_PROCESS_HOME
			process.env.AGENT_LEDGER_PROCESS_HOME = dir
			try {
				return await fn(dir)
			} finally {
				if (previous === undefined) delete process.env.AGENT_LEDGER_PROCESS_HOME
				else process.env.AGENT_LEDGER_PROCESS_HOME = previous
			}
		})
	}

	test('writeProcessFile and readProcessFile round-trip a value and read a missing file as null', async () => {
		await withProcessHome(async (dir) => {
			assert.equal(await readProcessFile('x.json'), null)
			assert.equal(await writeProcessFile('x.json', { a: 1 }), join(dir, 'x.json'))
			assert.deepEqual(await readProcessFile('x.json'), { a: 1 })
			const { readdir } = await import('node:fs/promises')
			assert.deepEqual(await readdir(dir), ['x.json'])
		})
	})

	test('writeProcessFile stages each call in its own file and removes it when the rename fails', async () => {
		await withProcessHome(async (dir) => {
			// A directory in place of the target makes the rename fail after the staging file is written.
			mkdirSync(join(dir, 'blocked.json'))
			await assert.rejects(writeProcessFile('blocked.json', { a: 1 }), Error)
			const { readdir } = await import('node:fs/promises')
			assert.deepEqual(await readdir(dir), ['blocked.json'])
			await Promise.all([writeProcessFile('same.json', { n: 1 }), writeProcessFile('same.json', { n: 2 })])
			assert.deepEqual(await readdir(dir), ['blocked.json', 'same.json'])
		})
	})

	test('readProcessFile names the file and the keys it lacks when a required top-level key is missing or null', async () => {
		await withProcessHome(async (dir) => {
			writeFileSync(join(dir, 'part.json'), JSON.stringify({ items: [], messages: null }))
			await assert.rejects(readProcessFile('part.json', ['items', 'dispatches', 'messages']), /part\.json lacks dispatches, messages/)
			assert.deepEqual(await readProcessFile('part.json', ['items']), { items: [], messages: null })
			assert.deepEqual(await readProcessFile('part.json'), { items: [], messages: null })
		})
	})

	test('planRun resolves relative ranges once and gives the collectors the earlier of the look-back and the report start', () => {
		const now = Date.UTC(2026, 10, 25, 12, 0, 0)
		const day = 24 * HOUR
		const iso = (ms: number): string => new Date(ms).toISOString()
		assert.deepEqual(planRun(['--since', '30d', '--until', '1h'], now), {
			collectSince: iso(now - 30 * day),
			reportArgs: ['--summary', '--since', iso(now - 30 * day), '--until', iso(now - HOUR)],
			endsAtCollection: false,
		})
		assert.deepEqual(planRun(['--since', '2d', '--collect-since', '5d'], now), {
			collectSince: iso(now - 5 * day),
			reportArgs: ['--summary', '--since', iso(now - 2 * day)],
			endsAtCollection: true,
		})
		assert.equal(planRun([], now).collectSince, iso(now - 14 * day))
	})

	test('planRun passes the default report start explicitly and never collects later than it', () => {
		const now = Date.UTC(2026, 10, 25, 12, 0, 0)
		const defaultStart = new Date(DEFAULT_REPORT_SINCE).toISOString()
		const plan = planRun(['--collect-since', '1h'], now)
		assert.deepEqual(plan.reportArgs, ['--summary', '--since', defaultStart])
		assert.equal(plan.collectSince, defaultStart)
		assert.equal(planRun(['--since', '1h', '--collect-since', '3h'], now).collectSince, new Date(now - 3 * HOUR).toISOString())
	})

	test('planRun passes no --until with --no-collect unless one is given, and collects nothing', () => {
		const now = Date.UTC(2026, 10, 25, 12, 0, 0)
		assert.deepEqual(planRun(['--no-collect', '--since', '3d'], now), {
			collectSince: null,
			reportArgs: ['--summary', '--since', new Date(now - 72 * HOUR).toISOString()],
			endsAtCollection: false,
		})
		assert.deepEqual(planRun(['--no-collect', '--until', '2026-11-25T10:00:00Z'], now).reportArgs, [
			'--summary',
			'--since',
			new Date(DEFAULT_REPORT_SINCE).toISOString(),
			'--until',
			'2026-11-25T10:00:00.000Z',
		])
	})

	test('readProcessFile names the file when it is not valid JSON or not an object', async () => {
		await withProcessHome(async (dir) => {
			writeFileSync(join(dir, 'bad.json'), '{oops')
			writeFileSync(join(dir, 'list.json'), '[]')
			writeFileSync(join(dir, 'null.json'), 'null')
			await assert.rejects(readProcessFile('bad.json'), /bad\.json is not valid JSON/)
			await assert.rejects(readProcessFile('list.json'), /list\.json does not hold a JSON object/)
			await assert.rejects(readProcessFile('null.json'), /null\.json does not hold a JSON object/)
		})
	})

	test('resolveProject names the repo and worktree of an Orca workspace path, at any depth', () => {
		assert.deepEqual(resolveProject('/home/dev/orca/workspaces/widgets/fix-1', []), { project: 'widgets', worktree: 'fix-1' })
		assert.deepEqual(resolveProject('/home/dev/orca/workspaces/widgets/fix-1/src/deep', []), { project: 'widgets', worktree: 'fix-1' })
		assert.deepEqual(resolveProject('/home/dev/orca/workspaces/widgets', []), { project: 'widgets', worktree: null })
	})

	test('resolveProject names a bot home as bot:<name> with no worktree', () => {
		assert.deepEqual(resolveProject('/home/dev/.orca/bots/helper/chat', []), { project: 'bot:helper', worktree: null })
	})

	test('resolveProject decodes a Claude scratchpad slug into the workspace it encodes', () => {
		const repos = [
			{ name: 'widgets', path: '/home/dev/code/widgets' },
			{ name: 'widgets-api', path: '/home/dev/code/widgets-api' },
		]
		const slug = (rest: string) => `/private/tmp/claude-501/-home-dev-orca-workspaces-${rest}/abc123/scratchpad`
		assert.deepEqual(resolveProject(slug('widgets-fix-1'), repos), { project: 'widgets', worktree: 'fix-1' })
		assert.deepEqual(resolveProject(slug('widgets-api-fix-2'), repos), { project: 'widgets-api', worktree: 'fix-2' })
		assert.deepEqual(resolveProject(slug('widgets'), repos), { project: 'widgets', worktree: null })
	})

	test('resolveProject falls back to the directory name when a scratchpad slug names no known repo', () => {
		const cwd = '/tmp/claude-501/-home-dev-orca-workspaces-gizmos-x/abc123/scratchpad'
		assert.deepEqual(resolveProject(cwd, [{ name: 'widgets', path: '/home/dev/code/widgets' }]), { project: 'other', worktree: 'scratchpad' })
	})

	test('resolveProject maps a main checkout to its repo and prefers the longest matching path', () => {
		const repos = [
			{ name: 'widgets', path: '/home/dev/code/widgets' },
			{ name: 'widgets-extra', path: '/home/dev/code/widgets-extra' },
			{ name: 'nested', path: '/home/dev/code/widgets/packages/nested' },
		]
		assert.deepEqual(resolveProject('/home/dev/code/widgets', repos), { project: 'widgets', worktree: null })
		assert.deepEqual(resolveProject('/home/dev/code/widgets/src', repos), { project: 'widgets', worktree: null })
		assert.deepEqual(resolveProject('/home/dev/code/widgets-extra/lib', repos), { project: 'widgets-extra', worktree: null })
		assert.deepEqual(resolveProject('/home/dev/code/widgets/packages/nested/x', repos), { project: 'nested', worktree: null })
	})

	test('resolveProject treats an unknown path as other and a missing cwd as other with no worktree', () => {
		assert.deepEqual(resolveProject('/home/dev/notes/todo', []), { project: 'other', worktree: 'todo' })
		assert.deepEqual(resolveProject(null, []), { project: 'other', worktree: null })
		assert.deepEqual(resolveProject('', []), { project: 'other', worktree: null })
	})

	test('parseOrcaRepos keeps repos that have a string name and path and ignores the rest', () => {
		const stdout = JSON.stringify({
			result: {
				repos: [
					{ displayName: 'widgets', path: '/home/dev/code/widgets' },
					{ displayName: 5, path: '/home/dev/code/five' },
					{ displayName: 'nopath' },
				],
			},
		})
		assert.deepEqual(parseOrcaRepos(stdout), [{ name: 'widgets', path: '/home/dev/code/widgets' }])
		assert.deepEqual(parseOrcaRepos('{}'), [])
		assert.throws(() => parseOrcaRepos('not json'), Error)
	})

	test('resolveProcessHome lets AGENT_LEDGER_PROCESS_HOME win, then AGENT_LEDGER_HOME, then the default', () => {
		assert.equal(resolveProcessHome({ AGENT_LEDGER_PROCESS_HOME: '/data/proc', AGENT_LEDGER_HOME: '/data/ledger' }), '/data/proc')
		assert.equal(resolveProcessHome({ AGENT_LEDGER_HOME: '/data/ledger' }), join('/data/ledger', 'process'))
		assert.equal(resolveProcessHome({}), join(homedir(), '.agent-ledger', 'process'))
		assert.equal(resolveProcessHome({ AGENT_LEDGER_PROCESS_HOME: '', AGENT_LEDGER_HOME: '' }), join(homedir(), '.agent-ledger', 'process'))
	})
})

describe('collect-github', () => {
	const RATE_LIMIT_BODY =
		'> ## Rate limit exceeded\n> Please wait **1 hour, 2 minutes and 30 seconds** before requesting another review.'

	test('classifyComment names each kind of bot notice and the owner command', () => {
		const cases: [string, string, boolean][] = [
			['rate_limited', RATE_LIMIT_BODY, true],
			['review_failed', '> ## Review failed\n> The head changed.', true],
			['review_failed', "> CodeRabbit couldn't post its review summary", true],
			['review_skipped', '> ## Review skipped\n> Something unexpected.', true],
			['review_in_progress', '> ## Currently processing new changes in this Pull Request', true],
			['review_in_progress', '> # Review in progress', true],
			['verify', '<!-- coderabbit-qa-agent -->\nresult', true],
			['bot_reply', '<!-- coderabbit-ai-generated:v1 -->\n<!-- This is an auto-generated reply by CodeRabbit -->\nanswer', true],
			['review_summary', '<!-- coderabbit-ai-generated:v1 -->\n<!-- walkthrough_start -->\nwalkthrough', true],
			['command', '@coderabbitai review', false],
			['other', 'Looks good to me', false],
			['other', 'Ordinary note from a bot', true],
		]
		for (const [kind, body, isBot] of cases) {
			assert.equal(classifyComment(body, isBot).kind, kind, `${kind}: ${body.slice(0, 40)}`)
		}
	})

	test('classifyComment only applies the rules of the author side', () => {
		assert.equal(classifyComment('@coderabbitai review', true).kind, 'other')
		assert.equal(classifyComment(RATE_LIMIT_BODY, false).kind, 'other')
		assert.equal(classifyComment('<!-- coderabbit-ai-generated:v1 -->\nwalkthrough', false).kind, 'other')
	})

	test('classifyComment reads the skip reason from the banner', () => {
		const reasons: [string, string][] = [
			['> ## Reviews paused\n> Active development detected.', 'paused'],
			['> ## Review skipped\n> Draft detected.', 'draft'],
			['> ## Review skipped\n> No reviewable changes in this push.', 'no_reviewable_changes'],
			['> ## Review skipped\n> Auto reviews are disabled on this repository.', 'disabled'],
			['> ## Review skipped\n> Something unexpected.', 'other'],
		]
		for (const [body, reason] of reasons) {
			assert.deepEqual(classifyComment(body, true), { kind: 'review_skipped', reason }, reason)
		}
	})

	test('classifyComment lets a banner above a walkthrough win over the summary', () => {
		const body = '<!-- coderabbit-ai-generated:v1 -->\n' + RATE_LIMIT_BODY
		assert.equal(classifyComment(body, true).kind, 'rate_limited')
	})

	test('classifyComment carries the rate-limit wait in seconds', () => {
		assert.deepEqual(classifyComment(RATE_LIMIT_BODY, true), { kind: 'rate_limited', rateLimitWaitSec: 3750 })
		assert.deepEqual(classifyComment('> ## Rate limit exceeded\n> Try later.', true), { kind: 'rate_limited' })
	})

	test('parseRateLimitWaitSec sums hours, minutes and seconds and returns undefined without a wait', () => {
		assert.equal(parseRateLimitWaitSec('Please wait **1 hour, 2 minutes and 30 seconds** before requesting'), 3750)
		assert.equal(parseRateLimitWaitSec('Please wait 45 seconds before the next review'), 45)
		assert.equal(parseRateLimitWaitSec('wait **2 hours** before'), 7200)
		assert.equal(parseRateLimitWaitSec('wait **a while** before'), undefined)
		assert.equal(parseRateLimitWaitSec('nothing to see'), undefined)
	})

	test('quantile interpolates between ranks and returns null for no values', () => {
		assert.equal(quantile([], 0.5), null)
		assert.equal(quantile([10], 0.9), 10)
		assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5)
		close(quantile([1, 2, 3, 4], 0.9), 3.7)
		assert.equal(quantile([1, 2, 3], 0), 1)
		assert.equal(quantile([1, 2, 3], 1), 3)
	})

	test('dist sorts its input and reports count, median, p90 and max', () => {
		const result = dist([4, 1, 3, 2])
		assert.equal(result.n, 4)
		assert.equal(result.median, 2.5)
		assert.equal(result.max, 4)
		close(result.p90, 3.7)
		assert.deepEqual(dist([]), { n: 0, median: null, p90: null, max: null })
	})

	function commit(sha: string, pushedAt: number): PrCommit {
		return { sha, authoredAt: pushedAt, committedAt: pushedAt, pushedAt }
	}

	function pr(over: Partial<PrFact> = {}): PrFact {
		return {
			repo: 'acme/widgets',
			number: 1,
			branch: 'topic',
			baseBranch: 'main',
			state: 'open',
			createdAt: T0,
			mergedAt: null,
			closedAt: null,
			mergedBy: null,
			additions: 1,
			deletions: 0,
			changedFiles: 1,
			commits: [],
			checks: [],
			reviews: [],
			comments: [],
			reviewThreads: { total: 0, resolved: 0 },
			forcePushes: [],
			...over,
		}
	}

	function botCheck(headSha: string, over: Partial<PrCheck> = {}): PrCheck {
		return { name: 'CodeRabbit', headSha, startedAt: null, completedAt: null, conclusion: null, isReviewBot: true, app: 'coderabbitai', ...over }
	}

	function ciCheck(headSha: string, over: Partial<PrCheck> = {}): PrCheck {
		return { name: 'test', headSha, startedAt: null, completedAt: null, conclusion: 'SUCCESS', isReviewBot: false, app: 'github-actions', ...over }
	}

	function botReview(commitSha: string | null, submittedAt: number): PrReview {
		return { author: 'coderabbitai', isBot: true, state: 'COMMENTED', submittedAt, commitSha, inlineComments: 0 }
	}

	function botComment(kind: string, at: number, over: Partial<PrComment> = {}): PrComment {
		return { author: 'coderabbitai', isBot: true, at, kind, chars: 10, ...over }
	}

	test('pushesOf groups commits that share a push time and orders pushes by time', () => {
		const pushes = pushesOf(pr({ commits: [commit('c3', T0 + 10 * MIN), commit('c1', T0), commit('c2', T0)] }))
		assert.deepEqual(
			pushes.map((push) => ({ headSha: push.headSha, shas: push.shas })),
			[
				{ headSha: 'c2', shas: ['c1', 'c2'] },
				{ headSha: 'c3', shas: ['c3'] },
			],
		)
	})

	test('pushReports marks a push that got a bot review as reviewed with its latency in minutes', () => {
		const reports = pushReports(pr({ commits: [commit('c1', T0)], reviews: [botReview('c1', T0 + 5 * MIN)] }))
		assert.equal(reports.length, 1)
		assert.equal(reports[0].outcome, 'reviewed')
		assert.equal(reports[0].latencyMin, 5)
	})

	test('pushReports counts a successful bot check as a result when the bot posts no review', () => {
		const reports = pushReports(
			pr({ commits: [commit('c1', T0)], checks: [botCheck('c1', { conclusion: 'SUCCESS', completedAt: T0 + 4 * MIN })] }),
		)
		assert.equal(reports[0].outcome, 'reviewed')
		assert.equal(reports[0].latencyMin, 4)
	})

	test('pushReports marks a push replaced by a newer push as superseded', () => {
		const reports = pushReports(
			pr({
				commits: [commit('c1', T0), commit('c2', T0 + 10 * MIN)],
				checks: [
					botCheck('c1', { conclusion: 'CANCELLED', completedAt: T0 + 10 * MIN }),
					botCheck('c2', { conclusion: 'SUCCESS', completedAt: T0 + 14 * MIN }),
				],
			}),
		)
		assert.deepEqual(
			reports.map((report) => [report.outcome, report.latencyMin]),
			[
				['superseded', null],
				['reviewed', 4],
			],
		)
	})

	test('pushReports calls a push superseded when a newer push exists even with no check evidence', () => {
		const reports = pushReports(
			pr({
				commits: [commit('c1', T0), commit('c2', T0 + 10 * MIN)],
				reviews: [botReview('c2', T0 + 12 * MIN)],
			}),
		)
		assert.deepEqual(reports.map((report) => report.outcome), ['superseded', 'reviewed'])
	})

	test('pushReports marks a skipped push by its check, and a skip check outranks a later push', () => {
		const reports = pushReports(
			pr({
				commits: [commit('c1', T0), commit('c2', T0 + 10 * MIN)],
				checks: [botCheck('c1', { conclusion: 'SKIPPED', completedAt: T0 + MIN }), botCheck('c2', { conclusion: 'SUCCESS', completedAt: T0 + 12 * MIN })],
			}),
		)
		assert.deepEqual(reports.map((report) => report.outcome), ['skipped', 'reviewed'])
	})

	test('pushReports marks a skipped push by a paused notice but not for a push the notice predates', () => {
		const reports = pushReports(
			pr({
				commits: [commit('c1', T0), commit('c2', T0 + 30 * MIN), commit('c3', T0 + 60 * MIN)],
				comments: [botComment('review_skipped', T0 + MIN, { reason: 'paused' })],
				checks: [botCheck('c2', { conclusion: 'SUCCESS', completedAt: T0 + 33 * MIN })],
			}),
		)
		assert.deepEqual(reports.map((report) => report.outcome), ['skipped', 'reviewed', 'none'])
	})

	test('pushReports marks a rate-limited push from its check or from a notice', () => {
		const byCheck = pushReports(
			pr({ commits: [commit('c1', T0)], checks: [botCheck('c1', { conclusion: 'FAILURE', completedAt: T0 + MIN, rateLimitWaitSec: 600 })] }),
		)
		assert.equal(byCheck[0].outcome, 'rate_limited')
		const byNotice = pushReports(
			pr({ commits: [commit('c1', T0)], comments: [botComment('rate_limited', T0 + MIN, { rateLimitWaitSec: 600 })] }),
		)
		assert.equal(byNotice[0].outcome, 'rate_limited')
	})

	test('pushReports marks the final push closed_first when the PR closed during a cancelled review', () => {
		const reports = pushReports(
			pr({
				state: 'closed',
				closedAt: T0 + 7 * MIN,
				commits: [commit('c1', T0)],
				checks: [botCheck('c1', { conclusion: 'CANCELLED', completedAt: T0 + 7 * MIN })],
			}),
		)
		assert.equal(reports[0].outcome, 'closed_first')
	})

	test('pushReports marks an unfinished bot check as running', () => {
		const reports = pushReports(pr({ commits: [commit('c1', T0)], checks: [botCheck('c1', { conclusion: null, completedAt: null })] }))
		assert.equal(reports[0].outcome, 'running')
	})

	test('pushReports reports no_bot for every push of a PR the bot never touched', () => {
		const reports = pushReports(pr({ commits: [commit('c1', T0), commit('c2', T0 + MIN)], checks: [ciCheck('c1')] }))
		assert.deepEqual(reports.map((report) => report.outcome), ['no_bot', 'no_bot'])
		assert.equal(codeRabbitWaitMin(pr({ commits: [commit('c1', T0)] })), 0)
	})

	test('pushReports reports none when the bot left a trace on the PR but nothing on this push', () => {
		const reports = pushReports(pr({ commits: [commit('c1', T0)], comments: [botComment('other', T0 + MIN)] }))
		assert.equal(reports[0].outcome, 'none')
	})

	test('codeRabbitWaitMin sums the latency of the pushes that were reviewed', () => {
		const wait = codeRabbitWaitMin(
			pr({
				commits: [commit('c1', T0), commit('c2', T0 + 30 * MIN)],
				reviews: [botReview('c1', T0 + 3 * MIN), botReview('c2', T0 + 37 * MIN)],
			}),
		)
		assert.equal(wait, 10)
	})

	test('rateLimitNotices counts bot rate-limit comments and totals their named wait in minutes', () => {
		const result = rateLimitNotices(
			pr({
				comments: [
					botComment('rate_limited', T0, { rateLimitWaitSec: 600 }),
					botComment('rate_limited', T0 + HOUR, { rateLimitWaitSec: 300 }),
					botComment('review_summary', T0),
				],
			}),
		)
		assert.deepEqual(result, { count: 2, waitMin: 15 })
	})

	test('reviewRounds counts pushes made after the first bot result', () => {
		const rounds = reviewRounds(
			pr({
				commits: [commit('c1', T0), commit('c2', T0 + 10 * MIN), commit('c3', T0 + 20 * MIN)],
				reviews: [botReview('c1', T0 + 5 * MIN), botReview('c3', T0 + 25 * MIN)],
			}),
		)
		assert.equal(rounds, 2)
		assert.equal(reviewRounds(pr({ commits: [commit('c1', T0)], reviews: [botReview('c1', T0 + MIN)] })), 0)
	})

	test('reviewRounds is null when the bot never produced a result', () => {
		assert.equal(reviewRounds(pr({ commits: [commit('c1', T0)] })), null)
	})

	test('readyAt takes the latest check completion or bot review on the final head', () => {
		const merged = pr({
			commits: [commit('c1', T0), commit('c2', T0 + 10 * MIN)],
			checks: [ciCheck('c1', { completedAt: T0 + 90 * MIN }), ciCheck('c2', { completedAt: T0 + 30 * MIN })],
			reviews: [botReview('c2', T0 + 20 * MIN)],
		})
		assert.equal(readyAt(merged), T0 + 30 * MIN)
		assert.equal(readyAt(pr()), null)
	})

	test('readyToMergeMin is the minutes between ready and merge', () => {
		const merged = pr({
			state: 'merged',
			mergedAt: T0 + 40 * MIN,
			commits: [commit('c1', T0)],
			checks: [ciCheck('c1', { completedAt: T0 + 30 * MIN })],
			reviews: [botReview('c1', T0 + 20 * MIN)],
		})
		assert.equal(readyToMergeMin(merged), 10)
		assert.equal(readyToMergeMin(pr({ commits: [commit('c1', T0)], checks: [ciCheck('c1', { completedAt: T0 + MIN })] })), null)
	})

	test('readyToMergeMin ignores checks that finished after the PR merged', () => {
		const mergedEarly = pr({
			state: 'merged',
			mergedAt: T0 + 25 * MIN,
			commits: [commit('c1', T0)],
			checks: [ciCheck('c1', { completedAt: T0 + 30 * MIN })],
			reviews: [botReview('c1', T0 + 20 * MIN)],
		})
		assert.equal(readyAt(mergedEarly), T0 + 20 * MIN)
		assert.equal(readyToMergeMin(mergedEarly), 5)
	})

	test('readyToMergeMin is null when nothing finished before the merge', () => {
		const mergedFirst = pr({
			state: 'merged',
			mergedAt: T0 + 5 * MIN,
			commits: [commit('c1', T0)],
			checks: [ciCheck('c1', { completedAt: T0 + 30 * MIN })],
		})
		assert.equal(readyAt(mergedFirst), null)
		assert.equal(readyToMergeMin(mergedFirst), null)
	})

	test('summarizeRepo counts PR states, CI runs and failures, and ready-to-merge waits', () => {
		const merged = pr({
			number: 1,
			state: 'merged',
			createdAt: T0,
			mergedAt: T0 + 3 * HOUR,
			commits: [commit('c1', T0)],
			checks: [
				ciCheck('c1', { startedAt: T0, completedAt: T0 + 4 * MIN }),
				ciCheck('c1', { name: 'lint', startedAt: T0, completedAt: T0 + 6 * MIN, conclusion: 'FAILURE' }),
				ciCheck('c1', { name: 'optional', startedAt: T0, completedAt: T0 + MIN, conclusion: 'SKIPPED' }),
			],
		})
		const open = pr({ number: 2, commits: [commit('d1', T0)] })
		const summary = summarizeRepo('widgets', [merged, open])
		assert.deepEqual(summary.prs, { total: 2, merged: 1, open: 1, closed: 0 })
		assert.equal(summary.createdToMergedHours.median, 3)
		assert.equal(summary.ci.runs, 2)
		assert.equal(summary.ci.failed, 1)
		assert.equal(summary.ci.minutes.median, 5)
		assert.equal(summary.codeRabbit.prsWithout, 2)
		const text = formatSummaries([summary])
		assert.match(text, /PRs total \/ merged \/ open\s+2 \/ 1 \/ 1/)
	})

	function rawPr(over: Partial<RawPr> = {}): RawPr {
		return {
			number: 7,
			headRefName: 'topic',
			baseRefName: 'main',
			state: 'MERGED',
			createdAt: new Date(T0).toISOString(),
			mergedAt: new Date(T0 + HOUR).toISOString(),
			closedAt: new Date(T0 + HOUR).toISOString(),
			mergedBy: { login: 'maintainer' },
			additions: 5,
			deletions: 2,
			changedFiles: 1,
			commits: [],
			reviews: [],
			comments: [],
			reviewThreads: [],
			forcePushes: [],
			...over,
		}
	}

	function rawCommit(oid: string, committedAt: number, suiteAt: number | null, runs: Record<string, unknown>[] = []) {
		const page = <T>(nodes: T[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes })
		return {
			commit: {
				oid,
				authoredDate: new Date(committedAt).toISOString(),
				committedDate: new Date(committedAt).toISOString(),
				checkSuites: page(
					suiteAt === null
						? []
						: [{ createdAt: new Date(suiteAt).toISOString(), app: { slug: 'github-actions' }, checkRuns: page(runs as never[]) }],
				),
				status: null,
			},
		}
	}

	test('buildPrFact resolves push time from a force push, then a check suite, then the next commit, then the committer date', () => {
		const fact = buildPrFact(
			'acme/widgets',
			rawPr({
				commits: [
					rawCommit('a1', T0, null),
					rawCommit('a2', T0 + MIN, T0 + 5 * MIN),
					rawCommit('a3', T0 + 20 * MIN, null),
					rawCommit('a4', T0 + 30 * MIN, T0 + 31 * MIN),
				],
				forcePushes: [{ createdAt: new Date(T0 + 45 * MIN).toISOString(), afterCommit: { oid: 'a4' } }],
			}),
		)
		assert.deepEqual(
			fact.commits.map((c) => [c.sha, c.pushedSource, c.pushedAt]),
			[
				['a1', 'same_push', T0 + 5 * MIN],
				['a2', 'check_suite', T0 + 5 * MIN],
				['a3', 'same_push', T0 + 45 * MIN],
				['a4', 'force_push', T0 + 45 * MIN],
			],
		)
		assert.equal(fact.state, 'merged')
		assert.equal(fact.mergedBy, 'maintainer')
		assert.deepEqual(fact.forcePushes, [T0 + 45 * MIN])
	})

	test('buildPrFact flags review-bot checks and classifies issue comments by author side', () => {
		const run = { name: 'CodeRabbit', title: 'Finished', summary: 'Result: Skipped - Review paused\nmore', startedAt: null, completedAt: new Date(T0).toISOString(), conclusion: 'SKIPPED' }
		const botCommit = rawCommit('a1', T0, T0, [run])
		botCommit.commit.checkSuites.nodes[0].app = { slug: 'coderabbitai' }
		const fact = buildPrFact(
			'acme/widgets',
			rawPr({
				commits: [botCommit],
				comments: [
					{ author: { login: 'coderabbitai', __typename: 'Bot' }, createdAt: new Date(T0 + 2 * MIN).toISOString(), lastEditedAt: new Date(T0 + 3 * MIN).toISOString(), body: RATE_LIMIT_BODY },
					{ author: { login: 'maintainer', __typename: 'User' }, createdAt: new Date(T0 + MIN).toISOString(), lastEditedAt: null, body: '@coderabbitai review' },
				],
				reviews: [
					{ author: { login: 'coderabbitai', __typename: 'Bot' }, state: 'COMMENTED', submittedAt: new Date(T0 + 4 * MIN).toISOString(), body: 'summary text', commit: { oid: 'a1' }, comments: { totalCount: 3 } },
					{ author: null, state: 'PENDING', submittedAt: null, body: '', commit: null, comments: { totalCount: 0 } },
				],
			}),
		)
		assert.equal(fact.checks[0].isReviewBot, true)
		assert.equal(fact.checks[0].result, 'paused')
		assert.equal('title' in fact.checks[0] || 'detail' in fact.checks[0], false)
		assert.deepEqual(
			fact.comments.map((c) => [c.kind, c.isBot, c.chars, c.editedAt ?? null]),
			[
				['command', false, '@coderabbitai review'.length, null],
				['rate_limited', true, RATE_LIMIT_BODY.length, T0 + 3 * MIN],
				['review_body', true, 'summary text'.length, null],
			],
		)
		assert.equal(fact.comments[1].rateLimitWaitSec, 3750)
		assert.equal(fact.reviews.length, 1)
		assert.equal(fact.reviews[0].inlineComments, 3)
	})

	test('buildPrFact keeps no comment, review or CI check text', () => {
		const run = { name: 'test', title: SENTINEL, summary: SENTINEL, startedAt: null, completedAt: null, conclusion: 'SUCCESS' }
		const fact = buildPrFact(
			'acme/widgets',
			rawPr({
				commits: [rawCommit('a1', T0, T0, [run])],
				comments: [
					{ author: { login: 'maintainer', __typename: 'User' }, createdAt: new Date(T0).toISOString(), lastEditedAt: null, body: SENTINEL },
					{ author: { login: 'coderabbitai', __typename: 'Bot' }, createdAt: new Date(T0).toISOString(), lastEditedAt: null, body: `<!-- coderabbit-ai-generated:v1 -->\n${SENTINEL}` },
				],
				reviews: [
					{ author: { login: 'maintainer', __typename: 'User' }, state: 'APPROVED', submittedAt: new Date(T0).toISOString(), body: SENTINEL, commit: { oid: 'a1' }, comments: { totalCount: 0 } },
				],
			}),
		)
		assert.equal(fact.comments.length, 3)
		assert.equal(JSON.stringify(fact).includes(SENTINEL), false)
	})

	test('buildPrFact keeps only a result class for a review-bot check, never its text', () => {
		const run = { name: 'CodeRabbit', title: SENTINEL, summary: `${SENTINEL}\nmore`, startedAt: null, completedAt: null, conclusion: 'SUCCESS' }
		const commit = rawCommit('a1', T0, T0, [run])
		commit.commit.checkSuites.nodes[0].app = { slug: 'coderabbitai' }
		const fact = buildPrFact('acme/widgets', rawPr({ commits: [commit] }))
		assert.equal(fact.checks[0].isReviewBot, true)
		assert.equal(fact.checks[0].result, 'other')
		assert.equal(JSON.stringify(fact).includes(SENTINEL), false)
	})

	test('classifyBotResult maps result text to a fixed class', () => {
		assert.equal(classifyBotResult('Finished', null), 'finished')
		assert.equal(classifyBotResult('Finished', 'Result: Skipped - Review paused'), 'paused')
		assert.equal(classifyBotResult(null, 'Result: Skipped - Draft'), 'skipped')
		assert.equal(classifyBotResult('Rate limit exceeded', null), 'rate_limited')
		assert.equal(classifyBotResult('Please wait 30 seconds before', null), 'rate_limited')
		assert.equal(classifyBotResult('anything else', null), 'other')
		assert.equal(classifyBotResult(null), 'other')
	})

	test('pushReports does not count a result that predates the push', () => {
		const restored = pr({ commits: [commit('c1', T0 + 60 * MIN)], reviews: [botReview('c1', T0 + 5 * MIN)], checks: [botCheck('c1', { conclusion: 'SUCCESS', completedAt: T0 + 6 * MIN })] })
		assert.deepEqual(pushReports(restored).map((report) => [report.outcome, report.latencyMin]), [['none', null]])
		const again = pr({ ...restored, reviews: [botReview('c1', T0 + 5 * MIN), botReview('c1', T0 + 63 * MIN)] })
		assert.deepEqual(pushReports(again).map((report) => [report.outcome, report.latencyMin]), [['reviewed', 3]])
	})

	test('pushReports lets an exact-sha skip check outrank a PR-level rate-limit notice', () => {
		const reports = pushReports(
			pr({
				commits: [commit('c1', T0)],
				checks: [botCheck('c1', { conclusion: 'SKIPPED', completedAt: T0 + MIN })],
				comments: [botComment('rate_limited', T0 + 2 * MIN)],
			}),
		)
		assert.equal(reports[0].outcome, 'skipped')
	})

	test('pushReports does not count a successful bot check whose result class is not finished', () => {
		const outcomeOf = (check: PrCheck) => pushReports(pr({ commits: [commit('c1', T0)], checks: [check] }))[0]
		const skippedStatus = outcomeOf(botCheck('c1', { conclusion: 'SUCCESS', completedAt: T0 + MIN, result: 'skipped' }))
		assert.deepEqual([skippedStatus.outcome, skippedStatus.latencyMin], ['skipped', null])
		assert.equal(outcomeOf(botCheck('c1', { conclusion: 'SUCCESS', completedAt: T0 + MIN, result: 'paused' })).outcome, 'skipped')
		assert.equal(outcomeOf(botCheck('c1', { conclusion: 'SUCCESS', completedAt: T0 + MIN, result: 'rate_limited' })).outcome, 'rate_limited')
		assert.equal(outcomeOf(botCheck('c1', { conclusion: 'SUCCESS', completedAt: T0 + MIN, result: 'finished' })).outcome, 'reviewed')
		// A check collected before `result` existed keeps counting as a review.
		assert.equal(outcomeOf(botCheck('c1', { conclusion: 'SUCCESS', completedAt: T0 + MIN })).outcome, 'reviewed')
	})

	test('pushReports ignores a bot check that finished before a restored push', () => {
		const reports = pushReports(
			pr({
				commits: [commit('c1', T0 + 60 * MIN)],
				checks: [
					botCheck('c1', { conclusion: 'SKIPPED', completedAt: T0 + MIN }),
					botCheck('c1', { conclusion: null, startedAt: T0 + 61 * MIN, completedAt: null }),
				],
			}),
		)
		assert.equal(reports[0].outcome, 'running')
	})

	test('pushReports reads a rate-limited check by its result class', () => {
		const reports = pushReports(pr({ commits: [commit('c1', T0)], checks: [botCheck('c1', { conclusion: 'FAILURE', completedAt: T0 + MIN, result: 'rate_limited' })] }))
		assert.equal(reports[0].outcome, 'rate_limited')
	})

	test('pushReports attributes a notice edited after a later push to that push only', () => {
		const reports = pushReports(
			pr({
				commits: [commit('c1', T0), commit('c2', T0 + 30 * MIN)],
				comments: [botComment('rate_limited', T0 - MIN, { editedAt: T0 + 40 * MIN })],
			}),
		)
		assert.deepEqual(reports.map((report) => report.outcome), ['superseded', 'rate_limited'])
	})

	test('buildPrFact decides review-bot checks by app slug when there is one, and by name for a status', () => {
		const lint = { name: 'CodeRabbit config lint', title: null, summary: null, startedAt: null, completedAt: new Date(T0).toISOString(), conclusion: 'SUCCESS' }
		const base = rawCommit('a1', T0, T0, [lint])
		const withStatus = {
			commit: { ...base.commit, status: { contexts: [{ context: 'CodeRabbit', state: 'SUCCESS', description: 'Review completed', createdAt: new Date(T0).toISOString() }] } },
		}
		const fact = buildPrFact('acme/widgets', rawPr({ commits: [withStatus] }))
		assert.deepEqual(fact.checks.map((check) => [check.name, check.isReviewBot, check.result ?? null]), [
			['CodeRabbit config lint', false, null],
			['CodeRabbit', true, 'finished'],
		])
	})

	test('buildPrFact tolerates null check suite and check run connections', () => {
		const base = rawCommit('a1', T0, T0)
		const noSuites = { commit: { ...base.commit, checkSuites: null } }
		const withRuns = rawCommit('a2', T0 + MIN, T0 + MIN)
		const noRuns: RawPr['commits'][number] = {
			commit: {
				...withRuns.commit,
				checkSuites: {
					pageInfo: { hasNextPage: false, endCursor: null },
					nodes: [{ createdAt: new Date(T0 + MIN).toISOString(), app: { slug: 'github-actions' }, checkRuns: null }],
				},
			},
		}
		const fact = buildPrFact('acme/widgets', rawPr({ commits: [noSuites, noRuns] }))
		assert.deepEqual(fact.commits.map((c) => [c.sha, c.pushedSource]), [
			['a1', 'same_push'],
			['a2', 'check_suite'],
		])
		assert.deepEqual(fact.checks, [])
		assert.equal(fact.incompleteChecks, undefined)
	})

	test('buildPrFact flags a PR whose check connections have a next page, and the summary counts it', () => {
		const suitesPaged = rawCommit('a1', T0, T0)
		suitesPaged.commit.checkSuites.pageInfo.hasNextPage = true
		const runsPaged = rawCommit('a2', T0 + MIN, T0 + MIN)
		runsPaged.commit.checkSuites.nodes[0].checkRuns.pageInfo.hasNextPage = true
		const complete = buildPrFact('acme/widgets', rawPr({ number: 1, commits: [rawCommit('b1', T0, T0)] }))
		const first = buildPrFact('acme/widgets', rawPr({ number: 2, commits: [suitesPaged] }))
		const second = buildPrFact('acme/widgets', rawPr({ number: 3, commits: [runsPaged] }))
		assert.equal(complete.incompleteChecks, undefined)
		assert.equal(first.incompleteChecks, true)
		assert.equal(second.incompleteChecks, true)
		const summary = summarizeRepo('widgets', [complete, first, second])
		assert.equal(summary.incompleteChecks, 2)
		assert.match(formatSummaries([summary]), /PRs with incomplete checks\s+2/)
	})

	test('retryDelayMs honors Retry-After up to a bound and otherwise backs off briefly', () => {
		assert.equal(retryDelayMs('HTTP 403 secondary rate limit\nRetry-After: 60', 1), 60_000)
		assert.equal(retryDelayMs('retry-after=5', 3), 5000)
		assert.equal(retryDelayMs('Retry-After: 99999', 1), 120_000)
		assert.equal(retryDelayMs('HTTP 502 bad gateway', 2), 3000)
	})
})

describe('collect-codex', () => {
	function usage(input: number, cached: number, output: number, reasoning = 0): Record<string, number> {
		return { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning }
	}

	test('parseUsage reads the four counters and defaults cached and reasoning to zero', () => {
		assert.deepEqual(parseUsage(usage(100, 60, 10, 4)), { input: 100, cached: 60, output: 10, reasoning: 4 })
		assert.deepEqual(parseUsage({ input_tokens: 5, output_tokens: 1 }), { input: 5, cached: 0, output: 1, reasoning: 0 })
		assert.equal(parseUsage({ output_tokens: 1 }), null)
		assert.equal(parseUsage('nope'), null)
	})

	test('parseTokenCount reads total, last, plan, and both rate windows with resets in milliseconds', () => {
		const facts = parseTokenCount({
			info: { total_token_usage: usage(100, 60, 10), last_token_usage: usage(40, 30, 5) },
			rate_limits: {
				primary: { window_minutes: 300, used_percent: 12, resets_at: 1000 },
				secondary: { window_minutes: 10080, used_percent: 3, resets_at: 2000 },
				plan_type: 'plus',
			},
		})
		assert.deepEqual(facts.total, { input: 100, cached: 60, output: 10, reasoning: 0 })
		assert.deepEqual(facts.last, { input: 40, cached: 30, output: 5, reasoning: 0 })
		assert.deepEqual(facts.windows, [
			{ minutes: 300, usedPct: 12, resetsAt: 1_000_000 },
			{ minutes: 10080, usedPct: 3, resetsAt: 2_000_000 },
		])
		assert.equal(facts.planType, 'plus')
	})

	test('parseTokenCount drops a window with no length and tolerates a missing info block', () => {
		const facts = parseTokenCount({ rate_limits: { primary: { window_minutes: 0, used_percent: 5, resets_at: 10 } } })
		assert.equal(facts.total, null)
		assert.equal(facts.last, null)
		assert.deepEqual(facts.windows, [])
		assert.equal(facts.planType, null)
	})

	test('parseSessionMeta reads id, cwd, branch and origin, and finds a subagent parent in the source', () => {
		const plain = parseSessionMeta({
			id: 'sess-1',
			cwd: '/home/dev/orca/workspaces/widgets/fix-1',
			originator: 'codex_cli',
			source: 'cli',
			thread_source: 'user',
			git: { branch: 'topic' },
		})
		assert.deepEqual(plain, {
			id: 'sess-1',
			cwd: '/home/dev/orca/workspaces/widgets/fix-1',
			branch: 'topic',
			originator: 'codex_cli',
			source: 'cli',
			threadSource: 'user',
			parentThreadId: null,
			historyStart: null,
		})
		const child = parseSessionMeta({
			id: 'sess-2',
			source: { subagent: { thread_spawn: { parent_thread_id: 'sess-1' } } },
			subagent_history_start_ordinal: 12,
		})
		assert.equal(child?.source, 'subagent')
		assert.equal(child?.parentThreadId, 'sess-1')
		assert.equal(child?.historyStart, 12)
		assert.equal(parseSessionMeta({ cwd: '/home/dev' }), null)
	})

	test('parseResetClock reads a 12-hour clock with or without a date', () => {
		assert.deepEqual(parseResetClock('You hit your usage limit. Try again at 5:58 PM.'), { hour: 17, minute: 58, month: null, day: null })
		assert.deepEqual(parseResetClock('try again at Nov 29th, 2:12 PM.'), { hour: 14, minute: 12, month: 10, day: 29 })
		assert.equal(parseResetClock('try again at 12:05 AM')?.hour, 0)
		assert.equal(parseResetClock('try again at 12:30 PM')?.hour, 12)
		assert.equal(parseResetClock('no clock in this message'), null)
	})

	test('resolveClock picks the next such wall-clock moment after the given time in the given offset', () => {
		const clock = { hour: 17, minute: 58, month: null, day: null }
		const offsetMin = -180
		assert.equal(resolveClock(clock, Date.UTC(2026, 10, 25, 18, 30), offsetMin), Date.UTC(2026, 10, 25, 20, 58))
		assert.equal(resolveClock(clock, Date.UTC(2026, 10, 25, 21, 30), offsetMin), Date.UTC(2026, 10, 26, 20, 58))
		const dated = { hour: 14, minute: 12, month: 10, day: 29 }
		assert.equal(resolveClock(dated, Date.UTC(2026, 10, 25, 12), offsetMin), Date.UTC(2026, 10, 29, 17, 12))
		assert.equal(resolveClock(dated, Date.UTC(2026, 10, 30, 12), offsetMin), Date.UTC(2027, 10, 29, 17, 12))
	})

	test('localOffsetMinutes reads the machine offset from the rollout name against the first record time', () => {
		const firstAt = Date.UTC(2026, 10, 25, 12, 0, 0)
		assert.equal(localOffsetMinutes('/x/rollout-2026-11-25T09-00-00-abc.jsonl', firstAt), -180)
		assert.equal(localOffsetMinutes('/x/rollout-2026-11-25T14-00-00-abc.jsonl', firstAt), 120)
		assert.equal(localOffsetMinutes('/x/other.jsonl', firstAt), 0)
	})

	test('shellScriptOf unwraps a shell -c invocation and joins any other argv', () => {
		assert.equal(shellScriptOf(['bash', '-lc', 'git status && ls']), 'git status && ls')
		assert.equal(shellScriptOf(['/bin/zsh', '-c', 'echo hi']), 'echo hi')
		assert.equal(shellScriptOf(['git', 'status']), 'git status')
		assert.equal(shellScriptOf(['bash', '-lc', 'a', 'b']), 'bash -lc a b')
	})

	test('parseShellScript keys the program, names up to two subcommand words, and takes the longest sleep', () => {
		assert.deepEqual(parseShellScript('gh pr checks 12 --watch'), { program: 'gh', sleepSec: null, sub: 'pr checks' })
		assert.deepEqual(parseShellScript('npm run check'), { program: 'npm', sleepSec: null, sub: 'run check' })
		assert.equal(parseShellScript('sleep 5; sleep 90').sleepSec, 90)
		assert.equal(parseShellScript('sleep 2m').sleepSec, 120)
		assert.equal(parseShellScript('sleep 1h').sleepSec, 3600)
		assert.equal(parseShellScript('sleep 1d').sleepSec, 86_400)
		assert.equal(parseShellScript('ls src').sub, undefined)
		assert.equal(parseShellScript('codex exec -m model-a "go"').cliModel, 'model-a')
	})

	test('parseCall reads a shell call, its subcommand and its sleep', () => {
		const parsed = parseCall({
			type: 'function_call',
			call_id: 'call-1',
			name: 'exec_command',
			arguments: JSON.stringify({ cmd: 'gh pr checks 12 && sleep 30' }),
		})
		assert.equal(parsed?.callId, 'call-1')
		assert.equal(parsed?.call.tool, 'exec_command')
		assert.equal(parsed?.call.shell?.program, 'gh')
		assert.equal(parsed?.call.shell?.sub, 'pr checks')
		assert.equal(parsed?.call.shell?.sleepSec, 30)
		const argv = parseCall({ type: 'function_call', call_id: 'call-2', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'git status'] }) })
		assert.equal(argv?.call.shell?.program, 'git')
		assert.equal(argv?.call.shell?.sub, 'status')
	})

	test('parseCall reads a sleep tool in milliseconds and ignores calls without an id or name', () => {
		const parsed = parseCall({ type: 'function_call', call_id: 'c', name: 'sleep', arguments: JSON.stringify({ duration_ms: 5000 }) })
		assert.equal(parsed?.call.sleepSec, 5)
		assert.equal(parseCall({ type: 'function_call', name: 'sleep' }), null)
		assert.equal(parseCall({ type: 'function_call', call_id: 'c' }), null)
	})

	test('parseCall marks a patch as a repo write unless it only touches scratch paths', () => {
		const patch = (path: string) => parseCall({ type: 'custom_tool_call', call_id: 'c', name: 'apply_patch', input: `*** Begin Patch\n*** Update File: ${path}\n*** End Patch` })
		assert.equal(patch('src/widget.ts')?.call.repoWrite, true)
		assert.equal(patch('/tmp/scratch.txt')?.call.repoWrite, false)
		assert.equal(patch('/private/tmp/claude-1/x/scratchpad/a.txt')?.call.repoWrite, false)
	})

	test('parseCall names the signal that marks a call as browser driving', () => {
		const via = (input: string) => parseCall({ type: 'custom_tool_call', call_id: 'c', name: 'js', input })?.call.browserVia
		assert.equal(via("await sh('orca browser open')"), 'orca_browser')
		assert.equal(via('agent-browser click'), 'agent_browser')
		assert.equal(via('await ctx.newCDPSession(page)'), 'cdp')
		assert.equal(via('const b = await chromium.launch()'), 'playwright')
		assert.equal(via('console.log(1)'), null)
		const mcp = parseCall({ type: 'function_call', call_id: 'c', name: 'click', namespace: 'mcp__playwright__', arguments: '{}' })
		assert.equal(mcp?.call.tool, 'mcp:playwright')
		assert.equal(mcp?.call.browserVia, 'mcp:playwright')
		const other = parseCall({ type: 'function_call', call_id: 'c', name: 'lookup', namespace: 'mcp__docs__', arguments: '{}' })
		assert.equal(other?.call.tool, 'mcp:docs')
		assert.equal(other?.call.browserVia, null)
	})

	test('parseCallOutput reads the script header and counts characters from text or a list of parts', () => {
		assert.deepEqual(parseCallOutput({ call_id: 'c', output: 'Script completed\nbody' }), { callId: 'c', chars: 21, header: 'completed' })
		assert.equal(parseCallOutput({ call_id: 'c', output: 'Script running\n' })?.header, 'running')
		assert.equal(parseCallOutput({ call_id: 'c', output: 'Script failed' })?.header, 'failed')
		assert.deepEqual(parseCallOutput({ call_id: 'c', output: [{ text: 'ab' }, { text: 'cde' }] }), { callId: 'c', chars: 5, header: null })
		assert.equal(parseCallOutput({ output: 'x' }), null)
	})

	test('parseUserText classes Orca-written text, extracts join ids, and keeps only the length', () => {
		const dispatch = parseUserText(
			'You are working inside Orca.\nYour task ID is task_0123456789ab, dispatch ctx_aabbccddeeff, task_0123456789ab again.\norca_session_id: 11111111-2222-3333-4444-555555555555',
		)
		assert.equal(dispatch.cls, 'dispatch')
		assert.deepEqual(dispatch.taskIds, ['task_0123456789ab'])
		assert.deepEqual(dispatch.dispatchIds, ['ctx_aabbccddeeff'])
		assert.equal(dispatch.orcaSessionId, '11111111-2222-3333-4444-555555555555')
		assert.equal(parseUserText('You have 3 unread messages').cls, 'orca_message')
		assert.equal(parseUserText('fix the widget').cls, 'human')
		assert.equal(parseUserText('fix the widget', 'system').cls, 'system')
		assert.equal(parseUserText('fix the widget').chars, 14)
		assert.equal(parseUserText('please review this diff').reviewLike, true)
		assert.equal(parseUserText('fix the widget').reviewLike, false)
	})

	const FILE = '/home/dev/.codex/sessions/rollout-2026-11-25T09-00-00-sess-1.jsonl'

	function line(type: string, payload: Record<string, unknown>, at: number, ordinal?: number): string {
		return JSON.stringify({ timestamp: new Date(at).toISOString(), type, ...(ordinal === undefined ? {} : { ordinal }), payload })
	}

	function event(sub: string, body: Record<string, unknown>, at: number, ordinal?: number): string {
		return line('event_msg', { type: sub, ...body }, at, ordinal)
	}

	function meta(over: Record<string, unknown> = {}, at = T0): string {
		return line('session_meta', { id: 'sess-1', cwd: '/home/dev/orca/workspaces/widgets/fix-1', originator: 'codex_cli', source: 'cli', thread_source: 'user', git: { branch: 'topic' }, ...over }, at)
	}

	function tokenCount(total: Record<string, number>, last: Record<string, number>, at: number, usedPct?: number, ordinal?: number): string {
		const rate = usedPct === undefined ? {} : { rate_limits: { primary: { window_minutes: 300, used_percent: usedPct, resets_at: Date.UTC(2026, 10, 25, 17) / 1000 }, plan_type: 'plus' } }
		return event('token_count', { info: { total_token_usage: total, last_token_usage: last }, ...rate }, at, ordinal)
	}

	test('foldSession turns token counts into requests with uncached as input minus cached, and counts a repeated total once', () => {
		const draft = foldSession(FILE, [
			meta(),
			line('turn_context', { model: 'gpt-test', cwd: '/home/dev/orca/workspaces/widgets/fix-1' }, T0 + 1000),
			event('task_started', { turn_attribution: { turn_trigger: 'composer' } }, T0 + 2000),
			tokenCount(usage(1000, 800, 50, 10), usage(1000, 800, 50, 10), T0 + 3000),
			tokenCount(usage(1000, 800, 50, 10), usage(1000, 800, 50, 10), T0 + 4000),
			tokenCount(usage(3000, 2300, 70, 10), usage(2000, 1500, 20, 0), T0 + 5000),
		])
		assert.ok(draft)
		const { fact } = draft
		assert.equal(fact.requests.length, 2)
		assert.deepEqual(
			fact.requests.map((r) => [r.promptTokens, r.cacheReadTokens, r.outputTokens, r.model]),
			[
				[1000, 800, 50, 'gpt-test'],
				[2000, 1500, 20, 'gpt-test'],
			],
		)
		const [model] = fact.threads[0].models
		assert.deepEqual(model.tokens, { uncached: 700, cacheRead: 2300, cacheWrite5m: 0, cacheWrite1h: 0, output: 70, reasoning: 10 })
		assert.equal(model.requests, 2)
		assert.equal(fact.threads[0].maxPromptTokens, 2000)
		assert.equal(fact.provider, 'codex')
		assert.equal(fact.branch, 'topic')
	})

	test('foldSession skips replayed history below the start ordinal but still reads the skill catalog from it', () => {
		const catalog = line(
			'response_item',
			{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<skills_instructions>\n- alpha: first\n- beta: second\n' }] },
			T0 + 500,
			2,
		)
		const draft = foldSession(FILE, [
			meta({ subagent_history_start_ordinal: 10, source: 'subagent', thread_source: 'subagent' }),
			catalog,
			tokenCount(usage(500, 100, 5), usage(500, 100, 5), T0 + 1000, undefined, 3),
			tokenCount(usage(900, 300, 9), usage(400, 200, 4), T0 + 2000, undefined, 12),
		])
		assert.ok(draft)
		assert.equal(draft.fact.requests.length, 1)
		assert.equal(draft.fact.requests[0].promptTokens, 400)
		assert.equal(draft.fact.catalogSkills, 2)
	})

	test('foldSession sets the limit-hit flag and a resolved reset time on a usage-limit error', () => {
		const draft = foldSession(FILE, [
			meta(),
			event('task_started', {}, T0 + 1000),
			event(
				'task_complete',
				{ error: { codex_error_info: 'usage_limit_exceeded', message: 'You have hit your usage limit. Try again at 5:58 PM.' } },
				T0 + 20 * MIN,
			),
		])
		assert.ok(draft?.fact.codex)
		assert.equal(draft.fact.codex.hitLimit, true)
		assert.deepEqual(draft.fact.codex.limitHits, [{ at: T0 + 20 * MIN, resetsAt: Date.UTC(2026, 10, 25, 20, 58), source: 'error' }])
		assert.deepEqual(draft.fact.errors.map((e) => e.kind), ['quota_rejected'])
	})

	test('foldSession flags a window that reached 100 percent as a limit hit and records the window burn', () => {
		const draft = foldSession(FILE, [
			meta(),
			tokenCount(usage(100, 10, 5), usage(100, 10, 5), T0 + 1000, 40),
			tokenCount(usage(300, 50, 9), usage(200, 40, 4), T0 + 2000, 100),
		])
		assert.ok(draft?.fact.codex)
		assert.equal(draft.fact.codex.hitLimit, true)
		assert.equal(draft.fact.codex.limitHits[0].source, 'used_percent')
		assert.equal(draft.fact.codex.planType, 'plus')
		assert.deepEqual(
			draft.fact.codex.windowBurn.map((w) => [w.windowMinutes, w.startPct, w.endPct]),
			[[300, 40, 100]],
		)
	})

	test('foldSession reports no limit hit for a quiet session', () => {
		const draft = foldSession(FILE, [meta(), tokenCount(usage(100, 10, 5), usage(100, 10, 5), T0 + 1000, 40)])
		assert.equal(draft?.fact.codex?.hitLimit, false)
	})

	function kindOf(opts: { prompt: string; threadSource?: string; extra?: string[] }): string | undefined {
		const draft = foldSession(FILE, [
			meta({ thread_source: opts.threadSource ?? 'user' }),
			event('task_started', {}, T0 + 1000),
			event('user_message', { message: opts.prompt }, T0 + 1500),
			...(opts.extra ?? []),
		])
		return draft?.fact.codex?.kind
	}

	const FILE_WRITE = event('item_completed', { item: { type: 'FileChange', changes: { 'src/widget.ts': {} } }, started_at_ms: T0 + 2000, completed_at_ms: T0 + 2100 }, T0 + 2100)
	const BROWSER_CALL = line('response_item', { type: 'custom_tool_call', call_id: 'b1', name: 'js', input: 'const b = await chromium.launch()' }, T0 + 2000)

	test('foldSession classifies a session by its signals: review, browser QA, implementation, other', () => {
		assert.equal(kindOf({ prompt: 'Please review the change and list findings' }), 'review')
		assert.equal(kindOf({ prompt: 'Please review the change', extra: [BROWSER_CALL] }), 'browser_qa')
		assert.equal(kindOf({ prompt: 'Add a widget', extra: [FILE_WRITE] }), 'implementation')
		assert.equal(kindOf({ prompt: 'Please review the change', extra: [FILE_WRITE] }), 'implementation')
		assert.equal(kindOf({ prompt: 'Add a widget' }), 'other')
		assert.equal(kindOf({ prompt: 'Add a widget', threadSource: 'guardian_review', extra: [FILE_WRITE, BROWSER_CALL] }), 'other')
	})

	test('foldSession joins a dispatched session to its task and dispatch ids', () => {
		const prompt = 'You are working inside Orca.\nYour task ID is task_0123456789ab and dispatch ctx_aabbccddeeff.'
		const draft = foldSession(FILE, [meta(), event('task_started', {}, T0 + 1000), event('user_message', { message: prompt }, T0 + 1500)])
		assert.equal(draft?.fact.orca.role, 'worker')
		assert.deepEqual(draft?.fact.orca.taskIds, ['task_0123456789ab'])
		assert.deepEqual(draft?.fact.orca.dispatchIds, ['ctx_aabbccddeeff'])
		assert.equal(draft?.fact.firstUserChars, prompt.length)
	})

	test('foldSession pairs a call with its output into a tool call with program, sub and result size', () => {
		const draft = foldSession(FILE, [
			meta(),
			event('task_started', {}, T0 + 1000),
			line('response_item', { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'gh pr checks 3 && sleep 20' }) }, T0 + 2000),
			event('item_completed', { item: { type: 'CommandExecution', command: ['bash', '-lc', 'gh pr checks 3 && sleep 20'], status: 'completed', exit_code: 0 }, started_at_ms: T0 + 2100, completed_at_ms: T0 + 5900 }, T0 + 5900),
			line('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Script failed\nboom' }, T0 + 6000),
		])
		assert.ok(draft)
		const [call] = draft.fact.toolCalls
		assert.equal(call.program, 'gh')
		assert.equal(call.sub, 'pr checks')
		assert.equal(call.sleepSec, 20)
		assert.equal(call.end! - call.start, 4000)
		assert.equal(call.resultChars, 'Script failed\nboom'.length)
		assert.equal(call.isError, true)
	})

	test('foldSession keeps the sleep of a shell call that has no CommandExecution item attached', () => {
		const draft = foldSession(FILE, [
			meta(),
			event('task_started', {}, T0 + 1000),
			line('response_item', { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'sleep 20' }) }, T0 + 2000),
			line('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Script completed' }, T0 + 22_000),
		])
		assert.equal(draft?.fact.toolCalls[0].program, 'sleep')
		assert.equal(draft?.fact.toolCalls[0].sleepSec, 20)
	})

	test('foldSession flags a call by its own status: a failing inner command in a completed script is not an error', () => {
		const run = (exit: number, header: string) =>
			foldSession(FILE, [
				meta(),
				event('task_started', {}, T0 + 1000),
				line('response_item', { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }) }, T0 + 2000),
				event('item_completed', { item: { type: 'CommandExecution', command: ['bash', '-lc', 'npm test'], status: 'completed', exit_code: exit }, started_at_ms: T0 + 2100, completed_at_ms: T0 + 2900 }, T0 + 2900),
				line('response_item', { type: 'function_call_output', call_id: 'c1', output: header }, T0 + 3000),
			])
		assert.equal(run(1, 'Script completed')?.fact.toolCalls[0].isError, false)
		assert.equal(run(1, 'Script failed')?.fact.toolCalls[0].isError, true)
		assert.equal(run(0, 'Script completed')?.fact.toolCalls[0].isError, false)
	})

	test('foldSession bounds an unanswered tool call to the turn it started in', () => {
		const draft = foldSession(FILE, [
			meta(),
			event('task_started', {}, T0 + 1000),
			line('response_item', { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'sleep 600' }) }, T0 + 2000),
			event('turn_aborted', {}, T0 + 5000),
			event('task_started', {}, T0 + 10_000),
			event('task_complete', {}, T0 + 20_000),
		])
		assert.ok(draft)
		assert.equal(draft.fact.toolCalls[0].end, null)
		const tool = draft.fact.timeline.filter((slice) => slice.state === 'tool')
		assert.deepEqual(tool.map((slice) => [slice.start, slice.end]), [[T0 + 2000, T0 + 5000]])
		const model = draft.fact.timeline.filter((slice) => slice.state === 'model').map((slice) => [slice.start, slice.end])
		assert.deepEqual(model, [[T0 + 1000, T0 + 2000], [T0 + 10_000, T0 + 20_000]])
	})

	test('foldSession keeps a call that has a recorded end clipped to its own turn', () => {
		const draft = foldSession(FILE, [
			meta(),
			event('task_started', {}, T0 + 1000),
			line('response_item', { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'sleep 600' }) }, T0 + 2000),
			event('turn_aborted', {}, T0 + 5000),
			line('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Script completed' }, T0 + 15_000),
			event('task_started', {}, T0 + 10_000),
			event('task_complete', {}, T0 + 20_000),
		])
		assert.ok(draft)
		const tool = draft.fact.timeline.filter((slice) => slice.state === 'tool').map((slice) => [slice.start, slice.end])
		assert.deepEqual(tool, [[T0 + 2000, T0 + 5000], [T0 + 10_000, T0 + 15_000]])
	})

	test('foldSession records one used_percent hit per reset window, not one per window length', () => {
		const reading = (at: number, pct: number, resetsAtSec: number) =>
			tokenCount(usage(100 * (at % 97), 0, 1), usage(100 * (at % 97), 0, 1), at, pct).replace(String(Date.UTC(2026, 10, 25, 17) / 1000), String(resetsAtSec))
		const resetA = Date.UTC(2026, 10, 25, 17) / 1000
		const resetB = resetA + 5 * 3600
		const draft = foldSession(FILE, [
			meta(),
			reading(T0 + 1000, 100, resetA),
			reading(T0 + 2000, 100, resetA + 60),
			reading(T0 + 6 * HOUR, 40, resetB),
			reading(T0 + 7 * HOUR, 100, resetB),
		])
		assert.ok(draft?.fact.codex)
		assert.deepEqual(draft.fact.codex.limitHits.map((hit) => [hit.at, hit.source]), [[T0 + 1000, 'used_percent'], [T0 + 7 * HOUR, 'used_percent']])
	})

	test('foldSession records torn lines by number only and returns null without a session record', () => {
		const draft = foldSession(FILE, [meta(), '{"type":"event_msg","payload":{"message":"' + SENTINEL, event('task_started', {}, T0 + 1000)])
		assert.deepEqual(draft?.fact.codex?.badLines, [2])
		assert.equal(foldSession(FILE, [event('task_started', {}, T0)]), null)
	})

	test('parseLine returns bad for torn json and null for records it does not read', () => {
		assert.equal(parseLine('{"torn":'), 'bad')
		assert.equal(parseLine(event('unknown_kind', {}, T0)), null)
		assert.equal(parseLine('{"type":"world_state","payload":{}}'), null)
		const parsed = parseLine(tokenCount(usage(1, 0, 1), usage(1, 0, 1), T0, undefined, 4))
		assert.equal(parsed === 'bad' || parsed === null ? null : parsed.ordinal, 4)
	})

	test('foldSession keeps no message, command, output, or error text in the session fact', () => {
		const lines = [
			meta(),
			line('turn_context', { model: 'gpt-test' }, T0 + 500),
			event('task_started', {}, T0 + 1000),
			event('user_message', { message: `You are working inside Orca. ${SENTINEL}` }, T0 + 1500),
			event('item_completed', { item: { type: 'UserMessage', content: [{ type: 'input_text', text: SENTINEL }] } }, T0 + 1600),
			line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: SENTINEL }], internal_chat_message_metadata_passthrough: { content_item_metadata: [{ provenance: { type: 'user' } }] } }, T0 + 1700),
			line('response_item', { type: 'agent_message', content: [{ type: 'output_text', text: SENTINEL }] }, T0 + 1800),
			line('response_item', { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: `echo ${SENTINEL} && gh pr ${SENTINEL}` }) }, T0 + 2000),
			line('response_item', { type: 'function_call_output', call_id: 'c1', output: SENTINEL }, T0 + 3000),
			line('response_item', { type: 'custom_tool_call', call_id: 'c2', name: 'apply_patch', input: `*** Update File: src/${SENTINEL}.ts\n${SENTINEL}` }, T0 + 3500),
			event('item_completed', { item: { type: 'CommandExecution', command: ['bash', '-lc', `echo ${SENTINEL}`], status: 'completed', exit_code: 0 }, started_at_ms: T0 + 2000, completed_at_ms: T0 + 2900 }, T0 + 2900),
			event('item_completed', { item: { type: 'McpToolCall', server: 'docs', result: { content: SENTINEL }, status: 'completed' }, started_at_ms: T0 + 3600, completed_at_ms: T0 + 3700 }, T0 + 3700),
			tokenCount(usage(100, 10, 5), usage(100, 10, 5), T0 + 4000),
			event('task_complete', { error: { codex_error_info: 'usage_limit_exceeded', message: `${SENTINEL} Try again at 5:58 PM.` } }, T0 + 5000),
			`{"type":"event_msg","payload":{"message":"${SENTINEL}`,
		]
		const draft = foldSession(FILE, lines)
		assert.ok(draft)
		assert.equal(JSON.stringify(draft).includes(SENTINEL), false)
	})

	function windowed(id: string, readings: [number, number][]): ReturnType<typeof foldSession> {
		const lines = [meta({ id })]
		readings.forEach(([at, pct], index) => {
			lines.push(tokenCount(usage(100 * (index + 1), 0, 1), usage(100, 0, 1), at, pct))
		})
		return foldSession(FILE, lines)
	}

	test('attributeWindows credits each used_percent step to the session that moved it and leaves the first reading unattributed', () => {
		const a = windowed('sess-a', [
			[T0 + MIN, 10],
			[T0 + 5 * MIN, 20],
		])
		const b = windowed('sess-b', [[T0 + 3 * MIN, 15]])
		assert.ok(a && b)
		const { unattributed } = attributeWindows([a, b], T0, T0 + HOUR)
		assert.equal(unattributed.get(300), 10)
		assert.equal(a.fact.codex?.windowBurn[0].attributedPct, 5)
		assert.equal(b.fact.codex?.windowBurn[0].attributedPct, 5)
	})

	test('attributeWindows bounds a quota reading by when it was observed, and dates a limit hit by that reading', () => {
		const draft = foldSession(FILE, [
			meta(),
			tokenCount(usage(100, 0, 1), usage(100, 0, 1), T0 + MIN, 10),
			line('token_usage_record', { usage: usage(100, 0, 1) }, T0 + 2 * MIN),
			tokenCount(usage(200, 0, 2), usage(100, 0, 1), T0 + 2 * HOUR, 100),
		])
		assert.ok(draft?.fact.codex)
		assert.equal(draft.fact.requests[1].at, T0 + 2 * MIN)
		assert.deepEqual(draft.fact.codex.limitHits.map((hit) => hit.at), [T0 + 2 * HOUR])
		attributeWindows([draft], T0, T0 + HOUR)
		assert.equal(draft.fact.codex.windowBurn[0].attributedPct, 0)
		attributeWindows([draft], T0, T0 + 3 * HOUR)
		assert.equal(draft.fact.codex.windowBurn[0].attributedPct, 90)
	})

	test('attributeWindows keeps a quota step with no request behind it unattributed but moves the baseline', () => {
		const resetsAt = Date.UTC(2026, 10, 25, 17) / 1000
		const quotaOnly = (at: number, pct: number) => event('token_count', { info: null, rate_limits: { primary: { window_minutes: 300, used_percent: pct, resets_at: resetsAt } } }, at)
		const a = foldSession(FILE, [meta({ id: 'sess-a' }), tokenCount(usage(100, 0, 1), usage(100, 0, 1), T0 + MIN, 10), quotaOnly(T0 + 5 * MIN, 30), tokenCount(usage(200, 0, 2), usage(100, 0, 1), T0 + 6 * MIN, 32)])
		assert.ok(a)
		const { unattributed } = attributeWindows([a], T0, T0 + HOUR)
		assert.equal(unattributed.get(300), 30)
		assert.equal(a.fact.codex?.windowBurn[0].attributedPct, 2)
	})
})

describe('collect-claude', () => {
	function promptOf(fields: Record<string, unknown>) {
		const record = parseRecord({ type: 'user', message: { content: 'text' }, ...fields })
		assert.ok(record)
		assert.equal(record.body.kind, 'user')
		if (record.body.kind !== 'user') throw new Error('not a user record')
		assert.ok(record.body.prompt)
		return record.body.prompt
	}

	test('parseRecord keeps the prompt length in full and only the first 200 characters as a head', () => {
		const prompt = promptOf({ message: { content: 'x'.repeat(500) } })
		assert.equal(prompt.chars, 500)
		assert.equal(prompt.head.length, 200)
	})

	test('parseRecord reads the time, cwd, branch and entrypoint, and tolerates a bad time', () => {
		const record = parseRecord({ type: 'user', timestamp: '2026-11-25T12:00:00.000Z', cwd: '/home/dev/orca/workspaces/widgets/fix-1', gitBranch: 'topic', entrypoint: 'cli', isSidechain: true, message: { content: 'hi' } })
		assert.equal(record?.at, T0)
		assert.equal(record?.cwd, '/home/dev/orca/workspaces/widgets/fix-1')
		assert.equal(record?.branch, 'topic')
		assert.equal(record?.entrypoint, 'cli')
		assert.equal(record?.sidechain, true)
		assert.equal(parseRecord({ type: 'user', timestamp: 'not a time', message: { content: 'hi' } })?.at, null)
		assert.equal(parseRecord('nope'), null)
		assert.equal(parseRecord([1]), null)
	})

	test('classifyPrompt maps each kind of user record to its wake source', () => {
		const cases: [Record<string, unknown>, string, string][] = [
			[{ turnCompanion: true, message: { content: 'Stop hook feedback: x' } }, 'stop_hook', 'system'],
			[{ turnCompanion: true, message: { content: 'other' } }, 'companion', 'system'],
			[{ isCompactSummary: true }, 'compact_summary', 'ignore'],
			[{ sourceToolUseID: 'toolu_1' }, 'skill_body', 'ignore'],
			[{ message: { content: '<local-command-stdout>ok' } }, 'local_output', 'end_turn'],
			[{ message: { content: '<bash-stderr>ok' } }, 'local_output', 'end_turn'],
			[{ message: { content: '<local-command-caveat>x' } }, 'local_caveat', 'ignore'],
			[{ message: { content: '[Request interrupted by user]' } }, 'interrupt', 'end_turn'],
			[{ origin: { kind: 'task-notification' } }, 'task_notification', 'task_notification'],
			[{ message: { content: '<task-notification>done' } }, 'task_notification', 'task_notification'],
			[{ wakeupSource: 'cron' }, 'scheduled', 'scheduled'],
			[{ turnOrigin: 'scheduled' }, 'scheduled', 'scheduled'],
			[{ origin: { kind: 'peer' } }, 'peer', 'orca_message'],
			[{ origin: { kind: 'auto-continuation' } }, 'auto_continuation', 'system'],
			[{ message: { content: 'You are working inside Orca.' } }, 'dispatch', 'dispatch'],
			[{ message: { content: '──── From: coordinator' } }, 'orca_inbox', 'orca_message'],
			[{ message: { content: '<relay from="x">' } }, 'orca_inbox', 'orca_message'],
			[{ message: { content: '[Orca note] hello' } }, 'orca_note', 'system'],
			[{ message: { content: '[Your SOUL.md] hello' } }, 'orca_note', 'system'],
			[{ promptSource: 'system' }, 'system_prompt', 'system'],
			[{ isMeta: true }, 'meta_context', 'ignore'],
			[{ origin: { kind: 'human' } }, 'typed', 'human'],
			[{ promptSource: 'queued' }, 'typed', 'human'],
			[{ message: { content: '<command-name>/clear' } }, 'command', 'human'],
			[{ promptSource: 'sdk' }, 'sdk_prompt', 'human'],
			[{ entrypoint: 'sdk-cli' }, 'sdk_prompt', 'human'],
			[{ entrypoint: 'cli' }, 'plain_prompt', 'human'],
			[{}, 'unmatched', 'unknown'],
		]
		for (const [fields, detail, outcome] of cases) {
			const rule = classifyPrompt(promptOf(fields))
			assert.deepEqual([rule.detail, rule.outcome], [detail, outcome], JSON.stringify(fields))
		}
	})

	test('classifyPrompt lets a peer message win over the entrypoint and records an interrupt as an error kind', () => {
		assert.equal(classifyPrompt(promptOf({ origin: { kind: 'peer' }, entrypoint: 'cli' })).outcome, 'orca_message')
		assert.equal(classifyPrompt(promptOf({ message: { content: '[Request interrupted by user for tool use]' } })).error, 'interrupted')
		assert.equal(classifyPrompt(promptOf({ origin: { kind: 'human' } })).error, undefined)
	})

	test('bashFacts keys the program, names subcommand words, and takes the longest sleep or timeout', () => {
		assert.deepEqual(bashFacts({ command: 'sleep 90' }), { program: 'sleep', sleepSec: 90 })
		assert.deepEqual(bashFacts({ command: 'cd /work && gh pr checks 5 --watch' }), { program: 'gh', sub: 'pr checks' })
		assert.deepEqual(bashFacts({ command: 'FOO=1 git log --oneline' }), { program: 'git', sub: 'log' })
		const wrapped = bashFacts({ command: 'timeout 2m npm run check' })
		assert.equal(wrapped.program, 'npm')
		assert.equal(wrapped.sub, 'run check')
		assert.equal(wrapped.sleepSec, 120)
		assert.equal(bashFacts({ command: 'sleep 5; sleep 20' }).sleepSec, 20)
		assert.equal(bashFacts({ command: 'sleep 1h' }).sleepSec, 3600)
		assert.equal(bashFacts({ command: 'ls src' }).sub, undefined)
	})

	test('bashFacts reads the model of a nested agent CLI call and the background flag', () => {
		assert.equal(bashFacts({ command: 'codex exec -m model-a "go"' }).cliModel, 'model-a')
		assert.equal(bashFacts({ command: 'claude --model=model-b -p go' }).cliModel, 'model-b')
		assert.equal(bashFacts({ command: 'codex exec -m "$(whoami)" go' }).cliModel, undefined)
		assert.equal(bashFacts({ command: 'ls', run_in_background: true }).background, true)
		assert.deepEqual(bashFacts({}), {})
	})

	test('buildOrcaJoin reads the task, dispatch and session ids and names the role', () => {
		const text = 'Your task ID is: task_0123456789ab\nIgnore task_ffffffffffff and ctx_aabbccddeeff.\nYour Orca session ID is: orca_session_id:11111111-2222-3333-4444-555555555555'
		assert.deepEqual(buildOrcaJoin(text, '/home/dev/orca/workspaces/widgets/fix-1'), {
			taskIds: ['task_0123456789ab'],
			dispatchIds: ['ctx_aabbccddeeff'],
			orcaSessionId: '11111111-2222-3333-4444-555555555555',
			role: 'worker',
			bot: null,
		})
		assert.deepEqual(buildOrcaJoin('see task_0123456789ab and task_ffffffffffff and task_0123456789ab', null).taskIds, ['task_0123456789ab', 'task_ffffffffffff'])
	})

	test('buildOrcaJoin calls a bot home chat bot_chat and anything else plain', () => {
		assert.deepEqual(buildOrcaJoin('hello', '/home/dev/.orca/bots/helper'), { taskIds: [], dispatchIds: [], orcaSessionId: null, role: 'bot_chat', bot: 'helper' })
		assert.equal(buildOrcaJoin(null, '/home/dev/orca/workspaces/widgets/fix-1').role, 'plain')
		assert.equal(buildOrcaJoin('Your task ID is task_0123456789ab', '/home/dev/.orca/bots/helper').bot, null)
	})

	test('specOf detects the process features named in the spec and only counts text after the task marker', () => {
		const spec = specOf(
			[
				'Intro that mentions poteto-mode and babysit but sits before the marker.',
				'=== TASK ===',
				'# Goal',
				'Follow poteto-mode. Do not merge. Open one PR per ticket ACME-7.',
				'## Checks',
				'Run npm run check before pushing. CodeRabbit limit is 3 rounds.',
				'Acceptance criteria: the widget renders.',
			].join('\n'),
		)
		for (const feature of ['poteto_mode', 'no_merge', 'one_pr_per_ticket', 'linear_ticket', 'local_suite_gate', 'coderabbit', 'coderabbit_cap', 'acceptance_criteria']) {
			assert.ok(spec.features.includes(feature), feature)
		}
		assert.equal(spec.features.includes('babysit'), false)
		assert.equal(spec.headings, 2)
	})

	test('specOf measures the spec after the marker and reads the language from stopwords', () => {
		const body = '\nImplement widget.'
		assert.equal(specOf(`preamble\n=== TASK ===${body}`).chars, body.length)
		assert.deepEqual(specOf('Implement widget.').features, [])
		assert.ok(specOf('el pr para la prueba con los datos de la rama').features.includes('language_es'))
		const english = specOf('the tests and the code must be in the repo for you').features
		assert.ok(english.includes('language_en'))
		assert.equal(english.includes('language_es'), false)
	})

	function record(type: string, fields: Record<string, unknown>, at: number): string {
		return JSON.stringify({ type, timestamp: new Date(at).toISOString(), ...fields })
	}

	const BASE = { cwd: '/home/dev/orca/workspaces/widgets/fix-1', gitBranch: 'topic', entrypoint: 'cli' }

	function assistant(id: string, at: number, stop: string, content: Record<string, unknown>[], extra: Record<string, unknown> = {}): string {
		return record('assistant', { ...BASE, ...extra, message: { id, model: 'model-a', stop_reason: stop, content } }, at)
	}

	function toolUse(id: string, name: string, input: Record<string, unknown>): Record<string, unknown> {
		return { type: 'tool_use', id, name, input }
	}

	function toolResult(id: string, text: string, isError = false): Record<string, unknown> {
		return { type: 'tool_result', tool_use_id: id, is_error: isError, content: [{ type: 'text', text }] }
	}

	function userLine(at: number, content: unknown, extra: Record<string, unknown> = {}): string {
		return record('user', { ...BASE, ...extra, message: { role: 'user', content } }, at)
	}

	async function scan(lines: string[], isMain = true) {
		return withTempDir(async (dir) => {
			const path = join(dir, 'transcript.jsonl')
			writeFileSync(path, lines.join('\n'))
			return scanTranscript(path, 0, isMain)
		})
	}

	test('scanTranscript builds the main timeline, wake source and tool call from a short transcript', async () => {
		const result = await scan([
			userLine(T0, 'start the work', { origin: { kind: 'human' } }),
			assistant('m1', T0 + 10_000, 'tool_use', [toolUse('tu1', 'Bash', { command: 'sleep 30' })]),
			userLine(T0 + 40_000, [toolResult('tu1', 'done')]),
			assistant('m2', T0 + 50_000, 'end_turn', [{ type: 'text', text: 'finished' }]),
			userLine(T0 + 10 * MIN, '<task-notification>background task done', {}),
			assistant('m3', T0 + 10 * MIN + 5000, 'end_turn', [{ type: 'text', text: 'ok' }]),
		])
		assert.deepEqual(
			result.timeline.map((s) => s.state),
			['model', 'tool', 'model', 'wait_input', 'model'],
		)
		const wait = result.timeline[3]
		assert.equal(wait.wokenBy, 'task_notification')
		assert.equal(wait.end - wait.start, 10 * MIN - 50_000)
		assert.equal(result.timeline[1].call, 0)
		assert.deepEqual(
			{ tool: result.calls[0].tool, program: result.calls[0].program, sleepSec: result.calls[0].sleepSec, ms: result.calls[0].end! - result.calls[0].start, isError: result.calls[0].isError },
			{ tool: 'Bash', program: 'sleep', sleepSec: 30, ms: 30_000, isError: false },
		)
		assert.equal(result.startedBy, 'human')
		assert.equal(result.cwd, BASE.cwd)
		assert.equal(result.branch, 'topic')
		assert.equal(result.entrypoint, 'cli')
		assert.equal(result.firstPrompt?.chars, 'start the work'.length)
	})

	test('scanTranscript records no timeline for a thread that is not the main one', async () => {
		const result = await scan([userLine(T0, 'go', { origin: { kind: 'human' } }), assistant('m1', T0 + 1000, 'end_turn', [{ type: 'text', text: 'ok' }])], false)
		assert.deepEqual(result.timeline, [])
	})

	test('scanTranscript names an MCP tool by its server, reads a skill, and reads Agent call facts', async () => {
		const result = await scan([
			userLine(T0, 'go', { origin: { kind: 'human' } }),
			assistant('m1', T0 + 1000, 'tool_use', [
				toolUse('t1', 'mcp__browser__click', { selector: 'a' }),
				toolUse('t2', 'Skill', { skill: 'my-skill' }),
				toolUse('t3', 'Agent', { subagent_type: 'reviewer', model: 'model-x', run_in_background: true, prompt: 'do it' }),
			]),
		])
		assert.deepEqual(result.calls.map((c) => c.tool), ['mcp:browser', 'Skill', 'Agent'])
		assert.deepEqual(result.skills.map((s) => s.name), ['my-skill'])
		assert.equal(result.calls[2].subagentType, 'reviewer')
		assert.equal(result.calls[2].subagentModel, 'model-x')
		assert.equal(result.calls[2].background, true)
	})

	test('scanTranscript records tool errors, compactions, the skill catalog, interrupts and API errors', async () => {
		const result = await scan([
			userLine(T0, 'go', { origin: { kind: 'human' } }),
			record('attachment', { attachment: { type: 'skill_listing', skillCount: 12 } }, T0 + 100),
			assistant('m1', T0 + 1000, 'tool_use', [toolUse('t1', 'Bash', { command: 'false' })]),
			userLine(T0 + 2000, [toolResult('t1', 'failed', true)]),
			record('system', { subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 100 } }, T0 + 3000),
			assistant('m2', T0 + 4000, 'stop_sequence', [], { isApiErrorMessage: true, apiErrorStatus: 429 }),
			assistant('m3', T0 + 5000, 'stop_sequence', [], { isApiErrorMessage: true, apiErrorStatus: 529 }),
			assistant('m4', T0 + 6000, 'stop_sequence', [], { isApiErrorMessage: true, quotaLimits: { resetsAt: 1_800_000_000 } }),
			userLine(T0 + 7000, '[Request interrupted by user]'),
		])
		assert.equal(result.catalogSkills, 12)
		assert.deepEqual(result.compactions, [{ at: T0 + 3000, thread: 0, trigger: 'auto', preTokens: 1000, postTokens: 100 }])
		assert.deepEqual(result.errors.map((e) => e.kind), ['tool_error', 'rate_limit_429', 'overloaded_529', 'quota_rejected', 'interrupted'])
		assert.equal(result.errors[3].resetsAtMs, 1_800_000_000_000)
		assert.equal(result.calls[0].isError, true)
	})

	test('scanTranscript notes a torn line by number and counts out-of-order timestamps', async () => {
		const result = await scan([
			userLine(T0 + 2000, 'go', { origin: { kind: 'human' } }),
			'{"type":"user","message":{"content":"' + SENTINEL,
			assistant('m1', T0 + 1000, 'end_turn', [{ type: 'text', text: 'ok' }]),
		])
		assert.deepEqual(result.parseErrors, [2])
		assert.equal(result.outOfOrder, 1)
	})

	test('scanTranscript takes the dispatch, not a companion record that precedes it, as the first prompt', async () => {
		const result = await scan([
			userLine(T0, 'Stop hook feedback: x', { turnCompanion: true }),
			userLine(T0 + 1000, 'You are working inside Orca. Your task ID is task_0123456789ab', { origin: { kind: 'human' } }),
			assistant('m1', T0 + 2000, 'end_turn', [{ type: 'text', text: 'ok' }]),
		])
		assert.equal(result.firstPrompt?.head.startsWith('You are working inside Orca'), true)
		assert.equal(buildOrcaJoin(result.firstPrompt!.text, result.cwd).taskIds[0], 'task_0123456789ab')
		assert.equal(result.startedBy, 'dispatch')
	})

	test('scanTranscript keeps a sidechain prompt out of the first prompt', async () => {
		const result = await scan([
			userLine(T0, 'side question', { isSidechain: true, origin: { kind: 'human' } }),
			userLine(T0 + 1000, 'You are working inside Orca. Your task ID is task_0123456789ab', { origin: { kind: 'human' } }),
			assistant('m1', T0 + 2000, 'end_turn', [{ type: 'text', text: 'ok' }]),
		])
		assert.equal(result.firstPrompt?.head.startsWith('You are working inside Orca'), true)
		assert.equal(result.startedBy, 'dispatch')
	})

	test('scanTranscript ends the tool slice at an API error that arrives while a tool is pending', async () => {
		const result = await scan([
			userLine(T0, 'go', { origin: { kind: 'human' } }),
			assistant('m1', T0 + 1000, 'tool_use', [toolUse('t1', 'Bash', { command: 'sleep 600' })]),
			assistant('m2', T0 + 5000, 'stop_sequence', [], { isApiErrorMessage: true, apiErrorStatus: 529 }),
			userLine(T0 + 10 * MIN, 'again', { origin: { kind: 'human' } }),
			assistant('m3', T0 + 10 * MIN + 1000, 'end_turn', [{ type: 'text', text: 'ok' }]),
		])
		assert.deepEqual(
			result.timeline.map((s) => [s.state, s.end - s.start]),
			[['model', 1000], ['tool', 4000], ['wait_input', 10 * MIN - 5000], ['model', 1000]],
		)
		assert.equal(result.timeline[2].wokenBy, 'human')
		assert.equal(result.calls[0].end, null)
	})

	test('bashFacts resolves a command head through a standalone assignment but not an inline one', () => {
		assert.deepEqual(bashFacts({ command: 'RUNNER=gh; $RUNNER pr checks 5' }), { program: 'gh', sub: 'pr checks' })
		assert.notEqual(bashFacts({ command: 'RUNNER=gh $RUNNER pr checks' }).program, 'gh')
		assert.notEqual(bashFacts({ command: 'env RUNNER=gh; $RUNNER pr checks 5' }).program, 'gh')
	})

	test('the facts the collector derives from a transcript hold no prompt, command, or result text', async () => {
		const spec = `Your task ID is task_0123456789ab\n=== TASK ===\nFollow poteto-mode. ${SENTINEL}`
		const result = await scan([
			userLine(T0, spec, { origin: { kind: 'human' } }),
			assistant('m1', T0 + 1000, 'tool_use', [
				toolUse('t1', 'Bash', { command: `echo ${SENTINEL} && gh pr ${SENTINEL}` }),
				toolUse('t2', 'Agent', { subagent_type: 'reviewer', prompt: SENTINEL, description: SENTINEL }),
				toolUse('t3', 'Write', { file_path: '/tmp/x', content: SENTINEL }),
			]),
			userLine(T0 + 2000, [toolResult('t1', SENTINEL, true), toolResult('t2', SENTINEL), toolResult('t3', SENTINEL)]),
			record('system', { subtype: 'compact_boundary', compactMetadata: { trigger: SENTINEL.length > 0 ? 'auto' : '' } }, T0 + 3000),
			assistant('m2', T0 + 4000, 'end_turn', [{ type: 'text', text: SENTINEL }]),
			'{"type":"user","message":{"content":"' + SENTINEL,
		])
		assert.ok(result.firstPrompt)
		const derived = {
			calls: result.calls,
			timeline: result.timeline,
			skills: result.skills,
			compactions: result.compactions,
			errors: result.errors,
			startedBy: result.startedBy,
			parseErrors: result.parseErrors,
			orca: buildOrcaJoin(result.firstPrompt.text, result.cwd),
			spec: specOf(result.firstPrompt.text),
		}
		assert.ok(derived.spec.features.includes('poteto_mode'))
		assert.equal(JSON.stringify(derived).includes(SENTINEL), false)
	})
})

describe('collect-gemini', () => {
	function stepAt(offsetMs: number): string {
		return new Date(T0 + offsetMs).toISOString()
	}

	function rawStep(index: number, offsetMs: number, type: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
		return { step_index: index, created_at: stepAt(offsetMs), type, ...fields }
	}

	function parsed(raw: Record<string, unknown>) {
		const step = parseStep(raw)
		assert.ok(step)
		return step
	}

	test('parseStep maps step types to roles and treats an unlisted model-sourced step as a tool', () => {
		const roleOf = (type: string, source: string | null) => parsed(rawStep(1, 0, type, source === null ? {} : { source })).role
		assert.equal(roleOf('PLANNER_RESPONSE', 'MODEL'), 'model')
		assert.equal(roleOf('USER_INPUT', 'USER'), 'user')
		assert.equal(roleOf('SYSTEM_MESSAGE', 'SYSTEM'), 'system')
		for (const noise of ['EPHEMERAL_MESSAGE', 'CONVERSATION_HISTORY', 'CHECKPOINT']) assert.equal(roleOf(noise, 'MODEL'), 'noise', noise)
		assert.equal(roleOf('VIEW_FILE', 'MODEL'), 'tool')
		assert.equal(roleOf('GENERIC', 'MODEL'), 'tool')
		assert.equal(roleOf('UNLISTED', 'USER'), 'noise')
		assert.equal(roleOf('UNLISTED', null), 'noise')
	})

	test('parseStep rejects a record without an index, a type, or a readable time', () => {
		assert.equal(parseStep('nope'), null)
		assert.equal(parseStep({ created_at: stepAt(0), type: 'USER_INPUT' }), null)
		assert.equal(parseStep({ step_index: 1, created_at: stepAt(0) }), null)
		assert.equal(parseStep({ step_index: 1, created_at: 'never', type: 'USER_INPUT' }), null)
	})

	test('parseStep classifies a user input by what Orca or the owner wrote', () => {
		const wake = (content: string) => parsed(rawStep(1, 0, 'USER_INPUT', { source: 'USER', content })).wake
		assert.deepEqual(wake('<USER_REQUEST>\nplease fix the widget'), { wake: 'human', detail: 'typed' })
		assert.deepEqual(wake('You are working inside Orca.'), { wake: 'dispatch', detail: 'dispatch' })
		assert.deepEqual(wake('<relay from="x">hi'), { wake: 'orca_message', detail: 'orca_inbox' })
		assert.deepEqual(wake('note\n──── From: coordinator'), { wake: 'orca_message', detail: 'orca_inbox' })
		assert.deepEqual(wake('<USER_REQUEST>\n[Orca note] context'), { wake: 'system', detail: 'orca_note' })
	})

	test('parseStep reads dispatch ids from a dispatch preamble only', () => {
		const dispatch = parsed(rawStep(1, 0, 'USER_INPUT', { source: 'USER', content: 'You are working inside Orca. Your task ID is: task_0123456789ab ctx_aabbccddeeff' }))
		assert.deepEqual(dispatch.dispatch, { taskIds: ['task_0123456789ab'], dispatchIds: ['ctx_aabbccddeeff'], orcaSessionId: null })
		const typed = parsed(rawStep(1, 0, 'USER_INPUT', { source: 'USER', content: 'see task_0123456789ab' }))
		assert.equal(typed.dispatch, null)
	})

	test('parseStep classifies harness envelopes by sender and keeps only real messages as wakes', () => {
		const wake = (sender: string, body: string) =>
			parsed(rawStep(1, 0, 'SYSTEM_MESSAGE', { source: 'SYSTEM', content: `[Message] timestamp=1 sender=${sender} priority=high content=${body}` })).wake
		assert.deepEqual(wake('system', 'hello'), { wake: 'system', detail: 'harness_notice' })
		assert.deepEqual(wake('11111111-2222-3333-4444-555555555555/task-3', 'timer fired'), { wake: 'scheduled', detail: 'timer' })
		assert.deepEqual(wake('11111111-2222-3333-4444-555555555555/task-3', 'Task id 3 finished'), { wake: 'task_notification', detail: 'task_result' })
		assert.deepEqual(wake('someone', 'hi'), { wake: 'unknown', detail: 'other_sender' })
		assert.equal(parsed(rawStep(1, 0, 'SYSTEM_MESSAGE', { source: 'SYSTEM', content: 'Work efficiently.' })).wake, null)
	})

	test('parseStep reads planner usage and ignores usage on other roles or when a counter is missing', () => {
		const usage = { input_tokens: 100, cache_read_tokens: 900, output_tokens: 20 }
		assert.deepEqual(parsed(rawStep(1, 0, 'PLANNER_RESPONSE', { source: 'MODEL', ...usage })).usage, { input: 100, cacheRead: 900, output: 20 })
		assert.equal(parsed(rawStep(1, 0, 'PLANNER_RESPONSE', { source: 'MODEL', input_tokens: 1 })).usage, null)
		assert.equal(parsed(rawStep(1, 0, 'VIEW_FILE', { source: 'MODEL', ...usage })).usage, null)
	})

	test('parseStep reads shell and skill intents from tool calls, decoding JSON-encoded arguments', () => {
		const step = parsed(
			rawStep(1, 0, 'PLANNER_RESPONSE', {
				source: 'MODEL',
				tool_calls: [
					{ name: 'run_command', args: { CommandLine: JSON.stringify('gh pr checks 3 && sleep 20') } },
					{ name: 'run_command', args: { CommandLine: '"sleep 5' } },
					{ name: 'view_file', args: { AbsolutePath: JSON.stringify('/home/dev/skills/my-skill/SKILL.md') } },
					{ name: 'view_file', args: { AbsolutePath: JSON.stringify('/home/dev/notes/plain.txt') } },
					{ args: {} },
				],
			}),
		)
		assert.equal(step.tools.length, 4)
		assert.deepEqual(step.tools[0].shell, { program: 'gh', sleepSec: 20, sub: 'pr checks' })
		assert.equal(step.tools[1].shell?.sleepSec, 5)
		assert.equal(step.tools[2].skill, 'my-skill')
		assert.equal(step.tools[3].skill, null)
	})

	test('parseStep reads status flags and counts truncated content at its original size', () => {
		assert.equal(parsed(rawStep(1, 0, 'GENERIC', { source: 'MODEL', status: 'ERROR' })).isError, true)
		assert.equal(parsed(rawStep(1, 0, 'GENERIC', { source: 'MODEL', error: {} })).isError, true)
		assert.equal(parsed(rawStep(1, 0, 'GENERIC', { source: 'MODEL', status: 'RUNNING' })).running, true)
		assert.equal(parsed(rawStep(1, 0, 'GENERIC', { source: 'MODEL', content: 'abc<truncated 100 bytes>' })).chars, 103)
		assert.equal(parsed(rawStep(1, 0, 'GENERIC', { source: 'MODEL', content: 'abc' })).chars, 3)
	})

	function transcript(raws: Record<string, unknown>[]) {
		return { sessionId: 'gemini-sess-1', file: '/home/dev/.gemini/antigravity-cli/brain/gemini-sess-1/transcript.jsonl', steps: raws.map(parsed), badLines: [] }
	}

	const usage = (input: number, cacheRead: number, output: number) => ({ input_tokens: input, cache_read_tokens: cacheRead, output_tokens: output })

	test('buildSession counts uncached as input and prompt as input plus cache read', () => {
		const session = buildSession(
			transcript([
				rawStep(0, 0, 'USER_INPUT', { source: 'USER', content: 'go' }),
				rawStep(1, 5000, 'PLANNER_RESPONSE', { source: 'MODEL', model: 'gm-a', ...usage(100, 900, 20) }),
			]),
			undefined,
			[],
		)
		assert.ok(session)
		assert.deepEqual(
			session.requests.map((r) => [r.promptTokens, r.cacheReadTokens, r.outputTokens, r.model]),
			[[1000, 900, 20, 'gm-a']],
		)
		assert.deepEqual(session.threads[0].models[0].tokens, { uncached: 100, cacheRead: 900, cacheWrite5m: 0, cacheWrite1h: 0, output: 20, reasoning: 0 })
		assert.equal(session.provider, 'gemini')
		assert.equal(buildSession({ sessionId: 's', file: 'f', steps: [], badLines: [] }, undefined, []), null)
	})

	test('buildSession gives a planner with no model the nearest earlier planner model, else the nearest later one', () => {
		const session = buildSession(
			transcript([
				rawStep(0, 0, 'USER_INPUT', { source: 'USER', content: 'go' }),
				rawStep(1, 5000, 'PLANNER_RESPONSE', { source: 'MODEL', ...usage(10, 0, 1) }),
				rawStep(2, 10_000, 'PLANNER_RESPONSE', { source: 'MODEL', model: 'gm-b', ...usage(10, 0, 1) }),
				rawStep(3, 15_000, 'PLANNER_RESPONSE', { source: 'MODEL', ...usage(10, 0, 1) }),
			]),
			undefined,
			[],
		)
		assert.deepEqual(session?.requests.map((r) => r.model), ['gm-b', 'gm-b', 'gm-b'])
	})

	test('buildSession pairs a planner tool call with its tool step and ends a wait at the next wake', () => {
		const session = buildSession(
			transcript([
				rawStep(0, 0, 'USER_INPUT', { source: 'USER', content: '<USER_REQUEST>\nfix it' }),
				rawStep(1, 5000, 'PLANNER_RESPONSE', {
					source: 'MODEL',
					model: 'gm-a',
					...usage(100, 900, 20),
					tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('sleep 20') } }],
				}),
				rawStep(2, 15_000, 'RUN_COMMAND', { source: 'MODEL', content: 'output' }),
				rawStep(3, 30_000, 'PLANNER_RESPONSE', { source: 'MODEL', ...usage(100, 900, 40) }),
				rawStep(4, 30 * MIN, 'USER_INPUT', { source: 'USER', content: '<USER_REQUEST>\nnext' }),
			]),
			undefined,
			[],
		)
		assert.ok(session)
		assert.equal(session.toolCalls.length, 1)
		assert.equal(session.toolCalls[0].tool, 'run_command')
		assert.equal(session.toolCalls[0].program, 'sleep')
		assert.equal(session.toolCalls[0].sleepSec, 20)
		const wait = session.timeline.find((s) => s.state === 'wait_input')
		assert.ok(wait)
		assert.equal(wait.wokenBy, 'human')
		assert.equal(wait.wakeDetail, 'typed')
		assert.equal(wait.end, T0 + 30 * MIN)
		assert.ok(wait.start > T0 + 30_000 && wait.start <= T0 + 90_000, 'the wait starts shortly after the last model step')
		for (let i = 1; i < session.timeline.length; i++) assert.ok(session.timeline[i].start >= session.timeline[i - 1].end, 'slices do not overlap')
		assert.equal(session.startedAt, T0)
	})

	test('buildSession records a skill read and a tool error on the step that did it', () => {
		const session = buildSession(
			transcript([
				rawStep(0, 0, 'USER_INPUT', { source: 'USER', content: 'go' }),
				rawStep(1, 5000, 'PLANNER_RESPONSE', {
					source: 'MODEL',
					...usage(10, 0, 1),
					tool_calls: [{ name: 'view_file', args: { AbsolutePath: JSON.stringify('/home/dev/skills/my-skill/SKILL.md') } }],
				}),
				rawStep(2, 8000, 'VIEW_FILE', { source: 'MODEL', status: 'ERROR' }),
				rawStep(3, 12_000, 'PLANNER_RESPONSE', { source: 'MODEL', ...usage(10, 0, 1) }),
			]),
			undefined,
			[],
		)
		assert.deepEqual(session?.skills.map((s) => s.name), ['my-skill'])
		assert.deepEqual(session?.errors.map((e) => e.kind), ['tool_error'])
		assert.equal(session?.toolCalls[0].isError, true)
	})

	test('buildSession names a bot chat from the workspace of the conversation and a worker from its dispatch', () => {
		const chat = buildSession(
			transcript([rawStep(0, 0, 'USER_INPUT', { source: 'USER', content: 'hi' })]),
			{ cwd: '/home/dev/.orca/bots/helper' },
			[],
		)
		assert.equal(chat?.project, 'bot:helper')
		assert.equal(chat?.orca.role, 'bot_chat')
		assert.equal(chat?.orca.bot, 'helper')
		const worker = buildSession(
			transcript([rawStep(0, 0, 'USER_INPUT', { source: 'USER', content: 'You are working inside Orca. Your task ID is: task_0123456789ab' })]),
			{ cwd: '/home/dev/orca/workspaces/widgets/fix-1' },
			[],
		)
		assert.equal(worker?.project, 'widgets')
		assert.equal(worker?.worktree, 'fix-1')
		assert.equal(worker?.orca.role, 'worker')
		assert.deepEqual(worker?.orca.taskIds, ['task_0123456789ab'])
	})

	test('a session built from steps whose text holds a sentinel carries none of it', () => {
		const session = buildSession(
			transcript([
				rawStep(0, 0, 'USER_INPUT', { source: 'USER', content: `You are working inside Orca. ${SENTINEL}` }),
				rawStep(1, 5000, 'PLANNER_RESPONSE', {
					source: 'MODEL',
					model: 'gm-a',
					content: SENTINEL,
					thinking: SENTINEL,
					...usage(10, 0, 1),
					tool_calls: [
						{ name: 'run_command', args: { CommandLine: JSON.stringify(`echo ${SENTINEL} && gh pr ${SENTINEL}`) } },
						{ name: 'view_file', args: { AbsolutePath: JSON.stringify(`/home/dev/notes/${SENTINEL}.txt`) } },
					],
				}),
				rawStep(2, 8000, 'RUN_COMMAND', { source: 'MODEL', content: SENTINEL }),
				rawStep(3, 9000, 'VIEW_FILE', { source: 'MODEL', content: SENTINEL }),
				rawStep(4, 12_000, 'SYSTEM_MESSAGE', { source: 'SYSTEM', content: `[Message] timestamp=1 sender=system priority=high content=${SENTINEL}` }),
			]),
			{ cwd: '/home/dev/orca/workspaces/widgets/fix-1' },
			[],
		)
		assert.ok(session)
		assert.equal(JSON.stringify(session).includes(SENTINEL), false)
	})

	test('buildSession returns no session for a transcript of only noise', () => {
		const session = buildSession(transcript([rawStep(0, 0, 'EPHEMERAL_MESSAGE', { source: 'SYSTEM', content: 'reminder' })]), undefined, [])
		assert.equal(session, null)
	})

	test('readQuotaEvents keeps a rejection of each session when the log lines are seconds apart, and merges the two lines of one rejection', async () => {
		const day = new Date()
		day.setDate(day.getDate() - 1)
		day.setHours(12, 0, 0, 0)
		const base = day.getTime()
		const idA = 'aaaaaaaa-1111-2222-3333-444444444444'
		const idB = 'bbbbbbbb-1111-2222-3333-444444444444'
		const sessionAt = (sessionId: string) =>
			buildSession(
				{ sessionId, file: 'f', steps: [parsed(rawStep(0, base - T0, 'USER_INPUT', { source: 'USER', content: 'go' })), parsed(rawStep(1, base - T0 + 60_000, 'PLANNER_RESPONSE', { source: 'MODEL', model: 'gm-a', ...usage(1, 0, 1) }))], badLines: [] },
				undefined,
				[],
			)!
		const stamp = (seconds: number) => `E${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')} 12:00:${String(seconds).padStart(2, '0')}.000 1 executor.go:1]`
		const { mkdirSync } = await import('node:fs')
		await withTempDir(async (home) => {
			mkdirSync(join(home, 'antigravity-cli', 'log'), { recursive: true })
			writeFileSync(
				join(home, 'antigravity-cli', 'log', 'cli.log'),
				[
					`${stamp(10)} agent executor error: ResourceExhausted session ${idA}`,
					`${stamp(12)} agent executor error: ResourceExhausted session ${idB}`,
					`${stamp(13)} generating and executing: ResourceExhausted Resets in 5m session ${idA}`,
					`${stamp(40)} ResourceExhausted session ${idA}`,
				].join('\n'),
			)
			const events = await readQuotaEvents(0, [sessionAt(idA), sessionAt(idB)], home)
			assert.deepEqual(events.map((event) => [event.sessionId === idA ? 'A' : event.sessionId === idB ? 'B' : null, event.method]), [['A', 'id_on_line'], ['B', 'id_on_line'], ['A', 'id_on_line']])
			// A's continuation at second 13 merges into A's first line and supplies the reset countdown that line lacked.
			assert.equal(events[0].at, base + 10_000)
			assert.equal(events[0].resetsAtMs, base + 13_000 + 5 * MIN)
			assert.equal(events[1].resetsAtMs, null)
		})
	})
})

describe('collect-orca', () => {
	test('parseOrcaTime reads numbers, digit strings, SQLite UTC text, and ISO text with or without a zone', () => {
		assert.equal(parseOrcaTime(1_700_000_000_000), 1_700_000_000_000)
		assert.equal(parseOrcaTime('1700000000000'), 1_700_000_000_000)
		assert.equal(parseOrcaTime('2026-11-25 12:00:00'), T0)
		assert.equal(parseOrcaTime('2026-11-25T12:00:00Z'), T0)
		assert.equal(parseOrcaTime('2026-11-25T14:00:00+02:00'), T0)
		assert.equal(parseOrcaTime(''), null)
		assert.equal(parseOrcaTime('garbage'), null)
		assert.equal(parseOrcaTime(Number.NaN), null)
		assert.equal(parseOrcaTime(null), null)
	})

	test('orcaJson refuses any command outside the read-only list before it launches anything', async () => {
		const launched: string[][] = []
		const exec = async (args: string[]) => {
			launched.push(args)
			return { stdout: JSON.stringify({ ok: true, result: { items: [] } }) }
		}
		for (const args of [['worktree', 'create', 'x'], ['bot', 'item', 'listx'], ['repo', 'remove', 'y'], ['bot']]) {
			await assert.rejects(orcaJson(args, exec), /^Error: refusing non-read-only orca command/, args.join(' '))
		}
		assert.deepEqual(launched, [])
		const allowed = await orcaJson(['bot', 'item', 'list', '--bot', 'helper'], exec)
		assert.deepEqual(allowed, { ok: true, result: { items: [] }, code: null })
		assert.deepEqual(launched, [['bot', 'item', 'list', '--bot', 'helper', '--json']])
	})

	test('orcaJson reads the JSON error that a failed lookup prints with a non-zero exit', async () => {
		const exec = async () => {
			throw Object.assign(new Error('exit 1'), { stdout: JSON.stringify({ ok: false, error: { code: 'not_found' } }) })
		}
		assert.deepEqual(await orcaJson(['bot', 'item', 'show', '9'], exec), { ok: false, result: {}, code: 'not_found' })
		const silent = async () => {
			throw new Error('spawn orca ENOENT')
		}
		await assert.rejects(orcaJson(['bot', 'item', 'show', '9'], silent), /ENOENT/)
	})

	test('endpointKind names the class of a message endpoint by its prefix', () => {
		const cases: [string, string][] = [
			['orca_session_id:abc', 'session'],
			['dispatch:d1', 'dispatch'],
			['run:r1', 'run'],
			['orca:system', 'system'],
			['structured', 'structured'],
			['term_12', 'terminal'],
			['someone', 'other'],
			['', 'other'],
		]
		for (const [endpoint, kind] of cases) assert.equal(endpointKind(endpoint), kind, endpoint)
	})

	function raw(id: string, at: number, kind: string, actor: string, data: Record<string, unknown> = {}): Record<string, unknown> {
		return { id, at, kind, actor: { kind: actor }, data }
	}

	test('mapItemEvents maps raw kind and actor to an event kind and counts characters of the text it drops', () => {
		const events = mapItemEvents([
			raw('ev_1', 1000, 'made', 'bot', { title: 'abc', description: 'de', doneMeans: 'f', status: 'ready' }),
			raw('ev_2', 2000, 'commented', 'bot', { text: 'hello' }),
			raw('ev_3', 3000, 'commented', 'bot', { text: 'hi', ask: 'why' }),
			raw('ev_4', 4000, 'commented', 'owner', { text: 'because', answers: 'ev_3' }),
			raw('ev_5', 5000, 'edited', 'owner', { fields: { title: { from: 'old', to: 'newer' } } }),
			raw('ev_6', 6000, 'surprise', 'bot'),
		])
		assert.deepEqual(
			events.map((e) => [e.id, e.kind, e.chars, e.actor]),
			[
				['ev_1', 'made', 6, 'bot'],
				['ev_2', 'bot_note', 5, 'bot'],
				['ev_3', 'question', 5, 'bot'],
				['ev_4', 'owner_reply', 7, 'owner'],
				['ev_5', 'other', 5, 'owner'],
				['ev_6', 'other', 0, 'bot'],
			],
		)
		assert.equal(events[0].to, 'ready')
		assert.equal(events[3].answers, 'ev_3')
	})

	test('mapItemEvents separates owner moves from other moves, keeps the transition, and emits a wait_set for a note', () => {
		const events = mapItemEvents([
			raw('ev_1', 1000, 'status', 'owner', { from: 'ready', to: 'working', cause: 'answer' }),
			raw('ev_2', 2000, 'status', 'bot', { from: 'working', to: 'waiting', note: 'blocked on review' }),
		])
		assert.deepEqual(
			events.map((e) => [e.id, e.kind, e.from ?? null, e.to ?? null, e.cause ?? null, e.chars]),
			[
				['ev_1', 'owner_status', 'ready', 'working', 'answer', 0],
				['ev_2', 'status', 'working', 'waiting', null, 0],
				['ev_2:wait', 'wait_set', null, 'waiting', null, 'blocked on review'.length],
			],
		)
	})

	test('mapItemEvents splits a link event into one event per link and orders events by the number in their id', () => {
		const events = mapItemEvents([
			raw('ev_10', 3000, 'status', 'bot', { to: 'done' }),
			raw('ev_9', 2000, 'linked', 'bot', { links: ['dispatch:d1', 'pr:acme/widgets#4'] }),
			raw('ev_2', 1000, 'made', 'bot', {}),
		])
		assert.deepEqual(
			events.map((e) => [e.id, e.kind, e.ref ?? null]),
			[
				['ev_2', 'made', null],
				['ev_9', 'linked', 'dispatch:d1'],
				['ev_9:1', 'linked', 'pr:acme/widgets#4'],
				['ev_10', 'status', null],
			],
		)
	})

	test('mapItemEvents skips a record with no id or time and defaults a missing kind to other', () => {
		const events = mapItemEvents([{ at: 1, kind: 'made' }, { id: 'ev_1', kind: 'made' }, { id: 'ev_2', at: 5, data: {} }])
		assert.deepEqual(events.map((e) => [e.id, e.kind, e.actor]), [['ev_2', 'other', 'unknown']])
	})

	test('mapItemEvents keeps no title, description, comment, question, or note text', () => {
		const events = mapItemEvents([
			raw('ev_1', 1000, 'made', 'bot', { title: SENTINEL, description: SENTINEL, doneMeans: SENTINEL, status: 'ready' }),
			raw('ev_2', 2000, 'commented', 'bot', { text: SENTINEL, ask: SENTINEL }),
			raw('ev_3', 3000, 'commented', 'owner', { text: SENTINEL, answers: 'ev_2' }),
			raw('ev_4', 4000, 'status', 'bot', { to: 'waiting', note: SENTINEL }),
			raw('ev_5', 5000, 'edited', 'owner', { fields: { title: { from: SENTINEL, to: SENTINEL } } }),
		])
		assert.ok(events.length >= 6)
		assert.equal(JSON.stringify(events).includes(SENTINEL), false)
	})

	function event(id: string, at: number, kind: string, extra: Partial<ItemEvent> = {}): ItemEvent {
		return { id, at, kind, chars: 0, actor: 'bot', ...extra }
	}

	function item(over: Partial<ItemFact> = {}): ItemFact {
		return { number: 1, uid: 'item-1', bot: 'helper', project: 'other', status: 'working', chatId: null, createdAt: 0, events: [], dispatchIds: [], prs: [], ...over }
	}

	test('statusPeriods ends a needs_you period at the owner reply and remembers a question that came first', () => {
		const periods = statusPeriods(
			item({
				events: [
					event('ev_1', 0, 'made', { to: 'ready' }),
					event('ev_2', 100, 'question'),
					event('ev_3', 110, 'status', { to: 'needs_you' }),
					event('ev_4', 500, 'owner_reply', { actor: 'owner' }),
					event('ev_5', 900, 'status', { to: 'working', actor: 'orca' }),
				],
			}),
		)
		assert.deepEqual(
			periods.map((p) => [p.status, p.start, p.end, p.endedBy, p.endKind]),
			[
				['ready', 0, 110, 'bot', 'status'],
				['needs_you', 110, 500, 'owner', 'owner_reply'],
				['working', 900, null, null, null],
			],
		)
		assert.equal(periods[1].questionBefore, 100)
		assert.equal(periods[1].startedBy, 'bot')
	})

	test('statusPeriods ignores a move to the status the item is already in and ends a period at the status move when nobody replied', () => {
		const periods = statusPeriods(
			item({
				events: [
					event('ev_1', 0, 'status', { to: 'waiting' }),
					event('ev_2', 50, 'status', { to: 'waiting' }),
					event('ev_3', 200, 'owner_status', { to: 'working', actor: 'owner' }),
				],
			}),
		)
		assert.deepEqual(
			periods.map((p) => [p.status, p.start, p.end, p.endedBy]),
			[
				['waiting', 0, 200, 'owner'],
				['working', 200, null, null],
			],
		)
	})

	test('statusPeriods ends a needs_you wait at the owner reply even when no status move follows', () => {
		const periods = statusPeriods(
			item({
				events: [
					event('ev_1', 1000, 'status', { to: 'needs_you' }),
					event('ev_2', 1300, 'owner_reply', { actor: 'owner' }),
				],
			}),
		)
		assert.deepEqual(
			periods.map((p) => [p.status, p.start, p.end, p.endedBy, p.endKind]),
			[['needs_you', 1000, 1300, 'owner', 'owner_reply']],
		)
		assert.equal(periodMsInWindow(periods[0], 0, 5000), 300)
	})

	test('statusPeriods keeps the reply as the end when a status move follows it', () => {
		const periods = statusPeriods(
			item({
				events: [
					event('ev_1', 1000, 'status', { to: 'needs_you' }),
					event('ev_2', 1300, 'owner_reply', { actor: 'owner' }),
					event('ev_3', 1310, 'owner_status', { to: 'working', actor: 'owner', cause: 'answer' }),
				],
			}),
		)
		assert.deepEqual(
			periods.map((p) => [p.status, p.start, p.end, p.endKind]),
			[
				['needs_you', 1000, 1300, 'owner_reply'],
				['working', 1310, null, null],
			],
		)
	})

	test('statusPeriods does not end a waiting period at an owner reply', () => {
		const periods = statusPeriods(
			item({
				events: [event('ev_1', 1000, 'status', { to: 'waiting' }), event('ev_2', 1300, 'owner_reply', { actor: 'owner' })],
			}),
		)
		assert.equal(periods[0].end, null)
	})

	test('periodMsInWindow clips a period to the window start and closes an open one at now', () => {
		assert.equal(periodMsInWindow({ start: 100, end: 400 }, 0, 1000), 300)
		assert.equal(periodMsInWindow({ start: 100, end: 400 }, 250, 1000), 150)
		assert.equal(periodMsInWindow({ start: 100, end: 400 }, 400, 1000), null)
		assert.equal(periodMsInWindow({ start: 100, end: null }, 250, 1000), 750)
		assert.equal(periodMsInWindow({ start: 100, end: 2000 }, 0, 1000), 900)
		assert.equal(periodMsInWindow({ start: 1500, end: null }, 0, 1000), null)
		assert.equal(periodMsInWindow({ start: 1500, end: 1800 }, 0, 1000), null)
		assert.equal(periodMsInWindow({ start: 500, end: 500 }, 0, 1000), null)
	})

	test('windowedWaits clips each wait to the window and leaves out waits with no overlap', () => {
		const waits = windowedWaits(
			[
				item({
					number: 2,
					events: [event('ev_1', 100, 'status', { to: 'needs_you' }), event('ev_2', 700, 'owner_reply', { actor: 'owner' })],
				}),
				item({
					number: 1,
					events: [
						event('ev_3', 50, 'status', { to: 'waiting' }),
						event('ev_4', 150, 'status', { to: 'working' }),
						event('ev_5', 800, 'status', { to: 'needs_you' }),
					],
				}),
			],
			500,
			1000,
		)
		assert.deepEqual(
			waits.map((w) => [w.item.number, w.period.status, w.ms]),
			[
				[1, 'needs_you', 200],
				[2, 'needs_you', 200],
			],
		)
	})

	test('itemTouchesWindow keeps an item that is still waiting on someone, whatever its last update', () => {
		const base = { createdAt: 10, updatedAt: 20, events: [] as ItemEvent[] }
		assert.equal(itemTouchesWindow({ ...base, status: 'done' }, 100), false)
		assert.equal(itemTouchesWindow({ ...base, status: 'needs_you' }, 100), true)
		assert.equal(itemTouchesWindow({ ...base, status: 'waiting' }, 100), true)
		assert.equal(itemTouchesWindow({ ...base, status: 'done', createdAt: 100 }, 100), true)
		assert.equal(itemTouchesWindow({ ...base, status: 'done', updatedAt: 150 }, 100), true)
		assert.equal(itemTouchesWindow({ ...base, status: 'done', events: [event('ev_1', 120, 'bot_note')] }, 100), true)
	})

	function showPage(events: unknown[], nextCursor: string | null) {
		return {
			ok: true,
			code: null,
			result: {
				item: { uid: 'u1', status: 'done', createdAt: 5, updatedAt: 9, owner: { botId: 'b1' } },
				events,
				nextCursor,
			},
		}
	}

	test('showItem reads every page of an item and maps its events', async () => {
		const seen: string[][] = []
		const pages = [
			showPage([raw('ev_1', 5, 'made', 'bot', { status: 'ready' })], 'ev_1'),
			showPage([raw('ev_2', 6, 'status', 'bot', { to: 'done' })], null),
		]
		const found = await showItem(4, new Map([['b1', 'helper']]), async (args) => {
			seen.push([...args])
			return pages[seen.length - 1]
		})
		assert.equal(found?.bot, 'helper')
		assert.deepEqual(found?.events.map((e) => e.id), ['ev_1', 'ev_2'])
		assert.deepEqual(seen, [['bot', 'item', 'show', '4'], ['bot', 'item', 'show', '4', '--after', 'ev_1']])
	})

	test('showItem throws, naming the item, when a successful lookup has no valid uid or createdAt', async () => {
		const noUid = { ok: true, code: null, result: { item: { createdAt: 5 }, events: [], nextCursor: null } }
		const noCreated = { ok: true, code: null, result: { item: { uid: 'u1' }, events: [], nextCursor: null } }
		for (const page of [noUid, noCreated]) {
			await assert.rejects(showItem(8, new Map(), async () => page), /orca bot item show 8 returned no valid uid or createdAt/)
		}
	})

	test('readAutomations leaves runs out for an automation whose run lookup failed and keeps [] for an empty success', async () => {
		const call = async (args: readonly string[]) => {
			if (args[1] === 'list') {
				return { ok: true, code: null, result: { automations: [{ id: 'a1', rrule: 'x' }, { id: 'a2', rrule: 'x' }, { id: 'a3', rrule: 'x' }] } }
			}
			const id = args[args.indexOf('--id') + 1]
			if (id === 'a1') return { ok: false, code: 'internal', result: {} }
			if (id === 'a2') return { ok: true, code: null, result: { runs: [] } }
			return { ok: true, code: null, result: { runs: [{ scheduledFor: 5, status: 'ok' }] } }
		}
		const automations = await readAutomations(new Set(), call)
		assert.deepEqual(automations.map((a) => [a.id, a.runs ?? null]), [['a1', null], ['a2', []], ['a3', [{ at: 5, status: 'ok' }]]])
		const crashing = async (args: readonly string[]) => {
			if (args[1] === 'runs') throw new Error('spawn orca ENOENT\nextra')
			return { ok: true, code: null, result: { automations: [{ id: 'a9', rrule: 'x' }] } }
		}
		assert.deepEqual((await readAutomations(new Set(), crashing)).map((a) => [a.id, a.runs ?? null]), [['a9', null]])
		await assert.rejects(readAutomations(new Set(), async () => ({ ok: false, code: 'internal', result: {} })), /orca automations list failed/)
	})

	test('showItem returns null for not_found and throws for any other failure, naming the item and page', async () => {
		const failing = (code: string | null) => async () => ({ ok: false, code, result: {} })
		assert.equal(await showItem(7, new Map(), failing('not_found')), null)
		await assert.rejects(showItem(7, new Map(), failing('invalid_argument')), /orca bot item show 7 failed on page 1 \(invalid_argument\)/)
		await assert.rejects(showItem(7, new Map(), failing(null)), /orca bot item show 7 failed on page 1$/)
		let calls = 0
		await assert.rejects(
			showItem(7, new Map(), async () => {
				calls += 1
				return calls === 1 ? showPage([raw('ev_1', 5, 'made', 'bot')], 'ev_1') : { ok: false, code: 'not_found', result: {} }
			}),
			/orca bot item show 7 failed on page 2 \(not_found\)/,
		)
	})

	function dispatch(id: string, repo: string | null): DispatchFact {
		return { id, taskId: 't', status: 'done', failures: 0, retryOf: null, originRef: null, workerOrcaSessionId: null, coordinatorOrcaSessionId: null, agent: null, model: null, createdAt: 0, settledAt: null, specChars: null, repo }
	}

	function rawItem(over: Record<string, unknown> = {}) {
		return { number: 3, uid: 'item-3', bot: 'helper', status: 'working', chatId: null, createdAt: 10, updatedAt: 20, links: [], title: '', events: [], ...over } as Parameters<typeof buildItem>[0]
	}

	const repos = { nameById: new Map([['r1', 'widgets'], ['r2', 'gadgets']]), names: ['widgets', 'gadgets'] }

	test('buildItem names the project from the most frequent PR repo, then dispatch repos, then the title', () => {
		const byPr = buildItem(
			rawItem({ links: [{ kind: 'pr', ref: 'acme/widgets#4' }, { kind: 'pr', ref: 'acme/widgets#5' }, { kind: 'pr', ref: 'acme/gadgets#9' }] }),
			new Map(),
			repos,
		)
		assert.equal(byPr.project, 'widgets')
		assert.deepEqual(byPr.prs, [
			{ repo: 'acme/widgets', number: 4 },
			{ repo: 'acme/widgets', number: 5 },
			{ repo: 'acme/gadgets', number: 9 },
		])
		const byDispatch = buildItem(rawItem({ links: [{ kind: 'dispatch', ref: 'd1' }] }), new Map([['d1', dispatch('d1', 'gadgets')]]), repos)
		assert.equal(byDispatch.project, 'gadgets')
		assert.deepEqual(byDispatch.dispatchIds, ['d1'])
		assert.equal(buildItem(rawItem({ title: 'Fix the GADGETS page' }), new Map(), repos).project, 'gadgets')
		assert.equal(buildItem(rawItem({ title: 'Something else' }), new Map(), repos).project, 'other')
	})

	test('buildItem reads the title to find a repo and never stores it', () => {
		const built = buildItem(rawItem({ title: `${SENTINEL} widgets` }), new Map(), repos)
		assert.equal(built.project, 'widgets')
		assert.equal(JSON.stringify(built).includes(SENTINEL), false)
	})
})

describe('report-sessions', () => {
	const SINCE = T0
	const RANGE: Range = { since: SINCE, until: SINCE + HOUR }

	function tokens(over: Partial<TokenTotals> = {}): TokenTotals {
		return { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0, ...over }
	}

	function request(at: number, over: Partial<RequestPoint> = {}): RequestPoint {
		return { at, thread: 0, model: 'claude-opus-5-5', costUsd: 1, promptTokens: 100, cacheReadTokens: 50, outputTokens: 10, skill: null, ...over }
	}

	function thread(over: Partial<ThreadFact> = {}): ThreadFact {
		return {
			threadId: 'thread-0',
			kind: 'main',
			agentType: null,
			parentToolUseId: null,
			startedAt: SINCE,
			endedAt: SINCE + 30 * MIN,
			models: [],
			requests: 0,
			firstPromptTokens: 100,
			maxPromptTokens: 100,
			compactions: 0,
			cacheBreaks: 0,
			cacheWasteUsd: 0,
			...over,
		}
	}

	function session(over: Partial<SessionFact> = {}): SessionFact {
		return {
			provider: 'claude',
			sessionId: 'ffffffff-0000-0000-0000-000000000000',
			file: '/home/dev/session.jsonl',
			cwd: null,
			project: 'other',
			worktree: null,
			branch: null,
			startedAt: SINCE,
			endedAt: SINCE + 30 * MIN,
			orca: { taskIds: [], dispatchIds: [], orcaSessionId: null, role: 'plain', bot: null },
			firstUserChars: 0,
			catalogSkills: null,
			threads: [thread()],
			requests: [],
			toolCalls: [],
			timeline: [],
			skills: [],
			compactions: [],
			cacheBreaks: [],
			errors: [],
			...over,
		}
	}

	const agentCall: ToolCall = {
		thread: 0,
		tool: 'Agent',
		start: SINCE + 10 * MIN,
		end: SINCE + 15 * MIN,
		subagentType: 'reviewer',
		subagentModel: 'sonnet-x',
		resultChars: 400,
		isError: false,
	}

	const sessionA = session({
		provider: 'claude',
		sessionId: 'aaaaaaaa-0000-0000-0000-000000000001',
		project: 'other',
		worktree: 'fix-1',
		orca: { taskIds: ['task_0123456789ab'], dispatchIds: ['d1'], orcaSessionId: null, role: 'worker', bot: null },
		catalogSkills: 10,
		spec: { chars: 1000, headings: 2, features: ['poteto_mode', 'no_merge', 'one_pr_per_ticket'] },
		threads: [
			thread({ models: [{ model: 'claude-opus-5-5', requests: 3, tokens: tokens({ uncached: 150, cacheRead: 150, output: 30 }), costUsd: 3 }], requests: 3 }),
			thread({
				threadId: 'thread-1',
				kind: 'subagent',
				agentType: 'reviewer',
				startedAt: SINCE + 11 * MIN,
				endedAt: SINCE + 25 * MIN,
				models: [{ model: 'claude-sonnet-5-5', requests: 2, tokens: tokens({ uncached: 100, cacheRead: 100, output: 20 }), costUsd: 1 }],
				requests: 2,
			}),
		],
		requests: [
			request(SINCE + 1 * MIN, { skill: 'sk-a' }),
			request(SINCE + 2 * MIN, { skill: 'sk-a' }),
			request(SINCE + 3 * MIN),
			request(SINCE + 21 * MIN, { thread: 1, model: 'claude-sonnet-5-5', costUsd: 0.5 }),
			request(SINCE + 22 * MIN, { thread: 1, model: 'claude-sonnet-5-5', costUsd: 0.5 }),
		],
		toolCalls: [agentCall],
		timeline: [
			{ state: 'model', start: SINCE, end: SINCE + 10 * MIN, model: 'claude-opus-5-5' },
			{ state: 'tool', start: SINCE + 10 * MIN, end: SINCE + 15 * MIN, call: 0 },
		],
		skills: [{ name: 'sk-a', at: SINCE + 1 * MIN, thread: 0 }],
	})

	const sessionB = session({
		provider: 'codex',
		sessionId: 'bbbbbbbb-0000-0000-0000-000000000002',
		project: 'bot:helper',
		startedAt: SINCE - 10 * MIN,
		orca: { taskIds: [], dispatchIds: [], orcaSessionId: null, role: 'bot_chat', bot: 'helper' },
		catalogSkills: 99,
		codex: { originator: null, source: 'cli', threadSource: 'user', parentSessionId: null, oneShot: false, kind: 'review', planType: null, windowBurn: [], hitLimit: false, limitHits: [], badLines: [] },
		threads: [
			thread({
				threadId: 'codex-thread',
				startedAt: SINCE - 10 * MIN,
				models: [{ model: 'gpt-test', requests: 3, tokens: tokens({ uncached: 300, cacheRead: 700, output: 30 }), costUsd: 10.5 }],
				requests: 3,
			}),
		],
		requests: [
			request(SINCE - 5 * MIN, { model: 'gpt-test', costUsd: 10, promptTokens: 200, cacheReadTokens: 100, outputTokens: 10 }),
			request(SINCE + 1 * MIN, { model: 'gpt-test', costUsd: 0.25, promptTokens: 400, cacheReadTokens: 300, outputTokens: 10 }),
			request(SINCE + 2 * MIN, { model: 'gpt-test', costUsd: 0.25, promptTokens: 400, cacheReadTokens: 300, outputTokens: 10 }),
		],
		timeline: [{ state: 'model', start: SINCE - 10 * MIN, end: SINCE + 10 * MIN, model: 'gpt-test' }],
	})

	function file(provider: 'claude' | 'codex' | 'gemini', sessions: SessionFact[]): SessionsFile {
		return { provider, collectedAt: SINCE + HOUR, since: SINCE, sessions }
	}

	const orcaFile: OrcaFile = {
		collectedAt: SINCE + HOUR,
		since: SINCE,
		items: [],
		dispatches: [{ ...dispatchOf('d1'), agent: 'claude', specChars: 1200 }],
		messages: [
			message({ at: SINCE + MIN, type: 'status', fromKind: 'dispatch', toKind: 'session' }),
			message({ at: SINCE + 2 * MIN, type: 'ask', fromKind: 'session', toKind: 'dispatch' }),
			message({ at: SINCE - HOUR, type: 'status', fromKind: 'dispatch', toKind: 'session' }),
		],
		sessionMap: [],
		automations: [],
	}

	function dispatchOf(id: string): DispatchFact {
		return { id, taskId: 't', status: 'done', failures: 0, retryOf: null, originRef: null, workerOrcaSessionId: null, coordinatorOrcaSessionId: null, agent: null, model: null, createdAt: SINCE, settledAt: null, specChars: null }
	}

	function message(over: Partial<OrcaMessage>): OrcaMessage {
		return { at: SINCE, type: 'status', fromOrcaSessionId: null, toOrcaSessionId: null, taskId: null, dispatchId: 'd1', chars: 10, ...over }
	}

	const files: Files = { claude: file('claude', [sessionA]), codex: file('codex', [sessionB]), gemini: null, orca: orcaFile }

	test('buildViews clips a session to the range and drops one with no request in it', () => {
		const outside = session({ sessionId: 'cccccccc-0000-0000-0000-000000000003', requests: [request(SINCE - HOUR)] })
		const views = buildViews({ ...files, gemini: file('gemini', [outside]) }, RANGE)
		assert.deepEqual(views.map((v) => v.id8), ['aaaaaaaa', 'bbbbbbbb'])
		const b = views[1]
		assert.equal(b.requests.length, 2)
		assert.equal(b.clipped, true)
		assert.equal(views[0].clipped, false)
		assert.deepEqual(b.slices.map((s) => [s.start, s.end]), [[SINCE, SINCE + 10 * MIN]])
		assert.deepEqual([views[0].group, views[1].group], ['other', 'bots'])
		assert.deepEqual([views[0].cls, views[1].cls], ['implementation', 'orchestrator'])
	})

	test('buildCells keeps exact thread totals for a whole thread and scales them for a clipped thread', () => {
		const cells = buildCells(buildViews(files, RANGE))
		const main = cells.find((c) => c.v.id8 === 'aaaaaaaa' && c.kind === 'main')
		assert.ok(main)
		assert.equal(main.exact, true)
		assert.deepEqual(main.tokens, tokens({ uncached: 150, cacheRead: 150, output: 30 }))
		assert.equal(main.usd, 3)
		const clipped = cells.find((c) => c.v.id8 === 'bbbbbbbb')
		assert.ok(clipped)
		assert.equal(clipped.exact, false)
		assert.equal(clipped.usd, 0.5)
		close(clipped.tokens.uncached, 200)
		close(clipped.tokens.cacheRead, 600)
		close(clipped.tokens.output, 20)
	})

	test('computeByModel totals cost by model, family and project group and flags allocated cells', () => {
		const cells = buildCells(buildViews(files, RANGE))
		const byModel = computeByModel(cells, 4.5)
		assert.deepEqual(
			byModel.models.map((m) => [m.model, m.family, m.requests, m.usd]),
			[
				['claude-opus-5-5', 'opus', 3, 3],
				['claude-sonnet-5-5', 'sonnet', 2, 1],
				['gpt-test', 'gpt', 2, 0.5],
			],
		)
		close(byModel.models[0].shareUsd, 3 / 4.5)
		assert.equal(byModel.models[1].subagentShareOfUsd, 1)
		assert.equal(byModel.models[0].subagentShareOfUsd, 0)
		assert.equal(byModel.total.requests, 7)
		assert.deepEqual(byModel.byProject.filter((p) => p.usd > 0).map((p) => [p.project, p.usd]), [['bots', 0.5], ['other', 4]])
		assert.equal(byModel.allocatedCells, 1)
		assert.equal(byModel.cells, 3)
	})

	test('computeCodexKinds summarizes only codex sessions by kind', () => {
		const views = buildViews(files, RANGE)
		const [row] = computeCodexKinds(views, RANGE)
		assert.equal(computeCodexKinds(views, RANGE).length, 1)
		assert.equal(row.kind, 'review')
		assert.equal(row.sessions, 1)
		assert.equal(row.requests, 2)
		assert.equal(row.promptTokens, 800)
		assert.equal(row.outputTokens, 20)
		assert.equal(row.cacheReadShare, 0.75)
		assert.equal(row.activeMin, 10)
		assert.deepEqual(row.models, ['gpt-test'])
	})

	test('computeSkills attributes cost to skills, keeps the rest as unattributed, and reads catalogs from Claude sessions only', () => {
		const views = buildViews(files, RANGE)
		const skills = computeSkills(views, 4.5)
		assert.equal(skills.top[0].skill, 'sk-a')
		assert.equal(skills.top[0].requests, 2)
		assert.equal(skills.top[0].usd, 2)
		assert.equal(skills.top[0].invocations, 1)
		assert.deepEqual(skills.unattributed, { requests: 5, usd: 2.5 })
		assert.equal(skills.attributedUsd + skills.unattributed.usd, 4.5)
		assert.equal(skills.catalogSessions, 1)
		assert.equal(skills.catalogSkillsMedian, 10)
	})

	test('computeStandardization scores a worker spec against the required features and counts what the worker sent', () => {
		const views = buildViews(files, RANGE)
		const result = computeStandardization(views, orcaFile, RANGE)
		assert.equal(result.workers.length, 1)
		const [row] = result.workers
		assert.equal(row.id8, 'aaaaaaaa')
		assert.equal(row.cls, 'implementation')
		assert.equal(row.specSource, 'spec')
		assert.equal(row.specChars, 1000)
		assert.equal(row.agent, 'claude')
		assert.equal(row.requests, 5)
		assert.equal(row.usd, 4)
		assert.equal(row.subagentThreads, 1)
		assert.equal(row.sent.status, 1)
		assert.equal(row.sent.ask, 0)
		assert.equal(row.messages, 1)
		assert.equal(row.received, 1)
		close(row.conformance, 3 / result.features.required.length)
		assert.ok(row.flags.includes('conformance<50%'))
	})

	test('computeStandardization classes a worker by its worktree name', () => {
		const worker = (worktree: string, n: number) =>
			session({
				sessionId: `wwwwwwww-0000-0000-0000-00000000000${n}`,
				worktree,
				orca: { taskIds: ['task_0123456789ab'], dispatchIds: [], orcaSessionId: null, role: 'worker', bot: null },
				requests: [request(SINCE + MIN)],
			})
		const names = ['arena-1', 'widgets-arena', 'retro-a', 'b-conflicts', 'research-z', 'fix-9']
		const sessions = names.map((name, i) => worker(name, i))
		const views = buildViews({ claude: file('claude', sessions), codex: null, gemini: null, orca: null }, RANGE)
		const result = computeStandardization(views, null, RANGE)
		assert.deepEqual(
			result.workers.map((w) => [w.worktree, w.cls]),
			[
				['arena-1', 'arena'],
				['widgets-arena', 'arena'],
				['retro-a', 'retro'],
				['b-conflicts', 'conflict'],
				['research-z', 'research'],
				['fix-9', 'implementation'],
			],
		)
		assert.equal(result.workersWithoutSpec, 6)
	})

	test('computeConcurrency counts sessions active in each five-minute bucket', () => {
		const views = buildViews(files, RANGE)
		const result = computeConcurrency(views, RANGE)
		assert.equal(result.timelineActive.buckets, 12)
		assert.equal(result.timelineActive.max, 2)
		assert.equal(result.timelineActive.nonEmptyBuckets, 3)
		assert.equal(result.includingSubagentRequests.nonEmptyBuckets, 4)
		assert.equal(result.busiest[0].peakActive, 2)
		assert.equal(result.busiest[0].distinctSessions, 2)
		assert.deepEqual(result.busiest[0].byProvider, { claude: 1, gemini: 0, codex: 1 })
	})

	test('computeSessionBreakdown lists a session by thread kind and model for a matching prefix only', () => {
		const views = buildViews(files, RANGE)
		const cells = buildCells(views)
		const [row] = computeSessionBreakdown(cells, views, 'aaaa')
		assert.deepEqual(
			row.rows.map((r) => [r.kind, r.model, r.requests, r.usd]),
			[
				['main', 'claude-opus-5-5', 3, 3],
				['subagent', 'claude-sonnet-5-5', 2, 1],
			],
		)
		assert.equal(row.total.requests, 5)
		assert.equal(row.total.usd, 4)
		assert.equal(row.firstRequestAt, SINCE + MIN)
		assert.deepEqual(computeSessionBreakdown(cells, views, 'zzzz'), [])
	})

	test('computeSubagents matches a subagent thread to its parent Agent call and splits main from subagent cost', () => {
		const views = buildViews(files, RANGE)
		const cells = buildCells(views)
		const result = computeSubagents(views, cells, RANGE)
		assert.equal(result.threads, 1)
		assert.equal(result.matchedToParentCall, 1)
		assert.equal(result.byType[0].group, 'reviewer')
		assert.equal(result.byType[0].usdTotal, 1)
		assert.equal(result.byRequestedModel[0].group, 'sonnet-x')
		assert.equal(result.byType[0].resultCharsMedian, 400)
		assert.deepEqual(result.perProject.map((p) => [p.project, p.mainUsd, p.subagentUsd]), [['other', 3, 1]])
		assert.equal(result.parallelism.peakMax, 1)
	})

	test('computeDegradation compares the first and last third of a long session', () => {
		const requests = Array.from({ length: 30 }, (_, i) => request(SINCE + i * MIN, { costUsd: i < 10 ? 1 : i < 20 ? 2 : 3, promptTokens: 100 + i }))
		const long = session({ sessionId: 'dddddddd-0000-0000-0000-000000000004', requests, threads: [thread({ requests: 30 })] })
		const views = buildViews({ claude: file('claude', [long]), codex: null, gemini: null, orca: null }, RANGE)
		const result = computeDegradation(views)
		assert.equal(result.rankedSessions, 0)
		assert.equal(result.buckets.length, 1)
		assert.equal(result.buckets[0].provider, 'claude')
		assert.equal(result.buckets[0].medianUsdRatioLastFirst, 3)
		assert.equal(computeDegradation(buildViews(files, RANGE)).buckets.length, 0)
	})

	test('computeCache groups cache breaks by cause and buckets the idle gap of a TTL expiry', () => {
		const withBreak = session({
			...sessionA,
			cacheBreaks: [
				{ at: SINCE + 3 * MIN, thread: 0, cause: 'ttl_expiry', kind: 'full', gapMs: 20 * MIN, rewriteTokens: 1000, wasteUsd: 0.5 },
				{ at: SINCE + 22 * MIN, thread: 1, cause: 'system_change', kind: 'partial', gapMs: MIN, rewriteTokens: 10, wasteUsd: 0.1 },
			],
		})
		const views = buildViews({ ...files, claude: file('claude', [withBreak]) }, RANGE)
		const result = computeCache(views, buildCells(views), RANGE)
		const ttl = result.byCause.find((row) => row.cause === 'ttl_expiry')
		assert.equal(ttl?.mainCount, 1)
		assert.equal(ttl?.mainWasteUsd, 0.5)
		assert.equal(result.byCause.find((row) => row.cause === 'system_change')?.subagentCount, 1)
		assert.equal(result.ttl.count, 1)
		assert.equal(result.ttl.gapDistribution.find((b) => b.label === '10-30 min')?.count, 1)
	})

	test('buildReport reconciles every table to the in-range request cost and counts what it covered', () => {
		const report = buildReport(files, RANGE, 'aaaa')
		assert.equal(report.reconciliation.expectedUsd, 4.5)
		assert.equal(report.meta.sessions, 2)
		assert.equal(report.meta.clippedSessions, 1)
		assert.equal(report.meta.requests, 7)
		assert.deepEqual(report.meta.byProvider, { claude: 1, codex: 1, gemini: 0 })
		assert.equal(report.meta.collectedAt.gemini, null)
		assert.equal(report.session?.length, 1)
		assert.equal(buildReport(files, RANGE, null).session, null)
	})

	function bashCall(start: number, end: number, isError: boolean): ToolCall {
		return { thread: 0, tool: 'Bash', start, end, program: 'gh', sub: 'pr checks', resultChars: 0, isError }
	}

	function tally(): RetryTally {
		return { calls: 0, failed: 0, failedRepeated: 0, repeatCalls: 0 }
	}

	test('scanRetries counts a retry only when the call starts after the failed call ended, within two minutes', () => {
		const failed = bashCall(0, 60_000, true)
		const overlapping = bashCall(30_000, 40_000, false)
		const afterFailure = bashCall(90_000, 95_000, false)
		const tooLate = bashCall(60_000 + 3 * MIN, 60_000 + 3 * MIN + 1000, false)
		const keys = new Map<string, number>()

		const onlyOverlap = tally()
		scanRetries([failed, overlapping], onlyOverlap, null, 'gh pr checks')
		assert.deepEqual(onlyOverlap, { calls: 2, failed: 1, failedRepeated: 0, repeatCalls: 0 })

		const mixed = tally()
		scanRetries([failed, overlapping, afterFailure, tooLate], mixed, keys, 'gh pr checks')
		assert.deepEqual(mixed, { calls: 4, failed: 1, failedRepeated: 1, repeatCalls: 1 })
		assert.equal(keys.get('gh pr checks'), 1)

		const late = tally()
		scanRetries([failed, tooLate], late, null, 'gh pr checks')
		assert.deepEqual(late, { calls: 2, failed: 1, failedRepeated: 0, repeatCalls: 0 })
	})

	test('parallelism clips thread lifetimes to the range before counting concurrency', () => {
		const sub = (startedAt: number, endedAt: number): SubagentThread => ({
			id8: 'aaaaaaaa',
			project: 'other',
			cls: 'implementation',
			type: 'reviewer',
			requestedModel: 'inherit',
			model: 'claude-sonnet-5-5',
			family: 'sonnet',
			requests: 1,
			usd: 1,
			firstPromptTokens: 1,
			maxPromptTokens: 1,
			resultChars: null,
			startedAt,
			endedAt,
			sessionId: 'aaaaaaaa-0000-0000-0000-000000000001',
			sonnetUsd: null,
		})
		const threads = [sub(SINCE, SINCE + 50 * MIN), sub(SINCE, SINCE + 80 * MIN)]
		const clipped = parallelism(threads, { since: SINCE + 45 * MIN, until: SINCE + 2 * HOUR })
		// Five minutes at two threads, then thirty at one.
		close(clipped.shareOfSubagentTimeWith2Plus, 5 / 35)
		assert.equal(clipped.peakMax, 2)
		assert.equal(parallelism(threads, { since: SINCE + 90 * MIN, until: SINCE + 2 * HOUR }).sessionsWithSubagents, 0)
		close(parallelism(threads, { since: SINCE, until: SINCE + 2 * HOUR }).shareOfSubagentTimeWith2Plus, 50 / 80)
	})

	test('usdPerMPrompt is null for unpriced requests and ignores unpriced ones in a mixed group', () => {
		const unpriced = [request(SINCE, { costUsd: null, promptTokens: 1000 })]
		assert.equal(usdPerMPrompt(unpriced), null)
		const mixed = [request(SINCE, { costUsd: 2, promptTokens: 1_000_000 }), request(SINCE, { costUsd: null, promptTokens: 9_000_000 })]
		close(usdPerMPrompt(mixed), 2)
	})

	test('coverageNotes names each file collected after the requested start and the report keeps them', () => {
		assert.deepEqual(coverageNotes(files, SINCE), [])
		const notes = coverageNotes(files, SINCE - HOUR)
		assert.equal(notes.length, 3)
		assert.ok(notes[0].startsWith('Claude sessions was collected from'))
		assert.ok(notes[2].startsWith('Orca data was collected from'))
		const report = buildReport(files, { since: SINCE - HOUR, until: SINCE + HOUR }, null)
		assert.deepEqual(report.meta.coverageNotes, notes)
		assert.ok(renderSummary(report).includes('Incomplete coverage'))
		assert.ok(!renderSummary(buildReport(files, RANGE, null)).includes('Incomplete coverage'))
	})

	test('an unpriced model shows n/a instead of $0 and the report says totals cover priced requests only', () => {
		const unpriced = session({
			provider: 'gemini',
			sessionId: 'gggggggg-0000-0000-0000-000000000005',
			threads: [thread({ models: [{ model: 'gemini-unpriced', requests: 2, tokens: tokens({ uncached: 200, output: 20 }), costUsd: 0 }], requests: 2 })],
			requests: [request(SINCE + MIN, { model: 'gemini-unpriced', costUsd: null }), request(SINCE + 2 * MIN, { model: 'gemini-unpriced', costUsd: null })],
		})
		const report = buildReport({ ...files, gemini: file('gemini', [unpriced]) }, RANGE, null)
		const row = report.byModel.models.find((m) => m.model === 'gemini-unpriced')
		assert.equal(row?.priced, 0)
		const text = renderSummary(report)
		const line = text.split('\n').find((l) => l.startsWith('| gemini-unpriced |'))
		assert.ok(line !== undefined)
		assert.ok(line.includes('| n/a | n/a | n/a |'))
		assert.ok(!line.includes('$0.00'))
		assert.ok(text.includes('priced requests only'))
	})

	test('an unpriced provider shows n/a for compaction USD', () => {
		const requests = Array.from({ length: 25 }, (_, i) => request(SINCE + i * MIN, { model: 'gemini-unpriced', costUsd: null }))
		const long = session({
			provider: 'gemini',
			sessionId: 'hhhhhhhh-0000-0000-0000-000000000006',
			requests,
			compactions: [{ at: SINCE + 10 * MIN, thread: 0, trigger: null, preTokens: null, postTokens: null }],
			threads: [thread({ requests: 25 })],
		})
		const views = buildViews({ claude: null, codex: null, gemini: file('gemini', [long]), orca: null }, RANGE)
		const [row] = computeDegradation(views).compaction
		assert.equal(row.sessionsCompacted, 1)
		assert.equal(row.compactedUsd, null)
	})

	test('computeCache reports the measured repricing difference and the models with no price card', () => {
		const noCard = session({
			sessionId: 'iiiiiiii-0000-0000-0000-000000000007',
			threads: [thread({ models: [{ model: 'claude-nocard-1', requests: 1, tokens: tokens({ uncached: 100, output: 10 }), costUsd: 2 }], requests: 1 })],
			requests: [request(SINCE + MIN, { model: 'claude-nocard-1', costUsd: 2 })],
		})
		const withCard = { ...files, claude: file('claude', [sessionA, noCard]) }
		const views = buildViews(withCard, RANGE)
		const { repriceCheck } = computeCache(views, buildCells(views), RANGE)
		assert.deepEqual(repriceCheck.modelsWithoutCard, ['claude-nocard-1'])
		close(repriceCheck.difference, (repriceCheck.listPriceUsd - repriceCheck.recordedUsd) / repriceCheck.recordedUsd)
		const text = renderSummary(buildReport(withCard, RANGE, null))
		assert.ok(text.includes('claude-nocard-1'))
		assert.ok(!text.includes('within 0.1%'))
	})

	test('the session breakdown names its own provider collection time and marks allocated rows', () => {
		const codexLater = { ...file('codex', [sessionB]), collectedAt: SINCE + 2 * HOUR }
		const report = buildReport({ ...files, codex: codexLater }, RANGE, 'bbbb')
		const text = renderSummary(report)
		const local = (ms: number): string => new Date(ms - 3 * HOUR).toISOString().slice(5, 16).replace('T', ' ')
		assert.ok(text.includes(`source file collected ${local(SINCE + 2 * HOUR)}`))
		assert.ok(text.includes('allocated for rows marked *'))
		assert.ok(text.includes('| main* |'))
		const whole = renderSummary(buildReport(files, RANGE, 'aaaa'))
		assert.ok(whole.includes('exact for every row'))
		assert.ok(whole.includes(`source file collected ${local(SINCE + HOUR)}`))
	})
})

describe('collect-windows', () => {
	const RESET = T0 + 5 * HOUR
	const sample = (at: number, usedPercent: number, resetsAt: number | null = RESET) => ({ at, usedPercent, resetsAt })

	test('parseHistory skips a null window and keeps its valid siblings, reporting only a count', () => {
		const warnings: string[] = []
		const accounts = parseHistory(
			{
				preferredAccountKey: 'k1',
				accounts: {
					k1: [null, { name: 'x', windowMinutes: 300, entries: [{ capturedAt: '2026-11-25T12:00:00Z', usedPercent: 5, resetsAt: '2026-11-25T17:00:00Z' }] }, 'junk', {}, { windowMinutes: 300 }],
					k2: 'not a list',
				},
			},
			(message) => warnings.push(message),
		)
		assert.equal(accounts.length, 2)
		assert.equal(accounts[0].preferred, true)
		assert.equal(accounts[0].windows.length, 1)
		assert.equal(accounts[0].windows[0].samples.length, 1)
		assert.deepEqual(accounts[1].windows, [])
		assert.deepEqual(warnings, ['skipped 5 invalid window entries'])
	})

	test('parseHistory returns no accounts for a root that is not an object', () => {
		assert.deepEqual(parseHistory(null), [])
		assert.deepEqual(parseHistory([]), [])
		assert.deepEqual(parseHistory({ accounts: null }), [])
	})

	test('holdMinutesAtOrAbove sees the real next poll past the report end when classifying a hold', () => {
		const history = [sample(T0, 96), sample(T0 + 3 * HOUR, 96)]
		const held = holdMinutesAtOrAbove(history, 95, T0, T0 + HOUR)
		assert.deepEqual(held, { minutes: 0, skippedMinutes: 60 })
		const series = buildSeries(undefined, 300, history, T0, T0 + HOUR)
		assert.equal(series.minutesAtOrAbove95, 0)
		assert.equal(series.minutesSkippedForGaps, 60)
		assert.deepEqual(series.samples, [sample(T0, 96)])
	})

	test('steepestClimbs reports only readings that rise and leaves a flat or falling pair out', () => {
		assert.deepEqual(steepestClimbs([sample(T0, 90), sample(T0 + 10 * MIN, 89)]), [])
		assert.deepEqual(steepestClimbs([sample(T0, 90), sample(T0 + 10 * MIN, 90)]), [])
		const [climb] = steepestClimbs([sample(T0, 10), sample(T0 + 10 * MIN, 25), sample(T0 + 20 * MIN, 20)])
		assert.equal(climb.risePp, 15)
		assert.equal(climb.minutes, 10)
	})
})
