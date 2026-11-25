import { readClaudeCorpus, type ClaudeAdapterOptions } from './adapters/claude.ts'
import { readOrcaSnapshot, type OrcaAdapterOptions, type OrcaSnapshotStats } from './adapters/orca.ts'
import type {
	Addition,
	Catalog,
	CostStateObservation,
	ParseErrorRecord,
	PrefixMutationEvent,
	Request,
	SkillCatalogStats,
	SkillInvocation,
	Thread,
} from './domain.ts'
import type { PriceSnapshot } from './engine/cost.ts'
import { dedupeRequests } from './engine/dedupe.ts'
import { loadPriceSnapshots } from './prices/load.ts'
import { appendOrcaJournalFromSnapshot, type JournalOptions } from './store.ts'

export interface SyncOrcaOptions extends OrcaAdapterOptions, JournalOptions {}

export interface SyncClaudeOptions extends ClaudeAdapterOptions {
	readonly pricesDir?: string
}

export interface SyncAllOptions extends SyncOrcaOptions, SyncClaudeOptions {}

export interface OrcaSyncResult {
	readonly journalFile: string
	readonly appended: number
	readonly unchanged: number
	readonly totalSeen: number
	readonly stats: OrcaSnapshotStats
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
	readonly parseErrors: readonly ParseErrorRecord[]
	readonly snapshots: readonly PriceSnapshot[]
	readonly filesScanned: number
	readonly durationMs: number
}

export interface FullSyncResult {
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

export async function syncOrca(options?: SyncOrcaOptions): Promise<OrcaSyncResult> {
	const { snapshot, written } = await appendOrcaJournalFromSnapshot(
		() => readOrcaSnapshot(options),
		options,
	)

	return {
		journalFile: written.journalFile,
		appended: written.appended,
		unchanged: written.unchanged,
		totalSeen: written.totalSeen,
		stats: snapshot.stats,
		parseErrors: snapshot.parseErrors,
	}
}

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
		parseErrors: corpus.parseErrors,
		snapshots,
		filesScanned: corpus.filesScanned,
		durationMs: corpus.durationMs,
	}
}

export async function syncAll(options?: SyncAllOptions): Promise<FullSyncResult> {
	const [claudeSettled, orcaSettled] = await Promise.allSettled([
		syncClaude(options),
		syncOrca(options),
	])
	if (claudeSettled.status === 'rejected') {
		throw claudeSettled.reason
	}
	if (orcaSettled.status === 'rejected') {
		throw orcaSettled.reason
	}
	const claude = claudeSettled.value
	const orca = orcaSettled.value
	return {
		claude: {
			filesScanned: claude.filesScanned,
			threads: claude.threads.length,
			requests: claude.requests.length - claude.replayCount,
			replays: claude.replayCount,
			costStateObservations: claude.costStates.length,
			parseErrors: claude.parseErrors.length,
			durationMs: claude.durationMs,
		},
		orca,
	}
}
