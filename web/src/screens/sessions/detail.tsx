import { useCallback, useContext, useMemo, useState } from 'react'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import { Legend, Swatch, type Series } from '@/charts/base'
import { SegmentedBar } from '@/charts/segmented-bar'
import { STATUS, TIME_KIND, type ModelPalette } from '@/charts/palette'
import { Basis } from '@/shell/basis'
import type { Unit } from '@/shell/filters'
import { formatUsd, modelLabel } from '@/shell/format'
import { harnessColor } from '@/shell/snapshot'
import { cn } from '@/lib/utils'
import { ContextChart, GAP_MARK_MS } from './context-chart'
import { MarkLegend } from './marks'
import {
	ADDED_LABEL,
	addedBySource,
	addedValue,
	CAUSE_LABEL,
	effortMix,
	firstRebuild,
	hitRate,
	modelRoles,
	skillUses,
	subagentRows,
	threadViews,
	toolsByTime,
	toolsByTokens,
	type ThreadView,
} from './detail-model'
import { clock, dateSpan, formatDuration, sessionLabel, type SessionRow } from './list-model'
import { rowRangeToStretch, stretchRows, stretchToRowRange, stretchTotals, type Stretch } from './stretch'
import { Timeline } from './timeline'
import { AddedAmount, Amount, CARRY_EXPLAIN, Chip, Count, Figure, Fold, IN_EXPLAIN, OUT_EXPLAIN, RowBar, SectionLevel, SectionTitle, ShowMore, Term, tok } from './ui'
import { Seg } from '../plan/ui'

export interface DetailProps {
	readonly detail: SessionDetail
	/** The list's row for this session, when the filters keep it. */
	readonly row: SessionRow | null
	readonly unit: Unit
	readonly palette: ModelPalette
	readonly openRequest: (requestId: string) => void
	readonly openCall: (spanId: string) => void
	readonly openGroup: (mark: number) => void
	readonly openSubagent: (thread: string) => void
	/** `h1` when the detail is the page (narrow), `h2` beside the list. */
	readonly heading: 'h1' | 'h2'
}

export function SessionDetailView({ detail: d, row, unit, palette, openRequest, openCall, openGroup, openSubagent, heading: Heading }: DetailProps) {
	const views = useMemo(() => threadViews(d), [d])
	const subagents = useMemo(() => subagentRows(d, views, unit), [d, views, unit])
	const t = d.totals
	const tokens = t.uncached + t.cacheRead + t.cacheWrite + t.output
	const subagentCount = views.filter((v) => v.role === 'subagent').length
	const [stretch, setStretch] = useState<Stretch | null>(null)
	const extent = useMemo(() => {
		let start = Infinity
		let end = -Infinity
		for (const x of [d.activity.rows.start, d.activity.rows.end, d.requests.rows.at])
			for (const v of x) {
				if (v === null) continue
				start = Math.min(start, v)
				end = Math.max(end, v)
			}
		return Number.isFinite(start) ? { start, end } : null
	}, [d])
	return (
		<SectionLevel.Provider value={Heading === 'h1' ? 'h2' : 'h3'}>
		<article className="flex min-w-0 flex-col gap-6" aria-label="Session">
			<header className="min-w-0">
				<Heading className="truncate text-[15px] font-semibold tracking-[-0.005em]">{row !== null ? sessionLabel(row) : d.id}</Heading>
				<div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
					<Swatch color={harnessColor(d.harness)} />
					<span className="capitalize">{d.harness}</span>
					{(row ?? extent) !== null && <span>{dateSpan((row ?? extent)!.start, (row ?? extent)!.end)}</span>}
					{/* The title already names the worktree and the first PR: the line adds the repo, and the PRs only when there are several. */}
					{row?.repo != null && <span className="truncate">{row.repo}</span>}
					{row !== null && row.prs.length > 1 && <span>{row.prs.join(' ')}</span>}
				</div>
				<div className="mt-3 grid grid-cols-2 gap-3 min-[520px]:grid-cols-4">
					<Figure label={unit === 'usd' ? 'Cost' : 'Tokens'}>
						<Amount usd={t.usd} tokens={tokens} unit={unit} unpriced={t.unpriced} unpricedTokens={row?.unpricedTokens} />
					</Figure>
					<Figure label={<Term explain="Time the model or a tool was running, threads in parallel counted once. Waiting on you is outside it.">Active</Term>}>
						<Basis kind="estimated" explain="From the gaps between requests and tool calls: about ±5%.">
							{formatDuration(t.time.activeMs)}
						</Basis>
					</Figure>
					<Figure label="Requests">{t.requests.toLocaleString('en-US')}</Figure>
					<Figure label="Subagents">{subagentCount.toLocaleString('en-US')}</Figure>
				</div>
			</header>
			<TimeSplit detail={d} />
			<CacheSection detail={d} unit={unit} openRequest={openRequest} stretch={stretch} />
			<section aria-label="Timeline">
				<SectionTitle>Timeline</SectionTitle>
				<Timeline detail={d} views={views} subagents={subagents} palette={palette} unit={unit} onCall={openCall} onRequest={openRequest} onGroup={openGroup} stretch={stretch} onStretch={setStretch} />
			</section>
			<ContextSection detail={d} views={views} unit={unit} openRequest={openRequest} stretch={stretch} onStretch={setStretch} />
			<div className="-mt-3 flex flex-col">
				<Fold>
					<ToolsSection detail={d} openCall={openCall} stretch={stretch} />
				</Fold>
				<Fold>
					<SkillsSection detail={d} stretch={stretch} />
				</Fold>
				<Fold>
					<ModelsSection detail={d} views={views} unit={unit} palette={palette} stretch={stretch} />
				</Fold>
				{subagents.length > 0 && (
					<Fold>
						<SubagentsSection rows={subagents} unit={unit} palette={palette} onOpen={openSubagent} />
					</Fold>
				)}
			</div>
		</article>
		</SectionLevel.Provider>
	)
}

/** Next to a section title while a stretch is selected: the figures below count only that stretch. */
const InStretch = () => <Chip>in the selected stretch</Chip>
const NothingInStretch = () => <p className="text-xs text-muted-foreground">Nothing in the selected stretch.</p>

function TimeSplit({ detail: d }: { detail: SessionDetail }) {
	const time = d.totals.time
	const parts = [
		{ key: 'model', label: 'Model working', value: time.modelMs, ...TIME_KIND.model, text: formatDuration(time.modelMs) },
		{ key: 'tools', label: 'Tools running', value: time.toolMs, ...TIME_KIND.tool, text: formatDuration(time.toolMs) },
		{ key: 'wait', label: 'Waiting on you', value: time.waitMs, ...TIME_KIND.wait, text: formatDuration(time.waitMs) },
	]
	if (parts.every((p) => p.value <= 0)) return null
	return (
		<section aria-label="Where the time went">
			<SectionTitle aside={<Basis kind="estimated" explain="From the gaps between requests and tool calls: about ±5%.">estimated, ±5%</Basis>}>Where the time went</SectionTitle>
			<SegmentedBar parts={parts} height={20} label="Where the time went" />
			<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
				<Legend items={parts} values={Object.fromEntries(parts.map((p) => [p.key, p.text]))} />
				{time.idleMs > 0 && <Chip title="Waits over 30 minutes between turns, left out of the bar.">+{formatDuration(time.idleMs)} idle</Chip>}
			</div>
		</section>
	)
}

function CacheSection({ detail: d, unit, openRequest, stretch }: { detail: SessionDetail; unit: Unit; openRequest: (id: string) => void; stretch: Stretch | null }) {
	const t = stretchTotals(d, stretch)
	const rate = hitRate(t)
	const b = t.breaks
	const first = firstRebuild(d, stretch)
	const causes = (['afterIdle', 'afterCompaction', 'modelSwitch', 'prefixChange', 'unexplained'] as const)
		.map((key) => ({ key, label: CAUSE_LABEL[{ afterIdle: 'ttl_expiry', afterCompaction: 'compaction', modelSwitch: 'model_switch', prefixChange: 'prefix_mutation', unexplained: 'unexplained' }[key]]!, ...b[key] }))
		.filter((c) => c.count > 0)
	return (
		<section aria-label="Cache">
			{/* Requests carry no dollars per token kind, so these stay in tokens; in $ mode the title says so. */}
			<SectionTitle aside={unit === 'usd' ? <span>in tokens</span> : undefined}>Cache {stretch !== null && <InStretch />}</SectionTitle>
			<div className="grid grid-cols-2 gap-3 min-[520px]:grid-cols-4">
				<Figure label="Uncached input">{tok(t.uncached)}</Figure>
				<Figure label="Cache read">{tok(t.cacheRead)}</Figure>
				<Figure label="Cache write">{tok(t.cacheWrite)}</Figure>
				<Figure label="Output">{tok(t.output)}</Figure>
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
				{rate !== null && (
					<span>
						<Term explain="Cache read over the prompt (cache read + cache write + uncached input).">Hit rate</Term>{' '}
						<b className="tabular-nums">{Math.round(rate * 100)}%</b>
					</span>
				)}
				{t.breakAnalysis ? (
					b.rebuilds === 0 ? (
						<span className="text-muted-foreground">No cache rebuilds</span>
					) : first === null ? (
						<span className="inline-flex items-center gap-1 tabular-nums">
							<span aria-hidden style={{ color: STATUS.warn }}>
								▼
							</span>
							{b.rebuilds} cache rebuild{b.rebuilds === 1 ? '' : 's'}
						</span>
					) : (
						<button type="button" className="inline-flex items-center gap-1 rounded-sm hover:underline" onClick={() => openRequest(first)}>
							<span aria-hidden style={{ color: STATUS.warn }}>
								▼
							</span>
							<span className="tabular-nums">
								{b.rebuilds} cache rebuild{b.rebuilds === 1 ? '' : 's'}
							</span>
						</button>
					)
				) : (
					<span className="text-muted-foreground tabular-nums">
						{t.compactions} context reset{t.compactions === 1 ? '' : 's'}
					</span>
				)}
			</div>
			{t.breakAnalysis && causes.length > 0 && (
				<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
					{causes.map((c) => (
						<span key={c.key} className="tabular-nums">
							{c.label} {c.count}
							{c.usd !== null && unit === 'usd' && (
								<>
									{' · '}
									<b className="font-medium text-foreground">
										<Basis kind="estimated" explain="What it cost to write the dropped prefix to the cache again. Estimated from the prefix's size.">
											{formatUsd(c.usd)}
										</Basis>
									</b>
								</>
							)}
						</span>
					))}
				</div>
			)}
		</section>
	)
}

function ContextSection({ detail: d, views, unit, openRequest, stretch, onStretch }: { detail: SessionDetail; views: readonly ThreadView[]; unit: Unit; openRequest: (id: string) => void; stretch: Stretch | null; onStretch: (s: Stretch | null) => void }) {
	const threads = useMemo(() => {
		const r = d.requests.rows
		const tokensOf = (v: ThreadView) => v.rows.reduce((s, i) => s + r.uncached[i]! + r.cacheRead[i]! + r.cacheWrite[i]! + r.output[i]!, 0)
		const shown = views
			.filter((v) => v.rows.length > 0)
			.map((v) => ({ ...v, tokens: tokensOf(v), start: r.at[v.rows[0]!] ?? null }))
			.sort((a, b) => (unit === 'usd' ? (b.usd ?? 0) - (a.usd ?? 0) || b.tokens - a.tokens : b.tokens - a.tokens))
		// Several subagents of one type read alike: their start time tells them apart, and a number when that is not enough.
		const count = (names: readonly string[]) => names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map<string, number>())
		const labels = count(shown.map((v) => v.label))
		const timed = shown.map((v) => ((labels.get(v.label) ?? 0) > 1 && v.start !== null ? `${v.label} ${clock(v.start)}` : v.label))
		const still = count(timed)
		const seen = new Map<string, number>()
		return shown.map((v, i) => {
			const name = timed[i]!
			if ((still.get(name) ?? 0) < 2) return { ...v, name }
			const k = (seen.get(name) ?? 0) + 1
			seen.set(name, k)
			return { ...v, name: `${name} #${k}` }
		})
	}, [d, views, unit])
	const [picked, setPicked] = useState<string | null>(null)
	// The options sort by the unit; the chart opens on the main thread.
	const thread = threads.find((v) => v.id === picked) ?? threads.find((v) => v.role !== 'subagent') ?? threads[0]
	// The stretch is on the clock; the chart's axis is the request, so it shows the rows of this thread inside it.
	const selection = useMemo(() => (thread === undefined ? null : stretchToRowRange(d, thread.rows, stretch)), [d, thread, stretch])
	const onSelect = useCallback((s: readonly [number, number] | null) => onStretch(s === null || thread === undefined ? null : rowRangeToStretch(d, thread.rows, s[0], s[1])), [d, thread, onStretch])
	const Sub = useContext(SectionLevel) === 'h2' ? 'h3' : 'h4'
	// A stretch zooms the chart to its requests; the row before them tells a model switch on the first one.
	const zoom = useMemo(() => {
		if (thread === undefined) return { rows: [], before: null }
		if (stretch === null) return { rows: thread.rows, before: null }
		const rows = stretchRows(d, thread.rows, stretch)
		const at = rows.length === 0 ? -1 : thread.rows.indexOf(rows[0]!)
		return { rows, before: at > 0 ? thread.rows[at - 1]! : null }
	}, [d, thread, stretch])
	if (thread === undefined) return null
	const selected = zoom.rows
	const added = addedBySource(d, selected, unit)
	const addedTotal = added.reduce((s, a) => s + a.tokens, 0)
	const addedMax = Math.max(1e-9, ...added.map((a) => addedValue(a, unit)))
	const addedSum = added.reduce((s, a) => s + addedValue(a, unit), 0)
	const totalRebuilds = stretchTotals(d, stretch).breaks.rebuilds
	const threadRebuilds = stretch === null ? thread.rebuilds : selected.filter((i) => d.requests.rows.breakCause[i]! >= 0 && d.requests.dims.cause[d.requests.rows.breakCause[i]!] !== 'compaction').length
	const legend: Series[] = [
		{ key: 'prompt', label: 'Prompt', color: 'var(--chart-n3)' },
		{ key: 'fresh', label: 'not from cache', color: 'var(--chart-n1)' },
	]
	const requestsIn = (rows: readonly number[]) => rows.reduce((s, i) => s + d.requests.rows.n[i]!, 0)
	return (
		<section aria-label="Context and cache">
			<SectionTitle
				aside={
					<>
						{stretch !== null && (
							<button type="button" aria-label="Reset zoom to the whole thread" className="rounded-sm px-1 py-0.5 underline hover:text-foreground" onClick={() => onStretch(null)}>
								Reset zoom
							</button>
						)}
						{threads.length > 1 && (
							<select
								aria-label="Thread"
								className="min-w-0 max-w-56 truncate rounded-md border bg-background px-1.5 py-0.5 text-xs text-foreground"
								value={thread.id}
								onChange={(e) => {
									setPicked(e.target.value)
								}}
							>
								{threads.map((v) => (
									<option key={v.id} value={v.id}>
										{v.name} · {v.requests.toLocaleString('en-US')} req{d.totals.breakAnalysis ? ` · ▼${v.rebuilds}` : ''}
									</option>
								))}
							</select>
						)}
					</>
				}
			>
				Context and cache {stretch !== null && <InStretch />}
			</SectionTitle>
			<ContextChart
				detail={d}
				rows={zoom.rows}
				before={zoom.before}
				onOpen={openRequest}
				selection={stretch === null ? selection : null}
				onSelect={onSelect}
				legend={(marks, gaps) => (
					<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
						<Legend items={legend} />
						<MarkLegend
							// The rebuild count stays when none is drawn here: it points at the other threads.
							marks={d.totals.breakAnalysis && totalRebuilds > 0 ? new Set([...marks, 'rebuild' as const]) : marks}
							labels={{ rebuild: `cache rebuild · ${threadRebuilds} of ${totalRebuilds} on this thread`, ...(d.totals.breakAnalysis ? {} : { compaction: 'context reset' }) }}
						/>
						{gaps && <span title="A gap longer than the 5 min cache: it explains a rebuild after idle.">⫽ idle past {GAP_MARK_MS / 60_000} min</span>}
					</div>
				)}
			/>
			{stretch !== null && selected.length === 0 && <p className="mt-3 text-xs text-muted-foreground">No request of this thread in the selected stretch.</p>}
			{addedTotal > 0 && (
				<div className="mt-4">
					<div className="mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
						<Sub className="text-xs font-semibold">What entered the context</Sub>
						<span className="text-[11px] text-muted-foreground tabular-nums">{stretch === null ? `all ${requestsIn(thread.rows).toLocaleString('en-US')} requests` : `${requestsIn(selected).toLocaleString('en-US')} selected`}</span>
						{stretch !== null && <InStretch />}
						<Basis kind="estimated" explain={unit === 'usd' ? CARRY_EXPLAIN : SPLIT_EXPLAIN}>
							{unit === 'usd' ? 'estimated carry' : 'estimated split'}
						</Basis>
					</div>
					<ul className="flex flex-col gap-1 text-[11.5px]">
						{added.map((a) => (
							<li key={a.kind} className="grid grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)_4rem_2.5rem] items-center gap-2">
								<span className="truncate">{ADDED_LABEL[a.kind]}</span>
								<RowBar share={addedValue(a, unit) / addedMax} />
								<AddedAmount source={a} unit={unit} />
								<span className="text-right text-muted-foreground tabular-nums">{addedSum === 0 || (unit === 'usd' && a.usd === null) ? '–' : `${Math.round((addedValue(a, unit) / addedSum) * 100) || '<1'}%`}</span>
							</li>
						))}
					</ul>
				</div>
			)}
		</section>
	)
}

const SPLIT_EXPLAIN = 'Split by characters per source, scaled to how much the prompt grew.'

export type ToolsView = 'time' | 'tokens'
const TOOLS_VIEWS: readonly { value: ToolsView; label: string }[] = [
	{ value: 'time', label: 'Time' },
	{ value: 'tokens', label: 'Tokens' },
]

/** The tokens of a class, estimated from characters: the `~` and the wording of the call drawer. */
const EstimatedTokens = ({ tokens, explain }: { tokens: number; explain: string }) => (
	<Basis kind="estimated" explain={explain}>
		{tok(tokens)}
	</Basis>
)

/** Tokens in for a class: with some calls of unknown argument length the figure is a floor and says how many are left out. */
function TokensIn({ tokens, unknown }: { tokens: number | null; unknown: number }) {
	if (tokens === null) return <span className="text-muted-foreground">–</span>
	if (unknown === 0) return <EstimatedTokens tokens={tokens} explain={IN_EXPLAIN} />
	return (
		<>
			≥{' '}
			<Basis kind="estimated" explain={`${IN_EXPLAIN} ${unknown.toLocaleString('en-US')} ${unknown === 1 ? 'call has' : 'calls have'} no known argument length and ${unknown === 1 ? 'is' : 'are'} not counted.`}>
				{tok(tokens)}
			</Basis>
		</>
	)
}

export function ToolsSection({ detail: d, openCall, stretch, initialView = 'time' }: { detail: SessionDetail; openCall: (spanId: string) => void; stretch: Stretch | null; initialView?: ToolsView }) {
	const [view, setView] = useState<ToolsView>(initialView)
	const byTime = useMemo(() => toolsByTime(d, stretch), [d, stretch])
	const byTokens = useMemo(() => toolsByTokens(d, stretch), [d, stretch])
	const [all, setAll] = useState(false)
	const [open, setOpen] = useState<string | null>(null)
	const calls = stretch === null ? d.spans.toolCalls : byTime.reduce((n, r) => n + r.calls, 0)
	// A stretch with no tool call in it keeps the section in place (the page does not jump); only a whole session without one drops it.
	if (byTime.length === 0 && stretch === null) return null
	const title = (
		<SectionTitle aside={<Seg label="Tools by" value={view} options={TOOLS_VIEWS} onChange={setView} />}>
			Tools {byTime.length > 0 && <Count>{calls.toLocaleString('en-US')} calls</Count>} {stretch !== null && <InStretch />}
		</SectionTitle>
	)
	if (byTime.length === 0)
		return (
			<section aria-label="Tools">
				{title}
				<NothingInStretch />
			</section>
		)
	const toggle = (key: string) => setOpen(open === key ? null : key)
	const marker = (expanded: boolean) => (
		<span aria-hidden className="text-muted-foreground">
			{expanded ? '−' : '+'}
		</span>
	)
	return (
		<section aria-label="Tools">
			{title}
			{view === 'time' ? (
				<ul className="flex flex-col">
					{(all ? byTime : byTime.slice(0, 7)).map((r) => {
						const expanded = open === r.cls
						return (
							<li key={r.cls}>
								<button
									type="button"
									aria-expanded={expanded}
									className="grid w-full grid-cols-[0.75rem_minmax(0,9rem)_minmax(0,1fr)_4.5rem_3.25rem] items-center gap-2 rounded-sm py-1 text-left text-xs hover:bg-muted/60"
									onClick={() => toggle(r.cls)}
								>
									{marker(expanded)}
									<span className="truncate font-mono text-[11.5px]">{r.cls}</span>
									<RowBar share={r.ms / Math.max(...byTime.map((x) => x.ms), 1)} />
									<span className="text-right tabular-nums">{formatDuration(r.ms)}</span>
									<span className="text-right text-muted-foreground tabular-nums">×{r.calls.toLocaleString('en-US')}</span>
								</button>
								{expanded && (
									<ul className="mb-1 ml-5 flex flex-col border-l pl-2">
										{r.slowest.map((c) => (
											<li key={c.span + c.start}>
												<button type="button" className="flex w-full items-baseline gap-2 rounded-sm py-0.5 text-left text-[11.5px] hover:bg-muted/60" onClick={() => openCall(c.span)}>
													<span className="text-muted-foreground tabular-nums">{new Date(c.start).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
													<span className="tabular-nums">{formatDuration(c.ms)}</span>
													{c.n > 1 && <span className="text-muted-foreground">slowest of {c.n}</span>}
												</button>
											</li>
										))}
									</ul>
								)}
							</li>
						)
					})}
				</ul>
			) : (
				<ul className="flex flex-col">
					<li aria-hidden className="grid grid-cols-[0.75rem_minmax(0,7rem)_minmax(0,1fr)_3.25rem_3rem_2.5rem_3.25rem] items-center gap-2 pb-0.5 text-[11px] text-muted-foreground max-[520px]:grid-cols-[0.75rem_minmax(0,6rem)_minmax(0,1fr)_3.25rem_3rem_2.5rem]">
						<span />
						<span />
						<span />
						<span className="text-right">Out</span>
						<span className="text-right">In</span>
						<span className="text-right">Calls</span>
						<span className="text-right max-[520px]:hidden">Per call</span>
					</li>
					{(all ? byTokens : byTokens.slice(0, 7)).map((r) => {
						const expanded = open === r.cls
						return (
							<li key={r.cls}>
								{/* The name button toggles the row; so does a click on the rest of the row, except on a figure's own mark. The marks are siblings of the button, never inside it. */}
								<div
									className="grid w-full cursor-pointer grid-cols-[0.75rem_minmax(0,7rem)_minmax(0,1fr)_3.25rem_3rem_2.5rem_3.25rem] items-center gap-2 rounded-sm py-1 text-left text-xs hover:bg-muted/60 max-[520px]:grid-cols-[0.75rem_minmax(0,6rem)_minmax(0,1fr)_3.25rem_3rem_2.5rem]"
									onClick={(e) => {
										if ((e.target as Element).closest('[data-basis], [role=tooltip]') === null) toggle(r.cls)
									}}
								>
									<button type="button" aria-expanded={expanded} className="col-span-2 grid grid-cols-[0.75rem_minmax(0,1fr)] items-center gap-2 rounded-sm text-left">
										{marker(expanded)}
										<span className="truncate font-mono text-[11.5px]">{r.cls}</span>
									</button>
									<RowBar share={r.tokensOut / Math.max(...byTokens.map((x) => x.tokensOut), 1)} />
									<span className="text-right tabular-nums">
										<EstimatedTokens tokens={r.tokensOut} explain={OUT_EXPLAIN} />
									</span>
									<span className="text-right tabular-nums"><TokensIn tokens={r.tokensIn} unknown={r.inputUnknown} /></span>
									<span className="text-right text-muted-foreground tabular-nums">×{r.calls.toLocaleString('en-US')}</span>
									<span className="text-right text-muted-foreground tabular-nums max-[520px]:hidden">~{tok(Math.round(r.tokensOut / r.calls))}</span>
								</div>
								{expanded && (
									<ul className="mb-1 ml-5 flex flex-col border-l pl-2">
										{r.largest.map((c) => (
											<li key={c.span + c.start}>
												<button type="button" className="flex w-full items-baseline gap-2 rounded-sm py-0.5 text-left text-[11.5px] hover:bg-muted/60" onClick={() => openCall(c.span)}>
													<span className="text-muted-foreground tabular-nums">{new Date(c.start).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
													<span className="tabular-nums">~{tok(c.tokens)}</span>
													{c.n > 1 && <span className="text-muted-foreground">largest of {c.n}</span>}
												</button>
											</li>
										))}
									</ul>
								)}
							</li>
						)
					})}
				</ul>
			)}
			<ShowMore shown={7} total={byTime.length} open={all} onToggle={() => setAll((a) => !a)} />
		</section>
	)
}

function ModelsSection({ detail: d, views, unit, palette, stretch }: { detail: SessionDetail; views: readonly ThreadView[]; unit: Unit; palette: ModelPalette; stretch: Stretch | null }) {
	const rows = useMemo(() => modelRoles(d, unit, stretch), [d, unit, stretch])
	const efforts = useMemo(() => effortMix(d, stretch), [d, stretch])
	const main = views.find((v) => v.role !== 'subagent')
	const mainRows = main === undefined ? [] : stretchRows(d, main.rows, stretch)
	const switches = main === undefined ? 0 : mainRows.reduce((n, i, k) => (k > 0 && d.requests.rows.model[i] !== d.requests.rows.model[mainRows[k - 1]!] ? n + 1 : n), 0)
	const effortSwitches = mainRows.reduce((n, i, k) => (k > 0 && d.requests.rows.effort[i] !== d.requests.rows.effort[mainRows[k - 1]!] ? n + 1 : n), 0)
	if (rows.length === 0 && stretch === null) return null
	if (rows.length === 0)
		return (
			<section aria-label="Models">
				<SectionTitle>
					Models <InStretch />
				</SectionTitle>
				<NothingInStretch />
			</section>
		)
	return (
		<section aria-label="Models">
			<SectionTitle
				aside={
					(switches > 0 || effortSwitches > 0) && (
						<span className="tabular-nums">
							{switches > 0 && `▲ ${switches} model switch${switches === 1 ? '' : 'es'}`}
							{switches > 0 && effortSwitches > 0 && ' · '}
							{effortSwitches > 0 && `${effortSwitches} effort change${effortSwitches === 1 ? '' : 's'}`}
						</span>
					)
				}
			>
				Models {stretch !== null && <InStretch />}
			</SectionTitle>
			<ul className="flex flex-col gap-1 text-xs">
				{rows.map((r) => (
					<li key={`${r.model}|${r.role}`} className="grid grid-cols-[minmax(0,1fr)_auto_4.5rem] items-center gap-3">
						<span className="flex min-w-0 items-center gap-1.5">
							<Swatch color={palette.color(r.model)} ring={palette.ring(r.model)} />
							<span className="truncate">{modelLabel(r.model)}</span>
							<span className="text-muted-foreground">{r.role}</span>
						</span>
						<span className="text-muted-foreground tabular-nums">{r.requests.toLocaleString('en-US')} req</span>
						<Amount className="text-right font-medium" usd={r.usd} tokens={r.tokens} unit={unit} unpriced={r.unpriced} unpricedTokens={r.unpricedTokens} />
					</li>
				))}
			</ul>
			{efforts.length > 0 && (
				<div className="mt-2 text-xs text-muted-foreground">
					Effort: {efforts.map((e) => `${e.effort} ${Math.round(e.share * 100) || '<1'}%`).join(', ')}
				</div>
			)}
		</section>
	)
}

function SubagentsSection({ rows, unit, palette, onOpen }: { rows: ReturnType<typeof subagentRows>; unit: Unit; palette: ModelPalette; onOpen: (id: string) => void }) {
	const [all, setAll] = useState(false)
	const shown = all ? rows : rows.slice(0, 10)
	return (
		<section aria-label="Subagents">
			<SectionTitle>
				Subagents <Count>{rows.length}</Count>
			</SectionTitle>
			<table className="w-full table-fixed text-xs">
				<thead className="text-muted-foreground">
					<tr className="border-b">
						<th className="pb-1 text-left font-normal">Type, model, effort</th>
						<th className="w-[4.5rem] pb-1 text-right font-normal">Time</th>
						<th className="w-12 pb-1 text-right font-normal">Tools</th>
						<th className="w-[4.5rem] pb-1 text-right font-normal">{unit === 'usd' ? 'Cost' : 'Tokens'}</th>
					</tr>
				</thead>
				<tbody>
					{shown.map((r) => (
						<tr key={r.id} className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/60" onClick={() => onOpen(r.id)}>
							<td className="py-1.5 pr-2">
								<button type="button" className="flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left" onClick={(e) => {
									e.stopPropagation()
									onOpen(r.id)
								}}>
									{r.model !== null && <Swatch color={palette.color(r.model)} ring={palette.ring(r.model)} />}
									<span className="truncate">{r.type}</span>
								</button>
								<div className={cn('truncate text-muted-foreground', r.model !== null && 'pl-[14px]')}>{[r.model === null ? null : modelLabel(r.model), r.effort].filter(Boolean).join(' · ')}</div>
							</td>
							<td className="py-1.5 text-right tabular-nums">{formatDuration(r.ms)}</td>
							<td className="py-1.5 text-right tabular-nums">{r.tools.toLocaleString('en-US')}</td>
							<td className="py-1.5 text-right font-medium">
								<Amount usd={r.usd} tokens={r.tokens} unit={unit} unpriced={r.unpriced} />
							</td>
						</tr>
					))}
				</tbody>
			</table>
			<ShowMore shown={10} total={rows.length} open={all} onToggle={() => setAll((a) => !a)} />
		</section>
	)
}

function SkillsSection({ detail: d, stretch }: { detail: SessionDetail; stretch: Stretch | null }) {
	const rows = useMemo(() => skillUses(d, stretch), [d, stretch])
	const [all, setAll] = useState(false)
	if (rows.length === 0 && stretch === null) return null
	const top = Math.max(1, ...rows.map((r) => r.runs))
	return (
		<section aria-label="Skills in this session">
			<SectionTitle aside={<Chip title="Spend cannot be tied to one skill.">no cost</Chip>}>
				Skills {rows.length > 0 && <Count>{rows.reduce((n, r) => n + r.runs, 0).toLocaleString('en-US')} runs</Count>} {stretch !== null && <InStretch />}
			</SectionTitle>
			{rows.length === 0 ? (
				<NothingInStretch />
			) : (
				<ul className="flex flex-col">
					{(all ? rows : rows.slice(0, 7)).map((r) => (
						<li key={r.skill} className="grid grid-cols-[0.75rem_minmax(0,9rem)_minmax(0,1fr)_4.5rem_3.25rem] items-center gap-2 py-1 text-xs">
							<span />
							<span className="truncate font-mono text-[11.5px]" title={`/${r.skill}`}>/{r.skill}</span>
							<RowBar share={r.runs / top} />
							<span className="text-right tabular-nums">{r.requests.toLocaleString('en-US')} req</span>
							<span className="text-right text-muted-foreground tabular-nums">×{r.runs.toLocaleString('en-US')}</span>
						</li>
					))}
				</ul>
			)}
			<ShowMore shown={7} total={rows.length} open={all} onToggle={() => setAll((a) => !a)} />
		</section>
	)
}
