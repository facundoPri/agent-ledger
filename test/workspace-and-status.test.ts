import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseRemoteUrl, readGitHeadSha, readGitIdentity } from '../src/adapters/git.ts'
import {
	branchKey,
	dominantCwd,
	linkSessionToPrs,
	normalizeRemote,
	resolveRepo,
	type GitIdentity,
} from '../src/engine/project.ts'
import { resolvedGithubRepos } from '../src/github-sync.ts'
import { createRepoResolver } from '../src/repo-roots.ts'
import { CacheStore } from '../src/store.ts'
import { syncCache } from '../src/sync.ts'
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

// ---------- v2: repo and worktree per session (FAC-439) ----------

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }

function git(cwd: string, ...args: string[]): void {
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV, stdio: 'ignore' })
}

function tempDir(prefix: string): string {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

function makeRepo(parent: string, name: string, remote: string | null): string {
	const dir = join(parent, name)
	mkdirSync(dir, { recursive: true })
	git(dir, 'init', '-q', '-b', 'main')
	if (remote !== null) git(dir, 'remote', 'add', 'origin', remote)
	writeFileSync(join(dir, 'a.txt'), 'a')
	git(dir, 'add', '.')
	git(dir, 'commit', '-q', '-m', 'first')
	return dir
}

test('branchKey is stable, differs per branch, and keeps nothing of the raw branch', () => {
	const raw = 'feat/private-customer-acme-fix'
	assert.equal(branchKey(raw), branchKey(raw))
	assert.notEqual(branchKey(raw), branchKey('feat/other'))
	assert.match(branchKey(raw), /^b:[0-9a-f]{16}$/)
	for (const piece of ['feat', 'private', 'customer', 'acme', 'fix']) assert.ok(!branchKey(raw).includes(piece))
})

test('normalizeRemote reads ssh, https and scp-style URLs and keeps github.com bare', () => {
	assert.equal(normalizeRemote('git@github.com:facundoPri/agent-ledger.git'), 'facundoPri/agent-ledger')
	assert.equal(normalizeRemote('https://github.com/facundoPri/agent-ledger'), 'facundoPri/agent-ledger')
	assert.equal(normalizeRemote('https://user:token@github.com/o/n.git/'), 'o/n')
	assert.equal(normalizeRemote('ssh://git@github.com:22/o/n.git'), 'o/n')
	assert.equal(normalizeRemote('git@gitlab.example.com:team/sub/repo.git'), 'gitlab.example.com/team/sub/repo')
	assert.equal(normalizeRemote('/srv/git/local.git'), null)
	assert.equal(normalizeRemote('github.com/owner/demo.git'), null, 'git reads a bare host/path as a local path')
	assert.equal(normalizeRemote('../github.com:owner/demo.git'), null)
	assert.equal(normalizeRemote('garbage'), null)
	assert.ok(!normalizeRemote('https://user:token@github.com/o/n.git')!.includes('token'))
})

test('parseRemoteUrl prefers origin and falls back to the first remote', () => {
	assert.equal(parseRemoteUrl('[remote "up"]\n\turl = u1\n[remote "origin"]\n\turl = u2\n'), 'u2')
	assert.equal(parseRemoteUrl('[core]\n\tbare = false\n[remote "up"]\n\turl = u1\n'), 'u1')
	assert.equal(parseRemoteUrl('[core]\n\tbare = false\n'), null)
	assert.equal(parseRemoteUrl('[remote "origin"] \n\turl = "https://github.com/acme/demo.git" # upstream\n'), 'https://github.com/acme/demo.git')
	assert.equal(parseRemoteUrl('[remote "origin"]\n\turl = git@github.com:acme/demo.git ; mirror\n'), 'git@github.com:acme/demo.git')
})

test('resolveRepo runs the chain: git with remote, git without remote, Orca path, else Others', () => {
	const roots = [{ name: 'demo', path: '/work/demo' }]
	const identity = (over: Partial<GitIdentity>): GitIdentity => ({ root: '/work/demo', commonRoot: '/work/demo', remoteUrl: null, linked: false, ...over })
	const none = () => null
	const index = new Map([['demo', 'owner/demo']])

	assert.deepEqual(
		resolveRepo('/work/demo/src', () => identity({ remoteUrl: 'git@github.com:owner/demo.git' }), index, roots),
		{ key: 'owner/demo', resolution: 'git', worktree: null },
	)
	assert.deepEqual(resolveRepo('/work/solo', () => identity({ root: '/work/solo', commonRoot: '/work/solo' }), index, roots), { key: 'solo', resolution: 'git', worktree: null })
	assert.deepEqual(
		resolveRepo('/Users/x/orca/workspaces/demo/feat-1', () => identity({ root: '/Users/x/orca/workspaces/demo/feat-1', linked: true, remoteUrl: 'git@github.com:owner/demo.git' }), index, roots),
		{ key: 'owner/demo', resolution: 'git', worktree: 'feat-1' },
	)
	assert.deepEqual(resolveRepo('/Users/x/dev/wt', () => identity({ root: '/Users/x/dev/wt', linked: true }), index, roots), { key: 'demo', resolution: 'git', worktree: 'wt' })
	assert.deepEqual(resolveRepo('/Users/x/orca/workspaces/demo/gone', none, index, roots), { key: 'owner/demo', resolution: 'orca-path', worktree: 'gone' })
	assert.deepEqual(resolveRepo('/Users/x/orca/workspaces/lost/gone', none, index, roots), { key: 'lost', resolution: 'orca-path', worktree: 'gone' })
	assert.deepEqual(resolveRepo('/Users/x/.orca/bots/orky/home', none, index, roots), { key: null, resolution: 'none', worktree: null })
	assert.deepEqual(resolveRepo('/tmp/scratch', none, index, roots), { key: null, resolution: 'none', worktree: null })
	assert.deepEqual(resolveRepo(null, none, index, roots), { key: null, resolution: 'none', worktree: null })
})

test('dominantCwd picks the cwd with most requests and the earliest on a tie', () => {
	assert.equal(dominantCwd([{ cwd: '/a' }, { cwd: '/b' }, { cwd: '/b' }]), '/b')
	assert.equal(dominantCwd([{ cwd: '/a' }, { cwd: '/b' }]), '/a')
	assert.equal(dominantCwd([{ cwd: null }, { cwd: '' }]), null)
})

test('readGitIdentity reads the common dir and remote of a checkout, a subfolder and a linked worktree, with no git process', () => {
	const parent = tempDir('ledger-ident-')
	const main = makeRepo(parent, 'main-repo', 'git@github.com:owner/main-repo.git')
	mkdirSync(join(main, 'src', 'deep'), { recursive: true })
	const linkedDir = join(parent, 'linked')
	git(main, 'worktree', 'add', '-q', '-b', 'side', linkedDir)

	const direct = readGitIdentity(main)
	assert.equal(direct?.commonRoot, main)
	assert.equal(direct?.remoteUrl, 'git@github.com:owner/main-repo.git')
	assert.equal(direct?.linked, false)
	assert.equal(readGitIdentity(join(main, 'src', 'deep'))?.root, direct?.root)

	const linked = readGitIdentity(linkedDir)
	assert.equal(linked?.linked, true)
	assert.equal(linked?.commonRoot, direct?.commonRoot)
	assert.equal(linked?.remoteUrl, 'git@github.com:owner/main-repo.git')

	const deleted = readGitIdentity(join(main, '.claude', 'worktrees', 'agent-gone'))
	assert.equal(deleted?.commonRoot, direct?.commonRoot)
	assert.equal(deleted?.remoteUrl, 'git@github.com:owner/main-repo.git')
	assert.equal(deleted?.linked, true, 'a deleted folder inside a repo reads as a deleted linked worktree')
	assert.equal(deleted?.root, join(main, '.claude', 'worktrees', 'agent-gone'))
	symlinkSync(main, join(parent, 'main-link'))
	assert.equal(readGitIdentity(join(parent, 'main-link', '.claude', 'worktrees', 'agent-gone'))?.linked, true, 'a deleted worktree is still found through a symlinked path')
	assert.equal(readGitIdentity(join(main, 'packages', 'app')), null, 'a deleted ordinary path may sit under an unrelated repo, so it is not read as this one')
	symlinkSync(join(main, 'src', 'deep'), join(parent, 'shortcut'))
	assert.equal(readGitIdentity(join(parent, 'shortcut'))?.root, direct?.root, 'a symlinked cwd is read through its target')

	assert.equal(readGitIdentity(join(parent, 'does-not-exist')), null)
	assert.equal(readGitIdentity(tempDir('ledger-nogit-')), null)
})

test('linkSessionToPrs uses pr-link evidence first and the branch of the session otherwise', () => {
	const prs = [
		{ repo: 'owner/demo', number: 7, branch: 'feat/seven' },
		{ repo: 'owner/demo', number: 8, branch: 'feat/eight' },
		{ repo: 'owner/other', number: 9, branch: 'feat/seven' },
	]
	const branches = new Set([branchKey('feat/seven')])
	assert.deepEqual(
		linkSessionToPrs({ repoKey: 'owner/demo', prRefs: ['pr:owner/demo#8'], branchKeys: branches }, prs),
		[{ repo: 'owner/demo', number: 8, via: 'pr-link' }],
	)
	assert.deepEqual(
		linkSessionToPrs({ repoKey: 'owner/demo', prRefs: ['pr:#8'], branchKeys: new Set() }, prs),
		[{ repo: 'owner/demo', number: 8, via: 'pr-link' }],
	)
	assert.deepEqual(
		linkSessionToPrs({ repoKey: 'Owner/Demo', prRefs: [], branchKeys: branches }, prs),
		[{ repo: 'owner/demo', number: 7, via: 'branch' }],
	)
	assert.deepEqual(linkSessionToPrs({ repoKey: null, prRefs: [], branchKeys: branches }, prs), [])
	assert.deepEqual(linkSessionToPrs({ repoKey: 'owner/demo', prRefs: [], branchKeys: new Set() }, prs), [])
})

test('resolvedGithubRepos keeps only owner/name keys, once each', () => {
	assert.deepEqual(
		resolvedGithubRepos([{ repoKey: 'Owner/B' }, { repoKey: 'owner/a' }, { repoKey: 'owner/b' }, { repoKey: 'folder' }, { repoKey: 'gitlab.com/o/n' }, {}]),
		['owner/a', 'owner/b'],
	)
})

function gitShim(): { readonly binDir: string; readonly calls: () => number; readonly restore: () => void } {
	const binDir = tempDir('ledger-shim-')
	const log = join(binDir, 'calls.log')
	const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
	writeFileSync(join(binDir, 'git'), `#!/bin/sh\necho x >> "${log}"\nexec "${real}" "$@"\n`)
	chmodSync(join(binDir, 'git'), 0o755)
	const previous = process.env.PATH
	process.env.PATH = `${binDir}:${previous}`
	return {
		binDir,
		calls: () => {
			try {
				return readFileSync(log, 'utf8').split('\n').filter(Boolean).length
			} catch {
				return 0
			}
		},
		restore: () => {
			process.env.PATH = previous
		},
	}
}

test('a deleted Orca worktree is not assigned to a repo that happens to hold the whole folder', () => {
	const home = tempDir('ledger-dotfiles-')
	mkdirSync(join(home, '.git'), { recursive: true })
	writeFileSync(join(home, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/me/dotfiles.git\n')
	mkdirSync(join(home, 'orca', 'workspaces', 'foo'), { recursive: true })
	const resolve = createRepoResolver([])
	const viaSymlink = join(tempDir('ledger-link-'), 'home-link')
	symlinkSync(home, viaSymlink)
	assert.deepEqual(resolve(join(viaSymlink, 'orca', 'workspaces', 'foo', 'wt1')), { key: 'foo', resolution: 'orca-path', worktree: 'wt1' }, 'a symlinked path to the repo does not skip the guard')
	assert.deepEqual(resolve(join(home, 'orca', 'workspaces', 'foo', 'wt1', 'src')), { key: 'foo', resolution: 'orca-path', worktree: 'wt1' })
})

test('readGitHeadSha sees a commit on the last ref of a chain of symbolic refs', async () => {
	const repo = makeRepo(tempDir('ledger-chain-'), 'repo', null)
	git(repo, 'checkout', '-q', '-b', 'actual')
	git(repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/actual')
	git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/alias')
	const before = await readGitHeadSha(repo)
	writeFileSync(join(repo, 'n.txt'), 'n')
	git(repo, 'add', '.')
	git(repo, 'commit', '-q', '-m', 'on actual through the alias')
	const after = await readGitHeadSha(repo)
	assert.equal(before.status, 'ok')
	assert.equal(after.status, 'ok')
	assert.notDeepEqual(after, before)
})

test('readGitHeadSha spawns git once per repo state: not again on a quiet tick, and again on a new commit or branch', async () => {
	const parent = tempDir('ledger-head-')
	const repo = makeRepo(parent, 'repo', null)
	const shim = gitShim()
	try {
		const first = await readGitHeadSha(repo)
		assert.equal(first.status, 'ok')
		assert.equal(shim.calls(), 1)
		assert.deepEqual(await readGitHeadSha(repo), first)
		assert.equal(shim.calls(), 1, 'a second tick with no change spawns no git')

		writeFileSync(join(repo, 'b.txt'), 'b')
		git(repo, 'add', '.')
		git(repo, 'commit', '-q', '-m', 'second')
		const afterCommit = await readGitHeadSha(repo)
		assert.equal(afterCommit.status, 'ok')
		assert.notDeepEqual(afterCommit, first, 'a new commit on the same branch is seen although .git/HEAD did not change')

		const before = shim.calls()
		git(repo, 'checkout', '-q', '-b', 'other')
		writeFileSync(join(repo, 'c.txt'), 'c')
		git(repo, 'add', '.')
		git(repo, 'commit', '-q', '-m', 'third')
		const onBranch = await readGitHeadSha(repo)
		assert.notDeepEqual(onBranch, afterCommit)
		const settled = shim.calls()
		await readGitHeadSha(repo)
		assert.equal(shim.calls(), settled)
		assert.ok(settled > before)

		const callsBeforePlain = shim.calls()
		assert.deepEqual(await readGitHeadSha(tempDir('ledger-plain-')), { status: 'benign_skip' })
		assert.equal(shim.calls(), callsBeforePlain, 'a folder outside any repo spawns no git')
	} finally {
		shim.restore()
	}
})

function writeTranscript(claudeDir: string, sessionId: string, cwd: string): void {
	const dir = join(claudeDir, 'projects', `proj-${sessionId}`)
	mkdirSync(dir, { recursive: true })
	const line = (id: string, at: string) =>
		JSON.stringify({
			parentUuid: null,
			type: 'assistant',
			sessionId,
			cwd,
			gitBranch: 'feat/x',
			timestamp: at,
			message: {
				id,
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5',
				content: [{ type: 'text', text: 'ok' }],
				usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 },
			},
		})
	writeFileSync(join(dir, `${sessionId}.jsonl`), `${line(`msg_${sessionId}_1`, '2026-11-24T10:00:00.000Z')}\n${line(`msg_${sessionId}_2`, '2026-11-24T10:01:00.000Z')}\n`)
}

test('a sync fills repo_key, repo_resolution and worktree per session, backfills when the repo changes, and a quiet tick spawns no git', async () => {
	const root = tempDir('ledger-sync-repo-')
	const claudeDir = join(root, 'claude')
	const orcaDir = join(root, 'orca')
	const ledgerHome = join(root, 'home')
	mkdirSync(join(orcaDir, 'profiles', 'local-default'), { recursive: true })
	const checkout = makeRepo(root, 'checkout', 'git@github.com:owner/checkout.git')
	const noRemote = makeRepo(root, 'solo', null)
	const worktree = join(root, 'wt')
	git(checkout, 'worktree', 'add', '-q', '-b', 'side', worktree)
	const outside = join(root, 'plain')
	mkdirSync(outside)
	writeFileSync(
		join(orcaDir, 'profiles', 'local-default', 'orca-data.json'),
		JSON.stringify({ repos: [{ displayName: 'checkout', path: checkout }] }),
	)
	writeTranscript(claudeDir, 'in-checkout', join(checkout))
	writeTranscript(claudeDir, 'in-worktree', worktree)
	writeTranscript(claudeDir, 'in-solo', noRemote)
	writeTranscript(claudeDir, 'in-plain', outside)
	const siblingParent = join(root, 'orca', 'workspaces', 'sib')
	mkdirSync(siblingParent, { recursive: true })
	makeRepo(siblingParent, 'live', 'git@github.com:owner/sib.git')
	writeTranscript(claudeDir, 'in-sibling-gone', join(siblingParent, 'deleted'))
	writeTranscript(claudeDir, 'in-deleted-linked', join(checkout, '.claude', 'worktrees', 'agent-gone'))
	writeTranscript(claudeDir, 'in-gone', '/Users/someone/orca/workspaces/checkout/deleted-worktree')
	writeTranscript(claudeDir, 'in-bot', '/Users/someone/.orca/bots/orky/home')

	const options = { claudeDir, orcaDir, ledgerHome }
	const load = () => {
		const store = new CacheStore({ ledgerHome })
		try {
			return new Map(store.loadThreadAndRequestHints().threads.map((thread) => [thread.sessionId, thread]))
		} finally {
			store.close()
		}
	}
	const view = (id: string) => {
		const thread = load().get(id)!
		return { key: thread.repoKey ?? null, resolution: thread.repoResolution, worktree: thread.worktree ?? null }
	}

	const first = await syncCache(options)
	assert.equal(first.mode, 'rebuild')
	assert.deepEqual(view('in-checkout'), { key: 'owner/checkout', resolution: 'git', worktree: null })
	assert.deepEqual(view('in-worktree'), { key: 'owner/checkout', resolution: 'git', worktree: 'wt' })
	assert.deepEqual(view('in-solo'), { key: 'solo', resolution: 'git', worktree: null })
	assert.deepEqual(view('in-plain'), { key: null, resolution: 'none', worktree: null })
	assert.deepEqual(view('in-sibling-gone'), { key: 'owner/sib', resolution: 'orca-path', worktree: 'deleted' })
	assert.deepEqual(view('in-deleted-linked'), { key: 'owner/checkout', resolution: 'git', worktree: 'agent-gone' })
	assert.deepEqual(view('in-gone'), { key: 'owner/checkout', resolution: 'orca-path', worktree: 'deleted-worktree' })
	assert.deepEqual(view('in-bot'), { key: null, resolution: 'none', worktree: null })

	const shim = gitShim()
	try {
		await syncCache(options)
		const quiet = await syncCache(options)
		assert.equal(quiet.mode, 'incremental')
		assert.equal(quiet.filesChanged, 0)
		const settled = shim.calls()
		await syncCache(options)
		assert.equal(shim.calls(), settled, 'a tick with no changed repo spawns no git')
	} finally {
		shim.restore()
	}

	git(noRemote, 'remote', 'add', 'origin', 'https://github.com/owner/solo.git')
	const fixed = await syncCache(options)
	assert.equal(fixed.mode, 'incremental')
	assert.equal(fixed.filesChanged, 1, 'only the session whose repo changed is parsed again')
	assert.deepEqual(view('in-solo'), { key: 'owner/solo', resolution: 'git', worktree: null })
})

test('createRepoResolver answers each cwd once per sync', () => {
	const resolve = createRepoResolver([])
	assert.deepEqual(resolve('/tmp/x'), { key: null, resolution: 'none', worktree: null })
	assert.equal(resolve('/tmp/x'), resolve('/tmp/x'))
})
