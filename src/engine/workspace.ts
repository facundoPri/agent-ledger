import type {
	Addition,
	Catalog,
	Dispatch,
	Evidence,
	PrefixMutationEvent,
	Request,
	SkillInvocation,
	Thread,
	ThreadId,
} from '../domain.ts'

export interface WorkspaceDescriptor {
	readonly id: string
	readonly name: string
	readonly path: string
	readonly kind: 'worktree' | 'folder'
	readonly branch: string | null
	readonly project: string | null
}

export interface WorkspaceOption {
	readonly id: string
	readonly label: string
	readonly kind: 'worktree' | 'folder'
	readonly branch: string | null
}

export interface WorkspaceCorpus {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly evidence?: readonly Evidence[]
	readonly dispatches?: readonly Dispatch[]
}

const MAX_WORKSPACE_LABEL_CHARS = 120

/**
 * Normalizes a filesystem path into forward-slash canonical form without a
 * trailing slash (preserving a single leading `/` for filesystem root).
 */
export function normalizePathPrefix(rawPath: string): string {
	const trimmed = rawPath.trim()
	if (trimmed.length === 0) return ''
	const slashNormalized = trimmed.replaceAll('\\', '/')
	let end = slashNormalized.length
	while (end > 1 && slashNormalized.charCodeAt(end - 1) === 47) {
		end -= 1
	}
	return slashNormalized.slice(0, end)
}

/**
 * Segment-boundary prefix match: `/repo` matches `/repo` and `/repo/sub`,
 * never `/repo-other`.
 */
export function matchesWorkspacePath(cwd: string | null | undefined, workspacePath: string): boolean {
	if (!cwd) return false
	const normalizedPrefix = normalizePathPrefix(workspacePath)
	const normalizedCwd = normalizePathPrefix(cwd)
	if (normalizedPrefix.length === 0 || normalizedCwd.length === 0) return false
	if (normalizedPrefix === '/') {
		return normalizedCwd.startsWith('/')
	}
	return (
		normalizedCwd === normalizedPrefix || normalizedCwd.startsWith(`${normalizedPrefix}/`)
	)
}

export function formatWorkspaceOption(workspace: WorkspaceDescriptor): WorkspaceOption {
	const baseName = workspace.name.trim() || workspace.id
	const projectName = workspace.project?.trim() ?? ''
	const primary =
		projectName.length > 0 && projectName !== baseName ? `${projectName} / ${baseName}` : baseName
	const branchSuffix =
		workspace.branch && workspace.branch.trim().length > 0 && !primary.includes(workspace.branch)
			? ` (${workspace.branch.trim()})`
			: ''
	const combined = `${primary}${branchSuffix}`
	const label =
		combined.length > MAX_WORKSPACE_LABEL_CHARS
			? `${combined.slice(0, MAX_WORKSPACE_LABEL_CHARS - 1)}…`
			: combined
	return {
		id: workspace.id,
		label,
		kind: workspace.kind,
		branch: workspace.branch,
	}
}

/**
 * Filters threads and dependent facts to those belonging to `workspacePath`.
 * A thread matches when any of its requests has a `cwd` matching `workspacePath`.
 * Subagent threads with no `cwd` of their own inherit their parent thread's match.
 */
export function filterCorpusByWorkspace<T extends WorkspaceCorpus>(
	corpus: T,
	workspacePath: string,
): WorkspaceCorpus {
	const normalizedPrefix = normalizePathPrefix(workspacePath)
	if (normalizedPrefix.length === 0) {
		return {
			threads: [],
			requests: [],
			additions: [],
			catalogs: [],
			skillInvocations: [],
			prefixMutations: [],
			evidence: [],
			dispatches: [],
		}
	}

	const matchedThreadIds = new Set<ThreadId>()
	const threadsWithAnyCwd = new Set<ThreadId>()

	for (const request of corpus.requests) {
		if (request.cwd !== null && request.cwd.trim().length > 0) {
			threadsWithAnyCwd.add(request.thread)
			if (matchesWorkspacePath(request.cwd, normalizedPrefix)) {
				matchedThreadIds.add(request.thread)
			}
		}
	}

	// Subagent threads without any recorded cwd inherit their parent thread's workspace match.
	let changed = true
	while (changed) {
		changed = false
		for (const thread of corpus.threads) {
			if (matchedThreadIds.has(thread.id) || threadsWithAnyCwd.has(thread.id)) continue
			if (thread.parent !== null && matchedThreadIds.has(thread.parent.thread)) {
				matchedThreadIds.add(thread.id)
				changed = true
			}
		}
	}

	if (matchedThreadIds.size === 0) {
		return {
			threads: [],
			requests: [],
			additions: [],
			catalogs: [],
			skillInvocations: [],
			prefixMutations: [],
			evidence: [],
			dispatches: [],
		}
	}

	const threads = corpus.threads.filter((thread) => matchedThreadIds.has(thread.id))
	const requests = corpus.requests.filter((request) => matchedThreadIds.has(request.thread))
	const additions = corpus.additions.filter((addition) => matchedThreadIds.has(addition.thread))
	const skillInvocations = corpus.skillInvocations.filter((inv) =>
		matchedThreadIds.has(inv.thread),
	)
	const prefixMutations = corpus.prefixMutations.filter((pm) => matchedThreadIds.has(pm.thread))
	const evidence = corpus.evidence
		? corpus.evidence.filter((ev) => matchedThreadIds.has(ev.thread))
		: undefined
	const dispatches = corpus.dispatches

	const referencedCatalogHashes = new Set<string>()
	for (const addition of additions) {
		if (addition.kind === 'skill_catalog' && addition.key !== null) {
			referencedCatalogHashes.add(addition.key)
		}
	}
	const catalogs = corpus.catalogs.filter((catalog) => referencedCatalogHashes.has(catalog.hash))

	return {
		threads,
		requests,
		additions,
		catalogs,
		skillInvocations,
		prefixMutations,
		...(evidence !== undefined ? { evidence } : {}),
		...(dispatches !== undefined ? { dispatches } : {}),
	}
}
