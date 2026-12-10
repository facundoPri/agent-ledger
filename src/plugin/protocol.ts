import type { TimeRangeInput, TimeRangePreset } from '../domain.ts'
import type { CallText } from '../adapters/claude-call-text.ts'
import type { BudgetCap } from '../engine/budget.ts'
import type { PriceTier } from '../engine/cost.ts'
import type { SessionAnswer } from '../engine/session-detail.ts'
import type { SnapshotPart, SnapshotPartName } from '../engine/snapshot.ts'
import type { ToolsGroupBy } from '../engine/tools.ts'
import type { WorkspaceOption } from '../engine/workspace.ts'
import type { RuntimeProbe } from '../runtime.ts'
import type { RuntimeGap } from '../runtime-floor.ts'
import type { PlanData } from '../plan-cli.ts'
import type { CacheView, SkillsView, SummaryView, ToolsView, WasteView, WorkView } from '../views.ts'

export const LEDGER_SUMMARY_COMMAND = 'ledger.summary'
/** The manifest's `statusBarItems` id. */
export const STATUS_BAR_ITEM_ID = 'burn'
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

/** `plan` request: with `cap` it first sets (a cap) or clears (null) the plan cap, the same one `budget set` writes. */
export interface PlanRequestInput {
	readonly cap?: BudgetCap | null
}

export type PlanResponse =
	| { readonly status: 'syncing'; readonly plan: null; readonly timeZone: string }
	| { readonly status: 'ready'; readonly plan: PlanData; readonly timeZone: string }
	| { readonly status: 'error'; readonly errorName: string; readonly plan: PlanData | null; readonly timeZone: string }

/**
 * `snapshot` request: one part. With the `version` the panel holds, an equal version answers `unchanged` and no data.
 * The `sessions` part answers one page per request (`page`, from 0, newest first; default 0); the page lists the bounds of all.
 */
export interface SnapshotRequestInput {
	readonly part: SnapshotPartName
	readonly page?: number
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

/** `span-text` request: the text of one tool call. The ids are the whole request; the transcript is found from the ledger's own data. */
export interface SpanTextRequestInput {
	readonly id: string
	readonly span: string
}

/**
 * The input and output text of one call, read from its transcript for this one answer and kept nowhere. `syncing`: the
 * ledger has no snapshot yet or a sync is running, ask again. `not_found`: no such call in the ledger. `gone`: the
 * transcript or the call is no longer on disk. `unsupported`: this harness's transcripts are not read yet.
 */
export type SpanTextResponse =
	| ({ readonly status: 'ready' } & CallText)
	| { readonly status: 'syncing' | 'not_found' | 'gone' }
	| { readonly status: 'unsupported'; readonly provider: string }
	| { readonly status: 'error'; readonly errorName: string }

/** One edit to `prices.local.json`. `usdPerMTok` null clears that tier's override; `long` targets the long-context rate. */
export interface PriceEdit {
	readonly model: string
	readonly tier: PriceTier
	readonly long: boolean
	readonly usdPerMTok: number | null
}

/** `prices` request: no field reads the table; `edit` sets or clears one rate; `reset` drops every override of a model. */
export interface PricesRequestInput {
	readonly edit?: PriceEdit
	readonly reset?: string
}

/** USD per 1M tokens. `null` is no price for that tier. */
export type PriceRates = Readonly<Record<PriceTier, number | null>>

/** A model's price in the dated table: the newest file that lists it. */
export interface TablePrice {
	readonly rates: PriceRates
	/** Long-context rates, billed above `above` prompt tokens. */
	readonly long: (PriceRates & { readonly above: number }) | null
	readonly source: string
	/** The day the source was read (its `accessed`), else the table's date. */
	readonly asOf: string
	readonly promoUntil: string | null
	readonly derived: readonly PriceTier[]
}

export interface RateOverride {
	readonly usdPerMTok: number
	readonly setAt: string
}

export interface PriceRow {
	readonly model: string
	/** `null`: no table lists the model. */
	readonly table: TablePrice | null
	readonly overrides: Readonly<Partial<Record<PriceTier, RateOverride>>>
	readonly longOverrides: Readonly<Partial<Record<PriceTier, RateOverride>>>
}

/**
 * Every model the table lists or the owner priced by hand, after the edit when there was one. `version` is the price
 * version the next snapshot is built with. An edit `prices.local.json` cannot take (the file is malformed or unreadable)
 * answers `error` and writes nothing; an off-shape edit is rejected as `invalid_params`.
 */
export type PricesResponse =
	| { readonly status: 'ready'; readonly version: string; readonly rows: readonly PriceRow[]; readonly warnings: readonly string[] }
	| { readonly status: 'error'; readonly errorName: string }

export interface LedgerChangedEvent {
	readonly updatedAt: number
}

/** Answered by the entry before the ledger loads: `unsupported_runtime` means the ledger never loaded and no other request is handled. */
export type RuntimeResponse =
	| { readonly status: 'supported' }
	| { readonly status: 'unsupported_runtime'; readonly nodeVersion: string; readonly missing: readonly RuntimeGap[] }

declare module 'orca' {
	interface PluginRequests {
		'ledger.ping': { output: RuntimeProbe }
		runtime: { output: RuntimeResponse }
		view: { input: ViewRequestInput; output: ViewResponse }
		plan: { input: PlanRequestInput; output: PlanResponse }
		snapshot: { input: SnapshotRequestInput; output: SnapshotResponse }
		session: { input: SessionRequestInput; output: SessionResponse }
		'span-text': { input: SpanTextRequestInput; output: SpanTextResponse }
		prices: { input: PricesRequestInput; output: PricesResponse }
	}

	interface PluginPanelEvents {
		'ledger.changed': LedgerChangedEvent
		'plan.changed': LedgerChangedEvent
	}
}
