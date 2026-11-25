import {
	discoverClaudeFiles,
	parseClaudeFile,
	readClaudeCorpus,
	type ClaudeAdapterOptions,
	type DiscoveredClaudeFile,
} from './adapters/claude.ts'
import { syncCodexCache, type CodexSyncResult, type SyncCodexOptions } from './codex-sync.ts'
import type { AntigravityAdapterOptions } from './adapters/antigravity.ts'
import type { OrcaAdapterOptions, OrcaSnapshotStats } from './adapters/orca.ts'
import { readOrcaFullSnapshot } from './adapters/orca-mail.ts'
import type {
	Addition,
	Catalog,
	CodexThreadFacts,
	CostStateObservation,
	ParseErrorRecord,
	PrefixMutationEvent,
	Request,
	SkillCatalogStats,
	SkillInvocation,
	SourceFileRecord,
	Thread,
	TimelineFacts,
} from './domain.ts'
import type { PriceSnapshot } from './engine/cost.ts'
import { dedupeRequests } from './engine/dedupe.ts'
import { loadPriceSnapshots } from './prices/load.ts'
import { antigravityEnabled, syncAntigravity } from './sync-antigravity.ts'
import {
	appendOrcaJournalFromSnapshot,
	CACHE_SCHEMA_VERSION,
	CacheSchemaMismatchError,
	CacheStore,
	discoverJournalFiles,
	projectDispatches,
	readOrcaJournal,
	type CacheClaudeStats,
	type CacheStoreOptions,
	type DiscoveredJournalFile,
	type JournalOptions,
	type LoadClaudeDataOptions,
} from './store.ts'

export interface SyncOrcaOptions extends OrcaAdapterOptions, JournalOptions {}

export interface SyncClaudeOptions extends ClaudeAdapterOptions {
	readonly pricesDir?: string
}

export interface SyncCacheOptions extends SyncClaudeOptions, CacheStoreOptions, AntigravityAdapterOptions {
	readonly rebuild?: boolean
	readonly includeJournal?: boolean
	readonly store?: CacheStore
}

export interface LoadClaudeFromCacheOptions extends SyncCacheOptions, LoadClaudeDataOptions, SyncCodexOptions {
	/** P7. Also sync and load Codex rollouts. Off by default so Claude-only callers keep their numbers. */
	readonly includeCodex?: boolean
	readonly noCache?: boolean
	readonly skipSync?: boolean
}

export interface SyncAllOptions extends SyncOrcaOptions, SyncCacheOptions {}

export interface OrcaSyncResult {
	readonly journalFile: string
	readonly appended: number
	readonly unchanged: number
	readonly totalSeen: number
	readonly stats: OrcaSnapshotStats
	/** P2: records seen per family, not lines appended. */
	readonly mail: { readonly itemEvents: number; readonly messages: number }
	readonly parseErrors: readonly ParseErrorRecord[]
}

export interface ClaudeSyncResult {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly additions: readonly Addition[]
	readonly catalogs: readonly Catalog[]
	readonly skillInvocations: readonly SkillInvocation[]
	readonly skillCatalogStats: SkillCatalogStats
	readonly prefixMutations: readonly PrefixMutationEvent[]
	readonly replayCount: number
	readonly costStates: readonly CostStateObservation[]
	readonly timeline: TimelineFacts
	readonly parseErrors: readonly ParseErrorRecord[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly filesScanned: number
	readonly durationMs: number
	/** P7. Set only when `includeCodex` was on. Codex rows are also in `threads`, `requests`, and the other lists. */
	readonly codex?: { readonly threads: readonly CodexThreadFacts[]; readonly sync: CodexSyncResult }
}

export type CacheSyncMode = 'incremental' | 'rebuild' | 'schema_rebuild'

export interface CacheSyncResult {
	readonly mode: CacheSyncMode
	readonly schemaVersion: number
	readonly filesScanned: number
	readonly filesChanged: number
	readonly filesUnchanged: number
	readonly filesRemoved: number
	readonly journalFilesSynced: number
	readonly dispatchesCached: number
	readonly stats: CacheClaudeStats
	readonly durationMs: number
}

export interface FullSyncResult {
	readonly cache: {
		readonly mode: CacheSyncMode
		readonly schemaVersion: number
		readonly filesChanged: number
		readonly filesUnchanged: number
		readonly filesRemoved: number
		readonly journalFilesSynced: number
		readonly dispatchesCached: number
	}
	readonly claude: {
		readonly filesScanned: number
		readonly threads: number
		readonly requests: number
		readonly replays: number
		readonly costStateObservations: number
		readonly parseErrors: number
		readonly durationMs: number
	}
	readonly orca: OrcaSyncResult
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		const abortError = new Error('Sync aborted')
		abortError.name = 'AbortError'
		throw abortError
	}
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolveYield) => {
		setImmediate(resolveYield)
	})
}

function isClaudeFileUnchanged(
	discovered: DiscoveredClaudeFile,
	cached: SourceFileRecord | undefined,
): boolean {
	if (!cached) return false
	// Negative metaSize marks an unreadable sidecar from a previous sync and must always retry.
	if (cached.metaSize !== null && cached.metaSize < 0) return false
	if (discovered.metaSize !== null && discovered.metaSize < 0) return false
	return (
		cached.size === discovered.size &&
		cached.mtime === discovered.mtimeMs &&
		cached.metaSize === discovered.metaSize &&
		cached.metaMtime === discovered.metaMtimeMs
	)
}

function isJournalChanged(
	discovered: readonly DiscoveredJournalFile[],
	cached: ReadonlyMap<string, SourceFileRecord>,
): boolean {
	if (discovered.length !== cached.size) return true
	for (const file of discovered) {
		const prev = cached.get(file.sourcePath)
		if (!prev || prev.size !== file.size || prev.mtime !== file.mtimeMs) {
			return true
		}
	}
	return false
}

function diffClaudeFiles(
	discovered: readonly DiscoveredClaudeFile[],
	cached: ReadonlyMap<string, SourceFileRecord>,
): {
	readonly changed: readonly DiscoveredClaudeFile[]
	readonly unchangedCount: number
	readonly removedPaths: readonly string[]
} {
	const changed: DiscoveredClaudeFile[] = []
	const discoveredPaths = new Set<string>()
	let unchangedCount = 0

	for (const file of discovered) {
		discoveredPaths.add(file.relPath)
		if (isClaudeFileUnchanged(file, cached.get(file.relPath))) {
			unchangedCount += 1
		} else {
			changed.push(file)
		}
	}

	const removedPaths: string[] = []
	for (const cachedPath of cached.keys()) {
		if (!discoveredPaths.has(cachedPath)) {
			removedPaths.push(cachedPath)
		}
	}

	return { changed, unchangedCount, removedPaths }
}

async function runFullRebuild(
	store: CacheStore,
	discoveredClaude: readonly DiscoveredClaudeFile[],
	discoveredJournal: readonly DiscoveredJournalFile[],
	includeJournal: boolean,
	mode: 'rebuild' | 'schema_rebuild',
	started: number,
	signal?: AbortSignal,
): Promise<CacheSyncResult> {
	let parsedFiles = 0
	let journalFilesSynced = 0

	await store.rebuildWith(
		async (writer) => {
			for (let i = 0; i < discoveredClaude.length; i += 1) {
				throwIfAborted(signal)
				const parsed = await parseClaudeFile(discoveredClaude[i]!, signal)
				if (parsed !== null) {
					writer.replaceClaudeFile(parsed)
					parsedFiles += 1
				}
				if ((i + 1) % 16 === 0) {
					await yieldToEventLoop()
				}
			}

			if (includeJournal) {
				throwIfAborted(signal)
				const journal = await readOrcaJournal({ ledgerHome: store.ledgerHome })
				const dispatches = projectDispatches(journal.entries)
				writer.replaceOrcaJournal({
					files: discoveredJournal,
					dispatches,
					parseErrors: journal.parseErrors,
				})
				journalFilesSynced = discoveredJournal.length
			}
		},
		{ signal },
	)

	const stats = store.getClaudeStats()
	return {
		mode,
		schemaVersion: CACHE_SCHEMA_VERSION,
		filesScanned: discoveredClaude.length,
		filesChanged: parsedFiles,
		filesUnchanged: 0,
		filesRemoved: 0,
		journalFilesSynced,
		dispatchesCached: stats.dispatches,
		stats,
		durationMs: Math.round(performance.now() - started),
	}
}

export async function syncOrca(options?: SyncOrcaOptions): Promise<OrcaSyncResult> {
	const { snapshot, written } = await appendOrcaJournalFromSnapshot(
		() => readOrcaFullSnapshot(options),
		options,
	)

	return {
		journalFile: written.journalFile,
		appended: written.appended,
		unchanged: written.unchanged,
		totalSeen: written.totalSeen,
		stats: snapshot.stats,
		mail: snapshot.mail,
		parseErrors: snapshot.parseErrors,
	}
}

/** Pure in-memory Claude scan used by --no-cache and unit tests. */
export async function syncClaude(options?: SyncClaudeOptions): Promise<ClaudeSyncResult> {
	const corpus = await readClaudeCorpus(options)
	const deduped = dedupeRequests(corpus.threads, corpus.requests)
	const snapshots = loadPriceSnapshots(options?.pricesDir)

	return {
		threads: corpus.threads,
		requests: deduped.requests,
		additions: corpus.additions,
		catalogs: corpus.catalogs,
		skillInvocations: corpus.skillInvocations,
		skillCatalogStats: corpus.skillCatalogStats,
		prefixMutations: corpus.prefixMutations,
		replayCount: deduped.replayCount,
		costStates: corpus.costStates,
		timeline: corpus.timeline,
		parseErrors: corpus.parseErrors,
		snapshots,
		filesScanned: corpus.filesScanned,
		durationMs: corpus.durationMs,
	}
}

async function syncClaudeAndJournal(options?: SyncCacheOptions): Promise<CacheSyncResult> {
	const started = performance.now()
	throwIfAborted(options?.signal)
	const includeJournal = options?.includeJournal ?? true
	const ownStore = options?.store === undefined
	const store = options?.store ?? new CacheStore(options)

	try {
		const [discoveredClaude, discoveredJournal] = await Promise.all([
			discoverClaudeFiles(options),
			includeJournal ? discoverJournalFiles({ ledgerHome: store.ledgerHome }) : Promise.resolve([]),
		])
		throwIfAborted(options?.signal)

		const state = store.inspect()
		if (options?.rebuild === true || state.kind === 'missing') {
			return await runFullRebuild(
				store,
				discoveredClaude,
				discoveredJournal,
				includeJournal,
				'rebuild',
				started,
				options?.signal,
			)
		}
		if (state.kind === 'schema_mismatch') {
			return await runFullRebuild(
				store,
				discoveredClaude,
				discoveredJournal,
				includeJournal,
				'schema_rebuild',
				started,
				options?.signal,
			)
		}

		let cachedClaude: Map<string, SourceFileRecord>
		let cachedJournal: Map<string, SourceFileRecord>
		try {
			cachedClaude = store.getSourceFiles('claude')
			cachedJournal = includeJournal ? store.getSourceFiles('orca_journal') : new Map()
		} catch (error) {
			if (error instanceof CacheSchemaMismatchError) {
				return await runFullRebuild(
					store,
					discoveredClaude,
					discoveredJournal,
					includeJournal,
					'schema_rebuild',
					started,
					options?.signal,
				)
			}
			throw error
		}

		const initialDiff = diffClaudeFiles(discoveredClaude, cachedClaude)
		const initialJournalChanged =
			includeJournal && isJournalChanged(discoveredJournal, cachedJournal)

		if (
			initialDiff.changed.length === 0 &&
			initialDiff.removedPaths.length === 0 &&
			!initialJournalChanged
		) {
			let stats: CacheClaudeStats
			try {
				stats = store.getClaudeStats()
			} catch (error) {
				if (error instanceof CacheSchemaMismatchError) {
					return await runFullRebuild(
						store,
						discoveredClaude,
						discoveredJournal,
						includeJournal,
						'schema_rebuild',
						started,
						options?.signal,
					)
				}
				throw error
			}
			return {
				mode: 'incremental',
				schemaVersion: CACHE_SCHEMA_VERSION,
				filesScanned: discoveredClaude.length,
				filesChanged: 0,
				filesUnchanged: initialDiff.unchangedCount,
				filesRemoved: 0,
				journalFilesSynced: 0,
				dispatchesCached: stats.dispatches,
				stats,
				durationMs: Math.round(performance.now() - started),
			}
		}

		let filesScanned = discoveredClaude.length
		let filesChanged = 0
		let filesUnchanged = 0
		let filesRemoved = 0
		let journalFilesSynced = 0

		try {
			await store.withWriteLock(async (writer) => {
				// Refresh discovery under the write lock so rows cached concurrently by another sync are not removed.
				const [lockedClaude, lockedJournal] = await Promise.all([
					discoverClaudeFiles(options),
					includeJournal
						? discoverJournalFiles({ ledgerHome: store.ledgerHome })
						: Promise.resolve([]),
				])
				filesScanned = lockedClaude.length

				const freshClaude = writer.getSourceFiles('claude')
				const freshDiff = diffClaudeFiles(lockedClaude, freshClaude)
				filesUnchanged = freshDiff.unchangedCount

				const vanishedPaths: string[] = []
				for (let i = 0; i < freshDiff.changed.length; i += 1) {
					throwIfAborted(options?.signal)
					const item = freshDiff.changed[i]!
					const parsed = await parseClaudeFile(item, options?.signal)
					if (parsed === null) {
						if (freshClaude.has(item.relPath)) {
							vanishedPaths.push(item.relPath)
						}
					} else {
						writer.replaceClaudeFile(parsed)
						filesChanged += 1
					}
					if ((i + 1) % 16 === 0) {
						await yieldToEventLoop()
					}
				}

				const toRemove = [...freshDiff.removedPaths, ...vanishedPaths]
				if (toRemove.length > 0) {
					filesRemoved = writer.removeSourceFiles(toRemove)
				}
				if (filesChanged > 0 || filesRemoved > 0) {
					writer.pruneOrphanCatalogs()
				}

				if (includeJournal) {
					const freshJournal = writer.getSourceFiles('orca_journal')
					if (isJournalChanged(lockedJournal, freshJournal)) {
						throwIfAborted(options?.signal)
						const journal = await readOrcaJournal({ ledgerHome: store.ledgerHome })
						const dispatches = projectDispatches(journal.entries)
						writer.replaceOrcaJournal({
							files: lockedJournal,
							dispatches,
							parseErrors: journal.parseErrors,
						})
						journalFilesSynced = lockedJournal.length
					}
				}
			})
		} catch (error) {
			if (error instanceof CacheSchemaMismatchError) {
				const latestClaude = await discoverClaudeFiles(options)
				const latestJournal = includeJournal
					? await discoverJournalFiles({ ledgerHome: store.ledgerHome })
					: []
				return await runFullRebuild(
					store,
					latestClaude,
					latestJournal,
					includeJournal,
					'schema_rebuild',
					started,
					options?.signal,
				)
			}
			throw error
		}

		let stats: CacheClaudeStats
		try {
			stats = store.getClaudeStats()
		} catch (error) {
			if (error instanceof CacheSchemaMismatchError) {
				const latestClaude = await discoverClaudeFiles(options)
				const latestJournal = includeJournal
					? await discoverJournalFiles({ ledgerHome: store.ledgerHome })
					: []
				return await runFullRebuild(
					store,
					latestClaude,
					latestJournal,
					includeJournal,
					'schema_rebuild',
					started,
					options?.signal,
				)
			}
			throw error
		}
		return {
			mode: 'incremental',
			schemaVersion: CACHE_SCHEMA_VERSION,
			filesScanned,
			filesChanged,
			filesUnchanged,
			filesRemoved,
			journalFilesSynced,
			dispatchesCached: stats.dispatches,
			stats,
			durationMs: Math.round(performance.now() - started),
		}
	} finally {
		if (ownStore) {
			store.close()
		}
	}
}

const SKIPPED_CODEX_SYNC: CodexSyncResult = { skipped: false, filesScanned: 0, filesChanged: 0, filesUnchanged: 0, filesRemoved: 0, filesFailed: 0 }

export async function syncCache(options?: SyncCacheOptions): Promise<CacheSyncResult> {
	const ownStore = options?.store === undefined
	const store = options?.store ?? new CacheStore(options)
	try {
		const result = await syncClaudeAndJournal({ ...options, store })
		if (antigravityEnabled(options ?? {})) {
			try {
				await syncAntigravity(store, options)
			} catch (error) {
				// Another process rebuilt the cache between the two steps: run both again against the new file.
				if (!(error instanceof CacheSchemaMismatchError)) throw error
				const retried = await syncClaudeAndJournal({ ...options, store })
				await syncAntigravity(store, options)
				return retried
			}
		}
		return result
	} finally {
		if (ownStore) store.close()
	}
}

export async function loadClaudeFromCache(
	options?: LoadClaudeFromCacheOptions,
): Promise<ClaudeSyncResult> {
	if (options?.noCache === true) {
		return syncClaude(options)
	}

	const started = performance.now()
	const ownStore = options?.store === undefined
	const store = options?.store ?? new CacheStore(options)

	try {
		let filesScanned = 0
		if (options?.skipSync !== true) {
			const synced = await syncCache({
				...options,
				store,
				includeJournal: options?.includeJournal ?? true,
			})
			filesScanned = synced.filesScanned
		}

		const loadOptions = {
			includeAdditions: options?.includeAdditions,
			includeCatalogs: options?.includeCatalogs,
			includePrefixMutations: options?.includePrefixMutations,
			includeSkillInvocations: options?.includeSkillInvocations,
			includeCostStates: options?.includeCostStates,
			includeParseErrors: options?.includeParseErrors,
			includeTimeline: options?.includeTimeline,
		}
		const cached = store.loadClaudeData(loadOptions)
		let codex: ClaudeSyncResult['codex']
		let merged = cached
		if (options?.includeCodex === true) {
			const sync = options.skipSync === true ? SKIPPED_CODEX_SYNC : await syncCodexCache(store, options)
			if (!sync.skipped || options.skipSync === true) {
				const extra = store.loadClaudeData({ ...loadOptions, provider: 'codex' })
				merged = {
					...cached,
					threads: [...cached.threads, ...extra.threads],
					requests: [...cached.requests, ...extra.requests],
					additions: [...cached.additions, ...extra.additions],
					skillInvocations: [...cached.skillInvocations, ...extra.skillInvocations],
					timeline: {
						toolSpans: [...cached.timeline.toolSpans, ...extra.timeline.toolSpans],
						wakes: [...cached.timeline.wakes, ...extra.timeline.wakes],
						compactions: [...cached.timeline.compactions, ...extra.timeline.compactions],
						errors: [...cached.timeline.errors, ...extra.timeline.errors],
						outOfOrder: cached.timeline.outOfOrder + extra.timeline.outOfOrder,
					},
					parseErrors: [...cached.parseErrors, ...extra.parseErrors],
				}
				codex = { threads: store.loadCodexThreads(), sync }
			}
		}
		const deduped = dedupeRequests(merged.threads, merged.requests)
		const snapshots = loadPriceSnapshots(options?.pricesDir)

		return {
			threads: merged.threads,
			requests: deduped.requests,
			additions: merged.additions,
			catalogs: merged.catalogs,
			skillInvocations: merged.skillInvocations,
			skillCatalogStats: merged.skillCatalogStats,
			prefixMutations: merged.prefixMutations,
			replayCount: deduped.replayCount,
			costStates: merged.costStates,
			timeline: merged.timeline,
			parseErrors: merged.parseErrors,
			snapshots,
			filesScanned: filesScanned || merged.threads.length,
			durationMs: Math.round(performance.now() - started),
			...(codex === undefined ? {} : { codex }),
		}
	} finally {
		if (ownStore) {
			store.close()
		}
	}
}

export async function syncAll(options?: SyncAllOptions): Promise<FullSyncResult> {
	// Snapshot Orca to the append-only journal before syncing the cache so cache.db reads the newest journal rows.
	const orca = await syncOrca(options)
	const cache = await syncCache({
		...options,
		includeJournal: true,
	})

	return {
		cache: {
			mode: cache.mode,
			schemaVersion: cache.schemaVersion,
			filesChanged: cache.filesChanged,
			filesUnchanged: cache.filesUnchanged,
			filesRemoved: cache.filesRemoved,
			journalFilesSynced: cache.journalFilesSynced,
			dispatchesCached: cache.dispatchesCached,
		},
		claude: {
			filesScanned: cache.filesScanned,
			threads: cache.stats.threads,
			requests: cache.stats.requests,
			replays: cache.stats.replays,
			costStateObservations: cache.stats.costStateObservations,
			parseErrors: cache.stats.parseErrors,
			durationMs: cache.durationMs,
		},
		orca,
	}
}
