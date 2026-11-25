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
		case 'work':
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
		case 'work':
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

function shrinkWorkspacesPreservingSelected(
	workspaces: readonly WorkspaceOption[],
	selectedId: string | null,
): readonly WorkspaceOption[] {
	if (workspaces.length === 0) return []
	const targetLen = Math.floor(workspaces.length / 2)
	if (targetLen === 0) {
		if (selectedId === null) return []
		const selected = workspaces.find((w) => w.id === selectedId)
		return selected && workspaces.length > 1 ? [selected] : []
	}
	const next = workspaces.slice(0, targetLen)
	if (selectedId !== null && !next.some((w) => w.id === selectedId)) {
		const selected = workspaces.find((w) => w.id === selectedId)
		if (selected) {
			return [...next.slice(0, Math.max(0, targetLen - 1)), selected]
		}
	}
	return next
}

function makeResponseEnvelope(params: {
	readonly status: 'ready' | 'syncing' | 'error'
	readonly errorName?: string
	readonly view: LedgerView | null
	readonly page?: ViewPageInfo
	readonly workspaces: readonly WorkspaceOption[]
	readonly workspaceId: string | null
	readonly workspaceNotFound?: boolean
}): ViewResponse {
	const notFoundField =
		params.workspaceNotFound === true ? { workspaceNotFound: true as const } : {}
	if (params.status === 'ready') {
		return {
			status: 'ready',
			view: params.view!,
			page: params.page,
			workspaces: params.workspaces,
			workspaceId: params.workspaceId,
			...notFoundField,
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
			...notFoundField,
		}
	}
	return {
		status: 'syncing',
		view: params.view,
		page: params.page,
		workspaces: params.workspaces,
		workspaceId: params.workspaceId,
		...notFoundField,
	}
}

function makeTooLargeError(workspaceId: string | null, workspaceNotFound?: boolean): ViewResponse {
	return makeResponseEnvelope({
		status: 'error',
		errorName: 'ViewResponseTooLarge',
		view: null,
		workspaces: [],
		workspaceId,
		workspaceNotFound,
	})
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

function findLargestFittingCount(
	initialCount: number,
	budget: number,
	build: (count: number) => ViewResponse,
): { readonly count: number; readonly response: ViewResponse } | null {
	let lo = 1
	let hi = initialCount
	let bestCount = 0
	let bestResponse: ViewResponse | null = null

	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2)
		const probe = build(mid)
		if (measureJsonBytes(probe) <= budget) {
			bestCount = mid
			bestResponse = probe
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}

	if (bestResponse !== null && bestCount > 0) {
		return { count: bestCount, response: bestResponse }
	}
	return null
}

/**
 * Slices a view's primary ranked list to `[offset, offset + limit)` and shrinks
 * the slice if needed so the serialized JSON response stays strictly under
 * `maxBytes` (default 960 KiB, always below Orca's 1 MiB limit).
 * Never returns a non-advancing continuation (`returned: 0` with `hasMore: true`).
 */
export function paginateViewResponse(params: {
	readonly status: 'ready' | 'syncing' | 'error'
	readonly errorName?: string
	readonly view: LedgerView | null
	readonly workspaces: readonly WorkspaceOption[]
	readonly workspaceId: string | null
	readonly workspaceNotFound?: boolean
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
			workspaceNotFound: params.workspaceNotFound,
		})
		while (workspaces.length > 0 && measureJsonBytes(candidate) > budget) {
			workspaces = shrinkWorkspacesPreservingSelected(workspaces, params.workspaceId)
			candidate = makeResponseEnvelope({
				status: params.status,
				errorName: params.errorName,
				view: null,
				workspaces,
				workspaceId: params.workspaceId,
				workspaceNotFound: params.workspaceNotFound,
			})
		}
		if (measureJsonBytes(candidate) > budget) {
			return makeTooLargeError(params.workspaceId, params.workspaceNotFound)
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
			workspaceNotFound: params.workspaceNotFound,
		})

	let workspaces = params.workspaces
	const initialCandidate = buildWithCount(params.view, initialCount, workspaces)
	if (measureJsonBytes(initialCandidate) <= budget) {
		return initialCandidate
	}

	if (initialCount > 0) {
		// 1. Try shrinking primary rows alone.
		const fullMetaFit = findLargestFittingCount(initialCount, budget, (count) =>
			buildWithCount(params.view!, count, workspaces),
		)
		if (fullMetaFit !== null) {
			return fullMetaFit.response
		}

		// 2. Trim secondary lists and retry finding at least 1 primary row.
		const trimmedView = trimSecondaryLists(params.view)
		const trimmedFit = findLargestFittingCount(initialCount, budget, (count) =>
			buildWithCount(trimmedView, count, workspaces),
		)
		if (trimmedFit !== null) {
			return trimmedFit.response
		}

		// 3. Shrink optional workspace metadata (preserving selected workspace first) and retry >= 1 row.
		while (workspaces.length > 0) {
			workspaces = shrinkWorkspacesPreservingSelected(workspaces, params.workspaceId)
			const shrunkMetaFit = findLargestFittingCount(initialCount, budget, (count) =>
				buildWithCount(trimmedView, count, workspaces),
			)
			if (shrunkMetaFit !== null) {
				return shrunkMetaFit.response
			}
		}

		// Not even a single row fits after dropping all optional metadata -> explicit bounded error.
		return makeTooLargeError(params.workspaceId, params.workspaceNotFound)
	}

	// Zero rows requested/remaining: trim secondary lists and optional workspaces, then verify budget.
	const trimmedView = trimSecondaryLists(params.view)
	let emptyCandidate = buildWithCount(trimmedView, 0, workspaces)
	while (workspaces.length > 0 && measureJsonBytes(emptyCandidate) > budget) {
		workspaces = shrinkWorkspacesPreservingSelected(workspaces, params.workspaceId)
		emptyCandidate = buildWithCount(trimmedView, 0, workspaces)
	}
	if (measureJsonBytes(emptyCandidate) > budget) {
		return makeTooLargeError(params.workspaceId, params.workspaceNotFound)
	}
	return emptyCandidate
}
