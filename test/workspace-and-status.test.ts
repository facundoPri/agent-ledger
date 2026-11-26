import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
	Addition,
	Catalog,
	ModelId,
	PrefixMutationEvent,
	Request,
	RequestId,
	SkillInvocation,
	Thread,
	ThreadId,
} from '../src/domain.ts'
import type { PriceSnapshot } from '../src/engine/cost.ts'
import {
	computeTodaySpend,
	formatStatusBarPresentation,
	formatTodaySpendText,
	getLocalDayBounds,
} from '../src/engine/status.ts'
import {
	filterCorpusByWorkspace,
	formatWorkspaceOption,
	matchesWorkspacePath,
	normalizePathPrefix,
} from '../src/engine/workspace.ts'
import {
	MAX_VIEW_RESPONSE_BYTES,
	measureJsonBytes,
	paginateViewResponse,
} from '../src/plugin/paging.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { buildSummaryView } from '../src/views.ts'

function makeRequest(
	overrides: Omit<Partial<Request>, 'id' | 'thread'> & {
		readonly id: string
		readonly thread: string
	},
): Request {
	return {
		id: overrides.id as RequestId,
		thread: overrides.thread as ThreadId,
		seq: overrides.seq ?? 0,
		segment: overrides.segment ?? 0,
		at: overrides.at ?? Date.UTC(2026, 10, 25, 12, 0, 0),
		model: (overrides.model ?? 'claude-opus-5-5') as ModelId,
		tokens: overrides.tokens ?? {
			uncached: 1_000,
			cacheRead: 50_000,
			cacheWrite5m: 10_000,
			cacheWrite1h: 0,
			output: 500,
			reasoning: 0,
		},
		usageTrust: overrides.usageTrust ?? 'exact',
		skill: overrides.skill ?? null,
		branch: overrides.branch ?? 'main',
		cwd: overrides.cwd !== undefined ? overrides.cwd : '/tmp/ws-alpha',
		replayOf: overrides.replayOf ?? null,
		window: overrides.window ?? null,
	}
}

test('matchesWorkspacePath enforces segment boundaries and trailing slash normalization', () => {
	assert.equal(normalizePathPrefix('/tmp/repo///'), '/tmp/repo')
	assert.equal(normalizePathPrefix('/'), '/')
	assert.equal(matchesWorkspacePath('/tmp/repo', '/tmp/repo'), true)
	assert.equal(matchesWorkspacePath('/tmp/repo/', '/tmp/repo'), true)
	assert.equal(matchesWorkspacePath('/tmp/repo/packages/a', '/tmp/repo/'), true)
	assert.equal(matchesWorkspacePath('/tmp/repo-other', '/tmp/repo'), false)
	assert.equal(matchesWorkspacePath('/tmp/repo-other/sub', '/tmp/repo'), false)
	assert.equal(matchesWorkspacePath(null, '/tmp/repo'), false)
	assert.equal(matchesWorkspacePath('/tmp/repo', ''), false)
})

test('filterCorpusByWorkspace keeps matching threads, inherits parent for cwd-less subagents, and scopes catalogs', () => {
	const mainAlpha: Thread = {
		id: 'alpha/main' as ThreadId,
		provider: 'claude',
		sessionId: 'sess-a',
		parent: null,
		agentType: null,
		source: 'main',
		startedAt: 1_000,
		file: 'alpha/main.jsonl',
	}
	const subAlphaNoCwd: Thread = {
		id: 'alpha/sub' as ThreadId,
		provider: 'claude',
		sessionId: 'sess-a',
		parent: { thread: mainAlpha.id, toolUseId: 'tu-1' },
		agentType: 'Explore',
		source: 'subagent',
		startedAt: 2_000,
		file: 'alpha/sub.jsonl',
	}
	const mainAlphaExtra: Thread = {
		id: 'alpha-extra/main' as ThreadId,
		provider: 'claude',
		sessionId: 'sess-b',
		parent: null,
		agentType: null,
		source: 'main',
		startedAt: 3_000,
		file: 'alpha-extra/main.jsonl',
	}

	const requests: Request[] = [
		makeRequest({ id: 'r1', thread: mainAlpha.id, cwd: '/tmp/ws-alpha/subdir' }),
		makeRequest({ id: 'r2', thread: subAlphaNoCwd.id, cwd: null }),
		makeRequest({ id: 'r3', thread: mainAlphaExtra.id, cwd: '/tmp/ws-alpha-extra' }),
	]
	const additions: Addition[] = [
		{
			thread: mainAlpha.id,
			seq: 0,
			kind: 'skill_catalog',
			name: 'skill_listing',
			key: 'cat-a',
			toolUseId: null,
			chars: 100,
			callChars: 0,
			image: false,
			persisted: false,
		},
		{
			thread: mainAlphaExtra.id,
			seq: 0,
			kind: 'skill_catalog',
			name: 'skill_listing',
			key: 'cat-b',
			toolUseId: null,
			chars: 100,
			callChars: 0,
			image: false,
			persisted: false,
		},
	]
	const catalogs: Catalog[] = [
		{ hash: 'cat-a', entries: [{ name: 'skill-a', chars: 50 }] },
		{ hash: 'cat-b', entries: [{ name: 'skill-b', chars: 50 }] },
	]
	const skillInvocations: SkillInvocation[] = [
		{ thread: mainAlpha.id, seq: 0, name: 'skill-a', toolUseId: 'tu-s1' },
		{ thread: mainAlphaExtra.id, seq: 0, name: 'skill-b', toolUseId: 'tu-s2' },
	]
	const prefixMutations: PrefixMutationEvent[] = [
		{ thread: mainAlpha.id, seq: 0, signal: 'skill_listing' },
		{ thread: mainAlphaExtra.id, seq: 0, signal: 'skill_listing' },
	]

	const filtered = filterCorpusByWorkspace(
		{
			threads: [mainAlpha, subAlphaNoCwd, mainAlphaExtra],
			requests,
			additions,
			catalogs,
			skillInvocations,
			prefixMutations,
		},
		'/tmp/ws-alpha',
	)

	assert.deepEqual(
		filtered.threads.map((t) => t.id),
		[mainAlpha.id, subAlphaNoCwd.id],
	)
	assert.deepEqual(
		filtered.requests.map((r) => r.id),
		['r1', 'r2'],
	)
	assert.deepEqual(
		filtered.catalogs.map((c) => c.hash),
		['cat-a'],
	)
	assert.deepEqual(
		filtered.skillInvocations.map((s) => s.name),
		['skill-a'],
	)
	assert.equal(filtered.prefixMutations.length, 1)
})

test('formatWorkspaceOption builds concise non-path labels', () => {
	const opt = formatWorkspaceOption({
		id: 'ws-1',
		name: 'feature-x',
		path: '/Users/private/secret/feature-x',
		kind: 'worktree',
		branch: 'feat/x',
		project: 'agent-ledger',
	})
	assert.equal(opt.id, 'ws-1')
	assert.equal(opt.label, 'agent-ledger / feature-x (feat/x)')
	assert.ok(!opt.label.includes('/Users/private'))
})

test('computeTodaySpend and formatStatusBarPresentation handle today bounds, replays, unpriced, and urgent windows', () => {
	const snapshots: readonly PriceSnapshot[] = loadPriceSnapshots()
	const now = new Date(2026, 10, 25, 14, 30, 0).getTime()
	const { startMs } = getLocalDayBounds(now)

	// One yesterday request (excluded), one replay today (excluded), one priced today ($0.074).
	const requests: Request[] = [
		makeRequest({ id: 'r-yesterday', thread: 't1', at: startMs - 1_000 }),
		makeRequest({
			id: 'r-today-replay',
			thread: 't1',
			at: startMs + 60_000,
			replayOf: 'r-yesterday' as RequestId,
		}),
		makeRequest({ id: 'r-today', thread: 't1', at: startMs + 120_000 }),
	]

	const today = computeTodaySpend(requests, snapshots, now)
	assert.equal(today.requests, 1)
	assert.equal(today.basis, 'exact')
	assert.ok(today.costUsd !== null && Math.abs(today.costUsd - 0.074) < 1e-9)

	const bar = formatStatusBarPresentation({ synced: true, today })
	assert.equal(bar.text, '$0.07 today')
	assert.equal(bar.tone, 'neutral')

	// Large spend rounds cleanly to integer dollars matching design 6.2 (`$38 today`).
	assert.equal(formatTodaySpendText(0), '$0 today')
	assert.equal(formatTodaySpendText(0.33), '$0.33 today')
	assert.equal(formatTodaySpendText(38.4), '$38 today')
	assert.equal(formatTodaySpendText(null), 'unpriced today')

	// Unpriced-only today stays null (never 0).
	const unpricedOnly = computeTodaySpend(
		[
			makeRequest({
				id: 'r-unpriced',
				thread: 't1',
				at: startMs + 1_000,
				model: 'unknown-model-x' as ModelId,
			}),
		],
		snapshots,
		now,
	)
	assert.equal(unpricedOnly.costUsd, null)
	assert.equal(formatStatusBarPresentation({ synced: true, today: unpricedOnly }).text, 'unpriced today')

	// Ready for PR 12 urgent window thresholds: >80% warning, >90% danger.
	const warnBar = formatStatusBarPresentation({
		synced: true,
		today: { ...today, costUsd: 38.2 },
		urgentWindow: { label: '5h', usedPercent: 85, estimated: false, state: 'ok', exhaustsAt: null, pace: null, resetsAt: null, detail: '5h 85% used (exact)' },
	})
	assert.equal(warnBar.text, '5h 85% · $38 today')
	assert.equal(warnBar.tone, 'warning')

	const dangerBar = formatStatusBarPresentation({
		synced: true,
		today: { ...today, costUsd: 38.2 },
		urgentWindow: { label: '5h', usedPercent: 94, estimated: false, state: 'ok', exhaustsAt: null, pace: null, resetsAt: null, detail: '5h 94% used (exact)' },
	})
	assert.equal(dangerBar.text, '5h 94% · $38 today')
	assert.equal(dangerBar.tone, 'danger')
})

test('paginateViewResponse slices rows and shrinks payloads to stay strictly under 1 MiB', () => {
	const snapshots = loadPriceSnapshots()
	const thread: Thread = {
		id: 't-big' as ThreadId,
		provider: 'claude',
		sessionId: 'sess-big',
		parent: null,
		agentType: null,
		source: 'main',
		startedAt: Date.UTC(2026, 10, 25, 10, 0, 0),
		file: 't-big.jsonl',
	}

	// Build a SummaryView with 400 synthetic models whose names are long enough to exceed a tight byte budget.
	const requests: Request[] = []
	for (let i = 0; i < 400; i += 1) {
		const paddedName = `synthetic-model-${String(i).padStart(4, '0')}-${'x'.repeat(2_000)}`
		requests.push(
			makeRequest({
				id: `req-${i}`,
				thread: thread.id,
				seq: i,
				model: paddedName as ModelId,
			}),
		)
	}

	const summary = buildSummaryView({ threads: [thread], requests, snapshots })
	assert.equal(summary.byModel.length, 400)

	// Tight byte budget forces dynamic shrinking below requested limit=200.
	const tightLimitBytes = 64 * 1024
	const page1 = paginateViewResponse({
		status: 'ready',
		view: summary,
		workspaces: [],
		workspaceId: null,
		offset: 0,
		limit: 200,
		maxBytes: tightLimitBytes,
	})
	assert.equal(page1.status, 'ready')
	assert.ok(page1.page)
	assert.ok(measureJsonBytes(page1) <= tightLimitBytes)
	assert.ok(page1.page.returned > 0 && page1.page.returned < 200)
	assert.equal(page1.page.total, 400)
	assert.equal(page1.page.hasMore, true)
	assert.equal(page1.page.nextOffset, page1.page.returned)

	// Default 1 MiB budget guarantees every response is strictly under 1_048_576 bytes.
	const defaultPage = paginateViewResponse({
		status: 'ready',
		view: summary,
		workspaces: [],
		workspaceId: null,
		offset: 0,
		limit: 200,
	})
	assert.ok(measureJsonBytes(defaultPage) < MAX_VIEW_RESPONSE_BYTES)

	// When not even 1 row fits under budget, returns explicit ViewResponseTooLarge instead of a stuck continuation.
	const tooSmallBudget = paginateViewResponse({
		status: 'ready',
		view: summary,
		workspaces: [{ id: 'ws-keep', label: 'keep', kind: 'worktree', branch: 'main' }],
		workspaceId: 'ws-keep',
		offset: 0,
		limit: 10,
		maxBytes: 1_024,
	})
	assert.equal(tooSmallBudget.status, 'error')
	if (tooSmallBudget.status !== 'error') throw new Error('Expected error response')
	assert.equal(tooSmallBudget.errorName, 'ViewResponseTooLarge')
	assert.equal(tooSmallBudget.view, null)
	assert.ok(measureJsonBytes(tooSmallBudget) <= 1_024)
})
