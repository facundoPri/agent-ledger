import {
	Badge,
	Button,
	Callout,
	EmptyState,
	Heading,
	KeyValue,
	Row,
	Select,
	Spinner,
	Stack,
	Tab,
	Table,
	Tabs,
	Text,
	atom,
	plugin,
	read,
	set,
	type KeyValueItem,
	type PanelContext,
	type TableColumn,
	type TableRow,
	type TableSort,
	type Tone,
} from 'orca'
import type { MetricBasis } from '../domain.ts'
import type { CacheBreakEvent, CacheCauseRow, TtlCounterfactualRow } from '../engine/breaks.ts'
import type { SkillRow } from '../engine/skills.ts'
import type { ToolGroupRow, ToolsGroupBy, TopToolResultRow } from '../engine/tools.ts'
import type { WasteDriver } from '../engine/waste.ts'
import type {
	CacheView,
	SkillsView,
	SummaryModelRow,
	SummaryView,
	ToolsView,
	WasteView,
} from '../views.ts'
import type { ViewName, ViewRequestInput } from './protocol.ts'

type ViewLoadState<T> =
	| { readonly kind: 'loading' }
	| { readonly kind: 'syncing' }
	| { readonly kind: 'ready'; readonly data: T; readonly staleErrorCode: string | null }
	| { readonly kind: 'error'; readonly code: string }

const BASIS_TONE: Readonly<Record<MetricBasis, Tone>> = {
	exact: 'success',
	allocated: 'accent',
	estimated: 'warning',
}

const WASTE_DRIVER_COLUMNS: readonly TableColumn[] = [
	{ key: 'title', label: 'Action', width: 'auto', minWidth: 'md', sortable: true },
	{ key: 'sourceView', label: 'Source', width: 'xs', hideBelow: 'sm', sortable: true },
	{ key: 'evidence', label: 'Evidence', width: 'md', hideBelow: 'md', sortable: true },
	{ key: 'grossUsd', label: 'Gross', align: 'end', width: 'xs', hideBelow: 'sm', sortable: true },
	{
		key: 'premiumUsd',
		label: 'Premium',
		align: 'end',
		width: 'xs',
		hideBelow: 'md',
		sortable: true,
	},
	{ key: 'netUsd', label: 'Net', align: 'end', width: 'xs', sortable: true },
	{ key: 'netPerWeekUsd', label: 'Net / week', align: 'end', width: 'sm', sortable: true },
	{ key: 'basis', label: 'Basis', align: 'center', width: 'xs', sortable: true },
]

const MODEL_COLUMNS: readonly TableColumn[] = [
	{ key: 'model', label: 'Model', width: 'auto', minWidth: 'md', sortable: true },
	{ key: 'requests', label: 'Requests', align: 'end', width: 'xs', sortable: true },
	{ key: 'prompt', label: 'Prompt', align: 'end', width: 'sm', hideBelow: 'sm', sortable: true },
	{
		key: 'cacheRead',
		label: 'Cache read',
		align: 'end',
		width: 'sm',
		hideBelow: 'md',
		sortable: true,
	},
	{
		key: 'cacheWrite',
		label: 'Cache write',
		align: 'end',
		width: 'sm',
		hideBelow: 'md',
		sortable: true,
	},
	{ key: 'output', label: 'Output', align: 'end', width: 'sm', hideBelow: 'sm', sortable: true },
	{
		key: 'tokenBasis',
		label: 'Tokens basis',
		align: 'center',
		width: 'xs',
		hideBelow: 'md',
		sortable: true,
	},
	{ key: 'costUsd', label: 'API-equiv $', align: 'end', width: 'sm', sortable: true },
	{ key: 'basis', label: 'Cost basis', align: 'center', width: 'xs', sortable: true },
]

const CAUSE_COLUMNS: readonly TableColumn[] = [
	{ key: 'cause', label: 'Cause', width: 'auto', minWidth: 'sm', sortable: true },
	{ key: 'breaks', label: 'Breaks', align: 'end', width: 'xs', sortable: true },
	{ key: 'partial', label: 'Partial', align: 'end', width: 'xs', hideBelow: 'sm', sortable: true },
	{ key: 'rewrite', label: 'Rewrite', align: 'end', width: 'sm', hideBelow: 'sm', sortable: true },
	{ key: 'wasteUsd', label: 'Waste $', align: 'end', width: 'sm', sortable: true },
	{ key: 'share', label: 'Share', align: 'end', width: 'xs', hideBelow: 'md', sortable: true },
	{ key: 'basis', label: 'Basis', align: 'center', width: 'xs', sortable: true },
]

const COUNTERFACTUAL_COLUMNS: readonly TableColumn[] = [
	{ key: 'threadClass', label: 'Class', width: 'sm' },
	{ key: 'switch', label: 'Switch', width: 'xs' },
	{ key: 'gross', label: 'Gross', align: 'end', width: 'xs' },
	{ key: 'premium', label: 'Premium', align: 'end', width: 'xs' },
	{ key: 'net', label: 'Net', align: 'end', width: 'xs' },
	{ key: 'advice', label: 'Advice', width: 'sm' },
	{ key: 'basis', label: 'Basis', align: 'center', width: 'xs' },
]

const WORST_BREAK_COLUMNS: readonly TableColumn[] = [
	{ key: 'requestId', label: 'Request', width: 'auto', minWidth: 'sm', sortable: true },
	{ key: 'threadClass', label: 'Class', width: 'xs', hideBelow: 'sm', sortable: true },
	{ key: 'cause', label: 'Cause', width: 'sm', sortable: true },
	{ key: 'kind', label: 'Kind', width: 'xs', hideBelow: 'md', sortable: true },
	{ key: 'gap', label: 'Gap', align: 'end', width: 'xs', hideBelow: 'sm', sortable: true },
	{ key: 'rewrite', label: 'Rewrite', align: 'end', width: 'sm', hideBelow: 'md', sortable: true },
	{ key: 'wasteUsd', label: 'Waste $', align: 'end', width: 'sm', sortable: true },
	{ key: 'basis', label: 'Basis', align: 'center', width: 'xs', sortable: true },
]

const TOOL_GROUP_OPTIONS: readonly { readonly value: ToolsGroupBy; readonly label: string }[] = [
	{ value: 'tool', label: 'By tool' },
	{ value: 'program', label: 'By Bash program' },
	{ value: 'mcp', label: 'By MCP server' },
]

const TOOL_GROUP_COLUMNS: readonly TableColumn[] = [
	{ key: 'key', label: 'Name', width: 'auto', minWidth: 'sm', sortable: true },
	{ key: 'calls', label: 'Calls', align: 'end', width: 'xs', sortable: true },
	{ key: 'ownP50', label: 'Own p50', align: 'end', width: 'xs', hideBelow: 'sm', sortable: true },
	{ key: 'ownP90', label: 'Own p90', align: 'end', width: 'xs', hideBelow: 'md', sortable: true },
	{ key: 'carried', label: 'Carried', align: 'end', width: 'sm', hideBelow: 'sm', sortable: true },
	{ key: 'amplification', label: 'Amp', align: 'end', width: 'xs', sortable: true },
	{ key: 'callCostUsd', label: 'Call $', align: 'end', width: 'xs', hideBelow: 'md', sortable: true },
	{ key: 'carryCostUsd', label: 'Carry $', align: 'end', width: 'sm', sortable: true },
	{ key: 'basis', label: 'Basis', align: 'center', width: 'xs', sortable: true },
]

const TOP_RESULT_COLUMNS: readonly TableColumn[] = [
	{ key: 'tool', label: 'Tool', width: 'auto', minWidth: 'sm', sortable: true },
	{ key: 'program', label: 'Key', width: 'sm', hideBelow: 'sm', sortable: true },
	{ key: 'ownTokens', label: 'Own', align: 'end', width: 'xs', sortable: true },
	{ key: 'carriedTokens', label: 'Carried', align: 'end', width: 'sm', hideBelow: 'sm', sortable: true },
	{ key: 'amplification', label: 'Amp', align: 'end', width: 'xs', sortable: true },
	{ key: 'carryCostUsd', label: 'Carry $', align: 'end', width: 'sm', sortable: true },
	{ key: 'basis', label: 'Basis', align: 'center', width: 'xs', sortable: true },
]

type SkillsFilter = 'all' | 'unused'

const SKILLS_FILTER_OPTIONS: readonly { readonly value: SkillsFilter; readonly label: string }[] = [
	{ value: 'all', label: 'All skills' },
	{ value: 'unused', label: 'Unused only (0 invocations)' },
]

const SKILL_COLUMNS: readonly TableColumn[] = [
	{ key: 'name', label: 'Skill', width: 'auto', minWidth: 'sm', sortable: true },
	{ key: 'threads', label: 'Threads (M/S)', align: 'end', width: 'sm', sortable: true },
	{ key: 'invocations', label: 'Invocations', align: 'end', width: 'xs', sortable: true },
	{ key: 'status', label: 'Status', width: 'xs', hideBelow: 'md', sortable: true },
	{ key: 'workCostUsd', label: 'Work $', align: 'end', width: 'xs', hideBelow: 'sm', sortable: true },
	{
		key: 'bodyCarryCostUsd',
		label: 'Body carry $',
		align: 'end',
		width: 'sm',
		hideBelow: 'md',
		sortable: true,
	},
	{ key: 'taxCostUsd', label: 'Tax $', align: 'end', width: 'sm', sortable: true },
	{ key: 'basis', label: 'Basis', align: 'center', width: 'xs', sortable: true },
]

const activeTab = atom<ViewName>('ledger.activeTab', 'waste')
const wasteState = atom<ViewLoadState<WasteView>>('ledger.waste.state', { kind: 'loading' })
const summaryState = atom<ViewLoadState<SummaryView>>('ledger.summary.state', { kind: 'loading' })
const cacheState = atom<ViewLoadState<CacheView>>('ledger.cache.state', { kind: 'loading' })
const toolsState = atom<ViewLoadState<ToolsView>>('ledger.tools.state', { kind: 'loading' })
const skillsState = atom<ViewLoadState<SkillsView>>('ledger.skills.state', { kind: 'loading' })
const toolsGroupBy = atom<ToolsGroupBy>('ledger.tools.by', 'tool')
const skillsFilter = atom<SkillsFilter>('ledger.skills.filter', 'all')
const wasteSort = atom<TableSort>('ledger.waste.sort', {
	column: 'netPerWeekUsd',
	direction: 'desc',
})
const modelSort = atom<TableSort>('ledger.summary.sort', {
	column: 'costUsd',
	direction: 'desc',
})
const causeSort = atom<TableSort>('ledger.cache.causeSort', {
	column: 'wasteUsd',
	direction: 'desc',
})
const worstBreakSort = atom<TableSort>('ledger.cache.worstSort', {
	column: 'wasteUsd',
	direction: 'desc',
})
const toolsGroupSort = atom<TableSort>('ledger.tools.groupSort', {
	column: 'carryCostUsd',
	direction: 'desc',
})
const toolsTopSort = atom<TableSort>('ledger.tools.topSort', {
	column: 'carryCostUsd',
	direction: 'desc',
})
const skillsTableSort = atom<TableSort>('ledger.skills.sort', {
	column: 'taxCostUsd',
	direction: 'desc',
})

const latestViewSeq: Record<ViewName, number> = {
	waste: 0,
	summary: 0,
	cache: 0,
	tools: 0,
	skills: 0,
}
let activeSignal: AbortSignal | undefined

function getErrorCode(error: unknown): string {
	if (typeof error === 'object' && error !== null && 'code' in error) {
		const code = (error as { code?: unknown }).code
		if (typeof code === 'string' && code.length > 0) {
			return code
		}
	}
	return 'action_failed'
}

function isViewName(value: string): value is ViewName {
	return (
		value === 'waste' ||
		value === 'summary' ||
		value === 'cache' ||
		value === 'tools' ||
		value === 'skills'
	)
}

function isToolsGroupBy(value: string): value is ToolsGroupBy {
	return value === 'tool' || value === 'program' || value === 'mcp'
}

function isSkillsFilter(value: string): value is SkillsFilter {
	return value === 'all' || value === 'unused'
}

async function fetchView(
	name: ViewName,
	signal?: AbortSignal,
	refresh = false,
	options?: { readonly by?: ToolsGroupBy; readonly unusedOnly?: boolean },
): Promise<void> {
	const seq = (latestViewSeq[name] += 1)
	const updateState = (
		next:
			| ViewLoadState<WasteView>
			| ViewLoadState<SummaryView>
			| ViewLoadState<CacheView>
			| ViewLoadState<ToolsView>
			| ViewLoadState<SkillsView>,
	) => {
		if (name === 'waste') {
			set(wasteState, next as ViewLoadState<WasteView>)
		} else if (name === 'summary') {
			set(summaryState, next as ViewLoadState<SummaryView>)
		} else if (name === 'cache') {
			set(cacheState, next as ViewLoadState<CacheView>)
		} else if (name === 'tools') {
			set(toolsState, next as ViewLoadState<ToolsView>)
		} else {
			set(skillsState, next as ViewLoadState<SkillsView>)
		}
	}

	const requestedBy: ToolsGroupBy | undefined =
		name === 'tools' ? (options?.by ?? read(toolsGroupBy)) : undefined
	const requestedUnusedOnly: boolean | undefined =
		name === 'skills' ? (options?.unusedOnly ?? read(skillsFilter) === 'unused') : undefined

	const input: ViewRequestInput =
		name === 'tools'
			? refresh
				? { name, by: requestedBy!, refresh: true }
				: { name, by: requestedBy! }
			: name === 'skills'
				? refresh
					? { name, unusedOnly: requestedUnusedOnly!, refresh: true }
					: { name, unusedOnly: requestedUnusedOnly! }
				: refresh
					? { name, refresh: true }
					: { name }

	const matchesRequestedView = (
		view: WasteView | SummaryView | CacheView | ToolsView | SkillsView,
	): boolean => {
		if (view.view !== name) return false
		if (view.view === 'tools' && requestedBy !== undefined && view.by !== requestedBy) {
			return false
		}
		if (
			view.view === 'skills' &&
			requestedUnusedOnly !== undefined &&
			view.unusedOnly !== requestedUnusedOnly
		) {
			return false
		}
		return true
	}

	try {
		const response = await plugin.request('view', input, signal ? { signal } : undefined)
		if (signal?.aborted || seq !== latestViewSeq[name]) return

		if (response.status === 'ready') {
			if (!matchesRequestedView(response.view)) {
				updateState({ kind: 'error', code: 'view_mismatch' })
				return
			}
			updateState({ kind: 'ready', data: response.view, staleErrorCode: null } as
				| ViewLoadState<WasteView>
				| ViewLoadState<SummaryView>
				| ViewLoadState<CacheView>
				| ViewLoadState<ToolsView>
				| ViewLoadState<SkillsView>)
		} else if (response.status === 'syncing') {
			if (response.view !== null && matchesRequestedView(response.view)) {
				updateState({ kind: 'ready', data: response.view, staleErrorCode: null } as
					| ViewLoadState<WasteView>
					| ViewLoadState<SummaryView>
					| ViewLoadState<CacheView>
					| ViewLoadState<ToolsView>
					| ViewLoadState<SkillsView>)
			} else {
				updateState({ kind: 'syncing' })
			}
		} else if (response.view !== null && matchesRequestedView(response.view)) {
			updateState({
				kind: 'ready',
				data: response.view,
				staleErrorCode: response.errorName,
			} as
				| ViewLoadState<WasteView>
				| ViewLoadState<SummaryView>
				| ViewLoadState<CacheView>
				| ViewLoadState<ToolsView>
				| ViewLoadState<SkillsView>)
		} else {
			updateState({ kind: 'error', code: response.errorName })
		}
	} catch (error) {
		if (signal?.aborted || seq !== latestViewSeq[name]) return
		updateState({ kind: 'error', code: getErrorCode(error) })
	}
}

function formatUsd(value: number | null): string {
	if (value === null) return 'unpriced'
	return `$${value.toFixed(2)}`
}

function formatUsdPerWeek(value: number | null): string {
	if (value === null) return 'n/a'
	return `$${value.toFixed(2)}/wk`
}

function sortWasteDrivers(
	rows: readonly WasteDriver[],
	sort: TableSort,
): readonly WasteDriver[] {
	const dir = sort.direction === 'asc' ? 1 : -1
	return rows.slice().sort((a, b) => {
		switch (sort.column) {
			case 'title':
				return a.title.localeCompare(b.title) * dir
			case 'sourceView':
				return a.sourceView.localeCompare(b.sourceView) * dir
			case 'evidence':
				return a.evidence.localeCompare(b.evidence) * dir
			case 'grossUsd':
				return (a.grossUsd - b.grossUsd) * dir
			case 'premiumUsd':
				return (a.premiumUsd - b.premiumUsd) * dir
			case 'netUsd':
				return (a.netUsd - b.netUsd) * dir
			case 'basis':
				return a.basis.localeCompare(b.basis) * dir
			case 'netPerWeekUsd':
			default: {
				const aVal = a.netPerWeekUsd ?? a.netUsd
				const bVal = b.netPerWeekUsd ?? b.netUsd
				if (aVal !== bVal) return (aVal - bVal) * dir
				if (a.netUsd !== b.netUsd) return (b.netUsd - a.netUsd)
				return a.id.localeCompare(b.id)
			}
		}
	})
}

function toWasteDriverTableRows(
	rows: readonly WasteDriver[],
	sort: TableSort,
): TableRow[] {
	return sortWasteDrivers(rows, sort).map((row) => ({
		key: row.id,
		cells: {
			title: row.title,
			sourceView: row.sourceView,
			evidence: row.evidence,
			grossUsd: formatUsd(row.grossUsd),
			premiumUsd: formatUsd(row.premiumUsd),
			netUsd: formatUsd(row.netUsd),
			netPerWeekUsd: formatUsdPerWeek(row.netPerWeekUsd),
			basis: row.basis,
		},
	}))
}

function buildWasteHeadlineItems(view: WasteView): readonly KeyValueItem[] {
	const t = view.totals
	const top = view.topDriver
	const spanLabel =
		view.spanDays !== null
			? `${view.spanDays.toFixed(1)}d${view.spanWeeks !== null ? ` (${view.spanWeeks.toFixed(2)} wk)` : ''}`
			: 'n/a'
	const sumNote = t.driversMayOverlap ? ' (non-additive)' : ''
	return [
		{
			label: 'Top driver net / week',
			value: top
				? `${formatUsdPerWeek(top.netPerWeekUsd)} (${top.sourceView} · ${t.driverCount} drivers)`
				: `n/a (0 drivers)`,
			tone: top ? 'warning' : 'success',
			code: true,
		},
		{
			label: `Driver net sum${sumNote}`,
			value: `${formatUsd(t.totalNetUsd)} (gross ${formatUsd(t.totalGrossUsd)} - premium ${formatUsd(t.totalPremiumUsd)})`,
			tone: BASIS_TONE[t.basis],
			code: true,
		},
		{
			label: 'Spend in range',
			value: `${formatUsd(t.totalApiEquivalentUsd)} (${t.requestsInRange} reqs · ${t.threadsInRange} threads)`,
			tone: BASIS_TONE[t.totalApiEquivalentBasis],
			code: true,
		},
		{
			label: 'Range / Span',
			value: `${view.range.label} · ${spanLabel} · TTL switches: ${t.ttlSwitchesRecommended}`,
			code: true,
		},
	]
}

function formatSignedUsd(value: number): string {
	const sign = value < 0 ? '-' : value > 0 ? '+' : ''
	return `${sign}$${Math.abs(value).toFixed(2)}`
}

function formatPct(share: number | null): string {
	if (share === null) return 'n/a'
	return `${(share * 100).toFixed(1)}%`
}

function formatDurationMs(ms: number | null): string {
	if (ms === null) return 'n/a'
	const abs = Math.abs(ms)
	const sign = ms < 0 ? '-' : ''
	if (abs >= 3_600_000) return `${sign}${(abs / 3_600_000).toFixed(1)}h`
	if (abs >= 60_000) return `${sign}${(abs / 60_000).toFixed(1)}m`
	return `${sign}${(abs / 1_000).toFixed(0)}s`
}

function formatCompactTokens(value: number): string {
	if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
	if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
	return String(Math.round(value))
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)}MB`
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`
	return `${bytes}B`
}

function sortModelRows(
	rows: readonly SummaryModelRow[],
	sort: TableSort,
): readonly SummaryModelRow[] {
	const dir = sort.direction === 'asc' ? 1 : -1
	return rows.slice().sort((a, b) => {
		switch (sort.column) {
			case 'model':
				return a.model.localeCompare(b.model) * dir
			case 'requests':
				return (a.requests - b.requests) * dir
			case 'prompt':
				return (a.tokens.prompt - b.tokens.prompt) * dir
			case 'cacheRead':
				return (a.tokens.cacheRead - b.tokens.cacheRead) * dir
			case 'cacheWrite':
				return (
					(a.tokens.cacheWrite5m +
						a.tokens.cacheWrite1h -
						(b.tokens.cacheWrite5m + b.tokens.cacheWrite1h)) *
					dir
				)
			case 'output':
				return (a.tokens.output - b.tokens.output) * dir
			case 'tokenBasis':
				return a.tokens.basis.localeCompare(b.tokens.basis) * dir
			case 'basis':
				return a.costBasis.localeCompare(b.costBasis) * dir
			case 'costUsd':
			default: {
				const aVal = a.costUsd ?? -1
				const bVal = b.costUsd ?? -1
				if (aVal !== bVal) return (aVal - bVal) * dir
				if (a.requests !== b.requests) return (b.requests - a.requests) * dir
				return a.model.localeCompare(b.model)
			}
		}
	})
}

function toModelTableRows(rows: readonly SummaryModelRow[], sort: TableSort): TableRow[] {
	return sortModelRows(rows, sort).map((row) => ({
		key: row.model,
		cells: {
			model: row.model,
			requests: row.requests,
			prompt: formatCompactTokens(row.tokens.prompt),
			cacheRead: formatCompactTokens(row.tokens.cacheRead),
			cacheWrite: formatCompactTokens(row.tokens.cacheWrite5m + row.tokens.cacheWrite1h),
			output: formatCompactTokens(row.tokens.output),
			tokenBasis: row.tokens.basis,
			costUsd: formatUsd(row.costUsd),
			basis: row.costBasis,
		},
	}))
}

function sortCauseRows(rows: readonly CacheCauseRow[], sort: TableSort): readonly CacheCauseRow[] {
	const dir = sort.direction === 'asc' ? 1 : -1
	return rows.slice().sort((a, b) => {
		switch (sort.column) {
			case 'cause':
				return a.cause.localeCompare(b.cause) * dir
			case 'breaks':
				return (a.breaks - b.breaks) * dir
			case 'partial':
				return (a.partialBreaks - b.partialBreaks) * dir
			case 'rewrite':
				return (a.rewriteTokens - b.rewriteTokens) * dir
			case 'share':
				return ((a.wasteShare ?? -1) - (b.wasteShare ?? -1)) * dir
			case 'basis':
				return a.wasteBasis.localeCompare(b.wasteBasis) * dir
			case 'wasteUsd':
			default: {
				const aVal = a.wasteUsd ?? -1
				const bVal = b.wasteUsd ?? -1
				if (aVal !== bVal) return (aVal - bVal) * dir
				if (a.breaks !== b.breaks) return (b.breaks - a.breaks) * dir
				return a.cause.localeCompare(b.cause)
			}
		}
	})
}

function toCauseTableRows(rows: readonly CacheCauseRow[], sort: TableSort): TableRow[] {
	return sortCauseRows(rows, sort).map((row) => ({
		key: row.cause,
		cells: {
			cause: row.cause,
			breaks: row.breaks,
			partial: row.partialBreaks,
			rewrite: formatCompactTokens(row.rewriteTokens),
			wasteUsd: formatUsd(row.wasteUsd),
			share: formatPct(row.wasteShare),
			basis: row.wasteBasis,
		},
	}))
}

function toCounterfactualTableRows(rows: readonly TtlCounterfactualRow[]): TableRow[] {
	return rows.map((row) => ({
		key: row.threadClass,
		cells: {
			threadClass: row.threadClass,
			switch: `${row.currentTier} -> ${row.candidateTier}`,
			gross: formatUsd(row.grossSavingUsd),
			premium: formatUsd(row.premiumUsd),
			net: formatSignedUsd(row.netSavingUsd),
			advice: row.incomplete
				? 'incomplete pricing'
				: row.recommendChange
					? `switch to ${row.candidateTier}`
					: `keep ${row.currentTier}`,
			basis: row.basis,
		},
	}))
}

function sortWorstBreaks(
	rows: readonly CacheBreakEvent[],
	sort: TableSort,
): readonly CacheBreakEvent[] {
	const dir = sort.direction === 'asc' ? 1 : -1
	return rows.slice().sort((a, b) => {
		switch (sort.column) {
			case 'requestId':
				return a.requestId.localeCompare(b.requestId) * dir
			case 'threadClass':
				return a.threadClass.localeCompare(b.threadClass) * dir
			case 'cause':
				return a.cause.localeCompare(b.cause) * dir
			case 'kind':
				return a.kind.localeCompare(b.kind) * dir
			case 'gap':
				return ((a.gapMs ?? -1) - (b.gapMs ?? -1)) * dir
			case 'rewrite':
				return (a.rewriteTokens - b.rewriteTokens) * dir
			case 'basis':
				return a.wasteBasis.localeCompare(b.wasteBasis) * dir
			case 'wasteUsd':
			default: {
				const aVal = a.wasteUsd ?? -1
				const bVal = b.wasteUsd ?? -1
				if (aVal !== bVal) return (aVal - bVal) * dir
				if (a.rewriteTokens !== b.rewriteTokens) return (b.rewriteTokens - a.rewriteTokens) * dir
				return a.requestId.localeCompare(b.requestId)
			}
		}
	})
}

function toWorstBreakRows(rows: readonly CacheBreakEvent[], sort: TableSort): TableRow[] {
	return sortWorstBreaks(rows, sort).map((row) => ({
		key: row.requestId,
		cells: {
			requestId: row.requestId,
			threadClass: row.threadClass,
			cause: row.confidence === 'low' ? `${row.cause} (low)` : row.cause,
			kind: row.kind,
			gap: formatDurationMs(row.gapMs),
			rewrite: formatCompactTokens(row.rewriteTokens),
			wasteUsd: formatUsd(row.wasteUsd),
			basis: row.wasteBasis,
		},
	}))
}

function buildSummaryHeadlineItems(summary: SummaryView): KeyValueItem[] {
	const t = summary.totals
	const snapshotLabel =
		summary.priceSnapshotIdsUsed.length > 0
			? summary.priceSnapshotIdsUsed.join(', ')
			: `none (latest available: ${summary.latestAvailableSnapshotId ?? 'none'})`

	return [
		{
			label: 'API-equivalent $ (Claude)',
			value: `${formatUsd(t.claudeFamilyCostUsd)} (${t.claudeFamilyCostBasis})`,
			tone: BASIS_TONE[t.claudeFamilyCostBasis],
			code: true,
		},
		{
			label: 'Requests',
			value: `${t.requests} (${t.claudeFamilyRequests} Claude, ${t.replays} replays · ${t.countsBasis})`,
			tone: BASIS_TONE[t.countsBasis],
			code: true,
		},
		{
			label: 'Prompt tokens',
			value: `${formatCompactTokens(t.tokens.prompt)} (read ${formatCompactTokens(t.tokens.cacheRead)}, write ${formatCompactTokens(t.tokens.cacheWrite5m + t.tokens.cacheWrite1h)} · ${t.tokens.basis})`,
			tone: BASIS_TONE[t.tokens.basis],
			code: true,
		},
		{
			label: 'Output tokens',
			value: `${formatCompactTokens(t.tokens.output)} (${t.tokens.basis})`,
			tone: BASIS_TONE[t.tokens.basis],
			code: true,
		},
		{
			label: 'Price snapshots used',
			value: snapshotLabel,
			code: true,
		},
	]
}

function buildCacheHeadlineItems(cache: CacheView): KeyValueItem[] {
	const t = cache.totals
	const w = cache.writeSplit
	const idle = cache.idleResume.totals

	return [
		{
			label: 'Cache breaks',
			value: `${t.breaks} (${t.partialBreaks} partial ${formatPct(t.partialCountShare)}, ${t.fullBreaks} full · ${t.countsBasis})`,
			tone: BASIS_TONE[t.countsBasis],
			code: true,
		},
		{
			label: 'Break waste $',
			value: `${formatUsd(t.wasteUsd)} (partial ${formatPct(t.partialWasteShare)} · ${t.wasteBasis})`,
			tone: BASIS_TONE[t.wasteBasis],
			code: true,
		},
		{
			label: 'Write split',
			value: `growth ${formatPct(w.growthShare)}, rewrite ${formatPct(w.rewriteShare)}, cold start ${formatPct(w.coldStartShare)} (${w.basis})`,
			tone: BASIS_TONE[w.basis],
			code: true,
		},
		{
			label: 'Idle main resumes (>1h)',
			value: `${idle.breaks} breaks across ${idle.threads} thread(s), ${formatUsd(idle.wasteUsd)} (${idle.wasteBasis})`,
			tone: BASIS_TONE[idle.wasteBasis],
			code: true,
		},
	]
}

function sortToolGroupRows(rows: readonly ToolGroupRow[], sort: TableSort): readonly ToolGroupRow[] {
	const dir = sort.direction === 'asc' ? 1 : -1
	return rows.slice().sort((a, b) => {
		switch (sort.column) {
			case 'key':
				return a.key.localeCompare(b.key) * dir
			case 'calls':
				return (a.calls - b.calls) * dir
			case 'ownP50':
				return (a.ownTokensP50 - b.ownTokensP50) * dir
			case 'ownP90':
				return (a.ownTokensP90 - b.ownTokensP90) * dir
			case 'carried':
				return (a.carriedTokens - b.carriedTokens) * dir
			case 'amplification':
				return (a.amplification - b.amplification) * dir
			case 'callCostUsd':
				return ((a.callCostUsd ?? -1) - (b.callCostUsd ?? -1)) * dir
			case 'basis':
				return a.basis.localeCompare(b.basis) * dir
			case 'carryCostUsd':
			default: {
				const aVal = a.carryCostUsd ?? -1
				const bVal = b.carryCostUsd ?? -1
				if (aVal !== bVal) return (aVal - bVal) * dir
				if (a.carriedTokens !== b.carriedTokens) return (b.carriedTokens - a.carriedTokens) * dir
				return a.key.localeCompare(b.key)
			}
		}
	})
}

function toToolGroupTableRows(rows: readonly ToolGroupRow[], sort: TableSort): TableRow[] {
	return sortToolGroupRows(rows, sort).map((row) => ({
		key: row.key,
		cells: {
			key: row.key,
			calls: row.calls,
			ownP50: formatCompactTokens(row.ownTokensP50),
			ownP90: formatCompactTokens(row.ownTokensP90),
			carried: formatCompactTokens(row.carriedTokens),
			amplification: `${row.amplification.toFixed(1)}x`,
			callCostUsd: formatUsd(row.callCostUsd),
			carryCostUsd: formatUsd(row.carryCostUsd),
			basis: row.basis,
		},
	}))
}

function sortTopToolResults(
	rows: readonly TopToolResultRow[],
	sort: TableSort,
): readonly TopToolResultRow[] {
	const dir = sort.direction === 'asc' ? 1 : -1
	return rows.slice().sort((a, b) => {
		switch (sort.column) {
			case 'tool':
				return a.tool.localeCompare(b.tool) * dir
			case 'program':
				return (a.program ?? '').localeCompare(b.program ?? '') * dir
			case 'ownTokens':
				return (a.ownTokens - b.ownTokens) * dir
			case 'carriedTokens':
				return (a.carriedTokens - b.carriedTokens) * dir
			case 'amplification':
				return (a.amplification - b.amplification) * dir
			case 'basis':
				return a.basis.localeCompare(b.basis) * dir
			case 'carryCostUsd':
			default: {
				const aVal = a.carryCostUsd ?? -1
				const bVal = b.carryCostUsd ?? -1
				if (aVal !== bVal) return (aVal - bVal) * dir
				if (a.carriedTokens !== b.carriedTokens) return (b.carriedTokens - a.carriedTokens) * dir
				return a.id.localeCompare(b.id)
			}
		}
	})
}

function toTopResultTableRows(rows: readonly TopToolResultRow[], sort: TableSort): TableRow[] {
	return sortTopToolResults(rows, sort).map((row) => ({
		key: row.id,
		cells: {
			tool: row.persisted ? `${row.tool} (persisted)` : row.tool,
			program: row.program ?? '-',
			ownTokens: formatCompactTokens(row.ownTokens),
			carriedTokens: formatCompactTokens(row.carriedTokens),
			amplification: `${row.amplification.toFixed(1)}x`,
			carryCostUsd: formatUsd(row.carryCostUsd),
			basis: row.basis,
		},
	}))
}

function buildToolsHeadlineItems(tools: ToolsView): KeyValueItem[] {
	const t = tools.totals
	return [
		{
			label: 'Tool context share',
			value: `${formatPct(t.toolContextShare)} (${formatCompactTokens(t.carriedTokens)} carried · ${t.amplification.toFixed(1)}x amp)`,
			tone: BASIS_TONE[t.carryCostBasis],
			code: true,
		},
		{
			label: 'Bash results',
			value: `${t.bashCalls} calls · ${formatPct(t.bashContextShare)} context · ${t.bashAmplification.toFixed(1)}x amp · ${formatUsd(t.bashCarryCostUsd)} (${t.bashCarryBasis})`,
			tone: BASIS_TONE[t.bashCarryBasis],
			code: true,
		},
		{
			label: 'Tool carry / call $',
			value: `carry ${formatUsd(t.carryCostUsd)} (${t.carryCostBasis}) · call ${formatUsd(t.callCostUsd)} (${t.callCostBasis})`,
			tone: BASIS_TONE[t.carryCostBasis],
			code: true,
		},
		{
			label: 'Persisted outputs',
			value: `${tools.persisted.count} previews (${formatBytes(tools.persisted.fullBytes)} full on disk · ${formatUsd(tools.persisted.carryCostUsd)})`,
			tone: BASIS_TONE[tools.persisted.basis],
			code: true,
		},
	]
}

function skillStatusLabel(row: SkillRow): string {
	if (row.deadWeight) return 'dead weight'
	if (row.invocations === 0) return 'unused'
	return 'active'
}

function sortSkillRows(rows: readonly SkillRow[], sort: TableSort): readonly SkillRow[] {
	const dir = sort.direction === 'asc' ? 1 : -1
	return rows.slice().sort((a, b) => {
		switch (sort.column) {
			case 'name':
				return a.name.localeCompare(b.name) * dir
			case 'threads':
				return (a.listedThreads - b.listedThreads) * dir
			case 'invocations':
				return (a.invocations - b.invocations) * dir
			case 'status':
				return skillStatusLabel(a).localeCompare(skillStatusLabel(b)) * dir
			case 'workCostUsd':
				return ((a.workCostUsd ?? -1) - (b.workCostUsd ?? -1)) * dir
			case 'bodyCarryCostUsd':
				return ((a.bodyCarryCostUsd ?? -1) - (b.bodyCarryCostUsd ?? -1)) * dir
			case 'basis':
				return a.basis.localeCompare(b.basis) * dir
			case 'taxCostUsd':
			default: {
				const aVal = a.taxCostUsd ?? -1
				const bVal = b.taxCostUsd ?? -1
				if (aVal !== bVal) return (aVal - bVal) * dir
				if (a.listedThreads !== b.listedThreads) return (b.listedThreads - a.listedThreads) * dir
				return a.name.localeCompare(b.name)
			}
		}
	})
}

function toSkillTableRows(rows: readonly SkillRow[], sort: TableSort): TableRow[] {
	return sortSkillRows(rows, sort).map((row) => ({
		key: row.name,
		cells: {
			name: row.name,
			threads: `${row.mainThreads} / ${row.subagentThreads}`,
			invocations: row.invocations,
			status: skillStatusLabel(row),
			workCostUsd: formatUsd(row.workCostUsd),
			bodyCarryCostUsd: formatUsd(row.bodyCarryCostUsd),
			taxCostUsd: formatUsd(row.taxCostUsd),
			basis: row.basis,
		},
	}))
}

function buildSkillsHeadlineItems(skills: SkillsView): KeyValueItem[] {
	const t = skills.totals
	return [
		{
			label: 'Skill catalog context',
			value: `${formatPct(t.catalogContextShare)} of context (${formatCompactTokens(t.catalogCarriedTokens)} · main ${formatPct(t.catalogMainShare)}, subagent ${formatPct(t.catalogSubagentShare)})`,
			tone: BASIS_TONE[t.catalogCarryBasis],
			code: true,
		},
		{
			label: 'Unused Skill Context Tax',
			value: `${formatUsd(t.taxCostUsd)} (main ${formatUsd(t.mainTaxCostUsd)}, subagent ${formatUsd(t.subagentTaxCostUsd)} · ${t.taxBasis})`,
			tone: BASIS_TONE[t.taxBasis],
			code: true,
		},
		{
			label: 'Dead weight (>=20 threads, 0 use)',
			value: `${t.deadWeightSkills} skills · ${formatUsd(t.deadWeightTaxCostUsd)} (${t.deadWeightTaxBasis})`,
			tone: BASIS_TONE[t.deadWeightTaxBasis],
			code: true,
		},
		{
			label: 'Work / Body carry $',
			value: `work ${formatUsd(t.workCostUsd)} (${t.workRequests} reqs · ${t.workBasis}) · body ${formatUsd(t.bodyCarryCostUsd)} (${t.bodyCarryBasis})`,
			tone: BASIS_TONE[t.workBasis],
			code: true,
		},
	]
}

export function setup(ctx: PanelContext): () => void {
	activeSignal = ctx.signal
	set(activeTab, 'waste')
	set(toolsGroupBy, 'tool')
	set(skillsFilter, 'all')
	set(wasteState, { kind: 'loading' })
	set(summaryState, { kind: 'loading' })
	set(cacheState, { kind: 'loading' })
	set(toolsState, { kind: 'loading' })
	set(skillsState, { kind: 'loading' })
	const sub = plugin.on('ledger.changed', () => {
		const tab = read(activeTab)
		void fetchView(tab, ctx.signal, false, {
			by: tab === 'tools' ? read(toolsGroupBy) : undefined,
			unusedOnly: tab === 'skills' ? read(skillsFilter) === 'unused' : undefined,
		})
	})
	ctx.subscriptions.push(sub)
	void fetchView('waste', ctx.signal)
	return () => {
		if (activeSignal === ctx.signal) {
			activeSignal = undefined
		}
	}
}

function renderWasteTab(state: ViewLoadState<WasteView>, sort: TableSort) {
	if (state.kind === 'loading' || state.kind === 'syncing') {
		return (
			<Spinner
				label={
					state.kind === 'syncing'
						? 'Scanning local transcripts in background'
						: 'Loading top waste drivers'
				}
			/>
		)
	}

	if (state.kind === 'error') {
		return (
			<Stack gap="sm">
				<Callout tone="danger" title="Failed to load top waste drivers">
					<Text>Worker request failed with code: {state.code}.</Text>
				</Callout>
				<Row>
					<Button
						variant="outline"
						icon="refresh"
						onPress={() => void fetchView('waste', activeSignal, true)}
					>
						Retry
					</Button>
				</Row>
			</Stack>
		)
	}

	const { data: waste, staleErrorCode } = state
	const { totals, topDriver } = waste

	return (
		<Stack gap="md">
			<Row gap="xs" align="center" wrap={true}>
				<Badge tone={BASIS_TONE[totals.basis]}>net: {totals.basis}</Badge>
				<Badge tone={BASIS_TONE[totals.totalApiEquivalentBasis]}>
					spend: {totals.totalApiEquivalentBasis}
				</Badge>
				<Badge tone="neutral">range: {waste.range.label}</Badge>
			</Row>

			{staleErrorCode !== null && (
				<Callout tone="warning" title="Showing last synced waste analysis">
					<Text>
						Latest background refresh failed ({staleErrorCode}). Press Refresh to retry.
					</Text>
				</Callout>
			)}

			{totals.requestsInRange === 0 ? (
				<EmptyState
					title="No Claude requests found"
					description="Run a Claude session or widen the time range to surface top waste drivers."
					icon="flag"
				/>
			) : (
				<Stack gap="md">
					{topDriver !== null ? (
						<Callout tone="warning" title={topDriver.title} icon="lightbulb">
							<Stack gap="xs">
								<Text>{topDriver.action}</Text>
								<Row gap="xs" align="center" wrap={true}>
									<Text size="sm" muted={true}>
										Net/wk {formatUsdPerWeek(topDriver.netPerWeekUsd)} · Gross{' '}
										{formatUsd(topDriver.grossUsd)} · Premium {formatUsd(topDriver.premiumUsd)} ·
										Net {formatSignedUsd(topDriver.netUsd)}
									</Text>
									<Badge tone={BASIS_TONE[topDriver.basis]}>{topDriver.basis}</Badge>
								</Row>
							</Stack>
						</Callout>
					) : (
						<Callout tone="success" title="No actionable waste drivers detected" icon="check">
							<Text>
								No cache, tool, or skill recommendation has positive net savings in this range.
							</Text>
						</Callout>
					)}

					<KeyValue label="Top waste summary" items={buildWasteHeadlineItems(waste)} />

					{waste.drivers.length > 0 && (
						<Row gap="sm" wrap={true} align="center">
							{waste.drivers.map((driver) => (
								<Row key={driver.id} gap="xs" align="center">
									<Text size="sm" weight="medium">
										{driver.sourceView}: {formatUsdPerWeek(driver.netPerWeekUsd)}
									</Text>
									<Badge tone={BASIS_TONE[driver.basis]}>{driver.basis}</Badge>
								</Row>
							))}
						</Row>
					)}

					<Table
						label="Ranked waste drivers"
						columns={WASTE_DRIVER_COLUMNS}
						rows={toWasteDriverTableRows(waste.drivers, sort)}
						sort={sort}
						onSortChange={(next) => set(wasteSort, next)}
						emptyText="No actionable waste drivers detected in this range."
					/>
				</Stack>
			)}
		</Stack>
	)
}

function renderSummaryTab(
	state: ViewLoadState<SummaryView>,
	sort: TableSort,
) {
	if (state.kind === 'loading' || state.kind === 'syncing') {
		return (
			<Spinner
				label={
					state.kind === 'syncing'
						? 'Scanning local transcripts in background'
						: 'Loading ledger summary'
				}
			/>
		)
	}

	if (state.kind === 'error') {
		return (
			<Stack gap="sm">
				<Callout tone="danger" title="Failed to load summary">
					<Text>Worker request failed with code: {state.code}.</Text>
				</Callout>
				<Row>
					<Button
						variant="outline"
						icon="refresh"
						onPress={() => void fetchView('summary', activeSignal, true)}
					>
						Retry
					</Button>
				</Row>
			</Stack>
		)
	}

	const { data: summary, staleErrorCode } = state
	const { totals } = summary

	return (
		<Stack gap="md">
			<Row gap="xs" align="center" wrap={true}>
				<Badge tone={BASIS_TONE[totals.costBasis]}>cost: {totals.costBasis}</Badge>
				<Badge tone={BASIS_TONE[totals.tokens.basis]}>tokens: {totals.tokens.basis}</Badge>
			</Row>

			{staleErrorCode !== null && (
				<Callout tone="warning" title="Showing last synced summary">
					<Text>
						Latest background refresh failed ({staleErrorCode}). Press Refresh to retry.
					</Text>
				</Callout>
			)}

			{totals.requests === 0 ? (
				<EmptyState
					title="No Claude requests found"
					description="Run a Claude session or check your local transcript directory."
					icon="gauge"
				/>
			) : (
				<Stack gap="md">
					<KeyValue label="Totals" items={buildSummaryHeadlineItems(summary)} />

					<Row gap="sm" wrap={true} align="center">
						{summary.byThreadClass.map((cls) => (
							<Row key={cls.threadClass} gap="xs" align="center">
								<Text size="sm" weight="medium">
									{cls.threadClass}: {formatUsd(cls.costUsd)} ({cls.requests})
								</Text>
								<Badge tone={BASIS_TONE[cls.costBasis]}>{cls.costBasis}</Badge>
							</Row>
						))}
					</Row>

					{(totals.unpricedRequests > 0 || totals.derivedPriceRequests > 0) && (
						<Callout tone="warning" title="Pricing coverage notes">
							<Text>
								{[
									totals.unpricedRequests > 0
										? `${totals.unpricedRequests} unpriced requests (omitted from subtotal, shown as unpriced)`
										: null,
									totals.derivedPriceRequests > 0
										? `${totals.derivedPriceRequests} requests using derived cache prices`
										: null,
								]
									.filter((part): part is string => part !== null)
									.join(' · ')}
							</Text>
						</Callout>
					)}

					<Table
						label="Spend by model"
						columns={MODEL_COLUMNS}
						rows={toModelTableRows(summary.byModel, sort)}
						sort={sort}
						onSortChange={(next) => set(modelSort, next)}
						emptyText="No model usage recorded."
					/>
				</Stack>
			)}
		</Stack>
	)
}

function renderCacheTab(
	state: ViewLoadState<CacheView>,
	causeTableSort: TableSort,
	worstTableSort: TableSort,
) {
	if (state.kind === 'loading' || state.kind === 'syncing') {
		return (
			<Spinner
				label={
					state.kind === 'syncing'
						? 'Scanning local transcripts in background'
						: 'Loading cache break autopsy'
				}
			/>
		)
	}

	if (state.kind === 'error') {
		return (
			<Stack gap="sm">
				<Callout tone="danger" title="Failed to load cache breaks">
					<Text>Worker request failed with code: {state.code}.</Text>
				</Callout>
				<Row>
					<Button
						variant="outline"
						icon="refresh"
						onPress={() => void fetchView('cache', activeSignal, true)}
					>
						Retry
					</Button>
				</Row>
			</Stack>
		)
	}

	const { data: cache, staleErrorCode } = state
	const { totals, recommendation } = cache

	return (
		<Stack gap="md">
			<Row gap="xs" align="center" wrap={true}>
				<Badge tone={BASIS_TONE[totals.wasteBasis]}>waste: {totals.wasteBasis}</Badge>
				<Badge tone={BASIS_TONE[cache.writeSplit.basis]}>
					write split: {cache.writeSplit.basis}
				</Badge>
				<Badge tone={BASIS_TONE[recommendation.basis]}>
					recommendation: {recommendation.basis}
				</Badge>
			</Row>

			{staleErrorCode !== null && (
				<Callout tone="warning" title="Showing last synced cache analysis">
					<Text>
						Latest background refresh failed ({staleErrorCode}). Press Refresh to retry.
					</Text>
				</Callout>
			)}

			{totals.pairs === 0 && cache.writeSplit.totalWriteTokens === 0 ? (
				<EmptyState
					title="No cache activity found"
					description="Run a multi-turn Claude session to measure prompt cache breaks."
					icon="zap"
				/>
			) : (
				<Stack gap="md">
					<Callout
						tone={recommendation.kind === 'keep_defaults' ? 'success' : 'warning'}
						title={recommendation.title}
						icon="lightbulb"
					>
						<Stack gap="xs">
							<Text>{recommendation.action}</Text>
							<Row gap="xs" align="center" wrap={true}>
								<Text size="sm" muted={true}>
									Gross {formatUsd(recommendation.grossUsd)} · Premium{' '}
									{formatUsd(recommendation.premiumUsd)} · Net {formatSignedUsd(recommendation.netUsd)}
								</Text>
								<Badge tone={BASIS_TONE[recommendation.basis]}>{recommendation.basis}</Badge>
							</Row>
						</Stack>
					</Callout>

					<KeyValue label="Cache summary" items={buildCacheHeadlineItems(cache)} />

					<Row gap="sm" wrap={true} align="center">
						{cache.byThreadClass.map((cls) => (
							<Row key={cls.threadClass} gap="xs" align="center">
								<Text size="sm" weight="medium">
									{cls.threadClass}: {cls.breaks} breaks ({formatUsd(cls.wasteUsd)})
								</Text>
								<Badge tone={BASIS_TONE[cls.wasteBasis]}>{cls.wasteBasis}</Badge>
							</Row>
						))}
					</Row>

					<Table
						label="Cache breaks by cause"
						columns={CAUSE_COLUMNS}
						rows={toCauseTableRows(cache.byCause, causeTableSort)}
						sort={causeTableSort}
						onSortChange={(next) => set(causeSort, next)}
						emptyText="No cache breaks recorded."
					/>

					<Table
						label="TTL counterfactual"
						columns={COUNTERFACTUAL_COLUMNS}
						rows={toCounterfactualTableRows(cache.ttlCounterfactual)}
						emptyText="No TTL counterfactual data."
					/>

					<Table
						label="Worst cache breaks"
						columns={WORST_BREAK_COLUMNS}
						rows={toWorstBreakRows(cache.worstBreaks, worstTableSort)}
						sort={worstTableSort}
						onSortChange={(next) => set(worstBreakSort, next)}
						emptyText="No cache breaks recorded."
					/>
				</Stack>
			)}
		</Stack>
	)
}

function renderToolsTab(
	state: ViewLoadState<ToolsView>,
	currentBy: ToolsGroupBy,
	groupSort: TableSort,
	topSort: TableSort,
) {
	const handleByChange = (next: string) => {
		if (!isToolsGroupBy(next)) return
		const prev = read(toolsGroupBy)
		set(toolsGroupBy, next)
		if (next !== prev || (state.kind === 'ready' && state.data.by !== next)) {
			// Clear mismatched rows while the new grouping loads so rows never render under the wrong heading.
			set(toolsState, { kind: 'loading' })
		}
		void fetchView('tools', activeSignal, false, { by: next })
	}

	if (
		state.kind === 'loading' ||
		state.kind === 'syncing' ||
		(state.kind === 'ready' && state.data.by !== currentBy)
	) {
		return (
			<Spinner
				label={
					state.kind === 'syncing'
						? 'Scanning local transcripts in background'
						: 'Loading context amplification'
				}
			/>
		)
	}

	if (state.kind === 'error') {
		return (
			<Stack gap="sm">
				<Callout tone="danger" title="Failed to load context amplification">
					<Text>Worker request failed with code: {state.code}.</Text>
				</Callout>
				<Row>
					<Button
						variant="outline"
						icon="refresh"
						onPress={() => void fetchView('tools', activeSignal, true, { by: currentBy })}
					>
						Retry
					</Button>
				</Row>
			</Stack>
		)
	}

	const { data: tools, staleErrorCode } = state
	const { totals, recommendation } = tools
	const groupTableLabel =
		currentBy === 'program'
			? 'Amplification by Bash program'
			: currentBy === 'mcp'
				? 'Amplification by MCP server'
				: 'Amplification by tool'

	return (
		<Stack gap="md">
			<Row justify="between" align="center" wrap={true} gap="sm">
				<Row gap="xs" align="center" wrap={true}>
					<Badge tone={BASIS_TONE[totals.carryCostBasis]}>carry: {totals.carryCostBasis}</Badge>
					<Badge tone={BASIS_TONE[totals.callCostBasis]}>call: {totals.callCostBasis}</Badge>
					<Badge tone={BASIS_TONE[recommendation.basis]}>
						recommendation: {recommendation.basis}
					</Badge>
				</Row>
				<Select
					label="Group by"
					value={currentBy}
					options={TOOL_GROUP_OPTIONS}
					onChange={handleByChange}
				/>
			</Row>

			{staleErrorCode !== null && (
				<Callout tone="warning" title="Showing last synced tool analysis">
					<Text>
						Latest background refresh failed ({staleErrorCode}). Press Refresh to retry.
					</Text>
				</Callout>
			)}

			{totals.calls === 0 ? (
				<EmptyState
					title="No tool results found"
					description="Run a Claude session with tool calls to measure context amplification."
					icon="layers"
				/>
			) : (
				<Stack gap="md">
					<Callout
						tone={recommendation.kind === 'none' ? 'success' : 'warning'}
						title={recommendation.title}
						icon="lightbulb"
					>
						<Stack gap="xs">
							<Text>{recommendation.action}</Text>
							<Row gap="xs" align="center" wrap={true}>
								<Text size="sm" muted={true}>
									Affected calls: {recommendation.affectedCalls} · Carry{' '}
									{formatUsd(recommendation.netUsd)}
								</Text>
								<Badge tone={BASIS_TONE[recommendation.basis]}>{recommendation.basis}</Badge>
							</Row>
						</Stack>
					</Callout>

					<KeyValue label="Context amplification summary" items={buildToolsHeadlineItems(tools)} />

					<Table
						label={groupTableLabel}
						columns={TOOL_GROUP_COLUMNS}
						rows={toToolGroupTableRows(tools.rows, groupSort)}
						sort={groupSort}
						onSortChange={(next) => set(toolsGroupSort, next)}
						emptyText="No tool results matched this grouping."
					/>

					<Table
						label="Top tool results by carry $"
						columns={TOP_RESULT_COLUMNS}
						rows={toTopResultTableRows(tools.topResults, topSort)}
						sort={topSort}
						onSortChange={(next) => set(toolsTopSort, next)}
						emptyText="No tool results recorded."
					/>
				</Stack>
			)}
		</Stack>
	)
}

function renderSkillsTab(
	state: ViewLoadState<SkillsView>,
	currentFilter: SkillsFilter,
	sort: TableSort,
) {
	const wantsUnusedOnly = currentFilter === 'unused'
	const handleFilterChange = (next: string) => {
		if (!isSkillsFilter(next)) return
		const prev = read(skillsFilter)
		const nextUnusedOnly = next === 'unused'
		set(skillsFilter, next)
		if (next !== prev || (state.kind === 'ready' && state.data.unusedOnly !== nextUnusedOnly)) {
			set(skillsState, { kind: 'loading' })
		}
		void fetchView('skills', activeSignal, false, { unusedOnly: nextUnusedOnly })
	}

	if (
		state.kind === 'loading' ||
		state.kind === 'syncing' ||
		(state.kind === 'ready' && state.data.unusedOnly !== wantsUnusedOnly)
	) {
		return (
			<Spinner
				label={
					state.kind === 'syncing'
						? 'Scanning local transcripts in background'
						: 'Loading skill ROI & dead weight'
				}
			/>
		)
	}

	if (state.kind === 'error') {
		return (
			<Stack gap="sm">
				<Callout tone="danger" title="Failed to load skill ROI">
					<Text>Worker request failed with code: {state.code}.</Text>
				</Callout>
				<Row>
					<Button
						variant="outline"
						icon="refresh"
						onPress={() =>
							void fetchView('skills', activeSignal, true, { unusedOnly: wantsUnusedOnly })
						}
					>
						Retry
					</Button>
				</Row>
			</Stack>
		)
	}

	const { data: skills, staleErrorCode } = state
	const { totals, recommendation } = skills
	const tableLabel = wantsUnusedOnly ? 'Unused skills (0 invocations)' : 'Skill ROI & dead weight'

	return (
		<Stack gap="md">
			<Row justify="between" align="center" wrap={true} gap="sm">
				<Row gap="xs" align="center" wrap={true}>
					<Badge tone={BASIS_TONE[totals.taxBasis]}>tax: {totals.taxBasis}</Badge>
					<Badge tone={BASIS_TONE[totals.bodyCarryBasis]}>body: {totals.bodyCarryBasis}</Badge>
					<Badge tone={BASIS_TONE[totals.workBasis]}>work: {totals.workBasis}</Badge>
					<Badge tone={BASIS_TONE[recommendation.basis]}>
						recommendation: {recommendation.basis}
					</Badge>
				</Row>
				<Select
					label="Show"
					value={currentFilter}
					options={SKILLS_FILTER_OPTIONS}
					onChange={handleFilterChange}
				/>
			</Row>

			{staleErrorCode !== null && (
				<Callout tone="warning" title="Showing last synced skill analysis">
					<Text>
						Latest background refresh failed ({staleErrorCode}). Press Refresh to retry.
					</Text>
				</Callout>
			)}

			{totals.totalSkills === 0 ? (
				<EmptyState
					title="No skill activity found"
					description="Run a Claude session with a skill listing or skill invocation to measure Skill ROI."
					icon="puzzle"
				/>
			) : (
				<Stack gap="md">
					<Callout
						tone={recommendation.kind === 'none' ? 'success' : 'warning'}
						title={recommendation.title}
						icon="lightbulb"
					>
						<Stack gap="xs">
							<Text>{recommendation.action}</Text>
							<Row gap="xs" align="center" wrap={true}>
								<Text size="sm" muted={true}>
									Dead weight: {recommendation.deadWeightSkills} · Unused tax{' '}
									{formatUsd(recommendation.netUsd)}
								</Text>
								<Badge tone={BASIS_TONE[recommendation.basis]}>{recommendation.basis}</Badge>
							</Row>
						</Stack>
					</Callout>

					<KeyValue label="Skill ROI summary" items={buildSkillsHeadlineItems(skills)} />

					{skills.totalRows > skills.rows.length && (
						<Text size="sm" muted={true}>
							Showing {skills.rows.length} of {skills.totalRows} skills (sorting applies to
							displayed rows).
						</Text>
					)}

					<Table
						label={tableLabel}
						columns={SKILL_COLUMNS}
						rows={toSkillTableRows(skills.rows, sort)}
						sort={sort}
						onSortChange={(next) => set(skillsTableSort, next)}
						emptyText={
							wantsUnusedOnly
								? 'No unused skills found in this range.'
								: 'No skills recorded.'
						}
					/>
				</Stack>
			)}
		</Stack>
	)
}

export default function LedgerPanel() {
	const tab = read(activeTab)
	const waste = read(wasteState)
	const summary = read(summaryState)
	const cache = read(cacheState)
	const tools = read(toolsState)
	const skills = read(skillsState)
	const currentBy = read(toolsGroupBy)
	const currentSkillsFilter = read(skillsFilter)
	const currentWasteSort = read(wasteSort)
	const currentModelSort = read(modelSort)
	const currentCauseSort = read(causeSort)
	const currentWorstSort = read(worstBreakSort)
	const currentToolsGroupSort = read(toolsGroupSort)
	const currentToolsTopSort = read(toolsTopSort)
	const currentSkillsSort = read(skillsTableSort)

	const activeState =
		tab === 'waste'
			? waste
			: tab === 'summary'
				? summary
				: tab === 'cache'
					? cache
					: tab === 'tools'
						? tools
						: skills
	const hasAnyReady =
		waste.kind === 'ready' ||
		summary.kind === 'ready' ||
		cache.kind === 'ready' ||
		tools.kind === 'ready' ||
		skills.kind === 'ready'

	const viewOptionsFor = (target: ViewName) => ({
		by: target === 'tools' ? currentBy : undefined,
		unusedOnly: target === 'skills' ? currentSkillsFilter === 'unused' : undefined,
	})

	if (!hasAnyReady && (activeState.kind === 'loading' || activeState.kind === 'syncing')) {
		return (
			<Stack gap="md">
				<Heading level={2}>Agent Ledger</Heading>
				<Spinner
					label={
						activeState.kind === 'syncing'
							? 'Scanning local transcripts in background'
							: tab === 'waste'
								? 'Loading top waste drivers'
								: tab === 'summary'
									? 'Loading ledger summary'
									: tab === 'cache'
										? 'Loading cache break autopsy'
										: tab === 'tools'
											? 'Loading context amplification'
											: 'Loading skill ROI & dead weight'
					}
				/>
			</Stack>
		)
	}

	if (!hasAnyReady && activeState.kind === 'error') {
		return (
			<Stack gap="md">
				<Heading level={2}>Agent Ledger</Heading>
				<Callout
					tone="danger"
					title={
						tab === 'waste'
							? 'Failed to load top waste drivers'
							: tab === 'summary'
								? 'Failed to load summary'
								: tab === 'cache'
									? 'Failed to load cache breaks'
									: tab === 'tools'
										? 'Failed to load context amplification'
										: 'Failed to load skill ROI'
					}
				>
					<Text>Worker request failed with code: {activeState.code}.</Text>
				</Callout>
				<Row>
					<Button
						variant="outline"
						icon="refresh"
						onPress={() => void fetchView(tab, activeSignal, true, viewOptionsFor(tab))}
					>
						Retry
					</Button>
				</Row>
			</Stack>
		)
	}

	const handleTabChange = (next: string) => {
		if (!isViewName(next)) return
		set(activeTab, next)
		void fetchView(next, activeSignal, false, viewOptionsFor(next))
	}

	return (
		<Stack gap="md">
			<Row justify="between" align="center">
				<Heading level={2}>Agent Ledger</Heading>
				<Button
					variant="ghost"
					size="sm"
					icon="refresh"
					onPress={() => void fetchView(tab, activeSignal, true, viewOptionsFor(tab))}
				>
					Refresh
				</Button>
			</Row>

			<Tabs label="Ledger views" value={tab} onChange={handleTabChange}>
				<Tab value="waste" label="Top Waste Drivers" icon="flag">
					{renderWasteTab(waste, currentWasteSort)}
				</Tab>
				<Tab value="summary" label="Summary" icon="bar-chart-3">
					{renderSummaryTab(summary, currentModelSort)}
				</Tab>
				<Tab value="cache" label="Cache Break Autopsy" icon="zap">
					{renderCacheTab(cache, currentCauseSort, currentWorstSort)}
				</Tab>
				<Tab value="tools" label="Context Amplification" icon="layers">
					{renderToolsTab(tools, currentBy, currentToolsGroupSort, currentToolsTopSort)}
				</Tab>
				<Tab value="skills" label="Skill ROI & Dead Weight" icon="puzzle">
					{renderSkillsTab(skills, currentSkillsFilter, currentSkillsSort)}
				</Tab>
			</Tabs>
		</Stack>
	)
}
