import {
	afterEach,
	assert,
	hostError,
	mockHost,
	mount,
	test,
	type CheckScenario,
	type TestPanel,
} from 'orca/testing'
import type { ModelId, RequestId, ThreadId } from '../domain.ts'
import type { ToolsGroupBy } from '../engine/tools.ts'
import type { WorkspaceOption } from '../engine/workspace.ts'
import type { CacheView, SkillsView, SummaryView, ToolsView, WasteView } from '../views.ts'
import checkScenarios from './panel.check.ts'
import * as panelModule from './panel.tsx'
import type { ViewRequestInput, ViewResponse } from './protocol.ts'

let panel: TestPanel | undefined

afterEach(async () => {
	await panel?.unmount()
	panel = undefined
})

function makeWasteView(topNetPerWeekUsd = 14.2): WasteView {
	const bashDriver = {
		id: 'tools:bash_amplification',
		sourceView: 'tools' as const,
		kind: 'filter_bash_output' as const,
		title: 'Filter large Bash outputs before returning them to context',
		action: `Bash results over 10k tokens (12 calls) carry $${topNetPerWeekUsd.toFixed(2)} (~$${topNetPerWeekUsd.toFixed(2)}/week). Pipe test or command output through a filter or write it to a file.`,
		evidence: '12 Bash call(s) >10k tokens',
		grossUsd: topNetPerWeekUsd,
		premiumUsd: 0,
		netUsd: topNetPerWeekUsd,
		netPerWeekUsd: topNetPerWeekUsd,
		basis: 'exact' as const,
	}
	const idleDriver = {
		id: 'cache:idle_resume',
		sourceView: 'cache' as const,
		kind: 'idle_resume' as const,
		title: 'Compact or start fresh before resuming idle main threads',
		action:
			'4 main-thread resumes after >1h idle wasted $6.50 (~$6.50/week) across 2 thread(s). Compact or start a new thread before resuming a large idle session.',
		evidence: '4 break(s) >1h idle across 2 main thread(s)',
		grossUsd: 6.5,
		premiumUsd: 0,
		netUsd: 6.5,
		netPerWeekUsd: 6.5,
		basis: 'estimated' as const,
	}
	const skillDriver = {
		id: 'skills:dead_weight',
		sourceView: 'skills' as const,
		kind: 'prune_dead_weight_skills' as const,
		title: 'Remove or shorten dead-weight skills',
		action:
			'2 dead-weight skills were listed in 25 threads and never invoked, costing $2.10 (~$2.10/week) in Unused Skill Context Tax. Remove them or shorten their descriptions.',
		evidence: '2 dead-weight skill(s) across 25 thread(s)',
		grossUsd: 2.1,
		premiumUsd: 0,
		netUsd: 2.1,
		netPerWeekUsd: 2.1,
		basis: 'allocated' as const,
	}
	const drivers = [bashDriver, idleDriver, skillDriver].sort(
		(a, b) => (b.netPerWeekUsd ?? b.netUsd) - (a.netPerWeekUsd ?? a.netUsd),
	)
	const totalNet = drivers.reduce((sum, d) => sum + d.netUsd, 0)
	return {
		view: 'waste',
		generatedAt: Date.UTC(2026, 10, 25, 12, 0, 0),
		range: {
			kind: 'all',
			preset: 'all',
			sinceMs: null,
			untilMs: null,
			explicitDays: null,
			label: 'all',
		},
		priceSnapshotId: '2026-11-25',
		priceSnapshotIdsUsed: ['2026-11-25'],
		latestAvailableSnapshotId: '2026-11-25',
		spanDays: 7,
		spanWeeks: 1,
		totals: {
			countsBasis: 'exact',
			driverCount: drivers.length,
			ttlSwitchesRecommended: 0,
			driversMayOverlap: drivers.length > 1,
			totalGrossUsd: totalNet,
			totalPremiumUsd: 0,
			totalNetUsd: totalNet,
			totalNetPerWeekUsd: totalNet,
			basis: 'estimated',
			totalApiEquivalentUsd: 35.0,
			totalApiEquivalentBasis: 'exact',
			requestsInRange: 40,
			threadsInRange: 6,
		},
		topDriver: drivers[0] ?? null,
		drivers,
	}
}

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

test('renders Top Waste Drivers as the first default tab with Callout, KeyValue, ranked Table, and basis badges', async () => {
	const waste = makeWasteView(14.2)
	const requestedNames: string[] = []
	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				requestedNames.push(input.name)
				return { status: 'ready', view: waste }
			},
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
	assert.deepEqual(requestedNames, ['waste'])

	assert.ok(panel.find({ type: 'Callout', text: /Filter large Bash outputs/ }))
	assert.ok(panel.find({ type: 'KeyValue', label: 'Top waste summary' }))
	assert.ok(panel.find({ type: 'Badge', text: 'net: estimated' }))
	assert.ok(panel.find({ type: 'Badge', text: 'exact' }))
	assert.ok(panel.find({ type: 'Badge', text: 'allocated' }))

	const table = panel.find({ type: 'Table', label: 'Ranked waste drivers' })
	assert.ok(table)
	assert.deepEqual(panel.rowsOf(table), [
		'tools:bash_amplification',
		'cache:idle_resume',
		'skills:dead_weight',
	])

	await panel.sort(table, 'sourceView')
	assert.deepEqual(panel.rowsOf(table), [
		'cache:idle_resume',
		'skills:dead_weight',
		'tools:bash_amplification',
	])
})

test('renders summary view in Table with basis badges and supports sorting', async () => {
	const waste = makeWasteView(14.2)
	const summary = makeSummary(12.34)
	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => ({
				status: 'ready',
				view: input.name === 'summary' ? summary : waste,
			}),
		},
	})
	panel = await mount(panelModule, { host })

	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)
	await panel.select(tabs, 'summary')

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

	response = { status: 'ready', view: makeWasteView(42.5) }
	await panel.post('ledger.changed', { updatedAt: Date.now() })
	assert.ok(panel.find({ type: 'Table', label: 'Ranked waste drivers' }))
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
					return { status: 'ready', view: makeWasteView(15.0) }
				}
				if (callCount === 2) {
					return new Promise<ViewResponse>((resolve) => {
						resolveSlow = resolve
						slowStarted()
					})
				}
				return { status: 'ready', view: makeWasteView(99.99) }
			},
		},
	})

	panel = await mount(panelModule, { host })
	assert.ok(panel.find({ text: /\$15\.00/ }))

	// Start a slow refresh (call 2), then start a newer fast refresh (call 3) before call 2 finishes.
	const slowRefresh = panel.post('ledger.changed', { updatedAt: 1 })
	await slowStartedPromise
	const fastRefresh = panel.post('ledger.changed', { updatedAt: 2 })

	// Resolve call 2 after call 3 has already started; its stale payload must be ignored.
	await new Promise((resolve) => setTimeout(resolve, 10))
	resolveSlow({ status: 'ready', view: makeWasteView(11.11) })
	await Promise.all([slowRefresh, fastRefresh])

	assert.equal(callCount, 3)
	assert.ok(panel.find({ text: /\$99\.99/ }))
	assert.equal(panel.find({ text: /\$11\.11/ }), null)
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

test('renders cached waste view with stale-data warning when background refresh fails after prior sync', async () => {
	const host = mockHost({
		requests: {
			view: () => ({
				status: 'error',
				errorName: 'EACCES',
				view: makeWasteView(77.77),
			}),
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
	assert.ok(panel.find({ type: 'Table', label: 'Ranked waste drivers' }))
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
	const waste = makeWasteView(14.2)
	const cache = makeCacheView(4.6)
	const requestedNames: string[] = []

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				requestedNames.push(input.name)
				return { status: 'ready', view: input.name === 'cache' ? cache : waste }
			},
		},
	})
	panel = await mount(panelModule, { host })

	assert.deepEqual(requestedNames, ['waste'])
	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)

	await panel.select(tabs, 'cache')
	assert.deepEqual(requestedNames, ['waste', 'cache'])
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
	const waste = makeWasteView(1.0)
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
					: { status: 'ready', view: waste },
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

function makeToolsView(by: ToolsGroupBy = 'tool'): ToolsView {
	const rows =
		by === 'program'
			? [
					{
						key: 'vitest',
						countsBasis: 'exact' as const,
						calls: 2,
						pipedCalls: 1,
						imageCalls: 0,
						persistedCalls: 1,
						persistedFullBytes: 120_000,
						callTokens: 200,
						callCostUsd: 0.004,
						callCostBasis: 'allocated' as const,
						ownTokens: 12_000,
						ownTokensP50: 6_000,
						ownTokensP90: 10_800,
						carriedTokens: 720_000,
						contextTokenShare: 0.36,
						amplification: 60,
						carryCostUsd: 2.15,
						basis: 'exact' as const,
						unpricedCalls: 0,
					},
				]
			: [
					{
						key: 'Bash',
						countsBasis: 'exact' as const,
						calls: 2,
						pipedCalls: 1,
						imageCalls: 0,
						persistedCalls: 1,
						persistedFullBytes: 120_000,
						callTokens: 200,
						callCostUsd: 0.004,
						callCostBasis: 'allocated' as const,
						ownTokens: 12_000,
						ownTokensP50: 6_000,
						ownTokensP90: 10_800,
						carriedTokens: 720_000,
						contextTokenShare: 0.36,
						amplification: 60,
						carryCostUsd: 2.15,
						basis: 'exact' as const,
						unpricedCalls: 0,
					},
					{
						key: 'Read',
						countsBasis: 'exact' as const,
						calls: 1,
						pipedCalls: 0,
						imageCalls: 0,
						persistedCalls: 0,
						persistedFullBytes: 0,
						callTokens: 100,
						callCostUsd: 0.002,
						callCostBasis: 'allocated' as const,
						ownTokens: 3_000,
						ownTokensP50: 3_000,
						ownTokensP90: 3_000,
						carriedTokens: 60_000,
						contextTokenShare: 0.03,
						amplification: 20,
						carryCostUsd: 0.25,
						basis: 'allocated' as const,
						unpricedCalls: 0,
					},
				]

	return {
		view: 'tools',
		by,
		generatedAt: Date.UTC(2026, 10, 25, 12, 0, 0),
		priceSnapshotId: '2026-11-25',
		priceSnapshotIdsUsed: ['2026-11-25'],
		latestAvailableSnapshotId: '2026-11-25',
		spanDays: 7,
		totalGroups: rows.length,
		recommendation: {
			kind: 'filter_bash_output',
			title: 'Filter large Bash outputs before returning them to context',
			action:
				'Bash results over 10k tokens (1 calls) carry $2.15 (~$2.15/week). Pipe test or command output through a filter or write it to a file.',
			affectedCalls: 1,
			thresholdTokens: 10_000,
			grossUsd: 2.15,
			premiumUsd: 0,
			netUsd: 2.15,
			netPerWeekUsd: 2.15,
			basis: 'exact',
		},
		totals: {
			countsBasis: 'exact',
			calls: 3,
			totalContextTokens: 2_000_000,
			toolContextTokens: 780_000,
			toolContextShare: 0.39,
			ownTokens: 15_000,
			carriedTokens: 780_000,
			amplification: 52,
			callTokens: 300,
			callCostUsd: 0.006,
			callCostBasis: 'allocated',
			carryCostUsd: 2.4,
			carryCostBasis: 'allocated',
			unpricedCalls: 0,
			imageCalls: 0,
			persistedCalls: 1,
			persistedFullBytes: 120_000,
			bashCalls: 2,
			bashOwnTokens: 12_000,
			bashCarriedTokens: 720_000,
			bashContextShare: 0.36,
			bashAmplification: 60,
			bashCarryCostUsd: 2.15,
			bashCarryBasis: 'exact',
		},
		rows,
		toolSummary: [],
		topResults: [
			{
				id: 'proj/sess-1:1:tu_bash_1',
				thread: 'proj/sess-1' as ThreadId,
				seq: 1,
				tool: 'Bash',
				program: 'vitest',
				toolUseId: 'tu_bash_1',
				chars: 28_000,
				ownTokens: 11_000,
				carriedTokens: 660_000,
				amplification: 60,
				carryCostUsd: 2.15,
				callCostUsd: 0.003,
				basis: 'exact',
				image: false,
				persisted: true,
				persistedBytes: 120_000,
				piped: true,
			},
		],
		persisted: {
			count: 1,
			previewChars: 2_000,
			fullBytes: 120_000,
			ownTokens: 11_000,
			carriedTokens: 660_000,
			carryCostUsd: 2.15,
			basis: 'exact',
		},
	}
}

test('switches to Context Amplification tab, renders Callout/Badges/Tables, and switches grouping via Select', async () => {
	const waste = makeWasteView(12.34)
	const requested: ViewRequestInput[] = []

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				requested.push(input)
				if (input.name === 'tools') {
					return { status: 'ready', view: makeToolsView(input.by ?? 'tool') }
				}
				return { status: 'ready', view: waste }
			},
		},
	})
	panel = await mount(panelModule, { host })

	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)
	await panel.select(tabs, 'tools')

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
	assert.ok(panel.find({ type: 'Callout', text: /Filter large Bash outputs/ }))
	assert.ok(panel.find({ type: 'Badge', text: 'carry: allocated' }))
	assert.ok(panel.find({ type: 'Badge', text: 'call: allocated' }))

	const groupTable = panel.find({ type: 'Table', label: 'Amplification by tool' })
	assert.ok(groupTable)
	assert.deepEqual(panel.rowsOf(groupTable), ['Bash', 'Read'])

	const topTable = panel.find({ type: 'Table', label: 'Top tool results by carry $' })
	assert.ok(topTable)
	assert.deepEqual(panel.rowsOf(topTable), ['proj/sess-1:1:tu_bash_1'])

	const select = panel.find({ type: 'Select', label: 'Group by' })
	assert.ok(select)
	await panel.select(select, 'program')

	const programTable = panel.find({ type: 'Table', label: 'Amplification by Bash program' })
	assert.ok(programTable)
	assert.deepEqual(panel.rowsOf(programTable), ['vitest'])
	assert.deepEqual(
		requested.map((r) => ({ name: r.name, by: r.name === 'tools' ? r.by : undefined })),
		[
			{ name: 'waste', by: undefined },
			{ name: 'tools', by: 'tool' },
			{ name: 'tools', by: 'program' },
		],
	)
})

test('shows loading spinner while switching tools grouping instead of rendering mismatched rows under the new heading', async () => {
	const waste = makeWasteView(12.34)
	let resolveProgram!: (value: ViewResponse) => void
	let programStarted!: () => void
	const programStartedPromise = new Promise<void>((resolve) => {
		programStarted = resolve
	})

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse | Promise<ViewResponse> => {
				if (input.name === 'tools' && input.by === 'program') {
					return new Promise<ViewResponse>((resolve) => {
						resolveProgram = resolve
						programStarted()
					})
				}
				if (input.name === 'tools') {
					return { status: 'ready', view: makeToolsView('tool') }
				}
				return { status: 'ready', view: waste }
			},
		},
	})
	panel = await mount(panelModule, { host })

	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)
	await panel.select(tabs, 'tools')
	assert.ok(panel.find({ type: 'Table', label: 'Amplification by tool' }))

	const select = panel.find({ type: 'Select', label: 'Group by' })
	assert.ok(select)
	const switchPromise = panel.select(select, 'program')
	await programStartedPromise
	// Yield one macrotask so batched atom updates flush while the worker request remains pending.
	await new Promise((resolve) => setTimeout(resolve, 10))

	// Before the program response resolves, tool rows must not be displayed under the Bash program heading.
	assert.equal(panel.find({ type: 'Table', label: 'Amplification by Bash program' }), null)
	assert.equal(panel.find({ type: 'Table', label: 'Amplification by tool' }), null)
	assert.ok(panel.find({ type: 'Spinner' }))

	resolveProgram({ status: 'ready', view: makeToolsView('program') })
	await switchPromise

	const programTable = panel.find({ type: 'Table', label: 'Amplification by Bash program' })
	assert.ok(programTable)
	assert.deepEqual(panel.rowsOf(programTable), ['vitest'])
})

function makeSkillsView(unusedOnly = false): SkillsView {
	const allRows = [
		{
			name: 'dead-weight-skill',
			countsBasis: 'exact' as const,
			listedThreads: 25,
			mainThreads: 10,
			subagentThreads: 15,
			workflowThreads: 0,
			invokedThreads: 0,
			unusedThreads: 25,
			invocations: 0,
			deadWeight: true,
			entryCharsMedian: 700,
			workRequests: 0,
			workCostUsd: 0,
			workBasis: 'exact' as const,
			bodyCarryOwnTokens: 0,
			bodyCarryTokens: 0,
			bodyCarryCostUsd: 0,
			bodyCarryBasis: 'exact' as const,
			taxTokens: 45_000,
			mainTaxTokens: 15_000,
			subagentTaxTokens: 30_000,
			workflowTaxTokens: 0,
			taxCostUsd: 2.1,
			mainTaxCostUsd: 0.7,
			subagentTaxCostUsd: 1.4,
			workflowTaxCostUsd: 0,
			taxBasis: 'estimated' as const,
			basis: 'estimated' as const,
		},
		{
			name: 'active-skill',
			countsBasis: 'exact' as const,
			listedThreads: 25,
			mainThreads: 10,
			subagentThreads: 15,
			workflowThreads: 0,
			invokedThreads: 5,
			unusedThreads: 20,
			invocations: 7,
			deadWeight: false,
			entryCharsMedian: 200,
			workRequests: 12,
			workCostUsd: 3.4,
			workBasis: 'exact' as const,
			bodyCarryOwnTokens: 2_000,
			bodyCarryTokens: 20_000,
			bodyCarryCostUsd: 0.25,
			bodyCarryBasis: 'allocated' as const,
			taxTokens: 8_000,
			mainTaxTokens: 3_000,
			subagentTaxTokens: 5_000,
			workflowTaxTokens: 0,
			taxCostUsd: 0.4,
			mainTaxCostUsd: 0.15,
			subagentTaxCostUsd: 0.25,
			workflowTaxCostUsd: 0,
			taxBasis: 'estimated' as const,
			basis: 'estimated' as const,
		},
	]
	const rows = unusedOnly ? allRows.filter((r) => r.invocations === 0) : allRows
	return {
		view: 'skills',
		unusedOnly,
		generatedAt: Date.UTC(2026, 10, 25, 12, 0, 0),
		priceSnapshotId: '2026-11-25',
		priceSnapshotIdsUsed: ['2026-11-25'],
		latestAvailableSnapshotId: '2026-11-25',
		spanDays: 7,
		totalRows: rows.length,
		recommendation: {
			kind: 'prune_dead_weight_skills',
			title: 'Remove or shorten dead-weight skills',
			action:
				'1 dead-weight skills were listed in 25 threads and never invoked, costing $2.10 (~$2.10/week) in Unused Skill Context Tax. Remove them or shorten their descriptions.',
			deadWeightSkills: 1,
			unusedSkills: 1,
			affectedThreads: 25,
			grossUsd: 2.1,
			premiumUsd: 0,
			netUsd: 2.1,
			netPerWeekUsd: 2.1,
			basis: 'estimated',
		},
		totals: {
			countsBasis: 'exact',
			distinctCatalogs: 3,
			threadsWithCatalog: 25,
			mainThreadsWithCatalog: 10,
			subagentThreadsWithCatalog: 15,
			workflowThreadsWithCatalog: 0,
			totalSkills: 2,
			listedSkills: 2,
			invokedSkills: 1,
			unusedSkills: 1,
			deadWeightSkills: 1,
			invocations: 7,
			totalContextTokens: 1_000_000,
			catalogCarriedTokens: 62_000,
			catalogContextShare: 0.062,
			catalogMainShare: 0.34,
			catalogSubagentShare: 0.66,
			catalogCarryCostUsd: 2.9,
			catalogCarryBasis: 'estimated',
			taxTokens: 53_000,
			mainTaxTokens: 18_000,
			subagentTaxTokens: 35_000,
			workflowTaxTokens: 0,
			taxCostUsd: 2.5,
			mainTaxCostUsd: 0.85,
			subagentTaxCostUsd: 1.65,
			workflowTaxCostUsd: 0,
			taxBasis: 'estimated',
			deadWeightTaxTokens: 45_000,
			deadWeightTaxCostUsd: 2.1,
			deadWeightTaxBasis: 'estimated',
			bodyCarryOwnTokens: 2_000,
			bodyCarryTokens: 20_000,
			bodyCarryCostUsd: 0.25,
			bodyCarryBasis: 'allocated',
			workRequests: 12,
			workCostUsd: 3.4,
			workBasis: 'exact',
			entryCharsP10: 200,
			entryCharsP50: 450,
			entryCharsP90: 700,
		},
		byThreadClass: [],
		nameMatch: {
			invokedPairs: 5,
			matchedPairs: 5,
			unlistedThreadPairs: 0,
			unmatchedPairs: 0,
			matchRatio: 1,
			basis: 'exact',
		},
		rows,
	}
}

test('switches to Skill ROI & Dead Weight tab, renders Callout/KeyValue/Badges/Table, and filters unused via Select', async () => {
	const waste = makeWasteView(12.34)
	const requested: ViewRequestInput[] = []

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				requested.push(input)
				if (input.name === 'skills') {
					return { status: 'ready', view: makeSkillsView(input.unusedOnly === true) }
				}
				return { status: 'ready', view: waste }
			},
		},
	})
	panel = await mount(panelModule, { host })

	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)
	await panel.select(tabs, 'skills')

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
	assert.ok(panel.find({ type: 'Callout', text: /Remove or shorten dead-weight skills/ }))
	assert.ok(panel.find({ type: 'KeyValue', label: 'Skill ROI summary' }))
	assert.ok(panel.find({ type: 'Badge', text: 'tax: estimated' }))
	assert.ok(panel.find({ type: 'Badge', text: 'work: exact' }))

	const allTable = panel.find({ type: 'Table', label: 'Skill ROI & dead weight' })
	assert.ok(allTable)
	assert.deepEqual(panel.rowsOf(allTable), ['dead-weight-skill', 'active-skill'])

	// Sort by workCostUsd descending puts active-skill first
	await panel.sort(allTable, 'workCostUsd')
	assert.deepEqual(panel.rowsOf(allTable), ['dead-weight-skill', 'active-skill'])
	await panel.sort(allTable, 'workCostUsd')
	assert.deepEqual(panel.rowsOf(allTable), ['active-skill', 'dead-weight-skill'])

	// Switch filter to unused only
	const select = panel.find({ type: 'Select', label: 'Show' })
	assert.ok(select)
	await panel.select(select, 'unused')

	const unusedTable = panel.find({ type: 'Table', label: 'Unused skills (0 invocations)' })
	assert.ok(unusedTable)
	assert.deepEqual(panel.rowsOf(unusedTable), ['dead-weight-skill'])
	assert.deepEqual(
		requested.map((r) => ({
			name: r.name,
			unusedOnly: r.name === 'skills' ? r.unusedOnly : undefined,
		})),
		[
			{ name: 'waste', unusedOnly: undefined },
			{ name: 'skills', unusedOnly: false },
			{ name: 'skills', unusedOnly: true },
		],
	)
})

test('discloses truncation and displayed-row sorting when totalRows exceeds retained skills rows', async () => {
	const waste = makeWasteView(12.34)
	const truncatedSkills: SkillsView = {
		...makeSkillsView(false),
		totalRows: 250,
	}
	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse =>
				input.name === 'skills'
					? { status: 'ready', view: truncatedSkills }
					: { status: 'ready', view: waste },
		},
	})
	panel = await mount(panelModule, { host })

	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)
	await panel.select(tabs, 'skills')

	assert.ok(panel.find({ text: /Showing 2 of 250 skills \(sorting applies to displayed rows\)/ }))
})

test('mounts every panel.check.ts scenario cleanly with zero errors, warnings, refusals, or auto-exports', async () => {
	const scenarioAssertions: Record<keyof typeof checkScenarios, (p: TestPanel) => void> = {
		empty: (p) => {
			assert.ok(p.find({ type: 'EmptyState', text: /No Claude requests found/ }))
		},
		loading: (p) => {
			assert.ok(p.find({ type: 'Spinner', label: /Scanning local transcripts/ }))
		},
		waste: (p) => {
			assert.ok(p.find({ type: 'Table', label: 'Ranked waste drivers' }))
			assert.ok(p.find({ type: 'Select', label: 'Range' }))
			assert.ok(p.find({ type: 'Select', label: 'Workspace' }))
			assert.ok(p.find({ type: 'Button', text: 'Export JSON' }))
		},
		summary: (p) => {
			assert.ok(p.find({ type: 'Table', label: 'Spend by model' }))
			assert.ok(p.find({ type: 'KeyValue', label: 'Totals' }))
		},
		cache: (p) => {
			assert.ok(p.find({ type: 'Table', label: 'Cache breaks by cause' }))
			assert.ok(p.find({ type: 'Table', label: 'Worst cache breaks' }))
		},
		tools: (p) => {
			assert.ok(p.find({ type: 'Table', label: 'Amplification by tool' }))
			assert.ok(p.find({ type: 'Table', label: 'Top tool results by carry $' }))
		},
		skills: (p) => {
			assert.ok(p.find({ type: 'Table', label: 'Skill ROI & dead weight' }))
			assert.ok(p.find({ type: 'KeyValue', label: 'Skill ROI summary' }))
		},
		work: (p) => {
			assert.ok(p.find({ type: 'Callout', text: /has no exact evidence/ }))
			assert.ok(p.find({ type: 'KeyValue', label: 'Attribution summary' }))
			assert.ok(p.find({ type: 'Badge', text: /conflicts: 1/ }))
			const table = p.find({ type: 'Table', label: 'Cost per ticket, PR, or item' })
			assert.ok(table)
			assert.ok(p.rowsOf(table).includes('unattributed'))
			assert.ok(p.rowsOf(table).includes('ticket:SYN-101'))
		},
		error: (p) => {
			assert.ok(p.find({ type: 'Callout', text: /unavailable/ }))
		},
	}

	for (const [name, scenario] of Object.entries(checkScenarios) as [
		keyof typeof checkScenarios,
		CheckScenario,
	][]) {
		const host = mockHost({
			capabilities: scenario.capabilities,
			results: scenario.results,
			requests: scenario.requests,
			storage: scenario.storage,
			settings: scenario.settings,
			secrets: scenario.secrets,
		})
		panel = await mount(panelModule, {
			host,
			persisted: scenario.persisted,
			theme: scenario.theme,
		})
		assert.deepEqual(panel.errors, [], `scenario ${name} had errors`)
		assert.deepEqual(panel.warnings, [], `scenario ${name} had warnings`)
		assert.deepEqual(panel.refusals, [], `scenario ${name} had refusals`)
		assert.equal(host.callsOf('files.saveAs').length, 0, `scenario ${name} must not call saveAs on load`)
		scenarioAssertions[name](panel)
		await panel.unmount()
		panel = undefined
	}
})

test('range and workspace Select controls query the worker and persist keyed atoms across reloads', async () => {
	const workspaces: readonly WorkspaceOption[] = [
		{ id: 'ws-alpha', label: 'alpha (main)', kind: 'worktree', branch: 'main' },
		{ id: 'ws-beta', label: 'beta (feat/ui)', kind: 'worktree', branch: 'feat/ui' },
	]
	const requested: ViewRequestInput[] = []

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				requested.push(input)
				const net = input.workspaceId === 'ws-alpha' ? 5.5 : input.range === '7d' ? 8.25 : 14.2
				const view = makeWasteView(net)
				const nextRange: WasteView['range'] =
					input.range === '7d'
						? {
								kind: 'preset',
								preset: '7d',
								sinceMs: Date.UTC(2026, 10, 18, 12, 0, 0),
								untilMs: null,
								explicitDays: 7,
								label: '7d',
							}
						: input.range === '30d'
							? {
									kind: 'preset',
									preset: '30d',
									sinceMs: Date.UTC(2026, 9, 26, 12, 0, 0),
									untilMs: null,
									explicitDays: 30,
									label: '30d',
								}
							: view.range
				return {
					status: 'ready',
					view: {
						...view,
						range: nextRange,
					},
					workspaces,
					workspaceId: input.workspaceId ?? null,
				}
			},
		},
	})

	panel = await mount(panelModule, { host })
	assert.equal(panel.valueOf({ type: 'Select', label: 'Range' }), 'all')
	assert.equal(panel.valueOf({ type: 'Select', label: 'Workspace' }), 'all')

	const rangeSelect = panel.find({ type: 'Select', label: 'Range' })
	assert.ok(rangeSelect)
	await panel.select(rangeSelect, '7d')
	assert.equal(panel.persisted.plugin['ledger:range'], '7d')
	assert.ok(panel.find({ text: /\$8\.25/ }))

	const workspaceSelect = panel.find({ type: 'Select', label: 'Workspace' })
	assert.ok(workspaceSelect)
	await panel.select(workspaceSelect, 'ws-alpha')
	assert.equal(panel.persisted.plugin['ledger:workspace'], 'ws-alpha')
	assert.ok(panel.find({ text: /\$5\.50/ }))

	assert.deepEqual(
		requested.map((r) => ({ name: r.name, range: r.range, workspaceId: r.workspaceId })),
		[
			{ name: 'waste', range: 'all', workspaceId: undefined },
			{ name: 'waste', range: '7d', workspaceId: undefined },
			{ name: 'waste', range: '7d', workspaceId: 'ws-alpha' },
		],
	)
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])

	// Simulate hot reload / reopen with persisted keyed atoms.
	const savedPersisted = { plugin: { ...panel.persisted.plugin, 'ledger:tab': 'cache' } }
	await panel.unmount()

	const reloadRequested: ViewRequestInput[] = []
	const reloadHost = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				reloadRequested.push(input)
				return {
					status: 'ready',
					view: input.name === 'cache' ? makeCacheView(4.6) : makeWasteView(14.2),
					workspaces,
					workspaceId: input.workspaceId ?? null,
				}
			},
		},
	})
	panel = await mount(panelModule, { host: reloadHost, persisted: savedPersisted })

	assert.equal(panel.valueOf({ type: 'Tabs', label: 'Ledger views' }), 'cache')
	assert.equal(panel.valueOf({ type: 'Select', label: 'Range' }), '7d')
	assert.equal(panel.valueOf({ type: 'Select', label: 'Workspace' }), 'ws-alpha')
	assert.deepEqual(
		reloadRequested.map((r) => ({ name: r.name, range: r.range, workspaceId: r.workspaceId })),
		[{ name: 'cache', range: '7d', workspaceId: 'ws-alpha' }],
	)
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
})

test('resets persisted workspace to all workspaces only when worker confirms workspaceNotFound', async () => {
	const workspaces: readonly WorkspaceOption[] = [
		{ id: 'ws-current', label: 'current (main)', kind: 'worktree', branch: 'main' },
	]
	const requested: ViewRequestInput[] = []
	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				requested.push(input)
				return {
					status: 'ready',
					view: makeWasteView(12.0),
					workspaces,
					workspaceId: input.workspaceId ?? null,
					workspaceNotFound: input.workspaceId === 'ws-deleted',
				}
			},
		},
	})

	panel = await mount(panelModule, {
		host,
		persisted: { plugin: { 'ledger:workspace': 'ws-deleted' } },
	})

	assert.equal(panel.valueOf({ type: 'Select', label: 'Workspace' }), 'all')
	assert.equal(panel.persisted.plugin['ledger:workspace'], 'all')
	assert.deepEqual(
		requested.map((r) => r.workspaceId),
		['ws-deleted', undefined],
	)
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.refusals, [])

	// When workspaceNotFound is absent/false (e.g. truncated workspace list), preserve selected scope.
	await panel.unmount()
	const preservedRequests: ViewRequestInput[] = []
	const trimmedHost = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				preservedRequests.push(input)
				return {
					status: 'ready',
					view: makeWasteView(6.0),
					workspaces,
					workspaceId: input.workspaceId ?? null,
				}
			},
		},
	})
	panel = await mount(panelModule, {
		host: trimmedHost,
		persisted: { plugin: { 'ledger:workspace': 'ws-omitted-by-cap' } },
	})
	assert.equal(panel.valueOf({ type: 'Select', label: 'Workspace' }), 'ws-omitted-by-cap')
	assert.deepEqual(
		preservedRequests.map((r) => r.workspaceId),
		['ws-omitted-by-cap'],
	)
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.refusals, [])
})

test('Export JSON calls files.saveAs only on button press with the active view JSON', async () => {
	const waste = makeWasteView(19.5)
	const summary = makeSummary(7.25)
	const host = mockHost({
		results: {
			'files.saveAs': { status: 'saved' },
		},
		requests: {
			view: (input: ViewRequestInput): ViewResponse => ({
				status: 'ready',
				view: input.name === 'summary' ? summary : waste,
			}),
		},
	})

	panel = await mount(panelModule, { host })
	assert.equal(host.callsOf('files.saveAs').length, 0)

	const exportButton = panel.find({ type: 'Button', text: 'Export JSON' })
	assert.ok(exportButton)
	await panel.press(exportButton)

	const callsAfterWaste = host.callsOf('files.saveAs') as {
		suggestedName?: string
		mimeType?: string
		data: string
	}[]
	assert.equal(callsAfterWaste.length, 1)
	assert.equal(callsAfterWaste[0]?.suggestedName, 'agent-ledger-waste-all.json')
	assert.equal(callsAfterWaste[0]?.mimeType, 'application/json')
	assert.deepEqual(JSON.parse(callsAfterWaste[0]!.data), waste)
	assert.ok(panel.find({ text: /Exported agent-ledger-waste-all\.json/ }))

	// Switch tab and range, then export again.
	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)
	await panel.select(tabs, 'summary')
	const rangeSelect = panel.find({ type: 'Select', label: 'Range' })
	assert.ok(rangeSelect)
	await panel.select(rangeSelect, '30d')

	const exportSummaryBtn = panel.find({ type: 'Button', text: 'Export JSON' })
	assert.ok(exportSummaryBtn)
	await panel.press(exportSummaryBtn)

	const callsAfterSummary = host.callsOf('files.saveAs') as {
		suggestedName?: string
		mimeType?: string
		data: string
	}[]
	assert.equal(callsAfterSummary.length, 2)
	assert.equal(callsAfterSummary[1]?.suggestedName, 'agent-ledger-summary-30d.json')
	assert.deepEqual(JSON.parse(callsAfterSummary[1]!.data), summary)

	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
})

test('supports Table hasMore and onLoadMore pagination when worker returns paged rows', async () => {
	const fullSummary = makeSummary(12.34)
	const requestedOffsets: (number | undefined)[] = []

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				if (input.name === 'summary') {
					requestedOffsets.push(input.offset)
					const offset = input.offset ?? 0
					const slice = fullSummary.byModel.slice(offset, offset + 1)
					const nextOffset = offset + slice.length < fullSummary.byModel.length ? offset + slice.length : null
					return {
						status: 'ready',
						view: { ...fullSummary, byModel: slice },
						page: {
							offset,
							limit: 1,
							returned: slice.length,
							total: fullSummary.byModel.length,
							hasMore: nextOffset !== null,
							nextOffset,
						},
					}
				}
				return { status: 'ready', view: makeWasteView(14.2) }
			},
		},
	})

	panel = await mount(panelModule, {
		host,
		persisted: { plugin: { 'ledger:tab': 'summary' } },
	})

	const table = panel.find({ type: 'Table', label: 'Spend by model' })
	assert.ok(table)
	assert.deepEqual(panel.rowsOf(table), ['claude-opus-5-5'])
	assert.ok(panel.find({ text: /Showing 1 of 2 models/ }))

	await panel.loadMore(table)
	assert.deepEqual(panel.rowsOf(table), ['claude-opus-5-5', 'gpt-5.6-sol'])
	assert.deepEqual(requestedOffsets, [undefined, 1])
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
})

test('restarts pagination from offset 0 if generatedAt changes during loadMore', async () => {
	const gen1Summary = makeSummary(12.34)
	const gen2Summary: SummaryView = {
		...makeSummary(20.0),
		generatedAt: gen1Summary.generatedAt + 60_000,
	}
	let generation = 1
	const requestedOffsets: (number | undefined)[] = []

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				if (input.name === 'summary') {
					requestedOffsets.push(input.offset)
					const source = generation === 1 ? gen1Summary : gen2Summary
					const offset = input.offset ?? 0
					const slice = source.byModel.slice(offset, offset + 1)
					const nextOffset = offset + slice.length < source.byModel.length ? offset + slice.length : null
					return {
						status: 'ready',
						view: { ...source, byModel: slice },
						page: {
							offset,
							limit: 1,
							returned: slice.length,
							total: source.byModel.length,
							hasMore: nextOffset !== null,
							nextOffset,
						},
					}
				}
				return { status: 'ready', view: makeWasteView(14.2) }
			},
		},
	})

	panel = await mount(panelModule, {
		host,
		persisted: { plugin: { 'ledger:tab': 'summary' } },
	})

	const table = panel.find({ type: 'Table', label: 'Spend by model' })
	assert.ok(table)
	assert.deepEqual(panel.rowsOf(table), ['claude-opus-5-5'])

	// Generation changes before page 2 returns; panel must restart from offset 0 instead of keeping only row 1.
	generation = 2
	await panel.loadMore(table)
	assert.deepEqual(requestedOffsets, [undefined, 1, undefined])
	assert.deepEqual(panel.rowsOf(table), ['claude-opus-5-5'])
	assert.ok(panel.find({ text: /\$20\.00/ }))
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.refusals, [])
})

test('recovers from workspaceNotFound during loadMore by resetting to all workspaces', async () => {
	const wsSummary = makeSummary(5.0)
	const allSummary = makeSummary(25.0)
	const workspaces: readonly WorkspaceOption[] = [
		{ id: 'ws-temp', label: 'temp (main)', kind: 'worktree', branch: 'main' },
	]
	let deleted = false
	const requested: { readonly workspaceId?: string | null; readonly offset?: number }[] = []

	const host = mockHost({
		requests: {
			view: (input: ViewRequestInput): ViewResponse => {
				if (input.name === 'summary') {
					requested.push({ workspaceId: input.workspaceId, offset: input.offset })
					if (input.workspaceId === 'ws-temp' && deleted) {
						return {
							status: 'ready',
							view: { ...wsSummary, byModel: [] },
							workspaces: [],
							workspaceId: 'ws-temp',
							workspaceNotFound: true,
							page: { offset: 0, limit: 1, returned: 0, total: 0, hasMore: false, nextOffset: null },
						}
					}
					const source = input.workspaceId === 'ws-temp' ? wsSummary : allSummary
					const offset = input.offset ?? 0
					const slice = source.byModel.slice(offset, offset + 1)
					const nextOffset = offset + slice.length < source.byModel.length ? offset + slice.length : null
					return {
						status: 'ready',
						view: { ...source, byModel: slice },
						workspaces: deleted ? [] : workspaces,
						workspaceId: input.workspaceId ?? null,
						page: {
							offset,
							limit: 1,
							returned: slice.length,
							total: source.byModel.length,
							hasMore: nextOffset !== null,
							nextOffset,
						},
					}
				}
				return { status: 'ready', view: makeWasteView(14.2) }
			},
		},
	})

	panel = await mount(panelModule, {
		host,
		persisted: { plugin: { 'ledger:tab': 'summary', 'ledger:workspace': 'ws-temp' } },
	})
	assert.equal(panel.valueOf({ type: 'Select', label: 'Workspace' }), 'ws-temp')

	deleted = true
	const table = panel.find({ type: 'Table', label: 'Spend by model' })
	assert.ok(table)
	await panel.loadMore(table)

	assert.equal(panel.valueOf({ type: 'Select', label: 'Workspace' }), 'all')
	assert.equal(panel.persisted.plugin['ledger:workspace'], 'all')
	assert.ok(panel.find({ text: /\$25\.00/ }))
	assert.deepEqual(requested, [
		{ workspaceId: 'ws-temp', offset: undefined },
		{ workspaceId: 'ws-temp', offset: 1 },
		{ workspaceId: undefined, offset: undefined },
	])
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.refusals, [])
})

test('every tab renders cleanly in light and dark themes and fits tables within 360px width', async () => {
	const tabTables: readonly {
		readonly scenario: 'waste' | 'summary' | 'cache' | 'tools' | 'skills' | 'work'
		readonly label: string
	}[] = [
		{ scenario: 'waste', label: 'Ranked waste drivers' },
		{ scenario: 'summary', label: 'Spend by model' },
		{ scenario: 'cache', label: 'Cache breaks by cause' },
		{ scenario: 'tools', label: 'Amplification by tool' },
		{ scenario: 'skills', label: 'Skill ROI & dead weight' },
		{ scenario: 'work', label: 'Cost per ticket, PR, or item' },
	]

	for (const theme of ['light', 'dark'] as const) {
		for (const { scenario: name, label } of tabTables) {
			const scenario = checkScenarios[name] as CheckScenario
			const host = mockHost({
				capabilities: scenario.capabilities,
				results: scenario.results,
				requests: scenario.requests,
			})
			panel = await mount(panelModule, {
				host,
				persisted: scenario.persisted,
				theme,
			})
			assert.deepEqual(panel.errors, [], `${name} (${theme}) errors`)
			assert.deepEqual(panel.warnings, [], `${name} (${theme}) warnings`)
			assert.deepEqual(panel.refusals, [], `${name} (${theme}) refusals`)

			const table = panel.find({ type: 'Table', label })
			assert.ok(table, `expected table "${label}" in ${name} (${theme})`)
			const visibleAt360 = panel.columnsOf(table, { width: 360 })
			assert.ok(
				visibleAt360.length >= 3 && visibleAt360.length <= 5,
				`expected 3-5 visible columns at 360px for ${label}, got ${visibleAt360.length}: ${visibleAt360.join(', ')}`,
			)
			await panel.unmount()
			panel = undefined
		}
	}
})

test('switches to Ticket Unit Economics tab and renders Callout, KeyValue, conflict/basis badges, and unattributed row', async () => {
	const scenario = checkScenarios.work as CheckScenario
	const host = mockHost({
		requests: scenario.requests,
	})
	panel = await mount(panelModule, { host })

	const tabs = panel.find({ type: 'Tabs', label: 'Ledger views' })
	assert.ok(tabs)
	await panel.select(tabs, 'work')

	assert.ok(panel.find({ type: 'Callout', text: /40\.0% of spend/ }))
	assert.ok(panel.find({ type: 'KeyValue', label: 'Attribution summary' }))
	assert.ok(panel.find({ type: 'Badge', text: /exact: 60\.0%/ }))
	assert.ok(panel.find({ type: 'Badge', text: /inferred: 15\.0%/ }))
	assert.ok(panel.find({ type: 'Badge', text: /unattributed: 25\.0%/ }))
	assert.ok(panel.find({ type: 'Badge', text: /conflicts: 1/ }))

	const table = panel.find({ type: 'Table', label: 'Cost per ticket, PR, or item' })
	assert.ok(table)
	assert.deepEqual(panel.rowsOf(table), ['ticket:SYN-101', 'ticket:SYN-202', 'unattributed'])
	assert.deepEqual(panel.errors, [])
	assert.deepEqual(panel.warnings, [])
	assert.deepEqual(panel.refusals, [])
})
