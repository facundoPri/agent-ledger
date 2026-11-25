// P4: which project a session cwd belongs to. Pure: the roots come from `src/repo-roots.ts`. The Orca workspaces folder
// names the project first, and a repo root names it otherwise.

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
	return { project: 'other', worktree: cwd.split('/').filter((part) => part !== '').at(-1) ?? null }
}
