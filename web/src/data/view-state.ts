import type { TimeRangePreset } from '../../../src/domain.ts'
import type { ToolsGroupBy } from '../../../src/engine/tools.ts'
import type { LedgerView, ViewName, ViewPageInfo, ViewRequestInput, ViewResponse } from '../../../src/plugin/protocol.ts'

export const VIEW_PAGE_LIMIT = 50
export const ALL_WORKSPACES = 'all'

/** What a ledger view is asked for. `by` and `unusedOnly` only mean something for tools and skills. */
export interface ViewQuery {
	readonly name: ViewName
	readonly range: TimeRangePreset
	readonly workspaceId: string
	readonly by: ToolsGroupBy
	readonly unusedOnly: boolean
}

export type ViewState =
	| { readonly kind: 'loading' }
	| { readonly kind: 'syncing' }
	| {
			readonly kind: 'ready'
			readonly data: LedgerView
			readonly page: ViewPageInfo | null
			readonly loadingMore: boolean
			readonly staleErrorCode: string | null
	  }
	| { readonly kind: 'error'; readonly code: string }

export function buildRequestInput(query: ViewQuery, options: { refresh?: boolean; offset?: number; limit?: number } = {}): ViewRequestInput {
	const base = {
		range: query.range,
		...(query.workspaceId === ALL_WORKSPACES ? {} : { workspaceId: query.workspaceId }),
		...(options.offset === undefined ? {} : { offset: options.offset }),
		limit: options.limit ?? VIEW_PAGE_LIMIT,
		...(options.refresh === true ? { refresh: true } : {}),
	}
	if (query.name === 'tools') return { name: 'tools', by: query.by, ...base }
	if (query.name === 'skills') return { name: 'skills', unusedOnly: query.unusedOnly, ...base }
	return { name: query.name, ...base }
}

/** A response answers the query only when it is the same view with the same grouping or filter. */
export function viewMatches(query: ViewQuery, view: LedgerView): boolean {
	if (view.view !== query.name) return false
	if (view.view === 'tools') return view.by === query.by
	if (view.view === 'skills') return view.unusedOnly === query.unusedOnly
	return true
}

function mergeUniqueByKey<T>(existing: readonly T[], incoming: readonly T[], keyOf: (item: T) => string): readonly T[] {
	const seen = new Set(existing.map(keyOf))
	const merged = existing.slice()
	for (const item of incoming) {
		const key = keyOf(item)
		if (!seen.has(key)) {
			seen.add(key)
			merged.push(item)
		}
	}
	return merged
}

export function mergeViewPages(prev: LedgerView, next: LedgerView): LedgerView {
	if (prev.view !== next.view || prev.generatedAt !== next.generatedAt) return next
	if (prev.view === 'waste' && next.view === 'waste') return { ...next, drivers: mergeUniqueByKey(prev.drivers, next.drivers, (r) => r.id) }
	if (prev.view === 'summary' && next.view === 'summary') return { ...next, byModel: mergeUniqueByKey(prev.byModel, next.byModel, (r) => r.model) }
	if (prev.view === 'cache' && next.view === 'cache') return { ...next, worstBreaks: mergeUniqueByKey(prev.worstBreaks, next.worstBreaks, (r) => r.requestId) }
	if (prev.view === 'tools' && next.view === 'tools') return { ...next, rows: mergeUniqueByKey(prev.rows, next.rows, (r) => r.key) }
	if (prev.view === 'skills' && next.view === 'skills') return { ...next, rows: mergeUniqueByKey(prev.rows, next.rows, (r) => r.name) }
	if (prev.view === 'work' && next.view === 'work') return { ...next, rows: mergeUniqueByKey(prev.rows, next.rows, (r) => r.ref) }
	return next
}

/** What the panel does with a first-page response. */
export type FirstPageOutcome = { readonly kind: 'state'; readonly state: ViewState } | { readonly kind: 'workspace-missing' }

export function firstPageOutcome(query: ViewQuery, response: ViewResponse): FirstPageOutcome {
	if (query.workspaceId !== ALL_WORKSPACES && response.workspaceNotFound === true) return { kind: 'workspace-missing' }
	const page = response.page ?? null
	const view = response.view !== null && viewMatches(query, response.view) ? response.view : null
	if (response.status === 'ready') {
		if (view === null) return { kind: 'state', state: { kind: 'error', code: 'view_mismatch' } }
		return { kind: 'state', state: { kind: 'ready', data: view, page, loadingMore: false, staleErrorCode: null } }
	}
	if (response.status === 'syncing') {
		return { kind: 'state', state: view === null ? { kind: 'syncing' } : { kind: 'ready', data: view, page, loadingMore: false, staleErrorCode: null } }
	}
	if (view !== null) return { kind: 'state', state: { kind: 'ready', data: view, page, loadingMore: false, staleErrorCode: response.errorName } }
	return { kind: 'state', state: { kind: 'error', code: response.errorName } }
}

/** What the panel does with a next-page response, given the ready state it extends. */
export type NextPageOutcome = FirstPageOutcome | { readonly kind: 'restart' }

export function nextPageOutcome(
	query: ViewQuery,
	current: Extract<ViewState, { kind: 'ready' }>,
	response: ViewResponse,
): NextPageOutcome {
	if (query.workspaceId !== ALL_WORKSPACES && response.workspaceNotFound === true) return { kind: 'workspace-missing' }
	if (response.view !== null && response.view.view === query.name) {
		// The ledger was rebuilt mid-pagination: start over so early rows are never dropped.
		if (response.view.generatedAt !== current.data.generatedAt) return { kind: 'restart' }
		return {
			kind: 'state',
			state: {
				kind: 'ready',
				data: mergeViewPages(current.data, response.view),
				page: response.page ?? null,
				loadingMore: false,
				staleErrorCode: response.status === 'error' ? response.errorName : null,
			},
		}
	}
	if (response.status === 'error') return { kind: 'state', state: { ...current, loadingMore: false, staleErrorCode: response.errorName } }
	return { kind: 'state', state: { ...current, loadingMore: false } }
}

export function errorCode(error: unknown): string {
	const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
	return typeof code === 'string' && code.length > 0 ? code : 'action_failed'
}
