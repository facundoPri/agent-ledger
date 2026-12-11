import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { claudeWindowsSource, mergeClaudeSamples } from '../src/adapters/claude-statusline.ts'
import { detectSubscriptions } from '../src/adapters/subscriptions.ts'
import { newerModelCaps } from '../src/adapters/claude-model-caps.ts'
import { parseClaudeUsageCache, readClaudeUsageCache, readClaudeUsageCacheDoctor, withClaudeUsageCacheDoctor } from '../src/adapters/claude-usage-cache.ts'
import type { WindowSample } from '../src/domain.ts'
import { formatPlanView, readPlanSources } from '../src/plan-cli.ts'
import { buildPlanView, indexSpend } from '../src/engine/plan.ts'
import { CacheStore } from '../src/store.ts'
import { syncCache } from '../src/sync.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const NOW = Date.UTC(2026, 10, 28, 12, 0)
const FETCHED = NOW - 3 * DAY
const EMAIL = 'private.person@example.test'

/** A synthetic `~/.claude.json`: the identity keys are here so a test can prove none of them comes out. */
function claudeJson(overrides: { readonly cacheUuid?: string; readonly cache?: unknown } = {}): string {
	return JSON.stringify({
		oauthAccount: { accountUuid: 'uuid-login', emailAddress: EMAIL, displayName: 'Private Person', organizationName: 'Private Org', organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_20x' },
		cachedUsageUtilization: overrides.cache ?? {
			fetchedAtMs: FETCHED,
			accountUuid: overrides.cacheUuid ?? 'uuid-login',
			utilization: {
				five_hour: { utilization: 4, resets_at: new Date(FETCHED + 2 * 60 * MINUTE).toISOString().replace('Z', '+00:00') },
				seven_day: { utilization: 31.5, resets_at: new Date(NOW + 2 * DAY).toISOString() },
			},
		},
	})
}

async function withClaudeFile<T>(content: string, run: (path: string, root: string) => T | Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-usage-cache-'))
	try {
		const path = join(root, 'claude.json')
		writeFileSync(path, content)
		return await run(path, root)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}

test('the cache of the current login is two window samples stamped at fetchedAtMs, with nothing of the identity', async () => {
	await withClaudeFile(claudeJson(), (claudeJsonPath) => {
		const cache = readClaudeUsageCache({ claudeJsonPath }, NOW)
		assert.equal(cache.fetchedAt, FETCHED)
		assert.equal(cache.otherAccount, false)
		assert.deepEqual(
			cache.samples.map((s) => [s.windowMinutes, s.at, s.usedPercent, s.source, s.provider]),
			[
				[300, FETCHED, 4, 'claude_json', 'claude'],
				[10080, FETCHED, 31.5, 'claude_json', 'claude'],
			],
		)
		assert.equal(cache.samples[0]!.resetsAt, FETCHED + 2 * 60 * MINUTE)
		const text = JSON.stringify(cache)
		for (const secret of [EMAIL, 'Private Person', 'Private Org', 'uuid-login']) assert.ok(!text.includes(secret), `${secret} stays out of the reading`)
	})
})

test('a cache of another account is dropped, and so is one when the file names no login', async () => {
	await withClaudeFile(claudeJson({ cacheUuid: 'uuid-someone-else' }), (claudeJsonPath) => {
		const cache = readClaudeUsageCache({ claudeJsonPath }, NOW)
		assert.deepEqual(cache.samples, [])
		assert.equal(cache.otherAccount, true)
		assert.equal(cache.fetchedAt, FETCHED, 'the age is still known for doctor')
	})
	const raw = JSON.parse(claudeJson()) as Record<string, unknown>
	delete raw.oauthAccount
	assert.equal(parseClaudeUsageCache(raw, 'a', NOW).otherAccount, true)
})

test('a missing, malformed or unusable cache gives no sample, and a window the cache lacks is left out', () => {
	const none = { fetchedAt: null, samples: [], otherAccount: false, modelCaps: null }
	assert.deepEqual(parseClaudeUsageCache({ oauthAccount: { accountUuid: 'u' } }, 'a', NOW), none)
	assert.deepEqual(parseClaudeUsageCache(null, 'a', NOW), none)
	assert.deepEqual(parseClaudeUsageCache({ cachedUsageUtilization: { fetchedAtMs: 'soon', accountUuid: 'u' } }, 'a', NOW), none)
	const base = (utilization: unknown, fetchedAtMs = FETCHED) => ({ oauthAccount: { accountUuid: 'u' }, cachedUsageUtilization: { fetchedAtMs, accountUuid: 'u', utilization } })
	const iso = (ms: number) => new Date(ms).toISOString()
	const weekly = { utilization: 10, resets_at: iso(NOW + DAY) }
	assert.deepEqual(parseClaudeUsageCache(base({ five_hour: null, seven_day: weekly }), 'a', NOW).samples.map((s) => s.windowMinutes), [10080])
	assert.deepEqual(parseClaudeUsageCache(base({ five_hour: { utilization: 150, resets_at: iso(NOW) }, seven_day: weekly }), 'a', NOW).samples.map((s) => s.windowMinutes), [10080], 'above 100 is not a percentage')
	assert.deepEqual(parseClaudeUsageCache(base({ five_hour: { utilization: 5, resets_at: 'tomorrow' }, seven_day: weekly }), 'a', NOW).samples.map((s) => s.windowMinutes), [10080])
	assert.deepEqual(parseClaudeUsageCache(base({ seven_day: { utilization: 5, resets_at: iso(FETCHED - 10 * MINUTE) } }), 'a', NOW).samples, [], 'a window that had already reset when it was read')
	assert.deepEqual(parseClaudeUsageCache(base({ seven_day: weekly }, NOW - 31 * DAY), 'a', NOW).samples, [], 'older than 30 days')
})

test('an unparsable file names the problem without quoting the file', async () => {
	await withClaudeFile(`{"oauthAccount": {"emailAddress": "${EMAIL}"`, (claudeJsonPath) => {
		assert.throws(
			() => readClaudeUsageCache({ claudeJsonPath }, NOW),
			(error: Error) => !error.message.includes(EMAIL),
		)
		assert.equal(readClaudeUsageCacheDoctor({ claudeJsonPath }, NOW).fetchedAt, null)
	})
})

test('a fixture run that names only a Claude directory never reads the real ~/.claude.json', () => {
	assert.deepEqual(readClaudeUsageCache({ claudeDir: '/nowhere' }, NOW), { fetchedAt: null, samples: [], otherAccount: false, modelCaps: null })
	assert.deepEqual(readClaudeUsageCache(undefined, NOW, { AGENT_LEDGER_CLAUDE_DIR: '/nowhere' }), { fetchedAt: null, samples: [], otherAccount: false, modelCaps: null })
})

test('a window whose resets_at is null is left out (#126) and the other window still reads', () => {
	const raw = {
		oauthAccount: { accountUuid: 'u' },
		cachedUsageUtilization: { fetchedAtMs: FETCHED, accountUuid: 'u', utilization: { five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 2, resets_at: new Date(NOW + DAY).toISOString() } } },
	}
	assert.deepEqual(parseClaudeUsageCache(raw, 'a', NOW).samples.map((s) => s.windowMinutes), [10080])
})

// ---------- source order ----------

const sample = (source: WindowSample['source'], windowMinutes: 300 | 10080, at: number): WindowSample => ({ provider: 'claude', account: 'a', windowMinutes, at, usedPercent: 5, resetsAt: NOW + DAY, source })

test('per window the freshest reading wins, and on a tie the statusline beats the cache', () => {
	const cache = [sample('claude_json', 300, NOW - 10 * MINUTE), sample('claude_json', 10080, NOW - 10 * MINUTE)]
	const statusline = [sample('statusline', 300, NOW - DAY), sample('statusline', 10080, NOW - MINUTE)]
	assert.deepEqual(claudeWindowsSource(mergeClaudeSamples(statusline, cache), NOW), {
		fiveHour: 'claude_json',
		weekly: 'statusline',
		fiveHourAt: NOW - 10 * MINUTE,
		weeklyAt: NOW - MINUTE,
	})
	const tie = (order: readonly WindowSample[]) => claudeWindowsSource(order, NOW).fiveHour
	const at = NOW - MINUTE
	assert.equal(tie([sample('claude_json', 300, at), sample('statusline', 300, at)]), 'statusline')
	assert.equal(tie([sample('statusline', 300, at), sample('claude_json', 300, at)]), 'statusline')
	assert.deepEqual(mergeClaudeSamples([sample('statusline', 300, at)], [sample('claude_json', 300, at)])!.map((s) => s.source), ['claude_json', 'statusline'])
	assert.deepEqual(mergeClaudeSamples([], cache)!.map((s) => s.source), ['claude_json', 'claude_json'])
	assert.equal(mergeClaudeSamples([], []), null)
	assert.deepEqual(claudeWindowsSource(mergeClaudeSamples([], []), NOW), { fiveHour: 'estimated', weekly: 'estimated', fiveHourAt: null, weeklyAt: null })
})

// ---------- plan, windows and doctor ----------

test('with Claude Code closed and no statusline, the windows come from the cache, show its age, and the plan stays a windows plan', async () => {
	await withClaudeFile(claudeJson(), async (claudeJsonPath, root) => {
		mkdirSync(join(root, 'home'))
		const options = { claudeJsonPath, ledgerHome: join(root, 'home'), nowMs: NOW, opencodeDir: join(root, 'no-oc') }
		const store = new CacheStore({ ledgerHome: join(root, 'home') })
		try {
			mkdirSync(join(root, 'claude'))
			await syncCache({ store, claudeDir: join(root, 'claude'), includeJournal: false, orcaDir: join(root, 'orca') })
			const sources = readPlanSources(store, options)
			assert.deepEqual(
				sources.claudeSamples!.map((s) => s.source),
				['claude_json', 'claude_json'],
			)
			const plans = detectSubscriptions({ nowMs: NOW, sources: sources.subscriptionSources, codexSamples: [], lastRequestAt: new Map(), cap: null })
			assert.deepEqual(plans.map((plan) => [plan.harness, plan.kind, plan.windows]), [['claude', 'windows', [300, 10080]]])
			const view = buildPlanView({ provider: 'claude', samples: sources.claudeSamples!, spend: indexSpend([]), rejections: [], nowMs: NOW })
			const text = formatPlanView(view, 'claude', 'summary', claudeWindowsSource(sources.claudeSamples, NOW))
			assert.match(text, /source_5h=claude_json age_5h=3\.0d source_weekly=claude_json age_weekly=3\.0d/)
			assert.ok(!text.includes(EMAIL))
			const json = JSON.parse(formatPlanView(view, 'claude', 'json', claudeWindowsSource(sources.claudeSamples, NOW))) as { windowsSource: { fiveHour: string; fiveHourAt: number } }
			assert.deepEqual([json.windowsSource.fiveHour, json.windowsSource.fiveHourAt], ['claude_json', FETCHED])
		} finally {
			store.close()
		}
	})
})

test('doctor reports the age of the cached reading, and says when it is ignored or missing', async () => {
	await withClaudeFile(claudeJson(), (claudeJsonPath) => {
		const stats = readClaudeUsageCacheDoctor({ claudeJsonPath }, NOW)
		assert.deepEqual([stats.fetchedAt, stats.ageMs, stats.fresh, stats.otherAccount], [FETCHED, 3 * DAY, false, false])
		assert.match(withClaudeUsageCacheDoctor('doctor ok', 'text', stats), /\nclaude_json: fetched_at=2026-11-25T12:00:00\.000Z age=3\.0d stale$/)
		assert.deepEqual((JSON.parse(withClaudeUsageCacheDoctor('{"ok":true}', 'json', stats)) as { claudeUsageCache: unknown }).claudeUsageCache, stats)
		assert.equal(readClaudeUsageCacheDoctor({ claudeJsonPath }, FETCHED + MINUTE).fresh, true)
	})
	await withClaudeFile(claudeJson({ cacheUuid: 'other' }), (claudeJsonPath) => {
		assert.match(withClaudeUsageCacheDoctor('x', 'text', readClaudeUsageCacheDoctor({ claudeJsonPath }, NOW)), /ignored \(another account\)$/)
	})
	await withClaudeFile(JSON.stringify({ oauthAccount: { accountUuid: 'u' } }), (claudeJsonPath) => {
		assert.equal(withClaudeUsageCacheDoctor('x', 'text', readClaudeUsageCacheDoctor({ claudeJsonPath }, NOW)), 'x\nclaude_json: no cached usage reading')
	})
})

test('the cache carries the weekly cap on one model from limits[], and the newer of the cache and the usage API wins', async () => {
	const reset = new Date(NOW + 2 * DAY).toISOString()
	const cache = {
		fetchedAtMs: FETCHED,
		accountUuid: 'uuid-login',
		utilization: {
			seven_day: { utilization: 31.5, resets_at: reset },
			limits: [{ kind: 'weekly_scoped', percent: 20, percent_precise: 19.6, resets_at: reset, scope: { model: { id: null, display_name: 'Fable' } } }],
		},
	}
	await withClaudeFile(claudeJson({ cache }), (claudeJsonPath) => {
		assert.deepEqual(readClaudeUsageCache({ claudeJsonPath }, NOW).modelCaps, { at: FETCHED, source: 'claude_json', caps: [{ model: 'Fable', usedPercent: 19.6, resetsAt: NOW + 2 * DAY }] })
	})
	await withClaudeFile(claudeJson({ cache: { ...cache, accountUuid: 'uuid-someone-else' } }), (claudeJsonPath) => {
		assert.equal(readClaudeUsageCache({ claudeJsonPath }, NOW).modelCaps, null, "another login's cap is dropped with its windows")
	})
	const api = { at: NOW - MINUTE, source: 'usage_api' as const, caps: [] }
	const fromCache = { at: FETCHED, source: 'claude_json' as const, caps: [] }
	assert.equal(newerModelCaps(fromCache, api), api)
	assert.equal(newerModelCaps(null, fromCache), fromCache)
})
