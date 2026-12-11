import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { claudeWindowsSource, mergeClaudeSamples } from '../src/adapters/claude-statusline.ts'
import {
	parseCredentials,
	parseUsageResponse,
	readUsageApiLines,
	readUsageApiState,
	refreshClaudeUsageApi,
	resetUsageApiState,
	UsageApiError,
	USAGE_API_MIN_INTERVAL_MS,
	USAGE_API_URL,
	usageApiModelCaps,
	usageApiSamples,
	type OAuthToken,
} from '../src/adapters/claude-usage-api.ts'
import { writeUsageApiEnabled } from '../src/budget-config.ts'
import { parseArgs } from '../src/cli.ts'
import type { WindowSample } from '../src/domain.ts'
import { buildWindowBurndown, indexSpend } from '../src/engine/plan.ts'

const MIN = 60_000
const NOW = Date.UTC(2026, 10, 28, 16, 40)
const TOKEN = 'sk-ant-oat01-SYNTHETIC-TOKEN-never-on-disk'
const token = async (): Promise<OAuthToken> => ({ accessToken: TOKEN, expiresAt: NOW + 60 * MIN })

/** The shape of a real answer, trimmed: windows carry `utilization` and an ISO `resets_at`; other keys are ignored. */
const ANSWER = {
	five_hour: { utilization: 13, resets_at: '2026-11-28T20:00:00.539881+00:00', limit_dollars: null },
	seven_day: { utilization: 97, resets_at: '2026-11-30T07:00:00.539905+00:00', limit_dollars: null },
	seven_day_opus: null,
	extra_usage: { is_enabled: false },
}

function withHome<T>(run: (home: string) => Promise<T>): Promise<T> {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-usage-api-'))
	return run(home).finally(() => rmSync(home, { recursive: true, force: true }))
}

interface Call {
	readonly url: string
	readonly headers: Record<string, string>
}

function fakeFetch(respond: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
	const calls: Call[] = []
	const impl = (async (url: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } })
		return respond()
	}) as typeof fetch
	return { fetch: impl, calls }
}

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

function assertNoTokenOnDisk(home: string): void {
	for (const name of readdirSync(home)) {
		const path = join(home, name)
		if (statSync(path).isFile()) assert.ok(!readFileSync(path, 'utf8').includes(TOKEN), `${name} never holds the token`)
	}
}

test('off by default: no token read, no request', async () => {
	await withHome(async (home) => {
		let read = false
		const f = fakeFetch(() => json(ANSWER))
		const result = await refreshClaudeUsageApi({
			ledgerHome: home,
			nowMs: NOW,
			fetch: f.fetch,
			readToken: async () => {
				read = true
				return token()
			},
		})
		assert.deepEqual(result, { kind: 'disabled' })
		assert.deepEqual([read, f.calls.length], [false, 0])
	})
})

test('on: one request with the bearer token to api.anthropic.com, the reading is stored and the token is not', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		const f = fakeFetch(() => json(ANSWER))
		assert.deepEqual(await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: f.fetch, readToken: token }), { kind: 'recorded', at: NOW })
		assert.equal(f.calls.length, 1)
		assert.equal(f.calls[0]!.url, USAGE_API_URL)
		assert.equal(f.calls[0]!.headers.Authorization, `Bearer ${TOKEN}`)
		assert.deepEqual(readUsageApiLines(home), [
			{ at: NOW, five_hour: { used_percentage: 13, resets_at: Date.parse('2026-11-28T20:00:00Z') }, seven_day: { used_percentage: 97, resets_at: Date.parse('2026-11-30T07:00:00Z') } },
		])
		assertNoTokenOnDisk(home)
		for (const name of readdirSync(home).filter((n) => n.startsWith('claude-usage-api'))) assert.equal(statSync(join(home, name)).mode & 0o777, 0o600)
	})
})

test('at most one request per five minutes, across calls', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		const f = fakeFetch(() => json(ANSWER))
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: f.fetch, readToken: token })
		assert.deepEqual(await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 4 * MIN, fetch: f.fetch, readToken: token }), { kind: 'throttled', nextAt: NOW + USAGE_API_MIN_INTERVAL_MS })
		const both = await Promise.all([0, 1, 2].map(() => refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 6 * MIN, fetch: f.fetch, readToken: token })))
		assert.equal(both.filter((r) => r.kind === 'recorded').length, 1, 'concurrent refreshes share one slot')
		assert.equal(f.calls.length, 2)
	})
})

test('a failure backs off, honours Retry-After, keeps only a code, and success resets the count', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		const limited = fakeFetch(() => new Response(`{"error":"${TOKEN}"}`, { status: 429, headers: { 'retry-after': '1200' } }))
		assert.deepEqual(await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: limited.fetch, readToken: token }), { kind: 'failed', code: 'http_429' })
		assert.deepEqual(readUsageApiState(home, NOW), { nextAt: NOW + 20 * MIN, failures: 1, lastOkAt: null, lastError: { at: NOW, code: 'http_429' }, stopped: null, slot: null })
		const down = fakeFetch(() => {
			throw new Error(`connect failed with ${TOKEN}`)
		})
		assert.deepEqual(await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 20 * MIN, fetch: down.fetch, readToken: token }), { kind: 'failed', code: 'network' })
		assert.equal(readUsageApiState(home, NOW).nextAt, NOW + 20 * MIN + 10 * MIN, 'the second failure waits twice as long')
		assertNoTokenOnDisk(home)
		const ok = fakeFetch(() => json(ANSWER))
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 31 * MIN, fetch: ok.fetch, readToken: token })
		assert.equal(readUsageApiState(home, NOW).failures, 0)
	})
})

test('a Keychain refusal stops the source until it is enabled again, so macOS never asks from the background twice', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		const f = fakeFetch(() => json(ANSWER))
		let reads = 0
		const refused = async (): Promise<OAuthToken> => {
			reads += 1
			throw new UsageApiError('keychain')
		}
		assert.deepEqual(await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: f.fetch, readToken: refused }), { kind: 'failed', code: 'keychain' })
		assert.deepEqual(await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 2 * 60 * MIN, fetch: f.fetch, readToken: refused }), { kind: 'stopped', code: 'keychain' })
		assert.equal(reads, 1)
		await resetUsageApiState(home)
		assert.deepEqual(await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 2 * 60 * MIN, fetch: f.fetch, readToken: async () => ({ accessToken: TOKEN, expiresAt: null }) }), { kind: 'recorded', at: NOW + 2 * 60 * MIN })
	})
})

test('a cancelled tick is not a failure of the source, and a redirect is refused', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		const controller = new AbortController()
		const f = fakeFetch(() => {
			controller.abort()
			throw Object.assign(new Error('aborted'), { name: 'AbortError' })
		})
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: f.fetch, readToken: token, signal: controller.signal })
		assert.equal(readUsageApiState(home, NOW).failures, 0)
		let init: RequestInit | undefined
		const capture = (async (_url: string | URL | Request, options?: RequestInit) => {
			init = options
			return json(ANSWER)
		}) as typeof fetch
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 6 * MIN, fetch: capture, readToken: token })
		assert.equal(init?.redirect, 'error')
	})
})

test('a Keychain dialog nobody answered is a plain backoff, not a stop', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		const unanswered = async (): Promise<OAuthToken> => {
			throw new UsageApiError('keychain_timeout')
		}
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: fakeFetch(() => json(ANSWER)).fetch, readToken: unanswered })
		assert.deepEqual([readUsageApiState(home, NOW).stopped, readUsageApiState(home, NOW).nextAt], [null, NOW + USAGE_API_MIN_INTERVAL_MS])
	})
})

test('enable or disable during a request drops its outcome, so a stale failure never comes back after a reset', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		const refused = async (): Promise<OAuthToken> => {
			await resetUsageApiState(home)
			throw new UsageApiError('keychain')
		}
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: fakeFetch(() => json(ANSWER)).fetch, readToken: refused })
		assert.deepEqual(readUsageApiState(home, NOW), { nextAt: 0, failures: 0, lastOkAt: null, lastError: null, stopped: null, slot: null })
	})
})

test('a flat reading is one line, confirmed by seen_at, and stays current; a change adds a line', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		let answer: unknown = ANSWER
		const f = fakeFetch(() => json(answer))
		for (const at of [NOW, NOW + 5 * MIN, NOW + 10 * MIN]) await refreshClaudeUsageApi({ ledgerHome: home, nowMs: at, fetch: f.fetch, readToken: token })
		assert.deepEqual(
			readUsageApiLines(home).map((l) => [l.at, l.seen_at]),
			[[NOW, NOW + 10 * MIN]],
		)
		assert.equal(usageApiSamples(readUsageApiLines(home), 'acct', NOW + 12 * MIN)[0]!.at, NOW + 10 * MIN)
		answer = { ...ANSWER, five_hour: { ...ANSWER.five_hour, resets_at: '2026-11-28T19:59:59.940Z' } }
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 12 * MIN, fetch: f.fetch, readToken: async () => ({ accessToken: TOKEN, expiresAt: null }) })
		assert.equal(readUsageApiLines(home).length, 1, 'a reset that moves by a fraction of a second is the same reading')
		answer = { ...ANSWER, five_hour: { ...ANSWER.five_hour, utilization: 20 } }
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 15 * MIN, fetch: f.fetch, readToken: async () => ({ accessToken: TOKEN, expiresAt: null }) })
		assert.equal(readUsageApiLines(home).length, 2)
	})
})

test('turning the source on and off keeps every other config key', async () => {
	await withHome(async (home) => {
		const { writeFileSync } = await import('node:fs')
		writeFileSync(join(home, 'config.json'), JSON.stringify({ budget: { monthlyUsd: 400 }, github: { repos: ['a/b'] } }))
		await writeUsageApiEnabled(home, true)
		await writeUsageApiEnabled(home, false)
		assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), { budget: { monthlyUsd: 400 }, github: { repos: ['a/b'] } })
	})
})

test('the state file is clamped: a negative failure count or a far-future next request cannot bypass or silence the throttle', async () => {
	await withHome(async (home) => {
		const { writeFileSync } = await import('node:fs')
		writeFileSync(join(home, 'claude-usage-api.state.json'), JSON.stringify({ nextAt: NOW + 400 * 24 * 60 * MIN, failures: -5, stopped: 'bogus' }))
		const state = readUsageApiState(home, NOW)
		assert.deepEqual([state.failures, state.nextAt, state.stopped], [0, NOW + 24 * 60 * MIN, null])
	})
})

test('an expired or missing token sends nothing', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		const f = fakeFetch(() => json(ANSWER))
		const expired = await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: f.fetch, readToken: async () => ({ accessToken: TOKEN, expiresAt: NOW - 1 }) })
		assert.deepEqual(expired, { kind: 'failed', code: 'token_expired' })
		assert.equal(f.calls.length, 0)
		assert.throws(() => parseCredentials('{"claudeAiOauth":{}}'), { message: 'no_token' })
		assert.throws(() => parseCredentials('not json'), { message: 'no_token' })
		assert.deepEqual(parseCredentials(JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: 5, refreshToken: 'r' } })), { accessToken: TOKEN, expiresAt: 5 })
	})
})

test('an answer without a readable window is a bad response, not a reading', () => {
	assert.equal(parseUsageResponse({ five_hour: { utilization: 3 }, seven_day: null }, NOW), null)
	assert.equal(parseUsageResponse({ five_hour: { utilization: 140, resets_at: '2026-11-28T20:00:00Z' } }, NOW), null)
	assert.deepEqual(parseUsageResponse({ seven_day: ANSWER.seven_day }, NOW), { at: NOW, seven_day: { used_percentage: 97, resets_at: Date.parse('2026-11-30T07:00:00Z') } })
})

test('the freshest reading of each window wins, whatever its source, and a usage API reading holds for 15 minutes', () => {
	const lines = [{ at: NOW, five_hour: { used_percentage: 13, resets_at: NOW + 3 * 60 * MIN }, seven_day: { used_percentage: 97, resets_at: NOW + 2 * 24 * 60 * MIN } }]
	const api = usageApiSamples(lines, 'acct', NOW)
	const statusline: WindowSample[] = [{ provider: 'claude', account: 'acct', windowMinutes: 300, at: NOW - 30 * MIN, usedPercent: 9, resetsAt: NOW + 3 * 60 * MIN, source: 'statusline' }]
	const merged = mergeClaudeSamples(statusline, api, [])!
	const source = claudeWindowsSource(merged, NOW + MIN)
	assert.deepEqual([source.fiveHour, source.weekly], ['usage_api', 'usage_api'])
	const five = merged.filter((s) => s.windowMinutes === 300)
	const spend = indexSpend([{ at: NOW + 5 * MIN, costUsd: 20 }])
	assert.deepEqual(buildWindowBurndown(300, five, spend, NOW + 10 * MIN, 1).reading, { usedPercent: 13, at: NOW, source: 'usage_api' })
	assert.equal(buildWindowBurndown(300, five, spend, NOW + 20 * MIN, 1).reading, null, 'polled, so it does not hold past 15 minutes')
})

test('claude-usage-api parses enable, disable and status only', () => {
	assert.deepEqual(parseArgs(['claude-usage-api', 'enable']), { kind: 'claude-usage-api', action: 'enable' })
	assert.deepEqual(parseArgs(['claude-usage-api', 'status']), { kind: 'claude-usage-api', action: 'status' })
	assert.equal(parseArgs(['claude-usage-api']).kind, 'error')
	assert.equal(parseArgs(['claude-usage-api', 'enable', '--now']).kind, 'error')
})

test('a 5 h window that has not started is kept as a reading: Plan shows it idle, and opens one with the next local use', () => {
	for (const five of [null, { utilization: 0, resets_at: null }, { utilization: null, resets_at: null }]) {
		assert.deepEqual(parseUsageResponse({ ...ANSWER, five_hour: five }, NOW)?.five_hour, { used_percentage: 0, resets_at: null })
	}
	const line = parseUsageResponse({ ...ANSWER, five_hour: { utilization: 0, resets_at: null } }, NOW)!
	const five = usageApiSamples([line], 'acct', NOW).filter((s) => s.windowMinutes === 300)
	assert.equal(five[0]!.resetsAt, NOW + 300 * MIN)
	// The 16% window before it ended at NOW - 60 min; local use since then came before the "not started" answer.
	const older: WindowSample = { provider: 'claude', account: 'acct', windowMinutes: 300, at: NOW - 3 * 60 * MIN, usedPercent: 16, resetsAt: NOW - 60 * MIN, source: 'usage_api' }
	const before = indexSpend([{ at: NOW - 30 * MIN, costUsd: 1.44 }])
	const idle = buildWindowBurndown(300, [older, ...five], before, NOW + 10 * MIN, null)
	assert.deepEqual([idle.status, idle.spentUsd], ['idle', null])
	const after = indexSpend([{ at: NOW - 30 * MIN, costUsd: 1.44 }, { at: NOW + 5 * MIN, costUsd: 2 }])
	const opened = buildWindowBurndown(300, [older, ...five], after, NOW + 10 * MIN, null)
	assert.deepEqual([opened.startsAt, opened.resetKnown, opened.spentUsd], [NOW + 5 * MIN, false, 2])
})

test('a "not started" answer survives the file round trip', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: fakeFetch(() => json({ ...ANSWER, five_hour: { utilization: 0, resets_at: null } })).fetch, readToken: token })
		assert.deepEqual(readUsageApiLines(home)[0]!.five_hour, { used_percentage: 0, resets_at: null })
	})
})

/** The `limits` list of a real answer, trimmed and synthetic: the all-models weekly window and a weekly cap on one model. */
const LIMITS = [
	{ kind: 'weekly_all', group: 'weekly', percent: 28, resets_at: '2026-11-30T06:59:59.695209+00:00', scope: null, is_active: true, percent_precise: 27.7 },
	{ kind: 'weekly_scoped', group: 'weekly', percent: 20, resets_at: '2026-11-30T06:59:59.695366+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: false, percent_precise: 19.6 },
]

test('a weekly cap on one model is kept from limits[], survives the file round trip, and a change of it adds a line', async () => {
	await withHome(async (home) => {
		await writeUsageApiEnabled(home, true)
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW, fetch: fakeFetch(() => json({ ...ANSWER, limits: LIMITS })).fetch, readToken: token })
		const reset = Date.parse('2026-11-30T07:00:00Z')
		assert.deepEqual(readUsageApiLines(home)[0]!.model_weekly, [{ model: 'Fable', used_percentage: 19.6, resets_at: reset }])
		assert.deepEqual(usageApiModelCaps(readUsageApiLines(home), NOW + MIN), { at: NOW, source: 'usage_api', caps: [{ model: 'Fable', usedPercent: 19.6, resetsAt: reset }] })
		const more = LIMITS.map((l) => (l.kind === 'weekly_scoped' ? { ...l, percent_precise: 25 } : l))
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 6 * MIN, fetch: fakeFetch(() => json({ ...ANSWER, limits: more })).fetch, readToken: token })
		assert.equal(readUsageApiLines(home).length, 2, 'the windows held still, the cap moved: a new line')
		assert.equal(usageApiModelCaps(readUsageApiLines(home), NOW + 7 * MIN)!.caps[0]!.usedPercent, 25)
		await refreshClaudeUsageApi({ ledgerHome: home, nowMs: NOW + 12 * MIN, fetch: fakeFetch(() => json({ ...ANSWER, five_hour: { ...ANSWER.five_hour, utilization: 20 } })).fetch, readToken: token })
		assert.equal(usageApiModelCaps(readUsageApiLines(home), NOW + 13 * MIN), null, 'a newest answer without limits brings no older cap back')
	})
})

test('an answer without limits stores no cap list, and a cap list with odd entries keeps only the readable ones', () => {
	assert.equal(parseUsageResponse(ANSWER, NOW)!.model_weekly, undefined)
	const odd = [
		...LIMITS,
		{ kind: 'weekly_scoped', percent: 140, resets_at: '2026-11-30T07:00:00Z', scope: { model: { display_name: 'Opus' } } },
		{ kind: 'weekly_scoped', percent: 5, resets_at: '2026-11-30T07:00:00Z', scope: { model: { display_name: '<script>' } } },
		{ kind: 'weekly_scoped', percent: 5, resets_at: '2026-11-01T07:00:00Z', scope: { model: { display_name: 'Sonnet' } } },
		{ kind: 'weekly_scoped', percent: 5, resets_at: '2026-11-30T07:00:00Z', scope: { surface: 'chat' } },
	]
	assert.deepEqual(parseUsageResponse({ ...ANSWER, limits: odd }, NOW)!.model_weekly!.map((c) => c.model), ['Fable'])
	assert.deepEqual(parseUsageResponse({ ...ANSWER, limits: [] }, NOW)!.model_weekly, [])
})
