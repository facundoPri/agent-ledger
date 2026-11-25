import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/** Collector output holds local paths and ids. It lives outside the repo and is never committed. */
export function resolveProcessHome(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.AGENT_LEDGER_PROCESS_HOME
	if (override !== undefined && override !== '') return override
	const ledgerHome = env.AGENT_LEDGER_HOME
	const base = ledgerHome !== undefined && ledgerHome !== '' ? ledgerHome : join(homedir(), '.agent-ledger')
	return join(base, 'process')
}

export async function writeProcessFile(name: string, value: unknown): Promise<string> {
	const dir = resolveProcessHome()
	await mkdir(dir, { recursive: true, mode: 0o700 })
	const target = join(dir, name)
	const tmp = `${target}.tmp`
	await writeFile(tmp, JSON.stringify(value), { mode: 0o600 })
	await rename(tmp, target)
	return target
}

export async function readProcessFile<T>(name: string): Promise<T | null> {
	try {
		return JSON.parse(await readFile(join(resolveProcessHome(), name), 'utf8')) as T
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
		throw error
	}
}

const DURATION_UNITS_MS: Readonly<Record<string, number>> = {
	h: 3_600_000,
	d: 86_400_000,
	w: 604_800_000,
}

/** Accepts `7d`, `36h`, `2w`, `all`, or an ISO date. */
export function parseSince(raw: string | undefined, nowMs: number = Date.now()): number {
	if (raw === undefined || raw === '') return nowMs - 7 * DURATION_UNITS_MS.d
	if (raw === 'all') return 0
	const relative = /^(\d+)([hdw])$/.exec(raw)
	if (relative !== null) return nowMs - Number(relative[1]) * DURATION_UNITS_MS[relative[2]]
	const absolute = Date.parse(raw)
	if (Number.isNaN(absolute)) throw new Error(`--since: expected 7d, 36h, 2w, all, or an ISO date`)
	return absolute
}

export function argValue(argv: readonly string[], flag: string): string | undefined {
	const index = argv.indexOf(flag)
	return index === -1 ? undefined : argv[index + 1]
}

export interface ProjectRef {
	/** Repo name, `bot:<name>` for an Orca bot home, or `other`. */
	project: string
	worktree: string | null
}

export interface RepoRoot {
	name: string
	path: string
}

const WORKSPACES_SEGMENT = '/orca/workspaces/'
const BOTS_SEGMENT = '/.orca/bots/'
/** Claude Code scratchpads encode the session's cwd as a slug: `/private/tmp/claude-<uid>/<slug>/...`. */
const SCRATCHPAD = /^\/(?:private\/)?tmp\/claude-\d+\/([^/]+)/

/**
 * Maps a session cwd to a project. `repos` is the output of `orca repo list`
 * (see `listOrcaRepos` in collect-orca.ts), so a main checkout resolves too.
 */
export function resolveProject(cwd: string | null, repos: readonly RepoRoot[]): ProjectRef {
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
		const slug = scratchpad[1]
		const names = repos.map((repo) => repo.name).sort((a, b) => b.length - a.length)
		const marker = '-orca-workspaces-'
		const slugAt = slug.indexOf(marker)
		if (slugAt !== -1) {
			const rest = slug.slice(slugAt + marker.length)
			const repo = names.find((name) => rest === name || rest.startsWith(`${name}-`))
			if (repo !== undefined) {
				const worktree = rest.slice(repo.length + 1)
				return { project: repo, worktree: worktree === '' ? null : worktree }
			}
		}
	}

	const sorted = [...repos].sort((a, b) => b.path.length - a.path.length)
	for (const repo of sorted) {
		if (cwd === repo.path || cwd.startsWith(`${repo.path}/`)) {
			return { project: repo.name, worktree: null }
		}
	}

	return { project: 'other', worktree: basename(cwd) }
}

interface OrcaRepoListResult {
	result?: { repos?: { displayName?: unknown; path?: unknown }[] }
}

/** Parses `orca repo list --json` output. Pass the command's stdout. */
export function parseOrcaRepos(stdout: string): RepoRoot[] {
	const parsed = JSON.parse(stdout) as OrcaRepoListResult
	const repos: RepoRoot[] = []
	for (const repo of parsed.result?.repos ?? []) {
		if (typeof repo.displayName === 'string' && typeof repo.path === 'string') {
			repos.push({ name: repo.displayName, path: repo.path })
		}
	}
	return repos
}

export async function listOrcaRepos(): Promise<RepoRoot[]> {
	const { execFile } = await import('node:child_process')
	const { promisify } = await import('node:util')
	const { stdout } = await promisify(execFile)('orca', ['repo', 'list', '--json'], { maxBuffer: 16 * 1024 * 1024 })
	return parseOrcaRepos(stdout)
}
