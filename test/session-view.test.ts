import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import type { ModelId, Request, RequestId, SessionFacts, Thread, ThreadId, ToolSpan } from '../src/domain.ts'
import { projectOf } from '../src/engine/project.ts'
import { buildSessionView, groupSessions, resolveSessionPrefix } from '../src/engine/session-view.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { readRepoRoots } from '../src/repo-roots.ts'
import { syncClaude } from '../src/sync.ts'
import { buildSummaryView, type SessionsView, type SessionView } from '../src/views.ts'
import { createClaudeFixture, SENTINEL_PRIVATE } from './fixtures/make.ts'

const BASE = Date.parse('2026-11-20T10:00:00.000Z')
const SNAPSHOTS = loadPriceSnapshots()

function thread(id: string, source: Thread['source'], parent: Thread['parent'], agentType: string | null = null): Thread {
	return { id: id as ThreadId, provider: 'claude', sessionId: 'sess-tree', parent, agentType, source, startedAt: BASE, file: `${id}.jsonl` }
}

function request(threadId: string, seq: number, sec: number, output: number, cwd: string | null = null): Request {
	return {
		id: `${threadId}-${seq}` as RequestId,
		thread: threadId as ThreadId,
		seq,
		segment: 0,
		at: BASE + sec * 1000,
		model: 'claude-opus-5-5' as ModelId,
		tokens: { uncached: 1000, cacheRead: 5000, cacheWrite5m: 2000, cacheWrite1h: 0, output, reasoning: 0 },
		usageTrust: 'exact',
		skill: null,
		branch: null,
		cwd,
		replayOf: null,
		window: null,
	}
}

function agentSpan(threadId: string, toolUseId: string, startSec: number, endSec: number): ToolSpan {
	return {
		thread: threadId as ThreadId,
		toolUseId,
		tool: 'Agent',
		program: null,
		sub: null,
		start: BASE + startSec * 1000,
		end: BASE + endSec * 1000,
		background: false,
		resultChars: 0,
		isError: false,
		subagentType: 'Explore',
		subagentModel: null,
	}
}

function treeFacts(): SessionFacts {
	return {
		sessionId: 'sess-tree',
		threads: [
			thread('main', 'main', null),
			thread('sub-a', 'subagent', { thread: 'main' as ThreadId, toolUseId: 'toolu_a' }, 'Explore'),
			thread('sub-b', 'subagent', { thread: 'main' as ThreadId, toolUseId: 'toolu_b' }, 'Plan'),
			thread('sub-a1', 'subagent', { thread: 'sub-a' as ThreadId, toolUseId: 'toolu_a1' }, 'Explore'),
		],
		requests: [
			request('main', 0, 0, 100, '/Users/x/orca/workspaces/demo-repo/feature'),
			request('main', 1, 100, 200),
			request('sub-a', 0, 20, 300),
			request('sub-a', 1, 30, 400),
			request('sub-b', 0, 60, 500),
			request('sub-a1', 0, 25, 600),
		],
		timeline: {
			toolSpans: [agentSpan('main', 'toolu_a', 10, 40), agentSpan('main', 'toolu_b', 50, 70), agentSpan('sub-a', 'toolu_a1', 22, 28)],
			wakes: [{ thread: 'main' as ThreadId, at: BASE, source: 'human', detail: 'typed', end: null }],
			compactions: [],
			errors: [],
			outOfOrder: 0,
		},
		skillInvocations: [],
		prefixMutations: [],
	}
}

test('a parent rolls up its own cost plus its children, and each subagent folds under the Agent span that started it', () => {
	const model = buildSessionView(treeFacts(), SNAPSHOTS)
	const [main] = model.subagents
	assert.ok(main)
	assert.equal(main.children.length, 2)
	const byType = new Map(main.children.map((child) => [child.agentType, child]))
	const explore = byType.get('Explore')!
	const plan = byType.get('Plan')!

	assert.equal(explore.foldedUnder?.toolUseId, 'toolu_a')
	assert.equal(explore.foldedUnder?.start, BASE + 10_000)
	assert.equal(plan.foldedUnder?.toolUseId, 'toolu_b')
	assert.equal(plan.foldedUnder?.start, BASE + 50_000)
	assert.equal(explore.children[0]!.foldedUnder?.toolUseId, 'toolu_a1')

	const nested = explore.children[0]!
	assert.ok(nested.ownCostUsd > 0)
	assert.equal(explore.rolledCostUsd, explore.ownCostUsd + nested.rolledCostUsd)
	assert.equal(main.rolledCostUsd, main.ownCostUsd + explore.rolledCostUsd + plan.rolledCostUsd)
	assert.equal(main.rolledRequests, 6)
	assert.ok(Math.abs(main.rolledCostUsd - model.cost.usd!) < 1e-9)
})

test('a subagent that another subagent started nests under it, even though its file names the main thread as parent', () => {
	const facts = treeFacts()
	const nested = facts.threads.map((entry) =>
		entry.id === 'sub-a1' ? { ...entry, parent: { thread: 'main' as ThreadId, toolUseId: 'toolu_a1' } } : entry,
	)
	const [main] = buildSessionView({ ...facts, threads: nested }, SNAPSHOTS).subagents
	const explore = main!.children.find((child) => child.agentType === 'Explore')!
	assert.equal(explore.children.length, 1)
	assert.equal(explore.children[0]!.foldedUnder?.toolUseId, 'toolu_a1')
	assert.equal(explore.rolledRequests, 3)
})

test('timeline runs are ordered by time across lanes, and the session worktree never carries a path segment', () => {
	const facts = treeFacts()
	const timeline = {
		...facts.timeline,
		wakes: [
			{ thread: 'main' as ThreadId, at: BASE, source: 'human' as const, detail: 'typed', end: null },
			{ thread: 'sub-a' as ThreadId, at: BASE + 15_000, source: 'dispatch' as const, detail: 'dispatch', end: null },
			{ thread: 'main' as ThreadId, at: BASE + 40_000, source: 'human' as const, detail: 'typed', end: null },
		],
	}
	const model = buildSessionView({ ...facts, timeline }, SNAPSHOTS)
	const starts = model.runs.map((run) => run.start)
	assert.deepEqual(starts, [...starts].sort((a, b) => a - b))
	assert.equal(projectOf('/Users/someone', []).worktree, null)
})

test('a lane keeps one run while another lane runs in parallel', () => {
	const facts = treeFacts()
	const timeline = {
		...facts.timeline,
		toolSpans: [agentSpan('main', 'toolu_x', 6, 12)],
		wakes: [
			{ thread: 'main' as ThreadId, at: BASE, source: 'human' as const, detail: 'typed', end: null },
			{ thread: 'sub-a' as ThreadId, at: BASE + 5_000, source: 'dispatch' as const, detail: 'dispatch', end: null },
		],
	}
	const requests = [request('main', 0, 0, 1), request('main', 1, 10, 1), request('main', 2, 20, 1), request('sub-a', 0, 5, 1), request('sub-a', 1, 8, 1)]
	const model = buildSessionView({ ...facts, requests, timeline }, SNAPSHOTS)
	assert.equal(model.runs.filter((run) => run.kind === 'active' && run.lane === 0).length, 1)
})

test('the list clips active and wait time to the range', async () => {
	const { buildSessionsView } = await import('../src/views.ts')
	const facts = treeFacts()
	const timeline = {
		...facts.timeline,
		wakes: [
			{ thread: 'main' as ThreadId, at: BASE, source: 'human' as const, detail: 'typed', end: null },
			{ thread: 'main' as ThreadId, at: BASE + 1_000_000, source: 'human' as const, detail: 'typed', end: null },
		],
	}
	const range = {
		kind: 'custom' as const,
		preset: 'custom' as const,
		sinceMs: BASE,
		untilMs: BASE + 500_000,
		explicitDays: null,
		label: 'x',
	}
	const view = buildSessionsView({ sessions: [{ ...facts, timeline }], snapshots: SNAPSHOTS, range })
	assert.ok(view.sessions[0]!.waitMs <= 500_000)
	assert.ok(view.sessions[0]!.waitMs > 0)
})

test('the session view names threads by lane and keeps no path or id of a thread', () => {
	const json = JSON.stringify(buildSessionView(treeFacts(), SNAPSHOTS, []))
	assert.ok(!json.includes('/Users/x'))
	assert.ok(!json.includes('sub-a1'))
	assert.equal(buildSessionView(treeFacts(), SNAPSHOTS, []).project, 'demo-repo')
})

test('prefix resolution handles zero, one, and many matches', () => {
	const ids = ['aaaa-1111', 'aaaa-2222', 'bbbb-3333']
	assert.deepEqual(resolveSessionPrefix(ids, 'cccc'), { kind: 'none' })
	assert.deepEqual(resolveSessionPrefix(ids, 'bbbb'), { kind: 'one', sessionId: 'bbbb-3333' })
	assert.deepEqual(resolveSessionPrefix(ids, 'aaaa'), { kind: 'many', count: 2 })
	assert.deepEqual(resolveSessionPrefix(ids, ''), { kind: 'none' })
})

test('projectOf prefers the workspaces folder, then a repo root, then other', () => {
	const roots = [{ name: 'my-repo', path: '/Users/x/Development/my-repo' }]
	assert.equal(projectOf('/Users/x/orca/workspaces/demo/feature-1', roots).project, 'demo')
	assert.equal(projectOf('/Users/x/Development/my-repo/src', roots).project, 'my-repo')
	assert.equal(projectOf('/Users/x/.orca/bots/orky/home', roots).project, 'bot:orky')
	assert.equal(projectOf('/somewhere/else', roots).project, 'other')
	assert.equal(projectOf(null, roots).project, 'other')
})

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-session-test-'))
	return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

async function run(argv: readonly string[], claudeDir: string, ledgerHome: string) {
	const stdout: string[] = []
	const stderr: string[] = []
	const code = await runCli(argv, { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) }, { claudeDir, ledgerHome, orcaDir: join(ledgerHome, 'no-orca') })
	return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
}

test('sessions and session commands: cost matches summary, --summary holds no id or name, prefixes exit by match count', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger')
		createClaudeFixture(claudeDir)

		const corpus = await syncClaude({ claudeDir })
		const main = groupSessions(corpus).find((session) => session.sessionId === 'sess-main-001')!
		const expected = buildSummaryView({ threads: main.threads, requests: main.requests, snapshots: corpus.snapshots }).totals

		const one = await run(['session', 'sess-main', '--json'], claudeDir, ledgerHome)
		assert.equal(one.code, 0)
		const view = JSON.parse(one.stdout) as SessionView
		assert.equal(view.session.sessionId, 'sess-main-001')
		assert.equal(view.session.cost.usd, expected.costUsd)
		assert.equal(view.session.requests, expected.requests)
		assert.ok(!one.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(view.session.lanes.length >= 2)

		const text = await run(['session', 'sess-main-001'], claudeDir, ledgerHome)
		assert.equal(text.code, 0)
		assert.match(text.stdout, /timeline:/)
		assert.ok(!text.stdout.includes(SENTINEL_PRIVATE))

		const many = await run(['session', 'sess-'], claudeDir, ledgerHome)
		assert.equal(many.code, 2)
		assert.match(many.stderr, /^Ambiguous session prefix: \d+ sessions match$/)
		assert.equal(many.stdout, '')

		const none = await run(['session', 'zzz'], claudeDir, ledgerHome)
		assert.equal(none.code, 1)

		const list = await run(['sessions', '--json'], claudeDir, ledgerHome)
		const sessions = JSON.parse(list.stdout) as SessionsView
		assert.ok(sessions.sessions.some((row) => row.sessionId === 'sess-main-001'))
		const summary = await run(['sessions', '--summary'], claudeDir, ledgerHome)
		assert.equal(summary.code, 0)
		assert.ok(!summary.stdout.includes('sess-'))
		assert.ok(!summary.stdout.includes(root))
		assert.ok(!summary.stdout.includes(SENTINEL_PRIVATE))
		for (const line of summary.stdout.split('\n')) assert.match(line, /^(sessions|requests|cost_usd|family [a-z]+):/)

		const none2 = await run(['sessions', '--project', 'no-such-project', '--summary'], claudeDir, ledgerHome)
		assert.match(none2.stdout, /^sessions: 0$/m)
	})
})

test('session argument errors exit 2', async () => {
	const stderr: string[] = []
	for (const argv of [['session'], ['session', 'a', 'b'], ['session', 'a', '--summary'], ['sessions', '--project'], ['sessions', '--bogus']]) {
		const code = await runCli(argv, { stdout: () => {}, stderr: (line) => stderr.push(line) })
		assert.equal(code, 2, argv.join(' '))
	}
})

test('readRepoRoots reads names and paths from the Orca data file and returns none when it is missing or broken', async () => {
	await withTempDir(async (dir) => {
		assert.deepEqual(readRepoRoots(dir), [])
		const profile = join(dir, 'profiles', 'local-default')
		mkdirSync(profile, { recursive: true })
		writeFileSync(join(profile, 'orca-data.json'), '{not json')
		assert.deepEqual(readRepoRoots(dir), [])
		writeFileSync(
			join(profile, 'orca-data.json'),
			JSON.stringify({ repos: [{ displayName: 'demo', path: '/work/demo', gitUsername: SENTINEL_PRIVATE }, { displayName: 7 }] }),
		)
		assert.deepEqual(readRepoRoots(dir), [{ name: 'demo', path: '/work/demo' }])
	})
})
