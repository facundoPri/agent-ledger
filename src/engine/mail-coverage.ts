import type { ItemEvent, OrcaMessage } from '../domain.ts'

// P2
export interface OrcaMailCoverage {
	readonly itemEvents: number
	readonly messages: number
	readonly oldestItemEventAt: number | null
	readonly oldestMessageAt: number | null
	readonly lastPrunedAt: number | null
}

function oldest(values: readonly number[]): number | null {
	return values.length === 0 ? null : values.reduce((min, value) => Math.min(min, value))
}

export function buildOrcaMailCoverage(
	itemEvents: readonly ItemEvent[],
	messages: readonly OrcaMessage[],
	lastPrunedAt: number | null,
): OrcaMailCoverage {
	return {
		itemEvents: itemEvents.length,
		messages: messages.length,
		oldestItemEventAt: oldest(itemEvents.map((event) => event.at)),
		oldestMessageAt: oldest(messages.map((message) => message.at)),
		lastPrunedAt,
	}
}

function iso(value: number | null): string {
	return value === null ? 'none' : new Date(value).toISOString()
}

export function formatOrcaMailCoverage(coverage: OrcaMailCoverage): string[] {
	return [
		`orca_item_events_journaled: ${coverage.itemEvents}`,
		`orca_oldest_item_event: ${iso(coverage.oldestItemEventAt)}`,
		`orca_messages_journaled: ${coverage.messages}`,
		`orca_oldest_message: ${iso(coverage.oldestMessageAt)}`,
		`orca_last_prune: ${iso(coverage.lastPrunedAt)}`,
	]
}
