/**
 * Collects Orca's bot items, dispatches, messages, session map, automations, and worktrees into
 * `orca.json`. Run: `node scripts/process/collect-orca.ts --since 14d --summary`.
 *
 * Read-only on Orca: the CLI is limited to list/show/ps commands (`orcaJson`), SQLite opens with
 * `readOnly: true`, and SQL names its columns. Item titles, descriptions, questions, replies, specs,
 * and message bodies never reach the output: only ids, kinds, statuses, timestamps, and lengths.
 */
import { execFile } from 'node:child_process'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { readOrcaSnapshot, openOrcaDatabaseReadOnly, resolveOrcaDir } from '../../src/adapters/orca.ts'
import type { DispatchJournalPayload } from '../../src/domain.ts'
import { readOrcaJournal } from '../../src/store.ts'
import { argValue, isMainModule, parseSince, writeProcessFile } from './shared.ts'
import type {
	DispatchFact,
	EpochMs,
	ItemEvent,
	ItemFact,
	OrcaCoverage,
	OrcaFile,
	OrcaMessage,
	OrcaWorktree,
} from './types.ts'

const execFileAsync = promisify(execFile)

type Json = Record<string, unknown>

function rec(value: unknown): Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {}
}
function arr(value: unknown): unknown[] {
	return Array.isArray(value) ? value : []
}
function str(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null
}
function num(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** SQLite `datetime('now')` text is UTC without a zone marker. */
export function parseOrcaTime(value: unknown): EpochMs | null {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null
	if (typeof value !== 'string' || value === '') return null
	if (/^\d+$/.test(value)) return Number(value)
	const iso = value.replace(' ', 'T')
	const parsed = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`)
	return Number.isNaN(parsed) ? null : parsed
}

// ---------- CLI ----------

const READ_ONLY_COMMANDS = [
	'bot list',
	'bot item list',
	'bot item show',
	'bot work list',
	'worktree ps',
	'automations list',
	'automations runs',
	'repo list',
]

interface CliResult {
	ok: boolean
	result: Json
	code: string | null
}

type OrcaExec = (args: string[]) => Promise<{ stdout: string }>
type OrcaCall = (args: readonly string[]) => Promise<CliResult>

const execOrca: OrcaExec = (args) => execFileAsync('orca', args, { maxBuffer: 256 * 1024 * 1024 })

/** `exec` is the launch boundary. It is called only for a command on the read-only list. */
export async function orcaJson(args: readonly string[], exec: OrcaExec = execOrca): Promise<CliResult> {
	const line = `${args.join(' ')} `
	if (!READ_ONLY_COMMANDS.some((command) => line.startsWith(`${command} `))) {
		throw new Error(`refusing non-read-only orca command: ${args.slice(0, 3).join(' ')}`)
	}
	let stdout: string
	try {
		;({ stdout } = await exec([...args, '--json']))
	} catch (error) {
		// A failed lookup (unknown item number) exits non-zero but still prints the JSON error.
		const printed = (error as { stdout?: unknown }).stdout
		if (typeof printed !== 'string' || printed === '') throw error
		stdout = printed
	}
	const parsed = rec(JSON.parse(stdout))
	return {
		ok: parsed.ok === true,
		result: rec(parsed.result),
		code: str(rec(parsed.error).code),
	}
}

/** The `result` of a list or lookup command. A JSON error stops the collection instead of passing as an empty list. */
async function orcaResult(args: readonly string[], call: OrcaCall = orcaJson): Promise<Json> {
	const { ok, result, code } = await call(args)
	if (!ok) throw new Error(`orca ${args.slice(0, 3).join(' ')} failed${code === null ? '' : ` (${code})`}`)
	return result
}

async function mapPool<T, R>(inputs: readonly T[], limit: number, work: (input: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(inputs.length)
	let next = 0
	const workers = Array.from({ length: Math.min(limit, inputs.length) }, async () => {
		while (next < inputs.length) {
			const index = next++
			results[index] = await work(inputs[index])
		}
	})
	await Promise.all(workers)
	return results
}

// ---------- Repos and projects ----------

interface RepoIndex {
	nameById: Map<string, string>
	names: string[]
}

async function readRepos(): Promise<RepoIndex> {
	const result = await orcaResult(['repo', 'list'])
	const nameById = new Map<string, string>()
	for (const raw of arr(result.repos)) {
		const repo = rec(raw)
		const id = str(repo.id)
		const name = str(repo.displayName)
		if (id !== null && name !== null) nameById.set(id, name)
	}
	const names = [...nameById.values()].sort((a, b) => b.length - a.length)
	return { nameById, names }
}

/** `<repoId>::<path>` worktree id or a `name:<repo>` / `id:<repoId>` selector. */
function dispatchRepo(worktreeId: string | null, selector: string | null, repos: RepoIndex): string | null {
	if (worktreeId !== null) {
		const name = repos.nameById.get(worktreeId.split('::')[0])
		if (name !== undefined) return name
	}
	if (selector !== null) {
		if (selector.startsWith('name:')) return selector.slice('name:'.length)
		if (selector.startsWith('id:')) return repos.nameById.get(selector.slice('id:'.length).split(':')[0]) ?? null
	}
	return null
}

function mostFrequent(values: readonly string[]): string | null {
	const counts = new Map<string, number>()
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
	let best: string | null = null
	for (const [value, count] of counts) if (best === null || count > (counts.get(best) ?? 0)) best = value
	return best
}

// ---------- Item events ----------

/** Keys are `<raw kind>:<actor kind>`, then `<raw kind>:*`. A raw kind with no entry maps to `other`. */
const ITEM_EVENT_KINDS: Readonly<Record<string, string>> = {
	'made:*': 'made',
	'status:owner': 'owner_status',
	'status:*': 'status',
	'commented:owner': 'owner_reply',
	'commented:*': 'bot_note',
	'linked:*': 'linked',
}

function itemEventKind(rawKind: string, actor: string, data: Json): string {
	const mapped = ITEM_EVENT_KINDS[`${rawKind}:${actor}`] ?? ITEM_EVENT_KINDS[`${rawKind}:*`] ?? 'other'
	return mapped === 'bot_note' && data.ask !== undefined ? 'question' : mapped
}

function deepChars(value: unknown): number {
	if (typeof value === 'string') return value.length
	if (Array.isArray(value)) return value.reduce((sum: number, entry) => sum + deepChars(entry), 0)
	if (typeof value === 'object' && value !== null) {
		return Object.values(value).reduce((sum: number, entry) => sum + deepChars(entry), 0)
	}
	return 0
}

/** Text-bearing keys per raw kind. `edited` keeps only the new text of each field. */
const TEXT_KEYS: Readonly<Record<string, readonly string[]>> = {
	made: ['title', 'description', 'doneMeans'],
	commented: ['text', 'ask'],
	status: ['note'],
}

function eventChars(rawKind: string, data: Json): number {
	if (rawKind === 'edited') {
		return Object.values(rec(data.fields)).reduce((sum: number, field) => sum + deepChars(rec(field).to), 0)
	}
	return (TEXT_KEYS[rawKind] ?? []).reduce((sum, key) => sum + deepChars(data[key]), 0)
}

function eventOrder(id: string): number {
	const digits = /\d+/.exec(id)
	return digits === null ? Number.MAX_SAFE_INTEGER : Number(digits[0])
}

export function mapItemEvents(rawEvents: readonly Json[]): ItemEvent[] {
	const events: ItemEvent[] = []
	const sorted = [...rawEvents].sort((a, b) => eventOrder(str(a.id) ?? '') - eventOrder(str(b.id) ?? ''))
	for (const raw of sorted) {
		const id = str(raw.id)
		const at = num(raw.at)
		if (id === null || at === null) continue
		const rawKind = str(raw.kind) ?? 'unknown'
		const actor = str(rec(raw.actor).kind) ?? 'unknown'
		const data = rec(raw.data)
		const kind = itemEventKind(rawKind, actor, data)
		const base: ItemEvent = { id, at, kind, chars: eventChars(rawKind, data), actor }

		if (kind === 'linked') {
			const links = arr(data.links).filter((link): link is string => typeof link === 'string')
			links.forEach((ref, index) => events.push({ ...base, id: index === 0 ? id : `${id}:${index}`, ref, chars: 0 }))
			continue
		}
		if (kind === 'made') {
			const status = str(data.status)
			events.push(status === null ? base : { ...base, to: status })
			continue
		}
		if (kind === 'status' || kind === 'owner_status') {
			const from = str(data.from)
			const to = str(data.to)
			const note = str(data.note)
			const cause = str(data.cause)
			const move: ItemEvent = { ...base, chars: 0 }
			if (from !== null) move.from = from
			if (to !== null) move.to = to
			if (cause !== null) move.cause = cause
			events.push(move)
			if (note !== null) events.push({ ...base, id: `${id}:wait`, kind: 'wait_set', to: to ?? undefined })
			continue
		}
		if (kind === 'owner_reply') {
			const answers = str(data.answers)
			events.push(answers === null ? base : { ...base, answers })
			continue
		}
		events.push(base)
	}
	return events
}

// ---------- Items ----------

export interface RawItem {
	number: number
	uid: string
	bot: string
	status: string
	chatId: string | null
	createdAt: EpochMs
	updatedAt: EpochMs
	links: { kind: string; ref: string }[]
	/** Held in memory only, to find a repo name when no link names one. */
	title: string
	events: ItemEvent[]
}

async function listBots(): Promise<Map<string, string>> {
	const result = await orcaResult(['bot', 'list'])
	const names = new Map<string, string>()
	for (const raw of arr(result.bots)) {
		const bot = rec(raw)
		const id = str(bot.id)
		const name = str(bot.name)
		if (id !== null && name !== null) names.set(id, name)
	}
	return names
}

async function listedItemNumbers(botNames: readonly string[]): Promise<number[]> {
	const numbers: number[] = []
	for (const name of botNames) {
		let cursor: string | null = null
		do {
			const args = ['bot', 'item', 'list', '--bot', name, '--all', '--limit', '100']
			const result = await orcaResult(cursor === null ? args : [...args, '--cursor', cursor])
			for (const raw of arr(result.items)) {
				const number = num(rec(raw).number)
				if (number !== null) numbers.push(number)
			}
			cursor = str(result.nextCursor)
		} while (cursor !== null)
	}
	return numbers
}

/**
 * `show` addresses an item by its global number, so it also reaches items of bots that no longer exist.
 * Returns null only for `not_found` on the first page. Any other error throws, so a failed page never
 * passes as a missing item or a shortened event list.
 */
export async function showItem(
	number: number,
	botNames: ReadonlyMap<string, string>,
	call: OrcaCall = orcaJson,
): Promise<RawItem | null> {
	const rawEvents: Json[] = []
	let item: Json | null = null
	let after: string | null = null
	let page = 0
	do {
		page += 1
		const args = ['bot', 'item', 'show', String(number)]
		const { ok, result, code } = await call(after === null ? args : [...args, '--after', after])
		if (!ok) {
			if (code === 'not_found' && page === 1) return null
			throw new Error(`orca bot item show ${number} failed on page ${page}${code === null ? '' : ` (${code})`}`)
		}
		item ??= rec(result.item)
		for (const event of arr(result.events)) rawEvents.push(rec(event))
		after = rawEvents.length > 0 ? str(result.nextCursor) : null
	} while (after !== null)

	const owner = rec(item.owner)
	const botId = str(owner.botId)
	const uid = str(item.uid)
	const createdAt = num(item.createdAt)
	if (uid === null || createdAt === null) throw new Error(`orca bot item show ${number} returned no valid uid or createdAt`)
	return {
		number,
		uid,
		bot: str(owner.name) ?? (botId === null ? 'unknown' : (botNames.get(botId) ?? botId)),
		status: str(item.status) ?? 'unknown',
		chatId: str(rec(item.chat).id),
		createdAt,
		updatedAt: num(item.updatedAt) ?? createdAt,
		links: arr(item.links).flatMap((raw) => {
			const link = rec(raw)
			const kind = str(link.kind)
			const ref = str(link.ref)
			return kind === null || ref === null ? [] : [{ kind, ref }]
		}),
		title: str(item.title) ?? '',
		events: mapItemEvents(rawEvents),
	}
}

async function readItems(botNames: ReadonlyMap<string, string>): Promise<RawItem[]> {
	const listed = await listedItemNumbers([...botNames.values()])
	const items: RawItem[] = []
	const probeAhead = 5
	let probed = 0
	let ceiling = Math.max(0, ...listed) + probeAhead
	while (probed < ceiling) {
		const batch = Array.from({ length: ceiling - probed }, (_, index) => probed + index + 1)
		const found = await mapPool(batch, 6, (number) => showItem(number, botNames))
		probed = ceiling
		for (const item of found) {
			if (item === null) continue
			items.push(item)
			ceiling = Math.max(ceiling, item.number + probeAhead)
		}
	}
	return items
}

function repoNameOfPr(ref: string): string | null {
	const match = /^(?:.+\/)?([^/#]+)#\d+$/.exec(ref)
	return match === null ? null : match[1]
}

function parsePr(ref: string): { repo: string; number: number } | null {
	const match = /^(.+)#(\d+)$/.exec(ref)
	return match === null ? null : { repo: match[1], number: Number(match[2]) }
}

/** The title is read only to spot a repo name; it is never stored. */
function titleRepo(title: string, repos: RepoIndex): string | null {
	const lowered = title.toLowerCase()
	return repos.names.find((name) => lowered.includes(name.toLowerCase())) ?? null
}

export function buildItem(raw: RawItem, dispatchesById: ReadonlyMap<string, DispatchFact>, repos: RepoIndex): ItemFact {
	const dispatchIds = raw.links.filter((link) => link.kind === 'dispatch').map((link) => link.ref)
	const prs = raw.links.flatMap((link) => {
		const pr = link.kind === 'pr' ? parsePr(link.ref) : null
		return pr === null ? [] : [pr]
	})
	const projectSources: (() => string | null)[] = [
		() => mostFrequent(prs.flatMap((pr) => repoNameOfPr(`${pr.repo}#${pr.number}`) ?? [])),
		() => mostFrequent(dispatchIds.flatMap((id) => dispatchesById.get(id)?.repo ?? [])),
		() => titleRepo(raw.title, repos),
	]
	let project = 'other'
	for (const source of projectSources) {
		const found = source()
		if (found !== null) {
			project = found
			break
		}
	}
	return {
		number: raw.number,
		uid: raw.uid,
		bot: raw.bot,
		project,
		status: raw.status,
		chatId: raw.chatId,
		createdAt: raw.createdAt,
		events: raw.events,
		dispatchIds,
		prs,
	}
}

// ---------- Dispatches ----------

interface DispatchExtras {
	workerState: string | null
	worktreeId: string | null
	agent: string | null
	repoSelector: string | null
	model: string | null
	specChars: number | null
}

function rows(db: ReturnType<typeof openOrcaDatabaseReadOnly>, sql: string): Json[] {
	return db.prepare(sql).all() as Json[]
}

function readDispatchExtras(dbPath: string): Map<string, DispatchExtras> {
	const extras = new Map<string, DispatchExtras>()
	const db = openOrcaDatabaseReadOnly(dbPath)
	try {
		const selected = rows(
			db,
			`SELECT d.id AS id, w.state AS worker_state, w.worktree_id AS worktree_id,
				json_extract(w.start_options, '$.agent') AS agent,
				json_extract(w.start_options, '$.repo') AS repo_selector,
				json_extract(w.start_options, '$.launch.model') AS launch_model,
				f.model AS dock_model, length(t.spec) AS spec_chars
			FROM dispatch_contexts d
			LEFT JOIN worker_dispatches w ON w.dispatch_id = d.id
			LEFT JOIN worker_dock_facts f ON f.dispatch_id = d.id
			LEFT JOIN tasks t ON t.id = d.task_id`,
		)
		for (const row of selected) {
			const id = str(row.id)
			if (id === null) continue
			extras.set(id, {
				workerState: str(row.worker_state),
				worktreeId: str(row.worktree_id),
				agent: str(row.agent),
				repoSelector: str(row.repo_selector),
				model: str(row.dock_model) ?? str(row.launch_model),
				specChars: num(row.spec_chars),
			})
		}
	} finally {
		db.close()
	}
	return extras
}

interface AgentHints {
	byDispatch: Map<string, string>
	bySession: Map<string, string>
}

async function readAgentHints(botNames: readonly string[], worktrees: readonly OrcaWorktree[]): Promise<AgentHints> {
	const byDispatch = new Map<string, string>()
	for (const name of botNames) {
		const result = await orcaResult(['bot', 'work', 'list', '--bot', name])
		for (const raw of arr(result.items)) {
			const work = rec(raw)
			const dispatchId = str(work.dispatchId)
			const agent = str(work.agent)
			if (dispatchId !== null && agent !== null) byDispatch.set(dispatchId, agent)
		}
	}
	const bySession = new Map<string, string>()
	for (const worktree of worktrees) {
		for (const agent of worktree.agents) {
			if (agent.orcaSessionId !== null) bySession.set(agent.orcaSessionId, agent.agent)
		}
	}
	return { byDispatch, bySession }
}

interface MergedDispatches {
	facts: DispatchFact[]
	coordinatorByRun: Map<string, string>
	oldestLiveAt: EpochMs | null
	oldestJournalAt: EpochMs | null
	journalNotLive: number
}

async function readDispatches(
	orcaDir: string,
	repos: RepoIndex,
	hints: AgentHints,
): Promise<MergedDispatches> {
	const snapshot = readOrcaSnapshot()
	const live = new Map<string, DispatchJournalPayload>()
	const coordinatorByRun = new Map<string, string>()
	for (const record of snapshot.records) {
		if (record.kind === 'dispatch') live.set(record.id, record)
		if (record.kind === 'run' && record.coordinator_orca_session_id !== null) {
			coordinatorByRun.set(record.id, record.coordinator_orca_session_id)
		}
	}

	const journal = await readOrcaJournal()
	const journalRows = new Map<string, DispatchJournalPayload>()
	const entries = [...journal.entries].sort((a, b) => a.observed_at - b.observed_at)
	for (const entry of entries) {
		if (entry.kind === 'dispatch') journalRows.set(entry.id, entry)
		if (entry.kind === 'run' && entry.coordinator_orca_session_id !== null) {
			coordinatorByRun.set(entry.id, entry.coordinator_orca_session_id)
		}
	}

	const extras = readDispatchExtras(join(orcaDir, 'orchestration.db'))
	const merged = new Map<string, { row: DispatchJournalPayload; source: 'live' | 'journal' }>()
	for (const [id, row] of journalRows) merged.set(id, { row, source: 'journal' })
	for (const [id, row] of live) merged.set(id, { row, source: 'live' })

	const earliest = (rowsToScan: Iterable<DispatchJournalPayload>): EpochMs | null => {
		let oldest: EpochMs | null = null
		for (const row of rowsToScan) {
			const at = parseOrcaTime(row.created_at)
			if (at !== null && (oldest === null || at < oldest)) oldest = at
		}
		return oldest
	}

	const facts: DispatchFact[] = []
	for (const [id, { row, source }] of merged) {
		const createdAt = parseOrcaTime(row.created_at)
		if (createdAt === null) continue
		const extra = extras.get(id)
		const worker = row.assignee_orca_session_id
		const coordinator =
			row.coordinator_orca_session_id ?? (row.run_id === null ? null : (coordinatorByRun.get(row.run_id) ?? null))
		facts.push({
			id,
			taskId: row.task_id,
			status: row.status,
			failures: row.failure_count,
			retryOf: row.retry_of_dispatch_id,
			originRef: row.origin_ref,
			workerOrcaSessionId: worker,
			coordinatorOrcaSessionId: coordinator,
			agent: extra?.agent ?? hints.byDispatch.get(id) ?? (worker === null ? null : (hints.bySession.get(worker) ?? null)),
			model: extra?.model ?? null,
			createdAt,
			settledAt: parseOrcaTime(row.completed_at),
			specChars: extra?.specChars ?? null,
			startedAt: parseOrcaTime(row.dispatched_at),
			workerState: extra?.workerState ?? null,
			repo: extra === undefined ? null : dispatchRepo(extra.worktreeId, extra.repoSelector, repos),
			workerDoneAt: null,
			source,
		})
	}
	facts.sort((a, b) => a.createdAt - b.createdAt)
	return {
		facts,
		coordinatorByRun,
		oldestLiveAt: earliest(live.values()),
		oldestJournalAt: earliest(journalRows.values()),
		journalNotLive: [...journalRows.keys()].filter((id) => !live.has(id)).length,
	}
}

// ---------- Messages ----------

/**
 * Keys are `<type>:answer` (a message threaded onto a `question`), then `<type>`. Other threaded
 * `status` messages stay `status`: their `thread_id` points at a bot request, not a question.
 */
const MESSAGE_TYPES: Readonly<Record<string, string>> = {
	question: 'ask',
	'status:answer': 'reply',
}

/** First matching prefix wins. */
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

interface EndpointLookups {
	workerByDispatch: ReadonlyMap<string, string | null>
	coordinatorByRun: ReadonlyMap<string, string>
}

function resolveEndpoint(endpoint: string, lookups: EndpointLookups): string {
	if (endpoint.startsWith('orca_session_id:')) return endpoint.slice('orca_session_id:'.length)
	if (endpoint.startsWith('dispatch:')) {
		return lookups.workerByDispatch.get(endpoint.slice('dispatch:'.length)) ?? endpoint
	}
	if (endpoint.startsWith('run:')) return lookups.coordinatorByRun.get(endpoint.slice('run:'.length)) ?? endpoint
	return endpoint
}

function dispatchOfEndpoint(endpoint: string): string | null {
	return endpoint.startsWith('dispatch:') ? endpoint.slice('dispatch:'.length) : null
}

/** `worker_done` reports an outcome; an `escalation` carries why the worker stopped. */
const OUTCOME_COLUMN: Readonly<Record<string, string>> = {
	worker_done: 'outcome',
	escalation: 'escalation_reason',
}

/** Endpoints stay raw until `resolveEndpoints`, because resolving them needs the dispatches. */
function readMessages(orcaDir: string): OrcaMessage[] {
	const db = openOrcaDatabaseReadOnly(join(orcaDir, 'orchestration.db'))
	try {
		const selected = rows(
			db,
			`SELECT m.id AS id, m.type AS type, m.created_at AS created_at, m.delivered_at AS delivered_at,
				m.from_handle AS from_handle, m.to_handle AS to_handle, m.thread_id AS thread_id,
				length(m.body) AS chars,
				json_extract(m.payload, '$.dispatchId') AS payload_dispatch,
				json_extract(m.payload, '$.taskId') AS payload_task,
				p.dispatch_id AS provenance_dispatch, p.task_id AS provenance_task,
				json_extract(m.payload, '$.outcome') AS outcome,
				coalesce(json_extract(m.payload, '$.failureKind'), json_extract(m.payload, '$.stopReason')) AS escalation_reason
			FROM messages m
			LEFT JOIN message_dispatch_provenance p ON p.message_id = m.id
			ORDER BY m.sequence`,
		)
		const questionIds = new Set(selected.filter((row) => row.type === 'question').map((row) => str(row.id)))
		const messages: OrcaMessage[] = []
		for (const row of selected) {
			const id = str(row.id)
			const rawType = str(row.type)
			const at = parseOrcaTime(row.created_at)
			if (id === null || rawType === null || at === null) continue
			const from = str(row.from_handle) ?? ''
			const to = str(row.to_handle) ?? ''
			const threadId = str(row.thread_id)
			const shape = questionIds.has(threadId) ? 'answer' : 'plain'
			const outcomeColumn = OUTCOME_COLUMN[rawType]
			messages.push({
				at,
				type: MESSAGE_TYPES[`${rawType}:${shape}`] ?? MESSAGE_TYPES[rawType] ?? rawType,
				fromOrcaSessionId: from === '' ? null : from,
				toOrcaSessionId: to === '' ? null : to,
				taskId: str(row.payload_task) ?? str(row.provenance_task),
				dispatchId:
					str(row.payload_dispatch) ?? str(row.provenance_dispatch) ?? dispatchOfEndpoint(from) ?? dispatchOfEndpoint(to),
				chars: num(row.chars) ?? 0,
				id,
				threadId,
				deliveredAt: parseOrcaTime(row.delivered_at),
				fromKind: endpointKind(from),
				toKind: endpointKind(to),
				outcome: outcomeColumn === undefined ? null : str(row[outcomeColumn]),
			})
		}
		return messages
	} finally {
		db.close()
	}
}

// ---------- Sessions, coverage, automations, worktrees ----------

function readSessionMap(orcaDir: string): OrcaFile['sessionMap'] {
	const db = openOrcaDatabaseReadOnly(join(orcaDir, 'agent-session-domain.db'))
	const map: OrcaFile['sessionMap'] = []
	try {
		const selected = rows(
			db,
			`SELECT session_id, json_extract(record_json, '$.providerHandleChain') AS chain FROM agent_session_records`,
		)
		for (const row of selected) {
			const orcaSessionId = str(row.session_id)
			if (orcaSessionId === null || typeof row.chain !== 'string') continue
			const chain = arr(JSON.parse(row.chain))
			// The tail is the latest adopted handle, matching the adapter.
			for (let index = chain.length - 1; index >= 0; index -= 1) {
				const handle = rec(rec(chain[index]).handle)
				const provider = str(handle.provider)
				const providerSessionId = str(handle.sessionId) ?? str(handle.threadId)
				if (provider !== null && providerSessionId !== null) {
					map.push({ orcaSessionId, provider, providerSessionId })
					break
				}
			}
		}
	} finally {
		db.close()
	}
	return map
}

function readCoverageRows(orcaDir: string): Pick<OrcaCoverage, 'prunedAt' | 'removedWorkSince' | 'removedWorkRows'> {
	const db = openOrcaDatabaseReadOnly(join(orcaDir, 'orchestration.db'))
	try {
		const pruned = rows(db, 'SELECT pruned_at FROM orchestration_maintenance')[0]
		const since = rows(db, 'SELECT recorded_since FROM removed_orchestration_work_coverage')[0]
		const removed = rows(db, 'SELECT count(*) AS n FROM removed_orchestration_work')[0]
		return {
			prunedAt: num(pruned?.pruned_at),
			removedWorkSince: parseOrcaTime(since?.recorded_since),
			removedWorkRows: num(removed?.n) ?? 0,
		}
	} finally {
		db.close()
	}
}

function automationKind(automation: Json): string {
	if (automation.once !== null && automation.once !== undefined) return 'once'
	return str(automation.rrule) === null ? 'other' : 'recurring'
}

export async function readAutomations(linkedRefs: ReadonlySet<string>, call: OrcaCall = orcaJson): Promise<OrcaFile['automations']> {
	const result = await orcaResult(['automations', 'list'], call)
	const automations: OrcaFile['automations'] = []
	const seen = new Set<string>()
	for (const raw of arr(result.automations)) {
		const automation = rec(raw)
		const id = str(automation.id)
		if (id === null) continue
		seen.add(id)
		let runsResult: CliResult | null = null
		try {
			runsResult = await call(['automations', 'runs', '--id', id, '--limit', '100'])
		} catch (error) {
			// No JSON on stdout (for example a crash or a missing binary) leaves this automation's history unavailable.
			// Only the error class is printed, because a process error message can carry command output.
			process.stderr.write(`orca automations runs failed for ${id}: ${error instanceof Error ? error.name : 'unknown error'}\n`)
		}
		const fact: OrcaFile['automations'][number] = {
			id,
			kind: automationKind(automation),
			createdAt: num(automation.createdAt),
			firesAt: num(rec(automation.once).by) ?? num(automation.nextRunAt),
		}
		if (runsResult === null) {
			// Already warned above.
		} else if (runsResult.ok) {
			fact.runs = arr(runsResult.result.runs).flatMap((run) => {
				const at = num(rec(run).scheduledFor)
				return at === null ? [] : [{ at, status: str(rec(run).status) ?? 'unknown' }]
			})
		} else {
			// One failed lookup leaves this automation's history unavailable (no `runs`) instead of stopping the collection.
			process.stderr.write(`orca automations runs failed for ${id}${runsResult.code === null ? '' : ` (${runsResult.code})`}\n`)
		}
		automations.push(fact)
	}
	for (const id of linkedRefs) {
		if (!seen.has(id)) automations.push({ id, kind: 'removed', createdAt: null, firesAt: null })
	}
	return automations
}

async function readWorktrees(sinceMs: number, nowMs: number): Promise<OrcaWorktree[]> {
	const days = Math.max(1, Math.ceil((nowMs - sinceMs) / 86_400_000))
	const result = await orcaResult(['worktree', 'ps', '--since', `${days}d`])
	return arr(result.worktrees).map((raw) => {
		const worktree = rec(raw)
		return {
			repo: str(worktree.repo) ?? 'other',
			worktree: basename(str(worktree.path) ?? ''),
			branch: str(worktree.branch),
			lastActiveAt: num(worktree.lastActivityAt),
			agents: arr(worktree.agents).map((agentRaw) => {
				const agent = rec(agentRaw)
				return {
					agent: str(agent.agentType) ?? 'unknown',
					orcaSessionId: str(agent.orcaSessionId),
					state: str(agent.state) ?? 'unknown',
				}
			}),
		}
	})
}

function oldest(values: readonly (EpochMs | null)[]): EpochMs | null {
	const present = values.filter((value): value is EpochMs => value !== null)
	return present.length === 0 ? null : Math.min(...present)
}

// ---------- Summary ----------

interface Period {
	status: string
	start: EpochMs
	end: EpochMs | null
	startedBy: string
	endedBy: string | null
	endKind: string | null
	questionBefore: EpochMs | null
	questionDuring: boolean
	noteChars: number
}

const MOVE_KINDS = new Set(['made', 'status', 'owner_status'])

/**
 * A `needs_you` period ends at the owner's first reply or at the status move, whichever comes first.
 * The reply ends the wait where it happens, even when the item stays in `needs_you` afterwards.
 */
export function statusPeriods(item: ItemFact): Period[] {
	const periods: Period[] = []
	let current: Period | null = null
	let lastQuestion: EpochMs | null = null
	for (const event of item.events) {
		if (event.kind === 'question') {
			lastQuestion = event.at
			if (current !== null && current.status === 'needs_you') current.questionDuring = true
		}
		if (event.kind === 'owner_reply' && current?.status === 'needs_you' && current.end === null) {
			current.end = event.at
			current.endedBy = event.actor ?? null
			current.endKind = event.kind
		}
		if (event.kind === 'wait_set' && current?.status === 'waiting') current.noteChars = event.chars
		if (!MOVE_KINDS.has(event.kind) || event.to === undefined) continue
		if (current !== null && event.to === current.status) continue
		if (current !== null && current.end === null) {
			current.end = event.at
			current.endedBy = event.actor ?? null
			current.endKind = event.kind
		}
		current = {
			status: event.to,
			start: event.at,
			end: null,
			startedBy: event.actor ?? 'unknown',
			endedBy: null,
			endKind: null,
			questionBefore: lastQuestion,
			questionDuring: false,
			noteChars: 0,
		}
		periods.push(current)
		lastQuestion = null
	}
	return periods
}

/** Length of a period inside `[sinceMs, nowMs]`. An open period ends at `nowMs`. Null when no positive overlap remains. */
export function periodMsInWindow(period: Pick<Period, 'start' | 'end'>, sinceMs: EpochMs, nowMs: EpochMs): number | null {
	const start = Math.max(period.start, sinceMs)
	const end = Math.min(period.end ?? nowMs, nowMs)
	return end > start ? end - start : null
}

const OPEN_WAIT_STATUSES = new Set(['needs_you', 'waiting'])

/**
 * An item belongs to the window when it was created, updated, or had an event inside it. An item
 * still in `needs_you` or `waiting` stays in the window too, because that wait has run since `sinceMs`.
 */
export function itemTouchesWindow(
	item: Pick<RawItem, 'status' | 'createdAt' | 'updatedAt' | 'events'>,
	sinceMs: EpochMs,
): boolean {
	if (OPEN_WAIT_STATUSES.has(item.status)) return true
	return item.createdAt >= sinceMs || item.updatedAt >= sinceMs || item.events.some((event) => event.at >= sinceMs)
}

function percentile(sorted: readonly number[], fraction: number): number | null {
	if (sorted.length === 0) return null
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]
}

function tally<T>(values: Iterable<T>, key: (value: T) => string): Map<string, number> {
	const counts = new Map<string, number>()
	for (const value of values) counts.set(key(value), (counts.get(key(value)) ?? 0) + 1)
	return counts
}

function formatCounts(counts: ReadonlyMap<string, number>): string {
	return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, count]) => `${key}=${count}`).join(' ')
}

const iso = (at: EpochMs | null): string => (at === null ? '-' : new Date(at).toISOString().slice(0, 19).concat('Z'))
const minutes = (ms: number): string => (ms / 60_000).toFixed(1)

/** Every `needs_you` and `waiting` period that overlaps `[sinceMs, nowMs]`, with its clipped length. Ordered by item number. */
export function windowedWaits(
	items: readonly ItemFact[],
	sinceMs: EpochMs,
	nowMs: EpochMs,
): { item: ItemFact; period: Period; ms: number }[] {
	const waits: { item: ItemFact; period: Period; ms: number }[] = []
	for (const item of [...items].sort((a, b) => a.number - b.number)) {
		for (const period of statusPeriods(item)) {
			if (period.status !== 'needs_you' && period.status !== 'waiting') continue
			const ms = periodMsInWindow(period, sinceMs, nowMs)
			if (ms !== null) waits.push({ item, period, ms })
		}
	}
	return waits
}

function printSummary(file: OrcaFile): void {
	const log = (line = ''): void => void process.stdout.write(`${line}\n`)
	log(`items ${file.items.length}  dispatches ${file.dispatches.length}  messages ${file.messages.length}  sessions ${file.sessionMap.length}`)
	log(`items by bot/status: ${formatCounts(tally(file.items, (item) => `${item.bot}/${item.status}`))}`)
	log(`items by project: ${formatCounts(tally(file.items, (item) => item.project))}`)
	log(`item events by kind: ${formatCounts(tally(file.items.flatMap((item) => item.events), (event) => event.kind))}`)

	log()
	log('needs_you and waiting periods (item, status, start, minutes, ended by, question before)')
	const waits: number[] = []
	const needsYou: number[] = []
	for (const { item, period, ms: length } of windowedWaits(file.items, file.since, file.collectedAt)) {
		const open = period.end === null
		const shownStart = Math.max(period.start, file.since)
		;(period.status === 'needs_you' ? needsYou : waits).push(length)
		const lag = period.questionBefore === null ? 'no' : `yes (${((period.start - period.questionBefore) / 1000).toFixed(1)}s before)`
		const extra = period.status === 'needs_you' ? `question ${lag}${period.questionDuring ? ', asked again during' : ''}` : `note ${period.noteChars} chars`
		log(`#${item.number} ${period.status} ${iso(shownStart)} ${minutes(length)}m${open ? '+ (open)' : ''}${period.start < file.since ? ' (clipped to window start)' : ''} by ${period.endedBy ?? '-'}/${period.endKind ?? '-'}; started by ${period.startedBy}; ${extra}`)
	}
	for (const [label, lengths] of [['needs_you', needsYou], ['waiting', waits]] as const) {
		const sorted = [...lengths].sort((a, b) => a - b)
		log(`${label}: ${sorted.length} periods, median ${minutes(percentile(sorted, 0.5) ?? 0)}m, p90 ${minutes(percentile(sorted, 0.9) ?? 0)}m`)
	}

	log()
	log(`dispatches by agent/status: ${formatCounts(tally(file.dispatches, (d) => `${d.agent ?? 'unknown'}/${d.status}`))}`)
	log(`dispatches by worker state: ${formatCounts(tally(file.dispatches, (d) => d.workerState ?? 'none'))}`)
	const created: Record<string, number[]> = {}
	for (const dispatch of file.dispatches) {
		if (dispatch.settledAt === null) continue
		;(created[dispatch.agent ?? 'unknown'] ??= []).push(dispatch.settledAt - dispatch.createdAt)
	}
	for (const [agent, lengths] of Object.entries(created)) {
		const sorted = lengths.sort((a, b) => a - b)
		log(`created->settled ${agent}: n=${sorted.length} median ${minutes(percentile(sorted, 0.5) ?? 0)}m p90 ${minutes(percentile(sorted, 0.9) ?? 0)}m`)
	}
	log(`retries ${file.dispatches.filter((d) => d.retryOf !== null).length}  with failures ${file.dispatches.filter((d) => d.failures > 0).length}  failed ${file.dispatches.filter((d) => d.status === 'failed').length}`)
	log(`messages by type: ${formatCounts(tally(file.messages, (message) => message.type))}`)

	const coverage = file.coverage
	if (coverage !== undefined) {
		log()
		log(`oldest item event ${iso(coverage.oldestItemEventAt)}  dispatch live ${iso(coverage.oldestDispatchLiveAt)}  journal ${iso(coverage.oldestDispatchJournalAt)}  message ${iso(coverage.oldestMessageAt)}`)
		log(`orca pruned at ${iso(coverage.prunedAt)}; removed-work rows ${coverage.removedWorkRows} since ${iso(coverage.removedWorkSince)}; journal dispatches not live ${coverage.journalDispatchesNotLive}`)
	}
	log(`automations ${file.automations.length} (${formatCounts(tally(file.automations, (a) => a.kind))})  worktrees ${file.worktrees?.length ?? 0}`)
}

// ---------- Main ----------

async function main(): Promise<void> {
	const argv = process.argv.slice(2)
	const nowMs = Date.now()
	const since = parseSince(argValue(argv, '--since'), nowMs)
	const orcaDir = resolveOrcaDir()

	const [repos, botNames, worktrees] = await Promise.all([readRepos(), listBots(), readWorktrees(since, nowMs)])
	const hints = await readAgentHints([...botNames.values()], worktrees)
	const rawItems = (await readItems(botNames)).filter((item) => itemTouchesWindow(item, since))

	const allMessages = readMessages(orcaDir)
	const merged = await readDispatches(orcaDir, repos, hints)
	const lookups: EndpointLookups = {
		workerByDispatch: new Map(merged.facts.map((fact) => [fact.id, fact.workerOrcaSessionId])),
		coordinatorByRun: merged.coordinatorByRun,
	}
	const workerDoneAt = new Map<string, EpochMs>()
	for (const message of allMessages) {
		if (message.type === 'worker_done' && message.dispatchId !== null && !workerDoneAt.has(message.dispatchId)) {
			workerDoneAt.set(message.dispatchId, message.at)
		}
		message.fromOrcaSessionId = message.fromOrcaSessionId && resolveEndpoint(message.fromOrcaSessionId, lookups)
		message.toOrcaSessionId = message.toOrcaSessionId && resolveEndpoint(message.toOrcaSessionId, lookups)
	}
	for (const fact of merged.facts) fact.workerDoneAt = workerDoneAt.get(fact.id) ?? null
	const dispatchesById = new Map(merged.facts.map((fact) => [fact.id, fact]))
	const allItems = rawItems.map((raw) => buildItem(raw, dispatchesById, repos))

	const linkedAutomations = new Set(
		rawItems.flatMap((item) => item.links.filter((link) => link.kind === 'automation').map((link) => link.ref)),
	)
	const automations = await readAutomations(linkedAutomations)
	const file: OrcaFile = {
		/** Taken after the reads, so an open wait never starts after this time. */
		collectedAt: Date.now(),
		since,
		items: allItems,
		dispatches: merged.facts.filter((fact) => fact.createdAt >= since || (fact.settledAt ?? nowMs) >= since),
		messages: allMessages.filter((message) => message.at >= since),
		sessionMap: readSessionMap(orcaDir),
		automations,
		worktrees,
		coverage: {
			oldestItemEventAt: oldest(allItems.flatMap((item) => item.events.map((event) => event.at))),
			oldestDispatchLiveAt: merged.oldestLiveAt,
			oldestDispatchJournalAt: merged.oldestJournalAt,
			oldestMessageAt: oldest(allMessages.map((message) => message.at)),
			journalDispatchesNotLive: merged.journalNotLive,
			...readCoverageRows(orcaDir),
		},
	}

	const target = await writeProcessFile('orca.json', file)
	process.stdout.write(`wrote ${target}\n`)
	if (argv.includes('--summary')) printSummary(file)
}

if (isMainModule(import.meta.url)) await main()
