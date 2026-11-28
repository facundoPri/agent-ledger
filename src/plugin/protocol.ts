import type { TimeRangeInput, TimeRangePreset } from '../domain.ts'
import type { SessionAnswer } from '../engine/session-detail.ts'
import type { SnapshotPart, SnapshotPartName } from '../engine/snapshot.ts'
import type { ToolsGroupBy } from '../engine/tools.ts'
import type { WorkspaceOption } from '../engine/workspace.ts'
import type { RuntimeProbe } from '../runtime.ts'
import type { PlanData } from '../plan-cli.ts'
import type { CacheView, SkillsView, SummaryView, ToolsView, WasteView, WorkView } from '../views.ts'

export const LEDGER_SUMMARY_COMMAND = 'ledger.summary'
export const ALL_WORKSPACES_ID = 'all'

export type ViewName = 'waste' | 'summary' | 'cache' | 'tools' | 'skills' | 'work'

export type ViewRangeParam = TimeRangePreset | TimeRangeInput

export type LedgerView = WasteView | SummaryView | CacheView | ToolsView | SkillsView | WorkView

export interface ViewPageInfo {
	readonly offset: number
	readonly limit: number
	readonly returned: number
	readonly total: number
	readonly hasMore: boolean
	readonly nextOffset: number | null
}

interface ViewRequestBase {
	readonly range?: ViewRangeParam
	readonly workspaceId?: string | null
	readonly offset?: number
	readonly limit?: number
	readonly refresh?: boolean
}

export type ViewRequestInput =
	| (ViewRequestBase & { readonly name: 'waste' })
	| (ViewRequestBase & { readonly name: 'summary' })
	| (ViewRequestBase & { readonly name: 'cache' })
	| (ViewRequestBase & {
			readonly name: 'tools'
			readonly by?: ToolsGroupBy
	  })
	| (ViewRequestBase & {
			readonly name: 'skills'
			readonly unusedOnly?: boolean
	  })
	| (ViewRequestBase & {
			readonly name: 'work'
	  })

interface ViewResponseMeta {
	readonly page?: ViewPageInfo
	readonly workspaces?: readonly WorkspaceOption[]
	readonly workspaceId?: string | null
	readonly workspaceNotFound?: boolean
}

export type ViewResponse =
	| (ViewResponseMeta & { readonly status: 'syncing'; readonly view: LedgerView | null })
	| (ViewResponseMeta & { readonly status: 'ready'; readonly view: LedgerView })
	| (ViewResponseMeta & {
			readonly status: 'error'
			readonly errorName: string
			readonly view: LedgerView | null
	  })

/** `plan` request: with `capUsd` it first sets (a number) or clears (null) the monthly cap. */
export interface PlanRequestInput {
	readonly capUsd?: number | null
}

export type PlanResponse =
	| { readonly status: 'syncing'; readonly plan: null; readonly timeZone: string }
	| { readonly status: 'ready'; readonly plan: PlanData; readonly timeZone: string }
	| { readonly status: 'error'; readonly errorName: string; readonly plan: PlanData | null; readonly timeZone: string }

/** `snapshot` request: one part. With the `version` the panel holds, an equal version answers `unchanged` and no data. */
export interface SnapshotRequestInput {
	readonly part: SnapshotPartName
	readonly version?: string | null
}

/**
 * `syncing` answers the last part built while a sync runs, or none yet; `ledger.changed` follows when a newer one lands.
 * `unchanged` means the panel's `version` is still current: keep the part it holds.
 */
export type SnapshotResponse =
	| { readonly status: 'ready' | 'syncing'; readonly version: string; readonly unchanged: false; readonly part: SnapshotPart }
	| { readonly status: 'ready' | 'syncing'; readonly version: string; readonly unchanged: true; readonly part: null }
	| { readonly status: 'syncing'; readonly version: null; readonly unchanged: false; readonly part: null }
	| { readonly status: 'error'; readonly errorName: string; readonly version: string | null; readonly unchanged: false; readonly part: SnapshotPart | null }

/** `session` request: the detail of one session, or with `req` or `span` one request or one tool call in full. */
export interface SessionRequestInput {
	readonly id: string
	readonly req?: string
	readonly span?: string
}

export type SessionResponse =
	| { readonly status: 'ready' | 'syncing'; readonly answer: SessionAnswer }
	| { readonly status: 'syncing'; readonly answer: null }
	| { readonly status: 'not_found'; readonly answer: null }
	| { readonly status: 'error'; readonly errorName: string; readonly answer: SessionAnswer | null }

export interface LedgerChangedEvent {
	readonly updatedAt: number
}

declare module 'orca' {
	interface PluginRequests {
		'ledger.ping': { output: RuntimeProbe }
		view: { input: ViewRequestInput; output: ViewResponse }
		plan: { input: PlanRequestInput; output: PlanResponse }
		snapshot: { input: SnapshotRequestInput; output: SnapshotResponse }
		session: { input: SessionRequestInput; output: SessionResponse }
	}

	interface PluginPanelEvents {
		'ledger.changed': LedgerChangedEvent
		'plan.changed': LedgerChangedEvent
	}
}
