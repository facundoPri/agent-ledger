import type { OrcaJournalEntry } from './domain.ts'
import { waitingNow, type DispatchItemLink, type WaitingFacts } from './engine/waiting.ts'
import { loadClaudeFromCache, type LoadClaudeFromCacheOptions } from './sync.ts'
import { projectDispatches, projectItemEvents, projectMessages, readOrcaJournal } from './store.ts'
import type { WaitingView } from './views.ts'

// P5: loads the P2 and P3 facts that `waitingNow` reads. The CLI syncs first, and the plugin worker has already synced.

const DISPATCH_PREFIX = 'dispatch:'

export function dispatchItemLinks(entries: readonly OrcaJournalEntry[]): DispatchItemLink[] {
	const links: DispatchItemLink[] = []
	for (const entry of entries) {
		if (entry.kind !== 'item_link' || entry.link_kind !== 'dispatch' || entry.item_uid === null) continue
		const dispatchId = entry.ref.startsWith(DISPATCH_PREFIX) ? entry.ref.slice(DISPATCH_PREFIX.length) : entry.ref
		links.push({ itemUid: entry.item_uid, dispatchId })
	}
	return links
}

export async function loadWaitingFacts(options?: LoadClaudeFromCacheOptions): Promise<WaitingFacts> {
	const claude = await loadClaudeFromCache({
		...options,
		skipSync: true,
		includeAdditions: false,
		includeCatalogs: false,
		includePrefixMutations: false,
		includeSkillInvocations: false,
		includeCostStates: false,
		includeParseErrors: false,
		includeTimeline: true,
	})
	const journal = await readOrcaJournal({ ledgerHome: options?.store?.ledgerHome ?? options?.ledgerHome })
	return {
		threads: claude.threads,
		requests: claude.requests,
		timeline: claude.timeline,
		dispatches: projectDispatches(journal.entries),
		itemLinks: dispatchItemLinks(journal.entries),
		itemEvents: projectItemEvents(journal.entries),
		messages: projectMessages(journal.entries),
	}
}

export async function loadWaitingNow(options: LoadClaudeFromCacheOptions | undefined, at: number) {
	return waitingNow(await loadWaitingFacts(options), at)
}

const WAITING_FOR_LABEL = {
	owner: 'waiting for you',
	coordinator: 'waiting for the coordinator',
	unknown: 'waiting, cause unknown',
} as const

function shortId(id: string): string {
	return id.slice(0, 8)
}

/** `summary` holds counts and structure only: no session ids, no project or branch names. */
export function formatWaitingView(view: WaitingView, format: 'text' | 'json' | 'summary'): string {
	if (format === 'json') return JSON.stringify(view, null, 2)
	const lines = [
		`at: ${new Date(view.at).toISOString()}`,
		`waiting_for_you: ${view.counts.owner}`,
		`waiting_for_coordinator: ${view.counts.coordinator}`,
		`waiting_cause_unknown: ${view.counts.unknown}`,
		`stale: ${view.counts.stale}`,
		`idle_done: ${view.counts.idleDone}`,
	]
	if (view.rows.length > 0) lines.push('rows:')
	for (const row of view.rows) {
		const fields = [
			WAITING_FOR_LABEL[row.waitingFor],
			`${row.minutes}m`,
			row.provider,
			`item=${row.itemStatus ?? 'none'}`,
			`ask=${row.ask}`,
			...(row.stale ? ['stale'] : []),
		]
		if (format === 'text') fields.push(`project=${row.project ?? 'unknown'}`, `session=${shortId(row.sessionId)}`)
		lines.push(`  ${fields.join(' | ')}`)
	}
	return lines.join('\n')
}
