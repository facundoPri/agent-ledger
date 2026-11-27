import type { ReactNode } from 'react'
import type { CacheBreakEvent, CacheCauseRow, TtlCounterfactualRow } from '../../../src/engine/breaks.ts'
import type { SkillRow } from '../../../src/engine/skills.ts'
import type { ToolGroupRow, ToolsGroupBy, TopToolResultRow } from '../../../src/engine/tools.ts'
import type { WasteDriver } from '../../../src/engine/waste.ts'
import type { WorkRow } from '../../../src/engine/work.ts'
import type { LedgerView } from '../../../src/plugin/protocol.ts'
import type { CacheView, SkillsView, SummaryModelRow, SummaryView, ToolsView, WasteView, WorkView } from '../../../src/views.ts'
import { BasisKey, DataList, EmptyBlock, ErrorBlock, LoadingBlock, Notice, Num, Recommendation, Section, Stat, StatGrid, type Column } from '@/components/kit'
import { RankedBars, type BarRow } from '@/components/ranked-bars'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { amp, bytes, durationMs, pct, signedUsd, tokens, usd, usdPerWeek } from '@/lib/format'
import type { ViewState } from '@/data/view-state'

const TOP_N = 6

interface Paging {
	readonly onRetry: () => void
	readonly onLoadMore: () => void
}

type Ready<V extends LedgerView> = { data: V; page: Extract<ViewState, { kind: 'ready' }>['page']; loadingMore: boolean }

function Shell<V extends LedgerView>({
	state,
	name,
	what,
	errorTitle,
	onRetry,
	children,
}: {
	state: ViewState
	name: V['view']
	what: string
	errorTitle: string
	onRetry: () => void
	children: (ready: Ready<V>) => ReactNode
}) {
	if (state.kind === 'loading' || state.kind === 'syncing' || (state.kind === 'ready' && state.data.view !== name)) {
		return <LoadingBlock label={state.kind === 'syncing' ? 'Scanning local transcripts in background…' : `Loading ${what}…`} />
	}
	if (state.kind === 'error') return <ErrorBlock title={errorTitle} code={state.code} onRetry={onRetry} />
	return (
		<div className="space-y-4">
			{state.staleErrorCode !== null && <Notice tone="warn">Showing the last synced {what}. The latest refresh failed ({state.staleErrorCode}); press Refresh to retry.</Notice>}
			{children({ data: state.data as V, page: state.page, loadingMore: state.loadingMore })}
			<BasisKey />
		</div>
	)
}

const share = (value: number | null, max: number) => (value === null || max <= 0 ? null : value / max)
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const maxOf = <R,>(rows: readonly R[], f: (r: R) => number | null) => Math.max(0, ...rows.map((r) => f(r) ?? 0))

// ---------- waste ----------

const WASTE_COLUMNS: readonly Column<WasteDriver>[] = [
	{ key: 'title', label: 'Action', cell: (r) => r.title, sort: (r) => r.title },
	{ key: 'netPerWeekUsd', label: 'Net / week', cell: (r) => <Num basis={r.basis}>{usdPerWeek(r.netPerWeekUsd)}</Num>, sort: (r) => r.netPerWeekUsd ?? r.netUsd, align: 'end' },
	{ key: 'netUsd', label: 'Net', cell: (r) => <Num basis={r.basis}>{usd(r.netUsd)}</Num>, sort: (r) => r.netUsd, align: 'end' },
	{ key: 'grossUsd', label: 'Gross', cell: (r) => <Num basis={r.basis}>{usd(r.grossUsd)}</Num>, sort: (r) => r.grossUsd, align: 'end' },
	{ key: 'premiumUsd', label: 'Premium', cell: (r) => <Num basis={r.basis}>{usd(r.premiumUsd)}</Num>, sort: (r) => r.premiumUsd, align: 'end' },
	{ key: 'sourceView', label: 'Source', cell: (r) => r.sourceView, sort: (r) => r.sourceView },
	{ key: 'evidence', label: 'Evidence', cell: (r) => r.evidence, sort: (r) => r.evidence },
	{ key: 'basis', label: 'Basis', cell: (r) => r.basis, sort: (r) => r.basis },
]

export function WastePanel({ state, onRetry, onLoadMore }: { state: ViewState } & Paging) {
	return (
		<Shell<WasteView> state={state} name="waste" what="top waste drivers" errorTitle="Failed to load top waste drivers" onRetry={onRetry}>
			{({ data: waste, page, loadingMore }) => {
				const t = waste.totals
				const top = waste.topDriver
				if (t.requestsInRange === 0) return <EmptyBlock title="No Claude requests found" description="Run a Claude session or widen the time range to surface top waste drivers." />
				const span = waste.spanDays === null ? 'n/a' : `${waste.spanDays.toFixed(1)}d${waste.spanWeeks === null ? '' : ` (${waste.spanWeeks.toFixed(2)} wk)`}`
				const drivers = [...waste.drivers].sort((a, b) => (b.netPerWeekUsd ?? b.netUsd) - (a.netPerWeekUsd ?? a.netUsd))
				const bars: BarRow[] = drivers.slice(0, TOP_N).map((d) => ({
					id: d.id,
					label: d.title,
					values: { gross: d.grossUsd, net: d.netUsd },
					valueText: d.netPerWeekUsd === null ? `${usd(d.netUsd)} net` : usdPerWeek(d.netPerWeekUsd),
					notes: [`${d.sourceView} · ${d.basis}`, `premium ${usd(d.premiumUsd)}`],
				}))
				return (
					<>
						{top === null ? (
							<Recommendation tone="ok" title="No actionable waste drivers detected" action="No cache, tool, or skill recommendation has positive net savings in this range." />
						) : (
							<Recommendation
								tone="warn"
								title={top.title}
								action={top.action}
								detail={
									<>
										Net/wk <Num basis={top.basis}>{usdPerWeek(top.netPerWeekUsd)}</Num> · gross {usd(top.grossUsd)} − premium {usd(top.premiumUsd)} = net {signedUsd(top.netUsd)}
									</>
								}
							/>
						)}
						<StatGrid>
							<Stat label="Top driver net / week" value={top === null ? 'n/a' : usdPerWeek(top.netPerWeekUsd)} basis={top?.basis} tone={top === null ? 'ok' : 'warn'} sub={top === null ? '0 drivers' : `${top.sourceView} · ${plural(t.driverCount, 'driver')}`} />
							<Stat label={`Driver net sum${t.driversMayOverlap ? ' (non-additive)' : ''}`} value={usd(t.totalNetUsd)} basis={t.basis} sub={`gross ${usd(t.totalGrossUsd)} − premium ${usd(t.totalPremiumUsd)}`} />
							<Stat label="Spend in range" value={usd(t.totalApiEquivalentUsd)} basis={t.totalApiEquivalentBasis} sub={`${plural(t.requestsInRange, 'req')} · ${plural(t.threadsInRange, 'thread')}`} />
							<Stat label="Range / span" value={waste.range.label} sub={`${span} · TTL switches: ${t.ttlSwitchesRecommended}`} />
						</StatGrid>
						{bars.length > 0 && (
							<Section title="Net savings per driver">
								<RankedBars
									label="Net savings per waste driver"
									rows={bars}
									mode="overlay"
									series={[
										{ key: 'gross', label: 'Gross', color: 'var(--chart-2)' },
										{ key: 'net', label: 'Net (after premium)', color: 'var(--chart-1)' },
									]}
									format={usd}
								/>
							</Section>
						)}
						<Section title="Ranked waste drivers">
							<DataList
								label="Ranked waste drivers"
								rows={waste.drivers}
								rowKey={(r) => r.id}
								columns={WASTE_COLUMNS}
								primary="title"
								metric="netPerWeekUsd"
								facts={['sourceView', 'netUsd']}
								wide={['netUsd', 'sourceView']}
								defaultSort={{ key: 'netPerWeekUsd', dir: 'desc' }}
								tieBreak={(a, b) => b.netUsd - a.netUsd || a.id.localeCompare(b.id)}
								emptyText="No actionable waste drivers detected in this range."
								total={page?.total}
								hasMore={page?.hasMore}
								loadingMore={loadingMore}
								onLoadMore={onLoadMore}
							/>
						</Section>
					</>
				)
			}}
		</Shell>
	)
}

// ---------- summary ----------

const MODEL_COLUMNS: readonly Column<SummaryModelRow>[] = [
	{ key: 'model', label: 'Model', cell: (r) => r.model, sort: (r) => r.model },
	{ key: 'costUsd', label: 'API-equiv $', cell: (r) => <Num basis={r.costBasis}>{usd(r.costUsd)}</Num>, sort: (r) => r.costUsd, align: 'end' },
	{ key: 'requests', label: 'Requests', cell: (r) => r.requests, sort: (r) => r.requests, align: 'end' },
	{ key: 'prompt', label: 'Prompt', cell: (r) => <Num basis={r.tokens.basis}>{tokens(r.tokens.prompt)}</Num>, sort: (r) => r.tokens.prompt, align: 'end' },
	{ key: 'cacheRead', label: 'Cache read', cell: (r) => <Num basis={r.tokens.basis}>{tokens(r.tokens.cacheRead)}</Num>, sort: (r) => r.tokens.cacheRead, align: 'end' },
	{ key: 'cacheWrite', label: 'Cache write', cell: (r) => <Num basis={r.tokens.basis}>{tokens(r.tokens.cacheWrite5m + r.tokens.cacheWrite1h)}</Num>, sort: (r) => r.tokens.cacheWrite5m + r.tokens.cacheWrite1h, align: 'end' },
	{ key: 'output', label: 'Output', cell: (r) => <Num basis={r.tokens.basis}>{tokens(r.tokens.output)}</Num>, sort: (r) => r.tokens.output, align: 'end' },
	{ key: 'tokenBasis', label: 'Tokens basis', cell: (r) => r.tokens.basis, sort: (r) => r.tokens.basis },
	{ key: 'basis', label: 'Cost basis', cell: (r) => r.costBasis, sort: (r) => r.costBasis },
]

export function SummaryPanel({ state, onRetry, onLoadMore }: { state: ViewState } & Paging) {
	return (
		<Shell<SummaryView> state={state} name="summary" what="ledger summary" errorTitle="Failed to load summary" onRetry={onRetry}>
			{({ data: summary, page, loadingMore }) => {
				const t = summary.totals
				if (t.requests === 0) return <EmptyBlock title="No Claude requests found" description="Run a Claude session or check your local transcript directory." />
				const snapshots = summary.priceSnapshotIdsUsed.length > 0 ? summary.priceSnapshotIdsUsed.join(', ') : `none (latest available: ${summary.latestAvailableSnapshotId ?? 'none'})`
				const models = [...summary.byModel].sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1))
				const notes = [
					t.unpricedRequests > 0 ? `${t.unpricedRequests} unpriced requests (omitted from subtotal, shown as unpriced)` : null,
					t.derivedPriceRequests > 0 ? `${plural(t.derivedPriceRequests, 'request')} using derived cache prices` : null,
				].filter((n): n is string => n !== null)
				return (
					<>
						<StatGrid>
							<Stat label="API-equivalent $ (Claude)" value={usd(t.claudeFamilyCostUsd)} basis={t.claudeFamilyCostBasis} sub={<>all providers <Num basis={t.costBasis}>{usd(t.costUsd)}</Num></>} />
							<Stat label="Requests" value={t.requests} basis={t.countsBasis} sub={`${t.claudeFamilyRequests} Claude · ${t.replays} replays`} />
							<Stat label="Prompt tokens" value={tokens(t.tokens.prompt)} basis={t.tokens.basis} sub={`read ${tokens(t.tokens.cacheRead)} · write ${tokens(t.tokens.cacheWrite5m + t.tokens.cacheWrite1h)}`} />
							<Stat label="Output tokens" value={tokens(t.tokens.output)} basis={t.tokens.basis} />
						</StatGrid>
						{notes.length > 0 && <Notice tone="warn">Pricing coverage: {notes.join(' · ')}</Notice>}
						<Section title="Spend by model">
							<RankedBars
								label="API-equivalent spend by model"
								rows={models.slice(0, TOP_N).map((m) => ({ id: m.model, label: m.model, values: { cost: m.costUsd }, valueText: usd(m.costUsd), notes: [`${plural(m.requests, 'request')} · ${m.costBasis}`] }))}
								series={[{ key: 'cost', label: 'API-equiv $', color: 'var(--chart-1)' }]}
								format={usd}
							/>
						</Section>
						<Section title="By thread class">
							<div className="grid grid-cols-2 gap-2 @2xl:grid-cols-4">
								{summary.byThreadClass.map((c) => (
									<Stat key={c.threadClass} label={c.threadClass} value={usd(c.costUsd)} basis={c.costBasis} sub={`${plural(c.requests, 'request')}`} />
								))}
							</div>
						</Section>
						<Section title="Models">
							<DataList
								label="Spend by model"
								rows={summary.byModel}
								rowKey={(r) => r.model}
								columns={MODEL_COLUMNS}
								primary="model"
								metric="costUsd"
								facts={['requests', 'output']}
								wide={['requests', 'prompt', 'output']}
								defaultSort={{ key: 'costUsd', dir: 'desc' }}
								tieBreak={(a, b) => b.requests - a.requests || a.model.localeCompare(b.model)}
								emptyText="No model usage recorded."
								total={page?.total}
								hasMore={page?.hasMore}
								loadingMore={loadingMore}
								onLoadMore={onLoadMore}
								share={(r) => share(r.costUsd, maxOf(summary.byModel, (m) => m.costUsd))}
							/>
						</Section>
						<p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">Price snapshots used: {snapshots}</p>
					</>
				)
			}}
		</Shell>
	)
}

// ---------- cache ----------

const CAUSE_COLUMNS: readonly Column<CacheCauseRow>[] = [
	{ key: 'cause', label: 'Cause', cell: (r) => r.cause, sort: (r) => r.cause },
	{ key: 'wasteUsd', label: 'Waste $', cell: (r) => <Num basis={r.wasteBasis}>{usd(r.wasteUsd)}</Num>, sort: (r) => r.wasteUsd, align: 'end' },
	{ key: 'breaks', label: 'Breaks', cell: (r) => r.breaks, sort: (r) => r.breaks, align: 'end' },
	{ key: 'partial', label: 'Partial', cell: (r) => r.partialBreaks, sort: (r) => r.partialBreaks, align: 'end' },
	{ key: 'rewrite', label: 'Rewrite', cell: (r) => tokens(r.rewriteTokens), sort: (r) => r.rewriteTokens, align: 'end' },
	{ key: 'share', label: 'Share', cell: (r) => pct(r.wasteShare), sort: (r) => r.wasteShare, align: 'end' },
	{ key: 'basis', label: 'Basis', cell: (r) => r.wasteBasis, sort: (r) => r.wasteBasis },
]

const COUNTERFACTUAL_COLUMNS: readonly Column<TtlCounterfactualRow>[] = [
	{ key: 'threadClass', label: 'Class', cell: (r) => r.threadClass, sort: (r) => r.threadClass },
	{ key: 'net', label: 'Net', cell: (r) => <Num basis={r.basis}>{signedUsd(r.netSavingUsd)}</Num>, sort: (r) => r.netSavingUsd, align: 'end' },
	{ key: 'switch', label: 'Switch', cell: (r) => `${r.currentTier} → ${r.candidateTier}` },
	{ key: 'advice', label: 'Advice', cell: (r) => (r.incomplete ? 'incomplete pricing' : r.recommendChange ? `switch to ${r.candidateTier}` : `keep ${r.currentTier}`) },
	{ key: 'gross', label: 'Gross', cell: (r) => <Num basis={r.basis}>{usd(r.grossSavingUsd)}</Num>, sort: (r) => r.grossSavingUsd, align: 'end' },
	{ key: 'premium', label: 'Premium', cell: (r) => <Num basis={r.basis}>{usd(r.premiumUsd)}</Num>, sort: (r) => r.premiumUsd, align: 'end' },
	{ key: 'basis', label: 'Basis', cell: (r) => r.basis },
]

const WORST_COLUMNS: readonly Column<CacheBreakEvent>[] = [
	{ key: 'requestId', label: 'Request', cell: (r) => <span className="font-mono">{r.requestId}</span>, sort: (r) => r.requestId },
	{ key: 'wasteUsd', label: 'Waste $', cell: (r) => <Num basis={r.wasteBasis}>{usd(r.wasteUsd)}</Num>, sort: (r) => r.wasteUsd, align: 'end' },
	{ key: 'cause', label: 'Cause', cell: (r) => (r.confidence === 'low' ? `${r.cause} (low)` : r.cause), sort: (r) => r.cause },
	{ key: 'gap', label: 'Gap', cell: (r) => durationMs(r.gapMs), sort: (r) => r.gapMs, align: 'end' },
	{ key: 'threadClass', label: 'Class', cell: (r) => r.threadClass, sort: (r) => r.threadClass },
	{ key: 'kind', label: 'Kind', cell: (r) => r.kind, sort: (r) => r.kind },
	{ key: 'rewrite', label: 'Rewrite', cell: (r) => tokens(r.rewriteTokens), sort: (r) => r.rewriteTokens, align: 'end' },
	{ key: 'basis', label: 'Basis', cell: (r) => r.wasteBasis, sort: (r) => r.wasteBasis },
]

export function CachePanel({ state, onRetry, onLoadMore }: { state: ViewState } & Paging) {
	return (
		<Shell<CacheView> state={state} name="cache" what="cache break autopsy" errorTitle="Failed to load cache breaks" onRetry={onRetry}>
			{({ data: cache, page, loadingMore }) => {
				const t = cache.totals
				const w = cache.writeSplit
				const idle = cache.idleResume.totals
				const rec = cache.recommendation
				if (t.pairs === 0 && w.totalWriteTokens === 0) return <EmptyBlock title="No cache activity found" description="Run a multi-turn Claude session to measure prompt cache breaks." />
				const causes = [...cache.byCause].sort((a, b) => (b.wasteUsd ?? -1) - (a.wasteUsd ?? -1))
				return (
					<>
						<Recommendation
							tone={rec.kind === 'keep_defaults' ? 'ok' : 'warn'}
							title={rec.title}
							action={rec.action}
							detail={
								<>
									Gross {usd(rec.grossUsd)} − premium {usd(rec.premiumUsd)} = net <Num basis={rec.basis}>{signedUsd(rec.netUsd)}</Num>
								</>
							}
						/>
						<StatGrid>
							<Stat label="Break waste $" value={usd(t.wasteUsd)} basis={t.wasteBasis} sub={`partial ${pct(t.partialWasteShare)} of waste`} />
							<Stat label="Cache breaks" value={t.breaks} basis={t.countsBasis} sub={`${t.partialBreaks} partial (${pct(t.partialCountShare)}) · ${t.fullBreaks} full`} />
							<Stat label="Idle main resumes (>1h)" value={usd(idle.wasteUsd)} basis={idle.wasteBasis} sub={`${plural(idle.breaks, 'break')} · ${plural(idle.threads, 'thread')}`} />
							<Stat label="Write split" value={`rewrite ${pct(w.rewriteShare)}`} basis={w.basis} sub={`growth ${pct(w.growthShare)} · cold start ${pct(w.coldStartShare)}`} />
						</StatGrid>
						<Section title="Waste by cause">
							<RankedBars
								label="Cache break waste by cause"
								rows={causes.slice(0, TOP_N).map((c) => ({ id: c.cause, label: c.cause, values: { waste: c.wasteUsd }, valueText: `${usd(c.wasteUsd)} · ${c.breaks}×`, notes: [`${plural(c.breaks, 'break')} (${c.partialBreaks} partial)`, `share ${pct(c.wasteShare)}`] }))}
								series={[{ key: 'waste', label: 'Waste $', color: 'var(--chart-1)' }]}
								format={usd}
							/>
						</Section>
						<Section title="By thread class">
							<div className="grid grid-cols-2 gap-2 @2xl:grid-cols-4">
								{cache.byThreadClass.map((c) => (
									<Stat key={c.threadClass} label={c.threadClass} value={usd(c.wasteUsd)} basis={c.wasteBasis} sub={`${plural(c.breaks, 'break')}`} />
								))}
							</div>
						</Section>
						<Section title="Causes">
							<DataList label="Cache breaks by cause" rows={cache.byCause} rowKey={(r) => r.cause} columns={CAUSE_COLUMNS} primary="cause" metric="wasteUsd" facts={['breaks', 'share']} wide={['breaks', 'share']} defaultSort={{ key: 'wasteUsd', dir: 'desc' }} tieBreak={(a, b) => b.breaks - a.breaks || a.cause.localeCompare(b.cause)} emptyText="No cache breaks recorded." />
						</Section>
						<Section title="TTL counterfactual">
							<DataList label="TTL counterfactual" rows={cache.ttlCounterfactual} rowKey={(r) => r.threadClass} columns={COUNTERFACTUAL_COLUMNS} primary="threadClass" metric="net" facts={['switch', 'advice']} wide={['switch', 'advice']} defaultSort={{ key: 'net', dir: 'desc' }} emptyText="No TTL counterfactual data." />
						</Section>
						<Section title="Worst cache breaks">
							<DataList
								label="Worst cache breaks"
								rows={cache.worstBreaks}
								rowKey={(r) => r.requestId}
								columns={WORST_COLUMNS}
								primary="requestId"
								metric="wasteUsd"
								facts={['cause', 'gap']}
								wide={['cause', 'gap']}
								defaultSort={{ key: 'wasteUsd', dir: 'desc' }}
								tieBreak={(a, b) => b.rewriteTokens - a.rewriteTokens || a.requestId.localeCompare(b.requestId)}
								emptyText="No cache breaks recorded."
								total={page?.total}
								hasMore={page?.hasMore}
								loadingMore={loadingMore}
								onLoadMore={onLoadMore}
							/>
						</Section>
					</>
				)
			}}
		</Shell>
	)
}

// ---------- tools ----------

const GROUP_LABEL: Record<ToolsGroupBy, string> = { tool: 'By tool', program: 'By Bash program', mcp: 'By MCP server' }

const TOOL_GROUP_COLUMNS: readonly Column<ToolGroupRow>[] = [
	{ key: 'key', label: 'Name', cell: (r) => r.key, sort: (r) => r.key },
	{ key: 'carryCostUsd', label: 'Carry $', cell: (r) => <Num basis={r.basis}>{usd(r.carryCostUsd)}</Num>, sort: (r) => r.carryCostUsd, align: 'end' },
	{ key: 'calls', label: 'Calls', cell: (r) => r.calls, sort: (r) => r.calls, align: 'end' },
	{ key: 'amplification', label: 'Amp', cell: (r) => amp(r.amplification), sort: (r) => r.amplification, align: 'end' },
	{ key: 'callCostUsd', label: 'Call $', cell: (r) => <Num basis={r.basis}>{usd(r.callCostUsd)}</Num>, sort: (r) => r.callCostUsd, align: 'end' },
	{ key: 'carried', label: 'Carried', cell: (r) => tokens(r.carriedTokens), sort: (r) => r.carriedTokens, align: 'end' },
	{ key: 'ownP50', label: 'Own p50', cell: (r) => tokens(r.ownTokensP50), sort: (r) => r.ownTokensP50, align: 'end' },
	{ key: 'ownP90', label: 'Own p90', cell: (r) => tokens(r.ownTokensP90), sort: (r) => r.ownTokensP90, align: 'end' },
	{ key: 'basis', label: 'Basis', cell: (r) => r.basis, sort: (r) => r.basis },
]

const TOP_RESULT_COLUMNS: readonly Column<TopToolResultRow>[] = [
	{ key: 'tool', label: 'Tool', cell: (r) => (r.persisted ? `${r.tool} (persisted)` : r.tool), sort: (r) => r.tool },
	{ key: 'carryCostUsd', label: 'Carry $', cell: (r) => <Num basis={r.basis}>{usd(r.carryCostUsd)}</Num>, sort: (r) => r.carryCostUsd, align: 'end' },
	{ key: 'program', label: 'Key', cell: (r) => r.program ?? '-', sort: (r) => r.program ?? '' },
	{ key: 'ownTokens', label: 'Own', cell: (r) => tokens(r.ownTokens), sort: (r) => r.ownTokens, align: 'end' },
	{ key: 'carriedTokens', label: 'Carried', cell: (r) => tokens(r.carriedTokens), sort: (r) => r.carriedTokens, align: 'end' },
	{ key: 'amplification', label: 'Amp', cell: (r) => amp(r.amplification), sort: (r) => r.amplification, align: 'end' },
	{ key: 'basis', label: 'Basis', cell: (r) => r.basis, sort: (r) => r.basis },
]

export function ToolsPanel({ state, onRetry, onLoadMore, by, onByChange }: { state: ViewState; by: ToolsGroupBy; onByChange: (by: ToolsGroupBy) => void } & Paging) {
	const picker = (
		<Select value={by} onValueChange={(v) => onByChange(v as ToolsGroupBy)}>
			<SelectTrigger size="sm" className="h-7 text-xs" aria-label="Group by">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{(Object.keys(GROUP_LABEL) as ToolsGroupBy[]).map((k) => (
					<SelectItem key={k} value={k}>
						{GROUP_LABEL[k]}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	)
	const loadingWrongGroup = state.kind === 'ready' && state.data.view === 'tools' && state.data.by !== by
	return (
		<Shell<ToolsView> state={loadingWrongGroup ? { kind: 'loading' } : state} name="tools" what="context amplification" errorTitle="Failed to load context amplification" onRetry={onRetry}>
			{({ data: tools, page, loadingMore }) => {
				const t = tools.totals
				const rec = tools.recommendation
				if (t.calls === 0) return <EmptyBlock title="No tool results found" description="Run a Claude session with tool calls to measure context amplification." />
				const groups = [...tools.rows].sort((a, b) => (b.carryCostUsd ?? -1) - (a.carryCostUsd ?? -1))
				return (
					<>
						<Recommendation tone={rec.kind === 'none' ? 'ok' : 'warn'} title={rec.title} action={rec.action} detail={<>Affected calls: {rec.affectedCalls} · carry <Num basis={rec.basis}>{usd(rec.netUsd)}</Num></>} />
						<StatGrid>
							<Stat label="Tool context share" value={pct(t.toolContextShare)} basis={t.carryCostBasis} sub={`${tokens(t.carriedTokens)} carried · ${amp(t.amplification)} amp`} />
							<Stat label="Tool carry $" value={usd(t.carryCostUsd)} basis={t.carryCostBasis} sub={<>call <Num basis={t.callCostBasis}>{usd(t.callCostUsd)}</Num></>} />
							<Stat label="Bash results" value={usd(t.bashCarryCostUsd)} basis={t.bashCarryBasis} sub={`${plural(t.bashCalls, 'call')} · ${pct(t.bashContextShare)} context · ${amp(t.bashAmplification)} amp`} />
							<Stat label="Persisted outputs" value={tools.persisted.count} basis={tools.persisted.basis} sub={`${bytes(tools.persisted.fullBytes)} full on disk · ${usd(tools.persisted.carryCostUsd)}`} />
						</StatGrid>
						<Section title={`Carry vs call $ · ${GROUP_LABEL[by].toLowerCase()}`} aside={picker}>
							<RankedBars
								label="Tool carry and call cost"
								rows={groups.slice(0, 8).map((g) => ({ id: g.key, label: g.key, values: { carry: g.carryCostUsd, call: g.callCostUsd }, valueText: `${usd(g.carryCostUsd)} · ${amp(g.amplification)}`, notes: [`${plural(g.calls, 'call')} · ${g.basis}`] }))}
								series={[
									{ key: 'carry', label: 'Carry $', color: 'var(--chart-1)' },
									{ key: 'call', label: 'Call $', color: 'var(--chart-2)' },
								]}
								format={usd}
							/>
						</Section>
						<Section title={GROUP_LABEL[by]}>
							<DataList
								label={`Amplification ${GROUP_LABEL[by].toLowerCase()}`}
								rows={tools.rows}
								rowKey={(r) => r.key}
								columns={TOOL_GROUP_COLUMNS}
								primary="key"
								metric="carryCostUsd"
								facts={['calls', 'amplification']}
								wide={['calls', 'amplification', 'callCostUsd']}
								defaultSort={{ key: 'carryCostUsd', dir: 'desc' }}
								tieBreak={(a, b) => b.carriedTokens - a.carriedTokens || a.key.localeCompare(b.key)}
								emptyText="No tool results matched this grouping."
								total={page?.total ?? tools.totalGroups}
								hasMore={page?.hasMore}
								loadingMore={loadingMore}
								onLoadMore={onLoadMore}
								share={(r) => share(r.carryCostUsd, maxOf(tools.rows, (g) => g.carryCostUsd))}
							/>
						</Section>
						<Section title="Top tool results by carry $">
							<DataList label="Top tool results by carry $" rows={tools.topResults} rowKey={(r) => r.id} columns={TOP_RESULT_COLUMNS} primary="tool" metric="carryCostUsd" facts={['ownTokens', 'amplification']} wide={['program', 'ownTokens', 'amplification']} defaultSort={{ key: 'carryCostUsd', dir: 'desc' }} tieBreak={(a, b) => b.carriedTokens - a.carriedTokens || a.id.localeCompare(b.id)} emptyText="No tool results recorded." />
						</Section>
					</>
				)
			}}
		</Shell>
	)
}

// ---------- skills ----------

function skillStatus(row: SkillRow): string {
	if (row.deadWeight) return 'dead weight'
	if (row.invocations === 0) return 'unused'
	return 'active'
}

const SKILL_COLUMNS: readonly Column<SkillRow>[] = [
	{ key: 'name', label: 'Skill', cell: (r) => r.name, sort: (r) => r.name },
	{ key: 'taxCostUsd', label: 'Tax $', cell: (r) => <Num basis={r.basis}>{usd(r.taxCostUsd)}</Num>, sort: (r) => r.taxCostUsd, align: 'end' },
	{ key: 'invocations', label: 'Invocations', cell: (r) => r.invocations, sort: (r) => r.invocations, align: 'end' },
	{ key: 'status', label: 'Status', cell: (r) => <span className={r.deadWeight ? 'text-warning' : undefined}>{skillStatus(r)}</span>, sort: (r) => skillStatus(r) },
	{ key: 'threads', label: 'Threads (M/S)', cell: (r) => `${r.mainThreads} / ${r.subagentThreads}`, sort: (r) => r.listedThreads, align: 'end' },
	{ key: 'workCostUsd', label: 'Work $', cell: (r) => <Num basis={r.basis}>{usd(r.workCostUsd)}</Num>, sort: (r) => r.workCostUsd, align: 'end' },
	{ key: 'bodyCarryCostUsd', label: 'Body carry $', cell: (r) => <Num basis={r.basis}>{usd(r.bodyCarryCostUsd)}</Num>, sort: (r) => r.bodyCarryCostUsd, align: 'end' },
	{ key: 'basis', label: 'Basis', cell: (r) => r.basis, sort: (r) => r.basis },
]

export function SkillsPanel({ state, onRetry, onLoadMore, unusedOnly, onUnusedOnlyChange }: { state: ViewState; unusedOnly: boolean; onUnusedOnlyChange: (v: boolean) => void } & Paging) {
	const picker = (
		<Select value={unusedOnly ? 'unused' : 'all'} onValueChange={(v) => onUnusedOnlyChange(v === 'unused')}>
			<SelectTrigger size="sm" className="h-7 text-xs" aria-label="Show">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="all">All skills</SelectItem>
				<SelectItem value="unused">Unused only (0 invocations)</SelectItem>
			</SelectContent>
		</Select>
	)
	const loadingWrongFilter = state.kind === 'ready' && state.data.view === 'skills' && state.data.unusedOnly !== unusedOnly
	return (
		<Shell<SkillsView> state={loadingWrongFilter ? { kind: 'loading' } : state} name="skills" what="skill ROI and dead weight" errorTitle="Failed to load skill ROI" onRetry={onRetry}>
			{({ data: skills, page, loadingMore }) => {
				const t = skills.totals
				const rec = skills.recommendation
				if (t.totalSkills === 0) return <EmptyBlock title="No skill activity found" description="Run a Claude session with a skill listing or skill invocation to measure Skill ROI." />
				const ranked = [...skills.rows].sort((a, b) => (b.taxCostUsd ?? -1) - (a.taxCostUsd ?? -1))
				return (
					<>
						<Recommendation tone={rec.kind === 'none' ? 'ok' : 'warn'} title={rec.title} action={rec.action} detail={<>Dead weight: {rec.deadWeightSkills} · unused tax <Num basis={rec.basis}>{usd(rec.netUsd)}</Num></>} />
						<StatGrid>
							<Stat label="Unused skill context tax" value={usd(t.taxCostUsd)} basis={t.taxBasis} sub={`main ${usd(t.mainTaxCostUsd)} · subagent ${usd(t.subagentTaxCostUsd)}`} />
							<Stat label="Dead weight (≥20 threads, 0 use)" value={t.deadWeightSkills} tone={t.deadWeightSkills > 0 ? 'warn' : 'neutral'} sub={<><Num basis={t.deadWeightTaxBasis}>{usd(t.deadWeightTaxCostUsd)}</Num> tax</>} />
							<Stat label="Skill catalog context" value={pct(t.catalogContextShare)} basis={t.catalogCarryBasis} sub={`${tokens(t.catalogCarriedTokens)} · main ${pct(t.catalogMainShare)} · subagent ${pct(t.catalogSubagentShare)}`} />
							<Stat label="Work / body carry $" value={usd(t.workCostUsd)} basis={t.workBasis} sub={<>{t.workRequests} reqs · body <Num basis={t.bodyCarryBasis}>{usd(t.bodyCarryCostUsd)}</Num></>} />
						</StatGrid>
						<Section title="Context tax per skill" aside={picker}>
							<RankedBars
								label="Unused skill context tax per skill"
								rows={ranked.slice(0, 8).map((s) => ({ id: s.name, label: s.name, values: { tax: s.taxCostUsd }, valueText: `${usd(s.taxCostUsd)} · ${s.invocations}×`, highlight: s.invocations === 0, notes: [`${skillStatus(s)} · ${s.mainThreads}/${plural(s.subagentThreads, 'thread')}`] }))}
								series={[{ key: 'tax', label: 'Tax $ (amber: never invoked)', color: 'var(--chart-1)' }]}
								format={usd}
							/>
						</Section>
						<Section title={unusedOnly ? 'Unused skills (0 invocations)' : 'Skill ROI & dead weight'}>
							<DataList
								label="Skills"
								rows={skills.rows}
								rowKey={(r) => r.name}
								columns={SKILL_COLUMNS}
								primary="name"
								metric="taxCostUsd"
								facts={['invocations', 'status']}
								wide={['invocations', 'status', 'threads']}
								defaultSort={{ key: 'taxCostUsd', dir: 'desc' }}
								tieBreak={(a, b) => b.listedThreads - a.listedThreads || a.name.localeCompare(b.name)}
								emptyText={unusedOnly ? 'No unused skills found in this range.' : 'No skills recorded.'}
								total={page?.total ?? skills.totalRows}
								hasMore={page?.hasMore}
								loadingMore={loadingMore}
								onLoadMore={onLoadMore}
							/>
						</Section>
					</>
				)
			}}
		</Shell>
	)
}

// ---------- work ----------

const WORK_COLUMNS: readonly Column<WorkRow>[] = [
	{ key: 'ref', label: 'Ref', cell: (r) => r.ref, sort: (r) => r.ref },
	{ key: 'totalCostUsd', label: 'Total $', cell: (r) => <Num basis={r.isUnattributed ? null : r.basis}>{usd(r.totalCostUsd)}</Num>, sort: (r) => r.totalCostUsd, align: 'end' },
	{ key: 'threads', label: 'Threads', cell: (r) => r.threads, sort: (r) => r.threads, align: 'end' },
	{ key: 'exactCostUsd', label: 'Exact $', cell: (r) => usd(r.exactCostUsd), sort: (r) => r.exactCostUsd, align: 'end' },
	{ key: 'inferredCostUsd', label: 'Inferred $', cell: (r) => usd(r.inferredCostUsd), sort: (r) => r.inferredCostUsd, align: 'end' },
	{ key: 'coordShare', label: 'Coord %', cell: (r) => pct(r.coordinationShare), sort: (r) => r.coordinationShare, align: 'end' },
	{ key: 'cacheWasteUsd', label: 'Cache waste', cell: (r) => usd(r.cacheWasteUsd), sort: (r) => r.cacheWasteUsd, align: 'end' },
	{ key: 'sources', label: 'Evidence', cell: (r) => (r.isUnattributed ? 'none' : r.sources.join(', ')), sort: (r) => r.sources.join(',') },
	{ key: 'conflict', label: 'Conflict', cell: (r) => (r.conflict ? <span className="text-destructive">conflict</span> : '—'), sort: (r) => Number(r.conflict) },
	{ key: 'basis', label: 'Basis', cell: (r) => (r.isUnattributed ? 'unattributed' : r.basis), sort: (r) => r.basis },
]

export function WorkPanel({ state, onRetry, onLoadMore }: { state: ViewState } & Paging) {
	return (
		<Shell<WorkView> state={state} name="work" what="ticket unit economics" errorTitle="Failed to load ticket unit economics" onRetry={onRetry}>
			{({ data: work, page, loadingMore }) => {
				const t = work.totals
				const rec = work.recommendation
				if (t.requests === 0) return <EmptyBlock title="No ticket spend found" description="Run a Claude session or widen the time range to measure cost per ticket." />
				const refs = work.rows.filter((r) => !r.isUnattributed).sort((a, b) => (b.totalCostUsd ?? -1) - (a.totalCostUsd ?? -1))
				const total = t.exactCostUsd + t.inferredCostUsd + t.unattributedCostUsd
				return (
					<>
						<Recommendation
							tone={rec.kind === 'none' ? 'ok' : rec.kind === 'resolve_conflicts' ? 'danger' : 'warn'}
							title={rec.title}
							action={rec.action}
							detail={<>Non-exact {pct(rec.nonExactShare)} (<Num basis={rec.basis}>{usd(rec.nonExactCostUsd)}</Num>) · unattributed {pct(rec.unattributedShare)}</>}
						/>
						<AttributionBar
							parts={[
								{ label: 'Exact', value: t.exactCostUsd, color: 'var(--chart-1)' },
								{ label: 'Inferred', value: t.inferredCostUsd, color: 'var(--chart-3)' },
								{ label: 'Unattributed', value: t.unattributedCostUsd, color: 'var(--chart-2)' },
							]}
							total={total}
						/>
						<StatGrid>
							<Stat label="Total" value={usd(t.totalCostUsd)} basis={t.totalCostBasis} sub={`${plural(t.totalRefs, 'ref')} · cache waste ${usd(t.cacheWasteUsd)}`} />
							<Stat label="Exact evidence" value={usd(t.exactCostUsd)} tone="ok" sub={`${pct(t.exactShare)} · ${plural(t.exactRefs, 'ref')} · ${plural(t.exactRequests, 'req')}`} />
							<Stat label="Inferred evidence" value={usd(t.inferredCostUsd)} tone={t.inferredCostUsd > 0 ? 'warn' : 'neutral'} sub={`${pct(t.inferredShare)} · ${t.inferredRefs} inferred, ${t.mixedRefs} mixed · ${plural(t.inferredRequests, 'req')}`} />
							<Stat label="Unattributed / conflicts" value={usd(t.unattributedCostUsd)} tone={t.conflictRefs > 0 ? 'danger' : t.unattributedCostUsd > 0 ? 'warn' : 'ok'} sub={`${pct(t.unattributedShare)} · ${plural(t.unattributedRequests, 'req')} · ${t.conflictRefs} conflicts`} />
						</StatGrid>
						{refs.length > 0 && (
							<Section title="Top refs by cost">
								<RankedBars
									label="Cost per ticket, PR, or item"
									rows={refs.slice(0, 8).map((r) => ({ id: r.ref, label: r.ref, values: { exact: r.exactCostUsd, inferred: r.inferredCostUsd }, valueText: usd(r.totalCostUsd), notes: [`${plural(r.threads, 'thread')} · ${r.sources.join(', ')}`, ...(r.conflict ? ['conflict'] : [])] }))}
									series={[
										{ key: 'exact', label: 'Exact', color: 'var(--chart-1)' },
										{ key: 'inferred', label: 'Inferred', color: 'var(--chart-3)' },
									]}
									format={usd}
								/>
							</Section>
						)}
						<Section title="Cost per ticket, PR, or item">
							<DataList
								label="Cost per ticket, PR, or item"
								rows={work.rows}
								rowKey={(r) => r.ref}
								columns={WORK_COLUMNS}
								primary="ref"
								metric="totalCostUsd"
								facts={['threads', 'sources']}
								wide={['threads', 'exactCostUsd', 'inferredCostUsd']}
								defaultSort={{ key: 'totalCostUsd', dir: 'desc' }}
								tieBreak={(a, b) => b.requests - a.requests || a.ref.localeCompare(b.ref)}
								pinLast={(r) => r.isUnattributed}
								emptyText="No attributed or unattributed spend recorded."
								total={page?.total ?? work.totalRows}
								hasMore={page?.hasMore}
								loadingMore={loadingMore}
								onLoadMore={onLoadMore}
							/>
						</Section>
					</>
				)
			}}
		</Shell>
	)
}

function AttributionBar({ parts, total }: { parts: readonly { label: string; value: number; color: string }[]; total: number }) {
	if (!(total > 0)) return null
	return (
		<figure className="space-y-1" aria-label="Spend by attribution evidence">
			<div className="flex h-2.5 w-full gap-px overflow-hidden rounded-full bg-muted">
				{parts.map((p) => (p.value > 0 ? <div key={p.label} title={`${p.label}: ${usd(p.value)}`} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} /> : null))}
			</div>
			<figcaption className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
				{parts.map((p) => (
					<span key={p.label} className="inline-flex items-center gap-1">
						<span className="size-2 rounded-[2px]" style={{ background: p.color }} />
						{p.label} {pct(p.value / total)}
					</span>
				))}
			</figcaption>
		</figure>
	)
}
