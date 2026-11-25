import type { WorkspaceOption } from '../engine/workspace.ts'
import type { LedgerView, ViewPageInfo, ViewResponse } from './protocol.ts'

export const MAX_VIEW_RESPONSE_BYTES = 1_048_576
export const VIEW_RESPONSE_BUDGET_BYTES = 960 * 1024
export const DEFAULT_VIEW_PAGE_LIMIT = 50
export const MAX_VIEW_PAGE_LIMIT = 200

const utf8Encoder = new TextEncoder()

export function measureJsonBytes(value: unknown): number {
	return utf8Encoder.encode(JSON.stringify(value)).byteLength
}

function totalRowsOfView(view: LedgerView): number {
	switch (view.view) {
		case 'waste':
			return view.drivers.length
		case 'summary':
			return view.byModel.length
		case 'cache':
			return view.worstBreaks.length
		case 'tools':
			return view.rows.length
		case 'skills':
			return view.rows.length
	}
}

function slicePrimaryRows(view: LedgerView, offset: number, count: number): LedgerView {
	const end = offset + count
	switch (view.view) {
		case 'waste':
			return { ...view, drivers: view.drivers.slice(offset, end) }
		case 'summary':
			return { ...view, byModel: view.byModel.slice(offset, end) }
		case 'cache':
			return { ...view, worstBreaks: view.worstBreaks.slice(offset, end) }
		case 'tools':
			return { ...view, rows: view.rows.slice(offset, end) }
		case 'skills':
			return { ...view, rows: view.rows.slice(offset, end) }
	}
}

function trimSecondaryLists(view: LedgerView): LedgerView {
	if (view.view === 'cache') {
		return {
			...view,
			idleResume: { ...view.idleResume, threads: [] },
		}
	}
	if (view.view === 'tools') {
		return {
			...view,
			topResults: [],
			toolSummary: [],
		}
	}
	return view
}

function makeResponseEnvelope(params: {
	readonly status: 'ready' | 'syncing' | 'error'
	readonly errorName?: string
	readonly view: LedgerView | null
	readonly page?: ViewPageInfo
	readonly workspaces: readonly WorkspaceOption[]
	readonly workspaceId: string | null
}): ViewResponse {
	if (params.status === 'ready') {
		return {
			status: 'ready',
			view: params.view!,
			page: params.page,
			workspaces: params.workspaces,
			workspaceId: params.workspaceId,
		}
	}
	if (params.status === 'error') {
		return {
			status: 'error',
			errorName: params.errorName ?? 'Error',
			view: params.view,
			page: params.page,
			workspaces: params.workspaces,
			workspaceId: params.workspaceId,
		}
	}
	return {
		status: 'syncing',
		view: params.view,
		page: params.page,
		workspaces: params.workspaces,
		workspaceId: params.workspaceId,
	}
}

function buildPageInfo(offset: number, limit: number, returned: number, total: number): ViewPageInfo {
	const clampedOffset = Math.min(offset, total)
	const next = clampedOffset + returned
	const hasMore = next < total
	return {
		offset: clampedOffset,
		limit,
		returned,
		total,
		hasMore,
		nextOffset: hasMore ? next : null,
	}
}

/**
 * Slices a view's primary ranked list to `[offset, offset + limit)` and shrinks
 * the slice if needed so the serialized JSON response stays strictly under
 * `maxBytes` (default 960 KiB, always below Orca's 1 MiB limit).
 */
export function paginateViewResponse(params: {
	readonly status: 'ready' | 'syncing' | 'error'
	readonly errorName?: string
	readonly view: LedgerView | null
	readonly workspaces: readonly WorkspaceOption[]
	readonly workspaceId: string | null
	readonly offset?: number
	readonly limit?: number
	readonly maxBytes?: number
}): ViewResponse {
	const budget = Math.min(params.maxBytes ?? VIEW_RESPONSE_BUDGET_BYTES, MAX_VIEW_RESPONSE_BYTES - 1)
	const offset = Math.max(0, params.offset ?? 0)
	const limit = Math.min(Math.max(1, params.limit ?? DEFAULT_VIEW_PAGE_LIMIT), MAX_VIEW_PAGE_LIMIT)

	if (params.view === null) {
		let workspaces = params.workspaces
		let candidate = makeResponseEnvelope({
			status: params.status,
			errorName: params.errorName,
			view: null,
			workspaces,
			workspaceId: params.workspaceId,
		})
		while (workspaces.length > 0 && measureJsonBytes(candidate) > budget) {
			workspaces = workspaces.slice(0, Math.floor(workspaces.length / 2))
			candidate = makeResponseEnvelope({
				status: params.status,
				errorName: params.errorName,
				view: null,
				workspaces,
				workspaceId: params.workspaceId,
			})
		}
		return candidate
	}

	const total = totalRowsOfView(params.view)
	const clampedOffset = Math.min(offset, total)
	const initialCount = Math.min(limit, Math.max(0, total - clampedOffset))

	const buildWithCount = (
		baseView: LedgerView,
		count: number,
		workspaces: readonly WorkspaceOption[],
	): ViewResponse =>
		makeResponseEnvelope({
			status: params.status,
			errorName: params.errorName,
			view: slicePrimaryRows(baseView, clampedOffset, count),
			page: buildPageInfo(clampedOffset, limit, count, total),
			workspaces,
			workspaceId: params.workspaceId,
		})

	let workspaces = params.workspaces
	let candidate = buildWithCount(params.view, initialCount, workspaces)
	if (measureJsonBytes(candidate) <= budget) {
		return candidate
	}

	// Binary search the largest primary-row slice that fits inside the byte budget.
	let lo = 0
	let hi = initialCount
	let bestCount = 0
	let bestCandidate: ViewResponse | null = null

	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2)
		const probe = buildWithCount(params.view, mid, workspaces)
		if (measureJsonBytes(probe) <= budget) {
			bestCount = mid
			bestCandidate = probe
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}

	if (bestCandidate !== null && bestCount > 0) {
		return bestCandidate
	}

	// Secondary safety valve: trim non-primary lists (topResults, idleResume.threads) and retry.
	const trimmedView = trimSecondaryLists(params.view)
	lo = 0
	hi = initialCount
	bestCandidate = null
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2)
		const probe = buildWithCount(trimmedView, mid, workspaces)
		if (measureJsonBytes(probe) <= budget) {
			bestCandidate = probe
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	if (bestCandidate !== null) {
		return bestCandidate
	}

	// Final fallback: shrink workspaces list if needed to stay strictly under budget.
	candidate = buildWithCount(trimmedView, 0, workspaces)
	while (workspaces.length > 0 && measureJsonBytes(candidate) > budget) {
		workspaces = workspaces.slice(0, Math.floor(workspaces.length / 2))
		candidate = buildWithCount(trimmedView, 0, workspaces)
	}
	return candidate
}
