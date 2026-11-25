import { readOrcaSnapshot, type OrcaAdapterOptions, type OrcaSnapshotStats } from './adapters/orca.ts'
import type { ParseErrorRecord } from './domain.ts'
import { appendOrcaJournal, type JournalOptions } from './store.ts'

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
	const snapshot = readOrcaSnapshot(options)
	const written = await appendOrcaJournal(snapshot.records, options)

	return {
		journalFile: written.journalFile,
		appended: written.appended,
		unchanged: written.unchanged,
		totalSeen: written.totalSeen,
		stats: snapshot.stats,
		parseErrors: snapshot.parseErrors,
	}
}
