import {
	discoverAntigravityFiles,
	parseAntigravityFiles,
	readLogSignature,
	withQuotaEvents,
	type AntigravityAdapterOptions,
	type DiscoveredAntigravityFile,
	type LogSignature,
} from './adapters/antigravity.ts'
import type { FileSkillCatalogStats, SourceFileRecord } from './domain.ts'
import type { CacheClaudeFileInput, CacheStore } from './store.ts'

// P8: keeps the Antigravity rows of the cache current. A quota line can attach to any conversation, so the logs are one
// input for every transcript. When anything changed, every transcript is parsed again and rewritten.

export interface AntigravitySyncResult {
	readonly filesScanned: number
	readonly filesChanged: number
	readonly filesRemoved: number
}

const NO_CATALOG_STATS: FileSkillCatalogStats = {
	listingsSeen: 0,
	comparedListings: 0,
	parsedEntries: 0,
	expectedNames: 0,
	comparedEntries: 0,
	mismatchedListings: 0,
	mismatchedEntries: 0,
}

function isUnchanged(file: DiscoveredAntigravityFile, logs: LogSignature, cached: SourceFileRecord | undefined): boolean {
	return (
		cached !== undefined &&
		cached.size === file.size &&
		cached.mtime === file.mtimeMs &&
		cached.metaSize === logs.size &&
		cached.metaMtime === logs.mtimeMs
	)
}

/**
 * The real `~/.gemini` is read only when nothing points the sync elsewhere: a run with an explicit Claude directory, such
 * as a fixture, must not pick up the owner's transcripts unless a Gemini directory is named too.
 */
export function antigravityEnabled(options: AntigravityAdapterOptions & { readonly claudeDir?: string }, env: NodeJS.ProcessEnv = process.env): boolean {
	if (options.geminiDir !== undefined || env.AGENT_LEDGER_GEMINI_DIR !== undefined) return true
	return options.claudeDir === undefined && env.AGENT_LEDGER_CLAUDE_DIR === undefined
}

export async function syncAntigravity(store: CacheStore, options: AntigravityAdapterOptions = {}): Promise<AntigravitySyncResult> {
	const [discovered, logs] = await Promise.all([discoverAntigravityFiles(options), readLogSignature(options)])
	const files = discovered.filter((file) => file.size > 0)
	const cached = store.getSourceFiles('gemini')
	const present = new Set(files.map((file) => file.relPath))
	const removed = [...cached.keys()].filter((path) => !present.has(path))
	if (removed.length === 0 && files.every((file) => isUnchanged(file, logs, cached.get(file.relPath)))) {
		return { filesScanned: files.length, filesChanged: 0, filesRemoved: 0 }
	}

	const parsed = await withQuotaEvents(await parseAntigravityFiles(files, options), options)
	let filesRemoved = 0
	await store.withWriteLock((writer) => {
		const parsedPaths = new Set(parsed.map((file) => file.sourcePath))
		filesRemoved = writer.removeSourceFiles([...writer.getSourceFiles('gemini').keys()].filter((path) => !parsedPaths.has(path)))
		for (const file of parsed) {
			const input: CacheClaudeFileInput = {
				sourcePath: file.sourcePath,
				size: file.size,
				mtimeMs: file.mtimeMs,
				metaSize: logs.size,
				metaMtimeMs: logs.mtimeMs,
				thread: file.built.thread,
				requests: file.built.requests,
				additions: [],
				catalogs: [],
				skillInvocations: [],
				catalogStats: NO_CATALOG_STATS,
				prefixMutations: [],
				costStates: [],
				timeline: file.built.timeline,
				parseErrors: file.parseErrors,
				antigravity: { facts: file.built.facts, quotaAttachments: file.quotaAttachments },
			}
			writer.replaceClaudeFile(input)
		}
	})
	return { filesScanned: files.length, filesChanged: parsed.length, filesRemoved }
}
