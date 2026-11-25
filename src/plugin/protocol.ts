import type { RuntimeProbe } from '../runtime.ts'
import type { SummaryView } from '../views.ts'

export const LEDGER_SUMMARY_COMMAND = 'ledger.summary'

export type ViewName = 'summary'

export interface ViewRequestInput {
	readonly name: ViewName
	readonly refresh?: boolean
}

export type ViewResponse =
	| { readonly status: 'syncing'; readonly view: SummaryView | null }
	| { readonly status: 'ready'; readonly view: SummaryView }
	| { readonly status: 'error'; readonly errorName: string; readonly view: SummaryView | null }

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
