import {
	Badge,
	Button,
	Callout,
	EmptyState,
	Heading,
	KeyValue,
	Row,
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
import type { CacheView, SummaryModelRow, SummaryView } from '../views.ts'
import type { ViewName } from './protocol.ts'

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

const activeTab = atom<ViewName>('ledger.activeTab', 'summary')
const summaryState = atom<ViewLoadState<SummaryView>>('ledger.summary.state', { kind: 'loading' })
const cacheState = atom<ViewLoadState<CacheView>>('ledger.cache.state', { kind: 'loading' })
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

const latestViewSeq: Record<ViewName, number> = { summary: 0, cache: 0 }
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
	return value === 'summary' || value === 'cache'
}

async function fetchView(name: ViewName, signal?: AbortSignal, refresh = false): Promise<void> {
	const seq = (latestViewSeq[name] += 1)
	const updateState = (next: ViewLoadState<SummaryView> | ViewLoadState<CacheView>) => {
		if (name === 'summary') {
			set(summaryState, next as ViewLoadState<SummaryView>)
		} else {
			set(cacheState, next as ViewLoadState<CacheView>)
		}
	}

	try {
		const response = await plugin.request(
			'view',
			refresh ? { name, refresh: true } : { name },
			signal ? { signal } : undefined,
		)
		if (signal?.aborted || seq !== latestViewSeq[name]) return

		if (response.status === 'ready') {
			if (response.view.view !== name) {
				updateState({ kind: 'error', code: 'view_mismatch' })
				return
			}
			updateState({ kind: 'ready', data: response.view, staleErrorCode: null } as
				| ViewLoadState<SummaryView>
				| ViewLoadState<CacheView>)
		} else if (response.status === 'syncing') {
			if (response.view !== null && response.view.view === name) {
				updateState({ kind: 'ready', data: response.view, staleErrorCode: null } as
					| ViewLoadState<SummaryView>
					| ViewLoadState<CacheView>)
			} else {
				updateState({ kind: 'syncing' })
			}
		} else if (response.view !== null && response.view.view === name) {
			updateState({
				kind: 'ready',
				data: response.view,
				staleErrorCode: response.errorName,
			} as ViewLoadState<SummaryView> | ViewLoadState<CacheView>)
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
	return String(value)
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

export function setup(ctx: PanelContext): () => void {
	activeSignal = ctx.signal
	set(activeTab, 'summary')
	set(summaryState, { kind: 'loading' })
	set(cacheState, { kind: 'loading' })
	const sub = plugin.on('ledger.changed', () => {
		void fetchView(read(activeTab), ctx.signal)
	})
	ctx.subscriptions.push(sub)
	void fetchView('summary', ctx.signal)
	return () => {
		if (activeSignal === ctx.signal) {
			activeSignal = undefined
		}
	}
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

export default function LedgerPanel() {
	const tab = read(activeTab)
	const summary = read(summaryState)
	const cache = read(cacheState)
	const currentModelSort = read(modelSort)
	const currentCauseSort = read(causeSort)
	const currentWorstSort = read(worstBreakSort)

	const activeState = tab === 'summary' ? summary : cache
	const hasAnyReady = summary.kind === 'ready' || cache.kind === 'ready'

	if (!hasAnyReady && (activeState.kind === 'loading' || activeState.kind === 'syncing')) {
		return (
			<Stack gap="md">
				<Heading level={2}>Agent Ledger</Heading>
				<Spinner
					label={
						activeState.kind === 'syncing'
							? 'Scanning local transcripts in background'
							: tab === 'summary'
								? 'Loading ledger summary'
								: 'Loading cache break autopsy'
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
					title={tab === 'summary' ? 'Failed to load summary' : 'Failed to load cache breaks'}
				>
					<Text>Worker request failed with code: {activeState.code}.</Text>
				</Callout>
				<Row>
					<Button
						variant="outline"
						icon="refresh"
						onPress={() => void fetchView(tab, activeSignal, true)}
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
		void fetchView(next, activeSignal)
	}

	return (
		<Stack gap="md">
			<Row justify="between" align="center">
				<Heading level={2}>Agent Ledger</Heading>
				<Button
					variant="ghost"
					size="sm"
					icon="refresh"
					onPress={() => void fetchView(tab, activeSignal, true)}
				>
					Refresh
				</Button>
			</Row>

			<Tabs label="Ledger views" value={tab} onChange={handleTabChange}>
				<Tab value="summary" label="Summary" icon="bar-chart-3">
					{renderSummaryTab(summary, currentModelSort)}
				</Tab>
				<Tab value="cache" label="Cache Break Autopsy" icon="zap">
					{renderCacheTab(cache, currentCauseSort, currentWorstSort)}
				</Tab>
			</Tabs>
		</Stack>
	)
}
