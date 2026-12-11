import { useState, type ReactNode } from 'react'
import type { Unit } from '@/shell/filters'
import { harnessColor } from '@/shell/snapshot'
import { routeHref } from '@/shell/route'
import { Basis } from '@/shell/basis'
import { Swatch } from '@/charts/base'
import { cn } from '@/lib/utils'
import { modelLabel } from '@/shell/format'
import type { ModelPalette } from '@/charts/palette'
import { barValue, formatDuration, SORTS, sessionLabel, shortDateTime, type SessionRow, type SessionSort, type SkillRow, type TopRan } from './list-model'
import { Amount, Chip, Count, NoPrice, RowBar, SectionTitle, ShowMore } from './ui'

const PAGE = 12

const SORT_TITLE: Record<SessionSort, (unit: Unit) => string> = {
	spend: (unit) => `Sessions by ${unit === 'usd' ? 'spend' : 'tokens'}`,
	newest: () => 'Newest sessions',
	active: () => 'Sessions by active time',
}

export function Ranking({ rows, unit, sort, onSort, palette, selected, total }: { rows: readonly SessionRow[]; unit: Unit; sort: SessionSort; onSort: (sort: SessionSort) => void; palette: ModelPalette; selected: string | null; total: { usd: number | null; tokens: number; unpriced: number; unpricedTokens: number } }) {
	const [open, setOpen] = useState(false)
	const shown = open ? rows : rows.slice(0, PAGE)
	const max = Math.max(...rows.map((r) => barValue(r, unit, sort)), 1)
	const title = SORT_TITLE[sort](unit)
	return (
		<section aria-label={title}>
			<SectionTitle aside={<Chip title="A session counts whole, every day it ran, when any of it falls in the range. Plan and Models count only the days in the range.">whole</Chip>}>
				{title}{' '}
				<Count>
					{rows.length.toLocaleString('en-US')} · <Amount usd={total.usd} tokens={total.tokens} unit={unit} unpriced={total.unpriced} unpricedTokens={total.unpricedTokens} />
				</Count>
			</SectionTitle>
			<div role="group" aria-label="Sort sessions" className="mb-1.5 flex gap-3 text-xs">
				{SORTS.map((s) => (
					<button key={s.id} type="button" aria-pressed={s.id === sort} onClick={() => onSort(s.id)} className={cn('rounded-sm', s.id === sort ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
						{s.label}
					</button>
				))}
			</div>
			<ol className="-mx-2 flex flex-col">
				{shown.map((row, i) => {
					const noPrice = unit === 'usd' && row.usd !== null && row.unpriced > 0
					return (
						<li key={row.id}>
							{/* The link stretches over the row; the amount sits above it, so its no-price mark stays a button of its own. */}
							<div className={cn('relative grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-baseline gap-x-1.5 rounded-md px-2 py-1.5 hover:bg-muted/60', row.id === selected && 'bg-muted')}>
								<span className="text-right text-[11px] text-muted-foreground tabular-nums">{i + 1}</span>
								<a
									href={routeHref({ kind: 'session', id: row.id })}
									aria-current={row.id === selected ? 'page' : undefined}
									className="truncate text-[13px] font-medium outline-none before:absolute before:inset-0 before:rounded-md focus-visible:before:ring-2 focus-visible:before:ring-ring"
								>
									{sessionLabel(row)}
								</a>
								<Amount className="pointer-events-none text-[13px] font-semibold [&_button]:pointer-events-auto [&_button]:relative" usd={row.usd} tokens={row.tokens} unit={unit} unpriced={row.unpriced} unpricedTokens={row.unpricedTokens} separate />
								<span />
								<RowBar className="col-span-2 my-1" share={barValue(row, unit, sort) / max} />
								<span />
								<span className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-muted-foreground [&>*]:whitespace-nowrap">
									<span className="inline-flex max-w-full items-center gap-1.5">
										<Swatch color={harnessColor(row.harness)} />
										{row.repo !== null && <span className="truncate">{row.repo.split('/').at(-1)}</span>}
									</span>
									<span>{shortDateTime(row.start)}</span>
									<span className="tabular-nums">{formatDuration(row.activeMs)} active</span>
									<span className="inline-flex items-center gap-1.5">
										<Swatch color={palette.color(row.topModel)} ring={palette.ring(row.topModel)} />
										{modelLabel(row.topModel)}
									</span>
									{row.requests > 0 && <span className="tabular-nums">{row.requests.toLocaleString('en-US')} req</span>}
									{row.subagents > 0 && <span className="tabular-nums">{row.subagents} subagent{row.subagents === 1 ? '' : 's'}</span>}
									{row.cacheShare !== null && <span className="tabular-nums">{Math.round(row.cacheShare * 100)}% cached</span>}
									{row.rebuilds > 0 && (
										<span className="tabular-nums" title={`${row.rebuilds} cache rebuild${row.rebuilds === 1 ? '' : 's'}`}>
											▼ {row.rebuilds}
										</span>
									)}
									{noPrice && (
										<span className="inline-flex items-center">
											<NoPrice unpriced={row.unpriced} unpricedTokens={row.unpricedTokens} />
										</span>
									)}
									{row.topClass !== null && <span className="truncate">mostly {row.topClass}</span>}
								</span>
							</div>
						</li>
					)
				})}
			</ol>
			<ShowMore shown={PAGE} total={rows.length} open={open} onToggle={() => setOpen((o) => !o)} />
		</section>
	)
}

export function TopTenRan({ rows, rest, picked, onPick }: { rows: readonly TopRan[]; rest: number; picked: string | null; onPick: (key: string | null) => void }) {
	if (rows.length === 0) return null
	return (
		<section aria-label="What the top 10 ran">
			<SectionTitle aside={<Chip title="A tool counts for a session when it took at least 10% of that session's tool time. Counts of sessions, not cost.">≥ 10% of tool time</Chip>}>What the top 10 ran</SectionTitle>
			<table className="w-full table-fixed text-xs">
				<thead className="text-muted-foreground">
					<tr>
						<th className="pb-1 text-left font-normal" />
						<th className="w-[7.5rem] pb-1 text-left font-normal">top 10</th>
						<th className="w-[4.5rem] pb-1 text-right font-normal">other {rest}</th>
					</tr>
				</thead>
				<tbody>
					{rows.map((r) => {
						const on = picked === r.process.key
						return (
							<tr key={r.process.key} className={cn('cursor-pointer hover:bg-muted/60', on && 'bg-muted')} onClick={() => onPick(on ? null : r.process.key)}>
								<td className="truncate py-1 pr-2">
									<button type="button" aria-pressed={on} className="max-w-full truncate rounded-sm text-left">
										{r.process.label}
									</button>
								</td>
								<td className="py-1" aria-label={`${r.top.filter(Boolean).length} of 10`}>
									<span className="flex gap-[3px]" aria-hidden>
										{r.top.map((ran, i) => (
											<span key={i} className={cn('size-[8px] rounded-full', ran ? 'bg-foreground' : 'shadow-[inset_0_0_0_1px_var(--chart-axis)]')} />
										))}
									</span>
								</td>
								<td className="py-1 text-right tabular-nums">{r.restShare === null ? '–' : `${Math.round(r.restShare * 100)}%`}</td>
							</tr>
						)
					})}
				</tbody>
			</table>
		</section>
	)
}

/** `days`: a mark when the range is a window, since skill runs are kept by day. */
export function SkillsTable({ rows, days }: { rows: readonly SkillRow[]; days?: ReactNode }) {
	const [open, setOpen] = useState(false)
	if (rows.length === 0) return null
	const shown = open ? rows : rows.slice(0, 6)
	return (
		<section aria-label="Skills">
			<SectionTitle
				aside={
					<span className="flex items-center gap-2 text-xs text-muted-foreground">
						{days}
						<Chip title="A skill's cost cannot be attributed: its call lasts milliseconds and the requests after it are shared work.">no cost</Chip>
					</span>
				}
			>
				Skills
			</SectionTitle>
			<table className="w-full table-fixed text-xs">
				<thead className="text-muted-foreground">
					<tr>
						<th className="pb-1 text-left font-normal">Skill</th>
						<th className="w-11 pb-1 text-right font-normal">Runs</th>
						<th className="w-[3.75rem] pb-1 text-right font-normal">Sessions</th>
						<th className="w-[7.5rem] pb-1 text-right font-normal">
							<Basis kind="ceiling" explain="Time from a run's first request to its last. Shown as the top of its duration bucket, so the real time is at most this.">active p50 / p90</Basis>
						</th>
					</tr>
				</thead>
				<tbody>
					{shown.map((r) => (
						<tr key={r.skill}>
							<td className="truncate py-1 pr-2" title={`/${r.skill}`}>
								/{r.skill}
							</td>
							<td className="py-1 text-right tabular-nums">{r.runs}</td>
							<td className="py-1 text-right tabular-nums">{r.sessions}</td>
							<td className="py-1 text-right whitespace-nowrap tabular-nums">
								{r.p50 === null ? '–' : formatDuration(r.p50)} / {r.p90 === null ? '–' : formatDuration(r.p90)}
							</td>
						</tr>
					))}
				</tbody>
			</table>
			<ShowMore shown={6} total={rows.length} open={open} onToggle={() => setOpen((o) => !o)} />
		</section>
	)
}

