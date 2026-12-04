import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { assertRealCacheSchema } from '../web/dev/bridge.ts'
import { CACHE_DB_FILENAME, CACHE_SCHEMA_VERSION } from '../src/store.ts'

function ledgerWithSchema(version: number): string {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-dev-bridge-'))
	const db = new DatabaseSync(join(home, CACHE_DB_FILENAME))
	db.exec('CREATE TABLE schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)')
	db.prepare('INSERT INTO schema_version (id, version) VALUES (1, ?)').run(version)
	db.close()
	return home
}

test('real mode refuses a cache of another schema version unless a rebuild is allowed', async () => {
	const home = ledgerWithSchema(CACHE_SCHEMA_VERSION - 1)
	try {
		await assert.rejects(assertRealCacheSchema({ AGENT_LEDGER_HOME: home }), /LEDGER_ALLOW_REBUILD=1/)
		await assertRealCacheSchema({ AGENT_LEDGER_HOME: home, LEDGER_ALLOW_REBUILD: '1' })
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('real mode accepts a matching cache and a missing one', async () => {
	const home = ledgerWithSchema(CACHE_SCHEMA_VERSION)
	const empty = mkdtempSync(join(tmpdir(), 'agent-ledger-dev-bridge-'))
	try {
		await assertRealCacheSchema({ AGENT_LEDGER_HOME: home })
		await assertRealCacheSchema({ AGENT_LEDGER_HOME: empty })
	} finally {
		rmSync(home, { recursive: true, force: true })
		rmSync(empty, { recursive: true, force: true })
	}
})

test('the schema check leaves a closed WAL cache untouched', async () => {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-dev-bridge-'))
	try {
		const db = new DatabaseSync(join(home, CACHE_DB_FILENAME))
		db.exec('PRAGMA journal_mode = WAL')
		db.exec('CREATE TABLE schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)')
		db.prepare('INSERT INTO schema_version (id, version) VALUES (1, ?)').run(CACHE_SCHEMA_VERSION)
		db.close()
		const before = readdirSync(home).sort()
		await assertRealCacheSchema({ AGENT_LEDGER_HOME: home })
		assert.deepEqual(readdirSync(home).sort(), before)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('a cache with no readable schema version is refused with the reason', async () => {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-dev-bridge-'))
	try {
		new DatabaseSync(join(home, CACHE_DB_FILENAME)).close()
		await assert.rejects(assertRealCacheSchema({ AGENT_LEDGER_HOME: home }), /unreadable \(no such table/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})
