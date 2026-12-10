import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import type { Evidence } from '../src/domain.ts'
import { readClaudeCorpus } from '../src/adapters/claude.ts'
import { resolveCacheDbPath } from '../src/store.ts'
import { loadClaudeFromCache, syncCache, syncOrca } from '../src/sync.ts'
import { createOrcaFixture, SENTINEL_PRIVATE } from './fixtures/make.ts'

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

/** Stable, comparable one-line description of each evidence row (thread id shortened to its last segment). */
function describeEvidence(evidence: readonly Evidence[]): string[] {
	return evidence
		.map(
			(e) =>
				`${e.thread.split('/').at(-1)}|${e.fromSeq}|${e.untilSeq ?? ''}|${e.ref}|${e.source}`,
		)
		.sort()
}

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

		// Cached vs --no-cache parity for the loaded evidence and requests
		const cachedLoad = await loadClaudeFromCache({ ...envOpts, includeEvidence: true })
		const noCacheLoad = await loadClaudeFromCache({ ...envOpts, noCache: true, includeEvidence: true })
		assert.deepEqual(
			describeEvidence(cachedLoad.evidence),
			describeEvidence(noCacheLoad.evidence),
			'cache.db and --no-cache must load identical evidence',
		)
		assert.equal(cachedLoad.requests.length, 7)
		assert.equal(noCacheLoad.requests.length, 7)

		// Verify all expected refs and the source that produced each one
		assert.deepEqual(describeEvidence(cachedLoad.evidence), [
			'22222222-2222-4222-8222-222222222222|0||item:item_001|dispatch_origin',
			'22222222-2222-4222-8222-222222222222|0||item:item_001|orca_item_link',
			'22222222-2222-4222-8222-222222222222|0||pr:acme/demo-repo#88|pr_link',
			'sess-branch|0|0|ticket:BRN-401|branch',
			'sess-branch|1||ticket:BRN-402|branch',
			'sess-git|0||ticket:TRL-505|commit_trailer',
			'sess-prlink|0||pr:acme/demo-repo#99|pr_link',
			'sess-worktree|0||ticket:SYN-303|worktree_meta',
		])

		// summary parity and zero leakage in every output mode
		const cachedSummaryRes = await captureCli(['summary', '--json'], envOpts)
		const noCacheSummaryRes = await captureCli(['summary', '--json', '--no-cache'], envOpts)
		assert.equal(cachedSummaryRes.code, 0, cachedSummaryRes.stderr)
		assert.equal(noCacheSummaryRes.code, 0, noCacheSummaryRes.stderr)
		const stripGenerated = (raw: string) => {
			const { generatedAt: _g, ...rest } = JSON.parse(raw) as Record<string, unknown>
			return rest
		}
		assert.deepEqual(stripGenerated(cachedSummaryRes.stdout), stripGenerated(noCacheSummaryRes.stdout))
		assert.equal((JSON.parse(cachedSummaryRes.stdout) as { totals: { requests: number } }).totals.requests, 7)

		const summaryText = await captureCli(['summary'], envOpts)
		const summaryShort = await captureCli(['summary', '--summary'], envOpts)
		assert.equal(summaryText.code, 0)
		assert.equal(summaryShort.code, 0)
		for (const out of [cachedSummaryRes.stdout, summaryText.stdout, summaryShort.stdout]) {
			assert.ok(!out.includes(SENTINEL_PRIVATE), 'SENTINEL-PRIVATE leaked into CLI output')
		}
		for (const forbidden of [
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
			assert.ok(!summaryShort.stdout.includes(forbidden), `--summary leaked "${forbidden}"`)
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

		const initial = await loadClaudeFromCache({ ...envOpts, includeEvidence: true })
		const initialEvidence = describeEvidence(initial.evidence)
		assert.deepEqual(initialEvidence, [
			// PR URL qualified refs; the second PR applies from seq 1 (the first request on the new branch).
			'sess-pr-branch|0|0|pr:acme/api#42|pr_link',
			'sess-pr-branch|0|0|ticket:SYN-10|branch',
			'sess-pr-branch|1||pr:acme/api#43|pr_link',
			'sess-pr-branch|1||ticket:SYN-11|branch',
			// Branch ends on 'main' at seq 2 and is kept across missing metadata at seq 1.
			'sess-branch-end|0|1|ticket:END-10|branch',
			// Worktree meta covers only seq 1 (not backdated to seq 0, ended when leaving the worktree).
			'sess-wt-bounds|1|1|ticket:SYN-20|worktree_meta',
		].sort())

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

		const afterGit = await loadClaudeFromCache({ ...envOpts, includeEvidence: true })
		assert.deepEqual(
			describeEvidence(afterGit.evidence).filter((e) => e.includes('LATE-99')),
			['sess-git-late|0||ticket:LATE-99|commit_trailer'],
		)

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
		const repaired = await loadClaudeFromCache({ ...envOpts, includeEvidence: true })
		assert.deepEqual(
			describeEvidence(repaired.evidence).filter((e) => e.includes('LATE-99')),
			['sess-git-late|0||ticket:LATE-99|commit_trailer'],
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
		assert.deepEqual(describeEvidence(corpus.evidence), [
			'33333333-3333-4333-8333-333333333333|0|1|pr:acme/demo-repo#5|pr_link',
			'33333333-3333-4333-8333-333333333333|0|1|ticket:ABC-1|branch',
			'33333333-3333-4333-8333-333333333333|2||ticket:ABC-2|branch',
		])
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
