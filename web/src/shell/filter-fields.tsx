import { CheckIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Basis } from './basis'
import { parseIsoDay, RANGE_PRESETS, resolveRange, type Filters, type IsoDay, type RepoFilter } from './filters'
import { formatTokens, formatUsd } from './format'
import { activeHarnesses, harnessColor, repoSpend, selectedHarnesses, type ShellSnapshot } from './snapshot'

export interface FieldProps {
	readonly snapshot: ShellSnapshot
	readonly today: IsoDay
	readonly filters: Filters
	readonly onChange: (patch: Partial<Filters>) => void
}

export function FieldTitle({ children }: { children: ReactNode }) {
	return <div className="mb-2 text-xs font-medium text-muted-foreground">{children}</div>
}

export function RangeField({ today, filters, onChange }: FieldProps) {
	const current = resolveRange(filters.range, today)
	return (
		<div>
			<div role="radiogroup" aria-label="Range" className="flex flex-wrap gap-1.5">
				{RANGE_PRESETS.map((p) => {
					const on = filters.range.kind === 'preset' && filters.range.preset === p.id
					return (
						<button
							key={p.id}
							type="button"
							role="radio"
							aria-checked={on}
							onClick={() => onChange({ range: { kind: 'preset', preset: p.id } })}
							className={cn('h-8 rounded-md border px-2.5 text-[13px] transition-[background-color,color] duration-100', on ? 'border-foreground bg-foreground text-background' : 'bg-background hover:bg-accent')}
						>
							{p.label}
						</button>
					)
				})}
			</div>
			<div className="mt-3 grid grid-cols-2 gap-2">
				<DateInput label="From" value={current.from ?? ''} max={today} onPick={(from) => onChange({ range: { kind: 'exact', from, to: current.to } })} />
				<DateInput label="To" value={current.to} max={today} onPick={(to) => onChange({ range: { kind: 'exact', from: current.from ?? to, to } })} />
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
				className="mt-1 block h-8 w-full min-w-0 rounded-md border bg-background px-2 text-[13px] text-foreground"
			/>
		</label>
	)
}

export function HarnessField({ snapshot, today, filters, onChange }: FieldProps) {
	const active = activeHarnesses(snapshot, today)
	const selected = selectedHarnesses(snapshot, filters, today)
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
						<span className="min-w-0 flex-1 truncate text-right text-muted-foreground">{active.has(h.id) ? h.subscriptions.join(', ') : 'no activity in 30 days'}</span>
					</label>
				)
			})}
		</fieldset>
	)
}

const sameRepo = (a: RepoFilter, b: RepoFilter) => a.kind === b.kind && (a.kind !== 'repo' || (b.kind === 'repo' && a.id === b.id))

export function RepoField({ snapshot, today, filters, onChange }: FieldProps) {
	const rows = repoSpend(snapshot, resolveRange(filters.range, today), selectedHarnesses(snapshot, filters, today), filters.unit)
	const measure = (r: (typeof rows)[number]) => (filters.unit === 'usd' ? r.usd : r.tokens)
	const top = Math.max(1, ...rows.map(measure))
	const option = (repo: RepoFilter, label: string, value: ReactNode, share: number | null) => {
		const on = sameRepo(filters.repo, repo)
		return (
			<div key={label} className="grid min-h-9 min-w-0 grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-2 rounded-md px-1 hover:bg-accent">
				<button type="button" role="radio" aria-checked={on} onClick={() => onChange({ repo })} className="grid min-h-9 min-w-0 grid-cols-[1rem_minmax(0,1fr)_3.5rem] items-center gap-2 text-left">
					<span className="flex size-4 items-center justify-center">{on && <CheckIcon className="size-4" strokeWidth={2.5} />}</span>
					<span className={cn('truncate', on && 'font-medium')}>{label}</span>
					<span aria-hidden className="h-1.5 rounded-full">
						{share !== null && <span className="block h-full rounded-full bg-muted-foreground/60" style={{ width: `${Math.max(4, share * 100)}%` }} />}
					</span>
				</button>
				<span className="num text-right text-muted-foreground">{value}</span>
			</div>
		)
	}
	return (
		<div role="radiogroup" aria-label="Repository" className="min-w-0">
			{option({ kind: 'all' }, 'All repos', null, null)}
			{rows.map((r) =>
				option(
					r.repo,
					r.label,
					filters.unit === 'tokens' ? formatTokens(r.tokens) : r.usd > 0 ? formatUsd(r.usd) : <Basis kind="noPrice" explain={`No price for these models. ${formatTokens(r.unpricedTokens)} in range.`}>no price</Basis>,
					measure(r) / top,
				),
			)}
			{rows.length === 0 && <div className="px-1 py-2 text-muted-foreground">No repos in this range</div>}
		</div>
	)
}
