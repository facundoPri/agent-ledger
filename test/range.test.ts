import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseArgs, runCli } from '../src/cli.ts'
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
import { analyzeCacheBreaks } from '../src/engine/breaks.ts'
import { analyzeLedger } from '../src/engine/ledger.ts'
import { computeEffectiveSpan, resolveTimeRange, scaleUsdPerWeek } from '../src/engine/range.ts'
import { analyzeSkills } from '../src/engine/skills.ts'
import { analyzeTools } from '../src/engine/tools.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { loadClaudeFromCache, syncCache } from '../src/sync.ts'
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
		const range7d = resolveTimeRange({ since: '7d' }, nowMs)
		assert.equal(range7d.ok, true)
		if (!range7d.ok) throw new Error('expected valid range')
		const loaded = await loadClaudeFromCache({ claudeDir, ledgerHome })
		const breaks7d = analyzeCacheBreaks({
			threads: loaded.threads,
			requests: loaded.requests,
			prefixMutations: loaded.prefixMutations,
			snapshots: loaded.snapshots,
			range: range7d.range,
			nowMs,
		})
		assert.equal(breaks7d.spanDays, 7)
		assert.equal(breaks7d.spanWeeks, 1)
		assert.equal(breaks7d.totals.breaks, 1)
		assert.equal(breaks7d.idleResumeTotals.breaks, 1)
		assert.equal(breaks7d.breaks[0]!.requestId, 'msg_r_2')

		const tools7d = await captureCli(['tools', '--since', '7d', '--json'], {
			claudeDir,
			ledgerHome,
			nowMs,
		})
		assert.equal(tools7d.code, 0)
		assert.equal(JSON.parse(tools7d.stdout).totals.bashCalls, 1)
		assert.ok(!tools7d.stdout.includes(SENTINEL_PRIVATE))

		const skills7d = await captureCli(['skills', '--since', '7d', '--json'], {
			claudeDir,
			ledgerHome,
			nowMs,
		})
		assert.equal(skills7d.code, 0, skills7d.stderr)
		const skills7dParsed = JSON.parse(skills7d.stdout) as {
			totals: { distinctCatalogs: number; listed: number; unused: number }
		}
		// The catalog introduced before the 7d boundary is still carried into the window.
		assert.equal(skills7dParsed.totals.distinctCatalogs, 1)
		assert.equal(skills7dParsed.totals.listed, 2)
		assert.equal(skills7dParsed.totals.unused, 1)
		assert.ok(!skills7d.stdout.includes(SENTINEL_PRIVATE))

		// Verify summary mode never leaks SENTINEL-PRIVATE or custom skill/program names.
		const summary7dOut = await captureCli(['--since', '7d', '--summary'], {
			claudeDir,
			ledgerHome,
			nowMs,
		})
		assert.equal(summary7dOut.code, 0)
		assert.ok(!summary7dOut.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!summary7dOut.stdout.includes('unused-range-skill'))
		assert.ok(!summary7dOut.stdout.includes('pytest'))
		assert.ok(!summary7dOut.stdout.includes('sess-range-001'))

		// 2) Verify cache.db vs --no-cache parity across ALL query commands with --since 7d, --since 30d, and ISO bounds!
		const parityCommands: readonly (readonly string[])[] = [
			['--since', '7d', '--json'],
			['summary', '--since', '30d', '--json'],
			['--since', '2026-11-20', '--until', '2026-11-25', '--json'],
			['summary', '--since', '7d', '--json'],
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

		// 5) Verify bare `agent-ledger` formats cleanly in text mode and equals `summary`.
		const bareText = await captureCli([], { claudeDir, ledgerHome, nowMs })
		const summaryText = await captureCli(['summary'], { claudeDir, ledgerHome, nowMs })
		assert.equal(bareText.code, 0)
		assert.equal(summaryText.code, 0)
		assert.equal(bareText.stdout, summaryText.stdout)
		assert.ok(!bareText.stdout.includes(SENTINEL_PRIVATE))

		// 6) Verify CLI boundary validation rejects bad dates/ranges and duplicates with exit code 2.
		for (const badArgs of [
			['--since', 'bogus'],
			['--until', '2026-02-30'],
			['summary', '--since', 'not-a-date', '--since', 'all'],
			['summary', '--until', '2026-11-20', '--until', '2026-11-25'],
			['summary', '--since', '2026-11-25', '--until', '2026-11-20'],
			['skills', '--since'],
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
		assert.equal(parseArgs([]).kind, 'summary')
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
