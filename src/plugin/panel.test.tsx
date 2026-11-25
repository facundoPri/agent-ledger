import {
	afterEach,
	assert,
	hostError,
	mockHost,
	mount,
	test,
	type TestPanel,
} from 'orca/testing'
import type { ModelId, RequestId, ThreadId } from '../domain.ts'
import type { CacheView, SummaryView } from '../views.ts'
import * as panelModule from './panel.tsx'
import type { ViewRequestInput, ViewResponse } from './protocol.ts'

let panel: TestPanel | undefined

afterEach(async () => {
	await panel?.unmount()
	panel = undefined
})

function makeSummary(totalCostUsd: number): SummaryView {
	return {
		view: 'summary',
		generatedAt: Date.UTC(2026, 10, 25, 12, 0, 0),
		priceSnapshotId: '2026-11-25',
		priceSnapshotIdsUsed: ['2026-11-25'],
		latestAvailableSnapshotId: '2026-11-25',
		totals: {
			countsBasis: 'exact',
			threads: 2,
			requests: 3,
			claudeFamilyRequests: 2,
			replays: 1,
			tokens: {
				uncached: 2_000,
				cacheRead: 100_000,
				cacheWrite5m: 20_000,
				cacheWrite1h: 5_000,
				output: 3_000,
				reasoning: 500,
				prompt: 127_000,
				total: 130_000,
				basis: 'estimated',
			},
			costUsd: totalCostUsd,
			costBasis: 'estimated',
			claudeFamilyCostUsd: totalCostUsd,
			claudeFamilyCostBasis: 'exact',
			pricedRequests: 2,
			unpricedRequests: 1,
			derivedPriceRequests: 0,
			partialUsageRequests: 1,
		},
		byModel: [
			{
				model: 'claude-opus-5-5' as ModelId,
				provider: 'claude',
				isClaudeFamily: true,
				countsBasis: 'exact',
				requests: 2,
				replays: 1,
				tokens: {
					uncached: 1_500,
					cacheRead: 90_000,
					cacheWrite5m: 20_000,
					cacheWrite1h: 5_000,
					output: 2_500,
					reasoning: 500,
					prompt: 116_500,
					total: 119_000,
					basis: 'exact',
				},
				costUsd: totalCostUsd,
				costBasis: 'exact',
				pricedRequests: 2,
				unpricedRequests: 0,
				derivedPriceRequests: 0,
				largePromptRequests: 0,
				partialUsageRequests: 0,
			},
			{
				model: 'gpt-5.6-sol' as ModelId,
				provider: 'claude',
				isClaudeFamily: false,
				countsBasis: 'exact',
				requests: 1,
				replays: 0,
				tokens: {
					uncached: 500,
					cacheRead: 10_000,
					cacheWrite5m: 0,
					cacheWrite1h: 0,
					output: 500,
					reasoning: 0,
					prompt: 10_500,
					total: 11_000,
					basis: 'estimated',
				},
				costUsd: null,
				costBasis: 'estimated',
				pricedRequests: 0,
				unpricedRequests: 1,
				derivedPriceRequests: 0,
				largePromptRequests: 0,
				partialUsageRequests: 1,
			},
		],
		byThreadClass: [
			{
				threadClass: 'main',
				countsBasis: 'exact',
				threads: 1,
				requests: 2,
				replays: 1,
				tokens: {
					uncached: 1_500,
					cacheRead: 90_000,
					cacheWrite5m: 20_000,
					cacheWrite1h: 5_000,
					output: 2_500,
					reasoning: 500,
					prompt: 116_500,
					total: 119_000,
					basis: 'exact',
				},
				costUsd: totalCostUsd,
				costBasis: 'exact',
				claudeFamilyCostUsd: totalCostUsd,
				claudeFamilyCostBasis: 'exact',
				unpricedRequests: 0,
				derivedPriceRequests: 0,
			},
			{
				threadClass: 'subagent',
				countsBasis: 'exact',
				threads: 1,
				requests: 1,
				replays: 0,
				tokens: {
					uncached: 500,
					cacheRead: 10_000,
					cacheWrite5m: 0,
					cacheWrite1h: 0,
					output: 500,
					reasoning: 0,
					prompt: 10_500,
					total: 11_000,
					basis: 'estimated',
				},
				costUsd: null,
				costBasis: 'estimated',
				claudeFamilyCostUsd: 0,
				claudeFamilyCostBasis: 'exact',
				unpricedRequests: 1,
				derivedPriceRequests: 0,
			},
		],
	}
}

test('renders summary view in Table with basis badges and supports sorting', async () => {
	const summary = makeSummary(12.34)
	const host = mockHost({
		requests: {
			view: () => ({ status: 'ready', view: summary }),
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])

	assert.ok(panel.find({ type: 'KeyValue' }))
	assert.ok(panel.find({ type: 'Badge', text: 'cost: estimated' }))
	assert.ok(panel.find({ type: 'Badge', text: 'tokens: estimated' }))
	assert.ok(panel.find({ type: 'Badge', text: 'exact' }))

	const table = panel.find({ type: 'Table', label: 'Spend by model' })
	assert.ok(table)
	assert.deepEqual(panel.rowsOf(table), ['claude-opus-5-5', 'gpt-5.6-sol'])

	// Sort by model descending puts gpt-5.6-sol before claude-opus-5-5
	await panel.sort(table, 'model')
	assert.deepEqual(panel.rowsOf(table), ['claude-opus-5-5', 'gpt-5.6-sol'])
	await panel.sort(table, 'model')
	assert.deepEqual(panel.rowsOf(table), ['gpt-5.6-sol', 'claude-opus-5-5'])
})

test('renders spinner while syncing and refreshes on ledger.changed', async () => {
	let response: ViewResponse = { status: 'syncing', view: null }
	const host = mockHost({
		requests: {
			view: () => response,
		},
	})
	panel = await mount(panelModule, { host })
	assert.ok(panel.find({ type: 'Spinner' }))

	response = { status: 'ready', view: makeSummary(42.5) }
	await panel.post('ledger.changed', { updatedAt: Date.now() })
	assert.ok(panel.find({ type: 'Table', label: 'Spend by model' }))
	assert.ok(panel.find({ text: /\$42\.50/ }))
})

test('ignores stale out-of-order async responses via sequence guard', async () => {
	let resolveSlow!: (value: ViewResponse) => void
	let slowStarted!: () => void
	const slowStartedPromise = new Promise<void>((resolve) => {
		slowStarted = resolve
	})
	let callCount = 0

	const host = mockHost({
		requests: {
			view: () => {
				callCount += 1
				if (callCount === 1) {
					return { status: 'ready', view: makeSummary(5.0) }
				}
				if (callCount === 2) {
					return new Promise<ViewResponse>((resolve) => {
						resolveSlow = resolve
						slowStarted()
					})
				}
				return { status: 'ready', view: makeSummary(99.99) }
			},
		},
	})

	panel = await mount(panelModule, { host })
	assert.ok(panel.find({ text: /\$5\.00/ }))

	// Start a slow refresh (call 2), then start a newer fast refresh (call 3) before call 2 finishes.
	const slowRefresh = panel.post('ledger.changed', { updatedAt: 1 })
	await slowStartedPromise
	const fastRefresh = panel.post('ledger.changed', { updatedAt: 2 })

	// Resolve call 2 after call 3 has already started; its stale payload must be ignored.
	await new Promise((resolve) => setTimeout(resolve, 10))
	resolveSlow({ status: 'ready', view: makeSummary(1.11) })
	await Promise.all([slowRefresh, fastRefresh])

	assert.equal(callCount, 3)
	assert.ok(panel.find({ text: /\$99\.99/ }))
	assert.equal(panel.find({ text: /\$1\.11/ }), null)
})

test('renders an error callout when view request fails', async () => {
	const host = mockHost({
		requests: {
			view: () => {
				throw hostError('unavailable', 'worker down')
			},
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
	assert.ok(panel.find({ type: 'Callout' }))
	assert.ok(panel.find({ text: /unavailable/ }))
})

test('renders cached summary with stale-data warning when background refresh fails after prior sync', async () => {
	const host = mockHost({
		requests: {
			view: () => ({
				status: 'error',
				errorName: 'EACCES',
				view: makeSummary(77.77),
			}),
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
	assert.ok(panel.find({ type: 'Table', label: 'Spend by model' }))
	assert.ok(panel.find({ text: /\$77\.77/ }))
	assert.ok(panel.find({ text: /EACCES/ }))
})

function makeCacheView(wasteUsd: number): CacheView {
	return {
		view: 'cache',
		generatedAt: Date.UTC(2026, 10, 25, 12, 0, 0),
		priceSnapshotId: '2026-11-25',
		priceSnapshotIdsUsed: ['2026-11-25'],
		latestAvailableSnapshotId: '2026-11-25',
		spanDays: 7,
		recommendation: {
			kind: 'idle_resume',
			title: 'Compact or start fresh before resuming idle main threads',
			action:
				'2 main-thread resumes after >1h idle wasted $3.50 (~$3.50/week) across 1 thread(s). Compact or start a new thread before resuming a large idle session. Keep current TTL defaults.',
			grossUsd: 3.5,
			premiumUsd: 0,
			netUsd: 3.5,
			netPerWeekUsd: 3.5,
			basis: 'estimated',
		},
		totals: {
			countsBasis: 'exact',
			pairs: 20,
			breaks: 3,
			partialBreaks: 2,
			fullBreaks: 1,
			partialCountShare: 2 / 3,
			partialWasteShare: 0.75,
			rewriteTokens: 150_000,
			wasteUsd,
			wasteBasis: 'exact',
			unpricedBreaks: 0,
			lowConfidenceBreaks: 1,
			skippedPartialUsageRequests: 0,
		},
		byCause: [
			{
				cause: 'ttl_expiry',
				countsBasis: 'exact',
				breaks: 2,
				partialBreaks: 2,
				fullBreaks: 0,
				lowConfidenceBreaks: 1,
				rewriteTokens: 110_000,
				wasteUsd: wasteUsd * 0.75,
				wasteShare: 0.75,
				wasteBasis: 'exact',
				unpricedBreaks: 0,
			},
			{
				cause: 'compaction',
				countsBasis: 'exact',
				breaks: 1,
				partialBreaks: 0,
				fullBreaks: 1,
				lowConfidenceBreaks: 0,
				rewriteTokens: 40_000,
				wasteUsd: wasteUsd * 0.25,
				wasteShare: 0.25,
				wasteBasis: 'exact',
				unpricedBreaks: 0,
			},
		],
		byThreadClass: [
			{
				threadClass: 'main',
				countsBasis: 'exact',
				pairs: 15,
				breaks: 3,
				partialBreaks: 2,
				fullBreaks: 1,
				rewriteTokens: 150_000,
				wasteUsd,
				wasteBasis: 'exact',
				unpricedBreaks: 0,
			},
		],
		writeSplit: {
			coldStartTokens: 50_000,
			growthTokens: 300_000,
			rewriteTokens: 150_000,
			totalWriteTokens: 500_000,
			coldStartShare: 0.1,
			growthShare: 0.6,
			rewriteShare: 0.3,
			basis: 'exact',
		},
		ttlCounterfactual: [
			{
				threadClass: 'main',
				currentTier: '1h',
				candidateTier: '5m',
				eligibleEvents: 4,
				grossSavingUsd: 1.0,
				premiumUsd: 4.0,
				netSavingUsd: -3.0,
				incomplete: false,
				recommendChange: false,
				unpricedEvents: 0,
				basis: 'estimated',
			},
			{
				threadClass: 'subagent',
				currentTier: '5m',
				candidateTier: '1h',
				eligibleEvents: 1,
				grossSavingUsd: 0.5,
				premiumUsd: 1.5,
				netSavingUsd: -1.0,
				incomplete: false,
				recommendChange: false,
				unpricedEvents: 0,
				basis: 'estimated',
			},
		],
		idleResume: {
			totals: {
				threads: 1,
				breaks: 2,
				rewriteTokens: 110_000,
				wasteUsd: 3.5,
				wasteBasis: 'exact',
				unpricedBreaks: 0,
				action:
					'Compact or start a fresh thread before resuming a main thread idle for more than 1h.',
			},
			threads: [],
		},
		worstBreaks: [
			{
				requestId: 'msg_worst_b' as RequestId,
				prevRequestId: 'msg_prev_b' as RequestId,
				thread: 'proj/sess-1' as ThreadId,
				sessionId: 'sess-1',
				threadClass: 'main',
				seq: 4,
				prevSeq: 3,
				at: Date.UTC(2026, 10, 25, 11, 0, 0),
				prevAt: Date.UTC(2026, 10, 25, 9, 0, 0),
				prevSegment: 0,
				currSegment: 0,
				prevModel: 'claude-opus-5-5' as ModelId,
				currModel: 'claude-opus-5-5' as ModelId,
				kind: 'partial',
				cause: 'ttl_expiry',
				confidence: 'high',
				prevPromptTokens: 120_000,
				cacheReadTokens: 20_000,
				cacheWrite5mTokens: 0,
				cacheWrite1hTokens: 100_000,
				uncachedTokens: 0,
				lossTokens: 100_000,
				lossRatio: 100_000 / 120_000,
				rewriteTokens: 100_000,
				wasteUsd: 3.5,
				wasteBasis: 'exact',
				priceSnapshotId: '2026-11-25',
				gapMs: 7_200_000,
				prevTier: '1h',
				prevTtlMs: 3_600_000,
				currTier: '1h',
				signals: [],
			},
			{
				requestId: 'msg_worst_a' as RequestId,
				prevRequestId: 'msg_prev_a' as RequestId,
				thread: 'proj/sess-1' as ThreadId,
				sessionId: 'sess-1',
				threadClass: 'main',
				seq: 6,
				prevSeq: 5,
				at: Date.UTC(2026, 10, 25, 11, 5, 0),
				prevAt: Date.UTC(2026, 10, 25, 11, 4, 0),
				prevSegment: 0,
				currSegment: 1,
				prevModel: 'claude-opus-5-5' as ModelId,
				currModel: 'claude-opus-5-5' as ModelId,
				kind: 'full',
				cause: 'compaction',
				confidence: 'high',
				prevPromptTokens: 60_000,
				cacheReadTokens: 0,
				cacheWrite5mTokens: 0,
				cacheWrite1hTokens: 40_000,
				uncachedTokens: 0,
				lossTokens: 60_000,
				lossRatio: 1,
				rewriteTokens: 40_000,
				wasteUsd: 1.1,
				wasteBasis: 'exact',
				priceSnapshotId: '2026-11-25',
				gapMs: 60_000,
				prevTier: '1h',
				prevTtlMs: 3_600_000,
				currTier: '1h',
				signals: [],
			},
		],
	}
}

test('switches to Cache Break Autopsy tab and renders Callout, KeyValue, Tables, and basis Badges', async () => {
	const summary = makeSummary(12.34)
	const cache = makeCacheView(4.6)
	const requestedNames: string[] = []

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				requestedNames.push(input.name)
				return { status: 'ready', view: input.name === 'cache' ? cache : summary }
			},
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(requestedNames, ['summary'])
	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)

	await panel.select(tabs, 'cache')
	assert.deepEqual(requestedNames, ['summary', 'cache'])
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])

	assert.ok(panel.find({ type: 'Callout', text: /Compact or start fresh/ }))
	assert.ok(panel.find({ type: 'KeyValue', label: 'Cache summary' }))
	assert.ok(panel.find({ type: 'Badge', text: 'waste: exact' }))
	assert.ok(panel.find({ type: 'Badge', text: 'write split: exact' }))
	assert.ok(panel.find({ text: /\$4\.60/ }))

	const causeTable = panel.find({ type: 'Table', label: 'Cache breaks by cause' })
	assert.ok(causeTable)
	assert.deepEqual(panel.rowsOf(causeTable), ['ttl_expiry', 'compaction'])

	const cfTable = panel.find({ type: 'Table', label: 'TTL counterfactual' })
	assert.ok(cfTable)
	assert.deepEqual(panel.rowsOf(cfTable), ['main', 'subagent'])

	const worstTable = panel.find({ type: 'Table', label: 'Worst cache breaks' })
	assert.ok(worstTable)
	assert.deepEqual(panel.rowsOf(worstTable), ['msg_worst_b', 'msg_worst_a'])

	await panel.sort(worstTable, 'requestId')
	assert.deepEqual(panel.rowsOf(worstTable), ['msg_worst_a', 'msg_worst_b'])
})

test('shows stale-data warning above empty state when cache refresh fails after an empty sync', async () => {
	const summary = makeSummary(1.0)
	const emptyCache: CacheView = {
		...makeCacheView(0),
		totals: {
			...makeCacheView(0).totals,
			pairs: 0,
			breaks: 0,
			partialBreaks: 0,
			fullBreaks: 0,
			wasteUsd: 0,
		},
		writeSplit: {
			coldStartTokens: 0,
			growthTokens: 0,
			rewriteTokens: 0,
			totalWriteTokens: 0,
			coldStartShare: 0,
			growthShare: 0,
			rewriteShare: 0,
			basis: 'exact',
		},
		byCause: [],
		byThreadClass: [],
		ttlCounterfactual: [],
		worstBreaks: [],
	}

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse =>
				input.name === 'cache'
					? { status: 'error', errorName: 'EACCES', view: emptyCache }
					: { status: 'ready', view: summary },
		},
	})
	panel = await mount(panelModule, { host })

	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)
	await panel.select(tabs, 'cache')

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
	assert.ok(panel.find({ type: 'Callout', text: /EACCES/ }))
	assert.ok(panel.find({ type: 'EmptyState' }))
})
