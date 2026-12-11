import { CheckIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Basis } from './basis'
import { isWindowPreset, parseIsoDay, RANGE_PRESETS, type Filters, type IsoDay, type OpenWindows, type RepoFilter } from './filters'
import { formatTokens, formatUsd } from './format'
import { activeHarnesses, firstDay, harnessColor, repoSpend, type ResolvedFilters, type ShellSnapshot } from './snapshot'

export interface FieldProps {
	readonly snapshot: ShellSnapshot
	readonly today: IsoDay
	readonly filters: Filters
	readonly resolved: ResolvedFilters
	/** With a window preset, the spend cut to the window, so the repo list matches the screens. */
	readonly windowSnapshot?: ShellSnapshot | null
	/** The plan's open windows: a window preset shows only while its window is open. */
	readonly windows: OpenWindows
	readonly onChange: (patch: Partial<Filters>) => void
}

export function FieldTitle({ children }: { children: ReactNode }) {
	return <div className="mb-2 text-xs font-medium text-muted-foreground">{children}</div>
}

export function RangeField({ snapshot, today, filters, resolved, windows, onChange }: FieldProps) {
	const from = resolved.range.from ?? firstDay(snapshot) ?? today
	const to = resolved.range.to
	const clamp = (day: IsoDay) => (day > today ? today : day)
	return (
		<div>
			<div role="group" aria-label="Range presets" className="flex flex-wrap gap-1.5">
				{RANGE_PRESETS.filter((p) => !isWindowPreset(p.id) || windows[p.id] !== null).map((p) => {
					const on = filters.range.kind === 'preset' && filters.range.preset === p.id
					return (
						<button
							key={p.id}
							type="button"
							aria-pressed={on}
							onClick={() => onChange({ range: { kind: 'preset', preset: p.id } })}
							className={cn('h-8 rounded-md border px-2.5 text-[13px] transition-[background-color,color] duration-100 max-[900px]:h-[34px]', on ? 'border-foreground bg-foreground text-background' : 'bg-background hover:bg-accent')}
						>
							{p.label}
						</button>
					)
				})}
			</div>
			<div className="mt-3 grid grid-cols-2 gap-2">
				<DateInput label="From" value={from} max={today} onPick={(day) => onChange({ range: { kind: 'exact', from: clamp(day), to } })} />
				<DateInput label="To" value={to} max={today} onPick={(day) => onChange({ range: { kind: 'exact', from, to: clamp(day) } })} />
			</div>
		</div>
	)
}

function DateInput({ label, value, max, onPick }: { label: string; value: string; max: IsoDay; onPick: (day: IsoDay) => void }) {
	return (
		<label className="min-w-0 text-xs text-muted-foreground">
			{label}
			<input
				type="date"
				value={value}
				max={max}
				onChange={(e) => {
					const day = parseIsoDay(e.target.value)
					if (day !== null) onPick(day)
				}}
				className="mt-1 block h-8 w-full min-w-0 rounded-md border bg-background px-2 text-[13px] text-foreground [color-scheme:light] max-[900px]:h-[34px] dark:[color-scheme:dark]"
			/>
		</label>
	)
}

export function HarnessField({ snapshot, today, resolved, onChange }: FieldProps) {
	const active = activeHarnesses(snapshot, today)
	const selected = resolved.harnesses
	const toggle = (id: string) => {
		const next = new Set(selected)
		if (next.has(id)) next.delete(id)
		else next.add(id)
		if (next.size > 0) onChange({ harnesses: snapshot.harnesses.map((h) => h.id).filter((h) => next.has(h)) })
	}
	return (
		<fieldset className="min-w-0">
			<legend className="sr-only">Harness</legend>
			{snapshot.harnesses.map((h) => {
				const on = selected.has(h.id)
				return (
					<label key={h.id} className="flex min-h-9 min-w-0 cursor-pointer items-center gap-2 rounded-md px-1 hover:bg-accent">
						<input type="checkbox" checked={on} disabled={on && selected.size === 1} onChange={() => toggle(h.id)} className="size-4 shrink-0 accent-foreground" />
						<span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: harnessColor(h.id) }} />
						<span className="shrink-0">{h.label}</span>
						<span className="min-w-0 flex-1 truncate text-right text-muted-foreground" title={h.subscriptions.join(', ')}>
							{active.has(h.id) ? h.subscriptions.join(', ') : 'no activity in 30 days'}
						</span>
					</label>
				)
			})}
		</fieldset>
	)
}

const sameRepo = (a: RepoFilter, b: RepoFilter) => a.kind === b.kind && (a.kind !== 'repo' || (b.kind === 'repo' && a.id === b.id))

export function RepoField({ snapshot, windowSnapshot, resolved, onChange }: FieldProps) {
	const spent = repoSpend(windowSnapshot ?? snapshot, resolved.range, resolved.harnesses, resolved.unit)
	const chosen = resolved.repo
	// A chosen repo idle in this range still shows, at zero, so the reader sees why the screens are empty.
	const rows =
		chosen.kind === 'all' || spent.some((r) => sameRepo(r.repo, chosen))
			? spent
			: [...spent, { repo: chosen, label: chosen.kind === 'others' ? 'Others outside any repo' : chosen.id, usd: 0, unpricedTokens: 0, tokens: 0 }]
	const measure = (r: (typeof rows)[number]) => (resolved.unit === 'usd' ? r.usd : r.tokens)
	const top = Math.max(1, ...rows.map(measure))
	const option = (repo: RepoFilter, label: string, value: ReactNode, share: number | null) => {
		const on = sameRepo(resolved.repo, repo)
		return (
			<div key={label} className="grid min-h-9 min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-md px-1 hover:bg-accent">
				<button type="button" aria-pressed={on} onClick={() => onChange({ repo })} className="grid min-h-9 min-w-0 grid-cols-[1rem_minmax(0,1fr)_3.5rem] items-center gap-2 text-left">
					<span className="flex size-4 items-center justify-center">{on && <CheckIcon aria-hidden className="size-4" strokeWidth={2.5} />}</span>
					<span className={cn('truncate', on && 'font-medium')}>{label}</span>
					<span aria-hidden className="h-1.5 rounded-full">
						{share !== null && <span className="block h-full rounded-full bg-muted-foreground/60" style={{ width: `${Math.max(4, share * 100)}%` }} />}
					</span>
				</button>
				<span className="num min-w-[4.5rem] text-right whitespace-nowrap text-muted-foreground">{value}</span>
			</div>
		)
	}
	return (
		<div role="group" aria-label="Repository" className="min-w-0">
			{option({ kind: 'all' }, 'All repos', null, null)}
			{rows.map((r) =>
				option(
					r.repo,
					r.label,
					resolved.unit === 'tokens' || r.tokens === 0 ? formatTokens(r.tokens) : r.usd > 0 ? formatUsd(r.usd) : <Basis kind="noPrice" explain={`No price for these models. ${formatTokens(r.unpricedTokens)} in range.`}>no price</Basis>,
					measure(r) / top,
				),
			)}
			{rows.length === 0 && <div className="px-1 py-2 text-muted-foreground">No repos in this range</div>}
		</div>
	)
}
