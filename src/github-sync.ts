import {
	fetchRepoPrs,
	GithubConfigError,
	readGithubRepos,
	readReviewBots,
	resolveSyncRepos,
	type GithubClientOptions,
} from './adapters/github.ts'
import type { Thread } from './domain.ts'
import { CacheStore, type CacheStoreOptions } from './store.ts'

const GITHUB_REPO_KEY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * Repos that sessions ran in and that have a github.com remote. `repo_key` is `owner/name` only for those: a
 * folder-name key has no slash and another host's key has two.
 */
export function resolvedGithubRepos(threads: readonly Pick<Thread, 'repoKey'>[]): readonly string[] {
	const byLowerName = new Map<string, string>()
	for (const thread of threads) {
		const key = thread.repoKey
		if (key === undefined || !GITHUB_REPO_KEY.test(key)) continue
		const known = byLowerName.get(key.toLowerCase())
		if (known === undefined || key.localeCompare(known) < 0) byLowerName.set(key.toLowerCase(), key)
	}
	return [...byLowerName.values()].sort((a, b) => a.localeCompare(b))
}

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
	/** Set when a repo found from sessions could not be fetched (no access, deleted). A repo from `config.json` throws instead. */
	readonly error?: string
}

export interface GithubSyncResult {
	readonly repos: readonly GithubRepoSyncResult[]
}

/**
 * Fetches PR facts through `gh` into the cache. The repos are the ones sessions ran in that have a github.com
 * remote. A non-empty `github.repos` in `config.json` overrides that list. A requested repo outside the list is
 * refused before any call. The cache must already exist: run it after `syncAll`, which creates or rebuilds the cache.
 */
export async function syncGithub(options: SyncGithubOptions): Promise<GithubSyncResult> {
	const ownStore = options.store === undefined
	const store = options.store ?? new CacheStore(options)
	try {
		const configured = readGithubRepos(store.ledgerHome)
		const overridden = configured.length > 0
		const reviewBots = readReviewBots(store.ledgerHome)
		const host = process.env.GH_HOST
		if (!overridden && host !== undefined && host !== '' && host !== 'github.com') {
			throw new GithubConfigError(`GH_HOST is ${host}, so repos found from sessions would be read from that host. List the repos under github.repos in config.json`)
		}
		const listed = overridden ? configured : resolvedGithubRepos(store.loadThreadAndRequestHints().threads)
		if (listed.length === 0) throw new GithubConfigError('no session ran in a repo with a github.com remote, and config.json lists none under github.repos')
		const asListed = (options.repos ?? []).map((repo) => listed.find((known) => known.toLowerCase() === repo.toLowerCase()) ?? repo)
		const repos = resolveSyncRepos(listed, asListed)
		const results: GithubRepoSyncResult[] = []
		for (const repo of repos) {
			let page: Awaited<ReturnType<typeof fetchRepoPrs>>
			try {
				page = await fetchRepoPrs({ ...options, reviewBots: options.reviewBots ?? reviewBots }, repo, options.sinceMs, store.getPullRequestCursors(repo))
			} catch (error) {
				if (overridden) throw error
				results.push({ repo, fetched: 0, unchanged: 0, error: error instanceof Error ? error.message : String(error) })
				continue
			}
			await store.withWriteLock((writer) => writer.upsertPullRequests(page.fetched))
			results.push({ repo, fetched: page.fetched.length, unchanged: page.unchanged })
		}
		return { repos: results }
	} finally {
		if (ownStore) store.close()
	}
}
