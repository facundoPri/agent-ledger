import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ItemEventJournalPayload, MessageJournalPayload, ParseErrorRecord } from '../domain.ts'
import { openOrcaDatabaseReadOnly, readOrcaSnapshot, resolveOrcaDir, type OrcaAdapterOptions, type OrcaSnapshot } from './orca.ts'

// P2: bot item events and orchestration messages. The SQL projections below are the allowlist. Text
// columns are measured with SQL `length()` and never selected, so no title, question, reply, or
// message body reaches this process.

const BOT_ITEMS_DB = 'bot-items.sqlite'
const ORCHESTRATION_DB = 'orchestration.db'

export interface OrcaMailSnapshot {
	readonly itemEvents: readonly ItemEventJournalPayload[]
	readonly messages: readonly MessageJournalPayload[]
}

type SqlRow = Record<string, unknown>

function str(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null
}

function num(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function parseOrcaTime(value: unknown): number | null {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null
	if (typeof value !== 'string' || value === '') return null
	if (/^\d+$/.test(value)) return Number(value)
	const iso = value.replace(' ', 'T')
	const parsed = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`)
	return Number.isNaN(parsed) ? null : parsed
}

function columnsOf(db: DatabaseSync, table: string): Set<string> {
	const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as SqlRow[]
	return new Set(rows.flatMap((row) => (typeof row.name === 'string' ? [row.name] : [])))
}

/** Sum of the string leaves under each top-level key: what `deepChars` counted in the lifted script. */
function textChars(keys: readonly string[]): string {
	const list = keys.map((key) => `'${key}'`).join(', ')
	return `(SELECT coalesce(sum(length(t.value)), 0) FROM json_each(e.data) j, json_tree(e.data, '$."' || j.key || '"') t
		WHERE j.key IN (${list}) AND t.type = 'text')`
}

const EDITED_CHARS = `(SELECT coalesce(sum(length(t.value)), 0) FROM json_tree(e.data, '$.fields') t
	WHERE t.type = 'text' AND (t.fullkey LIKE '%.to' OR t.fullkey LIKE '%.to.%' OR t.fullkey LIKE '%.to[%'))`

/** `json_extract` returns an object or array as JSON text, so only a JSON string counts as a value. */
function textAt(source: string, path: string): string {
	return `CASE WHEN json_type(${source}, '${path}') = 'text' THEN json_extract(${source}, '${path}') END`
}

const ITEM_EVENT_SQL = `SELECT e.id AS id, e.item_uid AS item_uid, e.kind AS raw_kind, e.created_at AS created_at,
	json_extract(e.actor, '$.kind') AS actor_kind,
	${textAt('e.data', '$.status')} AS data_status,
	${textAt('e.data', '$.from')} AS data_from,
	${textAt('e.data', '$.to')} AS data_to,
	${textAt('e.data', '$.cause')} AS data_cause,
	${textAt('e.data', '$.answers')} AS data_answers,
	json_type(e.data, '$.ask') IS NOT NULL AS has_ask,
	coalesce(CASE WHEN json_type(e.data, '$.note') = 'text' THEN length(json_extract(e.data, '$.note')) END, 0) AS note_chars,
	json_extract(e.data, '$.links') AS data_links,
	CASE e.kind
		WHEN 'made' THEN ${textChars(['title', 'description', 'doneMeans'])}
		WHEN 'commented' THEN ${textChars(['text', 'ask'])}
		WHEN 'status' THEN ${textChars(['note'])}
		WHEN 'edited' THEN ${EDITED_CHARS}
		ELSE 0
	END AS chars
FROM (
	SELECT id, item_uid, kind, created_at,
		CASE WHEN json_valid(actor) THEN actor ELSE '{}' END AS actor,
		CASE WHEN json_valid(data) THEN data ELSE '{}' END AS data
	FROM item_events
) e
ORDER BY e.id`

/** Keys are `<raw kind>:<actor kind>`, then `<raw kind>:*`. A raw kind with no entry maps to `other`. */
const ITEM_EVENT_KINDS: Readonly<Record<string, string>> = {
	'made:*': 'made',
	'status:owner': 'owner_status',
	'status:*': 'status',
	'commented:owner': 'owner_reply',
	'commented:*': 'bot_note',
	'linked:*': 'linked',
}

function itemEventKind(rawKind: string, actor: string, hasAsk: boolean): string {
	const mapped = ITEM_EVENT_KINDS[`${rawKind}:${actor}`] ?? ITEM_EVENT_KINDS[`${rawKind}:*`] ?? 'other'
	return mapped === 'bot_note' && hasAsk ? 'question' : mapped
}

/** Only structural refs are kept. A `url` or `file` link can name a private path. */
function isStructuralRef(ref: string): boolean {
	return ref.startsWith('dispatch:') || ref.startsWith('pr:') || ref.startsWith('automation:')
}

function parseLinks(raw: unknown): string[] {
	if (typeof raw !== 'string') return []
	try {
		const parsed: unknown = JSON.parse(raw)
		return Array.isArray(parsed)
			? parsed.filter((link): link is string => typeof link === 'string' && isStructuralRef(link))
			: []
	} catch {
		return []
	}
}

export function mapItemEventRows(rows: readonly SqlRow[]): ItemEventJournalPayload[] {
	const events: ItemEventJournalPayload[] = []
	for (const row of rows) {
		const rowId = num(row.id)
		const itemUid = str(row.item_uid)
		const at = parseOrcaTime(row.created_at)
		const rawKind = str(row.raw_kind) ?? 'unknown'
		if (rowId === null || itemUid === null || at === null) continue
		const actor = str(row.actor_kind) ?? 'unknown'
		const kind = itemEventKind(rawKind, actor, row.has_ask === 1)
		const id = `e${rowId}`
		const base: ItemEventJournalPayload = {
			kind: 'item_event',
			id,
			item_uid: itemUid,
			at,
			event_kind: kind,
			from: null,
			to: null,
			actor,
			chars: num(row.chars) ?? 0,
			answers: null,
			cause: null,
			ref: null,
		}

		if (kind === 'linked') {
			parseLinks(row.data_links).forEach((ref, index) => {
				events.push({ ...base, id: index === 0 ? id : `${id}:${index}`, ref, chars: 0 })
			})
		} else if (kind === 'made') {
			events.push({ ...base, to: str(row.data_status) })
		} else if (kind === 'status' || kind === 'owner_status') {
			const to = str(row.data_to)
			events.push({ ...base, from: str(row.data_from), to, cause: str(row.data_cause), chars: 0 })
			const noteChars = num(row.note_chars) ?? 0
			if (noteChars > 0) events.push({ ...base, id: `${id}:wait`, event_kind: 'wait_set', to, chars: noteChars })
		} else if (kind === 'owner_reply') {
			events.push({ ...base, answers: str(row.data_answers) })
		} else {
			events.push(base)
		}
	}
	return events
}

export function readItemEvents(orcaDir: string): ItemEventJournalPayload[] {
	const dbPath = join(orcaDir, BOT_ITEMS_DB)
	if (!existsSync(dbPath)) return []
	const db = openOrcaDatabaseReadOnly(dbPath)
	try {
		if (columnsOf(db, 'item_events').size === 0) return []
		return mapItemEventRows(db.prepare(ITEM_EVENT_SQL).all() as SqlRow[])
	} finally {
		db.close()
	}
}

/** First matching prefix wins. A handle that matches none can hold anything, so the journal keeps only its kind. */
const ENDPOINT_KINDS: readonly (readonly [string, string])[] = [
	['orca_session_id:', 'session'],
	['dispatch:', 'dispatch'],
	['run:', 'run'],
	['orca:', 'system'],
	['struct', 'structured'],
	['term_', 'terminal'],
]

export function endpointKind(endpoint: string): string {
	return ENDPOINT_KINDS.find(([prefix]) => endpoint.startsWith(prefix))?.[1] ?? 'other'
}

function dispatchOfEndpoint(endpoint: string): string | null {
	return endpoint.startsWith('dispatch:') ? endpoint.slice('dispatch:'.length) : null
}

/**
 * A `status` threaded onto a `question` is a reply, but that needs the question row, which Orca may
 * prune first. `projectMessages` decides it from the journal, so the journaled type stays the raw one.
 */
function messageType(rawType: string): string {
	return rawType === 'question' ? 'ask' : rawType
}

function messageSql(columns: ReadonlySet<string>, hasProvenance: boolean): string {
	const column = (name: string, fallback = 'NULL') => (columns.has(name) ? `m.${name}` : fallback)
	const payload = columns.has('payload')
	const safePayload = "CASE WHEN json_valid(m.payload) THEN m.payload ELSE '{}' END"
	const payloadField = (path: string) => (payload ? textAt(safePayload, `$.${path}`) : 'NULL')
	const provenance = (name: string) => (hasProvenance ? `p.${name}` : 'NULL')
	return `SELECT m.id AS id, m.type AS type, m.created_at AS created_at, ${column('delivered_at')} AS delivered_at,
		m.from_handle AS from_handle, m.to_handle AS to_handle, ${column('thread_id')} AS thread_id,
		length(m.body) AS chars,
		${payloadField('dispatchId')} AS payload_dispatch, ${payloadField('taskId')} AS payload_task,
		${provenance('dispatch_id')} AS provenance_dispatch, ${provenance('task_id')} AS provenance_task,
		${payloadField('outcome')} AS outcome,
		coalesce(${payloadField('failureKind')}, ${payloadField('stopReason')}) AS escalation_reason
	FROM messages m
	${hasProvenance ? 'LEFT JOIN message_dispatch_provenance p ON p.message_id = m.id' : ''}
	ORDER BY ${columns.has('sequence') ? 'm.sequence' : 'm.rowid'}`
}

/** `worker_done` reports an outcome; an `escalation` carries why the worker stopped. */
const OUTCOME_COLUMN: Readonly<Record<string, 'outcome' | 'escalation_reason'>> = {
	worker_done: 'outcome',
	escalation: 'escalation_reason',
}

export function mapMessageRows(rows: readonly SqlRow[]): MessageJournalPayload[] {
	const messages: MessageJournalPayload[] = []
	for (const row of rows) {
		const id = str(row.id)
		const rawType = str(row.type)
		const at = parseOrcaTime(row.created_at)
		if (id === null || rawType === null || at === null) continue
		const from = str(row.from_handle) ?? ''
		const to = str(row.to_handle) ?? ''
		const fromKind = endpointKind(from)
		const toKind = endpointKind(to)
		const threadId = str(row.thread_id)
		const outcomeColumn = OUTCOME_COLUMN[rawType]
		messages.push({
			kind: 'message',
			id,
			message_type: messageType(rawType),
			at,
			delivered_at: parseOrcaTime(row.delivered_at),
			from: fromKind === 'other' ? null : from,
			to: toKind === 'other' ? null : to,
			from_kind: fromKind,
			to_kind: toKind,
			task_id: str(row.payload_task) ?? str(row.provenance_task),
			dispatch_id:
				str(row.payload_dispatch) ?? str(row.provenance_dispatch) ?? dispatchOfEndpoint(from) ?? dispatchOfEndpoint(to),
			thread_id: threadId,
			chars: num(row.chars) ?? 0,
			outcome: outcomeColumn === undefined ? null : str(row[outcomeColumn]),
		})
	}
	return messages
}

export function readMessages(orcaDir: string): MessageJournalPayload[] {
	const dbPath = join(orcaDir, ORCHESTRATION_DB)
	if (!existsSync(dbPath)) return []
	const db = openOrcaDatabaseReadOnly(dbPath)
	try {
		const columns = columnsOf(db, 'messages')
		if (!columns.has('id') || !columns.has('type') || !columns.has('body')) return []
		const hasProvenance = columnsOf(db, 'message_dispatch_provenance').has('message_id')
		return mapMessageRows(db.prepare(messageSql(columns, hasProvenance)).all() as SqlRow[])
	} finally {
		db.close()
	}
}

export interface OrcaFullSnapshot extends OrcaSnapshot {
	readonly mail: { readonly itemEvents: number; readonly messages: number }
}

/** The core snapshot plus both mail families. `readOrcaSnapshot` validates an explicit directory first. */
export function readOrcaFullSnapshot(options?: OrcaAdapterOptions): OrcaFullSnapshot {
	const base = readOrcaSnapshot(options)
	const parseErrors = [...base.parseErrors]
	const mail = readOrcaMail(resolveOrcaDir(options), parseErrors)
	return {
		...base,
		records: [...base.records, ...mail.itemEvents, ...mail.messages],
		parseErrors,
		stats: { ...base.stats, parseErrors: parseErrors.length },
		mail: { itemEvents: mail.itemEvents.length, messages: mail.messages.length },
	}
}

/** A schema change in one mail database must not stop dispatch, task, and run journaling. */
function readOrcaMail(orcaDir: string, parseErrors: ParseErrorRecord[]): OrcaMailSnapshot {
	const guarded = <T>(file: string, read: () => T[]): T[] => {
		try {
			return read()
		} catch (error) {
			parseErrors.push({ file, line: 0, errorName: error instanceof Error ? error.name : 'Error' })
			return []
		}
	}
	return {
		itemEvents: guarded(BOT_ITEMS_DB, () => readItemEvents(orcaDir)),
		messages: guarded(ORCHESTRATION_DB, () => readMessages(orcaDir)),
	}
}

export function readLastPruneAt(orcaDir: string): number | null {
	const dbPath = join(orcaDir, ORCHESTRATION_DB)
	if (!existsSync(dbPath)) return null
	const db = openOrcaDatabaseReadOnly(dbPath)
	try {
		if (columnsOf(db, 'orchestration_maintenance').size === 0) return null
		const row = db.prepare('SELECT pruned_at FROM orchestration_maintenance WHERE id = 1').get() as SqlRow | undefined
		return parseOrcaTime(row?.pruned_at)
	} finally {
		db.close()
	}
}
