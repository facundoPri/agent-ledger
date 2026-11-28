import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Evidence, Request, Thread, ThreadId, WorkRef } from '../domain.ts'
import type { GitIdentity } from '../engine/project.ts'
import { extractTicketRefsFromCommitMessage } from '../engine/work.ts'
import { normalizePathPrefix } from '../engine/workspace.ts'

const execFileAsync = promisify(execFile)

const GIT_LOG_TIMEOUT_MS = 5_000
const GIT_REV_PARSE_TIMEOUT_MS = 2_000
const GIT_LOG_MAX_BUFFER_BYTES = 4 * 1024 * 1024
const GIT_LOG_PAGE_SIZE = 500
const GIT_LOG_MAX_PAGES = 20
const GIT_CONCURRENCY = 8
const THREAD_WINDOW_BEFORE_MS = 60_000
const THREAD_WINDOW_AFTER_MS = 60_000

interface CommitTicketObservation {
	readonly atMs: number
	readonly refs: readonly WorkRef[]
}

export interface ThreadCwdSpan {
	readonly threadId: ThreadId
	readonly minAt: number
	readonly maxAt: number
	readonly firstSeq: number
	readonly lastSeq: number
	readonly hasLaterDifferentCwd: boolean
	readonly requests: readonly { readonly seq: number; readonly at: number }[]
}

export interface GitCwdEvidenceBatch {
	readonly cwd: string
	readonly sourcePath: string
	readonly status: 'ok' | 'benign_skip' | 'incomplete'
	readonly revision: string | null
	readonly spansDigest: string
	readonly evidence: readonly Evidence[]
}

export function gitTrailerSourcePathForCwd(cwd: string): string {
	const normalized = normalizePathPrefix(cwd)
	const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 24)
	return `git/${digest}`
}

export function computeCwdSpansDigest(spans: readonly ThreadCwdSpan[]): string {
	const parts = spans
		.map((s) => {
			const reqPairs = s.requests.map((r) => `${r.seq}@${r.at}`).join(',')
			return `${s.threadId}:${s.firstSeq}-${s.lastSeq}:${s.minAt}-${s.maxAt}:${s.hasLaterDifferentCwd ? 1 : 0}:${reqPairs}`
		})
		.sort((a, b) => a.localeCompare(b))
	return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 24)
}

function readErrorCode(error: unknown): string | null {
	if (typeof error !== 'object' || error === null || !('code' in error)) return null
	return typeof error.code === 'string' ? error.code : null
}

async function checkExistingDirectory(
	dirPath: string,
): Promise<'ok' | 'benign_skip' | 'incomplete'> {
	try {
		const info = await stat(dirPath)
		return info.isDirectory() ? 'ok' : 'benign_skip'
	} catch (error) {
		const code = readErrorCode(error)
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return 'benign_skip'
		}
		return 'incomplete'
	}
}

function classifyGitError(error: unknown): 'benign_skip' | 'incomplete' {
	if (typeof error !== 'object' || error === null) return 'incomplete'
	const name = 'name' in error && typeof error.name === 'string' ? error.name : ''
	const killed = 'killed' in error && typeof error.killed === 'boolean' ? error.killed : false
	const code = 'code' in error && typeof error.code === 'string' ? error.code : ''
	const stderr =
		'stderr' in error && typeof error.stderr === 'string' ? error.stderr.toLowerCase() : ''

	if (name === 'AbortError' || killed) return 'incomplete'
	if (code === 'ETIMEDOUT' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
		return 'incomplete'
	}
	if (code === 'ENOENT') return 'benign_skip'
	if (
		stderr.includes('not a git repository') ||
		stderr.includes('does not have any commits yet') ||
		stderr.includes('needed a single revision') ||
		stderr.includes('unknown revision')
	) {
		return 'benign_skip'
	}
	return 'incomplete'
}

function isUnsupportedSinceAsFilterError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false
	const stderr =
		'stderr' in error && typeof error.stderr === 'string' ? error.stderr.toLowerCase() : ''
	return (
		stderr.includes('since-as-filter') &&
		(stderr.includes('unrecognized') || stderr.includes('unknown option') || stderr.includes('usage:'))
	)
}

let sinceAsFilterSupported: boolean | null = null

// ---------- repo identity and head cache (no `git` process) ----------

interface GitLocation {
	/** The working tree that holds the `.git` entry. */
	readonly root: string
	/** `.git` itself, or the directory a `.git` file points at. Holds `HEAD` of this worktree. */
	readonly gitDir: string
	/** The shared git dir: holds `config`, `refs/`, `packed-refs`. Equals `gitDir` for a main checkout. */
	readonly commonDir: string
}

function readTextOrNull(path: string): string | null {
	try {
		return readFileSync(path, 'utf8')
	} catch {
		return null
	}
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory()
	} catch {
		return false
	}
}

/** Walks up from `cwd` to the nearest `.git` entry, as `git` does. Null when `cwd` is missing or in no repo. */
function locateGit(cwd: string): GitLocation | null {
	if (!isDirectory(cwd)) return null
	let dir = realpathSync(cwd)
	for (;;) {
		const dotGit = join(dir, '.git')
		let info
		try {
			info = statSync(dotGit)
		} catch {
			info = null
		}
		if (info?.isDirectory() === true) return { root: dir, gitDir: dotGit, commonDir: dotGit }
		if (info?.isFile() === true) {
			const pointer = /^gitdir:\s*(.+)$/m.exec(readTextOrNull(dotGit) ?? '')?.[1]?.trim()
			if (pointer === undefined) return null
			const gitDir = resolve(dir, pointer)
			if (!isDirectory(gitDir)) return null
			const common = readTextOrNull(join(gitDir, 'commondir'))?.trim()
			return { root: dir, gitDir, commonDir: common === undefined || common === '' ? gitDir : resolve(gitDir, common) }
		}
		const parent = dirname(dir)
		if (parent === dir) return null
		dir = parent
	}
}

/** A git config value: a quoted string, or text up to an unquoted `#` or `;` comment. */
function configValue(raw: string): string {
	const text = raw.trim()
	if (text.startsWith('"')) {
		const end = text.indexOf('"', 1)
		return end === -1 ? text.slice(1) : text.slice(1, end)
	}
	return text.replace(/\s+[#;].*$/, '').trim()
}

/** URL of `origin`, else of the first remote, from a git config file. */
export function parseRemoteUrl(config: string): string | null {
	const urls = new Map<string, string>()
	let remote: string | null = null
	for (const raw of config.split(/\r?\n/)) {
		const line = raw.trim()
		const section = /^\[(.+)\]/.exec(line)
		if (section !== null) {
			remote = /^remote\s+"(.+)"$/i.exec(section[1]!)?.[1] ?? null
			continue
		}
		const url = remote === null ? null : /^url\s*=\s*(.+)$/i.exec(line)?.[1]
		if (remote !== null && url !== null && url !== undefined && !urls.has(remote)) urls.set(remote, configValue(url))
	}
	return urls.get('origin') ?? urls.values().next().value ?? null
}

/**
 * Which repo holds `cwd`, read from `.git` and its config. Spawns nothing. A `cwd` that is gone but sat inside a hidden
 * folder of a repo (`.claude/worktrees/x`, `.local/wt/x`: a deleted linked worktree) answers with that repo and
 * `linked: true`. Any other deleted path, and any path outside a repo, answers null.
 */
export function readGitIdentity(cwd: string): GitIdentity | null {
	let from = resolve(cwd)
	while (!isDirectory(from)) {
		const parent = dirname(from)
		if (parent === from) return null
		from = parent
	}
	const location = locateGit(from)
	if (location === null) return null
	const gone = from !== resolve(cwd)
	// The repo root is a real path, so the missing tail is joined to the real path of the folder that exists.
	const goneRoot = join(realpathSync(from), relative(from, resolve(cwd)))
	// Only a hidden folder of the repo names a deleted worktree. Any other deleted path may sit under an unrelated repo
	// further up, such as a dotfiles repo in the home folder.
	if (gone && !/^\.(?!\.?(?:\/|$))[^/]/.test(relative(location.root, goneRoot))) return null
	const remoteUrl = parseRemoteUrl(readTextOrNull(join(location.commonDir, 'config')) ?? '')
	const commonRoot = basename(location.commonDir) === '.git' ? dirname(location.commonDir) : location.commonDir
	return {
		root: gone ? goneRoot : location.root,
		commonRoot,
		remoteUrl,
		linked: gone || location.commonDir !== location.gitDir,
	}
}

function statStamp(path: string): string {
	try {
		const info = statSync(path)
		return `${info.mtimeMs}:${info.size}`
	} catch {
		return '-'
	}
}

/**
 * Changes whenever the commit that `HEAD` names can change: `HEAD` itself (branch switch), the ref it points at
 * (a new commit on the same branch), `packed-refs`, `shallow` and the reftable list. Only `stat` calls, no `git`.
 */
function headStamp(location: GitLocation): string {
	const stamps = [statStamp(join(location.gitDir, 'HEAD'))]
	let ref = /^ref:\s*(.+)$/m.exec(readTextOrNull(join(location.gitDir, 'HEAD')) ?? '')?.[1]?.trim() ?? null
	// A ref can itself name another ref; follow the chain so a commit on the final one changes the stamp.
	for (let hops = 0; ref !== null && hops < 5; hops += 1) {
		const path = join(location.commonDir, ref)
		stamps.push(statStamp(path))
		ref = /^ref:\s*(.+)$/m.exec(readTextOrNull(path) ?? '')?.[1]?.trim() ?? null
	}
	stamps.push(
		statStamp(join(location.commonDir, 'packed-refs')),
		statStamp(join(location.commonDir, 'shallow')),
		statStamp(join(location.commonDir, 'reftable', 'tables.list')),
	)
	return stamps.join('|')
}

type GitHeadResult =
	| { readonly status: 'ok'; readonly head: string; readonly shallowTag: string }
	| { readonly status: 'benign_skip' }
	| { readonly status: 'incomplete' }

/** Successful `readGitHeadSha` answers by cwd. A skip is not kept, since its cause can be the environment, not the repo. A tick with no changed repo finds every entry current and spawns no `git`. */
const headCache = new Map<string, { readonly stamp: string; readonly result: Extract<GitHeadResult, { status: 'ok' }> }>()

export async function readGitHeadSha(cwd: string, signal?: AbortSignal): Promise<GitHeadResult> {
	if (signal?.aborted) return { status: 'incomplete' }
	const dirStatus = await checkExistingDirectory(cwd)
	if (dirStatus !== 'ok') return { status: dirStatus }
	const location = locateGit(cwd)
	if (location === null) return { status: 'benign_skip' }
	const stamp = headStamp(location)
	const cached = headCache.get(cwd)
	if (cached !== undefined && cached.stamp === stamp) return cached.result
	const result = await spawnGitHeadSha(cwd, signal)
	if (result.status === 'ok') headCache.set(cwd, { stamp, result })
	return result
}

async function spawnGitHeadSha(cwd: string, signal?: AbortSignal): Promise<GitHeadResult> {
	try {
		const { stdout } = await execFileAsync('git', ['rev-parse', '--git-path', 'shallow', 'HEAD^{commit}'], {
			cwd,
			encoding: 'utf8',
			timeout: GIT_REV_PARSE_TIMEOUT_MS,
			maxBuffer: 64 * 1024,
			signal,
			windowsHide: true,
		})
		const lines = stdout
			.replace(/\r\n/g, '\n')
			.trimEnd()
			.split('\n')
		if (lines.length < 2) return { status: 'benign_skip' }
		const head = lines[lines.length - 1]!.trim()
		if (!/^[0-9a-f]{40,}$/i.test(head)) return { status: 'benign_skip' }
		const rawShallowPath = lines.slice(0, -1).join('\n').trim()
		let shallowTag = 'full'
		if (rawShallowPath.length > 0) {
			try {
				const content = await readFile(resolve(cwd, rawShallowPath), 'utf8')
				shallowTag = `shallow:${content.trim()}`
			} catch (shallowErr) {
				const code = readErrorCode(shallowErr)
				if (code !== 'ENOENT' && code !== 'ENOTDIR') {
					return { status: 'incomplete' }
				}
			}
		}
		return { status: 'ok', head, shallowTag }
	} catch (error) {
		return { status: classifyGitError(error) }
	}
}

export interface GitCwdRevisionInfo {
	readonly status: 'ok' | 'benign_skip' | 'incomplete'
	readonly revision: string | null
	readonly spansDigest: string
	readonly headSha: string | null
}

export async function computeGitCwdRevision(
	cwd: string,
	spans: readonly ThreadCwdSpan[],
	signal?: AbortSignal,
): Promise<GitCwdRevisionInfo> {
	const spansDigest = computeCwdSpansDigest(spans)
	const headRes = await readGitHeadSha(cwd, signal)
	if (headRes.status === 'incomplete') {
		return { status: 'incomplete', revision: null, spansDigest, headSha: null }
	}
	const historyKey = headRes.status === 'ok' ? `${headRes.head}\0${headRes.shallowTag}` : 'nogit'
	const headDigest = createHash('sha256').update(historyKey).digest('hex').slice(0, 24)
	const revision = `${spansDigest}:${headDigest}`
	return {
		status: headRes.status,
		revision,
		spansDigest,
		headSha: headRes.status === 'ok' ? headRes.head : null,
	}
}

export async function computeGitRevisionsByCwd(
	byCwd: ReadonlyMap<string, readonly ThreadCwdSpan[]>,
	signal?: AbortSignal,
): Promise<Map<string, GitCwdRevisionInfo>> {
	const cwds = [...byCwd.keys()].sort((a, b) => a.localeCompare(b))
	const out = new Map<string, GitCwdRevisionInfo>()
	for (let i = 0; i < cwds.length; i += GIT_CONCURRENCY) {
		if (signal?.aborted) break
		const chunk = cwds.slice(i, i + GIT_CONCURRENCY)
		const settled = await Promise.all(
			chunk.map(async (cwd) => {
				const spans = byCwd.get(cwd)!
				const rev = await computeGitCwdRevision(cwd, spans, signal)
				return [cwd, rev] as const
			}),
		)
		for (const [cwd, rev] of settled) {
			out.set(cwd, rev)
		}
	}
	return out
}

function parseGitLogRecords(stdout: string): {
	readonly totalRecords: number
	readonly observations: readonly CommitTicketObservation[]
} {
	if (stdout.length === 0) return { totalRecords: 0, observations: [] }
	const observations: CommitTicketObservation[] = []
	const records = stdout.split('\x1e')
	let totalRecords = 0

	for (const record of records) {
		const trimmed = record.trim()
		if (trimmed.length === 0) continue
		const sepIdx = trimmed.indexOf('\x1f')
		if (sepIdx === -1) continue
		totalRecords += 1

		const rawEpoch = trimmed.slice(0, sepIdx).trim()
		const epochSeconds = Number.parseInt(rawEpoch, 10)
		if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) continue

		const rawMessage = trimmed.slice(sepIdx + 1)
		const refs = extractTicketRefsFromCommitMessage(rawMessage)
		if (refs.length === 0) continue

		observations.push({
			atMs: epochSeconds * 1000,
			refs,
		})
	}

	return { totalRecords, observations }
}

interface TimeInterval {
	readonly sinceMs: number
	readonly untilMs: number
}

function mergeSessionWindows(spans: readonly ThreadCwdSpan[]): readonly TimeInterval[] {
	if (spans.length === 0) return []
	const raw = spans
		.map((s): TimeInterval => ({
			sinceMs: s.minAt - THREAD_WINDOW_BEFORE_MS,
			untilMs: s.maxAt + THREAD_WINDOW_AFTER_MS,
		}))
		.sort((a, b) => a.sinceMs - b.sinceMs || a.untilMs - b.untilMs)

	const merged: TimeInterval[] = [raw[0]!]
	for (let i = 1; i < raw.length; i += 1) {
		const next = raw[i]!
		const prev = merged[merged.length - 1]!
		if (next.sinceMs <= prev.untilMs) {
			merged[merged.length - 1] = {
				sinceMs: prev.sinceMs,
				untilMs: Math.max(prev.untilMs, next.untilMs),
			}
		} else {
			merged.push(next)
		}
	}
	return merged
}

async function readGitCommitTicketsForIntervals(params: {
	readonly cwd: string
	readonly headSha: string
	readonly intervals: readonly TimeInterval[]
	readonly timeoutMs?: number
	readonly signal?: AbortSignal
}): Promise<
	| { readonly status: 'ok'; readonly commits: readonly CommitTicketObservation[] }
	| { readonly status: 'incomplete' }
> {
	if (params.signal?.aborted) return { status: 'incomplete' }
	// HEAD was already resolved for this CWD; disappearance during the pinned scan must be treated as incomplete so the resolved revision is never cached with empty evidence.
	const dirStatus = await checkExistingDirectory(params.cwd)
	if (dirStatus !== 'ok') return { status: 'incomplete' }

	const allObservations: CommitTicketObservation[] = []

	for (const interval of params.intervals) {
		const sinceSec = Math.max(0, Math.floor(interval.sinceMs / 1000))
		const untilSec = Math.max(sinceSec, Math.ceil(interval.untilMs / 1000))

		for (let page = 0; page < GIT_LOG_MAX_PAGES; page += 1) {
			if (params.signal?.aborted) return { status: 'incomplete' }
			const skip = page * GIT_LOG_PAGE_SIZE
			const buildArgs = (useSinceAsFilter: boolean): string[] => [
				'log',
				params.headSha,
				'--no-show-signature',
				useSinceAsFilter ? `--since-as-filter=@${sinceSec}` : `--since=@${sinceSec}`,
				`--until=@${untilSec}`,
				`--max-count=${GIT_LOG_PAGE_SIZE}`,
				...(skip > 0 ? [`--skip=${skip}`] : []),
				'--format=%ct%x1f%B%x1e',
			]

			const execOptions = {
				cwd: params.cwd,
				encoding: 'utf8' as const,
				timeout: params.timeoutMs ?? GIT_LOG_TIMEOUT_MS,
				maxBuffer: GIT_LOG_MAX_BUFFER_BYTES,
				signal: params.signal,
				windowsHide: true,
			}

			let stdout: string
			const tryFilter = sinceAsFilterSupported !== false
			try {
				const res = await execFileAsync('git', buildArgs(tryFilter), execOptions)
				stdout = res.stdout
				if (tryFilter && sinceAsFilterSupported === null) {
					sinceAsFilterSupported = true
				}
			} catch (error) {
				if (tryFilter && isUnsupportedSinceAsFilterError(error)) {
					sinceAsFilterSupported = false
					try {
						const fallbackRes = await execFileAsync('git', buildArgs(false), execOptions)
						stdout = fallbackRes.stdout
					} catch {
						return { status: 'incomplete' }
					}
				} else {
					return { status: 'incomplete' }
				}
			}

			const parsed = parseGitLogRecords(stdout)
			for (const obs of parsed.observations) {
				allObservations.push(obs)
			}
			if (parsed.totalRecords < GIT_LOG_PAGE_SIZE) {
				break
			}
			if (page === GIT_LOG_MAX_PAGES - 1) {
				return { status: 'incomplete' }
			}
		}
	}

	allObservations.sort((a, b) => a.atMs - b.atMs)
	return { status: 'ok', commits: allObservations }
}

function mapCommitsToThreadEvidence(
	span: ThreadCwdSpan,
	commits: readonly CommitTicketObservation[],
): readonly Evidence[] {
	const matching = commits.filter(
		(c) =>
			c.atMs >= span.minAt - THREAD_WINDOW_BEFORE_MS &&
			c.atMs <= span.maxAt + THREAD_WINDOW_AFTER_MS,
	)
	if (matching.length === 0) return []

	const out: Evidence[] = []
	const seen = new Set<string>()
	const spanUntilSeq = span.hasLaterDifferentCwd ? span.lastSeq : undefined
	let prevCommitAt: number | null = null
	let lastRefs: ReadonlySet<WorkRef> | null = null

	for (const commit of matching) {
		let fromSeq = span.firstSeq
		if (prevCommitAt !== null) {
			let nextAfterPrev: number | null = null
			for (const req of span.requests) {
				if (req.at > prevCommitAt) {
					nextAfterPrev = req.seq
					break
				}
			}
			fromSeq = nextAfterPrev ?? span.lastSeq
		}

		for (const ref of commit.refs) {
			if (lastRefs !== null && lastRefs.has(ref)) {
				continue
			}
			const dedupeKey = `${fromSeq}\0${spanUntilSeq ?? ''}\0${ref}`
			if (!seen.has(dedupeKey)) {
				seen.add(dedupeKey)
				out.push({
					thread: span.threadId,
					fromSeq,
					...(spanUntilSeq !== undefined ? { untilSeq: spanUntilSeq } : {}),
					ref,
					source: 'commit_trailer',
				})
			}
		}

		lastRefs = new Set(commit.refs)
		prevCommitAt = commit.atMs
	}

	return out
}

export function groupThreadSpansByCwd(
	threads: readonly Thread[],
	requests: readonly Request[],
	filterCwds?: ReadonlySet<string>,
): Map<string, ThreadCwdSpan[]> {
	const threadIds = new Set<ThreadId>()
	for (const t of threads) {
		if (t.parent === null) {
			threadIds.add(t.id)
		}
	}

	const reqsByThread = new Map<ThreadId, Request[]>()
	for (const req of requests) {
		if (!threadIds.has(req.thread)) continue
		const list = reqsByThread.get(req.thread)
		if (list) list.push(req)
		else reqsByThread.set(req.thread, [req])
	}

	const byCwd = new Map<string, ThreadCwdSpan[]>()
	for (const [threadId, threadReqs] of reqsByThread.entries()) {
		threadReqs.sort((a, b) => a.seq - b.seq)

		// Split a thread into contiguous CWD runs even if a later request lacks a timestamp,
		// so switching CWDs always closes the preceding span.
		const runs: { readonly cwd: string; readonly reqs: { seq: number; at: number }[] }[] = []
		for (const req of threadReqs) {
			if (!req.cwd) continue
			const cwd = normalizePathPrefix(req.cwd)
			if (cwd.length === 0) continue
			const current = runs[runs.length - 1]
			if (current && current.cwd === cwd) {
				current.reqs.push({ seq: req.seq, at: req.at })
			} else {
				runs.push({ cwd, reqs: [{ seq: req.seq, at: req.at }] })
			}
		}

		for (let i = 0; i < runs.length; i += 1) {
			const run = runs[i]!
			if (filterCwds && !filterCwds.has(run.cwd)) continue
			const timedReqs = run.reqs.filter((r) => r.at > 0)
			if (timedReqs.length === 0) continue
			let minAt = Number.POSITIVE_INFINITY
			let maxAt = 0
			for (const req of timedReqs) {
				if (req.at < minAt) minAt = req.at
				if (req.at > maxAt) maxAt = req.at
			}
			if (!Number.isFinite(minAt) || maxAt <= 0) continue

			const span: ThreadCwdSpan = {
				threadId,
				minAt,
				maxAt,
				firstSeq: run.reqs[0]!.seq,
				lastSeq: run.reqs[run.reqs.length - 1]!.seq,
				hasLaterDifferentCwd: i < runs.length - 1,
				requests: timedReqs,
			}
			const list = byCwd.get(run.cwd)
			if (list) list.push(span)
			else byCwd.set(run.cwd, [span])
		}
	}

	return byCwd
}

export async function collectGitTrailerEvidenceByCwd(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly filterCwds?: ReadonlySet<string>
	readonly timeoutMs?: number
	readonly signal?: AbortSignal
}): Promise<readonly GitCwdEvidenceBatch[]> {
	const byCwd = groupThreadSpansByCwd(params.threads, params.requests, params.filterCwds)
	const cwds = [...byCwd.keys()].sort((a, b) => a.localeCompare(b))
	if (cwds.length === 0) return []

	const results: GitCwdEvidenceBatch[] = []
	for (let i = 0; i < cwds.length; i += GIT_CONCURRENCY) {
		if (params.signal?.aborted) break
		const chunk = cwds.slice(i, i + GIT_CONCURRENCY)
		const settled = await Promise.all(
			chunk.map(async (cwd): Promise<GitCwdEvidenceBatch> => {
				const spans = byCwd.get(cwd)!
				const sourcePath = gitTrailerSourcePathForCwd(cwd)
				const revInfo = await computeGitCwdRevision(cwd, spans, params.signal)
				if (revInfo.status === 'incomplete') {
					return {
						cwd,
						sourcePath,
						status: 'incomplete',
						revision: null,
						spansDigest: revInfo.spansDigest,
						evidence: [],
					}
				}
				if (revInfo.status === 'benign_skip' || revInfo.headSha === null) {
					return {
						cwd,
						sourcePath,
						status: 'benign_skip',
						revision: revInfo.revision,
						spansDigest: revInfo.spansDigest,
						evidence: [],
					}
				}

				const intervals = mergeSessionWindows(spans)
				const gitRes = await readGitCommitTicketsForIntervals({
					cwd,
					headSha: revInfo.headSha,
					intervals,
					timeoutMs: params.timeoutMs,
					signal: params.signal,
				})
				if (gitRes.status === 'incomplete') {
					return {
						cwd,
						sourcePath,
						status: 'incomplete',
						revision: null,
						spansDigest: revInfo.spansDigest,
						evidence: [],
					}
				}

				const after = await computeGitCwdRevision(cwd, spans, params.signal)
				if (after.status !== 'ok' || after.revision !== revInfo.revision) {
					return {
						cwd,
						sourcePath,
						status: 'incomplete',
						revision: null,
						spansDigest: revInfo.spansDigest,
						evidence: [],
					}
				}

				const evidence: Evidence[] = []
				for (const span of spans) {
					for (const ev of mapCommitsToThreadEvidence(span, gitRes.commits)) {
						evidence.push(ev)
					}
				}
				return {
					cwd,
					sourcePath,
					status: 'ok',
					revision: revInfo.revision,
					spansDigest: revInfo.spansDigest,
					evidence,
				}
			}),
		)
		for (const batch of settled) {
			results.push(batch)
		}
	}

	return results
}

export async function collectGitTrailerEvidence(params: {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly timeoutMs?: number
	readonly signal?: AbortSignal
}): Promise<readonly Evidence[]> {
	const batches = await collectGitTrailerEvidenceByCwd(params)
	const all: Evidence[] = []
	for (const batch of batches) {
		if (batch.status !== 'ok') continue
		for (const ev of batch.evidence) {
			all.push(ev)
		}
	}
	return all
}
