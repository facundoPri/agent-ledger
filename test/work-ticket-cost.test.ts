import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import type {
	Addition,
	Dispatch,
	Evidence,
	ModelId,
	Request,
	RequestId,
	Thread,
	ThreadId,
} from '../src/domain.ts'
import { readClaudeCorpus } from '../src/adapters/claude.ts'
import { analyzeWork, EVIDENCE_RANK, explainRef } from '../src/engine/work.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { resolveCacheDbPath } from '../src/store.ts'
import { loadClaudeFromCache, syncCache, syncOrca } from '../src/sync.ts'
import type { ExplainRefView, WorkView } from '../src/views.ts'
import { createOrcaFixture, SENTINEL_PRIVATE } from './fixtures/make.ts'

const SNAPSHOTS = loadPriceSnapshots()

function makeThread(
	id: string,
	overrides?: Partial<Thread>,
): Thread {
	return {
		id: id as ThreadId,
		provider: 'claude',
		sessionId: overrides?.sessionId ?? id.split('/').at(-1) ?? id,
		parent: overrides?.parent ?? null,
		agentType: overrides?.agentType ?? null,
		source: overrides?.source ?? 'main',
		startedAt: overrides?.startedAt ?? Date.UTC(2026, 10, 24, 10, 0, 0),
		file: overrides?.file ?? `${id}.jsonl`,
	}
}

function makeRequest(
	thread: string,
	seq: number,
	id: string,
	overrides?: Partial<Request>,
): Request {
	// Opus 5.5 default: 100k cacheRead ($0.02) + 20k cacheWrite5m ($0.10) + 1k output ($0.02) = $0.14
	return {
		id: id as RequestId,
		thread: thread as ThreadId,
		seq,
		segment: overrides?.segment ?? 0,
		at: overrides?.at ?? Date.UTC(2026, 10, 24, 10, seq, 0),
		model: (overrides?.model ?? 'claude-opus-5-5') as ModelId,
		tokens: overrides?.tokens ?? {
			uncached: 0,
			cacheRead: 100_000,
			cacheWrite5m: 20_000,
			cacheWrite1h: 0,
			output: 1_000,
			reasoning: 0,
		},
		usageTrust: overrides?.usageTrust ?? 'exact',
		skill: overrides?.skill ?? null,
		branch: overrides?.branch ?? null,
		cwd: overrides?.cwd ?? '/tmp/synth-work',
		replayOf: overrides?.replayOf ?? null,
		window: overrides?.window ?? null,
	}
}

async function captureCli(
	argv: readonly string[],
	options: { readonly claudeDir: string; readonly orcaDir: string; readonly ledgerHome: string },
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
	const out: string[] = []
	const err: string[] = []
	const code = await runCli(
		argv,
		{
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		},
		{
			claudeDir: options.claudeDir,
			orcaDir: options.orcaDir,
			ledgerHome: options.ledgerHome,
		},
	)
	return { code, stdout: out.join('\n'), stderr: err.join('\n') }
}

test('mid-thread branch switch moves later requests to the new ref and conserves total spend', () => {
	const tMain = makeThread('proj/sess-switch')
	const tUnattr = makeThread('proj/sess-unattr')

	const requests: Request[] = [
		makeRequest('proj/sess-switch', 0, 'msg_sw_0'),
		makeRequest('proj/sess-switch', 1, 'msg_sw_1'),
		makeRequest('proj/sess-switch', 2, 'msg_sw_2'),
		makeRequest('proj/sess-unattr', 0, 'msg_un_0'),
	]

	const evidence: Evidence[] = [
		{ thread: 'proj/sess-switch' as ThreadId, fromSeq: 0, ref: 'ticket:SYN-100', source: 'branch' },
		{ thread: 'proj/sess-switch' as ThreadId, fromSeq: 2, ref: 'ticket:SYN-200', source: 'branch' },
	]

	const analysis = analyzeWork({
		threads: [tMain, tUnattr],
		requests,
		evidence,
		snapshots: SNAPSHOTS,
	})

	const syn100 = analysis.rows.find((r) => r.ref === 'ticket:SYN-100')
	const syn200 = analysis.rows.find((r) => r.ref === 'ticket:SYN-200')
	const unattr = analysis.rows.find((r) => r.ref === 'unattributed')
	assert.ok(syn100 && syn200 && unattr)

	// Each request costs exactly $0.14.
	assert.equal(syn100.requests, 2)
	assert.ok(Math.abs((syn100.totalCostUsd ?? 0) - 0.28) < 1e-9)
	assert.equal(syn100.exactCostUsd, 0)
	assert.ok(Math.abs(syn100.inferredCostUsd - 0.28) < 1e-9)
	assert.equal(syn100.basis, 'estimated')

	assert.equal(syn200.requests, 1)
	assert.ok(Math.abs((syn200.totalCostUsd ?? 0) - 0.14) < 1e-9)
	assert.equal(syn200.basis, 'estimated')

	assert.equal(unattr.requests, 1)
	assert.equal(unattr.isUnattributed, true)
	assert.ok(Math.abs((unattr.totalCostUsd ?? 0) - 0.14) < 1e-9)

	// Conservation: sum of all rows equals grand total, and exact + inferred + unattributed equals grand total.
	const sumRows = analysis.rows.reduce((sum, r) => sum + (r.totalCostUsd ?? 0), 0)
	assert.ok(Math.abs(sumRows - (analysis.totals.totalCostUsd ?? 0)) < 1e-9)
	assert.ok(
		Math.abs(
			analysis.totals.exactCostUsd +
				analysis.totals.inferredCostUsd +
				analysis.totals.unattributedCostUsd -
				(analysis.totals.totalCostUsd ?? 0),
		) < 1e-9,
	)
})

test('subagent inherits parent ref at the spawning request (before a later parent branch switch)', () => {
	const tParent = makeThread('proj/sess-parent', { startedAt: Date.UTC(2026, 10, 24, 10, 0, 0) })
	const tSub = makeThread('proj/sess-parent/subagents/agent-a1', {
		sessionId: 'sess-parent',
		source: 'subagent',
		parent: { thread: 'proj/sess-parent' as ThreadId, toolUseId: 'toolu_spawn_1' },
		startedAt: Date.UTC(2026, 10, 24, 10, 1, 30),
	})

	const requests: Request[] = [
		// seq 0: on ticket:SYN-10; spawns subagent here
		makeRequest('proj/sess-parent', 0, 'msg_p0', { at: Date.UTC(2026, 10, 24, 10, 0, 0) }),
		// seq 1: receives tool_result for toolu_spawn_1
		makeRequest('proj/sess-parent', 1, 'msg_p1', { at: Date.UTC(2026, 10, 24, 10, 2, 0) }),
		// seq 2: parent switches branch to ticket:SYN-20 AFTER subagent ran
		makeRequest('proj/sess-parent', 2, 'msg_p2', { at: Date.UTC(2026, 10, 24, 10, 5, 0) }),
		// subagent has NO direct evidence of its own
		makeRequest('proj/sess-parent/subagents/agent-a1', 0, 'msg_s0', {
			at: Date.UTC(2026, 10, 24, 10, 1, 30),
		}),
	]
	const additions: Addition[] = [
		{
			thread: 'proj/sess-parent' as ThreadId,
			seq: 1,
			kind: 'tool_result',
			name: 'Agent',
			key: null,
			toolUseId: 'toolu_spawn_1',
			chars: 100,
			callChars: 50,
			image: false,
			persisted: false,
		},
	]
	const evidence: Evidence[] = [
		{ thread: 'proj/sess-parent' as ThreadId, fromSeq: 0, ref: 'ticket:SYN-10', source: 'branch' },
		{ thread: 'proj/sess-parent' as ThreadId, fromSeq: 2, ref: 'ticket:SYN-20', source: 'branch' },
	]

	const analysis = analyzeWork({
		threads: [tParent, tSub],
		requests,
		additions,
		evidence,
		snapshots: SNAPSHOTS,
	})

	const syn10 = analysis.rows.find((r) => r.ref === 'ticket:SYN-10')
	const syn20 = analysis.rows.find((r) => r.ref === 'ticket:SYN-20')
	assert.ok(syn10 && syn20)

	// Subagent cost ($0.14) must land on SYN-10 (parent's ref at seq 0), NOT SYN-20!
	assert.equal(syn10.requests, 3)
	assert.equal(syn10.threads, 2)
	assert.equal(syn10.subagentThreads, 1)
	assert.ok(Math.abs(syn10.subagentShare - 1 / 3) < 1e-9)

	assert.equal(syn20.requests, 1)
	assert.equal(syn20.subagentThreads, 0)

	const explained = explainRef(
		{ threads: [tParent, tSub], requests, additions, evidence, snapshots: SNAPSHOTS },
		'ticket:SYN-10',
	)
	assert.equal(explained.status, 'found')
	if (explained.status !== 'found') throw new Error('expected found')
	const inherited = explained.evidenceChain.find((item) => item.thread === tSub.id)
	assert.ok(inherited)
	assert.equal(inherited.inheritedFrom, tParent.id)
	assert.equal(inherited.spawnSeq, 0)
})

test('conflicting exact sources pick highest rank, set conflict flag, and compute coordination share and cache waste', () => {
	assert.equal(EVIDENCE_RANK.orca_item_link.rank, 1)
	assert.equal(EVIDENCE_RANK.dispatch_origin.rank, 2)
	assert.equal(EVIDENCE_RANK.worktree_meta.rank, 3)
	assert.equal(EVIDENCE_RANK.pr_link.rank, 4)
	assert.equal(EVIDENCE_RANK.branch.rank, 5)
	assert.equal(EVIDENCE_RANK.commit_trailer.rank, 6)

	const tWorker = makeThread('proj/sess-worker', { sessionId: 'sess-worker' })
	const tCoord = makeThread('proj/sess-coord', { sessionId: 'sess-coord' })

	const requests: Request[] = [
		// Worker cold start
		makeRequest('proj/sess-worker', 0, 'msg_w0', {
			at: Date.UTC(2026, 10, 24, 10, 0, 0),
			tokens: { uncached: 0, cacheRead: 0, cacheWrite5m: 60_000, cacheWrite1h: 0, output: 1_000, reasoning: 0 },
		}),
		// Worker TTL cache break after 20 min (rewrite = 40k, waste = 40k * (5 - 0.2) / 1e6 = $0.192)
		makeRequest('proj/sess-worker', 1, 'msg_w1', {
			at: Date.UTC(2026, 10, 24, 10, 20, 0),
			tokens: { uncached: 0, cacheRead: 20_000, cacheWrite5m: 45_000, cacheWrite1h: 0, output: 1_000, reasoning: 0 },
		}),
		// Coordinator thread attributed to the same ref
		makeRequest('proj/sess-coord', 0, 'msg_c0', {
			at: Date.UTC(2026, 10, 24, 10, 1, 0),
		}),
	]

	const dispatches: Dispatch[] = [
		{
			id: 'ctx_111111111111',
			task: 'task_111111111111',
			run: 'run_1',
			status: 'completed',
			failures: 0,
			retryOf: null,
			originRef: 'bot-item:item_top',
			worker: 'sess-worker' as ThreadId,
			coordinator: 'sess-coord' as ThreadId,
			join: 'exact',
			firstSeen: Date.UTC(2026, 10, 24, 10, 0, 0),
			lastSeen: Date.UTC(2026, 10, 24, 10, 20, 0),
		},
	]

	// Worker has rank 1 (item:item_top) AND rank 3 (ticket:SYN-999) -> rank 1 wins + conflict: true.
	const evidence: Evidence[] = [
		{ thread: 'proj/sess-worker' as ThreadId, fromSeq: 0, ref: 'item:item_top', source: 'orca_item_link' },
		{ thread: 'proj/sess-worker' as ThreadId, fromSeq: 0, ref: 'ticket:SYN-999', source: 'worktree_meta' },
		{ thread: 'proj/sess-coord' as ThreadId, fromSeq: 0, ref: 'item:item_top', source: 'worktree_meta' },
	]

	const analysis = analyzeWork({
		threads: [tWorker, tCoord],
		requests,
		evidence,
		dispatches,
		snapshots: SNAPSHOTS,
	})

	const row = analysis.rows.find((r) => r.ref === 'item:item_top')
	assert.ok(row)
	assert.equal(row.basis, 'exact')
	assert.equal(row.conflict, true)
	assert.deepEqual(row.conflictingRefs, ['ticket:SYN-999'])
	assert.equal(row.coordinationThreads, 1)
	assert.ok(row.coordinationShare > 0 && row.coordinationShare < 1)
	assert.equal(row.cacheBreaks, 1)
	assert.ok(Math.abs((row.cacheWasteUsd ?? 0) - 0.192) < 1e-9)
	assert.equal(analysis.totals.conflictRefs, 1)

	const explained = explainRef(
		{ threads: [tWorker, tCoord], requests, evidence, dispatches, snapshots: SNAPSHOTS },
		'item:item_top',
	)
	assert.equal(explained.status, 'found')
	if (explained.status !== 'found') throw new Error('expected found')
	assert.equal(explained.conflicts.length, 1)
	assert.equal(explained.conflicts[0]!.winnerSource, 'orca_item_link')
	assert.equal(explained.conflicts[0]!.otherSource, 'worktree_meta')
	assert.equal(explained.conflicts[0]!.otherRef, 'ticket:SYN-999')
})

test('all 6 evidence sources work end-to-end with cache.db vs --no-cache parity and zero SENTINEL-PRIVATE leakage', async () => {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-pr10-'))
	const claudeDir = join(root, 'claude')
	const orcaDir = join(root, 'orca')
	const ledgerHome = join(root, 'ledger-home')
	const gitRepoDir = join(root, 'git-repo')
	const worktreeDir = join(root, 'wt-linear')

	try {
		mkdirSync(join(claudeDir, 'projects', 'proj-work'), { recursive: true })
		mkdirSync(join(orcaDir, 'profiles', 'local-default'), { recursive: true })
		mkdirSync(gitRepoDir, { recursive: true })
		mkdirSync(worktreeDir, { recursive: true })

		// 1) Synthetic Orca SQLite DBs:
		//    worker session '22222222-2222-4222-8222-222222222222' has dispatch ctx_aaaaaaaaaaaa
		//    with item_link item_001 (rank 1) AND origin_ref bot-item:item_001 (rank 2).
		createOrcaFixture(orcaDir)

		// 2) Synthetic profiles/local-default/orca-data.json with worktreeMeta + SENTINEL-PRIVATE text fields.
		writeFileSync(
			join(orcaDir, 'profiles', 'local-default', 'orca-data.json'),
			JSON.stringify({
				projects: [
					{
						id: 'proj-uuid-1',
						displayName: SENTINEL_PRIVATE,
						gitRemoteIdentity: {
							canonicalKey: 'github.com/acme/demo-repo',
							remoteName: 'origin',
							remoteUrl: 'https://github.com/acme/demo-repo.git',
						},
					},
				],
				worktreeMeta: {
					[`proj-uuid-1::${worktreeDir}`]: {
						hostId: 'local',
						projectId: 'proj-uuid-1',
						displayName: SENTINEL_PRIVATE,
						comment: SENTINEL_PRIVATE,
						linkedLinearIssue: 'syn-303',
						linkedPR: 77,
					},
					'proj-uuid-1::/tmp/non-matching-bad-issue': {
						hostId: 'local',
						displayName: SENTINEL_PRIVATE,
						linkedLinearIssue: SENTINEL_PRIVATE,
					},
				},
			}),
			'utf8',
		)

		// 3) Real temporary git repo with a commit carrying SENTINEL-PRIVATE in body + author AND Ticket trailer.
		const commitIso = '2026-11-24T12:00:30.000Z'
		const gitEnv = {
			...process.env,
			GIT_AUTHOR_NAME: SENTINEL_PRIVATE,
			GIT_AUTHOR_EMAIL: 'synth@example.test',
			GIT_COMMITTER_NAME: SENTINEL_PRIVATE,
			GIT_COMMITTER_EMAIL: 'synth@example.test',
			GIT_AUTHOR_DATE: commitIso,
			GIT_COMMITTER_DATE: commitIso,
		}
		execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepoDir, env: gitEnv, stdio: 'ignore' })
		writeFileSync(join(gitRepoDir, 'notes.txt'), 'synthetic\n', 'utf8')
		execFileSync('git', ['add', 'notes.txt'], { cwd: gitRepoDir, env: gitEnv, stdio: 'ignore' })
		execFileSync(
			'git',
			['commit', '--no-gpg-sign', '-m', `feat: synthetic work ${SENTINEL_PRIVATE}\n\nTicket: trl-505`],
			{ cwd: gitRepoDir, env: gitEnv, stdio: 'ignore' },
		)

		const projDir = join(claudeDir, 'projects', 'proj-work')
		const mkLine = (params: {
			sessionId: string
			id: string
			at: string
			cwd: string
			branch: string
		}) =>
			JSON.stringify({
				parentUuid: null,
				sessionId: params.sessionId,
				cwd: params.cwd,
				gitBranch: params.branch,
				timestamp: params.at,
				message: {
					id: params.id,
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: SENTINEL_PRIVATE }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 100_000,
						cache_creation_input_tokens: 20_000,
						cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 1_000,
					},
				},
				type: 'assistant',
			})

		// Thread A: Orca worker session -> rank 1 orca_item_link (item:item_001) + rank 2 dispatch_origin
		//           AND conflicting rank 4 pr_link (pr:acme/demo-repo#88) -> item:item_001 wins with conflict: true!
		writeFileSync(
			join(projDir, '22222222-2222-4222-8222-222222222222.jsonl'),
			[
				mkLine({
					sessionId: '22222222-2222-4222-8222-222222222222',
					id: 'msg_orca_worker_0',
					at: '2026-11-24T10:05:00.000Z',
					cwd: '/tmp/synthetic-no-git',
					branch: `feat/ignored-branch-${SENTINEL_PRIVATE}`,
				}),
				JSON.stringify({
					type: 'pr-link',
					sessionId: '22222222-2222-4222-8222-222222222222',
					prNumber: 88,
					prRepository: 'acme/demo-repo',
					prUrl: 'https://github.com/acme/demo-repo/pull/88',
					note: SENTINEL_PRIVATE,
					timestamp: '2026-11-24T10:06:00.000Z',
				}),
			].join('\n') + '\n',
			'utf8',
		)

		// Thread B: worktree_meta -> ticket:SYN-303 (rank 3, exact)
		writeFileSync(
			join(projDir, 'sess-worktree.jsonl'),
			mkLine({
				sessionId: 'sess-worktree',
				id: 'msg_wt_0',
				at: '2026-11-24T11:00:00.000Z',
				cwd: worktreeDir,
				branch: `main-${SENTINEL_PRIVATE}`,
			}) + '\n',
			'utf8',
		)

		// Thread C: pr-link only -> pr:acme/demo-repo#99 (rank 4, exact)
		writeFileSync(
			join(projDir, 'sess-prlink.jsonl'),
			[
				mkLine({
					sessionId: 'sess-prlink',
					id: 'msg_pr_0',
					at: '2026-11-24T11:10:00.000Z',
					cwd: '/tmp/synthetic-no-git',
					branch: 'main',
				}),
				JSON.stringify({
					type: 'pr-link',
					sessionId: 'sess-prlink',
					prNumber: 99,
					prRepository: 'acme/demo-repo',
					prUrl: 'https://github.com/acme/demo-repo/pull/99',
					timestamp: '2026-11-24T11:11:00.000Z',
				}),
			].join('\n') + '\n',
			'utf8',
		)

		// Thread D: branch switch mid-thread with SENTINEL-PRIVATE inside branch name -> ticket:BRN-401 then ticket:BRN-402
		writeFileSync(
			join(projDir, 'sess-branch.jsonl'),
			[
				mkLine({
					sessionId: 'sess-branch',
					id: 'msg_br_0',
					at: '2026-11-24T11:20:00.000Z',
					cwd: '/tmp/synthetic-no-git',
					branch: `feat/brn-401-${SENTINEL_PRIVATE}`,
				}),
				mkLine({
					sessionId: 'sess-branch',
					id: 'msg_br_1',
					at: '2026-11-24T11:21:00.000Z',
					cwd: '/tmp/synthetic-no-git',
					branch: `fix/brn-402-${SENTINEL_PRIVATE}`,
				}),
			].join('\n') + '\n',
			'utf8',
		)

		// Thread E: commit_trailer via real git log -> ticket:TRL-505 (rank 6, inferred)
		writeFileSync(
			join(projDir, 'sess-git.jsonl'),
			mkLine({
				sessionId: 'sess-git',
				id: 'msg_git_0',
				at: '2026-11-24T12:00:00.000Z',
				cwd: gitRepoDir,
				branch: SENTINEL_PRIVATE,
			}) + '\n',
			'utf8',
		)

		// Thread F: unattributed (no evidence anywhere)
		writeFileSync(
			join(projDir, 'sess-none.jsonl'),
			mkLine({
				sessionId: 'sess-none',
				id: 'msg_none_0',
				at: '2026-11-24T12:10:00.000Z',
				cwd: '/tmp/nonexistent-dir-pr10',
				branch: SENTINEL_PRIVATE,
			}) + '\n',
			'utf8',
		)

		const envOpts = { claudeDir, orcaDir, ledgerHome }

		// Full sync (journals Orca + rebuilds cache.db with all 6 evidence sources)
		const syncRes = await captureCli(['sync', '--summary'], envOpts)
		assert.equal(syncRes.code, 0, syncRes.stderr)
		assert.ok(!syncRes.stdout.includes(SENTINEL_PRIVATE))

		// Cached vs --no-cache parity for work --json
		const cachedWorkRes = await captureCli(['work', '--json'], envOpts)
		const noCacheWorkRes = await captureCli(['work', '--json', '--no-cache'], envOpts)
		assert.equal(cachedWorkRes.code, 0, cachedWorkRes.stderr)
		assert.equal(noCacheWorkRes.code, 0, noCacheWorkRes.stderr)

		const cachedWork = JSON.parse(cachedWorkRes.stdout) as WorkView
		const noCacheWork = JSON.parse(noCacheWorkRes.stdout) as WorkView
		assert.deepEqual(
			{ ...cachedWork, generatedAt: 0 },
			{ ...noCacheWork, generatedAt: 0 },
			'cache.db and --no-cache must produce identical work view JSON',
		)

		// Verify all expected refs and their attribution sources/basis
		const byRef = new Map(cachedWork.rows.map((r) => [r.ref, r]))
		assert.equal(byRef.get('item:item_001')?.basis, 'exact')
		assert.equal(byRef.get('item:item_001')?.conflict, true)
		assert.deepEqual(byRef.get('item:item_001')?.conflictingRefs, ['pr:acme/demo-repo#88'])
		assert.deepEqual(byRef.get('item:item_001')?.sources, ['orca_item_link'])

		assert.equal(byRef.get('ticket:SYN-303')?.basis, 'exact')
		assert.deepEqual(byRef.get('ticket:SYN-303')?.sources, ['worktree_meta'])

		assert.equal(byRef.get('pr:acme/demo-repo#99')?.basis, 'exact')
		assert.deepEqual(byRef.get('pr:acme/demo-repo#99')?.sources, ['pr_link'])

		assert.equal(byRef.get('ticket:BRN-401')?.basis, 'estimated')
		assert.deepEqual(byRef.get('ticket:BRN-401')?.sources, ['branch'])

		assert.equal(byRef.get('ticket:BRN-402')?.basis, 'estimated')
		assert.deepEqual(byRef.get('ticket:BRN-402')?.sources, ['branch'])

		assert.equal(byRef.get('ticket:TRL-505')?.basis, 'estimated')
		assert.deepEqual(byRef.get('ticket:TRL-505')?.sources, ['commit_trailer'])

		assert.equal(byRef.get('unattributed')?.requests, 1)
		assert.equal(cachedWork.totals.requests, 7)

		// Verify explain ref parity (cache vs --no-cache)
		const cachedExplain = await captureCli(['explain', 'ref', 'item:item_001', '--json'], envOpts)
		const noCacheExplain = await captureCli(
			['explain', 'ref', 'item:item_001', '--json', '--no-cache'],
			envOpts,
		)
		assert.equal(cachedExplain.code, 0, cachedExplain.stderr)
		assert.equal(noCacheExplain.code, 0, noCacheExplain.stderr)
		const expCached = JSON.parse(cachedExplain.stdout) as ExplainRefView
		const expNoCache = JSON.parse(noCacheExplain.stdout) as ExplainRefView
		assert.deepEqual({ ...expCached, generatedAt: 0 }, { ...expNoCache, generatedAt: 0 })
		assert.equal(expCached.result.status, 'found')

		// Verify work --summary and explain ref --summary NEVER print ticket keys, PRs, items, paths, or SENTINEL-PRIVATE!
		const workSummary = await captureCli(['work', '--summary'], envOpts)
		const explainSummary = await captureCli(['explain', 'ref', 'ticket:SYN-303', '--summary'], envOpts)
		assert.equal(workSummary.code, 0)
		assert.equal(explainSummary.code, 0)
		for (const out of [workSummary.stdout, explainSummary.stdout]) {
			for (const forbidden of [
				SENTINEL_PRIVATE,
				'SYN-303',
				'BRN-401',
				'BRN-402',
				'TRL-505',
				'item_001',
				'acme/demo-repo',
				gitRepoDir,
				worktreeDir,
				claudeDir,
			]) {
				assert.ok(!out.includes(forbidden), `--summary leaked "${forbidden}":\n${out}`)
			}
		}

		// Verify SENTINEL-PRIVATE never appears in work --json, work text, explain text, cache.db, or journal!
		const workText = await captureCli(['work'], envOpts)
		const explainText = await captureCli(['explain', 'ref', 'ticket:TRL-505'], envOpts)
		assert.equal(workText.code, 0)
		assert.equal(explainText.code, 0)
		for (const out of [cachedWorkRes.stdout, workText.stdout, explainText.stdout, cachedExplain.stdout]) {
			assert.ok(!out.includes(SENTINEL_PRIVATE), 'SENTINEL-PRIVATE leaked into CLI output')
		}

		const dbPath = resolveCacheDbPath({ ledgerHome })
		const rawDbText = readFileSync(dbPath).toString('latin1')
		assert.ok(!rawDbText.includes(SENTINEL_PRIVATE), 'SENTINEL-PRIVATE leaked into raw cache.db bytes')

		const inspectDb = new DatabaseSync(dbPath, { readOnly: true })
		try {
			const evRows = inspectDb.prepare('SELECT * FROM evidence').all()
			assert.ok(evRows.length >= 7)
			assert.ok(!JSON.stringify(evRows).includes(SENTINEL_PRIVATE))
		} finally {
			inspectDb.close()
		}

		const journalDir = join(ledgerHome, 'journal')
		for (const f of readdirSync(journalDir)) {
			if (!f.endsWith('.ndjson')) continue
			const content = readFileSync(join(journalDir, f), 'utf8')
			assert.ok(!content.includes(SENTINEL_PRIVATE), `SENTINEL-PRIVATE leaked into journal ${f}`)
		}
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('background subagent inherits spawning request before later parent branch switch and unpriced spend avoids false exact recommendation', () => {
	const tParent = makeThread('proj/sess-bg-parent', {
		startedAt: Date.UTC(2026, 10, 24, 10, 0, 0),
	})
	const tChild = makeThread('proj/sess-bg-parent/subagents/agent-bg1', {
		sessionId: 'sess-bg-parent',
		parent: { thread: 'proj/sess-bg-parent' as ThreadId, toolUseId: 'toolu_bg_1' },
		agentType: 'Explore',
		source: 'subagent',
		startedAt: Date.UTC(2026, 10, 24, 10, 0, 15),
	})

	const requests: Request[] = [
		makeRequest('proj/sess-bg-parent', 0, 'msg_bg_p0', {
			at: Date.UTC(2026, 10, 24, 10, 0, 0),
		}),
		makeRequest('proj/sess-bg-parent', 1, 'msg_bg_p1', {
			at: Date.UTC(2026, 10, 24, 10, 1, 0),
		}),
		makeRequest('proj/sess-bg-parent', 2, 'msg_bg_p2', {
			at: Date.UTC(2026, 10, 24, 10, 2, 0),
		}),
		makeRequest('proj/sess-bg-parent/subagents/agent-bg1', 0, 'msg_bg_c0', {
			at: Date.UTC(2026, 10, 24, 10, 0, 20),
		}),
	]
	const additions: Addition[] = [
		{
			thread: 'proj/sess-bg-parent' as ThreadId,
			seq: 2,
			kind: 'tool_result',
			name: 'Agent',
			key: null,
			toolUseId: 'toolu_bg_1',
			chars: 100,
			callChars: 50,
			image: false,
			persisted: false,
		},
	]
	const evidence: Evidence[] = [
		{ thread: 'proj/sess-bg-parent' as ThreadId, fromSeq: 0, untilSeq: 0, ref: 'ticket:SYN-10', source: 'branch' },
		{ thread: 'proj/sess-bg-parent' as ThreadId, fromSeq: 1, ref: 'ticket:SYN-20', source: 'branch' },
	]

	const analysis = analyzeWork({
		threads: [tParent, tChild],
		requests,
		additions,
		evidence,
		snapshots: SNAPSHOTS,
	})

	const syn10 = analysis.rows.find((r) => r.ref === 'ticket:SYN-10')
	const syn20 = analysis.rows.find((r) => r.ref === 'ticket:SYN-20')
	assert.ok(syn10 && syn20)
	// Parent seq 0 + background child seq 0 -> 2 requests on SYN-10; parent seq 1 + seq 2 -> 2 requests on SYN-20.
	assert.equal(syn10.requests, 2)
	assert.equal(syn10.subagentThreads, 1)
	assert.equal(syn20.requests, 2)
	assert.equal(syn20.subagentThreads, 0)

	// Unpriced-only corpus must not claim 100% exact attribution.
	const unpriced = analyzeWork({
		threads: [makeThread('proj/sess-unpriced')],
		requests: [
			makeRequest('proj/sess-unpriced', 0, 'msg_unpriced_0', {
				model: 'unknown-future-model' as ModelId,
			}),
		],
		evidence: [],
		snapshots: SNAPSHOTS,
	})
	assert.equal(unpriced.totals.totalCostUsd, null)
	assert.equal(unpriced.recommendation.kind, 'none')
	assert.equal(
		unpriced.recommendation.action,
		'No priced spend in range to evaluate exact versus inferred attribution.',
	)
})

test('PR URL fallback, branch transitions, worktree bounds, git refresh, corrupt worktree retry, and flag parity', async () => {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-pr10-regressions-'))
	try {
		const claudeDir = join(root, 'claude')
		const orcaDir = join(root, 'orca')
		const ledgerHome = join(root, 'ledger')
		const worktreeDir = join(root, 'wt-bound')
		const unlinkedDir = join(root, 'unlinked-dir')
		const gitRepoDir = join(root, 'git-refresh-repo')
		const projDir = join(claudeDir, 'projects', 'proj-reg')
		mkdirSync(projDir, { recursive: true })
		mkdirSync(join(orcaDir, 'profiles', 'local-default'), { recursive: true })
		mkdirSync(worktreeDir, { recursive: true })
		mkdirSync(unlinkedDir, { recursive: true })
		mkdirSync(gitRepoDir, { recursive: true })

		const orcaDataPath = join(orcaDir, 'profiles', 'local-default', 'orca-data.json')
		createOrcaFixture(orcaDir)
		const validOrcaData = JSON.stringify({
			projects: [],
			worktreeMeta: {
				[`p1::${worktreeDir}`]: {
					hostId: 'local',
					linkedLinearIssue: 'SYN-20',
				},
			},
		})
		writeFileSync(orcaDataPath, validOrcaData, 'utf8')

		execFileSync('git', ['init', '-q'], { cwd: gitRepoDir })
		execFileSync('git', ['config', 'user.email', 'synth@example.test'], { cwd: gitRepoDir })
		execFileSync('git', ['config', 'user.name', 'Synthetic'], { cwd: gitRepoDir })
		writeFileSync(join(gitRepoDir, 'init.txt'), 'init\n', 'utf8')
		execFileSync('git', ['add', '.'], { cwd: gitRepoDir })
		execFileSync(
			'git',
			['commit', '--no-gpg-sign', '-q', '-m', 'chore: initial commit without ticket'],
			{
				cwd: gitRepoDir,
				env: {
					...process.env,
					GIT_AUTHOR_DATE: '2026-11-24T09:00:00Z',
					GIT_COMMITTER_DATE: '2026-11-24T09:00:00Z',
				},
			},
		)

		const mkLine = (params: {
			sessionId: string
			id: string
			at: string
			cwd?: string | null
			branch?: string | null
		}) =>
			JSON.stringify({
				type: 'assistant',
				sessionId: params.sessionId,
				...(params.cwd !== undefined && params.cwd !== null ? { cwd: params.cwd } : {}),
				...(params.branch !== undefined && params.branch !== null ? { gitBranch: params.branch } : {}),
				timestamp: params.at,
				message: {
					id: params.id,
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: 'ok' }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 100_000,
						cache_creation_input_tokens: 20_000,
						cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 1_000,
					},
				},
			})

		// 1) PR URL qualified ref + new PR after branch switch applies to seq 1 (first request on new branch)
		writeFileSync(
			join(projDir, 'sess-pr-branch.jsonl'),
			[
				mkLine({
					sessionId: 'sess-pr-branch',
					id: 'msg_prb_0',
					at: '2026-11-24T10:00:00.000Z',
					cwd: unlinkedDir,
					branch: 'feat/SYN-10',
				}),
				JSON.stringify({
					type: 'pr-link',
					sessionId: 'sess-pr-branch',
					prNumber: 42,
					prUrl: 'https://github.com/acme/api/pull/42',
					timestamp: '2026-11-24T10:00:10.000Z',
				}),
				mkLine({
					sessionId: 'sess-pr-branch',
					id: 'msg_prb_1',
					at: '2026-11-24T10:01:00.000Z',
					cwd: unlinkedDir,
					branch: 'feat/SYN-11',
				}),
				JSON.stringify({
					type: 'pr-link',
					sessionId: 'sess-pr-branch',
					prNumber: 43,
					prUrl: 'https://github.com/acme/api/pull/43',
					timestamp: '2026-11-24T10:01:10.000Z',
				}),
			].join('\n') + '\n',
			'utf8',
		)

		// 2) Branch switch to non-ticket branch ('main') ends branch evidence; missing branch metadata does not.
		writeFileSync(
			join(projDir, 'sess-branch-end.jsonl'),
			[
				mkLine({
					sessionId: 'sess-branch-end',
					id: 'msg_be_0',
					at: '2026-11-24T10:10:00.000Z',
					cwd: unlinkedDir,
					branch: 'feat/END-10',
				}),
				mkLine({
					sessionId: 'sess-branch-end',
					id: 'msg_be_1',
					at: '2026-11-24T10:11:00.000Z',
					cwd: unlinkedDir,
					branch: null,
				}),
				mkLine({
					sessionId: 'sess-branch-end',
					id: 'msg_be_2',
					at: '2026-11-24T10:12:00.000Z',
					cwd: unlinkedDir,
					branch: 'main',
				}),
			].join('\n') + '\n',
			'utf8',
		)

		// 3) Worktree meta starts at seq 1 (not backdated to seq 0) and ends at seq 2 when leaving worktree.
		writeFileSync(
			join(projDir, 'sess-wt-bounds.jsonl'),
			[
				mkLine({
					sessionId: 'sess-wt-bounds',
					id: 'msg_wtb_0',
					at: '2026-11-24T10:20:00.000Z',
					cwd: unlinkedDir,
					branch: 'main',
				}),
				mkLine({
					sessionId: 'sess-wt-bounds',
					id: 'msg_wtb_1',
					at: '2026-11-24T10:21:00.000Z',
					cwd: worktreeDir,
					branch: 'main',
				}),
				mkLine({
					sessionId: 'sess-wt-bounds',
					id: 'msg_wtb_2',
					at: '2026-11-24T10:22:00.000Z',
					cwd: unlinkedDir,
					branch: 'main',
				}),
			].join('\n') + '\n',
			'utf8',
		)

		// 4) Git repo thread initially has no ticket commit; ticket commit will be added AFTER initial sync!
		writeFileSync(
			join(projDir, 'sess-git-late.jsonl'),
			mkLine({
				sessionId: 'sess-git-late',
				id: 'msg_gl_0',
				at: '2026-11-24T11:00:00.000Z',
				cwd: gitRepoDir,
				branch: 'main',
			}) + '\n',
			'utf8',
		)

		const envOpts = { claudeDir, orcaDir, ledgerHome }
		await syncOrca(envOpts)
		await syncCache(envOpts)

		const initialWorkRes = await captureCli(['work', '--json'], envOpts)
		assert.equal(initialWorkRes.code, 0, initialWorkRes.stderr)
		const initialWork = JSON.parse(initialWorkRes.stdout) as WorkView
		const byRef1 = new Map(initialWork.rows.map((r) => [r.ref, r]))

		// PR URL qualified refs + seq 1 attributed to PR 43 (not PR 42)
		assert.equal(byRef1.get('pr:acme/api#42')?.requests, 1)
		assert.equal(byRef1.get('pr:acme/api#43')?.requests, 1)
		// Branch ended on 'main' at seq 2, kept across missing metadata at seq 1
		assert.equal(byRef1.get('ticket:END-10')?.requests, 2)
		// Worktree meta only attributed seq 1 (not seq 0 or seq 2)
		assert.equal(byRef1.get('ticket:SYN-20')?.requests, 1)
		// Unattributed = seq 2 of sess-branch-end + seq 0 & seq 2 of sess-wt-bounds + seq 0 of sess-git-late = 4
		assert.equal(byRef1.get('unattributed')?.requests, 4)

		// Flag parity: verify seeded dispatches appear when enabled and are suppressed when disabled in both modes.
		const cachedWithDisp = await loadClaudeFromCache({
			...envOpts,
			includeEvidence: false,
			includeDispatches: true,
		})
		const noCacheWithDisp = await loadClaudeFromCache({
			...envOpts,
			noCache: true,
			includeEvidence: false,
			includeDispatches: true,
		})
		assert.ok(cachedWithDisp.dispatches.length > 0, 'seeded dispatch must load when includeDispatches is true')
		assert.equal(cachedWithDisp.dispatches.length, noCacheWithDisp.dispatches.length)
		assert.equal(cachedWithDisp.evidence.length, 0)
		assert.equal(noCacheWithDisp.evidence.length, 0)

		const cachedNoEv = await loadClaudeFromCache({
			...envOpts,
			includeEvidence: false,
			includeDispatches: false,
		})
		const noCacheNoEv = await loadClaudeFromCache({
			...envOpts,
			noCache: true,
			includeEvidence: false,
			includeDispatches: false,
		})
		assert.equal(cachedNoEv.evidence.length, 0)
		assert.equal(noCacheNoEv.evidence.length, 0)
		assert.equal(cachedNoEv.dispatches.length, 0)
		assert.equal(noCacheNoEv.dispatches.length, 0)

		const cachedEvNoDisp = await loadClaudeFromCache({
			...envOpts,
			includeEvidence: true,
			includeDispatches: false,
		})
		const noCacheEvNoDisp = await loadClaudeFromCache({
			...envOpts,
			noCache: true,
			includeEvidence: true,
			includeDispatches: false,
		})
		assert.ok(cachedEvNoDisp.evidence.length > 0)
		assert.equal(cachedEvNoDisp.evidence.length, noCacheEvNoDisp.evidence.length)
		assert.equal(cachedEvNoDisp.dispatches.length, 0)
		assert.equal(noCacheEvNoDisp.dispatches.length, 0)

		// Git commit added AFTER initial sync without changing any transcript refreshes cached work view!
		writeFileSync(join(gitRepoDir, 'late.txt'), 'late\n', 'utf8')
		execFileSync('git', ['add', '.'], { cwd: gitRepoDir })
		execFileSync(
			'git',
			['commit', '--no-gpg-sign', '-q', '-m', 'feat: finish work\n\nTicket: LATE-99'],
			{
				cwd: gitRepoDir,
				env: {
					...process.env,
					GIT_AUTHOR_DATE: '2026-11-24T11:00:30Z',
					GIT_COMMITTER_DATE: '2026-11-24T11:00:30Z',
				},
			},
		)

		const afterGitWorkRes = await captureCli(['work', '--json'], envOpts)
		assert.equal(afterGitWorkRes.code, 0, afterGitWorkRes.stderr)
		const afterGitWork = JSON.parse(afterGitWorkRes.stdout) as WorkView
		const byRef2 = new Map(afterGitWork.rows.map((r) => [r.ref, r]))
		assert.equal(byRef2.get('ticket:LATE-99')?.requests, 1)
		assert.equal(byRef2.get('unattributed')?.requests, 3)

		// Corrupt orca-data.json preserves prior worktree evidence, exposes parse error (even with dispatches=true, evidence=false), and retries when fixed!
		writeFileSync(orcaDataPath, '{corrupt json', 'utf8')
		const duringCorrupt = await loadClaudeFromCache({
			...envOpts,
			includeParseErrors: true,
			includeEvidence: true,
		})
		assert.ok(
			duringCorrupt.parseErrors.some((e) => e.file.endsWith('orca-data.json')),
			'orca_worktree parse error must be returned when includeParseErrors is true',
		)
		assert.ok(
			duringCorrupt.evidence.some((e) => e.ref === 'ticket:SYN-20' && e.source === 'worktree_meta'),
			'prior worktree_meta evidence must be preserved across a failed metadata read',
		)
		// Switching to a different Orca profile whose metadata read fails must not keep the previous profile's intervals.
		const otherOrcaDir = join(root, 'orca-other')
		mkdirSync(join(otherOrcaDir, 'profiles', 'local-default'), { recursive: true })
		createOrcaFixture(otherOrcaDir)
		writeFileSync(join(otherOrcaDir, 'profiles', 'local-default', 'orca-data.json'), '{corrupt json', 'utf8')
		const afterProfileSwitch = await loadClaudeFromCache({
			...envOpts,
			orcaDir: otherOrcaDir,
			includeEvidence: true,
		})
		assert.ok(
			!afterProfileSwitch.evidence.some((e) => e.source === 'worktree_meta'),
			'worktree intervals from the previous Orca profile must be cleared when the new profile read fails',
		)
		const noCacheDispDiag = await loadClaudeFromCache({
			...envOpts,
			noCache: true,
			includeDispatches: true,
			includeEvidence: false,
			includeParseErrors: true,
		})
		assert.ok(
			noCacheDispDiag.parseErrors.some((e) => e.file.endsWith('orca-data.json')),
			'uncached load with includeDispatches=true, includeEvidence=false, includeParseErrors=true must collect worktree parse errors',
		)

		// Restore valid orca-data.json with updated ticket -> next sync must retry and pick up SYN-21!
		writeFileSync(
			orcaDataPath,
			JSON.stringify({
				projects: [],
				worktreeMeta: {
					[`p1::${worktreeDir}`]: {
						hostId: 'local',
						linkedLinearIssue: 'SYN-21',
					},
				},
			}),
			'utf8',
		)
		const afterRecover = await loadClaudeFromCache({
			...envOpts,
			includeParseErrors: true,
			includeEvidence: true,
		})
		assert.equal(
			afterRecover.parseErrors.filter((e) => e.file.endsWith('orca-data.json')).length,
			0,
		)
		assert.ok(
			afterRecover.evidence.some((e) => e.ref === 'ticket:SYN-21' && e.source === 'worktree_meta'),
		)
		assert.ok(
			!afterRecover.evidence.some((e) => e.ref === 'ticket:SYN-20' && e.source === 'worktree_meta'),
		)

		// Simulate an interrupted sync (derived revision cleared without changing input files) -> next sync repairs!
		const dbPath = resolveCacheDbPath({ ledgerHome })
		const mutateDb = new DatabaseSync(dbPath)
		try {
			mutateDb.exec("DELETE FROM source_file WHERE provider = 'git_trailer'")
		} finally {
			mutateDb.close()
		}
		const repairedWorkRes = await captureCli(['work', '--json'], envOpts)
		assert.equal(repairedWorkRes.code, 0, repairedWorkRes.stderr)
		const repairedWork = JSON.parse(repairedWorkRes.stdout) as WorkView
		assert.equal(
			repairedWork.rows.find((r) => r.ref === 'ticket:LATE-99')?.requests,
			1,
			'interrupted derived git_trailer state must be detected and repaired on next incremental sync',
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('a pr-link does not pin requests after the thread switches to another ticket branch', async () => {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-pr10-prlink-'))
	try {
		const claudeDir = join(root, 'claude')
		const projDir = join(claudeDir, 'projects', 'proj-prlink')
		mkdirSync(projDir, { recursive: true })
		const sessionId = '33333333-3333-4333-8333-333333333333'
		const msg = (id: string, at: string, branch: string) =>
			JSON.stringify({
				parentUuid: null,
				sessionId,
				cwd: '/tmp/synthetic-no-git',
				gitBranch: branch,
				timestamp: at,
				message: {
					id,
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: 'x' }],
					usage: { input_tokens: 10, output_tokens: 10 },
				},
				type: 'assistant',
			})
		writeFileSync(
			join(projDir, `${sessionId}.jsonl`),
			[
				msg('msg_a0', '2026-11-24T10:00:00.000Z', 'feat/abc-1-first'),
				JSON.stringify({
					type: 'pr-link',
					sessionId,
					prNumber: 5,
					prRepository: 'acme/demo-repo',
					prUrl: 'https://github.com/acme/demo-repo/pull/5',
					timestamp: '2026-11-24T10:01:00.000Z',
				}),
				msg('msg_a1', '2026-11-24T10:02:00.000Z', 'feat/abc-1-first'),
				JSON.stringify({
					type: 'pr-link',
					sessionId,
					prNumber: 6,
					prRepository: 'acme/demo-repo',
					prUrl: 'https://github.com/acme/demo-repo/pull/6',
					timestamp: '2026-11-24T10:05:00.000Z',
				}),
				msg('msg_a2', '2026-11-24T10:03:00.000Z', 'feat/abc-2-second'),
				msg('msg_a3', '2026-11-24T10:04:00.000Z', 'feat/abc-2-second'),
			].join('\n') + '\n',
			'utf8',
		)
		const corpus = await readClaudeCorpus({ claudeDir })
		const analysis = analyzeWork({
			threads: corpus.threads,
			requests: corpus.requests,
			evidence: corpus.evidence,
			snapshots: SNAPSHOTS,
		})
		const byRef = new Map(analysis.rows.map((r) => [r.ref, r.requests]))
		assert.equal(byRef.get('pr:acme/demo-repo#5'), 2)
		assert.equal(byRef.get('ticket:ABC-2'), 2)
		assert.equal(byRef.has('pr:acme/demo-repo#6'), false)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
