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

export function upsertPullRequests(db: DatabaseSync, items: readonly FetchedPr[], fetchedAt: number): void {
	const stmt = db.prepare(`
		INSERT OR REPLACE INTO pull_request (repo, number, state, updated_at, fetched_at, data)
		VALUES (?, ?, ?, ?, ?, ?)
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

/** Rows of an existing cache file, or none when the file is missing, corrupt, or has no such table. */
function readPullRequestRows(path: string): PullRequestRow[] {
	let db: DatabaseSync | null = null
	try {
		db = new DatabaseSync(path, { readOnly: true })
		return db
			.prepare('SELECT repo, number, state, updated_at, fetched_at, data FROM pull_request')
			.all() as unknown as PullRequestRow[]
	} catch {
		return []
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
