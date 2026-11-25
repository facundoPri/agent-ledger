import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SENTINEL_PRIVATE = 'SENTINEL-PRIVATE'

export interface OrcaFixtureOptions {
	readonly includeCorruptSessionJson?: boolean
}

export interface OrcaFixtureInfo {
	readonly orcaDir: string
	readonly orchestrationDb: string
	readonly sessionDomainDb: string
	readonly botWorkDb: string
	readonly botItemsDb: string
	readonly expected: {
		readonly dispatches: number
		readonly dispatchesJoined: number
		readonly tasks: number
		readonly runs: number
		readonly runsJoined: number
		readonly itemLinks: number
		readonly botWork: number
	}
}

export function createOrcaFixture(
	orcaDir: string,
	options?: OrcaFixtureOptions,
): OrcaFixtureInfo {
	mkdirSync(orcaDir, { recursive: true })

	const orchestrationDb = join(orcaDir, 'orchestration.db')
	const sessionDomainDb = join(orcaDir, 'agent-session-domain.db')
	const botWorkDb = join(orcaDir, 'bot-work.sqlite')
	const botItemsDb = join(orcaDir, 'bot-items.sqlite')

	buildOrchestrationDb(orchestrationDb)
	buildSessionDomainDb(sessionDomainDb, options?.includeCorruptSessionJson ?? false)
	buildBotWorkDb(botWorkDb)
	buildBotItemsDb(botItemsDb)

	return {
		orcaDir,
		orchestrationDb,
		sessionDomainDb,
		botWorkDb,
		botItemsDb,
		expected: {
			dispatches: 3,
			dispatchesJoined: 2,
			tasks: 3,
			runs: 2,
			runsJoined: 1,
			itemLinks: 2,
			botWork: 1,
		},
	}
}

function buildOrchestrationDb(dbPath: string): void {
	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE runs (
				id TEXT PRIMARY KEY,
				objective TEXT NOT NULL,
				coordinator_handle TEXT,
				coordinator_pane_key TEXT,
				coordinator_orca_session_id TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE tasks (
				id TEXT PRIMARY KEY,
				parent_id TEXT,
				run_id TEXT NOT NULL,
				task_title TEXT,
				display_name TEXT,
				spec TEXT NOT NULL,
				status TEXT NOT NULL,
				deps TEXT NOT NULL DEFAULT '[]',
				result TEXT,
				last_error TEXT,
				start_options TEXT,
				reason TEXT,
				created_at TEXT NOT NULL,
				completed_at TEXT
			);

			CREATE TABLE dispatch_contexts (
				id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				assignee_handle TEXT,
				assignee_pane_key TEXT,
				status TEXT NOT NULL,
				failure_count INTEGER NOT NULL DEFAULT 0,
				last_failure TEXT,
				last_error TEXT,
				termination_reason TEXT,
				start_options TEXT,
				reason TEXT,
				retry_of_dispatch_id TEXT,
				creator_dispatch_id TEXT,
				follow_up_of_dispatch_id TEXT,
				origin_ref TEXT,
				assignee_orca_session_id TEXT,
				creator_orca_session_id TEXT,
				depth INTEGER NOT NULL DEFAULT 1,
				created_at TEXT NOT NULL,
				dispatched_at TEXT,
				completed_at TEXT,
				last_heartbeat_at TEXT
			);

			CREATE TABLE messages (
				id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL,
				from_handle TEXT NOT NULL,
				to_handle TEXT NOT NULL,
				subject TEXT NOT NULL,
				body TEXT NOT NULL,
				type TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
		`)

		db.prepare(
			`INSERT INTO runs (id, objective, coordinator_handle, coordinator_pane_key, coordinator_orca_session_id, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'claude_coord_001',
			'2026-11-24 10:00:00',
			'2026-11-24 10:30:00',
		)
		db.prepare(
			`INSERT INTO runs (id, objective, coordinator_handle, coordinator_pane_key, coordinator_orca_session_id, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'run_000000000002',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			null,
			'2026-11-24 11:00:00',
			'2026-11-24 11:05:00',
		)

		const insertTask = db.prepare(
			`INSERT INTO tasks (id, parent_id, run_id, task_title, display_name, spec, status, result, last_error, start_options, reason, created_at, completed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		insertTask.run(
			'task_111111111111',
			null,
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'completed',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'2026-11-24 10:01:00',
			'2026-11-24 10:15:00',
		)
		insertTask.run(
			'task_222222222222',
			'task_111111111111',
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'dispatched',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'2026-11-24 10:16:00',
			null,
		)
		insertTask.run(
			'task_333333333333',
			null,
			'run_000000000002',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'failed',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'2026-11-24 11:01:00',
			'2026-11-24 11:04:00',
		)

		const insertDispatch = db.prepare(
			`INSERT INTO dispatch_contexts (
				id, task_id, run_id, assignee_handle, assignee_pane_key, status,
				failure_count, last_failure, last_error, termination_reason, start_options, reason,
				retry_of_dispatch_id, creator_dispatch_id, follow_up_of_dispatch_id, origin_ref,
				assignee_orca_session_id, creator_orca_session_id, depth,
				created_at, dispatched_at, completed_at, last_heartbeat_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)

		insertDispatch.run(
			'ctx_aaaaaaaaaaaa',
			'task_111111111111',
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'completed',
			0,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			null,
			null,
			null,
			'bot-item:item_001',
			'claude_worker_001',
			'claude_coord_001',
			1,
			'2026-11-24 10:01:05',
			'2026-11-24 10:01:10',
			'2026-11-24 10:15:00',
			'2026-11-24 10:14:55',
		)
		insertDispatch.run(
			'ctx_bbbbbbbbbbbb',
			'task_222222222222',
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'dispatched',
			1,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'ctx_aaaaaaaaaaaa',
			'ctx_aaaaaaaaaaaa',
			'ctx_aaaaaaaaaaaa',
			'bot-item:item_002',
			'orca_session_id:codex_worker_002',
			'claude_coord_001',
			2,
			'2026-11-24 10:16:05',
			'2026-11-24 10:16:10',
			null,
			'2026-11-24 10:20:00',
		)
		insertDispatch.run(
			'ctx_cccccccccccc',
			'task_333333333333',
			'run_000000000002',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'failed',
			2,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			null,
			null,
			null,
			null,
			'unmapped_session_003',
			null,
			1,
			'2026-11-24 11:01:05',
			'2026-11-24 11:01:10',
			'2026-11-24 11:04:00',
			null,
		)

		db.prepare(
			`INSERT INTO messages (id, run_id, from_handle, to_handle, subject, body, type, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'msg_001',
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'worker_done',
			'2026-11-24 10:15:00',
		)
	} finally {
		db.close()
	}
}

function buildSessionDomainDb(dbPath: string, includeCorruptSessionJson: boolean): void {
	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE agent_session_records (
				session_id TEXT PRIMARY KEY,
				record_json TEXT NOT NULL
			);
		`)

		const insert = db.prepare(
			'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)',
		)

		insert.run(
			'claude_coord_001',
			JSON.stringify({
				title: SENTINEL_PRIVATE,
				prompt: SENTINEL_PRIVATE,
				last_error: SENTINEL_PRIVATE,
				providerHandleChain: [
					{
						linkId: 'link_1',
						handle: {
							provider: 'claude',
							sessionId: '11111111-1111-4111-8111-111111111111',
							leafUuid: SENTINEL_PRIVATE,
							cwd: SENTINEL_PRIVATE,
						},
					},
				],
			}),
		)

		insert.run(
			'claude_worker_001',
			JSON.stringify({
				display_name: SENTINEL_PRIVATE,
				start_options: SENTINEL_PRIVATE,
				providerHandleChain: [
					{
						linkId: 'link_old',
						handle: {
							provider: 'claude',
							sessionId: '22222222-2222-4222-8222-222222222220',
						},
					},
					{
						linkId: 'link_latest',
						handle: {
							provider: 'claude',
							sessionId: '22222222-2222-4222-8222-222222222222',
							reason: SENTINEL_PRIVATE,
						},
					},
				],
			}),
		)

		insert.run(
			'codex_worker_002',
			JSON.stringify({
				task_title: SENTINEL_PRIVATE,
				providerHandleChain: [
					{
						linkId: 'link_codex',
						handle: {
							provider: 'codex',
							threadId: '33333333-3333-4333-8333-333333333333',
							nativeId: SENTINEL_PRIVATE,
						},
					},
				],
			}),
		)

		insert.run(
			'unmapped_session_003',
			JSON.stringify({
				body: SENTINEL_PRIVATE,
				providerHandleChain: [
					{
						linkId: 'link_other',
						handle: {
							agent: 'other',
							nativeId: SENTINEL_PRIVATE,
							transport: 'local',
						},
					},
				],
			}),
		)

		if (includeCorruptSessionJson) {
			insert.run('corrupt_session_004', `{${SENTINEL_PRIVATE}`)
		}
	} finally {
		db.close()
	}
}

function buildBotWorkDb(dbPath: string): void {
	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE bot_work (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				source TEXT NOT NULL,
				external_id TEXT NOT NULL,
				generation INTEGER NOT NULL,
				task_id TEXT NOT NULL,
				dispatch_id TEXT NOT NULL,
				host TEXT NOT NULL,
				asked_in_app INTEGER NOT NULL DEFAULT 0,
				current INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL,
				closed_at INTEGER,
				close_reason TEXT
			);
		`)

		db.prepare(
			`INSERT INTO bot_work (id, bot_id, source, external_id, generation, task_id, dispatch_id, host, created_at, closed_at, close_reason)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'bw_0001',
			'bot_alpha',
			'chat',
			SENTINEL_PRIVATE,
			1,
			'task_111111111111',
			'ctx_aaaaaaaaaaaa',
			SENTINEL_PRIVATE,
			1764000000000,
			null,
			SENTINEL_PRIVATE,
		)
	} finally {
		db.close()
	}
}

function buildBotItemsDb(dbPath: string): void {
	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE items (
				uid TEXT PRIMARY KEY,
				number INTEGER NOT NULL UNIQUE,
				owner_bot_id TEXT NOT NULL,
				chat_id TEXT NOT NULL,
				source TEXT NOT NULL,
				title TEXT NOT NULL,
				description TEXT,
				done_means TEXT,
				status TEXT NOT NULL,
				close_note TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);

			CREATE TABLE item_links (
				item_uid TEXT NOT NULL,
				kind TEXT NOT NULL,
				ref TEXT NOT NULL,
				added_event INTEGER NOT NULL,
				PRIMARY KEY (item_uid, kind, ref)
			);

			CREATE TABLE item_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				item_uid TEXT NOT NULL,
				kind TEXT NOT NULL,
				actor TEXT NOT NULL,
				data TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
		`)

		db.prepare(
			`INSERT INTO items (uid, number, owner_bot_id, chat_id, source, title, description, done_means, status, close_note, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'item_001',
			1,
			'bot_alpha',
			'chat_001',
			'chat',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'working',
			SENTINEL_PRIVATE,
			1764000000000,
			1764000100000,
		)

		const insertLink = db.prepare(
			'INSERT INTO item_links (item_uid, kind, ref, added_event) VALUES (?, ?, ?, ?)',
		)
		insertLink.run('item_001', 'dispatch', 'ctx_aaaaaaaaaaaa', 1)
		insertLink.run('item_001', 'pr', 'owner/repo#42', 2)

		db.prepare(
			'INSERT INTO item_events (item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?)',
		).run('item_001', 'note', SENTINEL_PRIVATE, SENTINEL_PRIVATE, 1764000000000)
	} finally {
		db.close()
	}
}

export function updateDispatchStatus(params: {
	readonly orcaDir: string
	readonly dispatchId: string
	readonly status: string
}): void {
	const db = new DatabaseSync(join(params.orcaDir, 'orchestration.db'))
	try {
		db.prepare('UPDATE dispatch_contexts SET status = ? WHERE id = ?').run(
			params.status,
			params.dispatchId,
		)
	} finally {
		db.close()
	}
}

export function deleteDispatch(params: {
	readonly orcaDir: string
	readonly dispatchId: string
}): void {
	const db = new DatabaseSync(join(params.orcaDir, 'orchestration.db'))
	try {
		db.prepare('DELETE FROM dispatch_contexts WHERE id = ?').run(params.dispatchId)
	} finally {
		db.close()
	}
}
