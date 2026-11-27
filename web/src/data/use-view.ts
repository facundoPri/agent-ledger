import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceOption } from '../../../src/engine/workspace.ts'
import { host } from '../orca.ts'
import { buildRequestInput, errorCode, firstPageOutcome, nextPageOutcome, type ViewQuery, type ViewState } from './view-state.ts'

interface UseViewOptions {
	readonly onWorkspaces: (options: readonly WorkspaceOption[]) => void
	readonly onWorkspaceMissing: () => void
	/** False while no ledger view is on screen (the Plan screen): nothing loads. */
	readonly enabled: boolean
}

/** Loads one ledger view for `query`, reloads on `ledger.changed`, and pages with `loadMore`. */
export function useLedgerView(query: ViewQuery, { onWorkspaces, onWorkspaceMissing, enabled }: UseViewOptions) {
	const [state, setState] = useState<ViewState>({ kind: 'loading' })
	const seq = useRef(0)
	const stateRef = useRef(state)
	stateRef.current = state
	const callbacks = useRef({ onWorkspaces, onWorkspaceMissing })
	callbacks.current = { onWorkspaces, onWorkspaceMissing }
	const key = `${query.name}|${query.range}|${query.workspaceId}|${query.by}|${query.unusedOnly}`

	const fetchFirst = useCallback(
		async (refresh: boolean) => {
			const mine = (seq.current += 1)
			try {
				const response = await host.request('view', buildRequestInput(query, { refresh }))
				if (mine !== seq.current) return
				if (response.workspaces !== undefined) callbacks.current.onWorkspaces(response.workspaces)
				const outcome = firstPageOutcome(query, response)
				if (outcome.kind === 'workspace-missing') callbacks.current.onWorkspaceMissing()
				else setState(outcome.state)
			} catch (error) {
				if (mine === seq.current) setState({ kind: 'error', code: errorCode(error) })
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[key],
	)

	useEffect(() => {
		setState({ kind: 'loading' })
		if (!enabled) return
		void fetchFirst(false)
		const sub = host.on('ledger.changed', () => void fetchFirst(false))
		return () => {
			seq.current += 1
			sub.dispose()
		}
	}, [fetchFirst, enabled])

	const loadMore = useCallback(async () => {
		const current = stateRef.current
		if (current.kind !== 'ready' || current.loadingMore || current.page?.hasMore !== true || current.page.nextOffset === null) return
		const mine = (seq.current += 1)
		setState({ ...current, loadingMore: true })
		try {
			const response = await host.request('view', buildRequestInput(query, { offset: current.page.nextOffset }))
			if (mine !== seq.current) return
			if (response.workspaces !== undefined) callbacks.current.onWorkspaces(response.workspaces)
			const outcome = nextPageOutcome(query, current, response)
			if (outcome.kind === 'workspace-missing') callbacks.current.onWorkspaceMissing()
			else if (outcome.kind === 'restart') void fetchFirst(false)
			else setState(outcome.state)
		} catch (error) {
			if (mine === seq.current) setState({ ...current, loadingMore: false, staleErrorCode: errorCode(error) })
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, fetchFirst])

	return { state, refresh: () => void fetchFirst(true), loadMore: () => void loadMore() }
}
