export type Brand<T, B extends string> = T & { readonly __brand: B }
export type ThreadId = Brand<string, 'ThreadId'>
export type RequestId = Brand<string, 'RequestId'>
export type ModelId = Brand<string, 'ModelId'>
export type Provider = 'claude' | 'codex' | 'gemini'

export type DispatchJoin = 'exact' | 'preamble'

export interface Dispatch {
	readonly id: string
	readonly task: string
	readonly run: string | null
	readonly status: string
	readonly failures: number
	readonly retryOf: string | null
	readonly originRef: string | null
	readonly worker: ThreadId | null
	readonly coordinator: ThreadId | null
	readonly join: DispatchJoin
	readonly firstSeen: number
	readonly lastSeen: number
}

export interface ProviderSessionRef {
	readonly provider: string
	readonly sessionId: string | null
	readonly threadId: string | null
}

export interface ParseErrorRecord {
	readonly file: string
	readonly line: number
	readonly errorName: string
}

export interface DispatchJournalPayload {
	readonly kind: 'dispatch'
	readonly id: string
	readonly task_id: string
	readonly run_id: string | null
	readonly status: string
	readonly failure_count: number
	readonly retry_of_dispatch_id: string | null
	readonly creator_dispatch_id: string | null
	readonly follow_up_of_dispatch_id: string | null
	readonly origin_ref: string | null
	readonly assignee_orca_session_id: string | null
	readonly creator_orca_session_id: string | null
	readonly coordinator_orca_session_id: string | null
	readonly depth: number
	readonly created_at: string
	readonly dispatched_at: string | null
	readonly completed_at: string | null
	readonly last_heartbeat_at: string | null
	readonly worker_session: ProviderSessionRef | null
	readonly creator_session: ProviderSessionRef | null
	readonly coordinator_session: ProviderSessionRef | null
}

export interface TaskJournalPayload {
	readonly kind: 'task'
	readonly id: string
	readonly parent_id: string | null
	readonly run_id: string | null
	readonly status: string
	readonly created_at: string
	readonly completed_at: string | null
}

export interface RunJournalPayload {
	readonly kind: 'run'
	readonly id: string
	readonly coordinator_orca_session_id: string | null
	readonly coordinator_session: ProviderSessionRef | null
	readonly created_at: string
	readonly updated_at: string | null
}

export interface ItemLinkJournalPayload {
	readonly kind: 'item_link'
	readonly id: string
	readonly item_uid: string | null
	readonly link_kind: string
	readonly ref: string
}

export interface BotWorkJournalPayload {
	readonly kind: 'bot_work'
	readonly id: string
	readonly bot_id: string
	readonly task_id: string
	readonly dispatch_id: string
	readonly created_at: number | string
	readonly closed_at: number | string | null
}

export type OrcaJournalPayload =
	| DispatchJournalPayload
	| TaskJournalPayload
	| RunJournalPayload
	| ItemLinkJournalPayload
	| BotWorkJournalPayload

export type OrcaJournalKind = OrcaJournalPayload['kind']

export type OrcaJournalEntry = OrcaJournalPayload & {
	readonly hash: string
	readonly observed_at: number
}

export const JOURNAL_ENVELOPE_KEYS = ['kind', 'id', 'hash', 'observed_at'] as const

export const PROVIDER_SESSION_KEYS = ['provider', 'sessionId', 'threadId'] as const

type PayloadFieldKey<K extends OrcaJournalKind> = Exclude<
	keyof Extract<OrcaJournalPayload, { readonly kind: K }>,
	'kind' | 'id'
>

export const JOURNAL_PAYLOAD_KEYS = {
	dispatch: [
		'task_id',
		'run_id',
		'status',
		'failure_count',
		'retry_of_dispatch_id',
		'creator_dispatch_id',
		'follow_up_of_dispatch_id',
		'origin_ref',
		'assignee_orca_session_id',
		'creator_orca_session_id',
		'coordinator_orca_session_id',
		'depth',
		'created_at',
		'dispatched_at',
		'completed_at',
		'last_heartbeat_at',
		'worker_session',
		'creator_session',
		'coordinator_session',
	],
	task: ['parent_id', 'run_id', 'status', 'created_at', 'completed_at'],
	run: ['coordinator_orca_session_id', 'coordinator_session', 'created_at', 'updated_at'],
	item_link: ['item_uid', 'link_kind', 'ref'],
	bot_work: ['bot_id', 'task_id', 'dispatch_id', 'created_at', 'closed_at'],
} as const satisfies { readonly [K in OrcaJournalKind]: readonly PayloadFieldKey<K>[] }

type AssertPayloadKeysExact<T extends { readonly [K in OrcaJournalKind]: readonly string[] }> = {
	[K in OrcaJournalKind]: Exclude<PayloadFieldKey<K>, T[K][number]> extends never
		? Exclude<T[K][number], PayloadFieldKey<K>> extends never
			? true
			: never
		: never
}

type RequireExactKeys<T extends Record<OrcaJournalKind, true>> = T
export type JournalPayloadKeysExactCheck = RequireExactKeys<
	AssertPayloadKeysExact<typeof JOURNAL_PAYLOAD_KEYS>
>
