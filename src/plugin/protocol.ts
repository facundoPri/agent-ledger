import type { ToolsGroupBy } from '../engine/tools.ts'
import type { RuntimeProbe } from '../runtime.ts'
import type { CacheView, SummaryView, ToolsView } from '../views.ts'

export const LEDGER_SUMMARY_COMMAND = 'ledger.summary'

export type ViewName = 'summary' | 'cache' | 'tools'

export type LedgerView = SummaryView | CacheView | ToolsView

export interface ViewRequestInput {
	readonly name: ViewName
	readonly by?: ToolsGroupBy
	readonly refresh?: boolean
}

export type ViewResponse =
	| { readonly status: 'syncing'; readonly view: LedgerView | null }
	| { readonly status: 'ready'; readonly view: LedgerView }
	| { readonly status: 'error'; readonly errorName: string; readonly view: LedgerView | null }

export interface LedgerChangedEvent {
	readonly updatedAt: number
}

declare module 'orca' {
	interface PluginRequests {
		'ledger.ping': { output: RuntimeProbe }
		view: { input: ViewRequestInput; output: ViewResponse }
	}

	interface PluginPanelEvents {
		'ledger.changed': LedgerChangedEvent
	}
}
