import {
	fetchRepoPrs,
	readGithubRepos,
	resolveSyncRepos,
	type GithubClientOptions,
} from './adapters/github.ts'
import { CacheStore, type CacheStoreOptions } from './store.ts'

export interface SyncGithubOptions extends CacheStoreOptions, GithubClientOptions {
	/** Repos to fetch, as `owner/name`. Empty means every repo under `github.repos`. */
	readonly repos?: readonly string[]
	/** Only PRs updated at or after this time are listed. */
	readonly sinceMs: number
	readonly nowMs?: number
	readonly store?: CacheStore
}

export interface GithubRepoSyncResult {
	readonly repo: string
	readonly fetched: number
	readonly unchanged: number
}

export interface GithubSyncResult {
	readonly repos: readonly GithubRepoSyncResult[]
}

/**
 * Fetches PR facts through `gh` into the cache. Runs only for repos listed under `github.repos`
 * in `config.json`, and checks that before any call. The cache must already exist: run it after
 * `syncAll`, which creates or rebuilds the cache.
 */
export async function syncGithub(options: SyncGithubOptions): Promise<GithubSyncResult> {
	const ownStore = options.store === undefined
	const store = options.store ?? new CacheStore(options)
	try {
		const repos = resolveSyncRepos(readGithubRepos(store.ledgerHome), options.repos ?? [])
		const results: GithubRepoSyncResult[] = []
		for (const repo of repos) {
			const observedAt = options.nowMs ?? Date.now()
			const cursors = store.getPullRequestCursors(repo)
			const { fetched, unchanged } = await fetchRepoPrs(options, repo, options.sinceMs, cursors)
			await store.withWriteLock((writer) => writer.upsertPullRequests(fetched, observedAt))
			results.push({ repo, fetched: fetched.length, unchanged })
		}
		return { repos: results }
	} finally {
		if (ownStore) store.close()
	}
}
