import { discoverCodexFiles, parseCodexFile, type CodexAdapterOptions, type DiscoveredCodexFile } from './adapters/codex.ts'
import type { SourceFileRecord } from './domain.ts'
import type { CacheStore } from './store.ts'

// P7: the Codex pass of a cache sync. It is always incremental, keyed by `source_file.provider = 'codex'`, so a
// Claude rebuild that empties the database makes the next Codex pass parse everything again without special cases.

export interface SyncCodexOptions extends CodexAdapterOptions {
	/** Where `~/.codex` lives. Tests point it at a synthetic home. */
	readonly codexHome?: string
	readonly claudeDir?: string
	readonly signal?: AbortSignal
}

export interface CodexSyncResult {
	readonly skipped: boolean
	readonly filesScanned: number
	readonly filesChanged: number
	readonly filesUnchanged: number
	readonly filesRemoved: number
	/** Files whose rows could not be written; the count only, never the reason text. */
	readonly filesFailed: number
}

const SKIPPED: CodexSyncResult = { skipped: true, filesScanned: 0, filesChanged: 0, filesUnchanged: 0, filesRemoved: 0, filesFailed: 0 }

/**
 * Codex rollouts are read from the default home only when nothing points the Claude side at a custom directory.
 * An explicit `codexHome` or `roots` always wins, so a test with a synthetic Claude directory never reads a real home.
 */
export function resolveCodexOptions(options?: SyncCodexOptions, env: NodeJS.ProcessEnv = process.env): CodexAdapterOptions | null {
	if (options?.roots !== undefined) return { roots: options.roots }
	const home = options?.codexHome ?? env.AGENT_LEDGER_CODEX_HOME
	if (home !== undefined && home !== '') return { homeDir: home }
	if (options?.claudeDir !== undefined || env.AGENT_LEDGER_CLAUDE_DIR !== undefined) return null
	return {}
}

function isUnchanged(file: DiscoveredCodexFile, cached: SourceFileRecord | undefined): boolean {
	return cached !== undefined && cached.size === file.size && cached.mtime === file.mtimeMs
}

function diff(discovered: readonly DiscoveredCodexFile[], cached: ReadonlyMap<string, SourceFileRecord>) {
	const changed: DiscoveredCodexFile[] = []
	const seen = new Set<string>()
	let unchanged = 0
	for (const file of discovered) {
		seen.add(file.relPath)
		if (isUnchanged(file, cached.get(file.relPath))) unchanged += 1
		else changed.push(file)
	}
	const removed = [...cached.keys()].filter((path) => !seen.has(path))
	return { changed, unchanged, removed }
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		const error = new Error('Sync aborted')
		error.name = 'AbortError'
		throw error
	}
}

export async function syncCodexCache(store: CacheStore, options?: SyncCodexOptions): Promise<CodexSyncResult> {
	const adapter = resolveCodexOptions(options)
	if (adapter === null) return SKIPPED
	const discovered = await discoverCodexFiles(adapter)
	const first = diff(discovered, store.getSourceFiles('codex'))
	if (first.changed.length === 0 && first.removed.length === 0) {
		return { skipped: false, filesScanned: discovered.length, filesChanged: 0, filesUnchanged: first.unchanged, filesRemoved: 0, filesFailed: 0 }
	}
	let filesChanged = 0
	let filesRemoved = 0
	let filesFailed = 0
	let filesUnchanged = first.unchanged
	await store.withWriteLock(async (writer) => {
		// Another sync may have written while this one waited for the lock; diff again under it.
		const fresh = diff(discovered, writer.getSourceFiles('codex'))
		filesUnchanged = fresh.unchanged
		// Removals first: a session that moved between roots is one removed path and one new path with the same thread id.
		if (fresh.removed.length > 0) filesRemoved = writer.removeSourceFiles(fresh.removed)
		for (const file of fresh.changed) {
			throwIfAborted(options?.signal)
			const parsed = await parseCodexFile(file)
			if (parsed === null) continue
			try {
				writer.replaceClaudeFile({ ...parsed, metaSize: null, metaMtimeMs: null, catalogs: [], prefixMutations: [], costStates: [], catalogStats: EMPTY_CATALOG_STATS })
				filesChanged += 1
			} catch (error) {
				// Two rollouts claiming one thread id: the first stays, the later one is counted and skipped.
				if (!(error instanceof Error) || !error.message.includes('UNIQUE')) throw error
				filesFailed += 1
			}
		}
	}, { signal: options?.signal })
	return { skipped: false, filesScanned: discovered.length, filesChanged, filesUnchanged, filesRemoved, filesFailed }
}

const EMPTY_CATALOG_STATS = {
	listingsSeen: 0,
	comparedListings: 0,
	parsedEntries: 0,
	expectedNames: 0,
	comparedEntries: 0,
	mismatchedListings: 0,
	mismatchedEntries: 0,
}
