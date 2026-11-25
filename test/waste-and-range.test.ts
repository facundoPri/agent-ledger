import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { formatWasteView, parseArgs, runCli } from '../src/cli.ts'
import type {
	Addition,
	Catalog,
	ModelId,
	Request,
	RequestId,
	SkillInvocation,
	Thread,
	ThreadId,
} from '../src/domain.ts'
import type { PriceSnapshot } from '../src/engine/cost.ts'
import { analyzeLedger } from '../src/engine/ledger.ts'
import { computeEffectiveSpan, resolveTimeRange, scaleUsdPerWeek } from '../src/engine/range.ts'
import { analyzeSkills } from '../src/engine/skills.ts'
import { analyzeTools } from '../src/engine/tools.ts'
import { analyzeWaste } from '../src/engine/waste.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { syncCache } from '../src/sync.ts'
import { buildWasteView } from '../src/views.ts'
import { SENTINEL_PRIVATE } from './fixtures/make.ts'

const SNAPSHOTS: readonly PriceSnapshot[] = loadPriceSnapshots()
const DAY_MS = 24 * 60 * 60 * 1_000
const HOUR_MS = 60 * 60 * 1_000
const MIN_MS = 60 * 1_000

function makeThread(id: string, source: 'main' | 'subagent', startedAt: number): Thread {
	return {
		id: id as ThreadId,
		provider: 'claude',
		sessionId: id,
		parent: null,
		agentType: source === 'subagent' ? 'Explore' : null,
		source,
		startedAt,
		file: `${id}.jsonl`,
	}
}

function makeRequest(opts: {
	readonly id: string
	readonly thread: string
	readonly seq: number
	readonly at: number
	readonly model?: string
	readonly uncached?: number
	readonly cacheRead?: number
	readonly cacheWrite5m?: number
	readonly cacheWrite1h?: number
	readonly output?: number
	readonly segment?: number
	readonly skill?: string | null
}): Request {
	return {
		id: opts.id as RequestId,
		thread: opts.thread as ThreadId,
		seq: opts.seq,
		segment: opts.segment ?? 0,
		at: opts.at,
		model: (opts.model ?? 'claude-opus-5-5') as ModelId,
		tokens: {
			uncached: opts.uncached ?? 0,
			cacheRead: opts.cacheRead ?? 0,
			cacheWrite5m: opts.cacheWrite5m ?? 0,
			cacheWrite1h: opts.cacheWrite1h ?? 0,
			output: opts.output ?? 200,
			reasoning: 0,
		},
		usageTrust: 'exact',
		skill: opts.skill ?? null,
		branch: 'main',
		cwd: '/tmp/synthetic',
		replayOf: null,
		window: null,
		nonThinkingOutputChars: 800,
	}
}

function makeAddition(opts: {
	readonly thread: string
	readonly seq: number
	readonly kind: Addition['kind']
	readonly name?: string | null
	readonly key?: string | null
	readonly toolUseId?: string | null
	readonly chars: number
	readonly callChars?: number
}): Addition {
	return {
		thread: opts.thread as ThreadId,
		seq: opts.seq,
		kind: opts.kind,
		name: opts.name ?? null,
		key: opts.key ?? null,
		toolUseId: opts.toolUseId ?? null,
		chars: opts.chars,
		callChars: opts.callChars ?? 0,
		image: false,
		persisted: false,
	}
}

function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-pr8-test-'))
	return fn(root).finally(() => {
		rmSync(root, { recursive: true, force: true })
	})
}

async function captureCli(
	argv: readonly string[],
	options?: {
		readonly claudeDir?: string
		readonly ledgerHome?: string
		readonly nowMs?: number
	},
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
	const stdout: string[] = []
	const stderr: string[] = []
	const code = await runCli(
		argv,
		{
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		},
		options,
	)
	return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
}

function stripVolatileFields(rawJson: string): unknown {
	const parsed = JSON.parse(rawJson) as Record<string, unknown>
	const { generatedAt: _g, ...rest } = parsed
	return rest
}

test('resolveTimeRange validates presets, strict ISO dates/timestamps, date-only inclusive end, and invalid bounds', () => {
	const now = Date.UTC(2026, 10, 25, 12, 0, 0)

	const rAll = resolveTimeRange({}, now)
	assert.equal(rAll.ok, true)
	if (rAll.ok) {
		assert.equal(rAll.range.preset, 'all')
		assert.equal(rAll.range.sinceMs, null)
		assert.equal(rAll.range.untilMs, null)
		assert.equal(rAll.range.label, 'all')
	}

	const r7d = resolveTimeRange({ since: '7d' }, now)
	assert.equal(r7d.ok, true)
	if (r7d.ok) {
		assert.equal(r7d.range.preset, '7d')
		assert.equal(r7d.range.sinceMs, now - 7 * DAY_MS)
		assert.equal(r7d.range.untilMs, null)
		assert.equal(r7d.range.explicitDays, 7)
	}

	const rIso = resolveTimeRange({ since: '2026-11-01', until: '2026-11-14' }, now)
	assert.equal(rIso.ok, true)
	if (rIso.ok) {
		assert.equal(rIso.range.kind, 'custom')
		assert.equal(rIso.range.sinceMs, Date.UTC(2026, 10, 1, 0, 0, 0, 0))
		assert.equal(rIso.range.untilMs, Date.UTC(2026, 10, 14, 23, 59, 59, 999))
		const span = computeEffectiveSpan({
			range: rIso.range,
			earliestObservedAt: null,
			latestObservedAt: null,
			nowMs: now,
		})
		assert.equal(span.spanDays, 14)
		assert.equal(span.spanWeeks, 2)
	}

	// Equivalent inclusive ends (--until YYYY-MM-DD vs --until YYYY-MM-DDT23:59:59.999Z) produce identical spans.
	const rDayDate = resolveTimeRange({ since: '2026-11-25', until: '2026-11-25' }, now)
	const rDayTs = resolveTimeRange({ since: '2026-11-25', until: '2026-11-25T23:59:59.999Z' }, now)
	assert.equal(rDayDate.ok, true)
	assert.equal(rDayTs.ok, true)
	if (rDayDate.ok && rDayTs.ok) {
		const s1 = computeEffectiveSpan({ range: rDayDate.range, earliestObservedAt: null, latestObservedAt: null, nowMs: now })
		const s2 = computeEffectiveSpan({ range: rDayTs.range, earliestObservedAt: null, latestObservedAt: null, nowMs: now })
		assert.equal(s1.spanDays, 1)
		assert.equal(s2.spanDays, 1)
		assert.equal(s1.spanWeeks, 1 / 7)
		assert.equal(s2.spanWeeks, 1 / 7)
	}

	// ISO years below 0100 retain their exact year and pass calendar validation.
	const rEarly = resolveTimeRange({ since: '0099-01-01', until: '0099-01-02' }, now)
	assert.equal(rEarly.ok, true)
	if (rEarly.ok) {
		assert.equal(new Date(rEarly.range.sinceMs!).getUTCFullYear(), 99)
	}
	assert.equal(resolveTimeRange({ since: '0099-02-29' }, now).ok, false)

	// Open-ended preset denominator extends when observations occur past the anchor.
	if (r7d.ok) {
		const extended = computeEffectiveSpan({
			range: r7d.range,
			earliestObservedAt: now - 5 * DAY_MS,
			latestObservedAt: now + 7 * DAY_MS - 1,
			nowMs: now,
		})
		assert.equal(extended.spanDays, 14)
		assert.equal(extended.spanWeeks, 2)
	}

	// Reject malformed dates, calendar rollover, reversed ranges, and unknown presets.
	assert.equal(resolveTimeRange({ since: '14d' }, now).ok, false)
	assert.equal(resolveTimeRange({ since: 'not-a-date' }, now).ok, false)
	assert.equal(resolveTimeRange({ since: '2026-02-30' }, now).ok, false)
	assert.equal(resolveTimeRange({ until: '7d' }, now).ok, false)
	assert.equal(resolveTimeRange({ until: '2026-13-01' }, now).ok, false)
	assert.equal(resolveTimeRange({ since: '2026-11-25', until: '2026-11-20' }, now).ok, false)
	assert.equal(
		resolveTimeRange({ since: '2026-11-25T12:00:01Z', until: '2026-11-25T12:00:00Z' }, now).ok,
		false,
	)

	// scaleUsdPerWeek never divides by zero or produces NaN/Infinity.
	assert.equal(scaleUsdPerWeek(10, null), null)
	assert.equal(scaleUsdPerWeek(10, 0), null)
	assert.equal(scaleUsdPerWeek(10, -1), null)
	assert.equal(scaleUsdPerWeek(Number.NaN, 1), null)
	assert.equal(scaleUsdPerWeek(14, 2), 7)
})

test('analyzeWaste ranks idle resume, Bash amplification, and unused skill tax by netPerWeek descending and excludes negative-net TTL', () => {
	// 14-day span (2.0 weeks) so netPerWeek = net / 2.
	const t0 = Date.UTC(2026, 10, 10, 10, 0, 0)
	const tEnd = t0 + 14 * DAY_MS

	const catalog: Catalog = {
		hash: 'cat_waste_rank',
		entries: [
			{ name: 'used-skill', chars: 1_000 },
			{ name: 'unused-heavy-skill', chars: 9_000 },
		],
	}

	const threads: Thread[] = [
		makeThread('main-1', 'main', t0),
		makeThread('sub-1', 'subagent', t0 + DAY_MS),
	]

	// Main thread (1h write tier -> downgrade to 5m loses money because of surviving 20m hit):
	// seq 0: cold start with 1h write + skill_catalog (P=100,000)
	// seq 1 (+20m): cache hit surviving 1h TTL (P=120,000, R=100,000, W1h=20,000) + Bash tool result (20,000 tokens exact!)
	// seq 2 (+3h idle!): partial break on 1h tier -> rewrite = 100,000 -> waste = 100,000 * (8 - 0.2) / 1e6 = $0.78
	// seq 3 (+14 days later, +1m from prior? Put at tEnd after 14d idle -> another huge idle break!)
	// Let's keep seq 3 as a cache hit at tEnd? No, let's put 40 follow-up hits in thread 1 to amplify Bash + catalog,
	// and put a final hit at tEnd on a separate clean thread so span = exactly 14 days!
	const requests: Request[] = [
		makeRequest({
			id: 'm1-0',
			thread: 'main-1',
			seq: 0,
			at: t0,
			cacheWrite1h: 100_000,
			output: 200,
		}),
		makeRequest({
			id: 'm1-1',
			thread: 'main-1',
			seq: 1,
			at: t0 + 20 * MIN_MS,
			cacheRead: 100_000,
			cacheWrite1h: 20_200, // appended = 120,200 - 100,000 - 200 = 20,000 exact tokens for Bash!
			output: 200,
		}),
		// 3h idle resume break: P(1)=120,200, R(2)=20,200 -> loss=100,000, rewrite=100,000 -> waste = 100,000*(8-0.2)/1e6 = $0.78
		makeRequest({
			id: 'm1-2',
			thread: 'main-1',
			seq: 2,
			at: t0 + 3 * HOUR_MS + 20 * MIN_MS,
			cacheRead: 20_200,
			cacheWrite1h: 100_200,
			output: 200,
		}),
		// Several follow-up hits carrying the 20k Bash result and the skill catalog,
		// including a +20m surviving 1h-TTL hit so main (1h->5m) counterfactual has net < 0.
		makeRequest({
			id: 'm1-3',
			thread: 'main-1',
			seq: 3,
			at: t0 + 3 * HOUR_MS + 40 * MIN_MS,
			cacheRead: 120_400,
			cacheWrite1h: 200,
			output: 200,
		}),
		makeRequest({
			id: 'm1-4',
			thread: 'main-1',
			seq: 4,
			at: t0 + 3 * HOUR_MS + 41 * MIN_MS,
			cacheRead: 120_600,
			cacheWrite1h: 200,
			output: 200,
		}),
		// Subagent thread using 5m writes with NO breaks -> 5m->1h premium > 0, gross = 0 -> net < 0!
		makeRequest({
			id: 's1-0',
			thread: 'sub-1',
			seq: 0,
			at: t0 + DAY_MS,
			cacheWrite5m: 50_000,
			output: 100,
		}),
		makeRequest({
			id: 's1-1',
			thread: 'sub-1',
			seq: 1,
			at: tEnd,
			cacheRead: 50_000,
			cacheWrite5m: 1_000,
			output: 100,
		}),
	]

	const additions: Addition[] = [
		makeAddition({
			thread: 'main-1',
			seq: 0,
			kind: 'skill_catalog',
			name: 'skill_listing',
			key: catalog.hash,
			chars: 26_100, // ~10,000 tokens
		}),
		makeAddition({
			thread: 'main-1',
			seq: 1,
			kind: 'tool_result',
			name: 'Bash',
			key: 'vitest',
			toolUseId: 'tu_bash_big',
			chars: 47_400,
			callChars: 100,
		}),
	]
	const invocations: SkillInvocation[] = [
		{ thread: 'main-1' as ThreadId, seq: 0, name: 'used-skill', toolUseId: 'tu_skill_used' },
	]

	const analysis = analyzeWaste({
		threads,
		requests,
		additions,
		catalogs: [catalog],
		invocations,
		snapshots: SNAPSHOTS,
	})

	assert.equal(analysis.spanDays, 14)
	assert.equal(analysis.spanWeeks, 2)
	assert.equal(analysis.totals.ttlSwitchesRecommended, 0)
	assert.ok(!analysis.drivers.some((d) => d.kind === 'ttl_change'))

	// All three core drivers must be present: idle_resume, bash_amplification, unused_tax.
	const ids = analysis.drivers.map((d) => d.id)
	assert.ok(ids.includes('cache:idle_resume'))
	assert.ok(ids.includes('tools:bash_amplification'))
	assert.ok(ids.includes('skills:unused_tax'))

	// Verify strict descending netPerWeek ordering and gross - premium === net identity.
	for (let i = 0; i < analysis.drivers.length; i += 1) {
		const d = analysis.drivers[i]!
		assert.ok(d.netUsd > 0)
		assert.ok(Math.abs(d.grossUsd - d.premiumUsd - d.netUsd) < 1e-12)
		assert.ok(d.netPerWeekUsd !== null)
		assert.ok(Math.abs(d.netPerWeekUsd - d.netUsd / 2) < 1e-12)
		if (i > 0) {
			const prev = analysis.drivers[i - 1]!
			assert.ok((prev.netPerWeekUsd ?? 0) >= d.netPerWeekUsd)
		}
	}

	// Verify exact idle_resume waste ($0.78 total -> $0.39/week over 2 weeks).
	const idleDriver = analysis.drivers.find((d) => d.id === 'cache:idle_resume')!
	assert.ok(Math.abs(idleDriver.grossUsd - 0.78) < 1e-9)
	assert.equal(idleDriver.premiumUsd, 0)
	assert.ok(Math.abs(idleDriver.netUsd - 0.78) < 1e-9)
	assert.ok(Math.abs((idleDriver.netPerWeekUsd ?? 0) - 0.39) < 1e-9)
	assert.equal(idleDriver.basis, 'estimated')
	assert.equal(analysis.topDriver?.id, analysis.drivers[0]!.id)
})

test('analyzeWaste includes a synthetic TTL recommendation ONLY when net > 0', () => {
	// 7-day span (1.0 week) on a subagent thread with repeated 5m TTL expiries in (5m, 1h]
	// where switching 5m -> 1h has positive net savings.
	const t0 = Date.UTC(2026, 10, 18, 10, 0, 0)
	const threads: Thread[] = [makeThread('sub-pos', 'subagent', t0)]

	// Opus 5.5 prices: cacheRead=0.2, cacheWrite5m=5, cacheWrite1h=8.
	// Cold start: 100,000 5m write -> non-rewrite premium = 100k * (8 - 5) / 1e6 = $0.30.
	// Break 1 (+15m): rewrite 100,000 -> gross = 100k * (5 - 0.2) / 1e6 = $0.48, non-rewrite = 0.
	// Break 2 (+30m from break 1): rewrite 100,000 -> gross = $0.48, non-rewrite = 0.
	// Total gross = $0.96, premium = $0.30, net = +$0.66 > 0!
	const requests: Request[] = [
		makeRequest({
			id: 'sp-0',
			thread: 'sub-pos',
			seq: 0,
			at: t0,
			cacheWrite5m: 100_000,
			output: 100,
		}),
		makeRequest({
			id: 'sp-1',
			thread: 'sub-pos',
			seq: 1,
			at: t0 + 15 * MIN_MS,
			cacheRead: 0,
			cacheWrite5m: 100_000,
			output: 100,
		}),
		makeRequest({
			id: 'sp-2',
			thread: 'sub-pos',
			seq: 2,
			at: t0 + 45 * MIN_MS,
			cacheRead: 0,
			cacheWrite5m: 100_000,
			output: 100,
		}),
		// Anchor 7-day span with tiny cache hit (0 write -> 0 extra premium)
		makeRequest({
			id: 'sp-3',
			thread: 'sub-pos',
			seq: 3,
			at: t0 + 7 * DAY_MS,
			cacheRead: 100_000,
			cacheWrite5m: 0,
			output: 100,
		}),
	]

	const analysis = analyzeWaste({
		threads,
		requests,
		additions: [],
		catalogs: [],
		snapshots: SNAPSHOTS,
	})

	assert.equal(analysis.totals.ttlSwitchesRecommended, 1)
	const ttlDriver = analysis.drivers.find((d) => d.kind === 'ttl_change')
	assert.ok(ttlDriver)
	assert.equal(ttlDriver.id, 'cache:ttl_subagent_5m_to_1h')
	assert.equal(ttlDriver.sourceView, 'cache')
	assert.ok(Math.abs(ttlDriver.grossUsd - 0.96) < 1e-9)
	assert.ok(Math.abs(ttlDriver.premiumUsd - 0.3) < 1e-9)
	assert.ok(Math.abs(ttlDriver.netUsd - 0.66) < 1e-9)
	assert.ok(Math.abs((ttlDriver.netPerWeekUsd ?? 0) - 0.66) < 1e-9)
	assert.equal(ttlDriver.basis, 'estimated')
})

test('analyzeWaste handles empty range, single-request range, and sub-day range without NaN or Infinity', () => {
	const t0 = Date.UTC(2026, 10, 25, 10, 0, 0)

	// 1) Completely empty dataset
	const empty = analyzeWaste({
		threads: [],
		requests: [],
		additions: [],
		catalogs: [],
		snapshots: SNAPSHOTS,
	})
	assert.equal(empty.drivers.length, 0)
	assert.equal(empty.topDriver, null)
	assert.equal(empty.spanDays, null)
	assert.equal(empty.spanWeeks, null)
	assert.equal(empty.totals.totalNetUsd, 0)
	assert.equal(empty.totals.totalNetPerWeekUsd, null)

	// 2) Single request in unbounded 'all' range (0ms observed span)
	const single = analyzeWaste({
		threads: [makeThread('t-one', 'main', t0)],
		requests: [makeRequest({ id: 'r-one', thread: 't-one', seq: 0, at: t0, cacheWrite5m: 20_000 })],
		additions: [],
		catalogs: [],
		snapshots: SNAPSHOTS,
	})
	assert.equal(single.spanDays, null)
	assert.equal(single.spanWeeks, null)
	assert.equal(single.totals.requestsInRange, 1)
	assert.equal(single.totals.totalNetPerWeekUsd, null)
	assert.ok(Number.isFinite(single.totals.totalGrossUsd))
	assert.ok(Number.isFinite(single.totals.totalPremiumUsd))
	assert.ok(Number.isFinite(single.totals.totalNetUsd))
	assert.ok(single.totals.totalApiEquivalentUsd !== null && Number.isFinite(single.totals.totalApiEquivalentUsd))

	// 3) Single request with explicit --since 7d range (spanWeeks = 1, no div-by-zero)
	const r7d = resolveTimeRange({ since: '7d' }, t0 + HOUR_MS)
	assert.equal(r7d.ok, true)
	if (!r7d.ok) throw new Error('expected valid 7d range')
	const single7d = analyzeWaste({
		threads: [makeThread('t-one', 'main', t0)],
		requests: [makeRequest({ id: 'r-one', thread: 't-one', seq: 0, at: t0, cacheWrite5m: 20_000 })],
		additions: [],
		catalogs: [],
		snapshots: SNAPSHOTS,
		range: r7d.range,
		nowMs: t0 + HOUR_MS,
	})
	assert.equal(single7d.spanDays, 7)
	assert.equal(single7d.spanWeeks, 1)
	assert.equal(single7d.totals.totalNetPerWeekUsd, 0)

	// 4) Short 2-hour range with real waste -> netPerWeekUsd is null (not extrapolated by 84x or NaN)
	const short = analyzeWaste({
		threads: [makeThread('t-short', 'main', t0)],
		requests: [
			makeRequest({ id: 'rs-0', thread: 't-short', seq: 0, at: t0, cacheWrite5m: 50_000 }),
			makeRequest({
				id: 'rs-1',
				thread: 't-short',
				seq: 1,
				at: t0 + 2 * HOUR_MS,
				cacheRead: 0,
				cacheWrite5m: 50_000,
			}),
		],
		additions: [],
		catalogs: [],
		snapshots: SNAPSHOTS,
	})
	assert.equal(short.spanWeeks, null)
	assert.equal(short.drivers.length, 1)
	assert.equal(short.drivers[0]!.netPerWeekUsd, null)
	assert.ok(short.drivers[0]!.netUsd > 0)
})

test('range filtering preserves thread/segment continuity across --since boundary for breaks, band pricing, skills, and CLI parity', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger')
		const projDir = join(claudeDir, 'projects', 'proj-range')
		mkdirSync(projDir, { recursive: true })

		// Anchor "now" at 2026-11-25T12:00:00Z.
		// Request 0: 2026-11-10T10:00:00Z (15 days ago -> inside 30d, outside 7d!)
		//   Introduces skill_catalog (with private sentinel) and Bash tool_use.
		// Request 1: 2026-11-10T10:01:00Z (15 days ago -> inside 30d, outside 7d!)
		//   Receives large Bash tool_result (12k tokens exact).
		// Request 2: 2026-11-23T10:00:00Z (2 days ago -> inside 7d AND 30d!)
		//   Resumes the SAME thread after 13 days idle (>1h!) -> MUST detect idle-resume cache break (NOT fake cold start)
		//   AND MUST still carry the skill_catalog & Bash addition from before the 7d boundary!
		// Request 3: 2026-11-23T10:02:00Z (2 days ago -> inside 7d AND 30d!)
		//   Clean cache hit carrying all spans + a second in-range Bash call >10k tokens.
		const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0)
		const listingContent = [
			`- alpha-skill: ${SENTINEL_PRIVATE} ${'a'.repeat(200)}`,
			`- unused-range-skill: ${SENTINEL_PRIVATE} ${'b'.repeat(800)}`,
		].join('\n')

		const lines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-range-001',
				timestamp: '2026-11-10T10:00:00.000Z',
				attachment: {
					type: 'skill_listing',
					content: listingContent,
					skillCount: 2,
					isInitial: true,
					names: ['alpha-skill', 'unused-range-skill'],
				},
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-range-001',
				cwd: `/tmp/${SENTINEL_PRIVATE}/workspace`,
				gitBranch: 'main',
				attributionSkill: 'alpha-skill',
				timestamp: '2026-11-10T10:00:00.000Z',
				message: {
					id: 'msg_r_0',
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [
						{ type: 'text', text: SENTINEL_PRIVATE },
						{
							type: 'tool_use',
							id: 'tu_bash_old',
							name: 'Bash',
							input: { command: `vitest run # ${SENTINEL_PRIVATE}` },
						},
					],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 40_000,
						cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 40_000 },
						output_tokens: 200,
					},
				},
			}),
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-range-001',
				timestamp: '2026-11-10T10:00:30.000Z',
				message: {
					role: 'user',
					content: [
						{
							type: 'tool_result',
							tool_use_id: 'tu_bash_old',
							content: `${SENTINEL_PRIVATE} ${'x'.repeat(28_000)}`,
						},
					],
				},
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-range-001',
				cwd: `/tmp/${SENTINEL_PRIVATE}/workspace`,
				gitBranch: 'main',
				timestamp: '2026-11-10T10:01:00.000Z',
				message: {
					id: 'msg_r_1',
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: SENTINEL_PRIVATE }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 40_000,
						cache_creation_input_tokens: 12_200,
						cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 12_200 },
						output_tokens: 200,
					},
				},
			}),
			// Resumed inside 7d window after 13 days idle -> partial break on 1h tier!
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-range-001',
				cwd: `/tmp/${SENTINEL_PRIVATE}/workspace`,
				gitBranch: 'main',
				timestamp: '2026-11-23T10:00:00.000Z',
				message: {
					id: 'msg_r_2',
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [
						{ type: 'text', text: SENTINEL_PRIVATE },
						{
							type: 'tool_use',
							id: 'tu_bash_recent',
							name: 'Bash',
							input: { command: `pytest -q # ${SENTINEL_PRIVATE}` },
						},
					],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 10_000,
						cache_creation_input_tokens: 42_400,
						cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 42_400 },
						output_tokens: 200,
					},
				},
			}),
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-range-001',
				timestamp: '2026-11-23T10:01:00.000Z',
				message: {
					role: 'user',
					content: [
						{
							type: 'tool_result',
							tool_use_id: 'tu_bash_recent',
							content: `${SENTINEL_PRIVATE} ${'y'.repeat(30_000)}`,
						},
					],
				},
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-range-001',
				cwd: `/tmp/${SENTINEL_PRIVATE}/workspace`,
				gitBranch: 'main',
				timestamp: '2026-11-23T10:20:00.000Z',
				message: {
					id: 'msg_r_3',
					type: 'message',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: SENTINEL_PRIVATE }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 52_400,
						cache_creation_input_tokens: 15_200, // appended = 15,000 exact tokens for Bash!
						cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 15_200 },
						output_tokens: 200,
					},
				},
			}),
		]
		writeFileSync(join(projDir, 'sess-range-001.jsonl'), `${lines.join('\n')}\n`, 'utf8')

		await syncCache({ claudeDir, ledgerHome, rebuild: true })

		// 1) --since 7d filters to only msg_r_2 and msg_r_3, YET preserves thread continuity:
		//    - cache detects the idle-resume break at msg_r_2!
		//    - skills sees unused-range-skill carried tax in the 7d window (and alpha-skill stays invoked from seq 0)!
		//    - tools sees 1 in-range Bash call >10k tokens!
		const waste7d = await captureCli(['--since', '7d', '--json'], { claudeDir, ledgerHome, nowMs })
		assert.equal(waste7d.code, 0)
		const w7 = JSON.parse(waste7d.stdout) as ReturnType<typeof buildWasteView>
		assert.equal(w7.view, 'waste')
		assert.equal(w7.totals.requestsInRange, 2)
		assert.equal(w7.spanDays, 7)
		assert.equal(w7.spanWeeks, 1)
		assert.equal(w7.totals.ttlSwitchesRecommended, 0)
		assert.ok(w7.drivers.some((d) => d.id === 'cache:idle_resume'))
		assert.ok(w7.drivers.some((d) => d.id === 'tools:bash_amplification'))
		assert.ok(w7.drivers.some((d) => d.id === 'skills:unused_tax'))
		assert.ok(!waste7d.stdout.includes(SENTINEL_PRIVATE))

		// Verify summary mode never leaks SENTINEL-PRIVATE or custom skill/program names.
		const summary7dOut = await captureCli(['--since', '7d', '--summary'], {
			claudeDir,
			ledgerHome,
			nowMs,
		})
		assert.equal(summary7dOut.code, 0)
		assert.ok(summary7dOut.stdout.includes('cache:idle_resume'))
		assert.ok(summary7dOut.stdout.includes('tools:bash_amplification'))
		assert.ok(summary7dOut.stdout.includes('skills:unused_tax'))
		assert.ok(summary7dOut.stdout.includes('ttl_switches_recommended=0'))
		assert.ok(!summary7dOut.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!summary7dOut.stdout.includes('unused-range-skill'))
		assert.ok(!summary7dOut.stdout.includes('pytest'))
		assert.ok(!summary7dOut.stdout.includes('sess-range-001'))

		// 2) Verify cache.db vs --no-cache parity across ALL query commands with --since 7d, --since 30d, and ISO bounds!
		const parityCommands: readonly (readonly string[])[] = [
			['--since', '7d', '--json'],
			['waste', '--since', '30d', '--json'],
			['--since', '2026-11-20', '--until', '2026-11-25', '--json'],
			['summary', '--since', '7d', '--json'],
			['cache', '--since', '7d', '--json'],
			['tools', '--since', '7d', '--json'],
			['skills', '--since', '7d', '--json'],
			['doctor', '--since', '7d', '--json'],
		]
		for (const cmd of parityCommands) {
			const cached = await captureCli(cmd, { claudeDir, ledgerHome, nowMs })
			const noCache = await captureCli([...cmd, '--no-cache'], { claudeDir, ledgerHome, nowMs })
			assert.equal(cached.code, 0, `cached failed for ${cmd.join(' ')}: ${cached.stderr}`)
			assert.equal(noCache.code, 0, `noCache failed for ${cmd.join(' ')}: ${noCache.stderr}`)
			assert.deepEqual(
				stripVolatileFields(cached.stdout),
				stripVolatileFields(noCache.stdout),
				`parity mismatch for ${cmd.join(' ')}`,
			)
		}

		// 3) Verify --since 30d includes all 4 requests while --since 7d includes 2.
		const sum30d = await captureCli(['summary', '--since', '30d', '--json'], {
			claudeDir,
			ledgerHome,
			nowMs,
		})
		const sum7d = await captureCli(['summary', '--since', '7d', '--json'], {
			claudeDir,
			ledgerHome,
			nowMs,
		})
		assert.equal(JSON.parse(sum30d.stdout).totals.requests, 4)
		assert.equal(JSON.parse(sum7d.stdout).totals.requests, 2)

		// 4) Verify doctor --since 7d maintains >99% ledger closure even across the pre-range boundary!
		const doc7d = await captureCli(['doctor', '--since', '7d', '--json'], {
			claudeDir,
			ledgerHome,
			nowMs,
		})
		assert.equal(doc7d.code, 0)
		const docParsed = JSON.parse(doc7d.stdout)
		assert.equal(docParsed.coverage.requests, 2)
		assert.equal(docParsed.ledgerClosure.ok, true)
		assert.ok(docParsed.ledgerClosure.costClosureRatio >= 0.99)

		// 5) Verify bare `agent-ledger` and `agent-ledger waste` format cleanly in text mode too.
		const bareText = await captureCli([], { claudeDir, ledgerHome, nowMs })
		const wasteText = await captureCli(['waste'], { claudeDir, ledgerHome, nowMs })
		assert.equal(bareText.code, 0)
		assert.equal(wasteText.code, 0)
		assert.equal(bareText.stdout, wasteText.stdout)
		assert.ok(bareText.stdout.includes('action:'))
		assert.ok(!bareText.stdout.includes(SENTINEL_PRIVATE))

		// 6) Verify CLI boundary validation rejects bad dates/ranges and duplicates with exit code 2.
		for (const badArgs of [
			['--since', 'bogus'],
			['--until', '2026-02-30'],
			['summary', '--since', 'not-a-date', '--since', 'all'],
			['summary', '--until', '2026-11-20', '--until', '2026-11-25'],
			['summary', '--since', '2026-11-25', '--until', '2026-11-20'],
			['cache', '--since'],
			['tools', '--until'],
			['doctor', '--runtime', '--since', '7d'],
		]) {
			const res = await captureCli(badArgs, { claudeDir, ledgerHome, nowMs })
			assert.equal(res.code, 2, `expected exit code 2 for ${badArgs.join(' ')}`)
			assert.ok(res.stderr.length > 0)
		}

		// Verify bounded doctor summary explicitly labels full-ledger parser diagnostics.
		const docSummary = await captureCli(['doctor', '--since', '7d', '--summary'], {
			claudeDir,
			ledgerHome,
			nowMs,
		})
		assert.equal(docSummary.code, 0)
		assert.ok(docSummary.stdout.includes('range: 7d'))
		assert.ok(docSummary.stdout.includes('parse_errors: 0 [full ledger]'))
		assert.ok(docSummary.stdout.includes('[full ledger]'))

		// 7) Verify --version and --help still work as expected.
		assert.equal(parseArgs(['--version']).kind, 'version')
		assert.equal(parseArgs(['--help']).kind, 'help')
		assert.equal(parseArgs([]).kind, 'waste')
		assert.equal(formatWasteView(w7, 'summary').includes(SENTINEL_PRIVATE), false)
	})
})

test('skills range boundaries exclude post-until catalogs, deduplicate cross-boundary toolUseIds, and align unused classification with historical suppression', () => {
	const tBefore = Date.UTC(2026, 10, 10, 10, 0, 0)
	const tInRange = Date.UTC(2026, 10, 20, 10, 0, 0)
	const tAfter = Date.UTC(2026, 10, 25, 10, 0, 0)

	const catBefore: Catalog = {
		hash: 'cat_before',
		entries: [
			{ name: 'pre-invoked-skill', chars: 300 },
			{ name: 'truly-unused-skill', chars: 700 },
		],
	}
	const catAfter: Catalog = {
		hash: 'cat_after',
		entries: [{ name: 'future-only-skill', chars: 500 }],
	}

	const threads = [makeThread('t-skill-bound', 'main', tBefore)]
	const requests = [
		makeRequest({ id: 'sr-0', thread: 't-skill-bound', seq: 0, at: tBefore, cacheWrite1h: 30_000 }),
		makeRequest({
			id: 'sr-1',
			thread: 't-skill-bound',
			seq: 1,
			at: tInRange,
			cacheRead: 30_000,
			cacheWrite1h: 2_000,
		}),
		makeRequest({
			id: 'sr-2',
			thread: 't-skill-bound',
			seq: 2,
			at: tAfter,
			cacheRead: 32_000,
			cacheWrite1h: 2_000,
			// Post-until invocation of truly-unused-skill must NOT suppress its in-range tax or unused status.
			skill: 'truly-unused-skill',
		}),
	]
	const additions: Addition[] = [
		makeAddition({
			thread: 't-skill-bound',
			seq: 0,
			kind: 'skill_catalog',
			name: 'skill_listing',
			key: catBefore.hash,
			chars: 2_610,
		}),
		// skill_body arrives after `since` with the same toolUseId as the pre-`since` explicit Skill invocation.
		makeAddition({
			thread: 't-skill-bound',
			seq: 1,
			kind: 'skill_body',
			name: 'pre-invoked-skill',
			toolUseId: 'tu_cross_boundary',
			chars: 1_500,
		}),
		// Catalog and skill_body introduced AFTER `until` must not leak into listedSkills or suppress in-range tax.
		makeAddition({
			thread: 't-skill-bound',
			seq: 2,
			kind: 'skill_catalog',
			name: 'skill_listing',
			key: catAfter.hash,
			chars: 1_500,
		}),
		makeAddition({
			thread: 't-skill-bound',
			seq: 2,
			kind: 'skill_body',
			name: 'truly-unused-skill',
			toolUseId: 'tu_after_until',
			chars: 1_200,
		}),
	]
	const invocations: SkillInvocation[] = [
		{ thread: 't-skill-bound' as ThreadId, seq: 0, name: 'pre-invoked-skill', toolUseId: 'tu_cross_boundary' },
		{ thread: 't-skill-bound' as ThreadId, seq: 2, name: 'truly-unused-skill', toolUseId: 'tu_after_until' },
	]

	const rangeRes = resolveTimeRange({ since: '2026-11-15', until: '2026-11-22' })
	assert.equal(rangeRes.ok, true)
	if (!rangeRes.ok) throw new Error('expected valid range')

	const allLedger = analyzeLedger({ threads, requests, additions, snapshots: SNAPSHOTS })

	// Passing an all-time precomputed ledger with a bounded range must NOT silently reuse the mismatched ledger.
	const toolsScoped = analyzeTools({
		threads,
		requests,
		additions,
		snapshots: SNAPSHOTS,
		ledger: allLedger,
		range: rangeRes.range,
	})
	assert.equal(toolsScoped.totals.totalContextTokens, 32_000)

	const skillsAll = analyzeSkills({
		threads,
		requests,
		additions,
		catalogs: [catBefore, catAfter],
		invocations,
		snapshots: SNAPSHOTS,
		ledger: allLedger,
		range: rangeRes.range,
	})
	// Post-until catalog excluded.
	assert.equal(skillsAll.totals.distinctCatalogs, 1)
	assert.equal(skillsAll.rows.find((r) => r.name === 'future-only-skill'), undefined)

	// Cross-boundary same-toolUseId body must not create a phantom invocation in range,
	// AND pre-since invocation keeps pre-invoked-skill out of unusedSkills and --unused.
	const preInvoked = skillsAll.rows.find((r) => r.name === 'pre-invoked-skill')!
	assert.equal(preInvoked.invocations, 0)
	assert.equal(preInvoked.unusedThreads, 0)
	const trulyUnused = skillsAll.rows.find((r) => r.name === 'truly-unused-skill')!
	assert.equal(trulyUnused.unusedThreads, 1)
	assert.ok((trulyUnused.taxCostUsd ?? 0) > 0)
	assert.equal(skillsAll.totals.unusedSkills, 1)

	const skillsUnused = analyzeSkills({
		threads,
		requests,
		additions,
		catalogs: [catBefore, catAfter],
		invocations,
		snapshots: SNAPSHOTS,
		unusedOnly: true,
		range: rangeRes.range,
	})
	assert.deepEqual(
		skillsUnused.rows.map((r) => r.name),
		['truly-unused-skill'],
	)
})
