import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readGitIdentity } from './adapters/git.ts'
import { projectOf, repoKeyOfGit, resolveRepo, workspaceRepoDir, type RepoRef, type RepoRoot } from './engine/project.ts'

const DEFAULT_PROFILE = 'local-default'

function readProfileRoots(file: string): RepoRoot[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
		const repos = typeof parsed === 'object' && parsed !== null ? (parsed as { repos?: unknown }).repos : undefined
		const roots: RepoRoot[] = []
		for (const repo of Array.isArray(repos) ? repos : []) {
			const row = typeof repo === 'object' && repo !== null ? (repo as Record<string, unknown>) : {}
			if (typeof row.displayName === 'string' && typeof row.path === 'string') roots.push({ name: row.displayName, path: row.path })
		}
		return roots
	} catch {
		return []
	}
}

/**
 * Repo roots from every `<orcaDir>/profiles/<profile>/orca-data.json`, `local-default` first and the others by name.
 * A repo already listed by an earlier profile (same name or same path) is skipped, so the default profile wins and nothing
 * counts twice. Within one profile every entry is kept as before, so a single profile resolves exactly as it always did.
 * Returns none when no file is readable.
 */
export function readRepoRoots(orcaDir: string): RepoRoot[] {
	let profiles: string[] = []
	try {
		profiles = readdirSync(join(orcaDir, 'profiles'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
	} catch {
		// No profiles folder: no Orca, or one that has not been set up.
	}
	profiles.sort((a, b) => (a === DEFAULT_PROFILE ? -1 : b === DEFAULT_PROFILE ? 1 : a < b ? -1 : a > b ? 1 : 0))
	const names = new Set<string>()
	const paths = new Set<string>()
	const roots: RepoRoot[] = []
	for (const profile of profiles) {
		const fresh = readProfileRoots(join(orcaDir, 'profiles', profile, 'orca-data.json')).filter(
			(root) => !names.has(root.name) && !paths.has(root.path),
		)
		for (const root of fresh) {
			names.add(root.name)
			paths.add(root.path)
			roots.push(root)
		}
	}
	return roots
}

/** The key of the first live worktree under an Orca repo folder, so a deleted worktree joins the repo its siblings are in. */
function keyOfSiblingWorktree(repoDir: string): string | null {
	let names: string[]
	try {
		names = readdirSync(repoDir).sort()
	} catch {
		return null
	}
	for (const name of names) {
		const path = join(repoDir, name)
		const identity = readGitIdentity(path)
		if (identity !== null && identity.root === path) return repoKeyOfGit(identity)
	}
	return null
}

/**
 * Resolves a cwd to its repo, remembering answers for one sync. A repo name from the Orca path maps to the key of its
 * checkout, found through the Orca repo list or a live worktree beside the deleted one, so the sessions of a deleted
 * worktree land in the same repo as the sessions that still have one.
 */
export function createRepoResolver(roots: readonly RepoRoot[]): (cwd: string | null) => RepoRef {
	const nameIndex = new Map<string, string>()
	for (const root of roots) {
		const identity = readGitIdentity(root.path)
		if (identity !== null) nameIndex.set(root.name, repoKeyOfGit(identity))
	}
	const siblings = new Map<string, string | null>()
	const answers = new Map<string, RepoRef>()
	return (cwd) => {
		if (cwd === null) return resolveRepo(cwd, readGitIdentity, nameIndex, roots)
		let answer = answers.get(cwd)
		if (answer === undefined) {
			const repoDir = workspaceRepoDir(cwd)
			if (repoDir !== null) {
				const name = projectOf(cwd, roots).project
				if (!nameIndex.has(name)) {
					if (!siblings.has(repoDir)) siblings.set(repoDir, keyOfSiblingWorktree(repoDir))
					const key = siblings.get(repoDir)
					if (key !== null && key !== undefined) nameIndex.set(name, key)
				}
			}
			answer = resolveRepo(cwd, readGitIdentity, nameIndex, roots)
			answers.set(cwd, answer)
		}
		return answer
	}
}
