import {
	afterEach,
	assert,
	hostError,
	mockHost,
	mount,
	test,
	type TestPanel,
} from 'orca/testing'
import type { ModelId } from '../domain.ts'
import type { SummaryView } from '../views.ts'
import * as panelModule from './panel.tsx'
import type { ViewResponse } from './protocol.ts'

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
