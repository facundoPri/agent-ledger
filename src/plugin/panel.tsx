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
import type { SummaryModelRow, SummaryView } from '../views.ts'
import type {} from './protocol.ts'

type PanelState =
	| { readonly kind: 'loading' }
	| { readonly kind: 'syncing' }
	| { readonly kind: 'ready'; readonly summary: SummaryView; readonly staleErrorCode: string | null }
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

const panelState = atom<PanelState>('ledger.summary.state', { kind: 'loading' })
const tableSort = atom<TableSort>('ledger.summary.sort', {
	column: 'costUsd',
	direction: 'desc',
})
let latestViewSeq = 0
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

async function fetchSummary(signal?: AbortSignal, refresh = false): Promise<void> {
	const seq = ++latestViewSeq
	try {
		const response = await plugin.request(
			'view',
			refresh ? { name: 'summary', refresh: true } : { name: 'summary' },
			signal ? { signal } : undefined,
		)
		if (signal?.aborted || seq !== latestViewSeq) return

		if (response.status === 'ready') {
			set(panelState, { kind: 'ready', summary: response.view, staleErrorCode: null })
		} else if (response.status === 'syncing') {
			if (response.view !== null) {
				set(panelState, { kind: 'ready', summary: response.view, staleErrorCode: null })
			} else {
				set(panelState, { kind: 'syncing' })
			}
		} else if (response.view !== null) {
			set(panelState, {
				kind: 'ready',
				summary: response.view,
				staleErrorCode: response.errorName,
			})
		} else {
			set(panelState, { kind: 'error', code: response.errorName })
		}
	} catch (error) {
		if (signal?.aborted || seq !== latestViewSeq) return
		set(panelState, { kind: 'error', code: getErrorCode(error) })
	}
}

function formatUsd(value: number | null): string {
	if (value === null) return 'unpriced'
	return `$${value.toFixed(2)}`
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

function toTableRows(rows: readonly SummaryModelRow[], sort: TableSort): TableRow[] {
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

function buildHeadlineItems(summary: SummaryView): KeyValueItem[] {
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

export function setup(ctx: PanelContext): () => void {
	activeSignal = ctx.signal
	set(panelState, { kind: 'loading' })
	const sub = plugin.on('ledger.changed', () => {
		void fetchSummary(ctx.signal)
	})
	ctx.subscriptions.push(sub)
	void fetchSummary(ctx.signal)
	return () => {
		if (activeSignal === ctx.signal) {
			activeSignal = undefined
		}
	}
}

export default function LedgerPanel() {
	const state = read(panelState)
	const sort = read(tableSort)

	if (state.kind === 'loading' || state.kind === 'syncing') {
		return (
			<Stack gap="md">
				<Heading level={2}>Agent Ledger</Heading>
				<Spinner
					label={
						state.kind === 'syncing'
							? 'Scanning local transcripts in background'
							: 'Loading ledger summary'
					}
				/>
			</Stack>
		)
	}

	if (state.kind === 'error') {
		return (
			<Stack gap="md">
				<Heading level={2}>Agent Ledger</Heading>
				<Callout tone="danger" title="Failed to load summary">
					<Text>Worker request failed with code: {state.code}.</Text>
				</Callout>
				<Row>
					<Button
						variant="outline"
						icon="refresh"
						onPress={() => void fetchSummary(activeSignal, true)}
					>
						Retry
					</Button>
				</Row>
			</Stack>
		)
	}

	const { summary, staleErrorCode } = state
	const { totals } = summary

	return (
		<Stack gap="md">
			<Row justify="between" align="center">
				<Row gap="sm" align="center">
					<Heading level={2}>Agent Ledger</Heading>
					<Badge tone={BASIS_TONE[totals.costBasis]}>cost: {totals.costBasis}</Badge>
					<Badge tone={BASIS_TONE[totals.tokens.basis]}>tokens: {totals.tokens.basis}</Badge>
				</Row>
				<Button
					variant="ghost"
					size="sm"
					icon="refresh"
					onPress={() => void fetchSummary(activeSignal, true)}
				>
					Refresh
				</Button>
			</Row>

			{staleErrorCode !== null && (
				<Callout tone="warning" title="Showing last synced summary">
					<Text>
						Latest background refresh failed ({staleErrorCode}). Press Refresh to retry.
					</Text>
				</Callout>
			)}

			<Tabs label="Ledger views" defaultValue="summary">
				<Tab value="summary" label="Summary" icon="bar-chart-3">
					{totals.requests === 0 ? (
						<EmptyState
							title="No Claude requests found"
							description="Run a Claude session or check your local transcript directory."
							icon="gauge"
						/>
					) : (
						<Stack gap="md">
							<KeyValue label="Totals" items={buildHeadlineItems(summary)} />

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
								rows={toTableRows(summary.byModel, sort)}
								sort={sort}
								onSortChange={(next) => set(tableSort, next)}
								emptyText="No model usage recorded."
							/>
						</Stack>
					)}
				</Tab>
			</Tabs>
		</Stack>
	)
}
