import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openOrcaDatabaseReadOnly, readOrcaSnapshot } from '../src/adapters/orca.ts'
import { readOrcaFullSnapshot } from '../src/adapters/orca-mail.ts'
import { runCli } from '../src/cli.ts'
import {
	JOURNAL_ENVELOPE_KEYS,
	JOURNAL_PAYLOAD_KEYS,
	PROVIDER_SESSION_KEYS,
	type OrcaJournalKind,
} from '../src/domain.ts'
import {
	appendOrcaJournal,
	appendOrcaJournalFromSnapshot,
	projectDispatches,
	readOrcaJournal,
} from '../src/store.ts'
import { syncOrca } from '../src/sync.ts'
import {
	createOrcaFixture,
	deleteDispatch,
	SENTINEL_PRIVATE,
	updateDispatchStatus,
} from './fixtures/make.ts'

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../..')
const CLI_PATH = join(REPO_ROOT, 'src/cli.ts')

const FORBIDDEN_PATTERN =
	/task_title|display_name|spec|result|body|subject|last_failure|last_error|termination_reason|start_options|reason/

function withTempDirs(fn: (dirs: { orcaDir: string; ledgerHome: string }) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-orca-test-'))
	const orcaDir = join(root, 'orca')
	const ledgerHome = join(root, 'ledger-home')
	return fn({ orcaDir, ledgerHome }).finally(() => {
		rmSync(root, { recursive: true, force: true })
	})
}

function readRawJournalLines(ledgerHome: string): string[] {
	const journalDir = join(ledgerHome, 'journal')
	const files = readdirSync(journalDir)
		.filter((name) => name.endsWith('.ndjson'))
		.sort()
	const lines: string[] = []
	for (const file of files) {
		const raw = readFileSync(join(journalDir, file), 'utf8')
		for (const line of raw.split('\n')) {
			if (line.trim().length > 0) lines.push(line)
		}
	}
	return lines
}

test('unchanged fixture appends nothing on second snapshot', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		const fixture = createOrcaFixture(orcaDir)
		const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0)

		const first = await syncOrca({ orcaDir, ledgerHome, nowMs })
		assert.equal(first.journalFile, 'orca-2026-11.ndjson')
		assert.equal(first.stats.dispatches, fixture.expected.dispatches)
		assert.equal(first.stats.dispatchesJoined, fixture.expected.dispatchesJoined)
		assert.equal(first.stats.tasks, fixture.expected.tasks)
		assert.equal(first.stats.runs, fixture.expected.runs)
		assert.equal(first.stats.runsJoined, fixture.expected.runsJoined)
		assert.equal(first.stats.itemLinks, fixture.expected.itemLinks)
		assert.equal(first.stats.botWork, fixture.expected.botWork)
		assert.equal(first.appended, first.totalSeen)
		assert.equal(first.unchanged, 0)

		const second = await syncOrca({ orcaDir, ledgerHome, nowMs: nowMs + 60_000 })
		assert.equal(second.appended, 0)
		assert.equal(second.unchanged, first.totalSeen)
		assert.equal(readRawJournalLines(ledgerHome).length, first.appended)
	})
})

test('changing one dispatch status appends exactly one line and supports A -> B -> A transitions', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const t1 = Date.UTC(2026, 10, 25, 12, 0, 0)
		const t2 = Date.UTC(2026, 10, 25, 12, 5, 0)
		const t3 = Date.UTC(2026, 10, 25, 12, 10, 0)

		const first = await syncOrca({ orcaDir, ledgerHome, nowMs: t1 })
		updateDispatchStatus({ orcaDir, dispatchId: 'ctx_bbbbbbbbbbbb', status: 'completed' })

		const second = await syncOrca({ orcaDir, ledgerHome, nowMs: t2 })
		assert.equal(second.appended, 1)
		assert.equal(readRawJournalLines(ledgerHome).length, first.appended + 1)

		const journal = await readOrcaJournal({ ledgerHome })
		assert.equal(journal.parseErrors.length, 0)

		const dispatches = projectDispatches(journal.entries)
		const updated = dispatches.find((d) => d.id === 'ctx_bbbbbbbbbbbb')
		assert.ok(updated)
		assert.equal(updated.status, 'completed')
		assert.equal(updated.worker, '33333333-3333-4333-8333-333333333333')
		assert.equal(updated.coordinator, '11111111-1111-4111-8111-111111111111')
		assert.equal(updated.join, 'exact')
		assert.equal(updated.firstSeen, t1)
		assert.equal(updated.lastSeen, t2)

		updateDispatchStatus({ orcaDir, dispatchId: 'ctx_bbbbbbbbbbbb', status: 'dispatched' })
		const third = await syncOrca({ orcaDir, ledgerHome, nowMs: t3 })
		assert.equal(third.appended, 1, 'returning to prior status A appends one new observation')

		const fourth = await syncOrca({ orcaDir, ledgerHome, nowMs: t3 + 1_000 })
		assert.equal(fourth.appended, 0, 'repeating returned status A appends nothing')

		const roundTripDispatches = projectDispatches((await readOrcaJournal({ ledgerHome })).entries)
		const reverted = roundTripDispatches.find((d) => d.id === 'ctx_bbbbbbbbbbbb')
		assert.ok(reverted)
		assert.equal(reverted.status, 'dispatched')
		assert.equal(reverted.firstSeen, t1)
		assert.equal(reverted.lastSeen, t3)
	})
})

test('projectDispatches keeps coordinator null when run has no coordinator even if creator_session resolves', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const db = new DatabaseSync(join(orcaDir, 'orchestration.db'))
		try {
			db.prepare('UPDATE dispatch_contexts SET creator_orca_session_id = ? WHERE id = ?').run(
				'claude_coord_001',
				'ctx_cccccccccccc',
			)
		} finally {
			db.close()
		}

		await syncOrca({ orcaDir, ledgerHome })
		const journal = await readOrcaJournal({ ledgerHome })
		const rawEntry = journal.entries.find(
			(e) => e.kind === 'dispatch' && e.id === 'ctx_cccccccccccc',
		)
		assert.ok(rawEntry && rawEntry.kind === 'dispatch')
		assert.ok(rawEntry.creator_session !== null)
		assert.equal(rawEntry.coordinator_session, null)

		const projected = projectDispatches(journal.entries).find((d) => d.id === 'ctx_cccccccccccc')
		assert.ok(projected)
		assert.equal(projected.coordinator, null)
	})
})

test('a dispatch deleted from the fixture remains in the journal', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const t1 = Date.UTC(2026, 10, 25, 12, 0, 0)
		const t2 = Date.UTC(2026, 10, 25, 12, 10, 0)

		await syncOrca({ orcaDir, ledgerHome, nowMs: t1 })
		deleteDispatch({ orcaDir, dispatchId: 'ctx_aaaaaaaaaaaa' })

		const afterDelete = await syncOrca({ orcaDir, ledgerHome, nowMs: t2 })
		assert.equal(afterDelete.stats.dispatches, 2)
		assert.equal(afterDelete.appended, 0)

		const journal = await readOrcaJournal({ ledgerHome })
		const dispatches = projectDispatches(journal.entries)
		assert.equal(dispatches.length, 3)
		assert.ok(dispatches.some((d) => d.id === 'ctx_aaaaaaaaaaaa'))
	})
})

test('every key in every journal line belongs to the strict allowlist and SENTINEL-PRIVATE never leaks', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir, { includeCorruptSessionJson: true })
		const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0)

		const result = await syncOrca({ orcaDir, ledgerHome, nowMs })
		assert.equal(result.parseErrors.length, 1)
		assert.deepEqual(Object.keys(result.parseErrors[0]!).sort(), ['errorName', 'file', 'line'])
		assert.equal(result.parseErrors[0]!.file, 'agent-session-domain.db')
		assert.equal(result.parseErrors[0]!.errorName, 'SyntaxError')
		assert.ok(!JSON.stringify(result).includes(SENTINEL_PRIVATE))

		const journalDir = join(ledgerHome, 'journal')
		const journalPath = join(journalDir, result.journalFile)
		assert.equal(statSync(journalDir).mode & 0o777, 0o700, 'journal directory uses owner-only permissions')
		assert.equal(statSync(journalPath).mode & 0o777, 0o600, 'journal file uses owner-only permissions')

		const lines = readRawJournalLines(ledgerHome)
		assert.ok(lines.length > 0)

		const allowedSessionKeys = new Set<string>(PROVIDER_SESSION_KEYS)

		for (const line of lines) {
			assert.ok(!line.includes(SENTINEL_PRIVATE), 'sentinel leaked into journal line')
			assert.equal(FORBIDDEN_PATTERN.test(line), false, 'forbidden field name appeared in journal line')

			const parsed = JSON.parse(line) as Record<string, unknown>
			const kind = parsed.kind as OrcaJournalKind
			assert.ok(Object.hasOwn(JOURNAL_PAYLOAD_KEYS, kind), `unexpected journal kind: ${String(kind)}`)

			const allowedKeys = new Set<string>([
				...JOURNAL_ENVELOPE_KEYS,
				...JOURNAL_PAYLOAD_KEYS[kind],
			])
			for (const key of Object.keys(parsed)) {
				assert.ok(allowedKeys.has(key), `unexpected key "${key}" in ${kind} journal line`)
			}

			for (const sessionField of ['worker_session', 'creator_session', 'coordinator_session']) {
				const sessionVal = parsed[sessionField]
				if (sessionVal !== null && sessionVal !== undefined) {
					assert.equal(typeof sessionVal, 'object')
					for (const nestedKey of Object.keys(sessionVal as Record<string, unknown>)) {
						assert.ok(
							allowedSessionKeys.has(nestedKey),
							`unexpected nested key "${nestedKey}" in ${sessionField}`,
						)
					}
				}
			}
		}

		appendFileSync(
			journalPath,
			`{${SENTINEL_PRIVATE}\n{"kind":"constructor","id":"x","hash":"h","observed_at":1}\n`,
			'utf8',
		)
		const readBack = await readOrcaJournal({ ledgerHome })
		assert.equal(readBack.parseErrors.length, 2, 'corrupt JSON and prototype kind each record one error')
		assert.equal(readBack.parseErrors[0]!.errorName, 'SyntaxError')
		assert.equal(readBack.parseErrors[1]!.errorName, 'InvalidJournalEntryError')
		assert.ok(!JSON.stringify(readBack).includes(SENTINEL_PRIVATE))
	})
})

test('item_link IDs stay distinct when components contain colons and torn journal tail gets a separator newline', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const db = new DatabaseSync(join(orcaDir, 'bot-items.sqlite'))
		try {
			const insert = db.prepare(
				'INSERT INTO item_links (item_uid, kind, ref, added_event) VALUES (?, ?, ?, ?)',
			)
			insert.run('a:b', 'url', 'c', 10)
			insert.run('a', 'url', 'b:c', 11)
		} finally {
			db.close()
		}

		const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0)
		const first = await syncOrca({ orcaDir, ledgerHome, nowMs })
		assert.equal(first.stats.itemLinks, 4, 'colon-containing tuples must not collide')

		const journalPath = join(ledgerHome, 'journal', first.journalFile)
		appendFileSync(journalPath, '{"truncated":true', 'utf8')

		updateDispatchStatus({ orcaDir, dispatchId: 'ctx_bbbbbbbbbbbb', status: 'completed' })
		const second = await syncOrca({ orcaDir, ledgerHome, nowMs: nowMs + 1_000 })
		assert.equal(second.appended, 1)

		const readBack = await readOrcaJournal({ ledgerHome })
		assert.equal(readBack.parseErrors.length, 1, 'only the torn line fails to parse')
		const updated = projectDispatches(readBack.entries).find((d) => d.id === 'ctx_bbbbbbbbbbbb')
		assert.equal(updated?.status, 'completed')
	})
})

test('concurrent in-process and cross-process writers produce zero duplicate lines and order snapshots under the lock', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0)
		const snapshot = readOrcaFullSnapshot({ orcaDir })

		const inProcessResults = await Promise.all([
			appendOrcaJournal(snapshot.records, { ledgerHome, nowMs }),
			appendOrcaJournal(snapshot.records, { ledgerHome, nowMs }),
			appendOrcaJournal(snapshot.records, { ledgerHome, nowMs }),
		])

		const totalInProcessAppended = inProcessResults.reduce((sum, r) => sum + r.appended, 0)
		assert.equal(totalInProcessAppended, snapshot.records.length)
		assert.equal(readRawJournalLines(ledgerHome).length, snapshot.records.length)

		const orderedHome = `${ledgerHome}-ordered`
		let releaseFirstHolder!: () => void
		const firstEntered = new Promise<void>((resolveEnter) => {
			void appendOrcaJournalFromSnapshot(
				async () => {
					resolveEnter()
					await new Promise<void>((resolveHold) => {
						releaseFirstHolder = resolveHold
					})
					updateDispatchStatus({ orcaDir, dispatchId: 'ctx_bbbbbbbbbbbb', status: 'completed' })
					return readOrcaFullSnapshot({ orcaDir })
				},
				{ ledgerHome: orderedHome, nowMs },
			)
		})
		await firstEntered
		const secondSyncPromise = syncOrca({ orcaDir, ledgerHome: orderedHome, nowMs: nowMs + 1_000 })
		releaseFirstHolder()
		const secondRes = await secondSyncPromise
		assert.equal(secondRes.appended, 0, 'second sync takes its snapshot after first releases lock')
		const orderedDispatches = projectDispatches((await readOrcaJournal({ ledgerHome: orderedHome })).entries)
		assert.equal(
			orderedDispatches.find((d) => d.id === 'ctx_bbbbbbbbbbbb')?.status,
			'completed',
		)
		rmSync(orderedHome, { recursive: true, force: true })

		const ledgerHomeProc = `${ledgerHome}-proc`
		const runSubprocess = () =>
			new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
				const child = spawn(process.execPath, [CLI_PATH, 'sync', '--orca', '--json'], {
					env: {
						...process.env,
						AGENT_LEDGER_HOME: ledgerHomeProc,
						AGENT_LEDGER_ORCA_DIR: orcaDir,
					},
					stdio: ['ignore', 'pipe', 'pipe'],
				})
				let stdout = ''
				let stderr = ''
				child.stdout.on('data', (chunk: Buffer) => {
					stdout += chunk.toString('utf8')
				})
				child.stderr.on('data', (chunk: Buffer) => {
					stderr += chunk.toString('utf8')
				})
				child.on('error', rejectRun)
				child.on('close', (code) => resolveRun({ code: code ?? -1, stdout, stderr }))
			})

		const [procA, procB] = await Promise.all([runSubprocess(), runSubprocess()])
		assert.equal(procA.code, 0, procA.stderr)
		assert.equal(procB.code, 0, procB.stderr)

		const resA = JSON.parse(procA.stdout) as { appended: number; totalSeen: number }
		const resB = JSON.parse(procB.stdout) as { appended: number; totalSeen: number }
		assert.equal(resA.appended + resB.appended, snapshot.records.length)
		assert.equal(readRawJournalLines(ledgerHomeProc).length, snapshot.records.length)

		rmSync(ledgerHomeProc, { recursive: true, force: true })
	})
})

function getExitedPid(): number {
	const child = spawnSync(process.execPath, ['-e', ''])
	assert.equal(child.status, 0)
	assert.ok(typeof child.pid === 'number' && child.pid > 0)
	assert.throws(
		() => process.kill(child.pid!, 0),
		(error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
	)
	return child.pid
}

test('reclaims dead-PID stale lock, keeps live-PID lock exclusive, and deduplicates consecutive duplicate lines on read', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0)
		const first = await syncOrca({ orcaDir, ledgerHome, nowMs })

		const journalDir = join(ledgerHome, 'journal')
		const lockPath = join(journalDir, '.orca.lock')
		const staleDate = new Date(Date.now() - 60_000)

		writeFileSync(lockPath, `${process.pid}:0:live`, 'utf8')
		utimesSync(lockPath, staleDate, staleDate)
		await assert.rejects(
			() =>
				syncOrca({
					orcaDir,
					ledgerHome,
					nowMs: nowMs + 500,
					lockTimeoutMs: 120,
					staleLockMs: 50,
				}),
			(error: unknown) => error instanceof Error && error.name === 'JournalLockTimeoutError',
			'live-PID lock must not be reclaimed based on age alone',
		)

		const deadMainPid = getExitedPid()
		const deadReclaimPid = getExitedPid()
		const deadToken = `${deadMainPid}:0:dead`
		writeFileSync(lockPath, deadToken, 'utf8')
		utimesSync(lockPath, staleDate, staleDate)
		const deadIno = statSync(lockPath).ino
		const deadHash = createHash('sha256').update(deadToken).digest('hex').slice(0, 12)
		const liveReclaimPath = join(journalDir, `.orca.lock.reclaim.${deadIno}-${deadHash}.0`)
		writeFileSync(liveReclaimPath, `${process.pid}:0:reclaimer`, 'utf8')
		utimesSync(liveReclaimPath, staleDate, staleDate)

		await assert.rejects(
			() =>
				syncOrca({
					orcaDir,
					ledgerHome,
					nowMs: nowMs + 750,
					lockTimeoutMs: 120,
					staleLockMs: 50,
				}),
			(error: unknown) => error instanceof Error && error.name === 'JournalLockTimeoutError',
			'live-PID reclaim lock blocks concurrent stale reclamation',
		)

		writeFileSync(liveReclaimPath, `${deadReclaimPid}:0:dead-reclaimer`, 'utf8')
		utimesSync(liveReclaimPath, staleDate, staleDate)
		updateDispatchStatus({ orcaDir, dispatchId: 'ctx_bbbbbbbbbbbb', status: 'failed' })
		const second = await syncOrca({
			orcaDir,
			ledgerHome,
			nowMs: nowMs + 1_000,
			staleLockMs: 5_000,
		})
		assert.equal(second.appended, 1, 'dead-PID lock and dead-PID reclaim lock are safely superseded')
		assert.equal(
			readdirSync(journalDir).filter((name) => name.startsWith('.orca.lock')).length,
			0,
			'all lock and reclaim files are cleaned up after sync',
		)

		const journalPath = join(journalDir, first.journalFile)
		const lastLine = readRawJournalLines(ledgerHome).at(-1)!
		appendFileSync(journalPath, `${lastLine}\n`, 'utf8')

		const rawCount = readRawJournalLines(ledgerHome).length
		const readBack = await readOrcaJournal({ ledgerHome })
		assert.equal(readBack.entries.length, rawCount - 1, 'reader deduplicates identical consecutive (id, hash) lines')
	})
})

test('rejects invalid explicit Orca directory override and opens databases strictly read-only', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		const missingDir = join(orcaDir, 'does-not-exist')
		assert.throws(
			() => readOrcaSnapshot({ orcaDir: missingDir }),
			(error: unknown) => error instanceof Error && error.name === 'OrcaDirNotFoundError',
		)

		const fixture = createOrcaFixture(orcaDir)

		const roDb = openOrcaDatabaseReadOnly(fixture.orchestrationDb)
		try {
			assert.throws(() => {
				roDb.exec(
					"INSERT INTO runs (id, objective, created_at, updated_at) VALUES ('run_x', 'x', '2026-11-25', '2026-11-25')",
				)
			}, 'adapter read-only handle must reject writes even on 0644 files')
		} finally {
			roDb.close()
		}

		const dbPaths = [
			fixture.orchestrationDb,
			fixture.sessionDomainDb,
			fixture.botWorkDb,
			fixture.botItemsDb,
		]
		for (const p of dbPaths) chmodSync(p, 0o444)

		try {
			const res = await syncOrca({ orcaDir, ledgerHome })
			assert.equal(res.stats.dispatches, fixture.expected.dispatches)
			assert.equal(res.stats.dispatchesJoined, fixture.expected.dispatchesJoined)
		} finally {
			for (const p of dbPaths) chmodSync(p, 0o644)
		}

		const emptyDir = join(orcaDir, 'empty-dir')
		mkdirSync(emptyDir, { recursive: true })
		const emptySnap = readOrcaSnapshot({ orcaDir: emptyDir })
		assert.equal(emptySnap.records.length, 0)
	})
})

test('CLI sync --orca supports --summary, --json, and rejects missing --orca', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)

		const summaryOut: string[] = []
		const summaryErr: string[] = []
		const code1 = await runCli(
			['sync', '--orca', '--summary'],
			{ stdout: (line) => summaryOut.push(line), stderr: (line) => summaryErr.push(line) },
			{ orcaDir, ledgerHome },
		)
		assert.equal(code1, 0)
		assert.deepEqual(summaryErr, [])
		const summaryText = summaryOut.join('\n')
		assert.match(summaryText, /^dispatches: 3$/m)
		assert.match(summaryText, /^dispatches_joined: 2$/m)
		assert.match(summaryText, /^lines_appended: 13$/m)
		assert.ok(!summaryText.includes(SENTINEL_PRIVATE))
		assert.ok(!summaryText.includes(orcaDir))
		assert.ok(!summaryText.includes(ledgerHome))

		const jsonOut: string[] = []
		const code2 = await runCli(
			['sync', '--orca', '--json'],
			{ stdout: (line) => jsonOut.push(line), stderr: () => {} },
			{ orcaDir, ledgerHome },
		)
		assert.equal(code2, 0)
		const parsed = JSON.parse(jsonOut.join('\n')) as {
			appended: number
			stats: { dispatches: number; dispatchesJoined: number }
		}
		assert.equal(parsed.appended, 0)
		assert.equal(parsed.stats.dispatches, 3)
		assert.equal(parsed.stats.dispatchesJoined, 2)

		const errLines: string[] = []
		const code3 = await runCli(
			['sync', '--unknown-flag'],
			{ stdout: () => {}, stderr: (line) => errLines.push(line) },
			{ orcaDir, ledgerHome },
		)
		assert.equal(code3, 2)
		assert.match(errLines.join('\n'), /Unknown option for sync/)
	})
})
