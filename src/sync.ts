import { readOrcaSnapshot, type OrcaAdapterOptions, type OrcaSnapshotStats } from './adapters/orca.ts'
import type { ParseErrorRecord } from './domain.ts'
import { appendOrcaJournalFromSnapshot, type JournalOptions } from './store.ts'

export interface SyncOrcaOptions extends OrcaAdapterOptions, JournalOptions {}

export interface OrcaSyncResult {
	readonly journalFile: string
	readonly appended: number
	readonly unchanged: number
	readonly totalSeen: number
	readonly stats: OrcaSnapshotStats
	readonly parseErrors: readonly ParseErrorRecord[]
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
