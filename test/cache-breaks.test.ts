import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readClaudeCorpus } from '../src/adapters/claude.ts'
import { runCli } from '../src/cli.ts'
import {
	PREFIX_MUTATION_SIGNALS,
	type ModelId,
	type PrefixMutationEvent,
	type Request,
	type RequestId,
	type Thread,
	type ThreadId,
} from '../src/domain.ts'
import {
	analyzeCacheBreaks,
	explainCacheBreak,
	isCacheBreak,
	TTL_1H_MS,
	TTL_5M_MS,
} from '../src/engine/breaks.ts'
import { parsePriceSnapshot } from '../src/engine/cost.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { syncClaude } from '../src/sync.ts'
import {
	buildCacheView,
	buildExplainBreakView,
	type CacheView,
	type ExplainBreakView,
} from '../src/views.ts'
import { createCacheBreakFixture, SENTINEL_PRIVATE } from './fixtures/make.ts'

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-cache-test-'))
	return fn(dir).finally(() => {
		rmSync(dir, { recursive: true, force: true })
	})
}

function makeThread(id: string, source: 'main' | 'subagent' = 'main'): Thread {
	return {
		id: id as ThreadId,
		provider: 'claude',
		sessionId: id,
		parent: null,
		agentType: null,
		source,
		startedAt: Date.UTC(2026, 10, 24, 10, 0, 0),
		file: `proj/${id}.jsonl`,
	}
}

function makeRequest(params: {
	readonly id: string
	readonly thread: string
	readonly seq: number
	readonly segment?: number
	readonly at: number
	readonly model?: string
	readonly uncached?: number
	readonly cacheRead?: number
	readonly cacheWrite5m?: number
	readonly cacheWrite1h?: number
	readonly output?: number
	readonly usageTrust?: 'exact' | 'partial'
	readonly replayOf?: string | null
}): Request {
	return {
		id: params.id as RequestId,
		thread: params.thread as ThreadId,
		seq: params.seq,
		segment: params.segment ?? 0,
		at: params.at,
		model: (params.model ?? 'claude-opus-5-5') as ModelId,
		tokens: {
			uncached: params.uncached ?? 0,
			cacheRead: params.cacheRead ?? 0,
			cacheWrite5m: params.cacheWrite5m ?? 0,
			cacheWrite1h: params.cacheWrite1h ?? 0,
			output: params.output ?? 200,
			reasoning: 0,
		},
		usageTrust: params.usageTrust ?? 'exact',
		skill: null,
		branch: 'main',
		cwd: '/tmp/synthetic',
		replayOf: (params.replayOf ?? null) as RequestId | null,
		window: null,
	}
}

test('clean cache hit chain produces 0 breaks and exact write split conservation', () => {
	const snapshots = loadPriceSnapshots()
	const thread = makeThread('t-clean', 'main')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)
	const requests: Request[] = [
		makeRequest({ id: 'r0', thread: 't-clean', seq: 0, at: baseAt, cacheWrite5m: 50_000 }),
		makeRequest({
			id: 'r1',
			thread: 't-clean',
			seq: 1,
			at: baseAt + 60_000,
			cacheRead: 50_000,
			cacheWrite5m: 4_000,
		}),
		// Loss of 1,500 tokens is below the 2,000-token floor -> still not a break
		makeRequest({
			id: 'r2',
			thread: 't-clean',
			seq: 2,
			at: baseAt + 120_000,
			cacheRead: 52_500,
			cacheWrite5m: 3_000,
		}),
		// Loss of 2,500 tokens on 55,500 prompt is 4.5% (< 5% ratio floor) -> still not a break
		makeRequest({
			id: 'r3',
			thread: 't-clean',
			seq: 3,
			at: baseAt + 180_000,
			cacheRead: 53_000,
			cacheWrite5m: 2_500,
		}),
	]

	assert.equal(isCacheBreak(50_000, 48_000), false)
	assert.equal(isCacheBreak(50_000, 47_500), false)
	assert.equal(isCacheBreak(50_000, 47_499), true)

	const analysis = analyzeCacheBreaks({ threads: [thread], requests, snapshots })
	assert.equal(analysis.totals.pairs, 3)
	assert.equal(analysis.totals.breaks, 0)
	assert.equal(analysis.totals.wasteUsd, 0)
	assert.equal(analysis.totals.wasteBasis, 'exact')
	assert.equal(analysis.writeSplit.coldStartTokens, 50_000)
	assert.equal(analysis.writeSplit.growthTokens, 9_500)
	assert.equal(analysis.writeSplit.rewriteTokens, 0)
	assert.equal(
		analysis.writeSplit.coldStartTokens +
			analysis.writeSplit.growthTokens +
			analysis.writeSplit.rewriteTokens,
		analysis.writeSplit.totalWriteTokens,
	)
	assert.equal(analysis.recommendation.kind, 'keep_defaults')
})

test('TTL tier rules, 59s low-confidence window, cause priority table, and exact waste formulas', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const fixture = createCacheBreakFixture(claudeDir)

		const corpus = await readClaudeCorpus({ claudeDir })
		assert.ok(!JSON.stringify(corpus).includes(SENTINEL_PRIVATE))

		// Verify adapter populated segment increments from compact_boundary and captured prefix mutation signal
		const compactionReq = corpus.requests.find((r) => r.id === fixture.ids.compactionRequestId)
		const beforeCompactionReq = corpus.requests.find(
			(r) => r.id === fixture.ids.ttl1hIdleResumeRequestId,
		)
		assert.equal(beforeCompactionReq?.segment, 0)
		assert.equal(compactionReq?.segment, 1)
		assert.equal(corpus.prefixMutations.length, 1)
		assert.equal(corpus.prefixMutations[0]!.signal, 'deferred_tools_delta')

		const synced = await syncClaude({ claudeDir })
		const analysis = analyzeCacheBreaks({
			threads: synced.threads,
			requests: synced.requests,
			prefixMutations: synced.prefixMutations,
			snapshots: synced.snapshots,
		})

		// 8 total breaks: 5 in main, 2 in subagent, 1 unpriced
		assert.equal(analysis.totals.breaks, 8)
		assert.equal(analysis.totals.unpricedBreaks, 1)
		assert.equal(analysis.totals.lowConfidenceBreaks, 1)

		const byId = new Map(analysis.breaks.map((ev) => [ev.requestId, ev]))

		// 1) 20-min gap on 1h tier is NOT a break
		assert.equal(byId.has(fixture.ids.ttl1hHitRequestId as RequestId), false)

		// 2) 2h gap on 1h tier -> partial ttl_expiry, high confidence, idle resume on main
		const idleBreak = byId.get(fixture.ids.ttl1hIdleResumeRequestId as RequestId)
		assert.ok(idleBreak)
		assert.equal(idleBreak.cause, 'ttl_expiry')
		assert.equal(idleBreak.kind, 'partial')
		assert.equal(idleBreak.confidence, 'high')
		assert.equal(idleBreak.prevTier, '1h')
		assert.equal(idleBreak.prevTtlMs, TTL_1H_MS)
		assert.equal(idleBreak.rewriteTokens, 80_000)
		assert.ok(idleBreak.wasteUsd !== null && Math.abs(idleBreak.wasteUsd - 0.624) < 1e-9)
		assert.equal(idleBreak.wasteBasis, 'exact')

		// 3) Compaction beats TTL expiry even with 2h gap
		const compactBreak = byId.get(fixture.ids.compactionRequestId as RequestId)
		assert.ok(compactBreak)
		assert.equal(compactBreak.cause, 'compaction')
		assert.equal(compactBreak.kind, 'full')
		assert.equal(compactBreak.confidence, 'high')
		assert.equal(compactBreak.rewriteTokens, 40_500)
		assert.ok(compactBreak.wasteUsd !== null && Math.abs(compactBreak.wasteUsd - 0.3159) < 1e-9)

		// 4) Model switch beats TTL expiry even with 2h gap
		const switchBreak = byId.get(fixture.ids.modelSwitchRequestId as RequestId)
		assert.ok(switchBreak)
		assert.equal(switchBreak.cause, 'model_switch')
		assert.equal(switchBreak.kind, 'full')
		assert.equal(switchBreak.rewriteTokens, 40_500)
		assert.ok(switchBreak.wasteUsd !== null && Math.abs(switchBreak.wasteUsd - 0.15795) < 1e-9)

		// 5) Prefix mutation detected from deferred_tools_delta signal
		const prefixBreak = byId.get(fixture.ids.prefixMutationRequestId as RequestId)
		assert.ok(prefixBreak)
		assert.equal(prefixBreak.cause, 'prefix_mutation')
		assert.equal(prefixBreak.kind, 'partial')
		assert.deepEqual(prefixBreak.signals, ['deferred_tools_delta'])
		assert.ok(prefixBreak.wasteUsd !== null && Math.abs(prefixBreak.wasteUsd - 0.12558) < 1e-9)

		// 6) Unexplained break
		const unexplainedBreak = byId.get(fixture.ids.unexplainedRequestId as RequestId)
		assert.ok(unexplainedBreak)
		assert.equal(unexplainedBreak.cause, 'unexplained')
		assert.equal(unexplainedBreak.kind, 'partial')
		assert.ok(
			unexplainedBreak.wasteUsd !== null && Math.abs(unexplainedBreak.wasteUsd - 0.09789) < 1e-9,
		)

		// 7) Partial TTL break after 20 min on 5m tier
		const ttl5mBreak = byId.get(fixture.ids.ttl5mPartialRequestId as RequestId)
		assert.ok(ttl5mBreak)
		assert.equal(ttl5mBreak.cause, 'ttl_expiry')
		assert.equal(ttl5mBreak.kind, 'partial')
		assert.equal(ttl5mBreak.confidence, 'high')
		assert.equal(ttl5mBreak.prevTier, '5m')
		assert.equal(ttl5mBreak.prevTtlMs, TTL_5M_MS)
		assert.equal(ttl5mBreak.rewriteTokens, 40_000)
		assert.ok(ttl5mBreak.wasteUsd !== null && Math.abs(ttl5mBreak.wasteUsd - 0.192) < 1e-9)

		// 8) TTL break 59s past 5m TTL gets confidence: 'low'
		const lowConfBreak = byId.get(fixture.ids.ttlLowConfidenceRequestId as RequestId)
		assert.ok(lowConfBreak)
		assert.equal(lowConfBreak.cause, 'ttl_expiry')
		assert.equal(lowConfBreak.confidence, 'low')
		assert.equal(lowConfBreak.gapMs, 359_000)
		assert.ok(lowConfBreak.wasteUsd !== null && Math.abs(lowConfBreak.wasteUsd - 0.144) < 1e-9)

		// 9) Unpriced Claude model produces wasteUsd: null, never 0
		const unpricedBreak = byId.get(fixture.ids.unpricedBreakRequestId as RequestId)
		assert.ok(unpricedBreak)
		assert.equal(unpricedBreak.wasteUsd, null)
		assert.equal(unpricedBreak.wasteBasis, 'estimated')

		// 10) Exact write-split conservation
		const expectedTotalWrites = synced.requests
			.filter((r) => r.replayOf === null && r.usageTrust === 'exact')
			.reduce((sum, r) => sum + r.tokens.cacheWrite5m + r.tokens.cacheWrite1h, 0)
		assert.equal(analysis.writeSplit.totalWriteTokens, expectedTotalWrites)
		assert.equal(
			analysis.writeSplit.coldStartTokens +
				analysis.writeSplit.growthTokens +
				analysis.writeSplit.rewriteTokens,
			expectedTotalWrites,
		)

		// 11) Subagent 5m -> 1h counterfactual has negative net and does NOT recommend TTL change
		const subCf = analysis.ttlCounterfactual.find((r) => r.threadClass === 'subagent')
		assert.ok(subCf)
		assert.equal(subCf.currentTier, '5m')
		assert.equal(subCf.candidateTier, '1h')
		assert.ok(subCf.netSavingUsd < 0)
		assert.equal(subCf.recommendChange, false)

		// Idle resume captures the >1h main break and recommends compacting/starting fresh
		assert.equal(analysis.idleResumeTotals.threads, 1)
		assert.equal(analysis.idleResumeTotals.breaks, 1)
		assert.equal(analysis.recommendation.kind, 'idle_resume')
	})
})

test('TTL counterfactual recommends switching to 1h when net > 0 and does not recommend when net <= 0', () => {
	const snapshots = loadPriceSnapshots()
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)

	// Positive net scenario: small cold start (10k) + large repeated 5m TTL rewrites after 20m gaps
	// Cold start premium (5m->1h): 10,000 * (8 - 5) / 1e6 = $0.03
	// Break 1 (after 20m): prevP=50,000, read=0, W5m=50,000 -> rewrite=50,000, nonRewrite5m=0
	//   gross saving = 50,000 * (5 - 0.2) / 1e6 = $0.24
	// Break 2 (after 20m): prevP=50,000, read=0, W5m=50,000 -> rewrite=50,000, nonRewrite5m=0
	//   gross saving = 50,000 * (5 - 0.2) / 1e6 = $0.24
	// Net = $0.48 - $0.03 = +$0.45 > 0 -> recommendChange: true!
	const subThread = makeThread('t-pos-sub', 'subagent')
	const posRequests: Request[] = [
		makeRequest({
			id: 'p0',
			thread: 't-pos-sub',
			seq: 0,
			at: baseAt,
			uncached: 40_000,
			cacheWrite5m: 10_000,
		}),
		makeRequest({
			id: 'p1',
			thread: 't-pos-sub',
			seq: 1,
			at: baseAt + 20 * 60_000,
			cacheRead: 0,
			cacheWrite5m: 50_000,
		}),
		makeRequest({
			id: 'p2',
			thread: 't-pos-sub',
			seq: 2,
			at: baseAt + 40 * 60_000,
			cacheRead: 0,
			cacheWrite5m: 50_000,
		}),
	]
	const posAnalysis = analyzeCacheBreaks({
		threads: [subThread],
		requests: posRequests,
		snapshots,
	})
	const posCf = posAnalysis.ttlCounterfactual.find((r) => r.threadClass === 'subagent')
	assert.ok(posCf)
	assert.ok(Math.abs(posCf.grossSavingUsd - 0.48) < 1e-9)
	assert.ok(Math.abs(posCf.premiumUsd - 0.03) < 1e-9)
	assert.ok(Math.abs(posCf.netSavingUsd - 0.45) < 1e-9)
	assert.equal(posCf.recommendChange, true)
	assert.equal(posAnalysis.recommendation.kind, 'ttl_change')
	assert.ok(Math.abs(posAnalysis.recommendation.netUsd - 0.45) < 1e-9)

	// Negative net scenario: large non-rewrite 5m writes with zero TTL breaks
	const negRequests: Request[] = [
		makeRequest({ id: 'n0', thread: 't-pos-sub', seq: 0, at: baseAt, cacheWrite5m: 100_000 }),
		makeRequest({
			id: 'n1',
			thread: 't-pos-sub',
			seq: 1,
			at: baseAt + 60_000,
			cacheRead: 100_000,
			cacheWrite5m: 50_000,
		}),
	]
	const negAnalysis = analyzeCacheBreaks({
		threads: [subThread],
		requests: negRequests,
		snapshots,
	})
	const negCf = negAnalysis.ttlCounterfactual.find((r) => r.threadClass === 'subagent')
	assert.ok(negCf)
	assert.equal(negCf.grossSavingUsd, 0)
	assert.ok(negCf.premiumUsd > 0)
	assert.ok(negCf.netSavingUsd < 0)
	assert.equal(negCf.recommendChange, false)
	assert.equal(negAnalysis.recommendation.kind, 'keep_defaults')
})

test('each of the four prefix mutation signals independently triggers prefix_mutation, combined signals preserve order, and Haiku largePrompt applies', () => {
	const snapshots = loadPriceSnapshots()
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)
	const thread = makeThread('t-signals', 'main')
	const requests: Request[] = [
		makeRequest({
			id: 's0',
			thread: 't-signals',
			seq: 0,
			at: baseAt,
			model: 'claude-haiku-5-5',
			cacheWrite5m: 120_000,
		}),
		// P = 120,000 > 100,000 -> Haiku largePrompt card applies (write5m = 0.625, read = 0.05)
		makeRequest({
			id: 's1',
			thread: 't-signals',
			seq: 1,
			at: baseAt + 30_000,
			model: 'claude-haiku-5-5',
			cacheRead: 20_000,
			cacheWrite5m: 100_000,
		}),
	]

	for (const signal of PREFIX_MUTATION_SIGNALS) {
		const single = analyzeCacheBreaks({
			threads: [thread],
			requests,
			prefixMutations: [{ thread: 't-signals' as ThreadId, seq: 1, signal }],
			snapshots,
		})
		assert.equal(single.totals.breaks, 1)
		assert.equal(single.breaks[0]!.cause, 'prefix_mutation')
		assert.deepEqual(single.breaks[0]!.signals, [signal])
	}

	const prefixMutations: PrefixMutationEvent[] = [
		{ thread: 't-signals' as ThreadId, seq: 1, signal: 'skill_listing' },
		{ thread: 't-signals' as ThreadId, seq: 1, signal: 'mcp_instructions_delta' },
	]

	const analysis = analyzeCacheBreaks({ threads: [thread], requests, prefixMutations, snapshots })
	assert.equal(analysis.totals.breaks, 1)
	const ev = analysis.breaks[0]!
	assert.equal(ev.cause, 'prefix_mutation')
	assert.deepEqual(ev.signals, ['mcp_instructions_delta', 'skill_listing'])
	// 100,000 * (0.625 - 0.05) / 1e6 = 0.0575, basis 'estimated' because Haiku cache prices are derived
	assert.ok(ev.wasteUsd !== null && Math.abs(ev.wasteUsd - 0.0575) < 1e-9)
	assert.equal(ev.wasteBasis, 'estimated')

	const explained = explainCacheBreak(
		{ threads: [thread], requests, prefixMutations, snapshots },
		's1' as RequestId,
	)
	assert.equal(explained.status, 'break')
	if (explained.status === 'break') {
		assert.equal(explained.event.prevRequestId, 's0')
		assert.equal(explained.event.prevPromptTokens, 120_000)
		assert.equal(explained.event.cacheReadTokens, 20_000)
		assert.equal(explained.event.lossTokens, 100_000)
		assert.equal(explained.event.rewriteTokens, 100_000)
		assert.equal(explained.event.priceSnapshotId, '2026-11-25')
		assert.deepEqual(explained.event.signals, ['mcp_instructions_delta', 'skill_listing'])
	}
})

test('counterfactual withholds TTL advice when incomplete, accounts writes after partial usage, charges partial-break 1h reads, and explainBreak reports exact snapshot used', () => {
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)

	// 1) Missing cacheWrite1h rate leaves 5m->1h premium unpriced -> incomplete: true, recommendChange: false
	const partialCardSnap = parsePriceSnapshot({
		asOf: '2026-11-25',
		source: 'synthetic',
		models: {
			'claude-opus-5-5': {
				input: 4,
				output: 20,
				cacheRead: 0.2,
				cacheWrite5m: 5,
				cacheWrite1h: null,
			},
		},
	})
	const subThread = makeThread('t-inc-sub', 'subagent')
	const incAnalysis = analyzeCacheBreaks({
		threads: [subThread],
		requests: [
			makeRequest({ id: 'i0', thread: 't-inc-sub', seq: 0, at: baseAt, cacheWrite5m: 50_000 }),
			makeRequest({
				id: 'i1',
				thread: 't-inc-sub',
				seq: 1,
				at: baseAt + 20 * 60_000,
				cacheRead: 0,
				cacheWrite5m: 50_000,
			}),
		],
		snapshots: [partialCardSnap],
	})
	const incCf = incAnalysis.ttlCounterfactual.find((r) => r.threadClass === 'subagent')
	assert.ok(incCf)
	assert.equal(incCf.incomplete, true)
	assert.ok(incCf.unpricedEvents > 0)
	assert.equal(incCf.recommendChange, false)
	assert.equal(incAnalysis.recommendation.kind, 'keep_defaults')
	assert.equal(incAnalysis.recommendation.basis, 'estimated')
	assert.match(incAnalysis.recommendation.action, /incomplete/i)

	// 2) Exact request following a partial-usage predecessor charges both 5m->1h write premium and 1h->5m read penalty
	const snapshots = loadPriceSnapshots()
	const afterPartialThread = makeThread('t-after-partial', 'subagent')
	const afterPartial = analyzeCacheBreaks({
		threads: [afterPartialThread],
		requests: [
			makeRequest({
				id: 'ap0',
				thread: 't-after-partial',
				seq: 0,
				at: baseAt,
				model: 'gpt-5.6-sol',
				uncached: 1_000,
				usageTrust: 'partial',
			}),
			makeRequest({
				id: 'ap1',
				thread: 't-after-partial',
				seq: 1,
				at: baseAt + 60_000,
				model: 'claude-opus-5-5',
				cacheWrite5m: 100_000,
				usageTrust: 'exact',
			}),
		],
		snapshots,
	})
	const apCf = afterPartial.ttlCounterfactual.find((r) => r.threadClass === 'subagent')
	assert.ok(apCf)
	// 100,000 * (8 - 5) / 1e6 = $0.30
	assert.ok(Math.abs(apCf.premiumUsd - 0.3) < 1e-9)

	// Partial predecessor with 1h writes followed within (5m, 1h] by exact request reading cached tokens charges 1h->5m read penalty
	const partial1hPredThread = makeThread('t-after-partial-1h', 'main')
	const partial1hPred = analyzeCacheBreaks({
		threads: [partial1hPredThread],
		requests: [
			makeRequest({
				id: 'ap1h0',
				thread: 't-after-partial-1h',
				seq: 0,
				at: baseAt,
				model: 'gpt-5.6-sol',
				cacheWrite1h: 50_000,
				usageTrust: 'partial',
			}),
			makeRequest({
				id: 'ap1h1',
				thread: 't-after-partial-1h',
				seq: 1,
				at: baseAt + 20 * 60_000,
				model: 'claude-opus-5-5',
				cacheRead: 50_000,
				cacheWrite1h: 10_000,
				usageTrust: 'exact',
			}),
		],
		snapshots,
	})
	const ap1hCf = partial1hPred.ttlCounterfactual.find((r) => r.threadClass === 'main')
	assert.ok(ap1hCf)
	// Gross = 10k * (8-5)/1e6 = $0.03; Premium = 50k * (5-0.2)/1e6 = $0.24 -> net = -$0.21
	assert.ok(Math.abs(ap1hCf.grossSavingUsd - 0.03) < 1e-9)
	assert.ok(Math.abs(ap1hCf.premiumUsd - 0.24) < 1e-9)
	assert.equal(ap1hCf.recommendChange, false)

	// 2b) Mixed 5m+1h predecessor (51k 5m, 49k 1h) followed after 20m by 49k surviving reads charges 1h->5m penalty
	const mixedThread = makeThread('t-mixed-1h', 'main')
	const mixedRes = analyzeCacheBreaks({
		threads: [mixedThread],
		requests: [
			makeRequest({
				id: 'mx0',
				thread: 't-mixed-1h',
				seq: 0,
				at: baseAt,
				cacheWrite5m: 51_000,
				cacheWrite1h: 49_000,
			}),
			makeRequest({
				id: 'mx1',
				thread: 't-mixed-1h',
				seq: 1,
				at: baseAt + 20 * 60_000,
				cacheRead: 49_000,
				cacheWrite1h: 3_000,
			}),
		],
		snapshots,
	})
	const mixedCf = mixedRes.ttlCounterfactual.find((r) => r.threadClass === 'main')
	assert.ok(mixedCf)
	assert.equal(mixedCf.currentTier, '1h')
	// Gross = 52k * (8-5)/1e6 = $0.156; Premium = 49k * (5-0.2)/1e6 = $0.2352 -> net = -$0.0792
	assert.ok(Math.abs(mixedCf.grossSavingUsd - 0.156) < 1e-9)
	assert.ok(Math.abs(mixedCf.premiumUsd - 0.2352) < 1e-9)
	assert.equal(mixedCf.recommendChange, false)

	// 2c) 1h read evidence persists across an intermediate read-only request after a mixed 5m+1h write
	const mixedReadOnlyThread = makeThread('t-mixed-ro', 'main')
	const mixedReadOnlyRes = analyzeCacheBreaks({
		threads: [mixedReadOnlyThread],
		requests: [
			makeRequest({
				id: 'mro0',
				thread: 't-mixed-ro',
				seq: 0,
				at: baseAt,
				cacheWrite5m: 51_000,
				cacheWrite1h: 49_000,
			}),
			makeRequest({
				id: 'mro1',
				thread: 't-mixed-ro',
				seq: 1,
				at: baseAt + 20 * 60_000,
				cacheRead: 49_000,
			}),
			makeRequest({
				id: 'mro2',
				thread: 't-mixed-ro',
				seq: 2,
				at: baseAt + 40 * 60_000,
				cacheRead: 49_000,
				cacheWrite1h: 43_000,
			}),
		],
		snapshots,
	})
	const mroCf = mixedReadOnlyRes.ttlCounterfactual.find((r) => r.threadClass === 'main')
	assert.ok(mroCf)
	assert.equal(mroCf.currentTier, '1h')
	assert.equal(mroCf.eligibleEvents, 2)
	// Gross = 92k * (8-5)/1e6 = $0.276; Premium = (49k + 49k) * (5-0.2)/1e6 = $0.4704 -> net = -$0.1944
	assert.ok(Math.abs(mroCf.grossSavingUsd - 0.276) < 1e-9)
	assert.ok(Math.abs(mroCf.premiumUsd - 0.4704) < 1e-9)
	assert.equal(mroCf.recommendChange, false)

	// 2d) Unpriced idle-resume break reports unknown cost instead of claiming no idle breaks were detected
	const unpricedIdleThread = makeThread('t-unpriced-idle', 'main')
	const unpricedIdleRes = analyzeCacheBreaks({
		threads: [unpricedIdleThread],
		requests: [
			makeRequest({
				id: 'ui0',
				thread: 't-unpriced-idle',
				seq: 0,
				at: baseAt,
				model: 'claude-sonnet-4-6',
				cacheWrite1h: 50_000,
			}),
			makeRequest({
				id: 'ui1',
				thread: 't-unpriced-idle',
				seq: 1,
				at: baseAt + 2 * 60 * 60_000,
				model: 'claude-sonnet-4-6',
				cacheRead: 0,
				cacheWrite1h: 50_000,
			}),
		],
		snapshots,
	})
	assert.equal(unpricedIdleRes.idleResumeTotals.breaks, 1)
	assert.equal(unpricedIdleRes.idleResumeTotals.wasteUsd, null)
	assert.equal(unpricedIdleRes.recommendation.kind, 'keep_defaults')
	assert.equal(unpricedIdleRes.recommendation.basis, 'estimated')
	assert.match(unpricedIdleRes.recommendation.action, /unpriced cost/i)
	assert.ok(!/no idle/i.test(unpricedIdleRes.recommendation.action))

	// 3) Partial break on 1h tier inside (5m, 1h] charges surviving cacheRead in 1h->5m premium
	const mainThread = makeThread('t-1h-partial', 'main')
	const partial1h = analyzeCacheBreaks({
		threads: [mainThread],
		requests: [
			makeRequest({ id: 'h0', thread: 't-1h-partial', seq: 0, at: baseAt, cacheWrite1h: 100_000 }),
			makeRequest({
				id: 'h1',
				thread: 't-1h-partial',
				seq: 1,
				at: baseAt + 20 * 60_000,
				cacheRead: 40_000,
				cacheWrite1h: 60_000,
			}),
		],
		snapshots,
	})
	const mainCf = partial1h.ttlCounterfactual.find((r) => r.threadClass === 'main')
	assert.ok(mainCf)
	assert.equal(mainCf.currentTier, '1h')
	assert.equal(mainCf.eligibleEvents, 1)
	// Surviving 40,000 cacheRead * (5 - 0.2) / 1e6 = $0.192
	assert.ok(Math.abs(mainCf.premiumUsd - 0.192) < 1e-9)

	// 4) buildExplainBreakView reports the exact historical snapshot used and null when unpriced
	const olderSnap = snapshots[0]!
	const newerSnap = parsePriceSnapshot({
		asOf: '2026-12-01',
		source: 'synthetic-newer',
		models: olderSnap.models,
	})
	const historicalView = buildExplainBreakView({
		threads: [mainThread],
		requests: [
			makeRequest({
				id: 'hist0',
				thread: 't-1h-partial',
				seq: 0,
				at: Date.UTC(2026, 10, 26, 10, 0, 0),
				cacheWrite1h: 100_000,
			}),
			makeRequest({
				id: 'hist1',
				thread: 't-1h-partial',
				seq: 1,
				at: Date.UTC(2026, 10, 26, 12, 0, 0),
				cacheRead: 0,
				cacheWrite1h: 100_000,
			}),
		],
		snapshots: [olderSnap, newerSnap],
		requestId: 'hist1' as RequestId,
	})
	assert.equal(historicalView.priceSnapshotId, '2026-11-25')
	assert.equal(historicalView.latestAvailableSnapshotId, '2026-12-01')

	const unpricedExplainView = buildExplainBreakView({
		threads: [mainThread],
		requests: [
			makeRequest({
				id: 'u0',
				thread: 't-1h-partial',
				seq: 0,
				at: Date.UTC(2026, 10, 26, 10, 0, 0),
				model: 'claude-sonnet-4-6',
				cacheWrite5m: 50_000,
			}),
			makeRequest({
				id: 'u1',
				thread: 't-1h-partial',
				seq: 1,
				at: Date.UTC(2026, 10, 26, 10, 20, 0),
				model: 'claude-sonnet-4-6',
				cacheRead: 0,
				cacheWrite5m: 50_000,
			}),
		],
		snapshots: [olderSnap, newerSnap],
		requestId: 'u1' as RequestId,
	})
	assert.equal(unpricedExplainView.result.status, 'break')
	assert.equal(unpricedExplainView.priceSnapshotId, null)
	assert.equal(unpricedExplainView.latestAvailableSnapshotId, '2026-12-01')
})

test('CLI cache and explain break work across text, json, and summary without leaking private data or SENTINEL-PRIVATE', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger')
		const fixture = createCacheBreakFixture(claudeDir)

		const runCapture = async (argv: string[]) => {
			const stdout: string[] = []
			const stderr: string[] = []
			const code = await runCli(
				argv,
				{ stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
				{ claudeDir, ledgerHome },
			)
			return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
		}

		// cache --summary: aggregate numbers only, ZERO thread/session/request IDs or SENTINEL-PRIVATE
		const cacheSummary = await runCapture(['cache', '--summary'])
		assert.equal(cacheSummary.code, 0)
		assert.equal(cacheSummary.stderr, '')
		assert.match(cacheSummary.stdout, /^breaks: 8 /m)
		assert.match(cacheSummary.stdout, /^by_cause:$/m)
		assert.match(cacheSummary.stdout, /^ttl_counterfactual:$/m)
		assert.ok(!cacheSummary.stdout.includes('$-'), 'negative dollars must format as -$X.XX')
		assert.match(cacheSummary.stdout, /subagent \(5m->1h\):.*net=-\$\d+\.\d{2} recommend=no/)
		assert.ok(!cacheSummary.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!cacheSummary.stdout.includes('sess-cache-main'))
		assert.ok(!cacheSummary.stdout.includes('proj-cache'))
		assert.ok(!cacheSummary.stdout.includes(fixture.ids.ttl1hIdleResumeRequestId))
		assert.ok(!cacheSummary.stdout.includes(claudeDir))

		// cache --json: matches buildCacheView
		const cacheJson = await runCapture(['cache', '--json'])
		assert.equal(cacheJson.code, 0)
		const parsedCache = JSON.parse(cacheJson.stdout) as CacheView
		assert.equal(parsedCache.view, 'cache')
		assert.equal(parsedCache.totals.breaks, 8)
		assert.ok(!cacheJson.stdout.includes(SENTINEL_PRIVATE))

		// explain break <id> --json for a break
		const explainJson = await runCapture([
			'explain',
			'break',
			fixture.ids.prefixMutationRequestId,
			'--json',
		])
		assert.equal(explainJson.code, 0)
		const parsedExplain = JSON.parse(explainJson.stdout) as ExplainBreakView
		assert.equal(parsedExplain.result.status, 'break')
		if (parsedExplain.result.status === 'break') {
			assert.equal(parsedExplain.result.event.cause, 'prefix_mutation')
			assert.deepEqual(parsedExplain.result.event.signals, ['deferred_tools_delta'])
		}
		assert.ok(!explainJson.stdout.includes(SENTINEL_PRIVATE))

		// explain break <id> --summary strips all IDs and paths
		const explainSummary = await runCapture([
			'explain',
			'break',
			fixture.ids.ttlLowConfidenceRequestId,
			'--summary',
		])
		assert.equal(explainSummary.code, 0)
		assert.match(explainSummary.stdout, /^status: break$/m)
		assert.match(explainSummary.stdout, /^cause: ttl_expiry$/m)
		assert.match(explainSummary.stdout, /^confidence: low$/m)
		assert.ok(!explainSummary.stdout.includes(fixture.ids.ttlLowConfidenceRequestId))
		assert.ok(!explainSummary.stdout.includes('sess-cache-main'))
		assert.ok(!explainSummary.stdout.includes(SENTINEL_PRIVATE))

		// explain break <id> for a non-break (cold start and cache hit)
		const explainCold = await runCapture([
			'explain',
			'break',
			fixture.ids.coldStartRequestId,
			'--summary',
		])
		assert.equal(explainCold.code, 0)
		assert.match(explainCold.stdout, /^status: not_a_break$/m)
		assert.match(explainCold.stdout, /^reason: cold_start$/m)

		const explainHit = await runCapture(['explain', 'break', fixture.ids.hitRequestId, '--summary'])
		assert.equal(explainHit.code, 0)
		assert.match(explainHit.stdout, /^status: not_a_break$/m)
		assert.match(explainHit.stdout, /^reason: cache_hit$/m)

		// explain break <unknown> exits with code 1
		const explainMissing = await runCapture(['explain', 'break', 'msg_does_not_exist', '--summary'])
		assert.equal(explainMissing.code, 1)
		assert.match(explainMissing.stdout, /^status: not_found$/m)
		assert.ok(!explainMissing.stdout.includes('msg_does_not_exist'))

		// Invalid explain invocation exits with code 2
		const badExplain = await runCapture(['explain', 'unknown', 'id'])
		assert.equal(badExplain.code, 2)

		// Direct buildCacheView & buildExplainBreakView match CLI JSON
		const synced = await syncClaude({ claudeDir })
		const directCache = buildCacheView({
			threads: synced.threads,
			requests: synced.requests,
			prefixMutations: synced.prefixMutations,
			snapshots: synced.snapshots,
		})
		assert.equal(directCache.totals.breaks, parsedCache.totals.breaks)
		assert.equal(directCache.totals.wasteUsd, parsedCache.totals.wasteUsd)

		const directExplain = buildExplainBreakView({
			threads: synced.threads,
			requests: synced.requests,
			prefixMutations: synced.prefixMutations,
			snapshots: synced.snapshots,
			requestId: fixture.ids.ttl1hIdleResumeRequestId as RequestId,
		})
		assert.equal(directExplain.result.status, 'break')
	})
})
