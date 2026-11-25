import type { TimeRangeInput, TimeRangePreset } from '../domain.ts'
import type { ToolsGroupBy } from '../engine/tools.ts'
import type { RuntimeProbe } from '../runtime.ts'
import type { CacheView, SkillsView, SummaryView, ToolsView, WasteView } from '../views.ts'

export const LEDGER_SUMMARY_COMMAND = 'ledger.summary'

export type ViewName = 'waste' | 'summary' | 'cache' | 'tools' | 'skills'

export type ViewRangeParam = TimeRangePreset | TimeRangeInput

export type LedgerView = WasteView | SummaryView | CacheView | ToolsView | SkillsView

export type ViewRequestInput =
	| { readonly name: 'waste'; readonly range?: ViewRangeParam; readonly refresh?: boolean }
	| { readonly name: 'summary'; readonly range?: ViewRangeParam; readonly refresh?: boolean }
	| { readonly name: 'cache'; readonly range?: ViewRangeParam; readonly refresh?: boolean }
	| {
			readonly name: 'tools'
			readonly by?: ToolsGroupBy
			readonly range?: ViewRangeParam
			readonly refresh?: boolean
	  }
	| {
			readonly name: 'skills'
			readonly unusedOnly?: boolean
			readonly range?: ViewRangeParam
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
