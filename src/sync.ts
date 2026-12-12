import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
	discoverClaudeFiles,
	parseClaudeFile,
	readClaudeCorpus,
	type ClaudeAdapterOptions,
	type DiscoveredClaudeFile,
} from './adapters/claude.ts'
import { syncCodexCache, type CodexSyncResult, type SyncCodexOptions } from './codex-sync.ts'
import type { AntigravityAdapterOptions } from './adapters/antigravity.ts'
import { openOpencode, opencodeEnabled, type DiscoveredOpencodeSession, type OpencodeAdapterOptions, type ParsedOpencodeSession } from './adapters/opencode.ts'
import { discoverOmpFiles, OMP_PARSER_VERSION, ompEnabled, readOmpSession, resolveOmpDir, type DiscoveredOmpFile, type OmpAdapterOptions, type OmpDiscovery, type ParsedOmpSession } from './adapters/omp.ts'
import { readOrcaFullSnapshot } from './adapters/orca-mail.ts'
import {
	collectGitTrailerEvidence,
	collectGitTrailerEvidenceByCwd,
	computeGitRevisionsByCwd,
	gitTrailerSourcePathForCwd,
	groupThreadSpansByCwd,
	type ThreadCwdSpan,
} from './adapters/git.ts'
import {
	resolveOrcaDir,
	deriveOrcaJournalEvidence,
	deriveWorktreeMetaEvidence,
	readOrcaWorktreeMeta,
	statOrcaWorktreeMeta,
	type OrcaAdapterOptions,
	type OrcaSnapshotStats,
	type OrcaWorktreeMetaStat,
} from './adapters/orca.ts'
import type {
	Addition,
	Catalog,
	CodexThreadFacts,
	CostStateObservation,
	Dispatch,
	Evidence,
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
import { dominantCwd, type RepoRef } from './engine/project.ts'
import { loadPriceSnapshots } from './prices/load.ts'
import { createRepoResolver, readRepoRoots } from './repo-roots.ts'
import { trimStatusline } from './statusline-record.ts'
import { antigravityEnabled, syncAntigravity } from './sync-antigravity.ts'
import {
	appendOrcaJournalFromSnapshot,
	CACHE_SCHEMA_VERSION,
	CacheSchemaMismatchError,
	CacheStore,
	discoverJournalFiles,
	projectDispatches,
	projectItemLinks,
	readOrcaJournal,
	type CacheBatchWriter,
	type CacheClaudeStats,
	type CacheClaudeFileInput,
	type CacheStoreOptions,
	type DiscoveredJournalFile,
	type JournalOptions,
	type LoadClaudeDataOptions,
} from './store.ts'

const ORCA_JOURNAL_EVIDENCE_PATH = 'orca/journal_evidence'
const ORCA_WORKTREE_META_PATH = 'orca/worktree_meta'

export interface SyncOrcaOptions extends OrcaAdapterOptions, JournalOptions {}

export interface SyncClaudeOptions extends ClaudeAdapterOptions, OrcaAdapterOptions {
	readonly pricesDir?: string
	readonly ledgerHome?: string
	readonly includeParseErrors?: boolean
	readonly includeEvidence?: boolean
	readonly includeDispatches?: boolean
}

export interface SyncCacheOptions extends SyncClaudeOptions, CacheStoreOptions, AntigravityAdapterOptions, OpencodeAdapterOptions, OmpAdapterOptions {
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
	readonly evidence: readonly Evidence[]
	readonly dispatches: readonly Dispatch[]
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

function mergeUniqueEvidence(groups: readonly (readonly Evidence[])[]): readonly Evidence[] {
	const seen = new Set<string>()
	const merged: Evidence[] = []
	for (const group of groups) {
		for (const ev of group) {
			const key = `${ev.thread}\0${ev.fromSeq}\0${ev.untilSeq ?? ''}\0${ev.source}\0${ev.ref}`
			if (seen.has(key)) continue
			seen.add(key)
			merged.push(ev)
		}
	}
	merged.sort(
		(a, b) =>
			a.thread.localeCompare(b.thread) ||
			a.fromSeq - b.fromSeq ||
			(a.untilSeq ?? -1) - (b.untilSeq ?? -1) ||
			a.source.localeCompare(b.source) ||
			a.ref.localeCompare(b.ref),
	)
	return merged
}

function computeSourceRecordsDigest(records: ReadonlyMap<string, SourceFileRecord>): string {
	const parts: string[] = []
	for (const rec of records.values()) {
		parts.push(
			`${rec.path}\0${rec.size}\0${rec.mtime}\0${rec.metaSize ?? ''}\0${rec.metaMtime ?? ''}`,
		)
	}
	parts.sort((a, b) => a.localeCompare(b))
	return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32)
}

function computeOrcaEvidenceRevision(claudeDigest: string, journalDigest: string): string {
	return createHash('sha256').update(`${claudeDigest}\0${journalDigest}`).digest('hex').slice(0, 32)
}

function computeWorktreeMetaRevision(
	claudeDigest: string,
	statInfo: Extract<OrcaWorktreeMetaStat, { readonly kind: 'exists' }>,
): string {
	const metaHash = createHash('sha256')
		.update(`${statInfo.size}\0${statInfo.mtimeMs}`)
		.digest('hex')
		.slice(0, 24)
	return `${claudeDigest}:${worktreeMetaSourceId(statInfo.fullPath)}:${metaHash}`
}

function worktreeMetaSourceId(fullPath: string): string {
	return createHash('sha256').update(fullPath).digest('hex').slice(0, 16)
}

function recordWorktreeReadFailureWithInputCheck(
	writer: CacheBatchWriter,
	prevRecord: SourceFileRecord | undefined,
	claudeDigest: string,
	metaFullPath: string,
	parseErrors: readonly ParseErrorRecord[],
): void {
	const sourceId = worktreeMetaSourceId(metaFullPath)
	const [prevClaudeDigest, prevSourceId] = prevRecord?.revision?.split(':') ?? []
	if (prevRecord && prevClaudeDigest === claudeDigest && prevSourceId === sourceId) {
		// Request inputs and the selected metadata source are unchanged; preserve prior worktree intervals and keep revision stale for retry.
		writer.recordDerivedReadFailure({
			sourcePath: ORCA_WORKTREE_META_PATH,
			provider: 'orca_worktree',
			revision: `${claudeDigest}:${sourceId}:failed`,
			parseErrors,
		})
		return
	}
	// Request inputs changed (or no prior cache); clear stale intervals while keeping the read retryable.
	writer.replaceDerivedEvidence({
		sourcePath: ORCA_WORKTREE_META_PATH,
		provider: 'orca_worktree',
		size: -1,
		mtimeMs: -1,
		revision: null,
		evidence: [],
		parseErrors,
	})
}

function isOrcaEvidenceStale(
	expectedRevision: string,
	cached: ReadonlyMap<string, SourceFileRecord>,
): boolean {
	const prev = cached.get(ORCA_JOURNAL_EVIDENCE_PATH)
	return !prev || prev.revision !== expectedRevision
}

function isWorktreeMetaStale(
	statInfo: OrcaWorktreeMetaStat,
	expectedRevision: string | null,
	cached: ReadonlyMap<string, SourceFileRecord>,
): boolean {
	if (statInfo.kind === 'error') {
		return true
	}
	if (statInfo.kind === 'missing') {
		return cached.size > 0
	}
	const prev = cached.get(ORCA_WORKTREE_META_PATH)
	if (!prev || prev.revision === null || prev.revision === undefined) return true
	if (prev.revision.endsWith(':failed')) return true
	return (
		prev.size !== statInfo.size ||
		prev.mtime !== statInfo.mtimeMs ||
		prev.revision !== expectedRevision
	)
}

function findStaleGitCwds(
	spansByCwd: ReadonlyMap<string, readonly ThreadCwdSpan[]>,
	revisions: ReadonlyMap<
		string,
		{ readonly status: 'ok' | 'benign_skip' | 'incomplete'; readonly revision: string | null }
	>,
	cached: ReadonlyMap<string, SourceFileRecord>,
): {
	readonly cwdsToScan: Set<string>
	readonly activeGitPaths: Set<string>
	readonly hasRemovedPaths: boolean
} {
	const cwdsToScan = new Set<string>()
	const activeGitPaths = new Set<string>()
	for (const cwd of spansByCwd.keys()) {
		const pathKey = gitTrailerSourcePathForCwd(cwd)
		activeGitPaths.add(pathKey)
		const prev = cached.get(pathKey)
		const revInfo = revisions.get(cwd)
		if (
			!prev ||
			!prev.revision ||
			!revInfo ||
			revInfo.status === 'incomplete' ||
			revInfo.revision === null ||
			prev.revision !== revInfo.revision
		) {
			cwdsToScan.add(cwd)
		}
	}
	let hasRemovedPaths = false
	for (const cachedPath of cached.keys()) {
		if (!activeGitPaths.has(cachedPath)) {
			hasRemovedPaths = true
			break
		}
	}
	return { cwdsToScan, activeGitPaths, hasRemovedPaths }
}

type RepoResolver = (cwd: string | null) => RepoRef

function createSyncRepoResolver(options?: SyncCacheOptions): RepoResolver {
	try {
		return createRepoResolver(readRepoRoots(resolveOrcaDir(options)))
	} catch {
		return createRepoResolver([])
	}
}

function repoFieldsOf(ref: RepoRef): Pick<Thread, 'repoKey' | 'repoResolution' | 'worktree'> {
	return {
		...(ref.key === null ? {} : { repoKey: ref.key }),
		repoResolution: ref.resolution,
		...(ref.worktree === null ? {} : { worktree: ref.worktree }),
	}
}

/** The parsed file with the repo of its thread filled in from the cwd that holds most of its requests. */
function withRepo(parsed: CacheClaudeFileInput, resolveRepoOf: RepoResolver): CacheClaudeFileInput {
	return { ...parsed, thread: { ...parsed.thread, ...repoFieldsOf(resolveRepoOf(dominantCwd(parsed.requests))) } }
}

/** Source files whose cached thread holds a repo that differs from what the chain says now, so they are parsed again. */
function findRepoStaleFiles(
	hints: { readonly threads: readonly Thread[]; readonly requests: readonly Request[] },
	resolveRepoOf: RepoResolver,
): Set<string> {
	const cwdsByThread = new Map<string, { cwd: string | null }[]>()
	for (const request of hints.requests) {
		const rows = cwdsByThread.get(request.thread) ?? []
		rows.push({ cwd: request.cwd })
		cwdsByThread.set(request.thread, rows)
	}
	const stale = new Set<string>()
	for (const thread of hints.threads) {
		const want = repoFieldsOf(resolveRepoOf(dominantCwd(cwdsByThread.get(thread.id) ?? [])))
		if (
			thread.repoKey !== want.repoKey ||
			thread.repoResolution !== want.repoResolution ||
			thread.worktree !== want.worktree
		) {
			stale.add(thread.file)
		}
	}
	return stale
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
	options?: SyncCacheOptions,
): Promise<CacheSyncResult> {
	const signal = options?.signal
	const resolveRepoOf = createSyncRepoResolver(options)
	let parsedFiles = 0
	let journalFilesSynced = 0

	await store.rebuildWith(
		async (writer) => {
			const allThreads: Thread[] = []
			const allRequests: Request[] = []

			for (let i = 0; i < discoveredClaude.length; i += 1) {
				throwIfAborted(signal)
				const parsed = await parseClaudeFile(discoveredClaude[i]!, signal)
				if (parsed !== null) {
					const enriched = withRepo(parsed, resolveRepoOf)
					writer.replaceClaudeFile(enriched)
					allThreads.push(enriched.thread)
					for (const req of parsed.requests) {
						allRequests.push(req)
					}
					parsedFiles += 1
				}
				if ((i + 1) % 16 === 0) {
					await yieldToEventLoop()
				}
			}

			const claudeDigest = computeSourceRecordsDigest(writer.getSourceFiles('claude'))

			if (includeJournal) {
				throwIfAborted(signal)
				const journal = await readOrcaJournal({ ledgerHome: store.ledgerHome })
				const dispatches = projectDispatches(journal.entries)
				const itemLinks = projectItemLinks(journal.entries)
				writer.replaceOrcaJournal({
					files: discoveredJournal,
					dispatches,
					parseErrors: journal.parseErrors,
				})
				const journalDigest = computeSourceRecordsDigest(writer.getSourceFiles('orca_journal'))
				const orcaEvidence = deriveOrcaJournalEvidence({
					threads: allThreads,
					dispatches,
					itemLinks,
				})
				writer.replaceDerivedEvidence({
					sourcePath: ORCA_JOURNAL_EVIDENCE_PATH,
					provider: 'orca_evidence',
					size: orcaEvidence.length,
					mtimeMs: Date.now(),
					revision: computeOrcaEvidenceRevision(claudeDigest, journalDigest),
					evidence: orcaEvidence,
				})
				journalFilesSynced = discoveredJournal.length
			}

			throwIfAborted(signal)
			const worktreeStat = statOrcaWorktreeMeta(options)
			if (worktreeStat.kind === 'exists') {
				const worktreeMeta = readOrcaWorktreeMeta(options)
				if (worktreeMeta.kind === 'ok') {
					const worktreeEvidence = deriveWorktreeMetaEvidence({
						threads: allThreads,
						requests: allRequests,
						worktreeLinks: worktreeMeta.links,
					})
					writer.replaceDerivedEvidence({
						sourcePath: ORCA_WORKTREE_META_PATH,
						provider: 'orca_worktree',
						size: worktreeStat.size,
						mtimeMs: worktreeStat.mtimeMs,
						revision: computeWorktreeMetaRevision(claudeDigest, worktreeStat),
						evidence: worktreeEvidence,
						parseErrors: worktreeMeta.parseErrors,
					})
				} else if (worktreeMeta.kind === 'error') {
					writer.recordDerivedReadFailure({
						sourcePath: ORCA_WORKTREE_META_PATH,
						provider: 'orca_worktree',
						revision: null,
						parseErrors: worktreeMeta.parseErrors,
					})
				}
				// If worktreeMeta.kind === 'missing', the file vanished between stat and read; skip writing so the next sync retries.
			} else if (worktreeStat.kind === 'error') {
				writer.recordDerivedReadFailure({
					sourcePath: ORCA_WORKTREE_META_PATH,
					provider: 'orca_worktree',
					revision: null,
					parseErrors: [
						{
							file: 'profiles/local-default/orca-data.json',
							line: 1,
							errorName: worktreeStat.errorName,
						},
					],
				})
			}

			throwIfAborted(signal)
			const gitBatches = await collectGitTrailerEvidenceByCwd({
				threads: allThreads,
				requests: allRequests,
				signal,
			})
			throwIfAborted(signal)
			const nowMs = Date.now()
			for (const batch of gitBatches) {
				if (batch.status === 'incomplete') continue
				writer.replaceDerivedEvidence({
					sourcePath: batch.sourcePath,
					provider: 'git_trailer',
					size: batch.evidence.length,
					mtimeMs: nowMs,
					revision: batch.revision,
					evidence: batch.evidence,
				})
			}
		},
		{ signal, replaceNewer: options?.rebuild === true },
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

	const wantEvidence = options?.includeEvidence === true
	const wantDispatches = options?.includeDispatches === true
	const wantParseErrors = options?.includeParseErrors !== false
	const wantWorktreeDiagnostics = options?.includeParseErrors === true

	let dispatches: readonly Dispatch[] = []
	let evidence: readonly Evidence[] = []
	const parseErrors: ParseErrorRecord[] = wantParseErrors ? [...corpus.parseErrors] : []

	const worktreeMeta =
		wantEvidence || wantWorktreeDiagnostics ? readOrcaWorktreeMeta(options) : null
	if (worktreeMeta !== null && wantParseErrors) {
		for (const err of worktreeMeta.parseErrors) {
			parseErrors.push(err)
		}
	}

	if (wantEvidence || wantDispatches) {
		const journal = await readOrcaJournal({ ledgerHome: options?.ledgerHome })
		const internalDispatches = projectDispatches(journal.entries)
		if (wantDispatches) {
			dispatches = internalDispatches
		}

		if (wantEvidence) {
			const itemLinks = projectItemLinks(journal.entries)
			const orcaEvidence = deriveOrcaJournalEvidence({
				threads: corpus.threads,
				dispatches: internalDispatches,
				itemLinks,
			})
			const worktreeEvidence = deriveWorktreeMetaEvidence({
				threads: corpus.threads,
				requests: deduped.requests,
				worktreeLinks: worktreeMeta?.links ?? [],
			})
			const gitEvidence = await collectGitTrailerEvidence({
				threads: corpus.threads,
				requests: deduped.requests,
				signal: options?.signal,
			})
			evidence = mergeUniqueEvidence([
				corpus.evidence,
				orcaEvidence,
				worktreeEvidence,
				gitEvidence,
			])
		}
	}

	return {
		threads: corpus.threads,
		requests: deduped.requests,
		additions: corpus.additions,
		catalogs: corpus.catalogs,
		skillInvocations: corpus.skillInvocations,
		skillCatalogStats: corpus.skillCatalogStats,
		prefixMutations: corpus.prefixMutations,
		evidence,
		dispatches,
		replayCount: deduped.replayCount,
		costStates: corpus.costStates,
		timeline: corpus.timeline,
		parseErrors,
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
				options,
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
				options,
			)
		}

		let cachedClaude: Map<string, SourceFileRecord>
		let cachedJournal: Map<string, SourceFileRecord>
		let cachedOrcaEvidence: Map<string, SourceFileRecord>
		let cachedWorktree: Map<string, SourceFileRecord>
		let cachedGit: Map<string, SourceFileRecord>
		try {
			cachedClaude = store.getSourceFiles('claude')
			cachedJournal = includeJournal ? store.getSourceFiles('orca_journal') : new Map()
			cachedOrcaEvidence = includeJournal ? store.getSourceFiles('orca_evidence') : new Map()
			cachedWorktree = store.getSourceFiles('orca_worktree')
			cachedGit = store.getSourceFiles('git_trailer')
		} catch (error) {
			if (error instanceof CacheSchemaMismatchError) {
				return await runFullRebuild(
					store,
					discoveredClaude,
					discoveredJournal,
					includeJournal,
					'schema_rebuild',
					started,
					options,
				)
			}
			throw error
		}

		const initialDiff = diffClaudeFiles(discoveredClaude, cachedClaude)
		const initialJournalChanged =
			includeJournal && isJournalChanged(discoveredJournal, cachedJournal)
		const initialClaudeDigest = computeSourceRecordsDigest(cachedClaude)
		const initialJournalDigest = includeJournal ? computeSourceRecordsDigest(cachedJournal) : ''
		const initialOrcaEvidenceStale =
			includeJournal &&
			isOrcaEvidenceStale(
				computeOrcaEvidenceRevision(initialClaudeDigest, initialJournalDigest),
				cachedOrcaEvidence,
			)
		const initialWorktreeStat = statOrcaWorktreeMeta(options)
		const initialWorktreeExpectedRev =
			initialWorktreeStat.kind === 'exists'
				? computeWorktreeMetaRevision(initialClaudeDigest, initialWorktreeStat)
				: null
		const initialWorktreeStale = isWorktreeMetaStale(
			initialWorktreeStat,
			initialWorktreeExpectedRev,
			cachedWorktree,
		)

		const resolveRepoOf = createSyncRepoResolver(options)
		let initialGitStale = true
		let initialRepoStale = false
		if (
			initialDiff.changed.length === 0 &&
			initialDiff.removedPaths.length === 0 &&
			!initialJournalChanged &&
			!initialOrcaEvidenceStale &&
			!initialWorktreeStale
		) {
			let initialHints: { readonly threads: readonly Thread[]; readonly requests: readonly Request[] }
			try {
				initialHints = store.loadThreadAndRequestHints()
			} catch (error) {
				if (error instanceof CacheSchemaMismatchError) {
					return await runFullRebuild(
						store,
						discoveredClaude,
						discoveredJournal,
						includeJournal,
						'schema_rebuild',
						started,
						options,
					)
				}
				throw error
			}
			initialRepoStale = findRepoStaleFiles(initialHints, resolveRepoOf).size > 0
			const initialSpansByCwd = groupThreadSpansByCwd(initialHints.threads, initialHints.requests)
			const initialGitRevs = await computeGitRevisionsByCwd(initialSpansByCwd, options?.signal)
			throwIfAborted(options?.signal)
			const initialGitCheck = findStaleGitCwds(initialSpansByCwd, initialGitRevs, cachedGit)
			initialGitStale = initialGitCheck.cwdsToScan.size > 0 || initialGitCheck.hasRemovedPaths
		}

		if (
			initialDiff.changed.length === 0 &&
			initialDiff.removedPaths.length === 0 &&
			!initialJournalChanged &&
			!initialOrcaEvidenceStale &&
			!initialWorktreeStale &&
			!initialGitStale &&
			!initialRepoStale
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
						options,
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
				// Resolved under the lock, so an answer that went stale while this sync waited is never written.
				const resolveRepoLocked = createSyncRepoResolver(options)
				const repoStale = findRepoStaleFiles(writer.loadThreadAndRequestHints(), resolveRepoLocked)
				const changedPaths = new Set(freshDiff.changed.map((file) => file.relPath))
				const claudeToParse = [
					...freshDiff.changed,
					...lockedClaude.filter((file) => repoStale.has(file.relPath) && !changedPaths.has(file.relPath)),
				]
				filesUnchanged = freshDiff.unchangedCount - (claudeToParse.length - freshDiff.changed.length)

				const vanishedPaths: string[] = []
				for (let i = 0; i < claudeToParse.length; i += 1) {
					throwIfAborted(options?.signal)
					const item = claudeToParse[i]!
					const parsed = await parseClaudeFile(item, options?.signal)
					if (parsed === null) {
						if (freshClaude.has(item.relPath)) {
							vanishedPaths.push(item.relPath)
						}
					} else {
						writer.replaceClaudeFile(withRepo(parsed, resolveRepoLocked))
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

				let journalDidSync = false
				let latestDispatches: Dispatch[] | null = null
				let latestItemLinks: ReturnType<typeof projectItemLinks> | null = null
				if (includeJournal) {
					const freshJournal = writer.getSourceFiles('orca_journal')
					if (isJournalChanged(lockedJournal, freshJournal)) {
						throwIfAborted(options?.signal)
						const journal = await readOrcaJournal({ ledgerHome: store.ledgerHome })
						latestDispatches = projectDispatches(journal.entries)
						latestItemLinks = projectItemLinks(journal.entries)
						writer.replaceOrcaJournal({
							files: lockedJournal,
							dispatches: latestDispatches,
							parseErrors: journal.parseErrors,
						})
						journalFilesSynced = lockedJournal.length
						journalDidSync = true
					}
				}

				const lockedClaudeDigest = computeSourceRecordsDigest(writer.getSourceFiles('claude'))
				const lockedJournalDigest = includeJournal
					? computeSourceRecordsDigest(writer.getSourceFiles('orca_journal'))
					: ''
				const expectedOrcaEvidenceRev = computeOrcaEvidenceRevision(
					lockedClaudeDigest,
					lockedJournalDigest,
				)
				const orcaEvidenceStale =
					includeJournal &&
					(journalDidSync ||
						isOrcaEvidenceStale(expectedOrcaEvidenceRev, writer.getSourceFiles('orca_evidence')))

				const freshWorktreeStat = statOrcaWorktreeMeta(options)
				const freshWorktreeCache = writer.getSourceFiles('orca_worktree')
				const expectedWorktreeRev =
					freshWorktreeStat.kind === 'exists'
						? computeWorktreeMetaRevision(lockedClaudeDigest, freshWorktreeStat)
						: null
				const worktreeStale = isWorktreeMetaStale(
					freshWorktreeStat,
					expectedWorktreeRev,
					freshWorktreeCache,
				)

				const hints = writer.loadThreadAndRequestHints()
				const allSpansByCwd = groupThreadSpansByCwd(hints.threads, hints.requests)
				const lockedGitRevs = await computeGitRevisionsByCwd(allSpansByCwd, options?.signal)
				throwIfAborted(options?.signal)
				const existingGit = writer.getSourceFiles('git_trailer')
				const gitCheck = findStaleGitCwds(allSpansByCwd, lockedGitRevs, existingGit)

				if (orcaEvidenceStale) {
					throwIfAborted(options?.signal)
					if (latestDispatches === null || latestItemLinks === null) {
						const journal = await readOrcaJournal({ ledgerHome: store.ledgerHome })
						latestDispatches = projectDispatches(journal.entries)
						latestItemLinks = projectItemLinks(journal.entries)
					}
					const orcaEvidence = deriveOrcaJournalEvidence({
						threads: hints.threads,
						dispatches: latestDispatches,
						itemLinks: latestItemLinks,
					})
					writer.replaceDerivedEvidence({
						sourcePath: ORCA_JOURNAL_EVIDENCE_PATH,
						provider: 'orca_evidence',
						size: orcaEvidence.length,
						mtimeMs: Date.now(),
						revision: expectedOrcaEvidenceRev,
						evidence: orcaEvidence,
					})
				}

				if (worktreeStale) {
					const prevWorktree = freshWorktreeCache.get(ORCA_WORKTREE_META_PATH)
					if (freshWorktreeStat.kind === 'exists') {
						const worktreeMeta = readOrcaWorktreeMeta(options)
						if (worktreeMeta.kind === 'ok') {
							const worktreeEvidence = deriveWorktreeMetaEvidence({
								threads: hints.threads,
								requests: hints.requests,
								worktreeLinks: worktreeMeta.links,
							})
							writer.replaceDerivedEvidence({
								sourcePath: ORCA_WORKTREE_META_PATH,
								provider: 'orca_worktree',
								size: freshWorktreeStat.size,
								mtimeMs: freshWorktreeStat.mtimeMs,
								revision: expectedWorktreeRev,
								evidence: worktreeEvidence,
								parseErrors: worktreeMeta.parseErrors,
							})
						} else if (worktreeMeta.kind === 'error') {
							recordWorktreeReadFailureWithInputCheck(
								writer,
								prevWorktree,
								lockedClaudeDigest,
								freshWorktreeStat.fullPath,
								worktreeMeta.parseErrors,
							)
						} else {
							// File vanished between stat and read; do not store expectedWorktreeRev, and invalidate stale intervals if request inputs changed.
							recordWorktreeReadFailureWithInputCheck(
								writer,
								prevWorktree,
								lockedClaudeDigest,
								freshWorktreeStat.fullPath,
								[],
							)
						}
					} else if (freshWorktreeStat.kind === 'error') {
						recordWorktreeReadFailureWithInputCheck(writer, prevWorktree, lockedClaudeDigest, freshWorktreeStat.fullPath, [
							{
								file: 'profiles/local-default/orca-data.json',
								line: 1,
								errorName: freshWorktreeStat.errorName,
							},
						])
					} else if (freshWorktreeCache.size > 0) {
						writer.removeDerivedSourceFiles('orca_worktree')
					}
				}

				if (gitCheck.cwdsToScan.size > 0) {
					throwIfAborted(options?.signal)
					const batches = await collectGitTrailerEvidenceByCwd({
						threads: hints.threads,
						requests: hints.requests,
						filterCwds: gitCheck.cwdsToScan,
						signal: options?.signal,
					})
					throwIfAborted(options?.signal)
					const nowMs = Date.now()
					for (const batch of batches) {
						if (batch.status === 'incomplete') {
							const prev = existingGit.get(batch.sourcePath)
							const prevSpansDigest = prev?.revision?.split(':')[0] ?? null
							if (prev && prevSpansDigest === batch.spansDigest) {
								// Request spans are unchanged; preserve prior Git intervals and leave revision stale to retry.
								continue
							}
							// Request spans changed (or no prior batch); drop stale mismatched intervals and leave revision null to retry.
							writer.replaceDerivedEvidence({
								sourcePath: batch.sourcePath,
								provider: 'git_trailer',
								size: 0,
								mtimeMs: nowMs,
								revision: null,
								evidence: [],
							})
							continue
						}
						writer.replaceDerivedEvidence({
							sourcePath: batch.sourcePath,
							provider: 'git_trailer',
							size: batch.evidence.length,
							mtimeMs: nowMs,
							revision: batch.revision,
							evidence: batch.evidence,
						})
					}
				}
				if (gitCheck.hasRemovedPaths) {
					writer.removeDerivedSourceFiles('git_trailer', gitCheck.activeGitPaths)
				}
			}, { signal: options?.signal })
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
					options,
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
					options,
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

export interface OpencodeSyncResult {
	readonly skipped: boolean
	readonly filesScanned: number
	readonly filesChanged: number
	readonly filesRemoved: number
}

const SKIPPED_OPENCODE_SYNC: OpencodeSyncResult = { skipped: true, filesScanned: 0, filesChanged: 0, filesRemoved: 0 }

const NO_CATALOG_STATS = {
	listingsSeen: 0,
	comparedListings: 0,
	parsedEntries: 0,
	expectedNames: 0,
	comparedEntries: 0,
	mismatchedListings: 0,
	mismatchedEntries: 0,
}

function opencodeChanged(
	discovered: readonly DiscoveredOpencodeSession[],
	cached: ReadonlyMap<string, SourceFileRecord>,
): { changed: DiscoveredOpencodeSession[]; removed: string[] } {
	const seen = new Set(discovered.map((session) => session.relPath))
	const changed = discovered.filter((session) => {
		const record = cached.get(session.relPath)
		return record === undefined || record.size !== session.size || record.mtime !== session.mtimeMs
	})
	return { changed, removed: [...cached.keys()].filter((path) => !seen.has(path)) }
}

/**
 * Keeps the opencode rows current. Each session is one source file keyed by its id, changed when its message count or
 * `time_updated` moves. The database is read inside the write lock, so nothing read before an await is written after it.
 * A database that cannot be opened or listed (opencode holds it) skips the pass and leaves the cached rows in place; a
 * directory named explicitly that does not exist still throws, and so does a failed write.
 */
export async function syncOpencodeCache(store: CacheStore, options: SyncCacheOptions = {}): Promise<OpencodeSyncResult> {
	if (!opencodeEnabled(options)) return SKIPPED_OPENCODE_SYNC
	let reader: ReturnType<typeof openOpencode>
	let first: ReturnType<typeof opencodeChanged>
	try {
		reader = openOpencode(options)
	} catch (error) {
		if (error instanceof Error && error.name === 'OpencodeDirNotFoundError') throw error
		return SKIPPED_OPENCODE_SYNC
	}
	if (reader === null) return SKIPPED_OPENCODE_SYNC
	try {
		const cached = store.getSourceFiles('opencode')
		try {
			first = opencodeChanged(reader.discover(), cached)
		} catch {
			return SKIPPED_OPENCODE_SYNC
		}
		if (first.changed.length === 0 && first.removed.length === 0) return { skipped: false, filesScanned: 0, filesChanged: 0, filesRemoved: 0 }
		let result: OpencodeSyncResult = SKIPPED_OPENCODE_SYNC
		await store.withWriteLock(async (writer) => {
			// Everything is read from opencode before the first write, so a database that turns busy or changes shape
			// halfway skips the pass instead of failing the sync with some sessions rewritten.
			const cachedNow = writer.getSourceFiles('opencode')
			let read: { discovered: number; removed: string[]; parsed: { session: DiscoveredOpencodeSession; parsed: ParsedOpencodeSession }[] }
			try {
				const discovered = reader.discover()
				const { changed, removed } = opencodeChanged(discovered, cachedNow)
				const parsed = changed.flatMap((session) => {
					const one = reader.parse(session)
					return one === null ? [] : [{ session, parsed: one }]
				})
				read = { discovered: discovered.length, removed, parsed }
			} catch {
				return
			}
			// The repo roots are read under the lock too, so a session is never filed under roots older than the write.
			const resolveRepoOf = createSyncRepoResolver(options)
			const filesRemoved = read.removed.length === 0 ? 0 : writer.removeSourceFiles(read.removed)
			for (const { session, parsed } of read.parsed) {
				writer.replaceClaudeFile(
					withRepo(
						{
							sourcePath: session.relPath,
							size: session.size,
							mtimeMs: session.mtimeMs,
							metaSize: null,
							metaMtimeMs: null,
							thread: parsed.thread,
							requests: parsed.requests,
							additions: [],
							catalogs: [],
							skillInvocations: [],
							catalogStats: NO_CATALOG_STATS,
							prefixMutations: [],
							costStates: parsed.costStates,
							timeline: parsed.timeline,
							parseErrors: [],
						},
						resolveRepoOf,
					),
				)
			}
			result = { skipped: false, filesScanned: read.discovered, filesChanged: read.parsed.length, filesRemoved }
		}, { signal: options?.signal })
		return result
	} finally {
		reader.close()
	}
}

export interface OmpSyncResult {
	readonly skipped: boolean
	readonly filesScanned: number
	readonly filesChanged: number
	readonly filesRemoved: number
}

const SKIPPED_OMP_SYNC: OmpSyncResult = { skipped: true, filesScanned: 0, filesChanged: 0, filesRemoved: 0 }

/** Files whose size or mtime moved since the cache read them, and cached files no longer listed (none when a folder failed to list). */
function ompChanged(discovery: OmpDiscovery, cached: ReadonlyMap<string, SourceFileRecord>): { changed: DiscoveredOmpFile[]; removed: string[] } {
	const seen = new Set(discovery.files.map((file) => file.relPath))
	const changed = discovery.files.filter((file) => {
		const record = cached.get(file.relPath)
		return record === undefined || record.size !== file.size || record.mtime !== file.mtimeMs || record.metaSize !== OMP_PARSER_VERSION
	})
	return { changed, removed: discovery.complete ? [...cached.keys()].filter((path) => !seen.has(path)) : [] }
}

/**
 * A task OMP ran in an isolated copy (`~/.omp/wt/<id>/<repo>`, a checkout with no remote) takes the repo of the nearest
 * session above it, and so does any task whose own cwd no longer resolves. The copy's folder is not a worktree name.
 */
function withOmpRepo(parsed: CacheClaudeFileInput, omp: ParsedOmpSession, resolveRepoOf: RepoResolver): CacheClaudeFileInput {
	const own = dominantCwd(parsed.requests)
	const fromAncestors = omp.ancestorCwds.map((cwd) => ({ ...resolveRepoOf(cwd), worktree: null }))
	const candidates = omp.isolated ? [...fromAncestors, resolveRepoOf(own)] : [resolveRepoOf(own), ...fromAncestors]
	const ref = candidates.find((candidate) => candidate.resolution !== 'none') ?? candidates[0]!
	return { ...parsed, thread: { ...parsed.thread, ...repoFieldsOf(ref) } }
}

/**
 * Keeps the OMP rows current. Each session file is one source file, changed when its size or mtime moves. Files are read
 * inside the write lock, so nothing read before an await is written after it. A directory named explicitly that does
 * not exist throws; a missing default directory (OMP not installed) skips the pass.
 */
export async function syncOmpCache(store: CacheStore, options: SyncCacheOptions = {}): Promise<OmpSyncResult> {
	if (!ompEnabled(options)) return SKIPPED_OMP_SYNC
	const dir = resolveOmpDir(options)
	if (!existsSync(join(dir, 'sessions'))) return SKIPPED_OMP_SYNC
	const first = ompChanged(discoverOmpFiles(dir), store.getSourceFiles('omp'))
	if (first.changed.length === 0 && first.removed.length === 0) return { skipped: false, filesScanned: 0, filesChanged: 0, filesRemoved: 0 }
	let result: OmpSyncResult = SKIPPED_OMP_SYNC
	await store.withWriteLock(async (writer) => {
		const discovery = discoverOmpFiles(dir)
		const { changed, removed } = ompChanged(discovery, writer.getSourceFiles('omp'))
		const resolveRepoOf = createSyncRepoResolver(options)
		const filesRemoved = removed.length === 0 ? 0 : writer.removeSourceFiles(removed)
		let filesChanged = 0
		for (const [i, file] of changed.entries()) {
			const parsed: ParsedOmpSession | null = readOmpSession(file)
			if (parsed !== null) {
				writer.replaceClaudeFile(
					withOmpRepo(
						{
							sourcePath: file.relPath,
							size: file.size,
							mtimeMs: file.mtimeMs,
							metaSize: OMP_PARSER_VERSION,
							metaMtimeMs: null,
							thread: parsed.thread,
							requests: parsed.requests,
							additions: [],
							catalogs: [],
							skillInvocations: [],
							catalogStats: NO_CATALOG_STATS,
							prefixMutations: [],
							costStates: parsed.costStates,
							timeline: parsed.timeline,
							parseErrors: [],
						},
						parsed,
						resolveRepoOf,
					),
				)
				filesChanged += 1
			}
			if ((i + 1) % 16 === 0) {
				await yieldToEventLoop()
				throwIfAborted(options.signal)
			}
		}
		result = { skipped: false, filesScanned: discovery.files.length, filesChanged, filesRemoved }
	}, { signal: options?.signal })
	return result
}

/** The harnesses read beside Claude: Antigravity, opencode, then OMP. */
async function syncOtherHarnesses(store: CacheStore, options: SyncCacheOptions | undefined): Promise<void> {
	if (antigravityEnabled(options ?? {})) await syncAntigravity(store, options)
	await syncOpencodeCache(store, options)
	await syncOmpCache(store, options)
}

/** Keeps `statusline.jsonl` to 30 days. A file that cannot be trimmed (locked, read-only) is left for the next pass. */
async function trimStatuslineQuietly(options: SyncCacheOptions | undefined): Promise<void> {
	try {
		await trimStatusline({ ledgerHome: options?.store?.ledgerHome ?? options?.ledgerHome })
	} catch {
		// The readings are a side file: a failed trim never fails a sync.
	}
}

export async function syncCache(options?: SyncCacheOptions): Promise<CacheSyncResult> {
	const ownStore = options?.store === undefined
	const store = options?.store ?? new CacheStore(options)
	try {
		const result = await syncClaudeAndJournal({ ...options, store })
		try {
			await syncOtherHarnesses(store, options)
		} catch (error) {
			// Another process rebuilt the cache between the two steps: run both again against the new file.
			if (!(error instanceof CacheSchemaMismatchError)) throw error
			const retried = await syncClaudeAndJournal({ ...options, store })
			await syncOtherHarnesses(store, options)
			await trimStatuslineQuietly(options)
			return retried
		}
		await trimStatuslineQuietly(options)
		return result
	} finally {
		if (ownStore) store.close()
	}
}

export async function loadClaudeFromCache(
	options?: LoadClaudeFromCacheOptions,
): Promise<ClaudeSyncResult> {
	if (options?.noCache === true) {
		return syncClaude({
			...options,
			includeParseErrors: options.includeParseErrors ?? true,
			includeEvidence: options.includeEvidence ?? true,
			includeDispatches: options.includeDispatches ?? true,
		})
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
			includeEvidence: options?.includeEvidence,
			includeDispatches: options?.includeDispatches,
		}
		const cached = store.loadClaudeData(loadOptions)
		let codex: ClaudeSyncResult['codex']
		let merged = cached
		if (options?.includeCodex === true) {
			const sync = options.skipSync === true ? SKIPPED_CODEX_SYNC : await syncCodexCache(store, options)
			if (!sync.skipped || options.skipSync === true) {
				const extra = store.loadClaudeData({ ...loadOptions, provider: 'codex', includeEvidence: false, includeDispatches: false })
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
			evidence: cached.evidence,
			dispatches: cached.dispatches,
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
