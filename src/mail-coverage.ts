import { readLastPruneAt } from './adapters/orca-mail.ts'
import { resolveOrcaDir, type OrcaAdapterOptions } from './adapters/orca.ts'
import { buildOrcaMailCoverage, type OrcaMailCoverage } from './engine/mail-coverage.ts'
import { projectItemEvents, projectMessages, readOrcaJournal, type JournalOptions } from './store.ts'

// P2
export async function loadOrcaMailCoverage(
	options?: OrcaAdapterOptions & JournalOptions,
): Promise<OrcaMailCoverage> {
	const journal = await readOrcaJournal(options)
	let lastPrunedAt: number | null = null
	try {
		lastPrunedAt = readLastPruneAt(resolveOrcaDir(options))
	} catch {
		lastPrunedAt = null
	}
	return buildOrcaMailCoverage(projectItemEvents(journal.entries), projectMessages(journal.entries), lastPrunedAt)
}
