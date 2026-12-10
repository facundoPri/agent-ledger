import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeModelId, readClaudeCorpus } from '../src/adapters/claude.ts'
import { runCli } from '../src/cli.ts'
import type { ModelId, Request, RequestId, Thread, ThreadId } from '../src/domain.ts'
import {
	checkCostStatePrices,
	parsePriceSnapshot,
	priceRequest,
	priceTokens,
	selectPriceSnapshot,
} from '../src/engine/cost.ts'
import { classifyCommand } from '../src/engine/command-class.ts'
import { dedupeRequests } from '../src/engine/dedupe.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { CacheStore } from '../src/store.ts'
import { syncCache, syncClaude } from '../src/sync.ts'
import { buildDoctorView, buildSummaryView, type DoctorView, type SummaryView } from '../src/views.ts'
import {
	createClaudeFixture,
	createClaudeV2Fixture,
	createOrcaFixture,
	SENTINEL_PRIVATE,
	V2_FIXTURE_BRANCH,
	V2_FIXTURE_COMMANDS,
} from './fixtures/make.ts'

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-claude-test-'))
	return fn(dir).finally(() => {
		rmSync(dir, { recursive: true, force: true })
	})
}

test('adapter collapses split content blocks to last usage, links subagent meta, skips synthetic, and records torn line safely', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const fixture = createClaudeFixture(claudeDir)

		const corpus = await readClaudeCorpus({ claudeDir })
		assert.equal(corpus.filesScanned, fixture.expected.threads)
		assert.equal(corpus.threads.length, fixture.expected.threads)

		const mainThread = corpus.threads.find((t) => t.source === 'main' && t.sessionId === 'sess-main-001')
		const subThread = corpus.threads.find((t) => t.source === 'subagent')
		const wfThread = corpus.threads.find((t) => t.source === 'workflow')
		const forkThread = corpus.threads.find((t) => t.source === 'main' && t.sessionId === 'sess-fork-002')
		assert.ok(mainThread)
		assert.ok(subThread)
		assert.ok(wfThread)
		assert.ok(forkThread)

		assert.deepEqual(subThread.parent, {
			thread: mainThread.id,
			toolUseId: 'toolu_sub_001',
		})
		assert.equal(subThread.agentType, 'Explore')
		assert.equal(wfThread.parent, null)
		assert.equal(wfThread.agentType, 'workflow-worker')

		// Split blocks sharing msg_split_001 in mainThread collapse to 1 request keeping last block's usage
		const mainSplitReqs = corpus.requests.filter(
			(r) => r.thread === mainThread.id && r.id === ('msg_split_001' as RequestId),
		)
		assert.equal(mainSplitReqs.length, 1)
		assert.equal(mainSplitReqs[0]!.model, 'claude-opus-5-5')
		assert.equal(mainSplitReqs[0]!.tokens.output, 450)
		assert.equal(mainSplitReqs[0]!.tokens.reasoning, 80)
		assert.equal(mainSplitReqs[0]!.tokens.cacheWrite5m, 10_000)
		assert.equal(mainSplitReqs[0]!.tokens.cacheWrite1h, 5_000)
		assert.equal(mainSplitReqs[0]!.usageTrust, 'exact')
		assert.equal(mainSplitReqs[0]!.skill, 'synth-skill')

		// <synthetic> record is skipped completely
		assert.equal(
			corpus.requests.some((r) => r.id === ('msg_synth_001' as RequestId)),
			false,
		)

		// gpt-family request is flagged with usageTrust: 'partial'
		const gptReq = corpus.requests.find((r) => r.id === ('msg_gpt_001' as RequestId))
		assert.ok(gptReq)
		assert.equal(gptReq.model, 'gpt-5.3-codex-spark')
		assert.equal(gptReq.usageTrust, 'partial')

		// Torn last line records only { file, line, errorName } and never leaks private content
		assert.equal(corpus.parseErrors.length, 1)
		const err = corpus.parseErrors[0]!
		assert.deepEqual(Object.keys(err).sort(), ['errorName', 'file', 'line'])
		assert.equal(err.file, 'proj-alpha/sess-main-001.jsonl')
		assert.equal(err.errorName, 'SyntaxError')
		assert.ok(err.line > 1)

		// Sentinel privacy check across every emitted fact and error
		assert.ok(!JSON.stringify(corpus).includes(SENTINEL_PRIVATE))
	})
})

test('normalizeModelId strips control characters, [1m], and -YYYYMMDD suffixes', () => {
	assert.equal(normalizeModelId('claude-opus-5-5[1m]'), 'claude-opus-5-5')
	assert.equal(normalizeModelId('claude-haiku-4-5-20251001'), 'claude-haiku-4-5')
	assert.equal(normalizeModelId('claude-haiku-5-5-20260901[1m]'), 'claude-haiku-5-5')
	assert.equal(normalizeModelId('gpt-5.6-sol'), 'gpt-5.6-sol')
	assert.equal(normalizeModelId('\u001b[31mclaude-opus-5-5\r\n'), '[31mclaude-opus-5-5')
})

test('dedupeRequests marks forked copies as replayOf while preserving thread continuity', () => {
	const threads: Thread[] = [
		{
			id: 'proj/t-early' as ThreadId,
			provider: 'claude',
			sessionId: 't-early',
			parent: null,
			agentType: null,
			source: 'main',
			startedAt: 1_000,
			file: 'proj/t-early.jsonl',
		},
		{
			id: 'proj/t-fork' as ThreadId,
			provider: 'claude',
			sessionId: 't-fork',
			parent: null,
			agentType: null,
			source: 'main',
			startedAt: 2_000,
			file: 'proj/t-fork.jsonl',
		},
	]
	const baseTokens = {
		uncached: 100,
		cacheRead: 1_000,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output: 50,
		reasoning: 0,
	}
	const requests: Request[] = [
		{
			id: 'msg_1' as RequestId,
			thread: 'proj/t-fork' as ThreadId,
			seq: 0,
			segment: 0,
			at: 2_000,
			model: 'claude-opus-5-5' as ModelId,
			tokens: baseTokens,
			usageTrust: 'exact',
			skill: null,
			branch: null,
			cwd: null,
			replayOf: null,
			window: null,
		},
		{
			id: 'msg_1' as RequestId,
			thread: 'proj/t-early' as ThreadId,
			seq: 0,
			segment: 0,
			at: 1_000,
			model: 'claude-opus-5-5' as ModelId,
			tokens: baseTokens,
			usageTrust: 'exact',
			skill: null,
			branch: null,
			cwd: null,
			replayOf: null,
			window: null,
		},
	]

	const result = dedupeRequests(threads, requests)
	assert.equal(result.replayCount, 1)
	assert.equal(result.requests.length, 2)
	assert.equal(result.requests[0]!.replayOf, 'msg_1')
	assert.equal(result.requests[1]!.replayOf, null)
})

test('cost engine applies Haiku largePrompt strictly above 100k, returns null for unknown model or null tier, and selects snapshots by date', () => {
	const snapshots = loadPriceSnapshots()
	const snap = snapshots.find((entry) => entry.asOf === '2026-11-25')
	assert.ok(snap, 'expected 2026-11-25 snapshot')

	// Boundary test: P = 100,000 uses base Haiku 5.5 card; P = 100,001 uses largePrompt card
	const atBoundary = priceTokens(snap, 'claude-haiku-5-5' as ModelId, {
		uncached: 10_000,
		cacheRead: 90_000,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output: 1_000,
		reasoning: 0,
	})
	assert.equal(atBoundary.kind, 'priced')
	assert.equal(atBoundary.usedLargePrompt, false)
	assert.equal(atBoundary.usedDerivedPrice, true)
	assert.ok(Math.abs(atBoundary.costUsd - 0.0024) < 1e-12)

	const aboveBoundary = priceTokens(snap, 'claude-haiku-5-5' as ModelId, {
		uncached: 10_001,
		cacheRead: 90_000,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output: 1_000,
		reasoning: 0,
	})
	assert.equal(aboveBoundary.kind, 'priced')
	assert.equal(aboveBoundary.usedLargePrompt, true)
	assert.equal(aboveBoundary.usedDerivedPrice, true)
	assert.ok(Math.abs(aboveBoundary.costUsd - 0.0120005) < 1e-12)

	// Unknown model returns unpriced variant with null cost, never 0
	const unknown = priceTokens(snap, 'gpt-5.6-sol' as ModelId, {
		uncached: 500,
		cacheRead: 2_000,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output: 300,
		reasoning: 0,
	})
	assert.equal(unknown.kind, 'unpriced')
	assert.equal(unknown.costUsd, null)
	assert.equal(unknown.unpricedReason, 'unknown_model')

	// Null tier price returns unpriced variant when tokens > 0 on that tier
	const customSnap = parsePriceSnapshot({
		asOf: '2026-11-25',
		source: 'synthetic',
		models: {
			'claude-partial-card': {
				input: 1,
				output: 5,
				cacheRead: null,
				cacheWrite5m: 1.25,
				cacheWrite1h: 2,
			},
		},
	})
	const nullTierHit = priceTokens(customSnap, 'claude-partial-card' as ModelId, {
		uncached: 1_000,
		cacheRead: 500,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output: 100,
		reasoning: 0,
	})
	assert.equal(nullTierHit.kind, 'unpriced')
	assert.equal(nullTierHit.costUsd, null)
	assert.equal(nullTierHit.unpricedReason, 'null_tier')

	// Historical requests before earliest snapshot fall back to earliest snapshot; newer snapshots apply on/after asOf
	const newerSnap = parsePriceSnapshot({
		asOf: '2026-12-01',
		source: 'synthetic-newer',
		models: snap.models,
	})
	const selectedOld = selectPriceSnapshot([snap, newerSnap], Date.UTC(2026, 6, 1))
	const selectedMid = selectPriceSnapshot([snap, newerSnap], Date.UTC(2026, 10, 26))
	const selectedNew = selectPriceSnapshot([snap, newerSnap], Date.UTC(2026, 11, 2))
	assert.equal(selectedOld?.asOf, '2026-11-25')
	assert.equal(selectedMid?.asOf, '2026-11-25')
	assert.equal(selectedNew?.asOf, '2026-12-01')

	// Empty snapshots list returns unpriced variant
	const noSnapResult = priceRequest([], {
		id: 'msg_x' as RequestId,
		thread: 't' as ThreadId,
		seq: 0,
		segment: 0,
		at: Date.UTC(2026, 10, 25),
		model: 'claude-opus-5-5' as ModelId,
		tokens: { uncached: 10, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 10, reasoning: 0 },
		usageTrust: 'exact',
		skill: null,
		branch: null,
		cwd: null,
		replayOf: null,
		window: null,
	})
	assert.equal(noSnapResult.kind, 'unpriced')
	assert.equal(noSnapResult.costUsd, null)
	assert.equal(noSnapResult.unpricedReason, 'no_snapshot')
})

test('views and CLI summary/doctor/sync produce exact totals, exclude replays, validate cost-state oracle, and never leak SENTINEL-PRIVATE', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const orcaDir = join(root, 'orca')
		const ledgerHome = join(root, 'ledger-home')
		const fixture = createClaudeFixture(claudeDir)
		createOrcaFixture(orcaDir)

		const synced = await syncClaude({ claudeDir })
		const summary = buildSummaryView({
			threads: synced.threads,
			requests: synced.requests,
			snapshots: synced.snapshots,
		})
		const doctor = buildDoctorView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			costStates: synced.costStates,
			parseErrors: synced.parseErrors,
			snapshots: synced.snapshots,
		})

		assert.equal(summary.totals.threads, fixture.expected.threads)
		assert.equal(summary.totals.requests, fixture.expected.requests)
		assert.equal(summary.totals.claudeFamilyRequests, fixture.expected.claudeFamilyRequests)
		assert.equal(summary.totals.replays, fixture.expected.replays)
		assert.equal(summary.totals.unpricedRequests, fixture.expected.unpricedRequests)
		assert.equal(summary.totals.derivedPriceRequests, fixture.expected.derivedPriceRequests)
		assert.equal(summary.totals.partialUsageRequests, fixture.expected.partialUsageRequests)
		assert.ok(summary.totals.claudeFamilyCostUsd !== null)
		assert.ok(
			Math.abs(summary.totals.claudeFamilyCostUsd - fixture.expected.claudeFamilyCostUsd) < 1e-9,
		)

		// Unpriced models show null cost (never 0)
		const gptRow = summary.byModel.find((r) => r.model === 'gpt-5.3-codex-spark')
		assert.ok(gptRow)
		assert.equal(gptRow.costUsd, null)
		assert.equal(gptRow.costBasis, 'estimated')
		assert.equal(gptRow.tokens.basis, 'estimated')

		const opusRow = summary.byModel.find((r) => r.model === 'claude-opus-5-5')
		assert.ok(opusRow)
		assert.equal(opusRow.requests, 1)
		assert.equal(opusRow.replays, 1)
		assert.equal(opusRow.costBasis, 'exact')
		assert.ok(opusRow.costUsd !== null && Math.abs(opusRow.costUsd - 0.1098) < 1e-9)

		// Thread classes are separated cleanly
		const mainClass = summary.byThreadClass.find((c) => c.threadClass === 'main')
		const subClass = summary.byThreadClass.find((c) => c.threadClass === 'subagent')
		const wfClass = summary.byThreadClass.find((c) => c.threadClass === 'workflow')
		assert.equal(mainClass?.threads, 2)
		assert.equal(subClass?.threads, 1)
		assert.equal(wfClass?.threads, 1)

		// Doctor price check passes with median 1.0000 for Opus 5.5 and Sonnet 5.5
		assert.equal(doctor.ok, true)
		assert.equal(doctor.priceCheck.ok, true)
		assert.equal(doctor.parseErrors.count, 1)
		const opusCheck = doctor.priceCheck.models.find((m) => m.model === 'claude-opus-5-5')
		const sonnetCheck = doctor.priceCheck.models.find((m) => m.model === 'claude-sonnet-5-5')
		assert.ok(opusCheck && Math.abs(opusCheck.medianRatio - 1) < 1e-9)
		assert.ok(sonnetCheck && Math.abs(sonnetCheck.medianRatio - 1) < 1e-9)

		// CLI commands: sync, summary (--json, --summary), doctor (--json, --summary)
		const runCapture = async (argv: string[]) => {
			const stdout: string[] = []
			const stderr: string[] = []
			const code = await runCli(
				argv,
				{ stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
				{ claudeDir, orcaDir, ledgerHome },
			)
			return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
		}

		const syncRes = await runCapture(['sync', '--summary'])
		assert.equal(syncRes.code, 0)
		assert.equal(syncRes.stderr, '')
		assert.match(syncRes.stdout, /^claude_threads: 4$/m)
		assert.match(syncRes.stdout, /^claude_requests: 7$/m)
		assert.match(syncRes.stdout, /^claude_replays: 1$/m)
		assert.ok(!syncRes.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!syncRes.stdout.includes(claudeDir))

		const summaryJsonRes = await runCapture(['summary', '--json'])
		assert.equal(summaryJsonRes.code, 0)
		const parsedSummary = JSON.parse(summaryJsonRes.stdout) as SummaryView
		assert.equal(parsedSummary.totals.requests, fixture.expected.requests)
		assert.ok(!summaryJsonRes.stdout.includes(SENTINEL_PRIVATE))

		const summaryBriefRes = await runCapture(['summary', '--summary'])
		assert.equal(summaryBriefRes.code, 0)
		assert.match(summaryBriefRes.stdout, /^requests: 7$/m)
		assert.match(summaryBriefRes.stdout, /^replays: 1$/m)
		assert.ok(!summaryBriefRes.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!summaryBriefRes.stdout.includes('sess-main-001'))
		assert.ok(!summaryBriefRes.stdout.includes('proj-alpha'))

		const doctorBriefRes = await runCapture(['doctor', '--summary'])
		assert.equal(doctorBriefRes.code, 0)
		assert.match(doctorBriefRes.stdout, /^status: ok$/m)
		assert.match(doctorBriefRes.stdout, /^parse_errors: 1$/m)
		assert.ok(!doctorBriefRes.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!doctorBriefRes.stdout.includes('sess-main-001'))
		assert.ok(!doctorBriefRes.stdout.includes('proj-alpha'))

		const doctorJsonRes = await runCapture(['doctor', '--json'])
		assert.equal(doctorJsonRes.code, 0)
		const parsedDoctor = JSON.parse(doctorJsonRes.stdout) as DoctorView
		assert.equal(parsedDoctor.ok, true)
		assert.ok(!doctorJsonRes.stdout.includes(SENTINEL_PRIVATE))
	})
})

test('doctor fails with exit code 1 when cost-state ratio drifts outside 0.99-1.01', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude-drift')
		createClaudeFixture(claudeDir, { driftCostState: true })

		const ledgerHome = join(root, 'ledger-drift')
		const stdout: string[] = []
		const code = await runCli(
			['doctor', '--summary'],
			{ stdout: (line) => stdout.push(line), stderr: () => {} },
			{ claudeDir, ledgerHome },
		)
		assert.equal(code, 1)
		assert.match(stdout.join('\n'), /^status: error$/m)
		assert.match(stdout.join('\n'), /claude-opus-5-5:.*status=fail/)

		// Also verify pure checkCostStatePrices reports unchecked when 0 comparable samples exist
		const snapshots = loadPriceSnapshots()
		const unsplitCheck = checkCostStatePrices(snapshots, [
			{
				model: 'claude-opus-5-5' as ModelId,
				at: Date.UTC(2026, 10, 25),
				tokens: {
					uncached: 100,
					cacheRead: 0,
					cacheWrite5m: 10_000,
					cacheWrite1h: 0,
					output: 100,
					reasoning: 0,
				},
				costUsd: 0.09,
				hasWriteSplit: false,
				webSearchRequests: 0,
			},
		])
		assert.equal(unsplitCheck.skippedUnsplit, 1)
		assert.equal(unsplitCheck.checkedObservations, 0)
		assert.equal(unsplitCheck.status, 'unchecked')
		assert.equal(unsplitCheck.ok, false)
		assert.deepEqual(unsplitCheck.priceSnapshotIdsUsed, [])

		// Doctor reports cost-state check snapshots distinctly even when there are 0 requests
		const doctorOnlyCostState = buildDoctorView({
			threads: [],
			requests: [],
			costStates: [
				{
					model: 'claude-opus-5-5' as ModelId,
					at: Date.UTC(2026, 10, 25),
					tokens: {
						uncached: 1_000,
						cacheRead: 0,
						cacheWrite5m: 0,
						cacheWrite1h: 0,
						output: 100,
						reasoning: 0,
					},
					costUsd: 0.006,
					hasWriteSplit: true,
					webSearchRequests: 0,
				},
			],
			parseErrors: [],
			snapshots,
		})
		assert.deepEqual(doctorOnlyCostState.priceSnapshotIdsUsed, [])
		assert.deepEqual(doctorOnlyCostState.priceCheck.priceSnapshotIdsUsed, ['2026-11-25'])
		assert.equal(doctorOnlyCostState.priceSnapshotId, '2026-11-25')
	})
})

test('edge cases: empty usage ignored, mixed priced/unpriced is estimated, partial Claude propagates, invalid snapshot names file, and abort signal cancels early', async () => {
	await withTempDir(async (root) => {
		// 1) Empty usage: {} must not create an exact zero request or overwrite a valid prior block
		const claudeDir = join(root, 'claude-edge')
		const projDir = join(claudeDir, 'projects', 'proj-edge')
		mkdirSync(projDir, { recursive: true })
		const lines = [
			JSON.stringify({
				sessionId: 'sess-edge',
				timestamp: '2026-11-24T10:00:00.000Z',
				message: {
					id: 'msg_valid_then_empty',
					model: 'claude-opus-5-5',
					usage: { input_tokens: 100, output_tokens: 50 },
				},
				type: 'assistant',
			}),
			JSON.stringify({
				sessionId: 'sess-edge',
				timestamp: '2026-11-24T10:00:01.000Z',
				message: {
					id: 'msg_valid_then_empty',
					model: 'claude-opus-5-5',
					usage: {},
				},
				type: 'assistant',
			}),
			JSON.stringify({
				sessionId: 'sess-edge',
				timestamp: '2026-11-24T10:00:02.000Z',
				message: {
					id: 'msg_only_empty',
					model: 'claude-opus-5-5',
					usage: {},
				},
				type: 'assistant',
			}),
			// Torn unrecognized leading type ending in '}' must still record a parse error
			'{"type":"future-event","nested":{}',
		]
		writeFileSync(join(projDir, 'sess-edge.jsonl'), `${lines.join('\n')}\n`, 'utf8')

		const corpus = await readClaudeCorpus({ claudeDir })
		assert.equal(corpus.requests.length, 1)
		assert.equal(corpus.requests[0]!.id, 'msg_valid_then_empty')
		assert.equal(corpus.requests[0]!.tokens.uncached, 100)
		assert.equal(corpus.requests[0]!.tokens.output, 50)
		assert.equal(corpus.parseErrors.length, 1)
		assert.equal(corpus.parseErrors[0]!.errorName, 'SyntaxError')

		// 2) Pre-aborted AbortSignal cancels before returning even on empty/small dirs
		const controller = new AbortController()
		controller.abort()
		await assert.rejects(
			() => readClaudeCorpus({ claudeDir, signal: controller.signal }),
			(error: unknown) => error instanceof Error && error.name === 'AbortError',
		)

		// 3) Mixed priced + unpriced requests and partial Claude usage produce estimated costBasis
		const snapshots = loadPriceSnapshots()
		const thread: Thread = {
			id: 'proj/t1' as ThreadId,
			provider: 'claude',
			sessionId: 't1',
			parent: null,
			agentType: null,
			source: 'main',
			startedAt: Date.UTC(2026, 10, 25),
			file: 'proj/t1.jsonl',
		}
		const mixedSummary = buildSummaryView({
			threads: [thread],
			requests: [
				{
					id: 'r1' as RequestId,
					thread: thread.id,
					seq: 0,
					segment: 0,
					at: Date.UTC(2026, 10, 25),
					model: 'claude-opus-5-5' as ModelId,
					tokens: { uncached: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 100, reasoning: 0 },
					usageTrust: 'exact',
					skill: null,
					branch: null,
					cwd: null,
					replayOf: null,
					window: null,
				},
				{
					id: 'r2' as RequestId,
					thread: thread.id,
					seq: 1,
					segment: 0,
					at: Date.UTC(2026, 10, 25),
					model: 'claude-sonnet-4-6' as ModelId,
					tokens: { uncached: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 100, reasoning: 0 },
					usageTrust: 'exact',
					skill: null,
					branch: null,
					cwd: null,
					replayOf: null,
					window: null,
				},
			],
			snapshots,
		})
		assert.equal(mixedSummary.totals.costBasis, 'estimated')
		assert.equal(mixedSummary.totals.claudeFamilyCostBasis, 'estimated')
		assert.deepEqual(mixedSummary.priceSnapshotIdsUsed, ['2026-11-25'])

		const partialClaudeSummary = buildSummaryView({
			threads: [thread],
			requests: [
				{
					id: 'r3' as RequestId,
					thread: thread.id,
					seq: 0,
					segment: 0,
					at: Date.UTC(2026, 10, 25),
					model: 'claude-opus-5-5' as ModelId,
					tokens: { uncached: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 100, reasoning: 0 },
					usageTrust: 'partial',
					skill: null,
					branch: null,
					cwd: null,
					replayOf: null,
					window: null,
				},
			],
			snapshots,
		})
		assert.equal(partialClaudeSummary.totals.claudeFamilyCostBasis, 'estimated')

		// 4) Invalid price snapshot error identifies the snapshot file name and preserves cause
		const badPricesDir = join(root, 'bad-prices')
		mkdirSync(badPricesDir, { recursive: true })
		writeFileSync(join(badPricesDir, '2026-11-26.json'), JSON.stringify({ asOf: '2026-11-26', source: 'x' }), 'utf8')
		assert.throws(
			() => loadPriceSnapshots(badPricesDir),
			(error: unknown) =>
				error instanceof Error &&
				error.name === 'PriceSnapshotLoadError' &&
				error.message.includes('2026-11-26.json') &&
				error.cause instanceof Error,
		)
	})
})

test('requests carry the turn effort and thinking time, and unknown when the transcript has none', async () => {
	await withTempDir(async (root) => {
		const { claudeDir } = createClaudeV2Fixture(join(root, 'claude'))
		const corpus = await readClaudeCorpus({ claudeDir })
		const byId = new Map(corpus.requests.map((r) => [r.id as string, r]))

		const turnEffort = byId.get('msg_v2_a')
		assert.equal(turnEffort?.effort, 'medium')
		assert.equal(turnEffort?.thinkingMs, 6067)
		assert.equal(byId.get('msg_v2_b')?.effort, 'low')
		assert.equal(byId.get('msg_v2_b')?.thinkingMs, undefined)
		assert.equal(byId.get('msg_v2_c')?.effort, 'unknown')
		assert.equal(byId.get('msg_v2_e')?.effort, 'high')
		assert.equal(byId.get('msg_v2_d')?.effort, 'xhigh')
		assert.equal(byId.get('msg_v2_d')?.thinkingMs, 250)
	})
})

test('Bash spans keep the class, chain flag and shape, and no command text', async () => {
	await withTempDir(async (root) => {
		const { claudeDir } = createClaudeV2Fixture(join(root, 'claude'))
		const corpus = await readClaudeCorpus({ claudeDir })
		const spans = new Map(corpus.timeline.toolSpans.map((s) => [s.toolUseId, s]))

		for (const [id, command] of [
			['toolu_v2_chain', V2_FIXTURE_COMMANDS.chained],
			['toolu_v2_plain', V2_FIXTURE_COMMANDS.plain],
		] as const) {
			const expected = classifyCommand(command)
			const span = spans.get(id)
			assert.ok(span)
			assert.equal(span.cls, expected.cls)
			assert.equal(span.chain, expected.chain)
			assert.equal(span.shape, expected.shape ?? undefined)
		}
		assert.deepEqual(
			{ cls: spans.get('toolu_v2_chain')?.cls, shape: spans.get('toolu_v2_chain')?.shape },
			{ cls: 'git diff', shape: 'git diff --stat' },
		)
		assert.equal(spans.get('toolu_v2_chain')?.chain, true)
		assert.equal(spans.get('toolu_v2_plain')?.chain, false)
		assert.equal(spans.get('toolu_v2_skill')?.cls, undefined)

		for (const span of spans.values()) {
			assert.equal(JSON.stringify(span).includes(SENTINEL_PRIVATE), false)
		}
		assert.equal(JSON.stringify(corpus).includes(SENTINEL_PRIVATE), false)
	})
})

test('slash commands of skills write skill rows with via slash, and built-in commands write none', async () => {
	await withTempDir(async (root) => {
		const { claudeDir } = createClaudeV2Fixture(join(root, 'claude'))
		const corpus = await readClaudeCorpus({ claudeDir })
		const dRequest = corpus.requests.find((r) => r.id === ('msg_v2_d' as RequestId))
		assert.ok(dRequest)

		const gRequest = corpus.requests.find((r) => r.id === ('msg_v2_g' as RequestId))
		assert.ok(gRequest)

		assert.deepEqual(
			corpus.skillInvocations.map(({ seq, name, toolUseId, via }) => ({ seq, name, toolUseId, via })),
			[
				{ seq: dRequest.seq, name: 'v2-skill', toolUseId: null, via: 'slash' },
				{ seq: dRequest.seq, name: 'v2-tool-skill', toolUseId: 'toolu_v2_skill', via: 'tool' },
				{ seq: gRequest.seq, name: 'v2-catalog-skill', toolUseId: null, via: 'slash' },
			],
		)
	})
})

test('requests keep a hash of the branch and never the raw branch', async () => {
	await withTempDir(async (root) => {
		const { claudeDir } = createClaudeV2Fixture(join(root, 'claude'))
		const corpus = await readClaudeCorpus({ claudeDir })

		assert.ok(corpus.requests.length > 0)
		for (const request of corpus.requests) {
			assert.match(request.branch ?? '', /^b:[0-9a-f]{16}$/)
		}
		assert.equal(JSON.stringify(corpus).includes(V2_FIXTURE_BRANCH), false)
	})
})

test('the cache stores the v2 Claude facts and nothing from the command text', async () => {
	await withTempDir(async (root) => {
		const { claudeDir } = createClaudeV2Fixture(join(root, 'claude'))
		const store = new CacheStore({ ledgerHome: join(root, 'ledger-home') })
		try {
			await syncCache({ store, claudeDir, includeJournal: false })
			const data = store.loadClaudeData({ includeTimeline: true })
			const turn = data.requests.find((r) => r.id === ('msg_v2_a' as RequestId))
			assert.equal(turn?.effort, 'medium')
			assert.equal(turn?.thinkingMs, 6067)
			assert.deepEqual(data.skillInvocations.map((s) => s.via).sort(), ['slash', 'slash', 'tool'])
			const span = data.timeline.toolSpans.find((s) => s.toolUseId === 'toolu_v2_chain')
			assert.equal(span?.cls, classifyCommand(V2_FIXTURE_COMMANDS.chained).cls)
			assert.equal(span?.chain, true)
			assert.equal(span?.shape, 'git diff --stat')
			assert.equal(JSON.stringify(data).includes(SENTINEL_PRIVATE), false)
		} finally {
			store.close()
		}
	})
})
