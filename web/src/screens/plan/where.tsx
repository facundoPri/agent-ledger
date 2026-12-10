import { ChevronRightIcon } from 'lucide-react'
import type { ModelPalette } from '@/charts/palette'
import { Swatch } from '@/charts/base'
import type { IsoDay, Unit } from '@/shell/filters'
import { formatTokens } from '@/shell/format'
import type { SessionsPart } from '../../../../src/engine/snapshot.ts'
import { addRow, aggBy, emptyAgg, hasUnpriced, matches, measure, type Agg, type UsageFilter, type UsageRow } from './model'
import { sessionLabel } from '../sessions/list-model'
import { SectionTitle, amount, modelLabel } from './ui'

interface Item {
	key: string
	label: string
	agg: Agg
	href?: string
	swatch?: { color: string; ring: boolean }
}

const pad = (n: number) => String(n).padStart(2, '0')
const dayOf = (ms: number) => {
	const d = new Date(ms)
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` as IsoDay
}

/** The costliest sessions in the filter, by when they started. */
export function topSessions(part: SessionsPart, filter: UsageFilter, unit: Unit, n: number): Item[] {
	const s = part.sessions
	const out: Item[] = []
	for (let i = 0; i < s.id.length; i += 1) {
		const repo = part.dims.repo[s.repo[i]!] ?? null
		const tokens = s.uncached[i]! + s.output[i]! + s.cacheRead[i]! + s.cacheWrite[i]!
		const row: UsageRow = { day: dayOf(s.start[i]!), harness: part.dims.harness[s.harness[i]!]!, subscription: null, model: '', repo, input: s.uncached[i]!, output: s.output[i]!, cacheRead: s.cacheRead[i]!, cacheWrite: s.cacheWrite[i]!, usd: s.usd[i] ?? null, unpriced: tokens > 0 ? s.unpricedTokens[i]! / tokens : 0 }
		if (!matches(row, filter)) continue
		const id = s.id[i]!
		const agg = addRow(emptyAgg(), row)
		out.push({ key: id, label: sessionLabel({ repo, worktree: part.dims.worktree[s.worktree[i]!] ?? null, folder: part.dims.folder[s.folder[i]!] ?? null, prs: s.prs[i]!.map((p) => part.dims.pr[p]).filter((p): p is string => p !== null && p !== undefined) }), agg, href: `#sessions/${encodeURIComponent(id)}` })
	}
	return out
		.filter((x) => measure(x.agg, unit) > 0)
		.sort((a, b) => measure(b.agg, unit) - measure(a.agg, unit) || b.agg.tokens - a.agg.tokens)
		.slice(0, n)
}

function top(rows: readonly UsageRow[], key: (r: UsageRow) => string, unit: Unit, n: number): { key: string; agg: Agg }[] {
	return [...aggBy(rows, key)]
		.map(([k, agg]) => ({ key: k, agg }))
		.filter((x) => measure(x.agg, unit) > 0)
		.sort((a, b) => measure(b.agg, unit) - measure(a.agg, unit) || b.agg.tokens - a.agg.tokens)
		.slice(0, n)
}

/** At 900 px and wider: the top 3 models, repos and sessions, each the door to its screen. `sessions` is null until its part lands. */
export function WhereItWent({ rows, sessions, filter, unit, palette }: { rows: readonly UsageRow[]; sessions: SessionsPart | null; filter: UsageFilter; unit: Unit; palette: ModelPalette }) {
	const inFilter = rows.filter((r) => matches(r, filter))
	const models: Item[] = top(inFilter, (r) => r.model, unit, 3).map((m) => ({ ...m, label: modelLabel(m.key), swatch: { color: palette.color(m.key), ring: palette.ring(m.key) } }))
	const repos: Item[] = top(inFilter, (r) => r.repo ?? '', unit, 3).map((m) => ({ ...m, label: m.key === '' ? 'Others' : m.key }))
	return (
		<section aria-label="Where it went">
			<SectionTitle>Where it went</SectionTitle>
			<div className="grid min-w-0 grid-cols-3 gap-x-8">
				<Column title="Models" href="#models" items={models} unit={unit} />
				<Column title="Repos" href="#repos" items={repos} unit={unit} />
				<Column title="Sessions" href="#sessions" items={sessions === null ? null : topSessions(sessions, filter, unit, 3)} unit={unit} />
			</div>
		</section>
	)
}

function Column({ title, href, items, unit }: { title: string; href: string; items: readonly Item[] | null; unit: Unit }) {
	const max = Math.max(1e-9, ...(items ?? []).map((i) => measure(i.agg, unit)))
	return (
		<div className="min-w-0">
			<a href={href} className="mb-1 inline-flex items-center gap-0.5 rounded-sm text-xs font-semibold hover:underline">
				{title}
				<ChevronRightIcon aria-hidden className="size-3.5 opacity-60" />
			</a>
			{items === null && <div aria-hidden className="mt-1 h-16 rounded-md bg-muted" />}
			{items?.length === 0 && <p className="text-xs text-muted-foreground">Nothing in this range.</p>}
			{items?.map((i) => {
				const label = (
					<span className="flex min-w-0 items-center gap-1.5">
						{i.swatch !== undefined && <Swatch color={i.swatch.color} ring={i.swatch.ring} />}
						<span className="truncate" title={i.label}>
							{i.label}
						</span>
					</span>
				)
				return (
					<div key={i.key} className="grid items-center gap-x-2 py-[3px] text-xs" style={{ gridTemplateColumns: 'minmax(0,9rem) minmax(0,1fr) auto' }}>
						{i.href === undefined ? (
							label
						) : (
							<a href={i.href} className="min-w-0 rounded-sm hover:underline">
								{label}
							</a>
						)}
						<span className="h-1.5 rounded-full bg-[var(--chart-n2)]" style={{ width: `${Math.max(4, (measure(i.agg, unit) / max) * 100)}%` }} />
						<span className="text-right tabular-nums" title={unit === 'usd' && hasUnpriced(i.agg) ? `Leaves out ${formatTokens(i.agg.unpricedTokens)} with no price` : undefined}>
							{amount(i.agg, unit)}
							{unit === 'usd' && hasUnpriced(i.agg) && (
								<>
									<sup aria-hidden className="ml-0.5 text-muted-foreground">◌</sup>
									<span className="sr-only">, leaves out {formatTokens(i.agg.unpricedTokens)} with no price</span>
								</>
							)}
						</span>
					</div>
				)
			})}
		</div>
	)
}
