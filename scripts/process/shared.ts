import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** True when `metaUrl` is the script Node was started with. `import.meta.main` needs Node 24.2, and `engines` allows 24.0. */
export function isMainModule(metaUrl: string, entry: string | undefined = process.argv[1]): boolean {
	if (entry === undefined) return false
	try {
		return realpathSync(fileURLToPath(metaUrl)) === realpathSync(entry)
	} catch {
		return false
	}
}

/** Collector output holds local paths and ids. It lives outside the repo and is never committed. */
export function resolveProcessHome(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.AGENT_LEDGER_PROCESS_HOME
	if (override !== undefined && override !== '') return override
	const ledgerHome = env.AGENT_LEDGER_HOME
	const base = ledgerHome !== undefined && ledgerHome !== '' ? ledgerHome : join(homedir(), '.agent-ledger')
	return join(base, 'process')
}

/** Writes through a staging file that only this call uses, then renames it over the target. */
export async function writeProcessFile(name: string, value: unknown): Promise<string> {
	const dir = resolveProcessHome()
	await mkdir(dir, { recursive: true, mode: 0o700 })
	const target = join(dir, name)
	const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
	try {
		await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
		await rename(tmp, target)
	} catch (error) {
		await rm(tmp, { force: true })
		throw error
	}
	return target
}

/**
 * Null when the file is missing. Throws when it is not JSON, not an object, or lacks one of
 * `requiredKeys`. Nothing below the top level is checked: per-artifact decoders are declined for this prototype.
 */
export async function readProcessFile<T>(name: string, requiredKeys: readonly string[] = []): Promise<T | null> {
	let text: string
	try {
		text = await readFile(join(resolveProcessHome(), name), 'utf8')
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
		throw error
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		throw new Error(`${name} is not valid JSON. Rerun its collector.`)
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${name} does not hold a JSON object. Rerun its collector.`)
	}
	const missing = requiredKeys.filter((key) => (parsed as Record<string, unknown>)[key] == null)
	if (missing.length > 0) throw new Error(`${name} lacks ${missing.join(', ')}. Rerun its collector.`)
	return parsed as T
}

const DURATION_UNITS_MS: Readonly<Record<string, number>> = {
	h: 3_600_000,
	d: 86_400_000,
	w: 604_800_000,
}

/** Start of the reports when `--since` is omitted. `run.ts` passes it explicitly, and the two reports use the same value. */
export const DEFAULT_REPORT_SINCE = '2026-11-24T21:00:00-03:00'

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

/** Undefined only when the flag is absent. A flag with no operand, or followed by another flag, throws. */
export function argValue(argv: readonly string[], flag: string): string | undefined {
	const index = argv.indexOf(flag)
	if (index === -1) return undefined
	const value = argv[index + 1]
	if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`)
	return value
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

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Parses `orca repo list --json` output. Pass the command's stdout. */
export function parseOrcaRepos(stdout: string): RepoRoot[] {
	const rows = asRecord(asRecord(JSON.parse(stdout)).result).repos
	const repos: RepoRoot[] = []
	for (const row of Array.isArray(rows) ? rows : []) {
		const repo = asRecord(row)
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

/** A warning when a collected file starts after the requested report start, so the report covers less than its label says. Null when the file covers the range. */
export function coverageNote(name: string, fileSinceMs: number, requestedSinceMs: number): string | null {
	if (fileSinceMs <= requestedSinceMs) return null
	const iso = (ms: number): string => new Date(ms).toISOString()
	return `${name} was collected from ${iso(fileSinceMs)}, after the requested start ${iso(requestedSinceMs)}. Activity before that time is missing. Rerun the collector with an earlier --since.`
}

/** Repos the process reports name on their own; every other session falls in `bots` or `other`. Comma-separated in `AGENT_LEDGER_PROCESS_PROJECTS`. */
export const KNOWN_PROJECTS: readonly string[] = (process.env.AGENT_LEDGER_PROCESS_PROJECTS ?? 'agent-ledger')
	.split(',')
	.map((name) => name.trim())
	.filter(Boolean)
