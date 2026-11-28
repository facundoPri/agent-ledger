// P4: which project a session cwd belongs to. Pure: the roots come from `src/repo-roots.ts`. The Orca workspaces folder
// names the project first, and a repo root names it otherwise.
// v2: `resolveRepo` runs the repo chain (git, then the Orca path, else Others) and `linkSessionToPrs` joins a session to PRs.

import type { RepoResolution, WorkRef } from '../domain.ts'

export interface RepoRoot {
	readonly name: string
	readonly path: string
}

export interface ProjectRef {
	/** Repo name, `bot:<name>` for an Orca bot home, or `other`. */
	readonly project: string
	readonly worktree: string | null
}

const WORKSPACES_SEGMENT = '/orca/workspaces/'
const BOTS_SEGMENT = '/.orca/bots/'
/** Claude Code scratchpads encode the session cwd as a slug: `/private/tmp/claude-<uid>/<slug>/...`. */
const SCRATCHPAD = /^\/(?:private\/)?tmp\/claude-\d+\/([^/]+)/

/** The folder `<...>/orca/workspaces/<repo>` that holds a cwd, or null when the cwd is not under one. */
export function workspaceRepoDir(cwd: string): string | null {
	const at = cwd.indexOf(WORKSPACES_SEGMENT)
	if (at === -1) return null
	const repo = cwd.slice(at + WORKSPACES_SEGMENT.length).split('/')[0]
	return repo === undefined || repo === '' ? null : cwd.slice(0, at + WORKSPACES_SEGMENT.length) + repo
}

export function projectOf(cwd: string | null, roots: readonly RepoRoot[]): ProjectRef {
	if (cwd === null || cwd === '') return { project: 'other', worktree: null }

	const workspaceAt = cwd.indexOf(WORKSPACES_SEGMENT)
	if (workspaceAt !== -1) {
		const [repo, worktree] = cwd.slice(workspaceAt + WORKSPACES_SEGMENT.length).split('/')
		if (repo !== undefined && repo !== '') return { project: repo, worktree: worktree ?? null }
	}

	const botAt = cwd.indexOf(BOTS_SEGMENT)
	if (botAt !== -1) {
		const [bot] = cwd.slice(botAt + BOTS_SEGMENT.length).split('/')
		if (bot !== undefined && bot !== '') return { project: `bot:${bot}`, worktree: null }
	}

	const scratchpad = SCRATCHPAD.exec(cwd)
	if (scratchpad !== null) {
		const marker = '-orca-workspaces-'
		const slug = scratchpad[1]!
		const slugAt = slug.indexOf(marker)
		if (slugAt !== -1) {
			const rest = slug.slice(slugAt + marker.length)
			const names = roots.map((root) => root.name).sort((a, b) => b.length - a.length)
			const repo = names.find((name) => rest === name || rest.startsWith(`${name}-`))
			if (repo !== undefined) {
				const worktree = rest.slice(repo.length + 1)
				return { project: repo, worktree: worktree === '' ? null : worktree }
			}
		}
	}

	const sorted = [...roots].sort((a, b) => b.path.length - a.path.length)
	for (const root of sorted) {
		if (cwd === root.path || cwd.startsWith(`${root.path}/`)) return { project: root.name, worktree: null }
	}
	return { project: 'other', worktree: null }
}

const FNV_OFFSET = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const FNV_MASK = 0xffffffffffffffffn

/**
 * Stable short key of a git branch name, for `request.branch`. The raw branch can carry private text, so only this
 * key is stored. A PR's `headRefName` is public, so the join hashes it the same way.
 */
export function branchKey(branch: string): string {
	let hash = FNV_OFFSET
	for (const byte of new TextEncoder().encode(branch)) hash = ((hash ^ BigInt(byte)) * FNV_PRIME) & FNV_MASK
	return `b:${hash.toString(16).padStart(16, '0')}`
}

function basename(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1)
}

// ---------- repo chain ----------

/** What the filesystem says about the git repository that holds a cwd. */
export interface GitIdentity {
	/** The working tree that holds the cwd. */
	readonly root: string
	/** The working tree of the main checkout (the parent of the common git dir), or the bare repo dir. */
	readonly commonRoot: string
	/** URL of `origin`, else of the first remote. */
	readonly remoteUrl: string | null
	/** True when `root` is a linked worktree of another checkout. */
	readonly linked: boolean
}

export interface RepoRef {
	/** `owner/name` for a github.com remote, `host/owner/name` for another host, else the repo folder name. Null for Others. */
	readonly key: string | null
	readonly resolution: RepoResolution
	readonly worktree: string | null
}

// Git reads `scheme://[user@]host[:port]/path` and scp-style `[user@]host:path` as remotes. A bare `host/path` is a local path.
const URL_REMOTE = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i
const SCP_REMOTE = /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+?)(?:\.git)?\/?$/

/** `owner/name` for github.com, `host/owner/name` otherwise. Null when the URL does not name a host and a path. */
export function normalizeRemote(url: string): string | null {
	const text = url.trim()
	const colon = text.indexOf(':')
	const slash = text.indexOf('/')
	const scp = colon === -1 || (slash !== -1 && slash < colon) ? null : SCP_REMOTE.exec(text)
	const match = URL_REMOTE.exec(text) ?? scp
	if (match === null) return null
	const host = match[1]!.toLowerCase()
	const path = match[2]!.replace(/^\/+/, '')
	if (!/^[^/\s]+(?:\/[^/\s]+)+$/.test(path)) return null
	return host === 'github.com' || host === 'www.github.com' ? path : `${host}/${path}`
}

export function repoKeyOfGit(identity: GitIdentity): string {
	const remote = identity.remoteUrl === null ? null : normalizeRemote(identity.remoteUrl)
	return remote ?? basename(identity.commonRoot).replace(/\.git$/, '')
}

/**
 * The repo chain for one cwd. `probe` reads the git identity of a path (null when it is not in a repo or does not
 * exist), and `nameIndex` maps an Orca repo name to the key of its checkout so a deleted worktree joins the same repo.
 */
export function resolveRepo(
	cwd: string | null,
	probe: (path: string) => GitIdentity | null,
	nameIndex: ReadonlyMap<string, string>,
	roots: readonly RepoRoot[],
): RepoRef {
	if (cwd === null || cwd === '') return { key: null, resolution: 'none', worktree: null }
	const named = projectOf(cwd, roots)
	const identity = probe(cwd)
	if (identity !== null) {
		const worktree = named.worktree ?? (identity.linked ? basename(identity.root) : null)
		return { key: repoKeyOfGit(identity), resolution: 'git', worktree }
	}
	if (named.project !== 'other' && !named.project.startsWith('bot:')) {
		return { key: nameIndex.get(named.project) ?? named.project, resolution: 'orca-path', worktree: named.worktree }
	}
	return { key: null, resolution: 'none', worktree: null }
}

/** The cwd that names a thread's repo: the one with the most requests, the earliest on a tie. */
export function dominantCwd(requests: readonly { readonly cwd: string | null }[]): string | null {
	const counts = new Map<string, number>()
	for (const request of requests) {
		if (request.cwd !== null && request.cwd !== '') counts.set(request.cwd, (counts.get(request.cwd) ?? 0) + 1)
	}
	let best: string | null = null
	let bestCount = 0
	for (const [cwd, count] of counts) {
		if (count > bestCount) {
			best = cwd
			bestCount = count
		}
	}
	return best
}

// ---------- session to PR ----------

export interface SessionPrInput {
	readonly repoKey: string | null
	/** `pr:` refs from the session's `pr-link` evidence. */
	readonly prRefs: readonly WorkRef[]
	/** `branchKey` of each branch the session ran on. */
	readonly branchKeys: ReadonlySet<string>
}

export interface PrCandidate {
	readonly repo: string
	readonly number: number
	/** The PR's `headRefName`. */
	readonly branch: string
}

export interface SessionPrLink {
	readonly repo: string
	readonly number: number
	readonly via: 'pr-link' | 'branch'
}

const PR_REF = /^pr:(?:([^#]+))?#(\d+)$/

/**
 * The PRs a session worked on. `pr-link` evidence comes first, and only when the session has none does the session's
 * branch decide: a PR of the session's repo whose `headRefName` matches a branch of the session.
 */
export function linkSessionToPrs(session: SessionPrInput, prs: readonly PrCandidate[]): SessionPrLink[] {
	const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
	const linked: SessionPrLink[] = []
	const seen = new Set<string>()
	const add = (link: SessionPrLink): void => {
		const id = `${link.repo.toLowerCase()}#${link.number}`
		if (seen.has(id)) return
		seen.add(id)
		linked.push(link)
	}
	for (const ref of session.prRefs) {
		const match = PR_REF.exec(ref)
		if (match === null) continue
		const repo = match[1] ?? session.repoKey
		if (repo !== null && repo !== undefined) add({ repo, number: Number(match[2]), via: 'pr-link' })
	}
	if (linked.length > 0 || session.repoKey === null || session.branchKeys.size === 0) return linked
	for (const pr of prs) {
		if (sameRepo(pr.repo, session.repoKey) && session.branchKeys.has(branchKey(pr.branch))) {
			add({ repo: pr.repo, number: pr.number, via: 'branch' })
		}
	}
	return linked
}
