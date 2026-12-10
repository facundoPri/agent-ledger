import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { releaseAbandonedLock, watchLocks, withFileLock } from '../src/store.ts'
import { syncCache, syncOrca } from '../src/sync.ts'
import { createClaudeFixture, createOrcaFixture } from './fixtures/make.ts'

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-lock-abort-'))
	try {
		await fn(root)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}

/** A lock held by this live PID, which no stale-lock reclaim takes. */
function holdLock(lockPath: string): void {
	writeFileSync(lockPath, `${process.pid}:0:held`)
}

/** Aborts once `run` has tried `lockPath` and is waiting on it, then expects an AbortError within `withinMs`. */
async function assertAbortsWithin(lockPath: string, run: (signal: AbortSignal) => Promise<unknown>, withinMs: number): Promise<void> {
	let tries = 0
	watchLocks({
		held: (path) => {
			if (path === lockPath) tries += 1
		},
		freed: () => {},
	})
	const controller = new AbortController()
	const pending = run(controller.signal)
	let settled = false
	pending.then(
		() => (settled = true),
		() => (settled = true),
	)
	const deadline = Date.now() + 5_000
	try {
		while (tries < 2) {
			// A run that settles or never reaches the lock fails the test instead of hanging it.
			if (settled) await pending
			assert.ok(!settled && Date.now() < deadline, `never waited on ${lockPath}`)
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
	} catch (error) {
		controller.abort()
		throw error
	} finally {
		watchLocks(null)
	}
	const abortedAt = Date.now()
	controller.abort()
	await assert.rejects(pending, { name: 'AbortError' })
	const tookMs = Date.now() - abortedAt
	assert.ok(tookMs < withinMs, `rejected ${tookMs} ms after the abort`)
}

test('an abort stops a cache sync waiting on the cache lock', async () => {
	await withRoot(async (root) => {
		const ledgerHome = join(root, 'home')
		const claudeDir = join(root, 'claude')
		createClaudeFixture(claudeDir)
		mkdirSync(ledgerHome, { recursive: true })
		// The first sync builds the cache aside, then waits on the lock to publish it.
		const lockPath = join(ledgerHome, '.cache.lock')
		holdLock(lockPath)
		await assertAbortsWithin(lockPath, (signal) => syncCache({ ledgerHome, claudeDir, includeJournal: false, signal }), 200)
		assert.equal(existsSync(join(ledgerHome, 'cache.db')), false, 'the aborted sync published nothing')
	})
})

test('an abort stops a journal sync waiting on the journal lock', async () => {
	await withRoot(async (root) => {
		const ledgerHome = join(root, 'home')
		const orcaDir = join(root, 'orca')
		createOrcaFixture(orcaDir)
		mkdirSync(join(ledgerHome, 'journal'), { recursive: true })
		const lockPath = join(ledgerHome, 'journal', '.orca.lock')
		holdLock(lockPath)
		await assertAbortsWithin(lockPath, (signal) => syncOrca({ orcaDir, ledgerHome, signal }), 200)
	})
})

test('a lock watcher hears each lock before it exists and after it is gone, and an abandoned lock is released only by its token', async () => {
	await withRoot(async (root) => {
		const lockPath = join(root, 'side.lock')
		const events: string[] = []
		watchLocks({
			held: (path) => {
				if (path === lockPath) events.push(`held:${existsSync(path)}`)
			},
			freed: (path) => {
				if (path === lockPath) events.push(`freed:${existsSync(path)}`)
			},
		})
		try {
			await withFileLock(lockPath, () => {
				events.push('inside')
			})
		} finally {
			watchLocks(null)
		}
		assert.deepEqual(events, ['held:false', 'inside', 'freed:false'])

		// A thread of this process died holding the lock: only its own token releases it.
		writeFileSync(lockPath, `${process.pid}:1:dead-thread`)
		assert.equal(await releaseAbandonedLock(lockPath, `${process.pid}:1:other`), false)
		assert.ok(existsSync(lockPath))
		assert.equal(await releaseAbandonedLock(lockPath, `${process.pid}:1:dead-thread`), true)
		assert.equal(existsSync(lockPath), false)
	})
})
