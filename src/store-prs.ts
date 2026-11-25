import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { CachedPrCursor, FetchedPr, PullRequest, PullRequestState } from './domain.ts'

/**
 * The `pull_request` table is a cache that a rebuild cannot refill offline, so `rebuildWith` copies
 * its rows from the old file. Keep these columns stable across schema versions: that copy reads
 * them by name from a database written by an older version.
 */
export const PULL_REQUEST_DDL = `
CREATE TABLE pull_request (
	repo TEXT NOT NULL,
	number INTEGER NOT NULL,
	state TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	fetched_at INTEGER NOT NULL,
	data TEXT NOT NULL,
	PRIMARY KEY (repo, number)
);
`

interface PullRequestRow {
	readonly repo: string
	readonly number: number
	readonly state: string
	readonly updated_at: number
	readonly fetched_at: number
	readonly data: string
}

export interface PullRequestStats {
	readonly count: number
	readonly oldestFetchedAt: number | null
	readonly newestFetchedAt: number | null
}

/** A snapshot never replaces a row from a later fetch, so two overlapping syncs cannot leave the older one in place. */
export function upsertPullRequests(db: DatabaseSync, items: readonly FetchedPr[], fetchedAt: number): void {
	const stmt = db.prepare(`
		INSERT INTO pull_request (repo, number, state, updated_at, fetched_at, data)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (repo, number) DO UPDATE SET
			state = excluded.state,
			updated_at = excluded.updated_at,
			fetched_at = excluded.fetched_at,
			data = excluded.data
		WHERE excluded.fetched_at >= pull_request.fetched_at
	`)
	for (const { pr, updatedAt } of items) {
		stmt.run(pr.repo, pr.number, pr.state, updatedAt, fetchedAt, JSON.stringify(pr))
	}
}

export function loadPullRequests(db: DatabaseSync): readonly PullRequest[] {
	const rows = db.prepare('SELECT data FROM pull_request ORDER BY repo ASC, number ASC').all() as { data: string }[]
	return rows.map((row) => JSON.parse(row.data) as PullRequest)
}

export function loadPullRequestCursors(db: DatabaseSync, repo: string): Map<number, CachedPrCursor> {
	const rows = db.prepare('SELECT number, state, updated_at FROM pull_request WHERE repo = ?').all(repo) as {
		number: number
		state: PullRequestState
		updated_at: number
	}[]
	return new Map(rows.map((row) => [row.number, { state: row.state, updatedAt: row.updated_at }]))
}

export function pullRequestStats(db: DatabaseSync): PullRequestStats {
	const row = db
		.prepare('SELECT COUNT(*) AS count, MIN(fetched_at) AS oldest, MAX(fetched_at) AS newest FROM pull_request')
		.get() as { count: number; oldest: number | null; newest: number | null }
	return { count: row.count, oldestFetchedAt: row.oldest, newestFetchedAt: row.newest }
}

const TOLERATED_READ_ERROR = /no such table|not a database|malformed|disk image/i

/**
 * Rows of an existing cache file. A missing file, a file with no such table, and a corrupt file
 * hold no rows to keep. Any other failure (access, I/O) throws, so the rebuild keeps the old file.
 */
function readPullRequestRows(path: string): PullRequestRow[] {
	if (!existsSync(path)) return []
	let db: DatabaseSync | null = null
	try {
		db = new DatabaseSync(path, { readOnly: true })
		return db
			.prepare('SELECT repo, number, state, updated_at, fetched_at, data FROM pull_request')
			.all() as unknown as PullRequestRow[]
	} catch (error) {
		if (TOLERATED_READ_ERROR.test((error as Error).message)) return []
		throw error
	} finally {
		try {
			db?.close()
		} catch {
			// Ignore close failure on an unreadable file.
		}
	}
}

/** Copies every `pull_request` row of the cache at `fromPath` into the new cache at `toPath`. Returns the row count. */
export function carryOverPullRequests(fromPath: string, toPath: string): number {
	const rows = readPullRequestRows(fromPath)
	if (rows.length === 0) return 0
	const target = new DatabaseSync(toPath)
	try {
		const stmt = target.prepare(`
			INSERT OR REPLACE INTO pull_request (repo, number, state, updated_at, fetched_at, data)
			VALUES (?, ?, ?, ?, ?, ?)
		`)
		target.exec('BEGIN IMMEDIATE')
		try {
			for (const row of rows) {
				stmt.run(row.repo, row.number, row.state, row.updated_at, row.fetched_at, row.data)
			}
			target.exec('COMMIT')
		} catch (error) {
			target.exec('ROLLBACK')
			throw error
		}
	} finally {
		target.close()
	}
	return rows.length
}
