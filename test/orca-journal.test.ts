import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
	appendFileSync,
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readOrcaSnapshot } from '../src/adapters/orca.ts'
import { runCli } from '../src/cli.ts'
import {
	JOURNAL_ENVELOPE_KEYS,
	JOURNAL_PAYLOAD_KEYS,
	PROVIDER_SESSION_KEYS,
	type OrcaJournalKind,
} from '../src/domain.ts'
import { appendOrcaJournal, projectDispatches, readOrcaJournal } from '../src/store.ts'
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

test('changing one dispatch status appends exactly one line and updates projected Dispatch', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const t1 = Date.UTC(2026, 10, 25, 12, 0, 0)
		const t2 = Date.UTC(2026, 10, 25, 12, 5, 0)

		const first = await syncOrca({ orcaDir, ledgerHome, nowMs: t1 })
		updateDispatchStatus(orcaDir, 'ctx_bbbbbbbbbbbb', 'completed')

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

		const claudeWorker = dispatches.find((d) => d.id === 'ctx_aaaaaaaaaaaa')
		assert.ok(claudeWorker)
		assert.equal(claudeWorker.worker, '22222222-2222-4222-8222-222222222222')
	})
})

test('a dispatch deleted from the fixture remains in the journal', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const t1 = Date.UTC(2026, 10, 25, 12, 0, 0)
		const t2 = Date.UTC(2026, 10, 25, 12, 10, 0)

		await syncOrca({ orcaDir, ledgerHome, nowMs: t1 })
		deleteDispatch(orcaDir, 'ctx_aaaaaaaaaaaa')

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

		const lines = readRawJournalLines(ledgerHome)
		assert.ok(lines.length > 0)

		const allowedSessionKeys = new Set<string>(PROVIDER_SESSION_KEYS)

		for (const line of lines) {
			assert.ok(!line.includes(SENTINEL_PRIVATE), 'sentinel leaked into journal line')
			assert.equal(FORBIDDEN_PATTERN.test(line), false, 'forbidden field name appeared in journal line')

			const parsed = JSON.parse(line) as Record<string, unknown>
			const kind = parsed.kind as OrcaJournalKind
			assert.ok(kind in JOURNAL_PAYLOAD_KEYS, `unexpected journal kind: ${String(kind)}`)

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

		const journalPath = join(ledgerHome, 'journal', result.journalFile)
		appendFileSync(journalPath, `{${SENTINEL_PRIVATE}\n`, 'utf8')
		const readBack = await readOrcaJournal({ ledgerHome })
		assert.equal(readBack.parseErrors.length, 1, 'corrupt journal line records one parse error')
		assert.deepEqual(Object.keys(readBack.parseErrors[0]!).sort(), ['errorName', 'file', 'line'])
		assert.equal(readBack.parseErrors[0]!.errorName, 'SyntaxError')
		assert.ok(!JSON.stringify(readBack).includes(SENTINEL_PRIVATE))
	})
})

test('concurrent in-process and cross-process writers produce zero duplicate lines', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0)
		const snapshot = readOrcaSnapshot({ orcaDir })

		const inProcessResults = await Promise.all([
			appendOrcaJournal(snapshot.records, { ledgerHome, nowMs }),
			appendOrcaJournal(snapshot.records, { ledgerHome, nowMs }),
			appendOrcaJournal(snapshot.records, { ledgerHome, nowMs }),
		])

		const totalInProcessAppended = inProcessResults.reduce((sum, r) => sum + r.appended, 0)
		assert.equal(totalInProcessAppended, snapshot.records.length)
		assert.equal(readRawJournalLines(ledgerHome).length, snapshot.records.length)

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

test('recovers a stale lock file and deduplicates duplicate lines on read', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		createOrcaFixture(orcaDir)
		const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0)
		const first = await syncOrca({ orcaDir, ledgerHome, nowMs })

		const journalDir = join(ledgerHome, 'journal')
		const lockPath = join(journalDir, '.orca.lock')
		writeFileSync(lockPath, '999999:0:stale', 'utf8')
		const staleDate = new Date(Date.now() - 60_000)
		utimesSync(lockPath, staleDate, staleDate)

		updateDispatchStatus(orcaDir, 'ctx_bbbbbbbbbbbb', 'failed')
		const second = await syncOrca({
			orcaDir,
			ledgerHome,
			nowMs: nowMs + 1_000,
			staleLockMs: 5_000,
		})
		assert.equal(second.appended, 1)

		const journalPath = join(journalDir, first.journalFile)
		const firstLine = readRawJournalLines(ledgerHome)[0]!
		appendFileSync(journalPath, `${firstLine}\n`, 'utf8')

		const rawCount = readRawJournalLines(ledgerHome).length
		const readBack = await readOrcaJournal({ ledgerHome })
		assert.equal(readBack.entries.length, rawCount - 1, 'reader deduplicates identical (id, hash) lines')
	})
})

test('opens Orca databases strictly read-only even when files are chmod 0444', async () => {
	await withTempDirs(async ({ orcaDir, ledgerHome }) => {
		const fixture = createOrcaFixture(orcaDir)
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
		assert.match(summaryText, /^lines_appended: 11$/m)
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
			['sync'],
			{ stdout: () => {}, stderr: (line) => errLines.push(line) },
			{ orcaDir, ledgerHome },
		)
		assert.equal(code3, 2)
		assert.match(errLines.join('\n'), /sync --orca/)
	})
})
