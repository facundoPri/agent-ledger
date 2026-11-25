import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RepoRoot } from './engine/project.ts'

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
