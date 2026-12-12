import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { discoverOmpFiles, ompEnabled, readOmpSession } from '../src/adapters/omp.ts'
import { dedupeRequests } from '../src/engine/dedupe.ts'
import { CacheStore } from '../src/store.ts'
import { syncCache, syncOmpCache } from '../src/sync.ts'
import { OMP_ADVISOR_ID, OMP_CHILD_ID, OMP_OPUS_USAGE, OMP_PARENT_ID, OMP_SECRET, writeOmpFixture } from './fixtures/omp.ts'

async function withFixture(run: (paths: { root: string; ompDir: string; repo: string; files: ReturnType<typeof writeOmpFixture> }) => Promise<void> | void): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-omp-'))
	try {
		const repo = join(root, 'repo')
		mkdirSync(repo)
		execFileSync('git', ['init', '-q', repo])
		const ompDir = join(root, 'omp')
		// OMP runs an isolated task in a standalone copy with no remote, named after nothing but its folder.
		const copy = join(root, '.omp', 'wt', 't1', 'm')
		mkdirSync(copy, { recursive: true })
		execFileSync('git', ['init', '-q', copy])
		const files = writeOmpFixture(ompDir, repo, copy)
		await run({ root, ompDir, repo, files })
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}

test('an OMP session reads as one thread: requests, tokens, effort, tool spans and errors, never text', async () => {
	await withFixture(({ ompDir }) => {
		const { files, complete } = discoverOmpFiles(ompDir)
		assert.deepEqual(
			files.map((f) => f.relPath.split('/').slice(2).join('/')),
			[`2026-12-01T10-00-00-000Z_${OMP_PARENT_ID}.jsonl`, `2026-12-01T10-00-00-000Z_${OMP_PARENT_ID}/Fixer.jsonl`, `2026-12-01T10-00-00-000Z_${OMP_PARENT_ID}/Fixer/__advisor.jsonl`],
			'lock files and side logs are skipped',
		)
		assert.equal(complete, true)

		const parent = readOmpSession(files[0]!)!
		assert.equal(parent.thread.id, OMP_PARENT_ID)
		assert.deepEqual([parent.thread.provider, parent.thread.source, parent.thread.parent, parent.ancestorCwds], ['omp', 'omp', null, []])
		assert.deepEqual(
			parent.requests.map((r) => [r.id, r.model, r.effort, r.seq]),
			[
				['omp:msg_synthetic_a1', 'claude-opus-5-5', 'high', 0],
				[`omp:${OMP_PARENT_ID}:mu1`, 'claude-opus-5-5', 'high', 1],
				[`omp:${OMP_PARENT_ID}:a2`, 'claude-opus-5-5', 'xhigh', 2],
			],
		)
		assert.deepEqual(parent.requests[0]!.tokens, { uncached: 1_000, cacheRead: 10_000, cacheWrite5m: 0, cacheWrite1h: 2_000, output: 500, reasoning: 200 })
		assert.equal(parent.costStates[0]!.costUsd, OMP_OPUS_USAGE.cost.total, 'OMP cost kept as an observation')

		const [bash, task] = parent.timeline.toolSpans
		assert.deepEqual([bash!.tool, bash!.program, bash!.cls, bash!.chain, bash!.isError, bash!.end! - bash!.start, bash!.resultChars], ['bash', 'git', 'git status', true, true, 1_000, 12])
		assert.deepEqual([task!.tool, task!.end! - task!.start], ['task', 6_000])
		assert.deepEqual(parent.timeline.wakes.map((w) => w.source), ['human'])
		assert.deepEqual(parent.timeline.compactions.map((c) => [c.preTokens, c.postTokens]), [[150_000, 20_000]])
		assert.deepEqual(parent.requests.map((r) => r.segment), [0, 0, 1], 'a compaction starts a new segment')
		assert.deepEqual(parent.timeline.errors.map((e) => e.kind), ['tool_error', 'rate_limit_429'])
		assert.ok(!JSON.stringify(parent).includes(OMP_SECRET), 'no prompt, title, thinking or argument text')

		const child = readOmpSession(files[1]!)!
		assert.deepEqual([child.thread.id, child.thread.source, child.thread.agentType, child.thread.parent], [OMP_CHILD_ID, 'subagent', 'coder', { thread: OMP_PARENT_ID, toolUseId: 'toolu_task' }])
		assert.equal(child.thread.sessionId, OMP_PARENT_ID, 'a task is a lane of the session that spawned it, not a session of its own')
		assert.deepEqual([child.isolated, child.ancestorCwds.map((cwd) => cwd.endsWith('/repo'))], [true, [true]])
		const advisor = readOmpSession(files[2]!)!
		assert.deepEqual([advisor.thread.id, advisor.thread.parent?.thread, advisor.thread.sessionId], [OMP_ADVISOR_ID, OMP_CHILD_ID, OMP_PARENT_ID], 'a nested folder links to the session it is named after, inside the top session')
		assert.deepEqual([advisor.isolated, advisor.ancestorCwds.length], [true, 1], 'the isolated copy above it is skipped')
	})
})

test('OMP sync fills the cache once, files a task run in an isolated copy under its parent repo, and follows changes', async () => {
	await withFixture(async ({ root, ompDir, files }) => {
		const claudeDir = join(root, 'claude')
		mkdirSync(claudeDir)
		const ledger = join(root, 'ledger')
		const store = new CacheStore({ ledgerHome: ledger })
		try {
			await syncCache({ store, claudeDir, ompDir, includeJournal: false, orcaDir: join(root, 'orca') })
			const threads = store.loadClaudeData({ provider: 'omp' }).threads
			assert.deepEqual(threads.map((t) => t.id).sort(), [OMP_PARENT_ID, OMP_CHILD_ID, OMP_ADVISOR_ID].sort())
			assert.deepEqual([...new Set(threads.map((t) => t.sessionId))], [OMP_PARENT_ID], 'one session, its tasks as lanes')
			const byId = new Map<string, (typeof threads)[number]>(threads.map((t) => [t.id, t]))
			assert.equal(byId.get(OMP_PARENT_ID)!.repoResolution, 'git')
			assert.equal(byId.get(OMP_PARENT_ID)!.repoKey, 'repo')
			assert.deepEqual([byId.get(OMP_CHILD_ID)!.repoKey, byId.get(OMP_CHILD_ID)!.worktree], ['repo', undefined], 'the task joins the repo of the session that spawned it, not the copy folder')
			assert.equal(byId.get(OMP_ADVISOR_ID)!.repoKey, byId.get(OMP_PARENT_ID)!.repoKey)

			const again = await syncOmpCache(store, { claudeDir, ompDir })
			assert.deepEqual([again.filesChanged], [0])
			const ledgerDb = new DatabaseSync(join(root, 'ledger', 'cache.db'))
			ledgerDb.exec("UPDATE source_file SET meta_size = 1 WHERE provider = 'omp'")
			ledgerDb.close()
			assert.equal((await syncOmpCache(store, { claudeDir, ompDir })).filesChanged, 3, 'rows cached by an older OMP parser are read again')
			assert.deepEqual([again.skipped, again.filesChanged, again.filesRemoved], [false, 0, 0], 'nothing changed, nothing read')

			appendFileSync(files.child, '\n' + JSON.stringify({ type: 'message', id: 'a2', timestamp: '2026-12-01T10:00:07.000Z', message: { role: 'assistant', model: 'gpt-6-astra', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }, content: [] } }) + '\n')
			rmSync(files.advisor)
			const changed = await syncOmpCache(store, { claudeDir, ompDir })
			assert.deepEqual([changed.filesChanged, changed.filesRemoved], [1, 1])
			assert.deepEqual(store.loadClaudeData({ provider: 'omp' }).requests.filter((r) => r.thread === OMP_CHILD_ID).length, 2)
			assert.deepEqual(store.loadClaudeData({ provider: 'omp' }).threads.length, 2)
		} finally {
			store.close()
		}
		const bytes = readFileSync(join(ledger, 'cache.db')).toString('latin1')
		assert.ok(bytes.includes(OMP_PARENT_ID), 'the session is cached')
		assert.ok(!bytes.includes(OMP_SECRET), 'no prompt, title or argument text is cached')
	})
})

test('OMP sync is off for a synthetic Claude directory and fails on an explicit missing directory', async () => {
	await withFixture(async ({ root }) => {
		assert.equal(ompEnabled({ claudeDir: '/x' }, {}), false)
		assert.equal(ompEnabled({ claudeDir: '/x', ompDir: '/y' }, {}), true)
		assert.equal(ompEnabled({}, {}), true)
		const store = new CacheStore({ ledgerHome: join(root, 'ledger') })
		try {
			assert.equal((await syncOmpCache(store, { claudeDir: join(root, 'claude') })).skipped, true)
			await assert.rejects(syncOmpCache(store, { claudeDir: join(root, 'claude'), ompDir: join(root, 'gone') }), /not found/)
		} finally {
			store.close()
		}
	})
})

test('a copied session file is read once, and a fork of a session counts its inherited calls as replays', async () => {
	await withFixture(({ ompDir, files }) => {
		copyFileSync(files.parent, join(ompDir, 'sessions', '-repo', 'zz-copy.jsonl'))
		const forkId = '01a00000-0000-7000-8000-0000000000ff'
		writeFileSync(join(ompDir, 'sessions', '-repo', 'zz-fork.jsonl'), readFileSync(files.parent, 'utf8').replace(`"id":"${OMP_PARENT_ID}"`, `"id":"${forkId}"`))
		const sessions = discoverOmpFiles(ompDir).files
		assert.deepEqual(sessions.filter((f) => f.sessionId === OMP_PARENT_ID).length, 1, 'the copy with the same id is left out')
		const parsed = sessions.map((f) => readOmpSession(f)!)
		const deduped = dedupeRequests(parsed.map((p) => p.thread), parsed.flatMap((p) => p.requests))
		assert.equal(deduped.replayCount, 1, 'the forked copy of the call with a response id is a replay')
	})
})

test('a folder that cannot be listed removes none of its cached sessions', async (t) => {
	if (process.getuid?.() === 0) return t.skip('root lists any folder')
	await withFixture(async ({ root, ompDir }) => {
		const claudeDir = join(root, 'claude')
		mkdirSync(claudeDir)
		const store = new CacheStore({ ledgerHome: join(root, 'ledger') })
		const folder = join(ompDir, 'sessions', `-repo`, `2026-12-01T10-00-00-000Z_${OMP_PARENT_ID}`)
		try {
			await syncCache({ store, claudeDir, ompDir, includeJournal: false, orcaDir: join(root, 'orca') })
			chmodSync(folder, 0o000)
			const result = await syncOmpCache(store, { claudeDir, ompDir })
			assert.equal(result.filesRemoved, 0)
			assert.equal(store.loadClaudeData({ provider: 'omp' }).threads.length, 3)
		} finally {
			chmodSync(folder, 0o755)
			store.close()
		}
	})
})
