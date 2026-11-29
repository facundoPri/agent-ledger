import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { importCodexbarHistory, importedSamples, IMPORTED_READINGS_FILENAME, parseCodexbarClaudeHistory, readImportedReadings } from '../src/adapters/codexbar-import.ts'
import { parseArgs } from '../src/cli.ts'

const NOW = Date.UTC(2026, 10, 28, 16)
const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()
const entry = (at: number, used: number, resetsAt: number | null) => ({ capturedAt: iso(at), usedPercent: used, resetsAt: resetsAt === null ? null : iso(resetsAt) })

/** CodexBar's history shape, synthetic: two accounts, the preferred one with a 5 h and a weekly window. */
function history(extra: readonly ReturnType<typeof entry>[] = []) {
	return {
		version: 1,
		preferredAccountKey: 'key-main',
		accounts: {
			'key-main': [
				{ name: 'session', windowMinutes: 300, entries: [entry(NOW - 3 * HOUR, 12, NOW + 2 * HOUR), entry(NOW - 2 * HOUR, 20, null)] },
				{ name: 'weekly', windowMinutes: 10080, entries: [entry(NOW - 3 * HOUR, 40, NOW + 48 * HOUR), ...extra] },
			],
			'key-other': [{ name: 'weekly', windowMinutes: 10080, entries: [entry(NOW, 1, NOW + 48 * HOUR)] }],
		},
	}
}

function withDirs(run: (home: string, codexbar: string) => void): void {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-import-home-'))
	const codexbar = mkdtempSync(join(tmpdir(), 'agent-ledger-import-codexbar-'))
	try {
		run(home, codexbar)
	} finally {
		rmSync(home, { recursive: true, force: true })
		rmSync(codexbar, { recursive: true, force: true })
	}
}

test('the preferred account is imported, readings without a reset are skipped, and the account key is never stored', () => {
	const readings = parseCodexbarClaudeHistory(history())
	assert.deepEqual(
		readings.map((r) => [r.window_minutes, r.used_percentage]),
		[
			[300, 12],
			[10080, 40],
		],
	)
	withDirs((home, codexbar) => {
		writeFileSync(join(codexbar, 'claude.json'), JSON.stringify(history()))
		importCodexbarHistory(home, codexbar)
		const text = readFileSync(join(home, IMPORTED_READINGS_FILENAME), 'utf8')
		assert.doesNotMatch(text, /key-main|key-other/)
		assert.equal(statSync(join(home, IMPORTED_READINGS_FILENAME)).mode & 0o777, 0o600)
	})
})

test('running the import again adds only new readings', () => {
	withDirs((home, codexbar) => {
		writeFileSync(join(codexbar, 'claude.json'), JSON.stringify(history()))
		assert.equal(importCodexbarHistory(home, codexbar).added, 2)
		assert.deepEqual([importCodexbarHistory(home, codexbar).added, readImportedReadings(home).length], [0, 2])
		writeFileSync(join(codexbar, 'claude.json'), JSON.stringify(history([entry(NOW - HOUR, 45, NOW + 48 * HOUR)])))
		const third = importCodexbarHistory(home, codexbar)
		assert.deepEqual([third.added, third.total], [1, 3])
	})
})

test('a missing or broken history is an error that quotes nothing from the file', () => {
	withDirs((home, codexbar) => {
		assert.throws(() => importCodexbarHistory(home, codexbar), /No CodexBar Claude history/)
		writeFileSync(join(codexbar, 'claude.json'), '{"preferredAccountKey":"key-main", oops')
		assert.throws(() => importCodexbarHistory(home, codexbar), (error: Error) => !error.message.includes('key-main'))
	})
})

test('imported readings become Claude samples of the current login, inside the 30-day retention', () => {
	const readings = [...parseCodexbarClaudeHistory(history()), { at: NOW - 40 * 24 * HOUR, window_minutes: 10080 as const, used_percentage: 5, resets_at: NOW - 35 * 24 * HOUR }]
	const samples = importedSamples(readings, 'acct', NOW)
	assert.deepEqual(
		samples.map((s) => [s.account, s.source, s.windowMinutes, s.usedPercent]),
		[
			['acct', 'imported', 300, 12],
			['acct', 'imported', 10080, 40],
		],
	)
})

test('the CLI takes windows import-codexbar with an optional --from', () => {
	assert.deepEqual(parseArgs(['windows', 'import-codexbar'], NOW), { kind: 'windows-import-codexbar', from: null })
	assert.deepEqual(parseArgs(['windows', 'import-codexbar', '--from', '/x'], NOW), { kind: 'windows-import-codexbar', from: '/x' })
	assert.equal(parseArgs(['windows', 'import-codexbar', '--json'], NOW).kind, 'error')
})
