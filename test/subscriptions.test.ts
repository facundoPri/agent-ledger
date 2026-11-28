import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openOpencode, opencodeEnabled, resolveOpencodeDir } from '../src/adapters/opencode.ts'
import {
	claudePlanLabel,
	codexbarAccountSamples,
	detectSubscriptions,
	INACTIVE_AFTER_MS,
	NO_SUBSCRIPTION_SOURCES,
	parseClaudeAccount,
	readClaudeAccount,
	readSubscriptionSources,
	type Subscription,
	type SubscriptionSources,
	WINDOW_LOOKBACK_MS,
} from '../src/adapters/subscriptions.ts'
import type { Provider, WindowSample } from '../src/domain.ts'
import { CacheStore } from '../src/store.ts'
import { syncCache, syncOpencodeCache } from '../src/sync.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 10, 27, 12, 0)

const SECRET_EMAIL = 'someone.private@example.test'
const SECRET_UUID = '0f0f0f0f-aaaa-bbbb-cccc-1234567890ab'
const SECRET_NAME = 'Private Person Name'

function oauth(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		oauthAccount: {
			accountUuid: SECRET_UUID,
			emailAddress: SECRET_EMAIL,
			fullName: SECRET_NAME,
			displayName: SECRET_NAME,
			organizationName: 'Private Org',
			organizationType: 'claude_max',
			organizationRateLimitTier: 'default_claude_max_20x',
			seatTier: null,
			planDisplayName: 'Ultra',
			...extra,
		},
	}
}

function sample(provider: Provider, account: string, windowMinutes: 300 | 10080, at: number, extra: Partial<WindowSample> = {}): WindowSample {
	return { provider, account, windowMinutes, at, usedPercent: 10, resetsAt: at + windowMinutes * 60_000, source: provider === 'codex' ? 'codex_rollout' : 'codexbar', ...extra }
}

function sources(partial: Partial<SubscriptionSources> = {}): SubscriptionSources {
	return { ...NO_SUBSCRIPTION_SOURCES, ...partial }
}

function detect(input: { sources?: SubscriptionSources; codex?: WindowSample[]; requests?: [Provider, number][]; capUsd?: number | null }): readonly Subscription[] {
	return detectSubscriptions({
		nowMs: NOW,
		sources: input.sources ?? sources(),
		codexSamples: input.codex ?? [],
		lastRequestAt: new Map(input.requests ?? []),
		capUsd: input.capUsd ?? null,
	})
}

const claudeAccount = () => parseClaudeAccount(oauth())

function withTempDir<T>(run: (root: string) => T | Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-subscriptions-'))
	return Promise.resolve(run(root)).finally(() => rmSync(root, { recursive: true, force: true }))
}

// ---------- labels ----------

test('the Claude label comes from plan type and tier, never from the email, the name or the organization', () => {
	assert.equal(claudePlanLabel({ planType: 'claude_max', tier: 'default_claude_max_20x', seatTier: null }), 'Max 20x')
	assert.equal(claudePlanLabel({ planType: 'claude_max', tier: 'default_claude_max_5x', seatTier: null }), 'Max 5x')
	assert.equal(claudePlanLabel({ planType: 'claude_pro', tier: 'default_claude_ai', seatTier: null }), 'Pro')
	assert.equal(claudePlanLabel({ planType: 'claude_enterprise', tier: null, seatTier: null }), 'Enterprise')
	assert.equal(claudePlanLabel({ planType: 'claude_team', tier: 'default_raven', seatTier: 'premium' }), 'Team Premium')
	assert.equal(claudePlanLabel({ planType: null, tier: null, seatTier: null }), 'Claude')
	assert.equal(claudePlanLabel({ planType: 'claude_new_plan', tier: null, seatTier: null }), 'New Plan')
	assert.equal(claudePlanLabel({ planType: 'claude_constructor', tier: null, seatTier: null }), 'Constructor')
})

test('nothing from the login reaches a subscription: no email, id, name or organization', () => {
	const account = parseClaudeAccount(oauth())!
	const subs = detect({ sources: sources({ claudeAccount: account }), requests: [['claude', NOW - HOUR]] })
	const text = JSON.stringify(subs)
	for (const secret of [SECRET_EMAIL, SECRET_UUID, SECRET_NAME, 'Private Org', 'Ultra']) assert.ok(!text.includes(secret), `${secret} leaked`)
	assert.equal(subs[0]?.label, 'Max 20x')
	assert.equal(subs[0]?.planType, 'claude_max')
})

test('free text in the login never becomes a plan type, tier or label', () => {
	const account = parseClaudeAccount(oauth({ organizationType: `${SECRET_EMAIL}`, organizationRateLimitTier: 'has spaces', seatTier: 'x'.repeat(200) }))!
	assert.deepEqual([account.planType, account.tier, account.seatTier], [null, null, null])
	assert.equal(claudePlanLabel(account), 'Claude')
})

test('a missing or empty oauthAccount is no account', () => {
	assert.equal(parseClaudeAccount({}), null)
	assert.equal(parseClaudeAccount({ oauthAccount: {} }), null)
	assert.equal(parseClaudeAccount(null), null)
})

// ---------- kinds ----------

test('windows when any reading is in the last 14 days; an older reading is not a window', () => {
	const recent = sample('claude', 'k', 300, NOW - 13 * DAY)
	const old = sample('claude', 'k', 10080, NOW - 15 * DAY)
	const [sub] = detect({ sources: sources({ claudeAccount: claudeAccount(), codexbarSamples: [recent, old] }) })
	assert.equal(sub?.kind, 'windows')
	assert.deepEqual(sub?.windows, [300], 'only the window read in the last 14 days counts')

	const [stale] = detect({ sources: sources({ claudeAccount: claudeAccount(), codexbarSamples: [sample('claude', 'k', 300, NOW - WINDOW_LOOKBACK_MS - 1)] }) })
	assert.equal(stale?.kind, 'payg')
	assert.deepEqual(stale?.windows, [])
})

test('monthly: a cap and no windows, for a company seat found only through its login (fixture, no real enterprise sample exists)', () => {
	const enterprise = parseClaudeAccount(oauth({ organizationType: 'claude_enterprise', organizationRateLimitTier: 'default_claude_ai', seatTier: null }))
	const input = { sources: sources({ claudeAccount: enterprise }), requests: [['claude', NOW - 2 * HOUR]] as [Provider, number][] }
	const [withCap] = detect({ ...input, capUsd: 1500 })
	assert.deepEqual([withCap?.kind, withCap?.capUsd, withCap?.label, withCap?.inactive], ['monthly', 1500, 'Enterprise', false])
	assert.deepEqual(withCap?.windows, [])
	const [noCap] = detect(input)
	assert.deepEqual([noCap?.kind, noCap?.capUsd], ['payg', null])
})

test('a cap does not turn a plan with windows into monthly, and it does not turn opencode into a plan', () => {
	const subs = detect({
		sources: sources({
			claudeAccount: claudeAccount(),
			codexbarSamples: [sample('claude', 'k', 300, NOW - HOUR)],
			opencode: { lastActivityAt: NOW - DAY, costUsd: 18.3, requests: 4 },
		}),
		capUsd: 1500,
	})
	assert.deepEqual(subs.map((s) => [s.harness, s.kind, s.capUsd]), [['claude', 'windows', null], ['opencode', 'payg', null]])
})

test('the cap belongs to one subscription: the active plan without windows that answered most recently', () => {
	const codexOnlyRequests: [Provider, number][] = [['claude', NOW - 3 * DAY], ['codex', NOW - HOUR]]
	const subs = detect({ sources: sources({ claudeAccount: claudeAccount() }), requests: codexOnlyRequests, capUsd: 800 })
	assert.deepEqual(subs.map((s) => [s.harness, s.kind]), [['claude', 'payg'], ['codex', 'monthly']])
	assert.equal(subs.filter((s) => s.kind === 'monthly').length, 1)
})

test('a windowed plan gone stale never takes the cap, whether an old account or a side bucket', () => {
	const subs = detect({
		sources: sources({ claudeAccount: claudeAccount(), codexbarSamples: [sample('claude', 'old', 300, NOW - 20 * DAY), sample('claude', 'new', 300, NOW - HOUR)] }),
		codex: [sample('codex', 'codex', 300, NOW - HOUR, { limitId: 'codex' }), sample('codex', 'codex', 10080, NOW - 20 * DAY, { limitId: 'codex_spark' })],
		requests: [['claude', NOW - HOUR]],
		capUsd: 1500,
	})
	assert.deepEqual(subs.map((s) => [s.harness, s.limitBucket, s.kind]), [
		['claude', 'default', 'windows'],
		['claude', 'default', 'payg'],
		['codex', 'codex', 'windows'],
		['codex', 'codex_spark', 'payg'],
	])
})

test('a Codex subscription id does not depend on the Claude login', () => {
	const requests: [Provider, number][] = [['codex', NOW - HOUR]]
	const withLogin = detect({ sources: sources({ claudeAccount: claudeAccount() }), requests })
	const without = detect({ requests })
	assert.equal(withLogin.find((s) => s.harness === 'codex')?.id, without.find((s) => s.harness === 'codex')?.id)
})

test('an inactive plan never takes the cap', () => {
	const subs = detect({ sources: sources({ claudeAccount: claudeAccount() }), requests: [['claude', NOW - 40 * DAY]], capUsd: 800 })
	assert.deepEqual([subs[0]?.kind, subs[0]?.inactive], ['payg', true])
})

// ---------- inactive ----------

test('inactive is a flag at 30 days of no activity; the subscription stays in the list', () => {
	const limit = detect({ sources: sources({ opencode: { lastActivityAt: NOW - INACTIVE_AFTER_MS, costUsd: 1, requests: 1 } }) })
	assert.equal(limit[0]?.inactive, false, 'exactly 30 days is still active')
	const past = detect({ sources: sources({ opencode: { lastActivityAt: NOW - INACTIVE_AFTER_MS - 1, costUsd: 18.3, requests: 1 } }) })
	assert.deepEqual([past.length, past[0]?.inactive, past[0]?.ownCostUsd], [1, true, 18.3])
	const never = detect({ sources: sources({ opencode: { lastActivityAt: null, costUsd: 0, requests: 0 } }) })
	assert.equal(never[0]?.inactive, true)
})

// ---------- accounts and buckets ----------

test('Codex: one subscription per limit bucket, the plan from rate_limits.plan_type', () => {
	const subs = detect({
		codex: [
			sample('codex', 'codex', 300, NOW - HOUR, { limitId: 'codex', planType: 'pro' }),
			sample('codex', 'codex', 10080, NOW - HOUR, { limitId: 'codex', planType: 'pro' }),
			sample('codex', 'codex', 10080, NOW - 2 * HOUR, { limitId: 'codex_spark', planType: 'pro' }),
		],
		requests: [['codex', NOW - 30 * 60_000]],
	})
	assert.deepEqual(
		subs.map((s) => [s.harness, s.limitBucket, s.label, s.planType, s.kind, s.windows]),
		[
			['codex', 'codex', 'Pro', 'pro', 'windows', [300, 10080]],
			['codex', 'codex_spark', 'Pro (codex_spark)', 'pro', 'windows', [10080]],
		],
	)
	assert.equal(new Set(subs.map((s) => s.id)).size, 2)
})

test('Codex follows a plan change: the newest reading names the plan', () => {
	const [sub] = detect({
		codex: [sample('codex', 'codex', 300, NOW - 5 * DAY, { limitId: 'codex', planType: 'plus' }), sample('codex', 'codex', 300, NOW - HOUR, { limitId: 'codex', planType: 'pro' })],
	})
	assert.equal(sub?.label, 'Pro')
})

test('Claude: every CodexBar account is a subscription, only the newest one carries the login and the requests', () => {
	const current = sample('claude', 'acct-current', 300, NOW - HOUR)
	const older = sample('claude', 'acct-older', 300, NOW - 33 * DAY)
	const subs = detect({ sources: sources({ claudeAccount: claudeAccount(), codexbarSamples: [older, current] }), requests: [['claude', NOW - 10 * 60_000]] })
	assert.equal(subs.length, 2)
	const [first, second] = subs
	assert.deepEqual([first?.label, first?.kind, first?.inactive], ['Max 20x', 'windows', false])
	assert.deepEqual([second?.label, second?.kind, second?.inactive, second?.planType], ['Claude', 'payg', true, null])
	assert.notEqual(first?.account, second?.account)
	for (const sub of subs) assert.ok(!JSON.stringify(sub).includes('acct-'), 'the CodexBar key is not shown')
})

test('Claude without CodexBar is still found through its login', () => {
	const [sub] = detect({ sources: sources({ claudeAccount: claudeAccount() }) })
	assert.deepEqual([sub?.harness, sub?.label, sub?.kind, sub?.inactive, sub?.lastActivityAt], ['claude', 'Max 20x', 'payg', true, null])
})

test('Antigravity comes from its CodexBar history, with the plan unknown', () => {
	const [sub] = detect({ sources: sources({ codexbarSamples: [sample('gemini', 'ag', 300, NOW - HOUR), sample('gemini', 'ag', 10080, NOW - HOUR)] }) })
	assert.deepEqual([sub?.harness, sub?.label, sub?.kind, sub?.windows, sub?.planType], ['gemini', 'Antigravity', 'windows', [300, 10080], null])
})

test('a harness with requests and no plan source still shows, with the harness name', () => {
	const subs = detect({ requests: [['codex', NOW - HOUR]] })
	assert.deepEqual(subs.map((s) => [s.harness, s.label, s.kind]), [['codex', 'Codex', 'payg']])
})

test('opencode is pay per token with its own cost', () => {
	const [sub] = detect({ sources: sources({ opencode: { lastActivityAt: NOW - 3 * DAY, costUsd: 18.3, requests: 1247 } }) })
	assert.deepEqual([sub?.harness, sub?.label, sub?.kind, sub?.ownCostUsd, sub?.windows], ['opencode', 'opencode', 'payg', 18.3, []])
})

test('a CodexBar file yields the windows of every account, and skips quotas that are not 5 h or weekly', () => {
	const entry = (at: string, used: number) => ({ capturedAt: at, resetsAt: '2026-11-27T17:00:00Z', usedPercent: used })
	const raw = {
		preferredAccountKey: 'a',
		accounts: {
			a: [{ name: 'session', windowMinutes: 300, entries: [entry('2026-11-27T11:00:00Z', 5)] }, { name: 'antigravityGemini', windowMinutes: 0, entries: [entry('2026-11-27T11:00:00Z', 75)] }],
			b: [{ name: 'weekly', windowMinutes: 10080, entries: [entry('2026-10-26T03:00:00Z', 52)] }],
			c: [],
		},
	}
	const samples = codexbarAccountSamples('gemini', raw)
	assert.deepEqual(samples.map((s) => [s.account, s.windowMinutes, s.provider]).sort(), [['a', 300, 'gemini'], ['b', 10080, 'gemini']])
})

// ---------- reading the machine ----------

test('readSubscriptionSources reads the login, CodexBar and opencode from explicit paths, and an explicit missing path fails loudly', async () => {
	await withTempDir((root) => {
		writeFileSync(join(root, 'claude.json'), JSON.stringify(oauth({ organizationType: 'claude_pro', organizationRateLimitTier: 'default_claude_ai' })))
		mkdirSync(join(root, 'cb'))
		const entry = { capturedAt: '2026-11-27T11:00:00Z', resetsAt: '2026-11-27T16:00:00Z', usedPercent: 5 }
		writeFileSync(join(root, 'cb', 'claude.json'), JSON.stringify({ accounts: { k: [{ windowMinutes: 300, entries: [entry] }] } }))
		const db = makeOpencode(join(root, 'oc'), [{ id: 'ses_a', parent: null, created: NOW - DAY, messages: [{ id: 'msg_a', created: NOW - DAY, cost: 0.5, tokens: { input: 10, output: 2, reasoning: 1, read: 0, write: 0 } }] }])
		db.close()
		const result = readSubscriptionSources({ claudeJsonPath: join(root, 'claude.json'), codexbarDir: join(root, 'cb'), opencodeDir: join(root, 'oc') })
		assert.equal(result.error, null)
		assert.equal(result.sources.claudeAccount?.planType, 'claude_pro')
		assert.equal(result.sources.codexbarSamples.length, 1)
		assert.deepEqual([result.sources.opencode?.requests, result.sources.opencode?.costUsd], [1, 0.5])

		const missing = readSubscriptionSources({ claudeJsonPath: join(root, 'nope.json'), codexbarDir: join(root, 'cb'), opencodeDir: join(root, 'oc') })
		assert.match(missing.error ?? '', /Claude account file not found/)
		assert.equal(missing.sources.opencode?.requests, 1, 'one source failing leaves the others')
	})
})

test('naming only a CodexBar directory never reads the real login or the real opencode database, but naming them does', async () => {
	await withTempDir((root) => {
		mkdirSync(join(root, 'cb'))
		const bare = readSubscriptionSources({ codexbarDir: join(root, 'cb') })
		assert.deepEqual([bare.sources.claudeAccount, bare.sources.opencode, bare.error], [null, null, null])
		const previous = process.env.AGENT_LEDGER_OPENCODE_DIR
		process.env.AGENT_LEDGER_OPENCODE_DIR = join(root, 'missing')
		try {
			assert.match(readSubscriptionSources({ codexbarDir: join(root, 'cb') }).error ?? '', /opencode data directory not found/)
		} finally {
			if (previous === undefined) delete process.env.AGENT_LEDGER_OPENCODE_DIR
			else process.env.AGENT_LEDGER_OPENCODE_DIR = previous
		}
	})
})

test('a torn .claude.json fails without quoting the file', async () => {
	await withTempDir((root) => {
		writeFileSync(join(root, 'claude.json'), `{"oauthAccount":{"emailAddress":"${SECRET_EMAIL}`)
		assert.throws(
			() => readClaudeAccount({ claudeJsonPath: join(root, 'claude.json') }),
			(error: Error) => /not valid JSON/.test(error.message) && !error.message.includes(SECRET_EMAIL),
		)
	})
})

test('a synthetic Claude directory never reads the real login or the real opencode directory', () => {
	assert.equal(readClaudeAccount({ claudeDir: '/nonexistent-claude-dir' }, {}), null)
	assert.equal(opencodeEnabled({ claudeDir: '/x' }, {}), false)
	assert.equal(opencodeEnabled({ claudeDir: '/x', opencodeDir: '/y' }, {}), true)
	assert.equal(opencodeEnabled({}, {}), true)
	assert.equal(opencodeEnabled({}, { AGENT_LEDGER_CLAUDE_DIR: '/x' }), false)
})

// ---------- opencode adapter ----------

interface FixtureMessage {
	readonly id: string
	readonly created: number
	readonly role?: string
	readonly model?: string
	readonly variant?: string
	readonly cost?: number
	readonly cwd?: string
	readonly tokens?: { input: number; output: number; reasoning: number; read: number; write: number }
}
interface FixtureSession {
	readonly id: string
	readonly parent: string | null
	readonly created: number
	readonly updated?: number
	readonly messages: readonly FixtureMessage[]
}

/** A database with the columns the adapter reads; message text is a marker the adapter must never return. */
function makeOpencode(dir: string, sessions: readonly FixtureSession[]): DatabaseSync {
	mkdirSync(dir, { recursive: true })
	const db = new DatabaseSync(join(dir, 'opencode.db'))
	db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, title TEXT);
		CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
	for (const session of sessions) {
		db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)').run(session.id, session.parent, session.created, session.updated ?? session.created, 'PRIVATE TITLE')
		for (const message of session.messages) {
			const role = message.role ?? 'assistant'
			const t = message.tokens
			const data =
				role === 'assistant'
					? {
							role,
							modelID: message.model ?? 'vendor/model-a',
							providerID: 'openrouter',
							variant: message.variant,
							cost: message.cost ?? 0,
							path: { cwd: message.cwd ?? '/work/synthetic', root: '/work' },
							tokens: { total: 0, input: t?.input ?? 0, output: t?.output ?? 0, reasoning: t?.reasoning ?? 0, cache: { read: t?.read ?? 0, write: t?.write ?? 0 } },
							time: { created: message.created },
							summary: 'PRIVATE PROMPT TEXT',
						}
					: { role, summary: { title: 'PRIVATE PROMPT TEXT' } }
			db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(message.id, session.id, message.created, message.created, JSON.stringify(data))
		}
	}
	return db
}

test('opencode: a session is a thread, an assistant message is a request, and the cost is opencode\'s own', async () => {
	await withTempDir((root) => {
		makeOpencode(join(root, 'oc'), [
			{
				id: 'ses_main',
				parent: null,
				created: 1000,
				messages: [
					{ id: 'msg_u', created: 1001, role: 'user' },
					{ id: 'msg_1', created: 1002, cost: 0.25, variant: 'max', cwd: '/work/a', tokens: { input: 100, output: 20, reasoning: 5, read: 300, write: 40 } },
					{ id: 'msg_zero', created: 1003, tokens: { input: 0, output: 0, reasoning: 0, read: 0, write: 0 } },
					{ id: 'msg_2', created: 1004, model: 'vendor/model-b', cost: 0, tokens: { input: 7, output: 1, reasoning: 0, read: 0, write: 0 } },
				],
			},
			{ id: 'ses_child', parent: 'ses_main', created: 2000, messages: [{ id: 'msg_c', created: 2001, cost: 1.5, tokens: { input: 1, output: 1, reasoning: 0, read: 0, write: 0 } }] },
		]).close()
		const reader = openOpencode({ opencodeDir: join(root, 'oc') })!
		try {
			const sessions = reader.discover()
			assert.deepEqual(sessions.map((s) => [s.relPath, s.size]), [['opencode/ses_child', 1], ['opencode/ses_main', 3]])
			const main = reader.parse(sessions.find((s) => s.sessionId === 'ses_main')!)!
			assert.deepEqual([main.thread.provider, main.thread.source, main.thread.parent, main.thread.startedAt], ['opencode', 'opencode', null, 1000])
			assert.deepEqual(main.requests.map((r) => [r.id, r.seq, r.at, r.model, r.effort, r.cwd]), [
				['msg_1', 0, 1002, 'vendor/model-a', 'max', '/work/a'],
				['msg_2', 1, 1004, 'vendor/model-b', undefined, '/work/synthetic'],
			])
			assert.deepEqual(main.requests[0]?.tokens, { uncached: 100, cacheRead: 300, cacheWrite5m: 40, cacheWrite1h: 0, output: 25, reasoning: 5 }, 'output includes reasoning, as Codex does')
			assert.deepEqual(main.costStates.map((c) => c.costUsd), [0.25, 0])
			assert.equal(reader.parse(sessions.find((s) => s.sessionId === 'ses_child')!)!.thread.source, 'subagent')
			assert.ok(!JSON.stringify(main).includes('PRIVATE'), 'no prompt or title text is read')
			assert.deepEqual(reader.summary(), { lastActivityAt: 2001, costUsd: 1.75, requests: 4 })
		} finally {
			reader.close()
		}
	})
})

test('opencode: a torn message row and an edited message do not hide the rest or the change', async () => {
	await withTempDir((root) => {
		const db = makeOpencode(join(root, 'oc'), [{ id: 'ses_a', parent: null, created: 1000, messages: [{ id: 'msg_ok', created: 1001, cost: 2, tokens: { input: 10, output: 2, reasoning: 0, read: 0, write: 0 } }] }])
		db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('msg_torn', 'ses_a', 1002, 1002, '{"role":"assistant","cost":')
		const reader = openOpencode({ opencodeDir: join(root, 'oc') })!
		try {
			const [before] = reader.discover()
			assert.equal(before?.size, 1, 'the torn row is no assistant message')
			assert.deepEqual(reader.summary(), { lastActivityAt: 1001, costUsd: 2, requests: 1 })
			assert.deepEqual(reader.parse(before!)!.requests.map((r) => r.id), ['msg_ok'])
			// opencode fills a message in place: same count, the session row untouched, only the message's own time moves.
			db.prepare('UPDATE message SET time_updated = 5000 WHERE id = ?').run('msg_ok')
			const [after] = reader.discover()
			assert.deepEqual([after?.size, after?.mtimeMs], [1, 5000])
		} finally {
			reader.close()
			db.close()
		}
	})
})

test('opencode: an explicit missing or blank directory throws, a missing default is simply absent', async () => {
	await withTempDir((root) => {
		assert.throws(() => openOpencode({ opencodeDir: join(root, 'gone') }), /not found/)
		assert.throws(() => openOpencode({ opencodeDir: '  ' }), /not found/)
		assert.equal(openOpencode({ opencodeDir: root }), null, 'a directory without opencode.db is no opencode')
		assert.equal(resolveOpencodeDir({}, { XDG_DATA_HOME: '/data' }).dir, '/data/opencode')
	})
})

// ---------- opencode in the sync ----------

function cacheRows(ledger: string, sql: string): Record<string, unknown>[] {
	const db = new DatabaseSync(join(ledger, 'cache.db'), { readOnly: true })
	try {
		return db.prepare(sql).all().map((row) => ({ ...row }))
	} finally {
		db.close()
	}
}

test('opencode sync is incremental, re-reads a changed session, drops a removed one and keeps the other harnesses out of its way', async () => {
	await withTempDir(async (root) => {
		const dir = join(root, 'oc')
		const ledger = join(root, 'ledger')
		const claudeDir = join(root, 'claude')
		mkdirSync(claudeDir)
		const db = makeOpencode(dir, [
			{ id: 'ses_a', parent: null, created: 1000, messages: [{ id: 'msg_a1', created: 1001, cost: 2, tokens: { input: 10, output: 2, reasoning: 0, read: 0, write: 0 } }] },
			{ id: 'ses_b', parent: null, created: 2000, messages: [{ id: 'msg_b1', created: 2001, cost: 3, tokens: { input: 5, output: 1, reasoning: 0, read: 0, write: 0 } }] },
		])
		const store = new CacheStore({ ledgerHome: ledger })
		try {
			await syncCache({ store, claudeDir, opencodeDir: dir, includeJournal: false, orcaDir: join(root, 'orca') })
			assert.deepEqual(cacheRows(ledger, "SELECT provider, session_id FROM thread WHERE provider = 'opencode' ORDER BY session_id"), [
				{ provider: 'opencode', session_id: 'ses_a' },
				{ provider: 'opencode', session_id: 'ses_b' },
			])
			assert.deepEqual(cacheRows(ledger, "SELECT SUM(cs.cost_usd) AS usd FROM cost_state cs JOIN source_file sf ON sf.path = cs.source_path WHERE sf.provider = 'opencode'"), [{ usd: 5 }])
			assert.equal(cacheRows(ledger, "SELECT repo_resolution FROM thread WHERE provider = 'opencode'").length, 2)

			const again = await syncOpencodeCache(store, { claudeDir, opencodeDir: dir })
			assert.deepEqual([again.skipped, again.filesChanged], [false, 0])

			db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('msg_a2', 'ses_a', 1500, 1500, JSON.stringify({ role: 'assistant', modelID: 'vendor/model-a', cost: 4, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }))
			db.prepare('UPDATE session SET time_updated = 1500 WHERE id = ?').run('ses_a')
			db.prepare("DELETE FROM message WHERE session_id = 'ses_b'").run()
			db.prepare("DELETE FROM session WHERE id = 'ses_b'").run()
			const changed = await syncOpencodeCache(store, { claudeDir, opencodeDir: dir })
			assert.deepEqual([changed.filesChanged, changed.filesRemoved], [1, 1])
			assert.deepEqual(cacheRows(ledger, "SELECT session_id FROM thread WHERE provider = 'opencode'"), [{ session_id: 'ses_a' }])
			assert.deepEqual(cacheRows(ledger, "SELECT COUNT(*) AS n FROM request r JOIN thread t ON t.id = r.thread WHERE t.provider = 'opencode'"), [{ n: 2 }])
		} finally {
			store.close()
			db.close()
		}
	})
})

test('a locked or corrupt opencode.db skips the pass: the Claude sync succeeds and the cached opencode rows stay', async () => {
	await withTempDir(async (root) => {
		const dir = join(root, 'oc')
		const ledger = join(root, 'ledger')
		const claudeDir = join(root, 'claude')
		mkdirSync(claudeDir)
		makeOpencode(dir, [{ id: 'ses_a', parent: null, created: 1000, messages: [{ id: 'msg_a1', created: 1001, cost: 2, tokens: { input: 10, output: 2, reasoning: 0, read: 0, write: 0 } }] }]).close()
		const store = new CacheStore({ ledgerHome: ledger })
		try {
			const options = { store, claudeDir, opencodeDir: dir, includeJournal: false, orcaDir: join(root, 'orca') }
			await syncCache(options)
			writeFileSync(join(dir, 'opencode.db'), 'this is not a database'.repeat(100))
			await syncCache(options)
			assert.equal((await syncOpencodeCache(store, { claudeDir, opencodeDir: dir })).skipped, true)
			assert.deepEqual(cacheRows(ledger, "SELECT session_id FROM thread WHERE provider = 'opencode'"), [{ session_id: 'ses_a' }])
			assert.deepEqual(cacheRows(ledger, "SELECT COUNT(*) AS n FROM source_file WHERE provider = 'opencode'"), [{ n: 1 }])
		} finally {
			store.close()
		}
	})
})

test('an opencode.db that fails after the lock is taken changes no cached row and does not fail the sync', async () => {
	await withTempDir(async (root) => {
		const dir = join(root, 'oc')
		const ledger = join(root, 'ledger')
		const claudeDir = join(root, 'claude')
		mkdirSync(claudeDir)
		const message = (id: string, cost: number) => ({ id, created: 1001, cost, tokens: { input: 10, output: 2, reasoning: 0, read: 0, write: 0 } })
		const db = makeOpencode(dir, [
			{ id: 'ses_a', parent: null, created: 1000, messages: [message('msg_a1', 2)] },
			{ id: 'ses_b', parent: null, created: 2000, messages: [message('msg_b1', 3)] },
		])
		const store = new CacheStore({ ledgerHome: ledger })
		try {
			await syncCache({ store, claudeDir, opencodeDir: dir, includeJournal: false, orcaDir: join(root, 'orca') })
			// A change and a removal are pending, so the first listing says there is work; then the table vanishes under the lock.
			db.prepare("DELETE FROM message WHERE session_id = 'ses_b'").run()
			db.prepare("DELETE FROM session WHERE id = 'ses_b'").run()
			db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('msg_a2', 'ses_a', 1500, 1500, JSON.stringify({ role: 'assistant', modelID: 'vendor/model-a', cost: 4, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }))
			const lock = store.withWriteLock.bind(store)
			store.withWriteLock = ((run: Parameters<typeof lock>[0]) => {
				db.exec('ALTER TABLE message RENAME TO message_gone')
				return lock(run)
			}) as typeof store.withWriteLock
			const result = await syncOpencodeCache(store, { claudeDir, opencodeDir: dir })
			assert.equal(result.skipped, true)
			assert.deepEqual(cacheRows(ledger, "SELECT session_id FROM thread WHERE provider = 'opencode' ORDER BY session_id"), [{ session_id: 'ses_a' }, { session_id: 'ses_b' }])
			assert.deepEqual(cacheRows(ledger, "SELECT COUNT(*) AS n FROM request r JOIN thread t ON t.id = r.thread WHERE t.provider = 'opencode'"), [{ n: 2 }])
		} finally {
			store.close()
			db.close()
		}
	})
})

test('no prompt or title text reaches the cache', async () => {
	await withTempDir(async (root) => {
		const dir = join(root, 'oc')
		const claudeDir = join(root, 'claude')
		mkdirSync(claudeDir)
		makeOpencode(dir, [
			{ id: 'ses_a', parent: null, created: 1000, messages: [{ id: 'msg_u', created: 1000, role: 'user' }, { id: 'msg_a1', created: 1001, cost: 2, tokens: { input: 10, output: 2, reasoning: 0, read: 0, write: 0 } }] },
		]).close()
		const store = new CacheStore({ ledgerHome: join(root, 'ledger') })
		try {
			await syncCache({ store, claudeDir, opencodeDir: dir, includeJournal: false, orcaDir: join(root, 'orca') })
		} finally {
			store.close()
		}
		const bytes = readFileSync(join(root, 'ledger', 'cache.db')).toString('latin1')
		assert.ok(bytes.includes('ses_a'), 'the session is cached')
		assert.ok(!bytes.includes('PRIVATE'), 'no title or prompt text is cached')
	})
})

test('opencode sync is off for a synthetic Claude directory and fails on an explicit missing directory', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		mkdirSync(claudeDir)
		const store = new CacheStore({ ledgerHome: join(root, 'ledger') })
		try {
			await syncCache({ store, claudeDir, includeJournal: false, orcaDir: join(root, 'orca') })
			assert.equal((await syncOpencodeCache(store, { claudeDir })).skipped, true)
			await assert.rejects(syncOpencodeCache(store, { claudeDir, opencodeDir: join(root, 'gone') }), /not found/)
		} finally {
			store.close()
		}
	})
})
