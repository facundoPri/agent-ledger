import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readItemEvents, readLastPruneAt, readMessages } from '../src/adapters/orca-mail.ts'
import { runCli } from '../src/cli.ts'
import { JOURNAL_ENVELOPE_KEYS, JOURNAL_PAYLOAD_KEYS, type OrcaJournalKind } from '../src/domain.ts'
import { appendOrcaJournal, projectItemEvents, projectMessages, readOrcaJournal } from '../src/store.ts'
import { syncOrca } from '../src/sync.ts'
import { SENTINEL_PRIVATE } from './fixtures/make.ts'

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../..')
const MAIL_KINDS: readonly OrcaJournalKind[] = ['item_event', 'message']
const S = SENTINEL_PRIVATE
const NOW = Date.UTC(2026, 10, 25, 12, 0, 0)
const T0 = Date.UTC(2026, 10, 24, 10, 0, 0)

function withDirs(fn: (dirs: { orcaDir: string; ledgerHome: string }) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-mail-test-'))
	const orcaDir = join(root, 'orca')
	mkdirSync(orcaDir, { recursive: true })
	return fn({ orcaDir, ledgerHome: join(root, 'ledger') }).finally(() => rmSync(root, { recursive: true, force: true }))
}

function journalLines(ledgerHome: string): string[] {
	const dir = join(ledgerHome, 'journal')
	return readdirSync(dir)
		.filter((name) => name.endsWith('.ndjson'))
		.flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n'))
		.filter((line) => line.trim().length > 0)
}

function open(orcaDir: string, file: string): DatabaseSync {
	return new DatabaseSync(join(orcaDir, file))
}

function addEvent(orcaDir: string, kind: string, actor: object, data: object, at: number): void {
	const db = open(orcaDir, 'bot-items.sqlite')
	try {
		db.prepare('INSERT INTO item_events (item_uid, kind, actor, data, action, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(
			'uid-1',
			kind,
			JSON.stringify(actor),
			JSON.stringify(data),
			at,
		)
	} finally {
		db.close()
	}
}

function addMessage(
	orcaDir: string,
	row: { id: string; type: string; from: string; to: string; body: string; at: string; thread?: string; payload?: object },
): void {
	const db = open(orcaDir, 'orchestration.db')
	try {
		db.prepare(
			'INSERT INTO messages (id, from_handle, to_handle, subject, body, type, thread_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
		).run(row.id, row.from, row.to, S, row.body, row.type, row.thread ?? null, row.payload ? JSON.stringify(row.payload) : null, row.at)
	} finally {
		db.close()
	}
}

const BOT = { kind: 'bot', botId: 'b1', chatId: 'c1' }
const OWNER = { kind: 'owner' }

/** Schema columns match the live Orca databases that matter here. Every text value holds the sentinel. */
function buildFixture(orcaDir: string): void {
	const items = open(orcaDir, 'bot-items.sqlite')
	items.exec(`CREATE TABLE item_events (
		id INTEGER PRIMARY KEY AUTOINCREMENT, item_uid TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
		data TEXT NOT NULL, mail TEXT, action INTEGER NOT NULL, created_at INTEGER NOT NULL)`)
	items.close()
	const orchestration = open(orcaDir, 'orchestration.db')
	orchestration.exec(`CREATE TABLE messages (
		id TEXT NOT NULL, run_id TEXT NOT NULL DEFAULT 'run_legacy_local', from_handle TEXT NOT NULL, to_handle TEXT NOT NULL,
		subject TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT 'status', thread_id TEXT, payload TEXT,
		sequence INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, delivered_at TEXT);
		CREATE TABLE message_dispatch_provenance (message_id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL, task_id TEXT NOT NULL);
		CREATE TABLE orchestration_maintenance (id INTEGER PRIMARY KEY CHECK(id = 1), pruned_at INTEGER);
		INSERT INTO orchestration_maintenance VALUES (1, ${NOW - 1000});`)
	orchestration.close()

	addEvent(orcaDir, 'made', BOT, { title: `${S}-title`, status: 'planned', doneMeans: 'done!', description: 'abc', links: [] }, T0)
	addEvent(orcaDir, 'status', BOT, { from: 'planned', to: 'working', note: S, actsFor: 'x' }, T0 + 1000)
	addEvent(orcaDir, 'commented', BOT, { text: S, ask: { question: 'why?' }, answerable: true }, T0 + 2000)
	addEvent(orcaDir, 'status', OWNER, { from: 'needs_you', to: 'working', cause: 'answer' }, T0 + 3000)
	addEvent(orcaDir, 'commented', OWNER, { text: `${S} reply`, answers: 'e3', requestId: 'r' }, T0 + 4000)
	addEvent(orcaDir, 'linked', BOT, { links: ['dispatch:ctx_1', 'pr:repo#7', 'file:/Users/someone/private.txt', 'url:https://example.com/x'] }, T0 + 5000)
	addEvent(orcaDir, 'edited', BOT, { fields: { title: { from: S, to: 'new title' }, description: { from: S, to: 'xy' } } }, T0 + 6000)
	addEvent(orcaDir, 'commented', BOT, { text: 'hello' }, T0 + 7000)

	addMessage(orcaDir, { id: 'm1', type: 'question', from: 'orca_session_id:w1', to: 'orca_session_id:c1', body: `${S} ask`, at: '2026-11-24 10:00:00' })
	addMessage(orcaDir, { id: 'm2', type: 'status', from: 'orca_session_id:c1', to: 'orca_session_id:w1', body: `${S} reply`, at: '2026-11-24 10:01:00', thread: 'm1' })
	addMessage(orcaDir, { id: 'm3', type: 'worker_done', from: 'dispatch:ctx_1', to: 'run:run_1', body: S, at: '2026-11-24 10:02:00', payload: { outcome: 'succeeded', taskId: 'task_1' } })
	addMessage(orcaDir, { id: 'm4', type: 'escalation', from: 'orca_session_id:w1', to: 'orca_session_id:c1', body: S, at: '2026-11-24 10:03:00', payload: { stopReason: 'background-wait', dispatchId: 'ctx_9' } })
	const db = open(orcaDir, 'orchestration.db')
	db.prepare("UPDATE messages SET delivered_at = '2026-11-24 10:00:05' WHERE id = 'm1'").run()
	db.prepare("INSERT INTO message_dispatch_provenance VALUES ('m2', 'ctx_2', 'task_2')").run()
	db.close()
}

test('item events map to the lifted kinds, with text measured in SQL and never read', () =>
	withDirs(async ({ orcaDir }) => {
		buildFixture(orcaDir)
		const events = readItemEvents(orcaDir)
		const summary = events.map((e) => [e.id, e.event_kind, e.from, e.to, e.actor, e.chars, e.answers, e.cause, e.ref])
		assert.deepEqual(summary, [
			['e1', 'made', null, 'planned', 'bot', S.length + 6 + 5 + 3, null, null, null],
			['e2', 'status', 'planned', 'working', 'bot', 0, null, null, null],
			['e2:wait', 'wait_set', null, 'working', 'bot', S.length, null, null, null],
			['e3', 'question', null, null, 'bot', S.length + 'why?'.length, null, null, null],
			['e4', 'owner_status', 'needs_you', 'working', 'owner', 0, null, 'answer', null],
			['e5', 'owner_reply', null, null, 'owner', S.length + 6, 'e3', null, null],
			['e6', 'linked', null, null, 'bot', 0, null, null, 'dispatch:ctx_1'],
			['e6:1', 'linked', null, null, 'bot', 0, null, null, 'pr:repo#7'],
			['e7', 'other', null, null, 'bot', 'new title'.length + 2, null, null, null],
			['e8', 'bot_note', null, null, 'bot', 5, null, null, null],
		])
		assert.ok(!JSON.stringify(events).includes(S), 'no text value survives the adapter')
		assert.ok(!JSON.stringify(events).includes('private.txt'), 'file links are dropped')
	}))

test('messages map type, endpoints, outcome, and body length, and never carry the body', () =>
	withDirs(async ({ orcaDir }) => {
		buildFixture(orcaDir)
		const messages = readMessages(orcaDir)
		assert.deepEqual(
			messages.map((m) => [m.id, m.message_type, m.from_kind, m.to_kind, m.chars, m.task_id, m.dispatch_id, m.outcome, m.delivered_at !== null]),
			[
				['m1', 'ask', 'session', 'session', S.length + 4, null, null, null, true],
				['m2', 'status', 'session', 'session', S.length + 6, 'task_2', 'ctx_2', null, false],
				['m3', 'worker_done', 'dispatch', 'run', S.length, 'task_1', 'ctx_1', 'succeeded', false],
				['m4', 'escalation', 'session', 'session', S.length, null, 'ctx_9', 'background-wait', false],
			],
		)
		assert.equal(messages[0]!.at, Date.UTC(2026, 10, 24, 10, 0, 0))
		assert.ok(!JSON.stringify(messages).includes(S))
		assert.equal(readLastPruneAt(orcaDir), NOW - 1000)
	}))

test('journal lines hold only allowlisted keys, and no sentinel text or text-bearing key appears', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		buildFixture(orcaDir)
		const result = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW })
		assert.deepEqual(result.mail, { itemEvents: 10, messages: 4 })
		assert.ok(!JSON.stringify(result).includes(S))

		const lines = journalLines(ledgerHome)
		assert.equal(lines.length, 14)
		for (const line of lines) {
			assert.ok(!line.includes(S), 'sentinel leaked into a journal line')
			assert.ok(!/"(body|question|reply|ask|text|title|note|subject)"\s*:/.test(line), 'text-bearing key in journal line')
			const parsed = JSON.parse(line) as Record<string, unknown>
			const kind = parsed.kind as OrcaJournalKind
			assert.ok(MAIL_KINDS.includes(kind))
			const allowed = new Set<string>([...JOURNAL_ENVELOPE_KEYS, ...JOURNAL_PAYLOAD_KEYS[kind]])
			assert.deepEqual(Object.keys(parsed).filter((key) => !allowed.has(key)), [])
			assert.deepEqual([...allowed].filter((key) => !(key in parsed)), [], 'every allowlisted key is written')
		}

		const journal = await readOrcaJournal({ ledgerHome })
		assert.equal(journal.parseErrors.length, 0)
		const events = projectItemEvents(journal.entries)
		const messages = projectMessages(journal.entries)
		assert.equal(events.length, 10)
		assert.equal(events.find((e) => e.id === 'e5')?.answers, 'e3')
		assert.equal(messages.find((m) => m.id === 'm3')?.outcome, 'succeeded')
		assert.equal(messages.find((m) => m.id === 'm1')?.type, 'ask')
		assert.equal(messages.find((m) => m.id === 'm2')?.type, 'reply', 'reply is derived from the journaled ask')
	}))

test('a second snapshot appends nothing, one new event appends one line, and deleted rows stay', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		buildFixture(orcaDir)
		const first = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW })
		assert.equal(first.appended, 14)
		const second = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW + 60_000 })
		assert.equal(second.appended, 0)

		addEvent(orcaDir, 'commented', BOT, { text: 'one more' }, T0 + 8000)
		const third = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW + 120_000 })
		assert.equal(third.appended, 1)

		const items = open(orcaDir, 'bot-items.sqlite')
		items.exec('DELETE FROM item_events')
		items.close()
		const orchestration = open(orcaDir, 'orchestration.db')
		orchestration.exec('DELETE FROM messages')
		orchestration.close()
		const fourth = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW + 180_000 })
		assert.equal(fourth.appended, 0)
		assert.equal(fourth.mail.itemEvents + fourth.mail.messages, 0)

		const journal = await readOrcaJournal({ ledgerHome })
		assert.equal(projectItemEvents(journal.entries).length, 11)
		assert.equal(projectMessages(journal.entries).length, 4)
	}))

test('a message delivered after the first snapshot appends one revised line and projects the latest', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		buildFixture(orcaDir)
		await syncOrca({ orcaDir, ledgerHome, nowMs: NOW })
		const db = open(orcaDir, 'orchestration.db')
		db.prepare("UPDATE messages SET delivered_at = '2026-11-24 10:01:30' WHERE id = 'm2'").run()
		db.close()
		const next = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW + 60_000 })
		assert.equal(next.appended, 1)
		const journal = await readOrcaJournal({ ledgerHome })
		const m2 = projectMessages(journal.entries).find((m) => m.id === 'm2')
		assert.equal(m2?.deliveredAt, Date.UTC(2026, 10, 24, 10, 1, 30))
	}))

test('object-valued fields and unknown endpoints never reach the journal', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		buildFixture(orcaDir)
		addEvent(orcaDir, 'status', OWNER, { from: { x: S }, to: [S], cause: { detail: S }, note: { text: S } }, T0 + 9000)
		addEvent(orcaDir, 'commented', OWNER, { text: 'r', answers: { id: S } }, T0 + 9500)
		addMessage(orcaDir, { id: 'm5', type: 'worker_done', from: `weird-${S}`, to: `other-${S}`, body: 'b', at: '2026-11-24 10:04:00', payload: { outcome: { summary: S }, taskId: { t: S }, dispatchId: [S] } })
		const result = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW })
		assert.ok(!JSON.stringify(result).includes(S))
		assert.ok(journalLines(ledgerHome).every((line) => !line.includes(S)), 'sentinel reached the journal')
		const m5 = projectMessages((await readOrcaJournal({ ledgerHome })).entries).find((m) => m.id === 'm5')
		assert.deepEqual([m5?.from, m5?.to, m5?.fromKind, m5?.outcome, m5?.taskId, m5?.dispatchId], [null, null, 'other', null, null, null])
		assert.equal(projectItemEvents((await readOrcaJournal({ ledgerHome })).entries).filter((e) => e.kind === 'wait_set').length, 1)
	}))

test('a mail schema change is reported as a parse error and does not stop dispatch journaling', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		buildFixture(orcaDir)
		const items = open(orcaDir, 'bot-items.sqlite')
		items.exec('ALTER TABLE item_events RENAME COLUMN created_at TO made_at')
		items.close()
		const result = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW })
		assert.deepEqual(result.mail, { itemEvents: 0, messages: 4 })
		assert.deepEqual(result.parseErrors.map((e) => e.file), ['bot-items.sqlite'])
		assert.equal(result.stats.parseErrors, 1)
	}))

test('a pruned provenance row keeps the ids an earlier snapshot journaled', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		buildFixture(orcaDir)
		await syncOrca({ orcaDir, ledgerHome, nowMs: NOW })
		const db = open(orcaDir, 'orchestration.db')
		db.exec('DELETE FROM message_dispatch_provenance')
		db.close()
		const next = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW + 60_000 })
		assert.equal(next.appended, 1, 'the degraded read is journaled as a new line')
		const m2 = projectMessages((await readOrcaJournal({ ledgerHome })).entries).find((m) => m.id === 'm2')
		assert.deepEqual([m2?.taskId, m2?.dispatchId], ['task_2', 'ctx_2'])
	}))

test('malformed JSON columns and missing optional columns do not fail the snapshot', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		const items = open(orcaDir, 'bot-items.sqlite')
		items.exec(`CREATE TABLE item_events (id INTEGER PRIMARY KEY AUTOINCREMENT, item_uid TEXT NOT NULL, kind TEXT NOT NULL,
			actor TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
			INSERT INTO item_events (item_uid, kind, actor, data, created_at) VALUES ('u', 'note', '${S}', '${S}', ${T0});`)
		items.close()
		const orchestration = open(orcaDir, 'orchestration.db')
		orchestration.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, run_id TEXT, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL,
			subject TEXT, body TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL);
			INSERT INTO messages VALUES ('m', 'r', 'term_a', 'orca:inbox', '${S}', '${S}', 'status', '2026-11-24 10:00:00');`)
		orchestration.close()
		const result = await syncOrca({ orcaDir, ledgerHome, nowMs: NOW })
		assert.deepEqual(result.mail, { itemEvents: 1, messages: 1 })
		const [event] = projectItemEvents((await readOrcaJournal({ ledgerHome })).entries)
		assert.deepEqual([event?.kind, event?.actor, event?.chars], ['other', 'unknown', 0])
		assert.ok(journalLines(ledgerHome).every((line) => !line.includes(S)))
	}))

test('two processes writing the same snapshot append each record once', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		buildFixture(orcaDir)
		// Each child loads its modules, prints READY, and waits for the go file, so both sync at once.
		const goFile = join(orcaDir, 'go')
		const script = `import { existsSync } from 'node:fs';
			import { syncOrca } from ${JSON.stringify(join(REPO_ROOT, 'src/sync.ts'))};
			process.stdout.write('READY\\n');
			while (!existsSync(process.argv[3])) await new Promise((r) => setTimeout(r, 5));
			const r = await syncOrca({ orcaDir: process.argv[1], ledgerHome: process.argv[2], nowMs: ${NOW} });
			process.stdout.write(String(r.appended))`
		const children: ChildProcess[] = []
		let ready = 0
		let onReady = () => {}
		let onEarlyExit: (message: string) => void = () => {}
		const barrier = new Promise<void>((resolveReady, rejectReady) => {
			onReady = () => {
				ready += 1
				if (ready === 2) resolveReady()
			}
			onEarlyExit = (message) => rejectReady(new Error(message))
		})
		const run = () =>
			new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
				const child = spawn(process.execPath, ['--input-type=module', '-e', script, orcaDir, ledgerHome, goFile])
				children.push(child)
				let stdout = ''
				let stderr = ''
				let announced = false
				child.stdout.on('data', (chunk) => {
					stdout += String(chunk)
					if (!announced && stdout.includes('READY')) {
						announced = true
						onReady()
					}
				})
				child.stderr.on('data', (chunk) => (stderr += String(chunk)))
				child.on('error', (error) => onEarlyExit(error.message))
				child.on('close', (status) => {
					if (!announced) onEarlyExit(`child exited before READY (status ${String(status)}): ${stderr}`)
					done({ status, stdout: stdout.replace('READY\n', ''), stderr })
				})
			})
		const both = Promise.all([run(), run()])
		try {
			await barrier
		} catch (error) {
			for (const child of children) child.kill()
			throw error
		}
		writeFileSync(goFile, '')
		const [a, b] = await both
		assert.equal(a.status, 0, a.stderr)
		assert.equal(b.status, 0, b.stderr)
		assert.equal(Number(a.stdout) + Number(b.stdout), 14)
		await appendOrcaJournal([], { ledgerHome })
		assert.equal(journalLines(ledgerHome).length, 14)
	}))

test('doctor reports the oldest item event, the oldest message, and the last prune', () =>
	withDirs(async ({ orcaDir, ledgerHome }) => {
		buildFixture(orcaDir)
		await syncOrca({ orcaDir, ledgerHome, nowMs: NOW })
		const out: string[] = []
		const claudeDir = join(orcaDir, 'no-claude')
		mkdirSync(claudeDir)
		await runCli(['doctor', '--json'], { stdout: (l) => out.push(l), stderr: (l) => out.push(l) }, {
			orcaDir,
			ledgerHome,
			claudeDir,
			nowMs: NOW,
		})
		const view = JSON.parse(out.join('\n')) as { orcaMail: Record<string, number> }
		assert.deepEqual(view.orcaMail, {
			itemEvents: 10,
			messages: 4,
			oldestItemEventAt: T0,
			oldestMessageAt: Date.UTC(2026, 10, 24, 10, 0, 0),
			lastPrunedAt: NOW - 1000,
		})
		assert.ok(!out.join('\n').includes(S))
	}))
