import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { LedgerView, ViewResponse } from '../src/plugin/protocol.ts'
import { sortRows, type Column } from '../web/src/data/sort.ts'
import { buildRequestInput, firstPageOutcome, mergeViewPages, nextPageOutcome, type ViewQuery, type ViewState } from '../web/src/data/view-state.ts'

const QUERY: ViewQuery = { name: 'work', range: '30d', workspaceId: 'all', by: 'tool', unusedOnly: false }

function workView(generatedAt: number, refs: readonly string[]): LedgerView {
	return { view: 'work', generatedAt, rows: refs.map((ref) => ({ ref })) } as unknown as LedgerView
}

function toolsView(by: string): LedgerView {
	return { view: 'tools', by, generatedAt: 1, rows: [] } as unknown as LedgerView
}

const page = (offset: number, returned: number, total: number) => ({ offset, limit: 2, returned, total, hasMore: offset + returned < total, nextOffset: offset + returned < total ? offset + returned : null })

test('request input: all workspaces sends no workspaceId, tools and skills carry their grouping, refresh only when asked', () => {
	assert.deepEqual(buildRequestInput(QUERY), { name: 'work', range: '30d', limit: 50 })
	assert.deepEqual(buildRequestInput({ ...QUERY, name: 'tools', workspaceId: 'ws-1', by: 'mcp' }, { refresh: true, offset: 50 }), {
		name: 'tools',
		by: 'mcp',
		range: '30d',
		workspaceId: 'ws-1',
		offset: 50,
		limit: 50,
		refresh: true,
	})
	assert.deepEqual(buildRequestInput({ ...QUERY, name: 'skills', unusedOnly: true }), { name: 'skills', unusedOnly: true, range: '30d', limit: 50 })
})

test('first page: ready, syncing with and without a cached view, and errors with and without one', () => {
	const view = workView(1, ['A'])
	assert.deepEqual(firstPageOutcome(QUERY, { status: 'ready', view }), { kind: 'state', state: { kind: 'ready', data: view, page: null, loadingMore: false, staleErrorCode: null } })
	assert.deepEqual(firstPageOutcome(QUERY, { status: 'syncing', view: null }), { kind: 'state', state: { kind: 'syncing' } })
	assert.equal((firstPageOutcome(QUERY, { status: 'syncing', view }) as { state: ViewState }).state.kind, 'ready')
	assert.deepEqual(firstPageOutcome(QUERY, { status: 'error', errorName: 'SyncError', view }), {
		kind: 'state',
		state: { kind: 'ready', data: view, page: null, loadingMore: false, staleErrorCode: 'SyncError' },
	})
	assert.deepEqual(firstPageOutcome(QUERY, { status: 'error', errorName: 'SyncError', view: null }), { kind: 'state', state: { kind: 'error', code: 'SyncError' } })
})

test('first page: a view for another grouping never renders under the requested one', () => {
	const query: ViewQuery = { ...QUERY, name: 'tools', by: 'program' }
	assert.deepEqual(firstPageOutcome(query, { status: 'ready', view: toolsView('tool') }), { kind: 'state', state: { kind: 'error', code: 'view_mismatch' } })
	assert.deepEqual(firstPageOutcome(query, { status: 'syncing', view: toolsView('tool') }), { kind: 'state', state: { kind: 'syncing' } })
})

test('workspaceNotFound resets to all workspaces only for a specific workspace', () => {
	const response: ViewResponse = { status: 'ready', view: workView(1, []), workspaceNotFound: true }
	assert.deepEqual(firstPageOutcome({ ...QUERY, workspaceId: 'gone' }, response), { kind: 'workspace-missing' })
	assert.equal(firstPageOutcome(QUERY, response).kind, 'state')
})

test('next page: merges rows without duplicates, restarts when the ledger was rebuilt, keeps rows on error', () => {
	const first = workView(1, ['A', 'B'])
	const current = { kind: 'ready', data: first, page: page(0, 2, 3), loadingMore: true, staleErrorCode: null } as const
	const merged = nextPageOutcome(QUERY, current, { status: 'ready', view: workView(1, ['B', 'C']), page: page(2, 1, 3) })
	assert.equal(merged.kind, 'state')
	const state = (merged as { state: Extract<ViewState, { kind: 'ready' }> }).state
	assert.deepEqual((state.data as unknown as { rows: { ref: string }[] }).rows.map((r) => r.ref), ['A', 'B', 'C'])
	assert.equal(state.loadingMore, false)
	assert.equal(state.page?.hasMore, false)

	assert.deepEqual(nextPageOutcome(QUERY, current, { status: 'ready', view: workView(2, ['C']) }), { kind: 'restart' })
	assert.deepEqual(nextPageOutcome({ ...QUERY, workspaceId: 'gone' }, current, { status: 'ready', view: null as never, workspaceNotFound: true }), { kind: 'workspace-missing' })
	const failed = nextPageOutcome(QUERY, current, { status: 'error', errorName: 'Boom', view: null })
	assert.deepEqual(failed, { kind: 'state', state: { ...current, loadingMore: false, staleErrorCode: 'Boom' } })
})

test('mergeViewPages replaces the view when the generation differs', () => {
	const next = workView(2, ['Z'])
	assert.equal(mergeViewPages(workView(1, ['A']), next), next)
})

test('sortRows: numbers and text by direction, nulls last either way, ties broken by the tie-breaker', () => {
	interface Row {
		readonly name: string
		readonly cost: number | null
	}
	const columns: Column<Row>[] = [
		{ key: 'name', label: 'Name', cell: (r) => r.name, sort: (r) => r.name },
		{ key: 'cost', label: 'Cost', cell: (r) => String(r.cost), sort: (r) => r.cost },
	]
	const rows: Row[] = [
		{ name: 'b', cost: 2 },
		{ name: 'a', cost: null },
		{ name: 'c', cost: 2 },
		{ name: 'd', cost: 5 },
	]
	const names = (sorted: readonly Row[]) => sorted.map((r) => r.name).join('')
	assert.equal(names(sortRows(rows, columns, { key: 'cost', dir: 'desc' }, (x, y) => x.name.localeCompare(y.name))), 'dbca')
	assert.equal(names(sortRows(rows, columns, { key: 'cost', dir: 'asc' }, (x, y) => x.name.localeCompare(y.name))), 'bcda')
	assert.equal(names(sortRows(rows, columns, { key: 'name', dir: 'asc' })), 'abcd')
	assert.equal(sortRows(rows, columns, { key: 'missing', dir: 'asc' }), rows)
})
