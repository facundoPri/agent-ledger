import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readGitIdentity } from './adapters/git.ts'
import { projectOf, repoKeyOfGit, resolveRepo, workspaceRepoDir, type RepoRef, type RepoRoot } from './engine/project.ts'

/** Repo roots from `<orcaDir>/profiles/local-default/orca-data.json`. Returns none when the file is missing or malformed. */
export function readRepoRoots(orcaDir: string): RepoRoot[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(orcaDir, 'profiles', 'local-default', 'orca-data.json'), 'utf8'))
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
