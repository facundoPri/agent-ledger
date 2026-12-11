import { ChevronRightIcon } from 'lucide-react'
import { createContext, useContext, useState, type ReactNode } from 'react'
import type { Unit } from '@/shell/filters'
import type { AddedSource } from './detail-model'
import { Basis } from '@/shell/basis'
import { formatTokens, formatUsd } from '@/shell/format'
import { cn } from '@/lib/utils'

/** "12.3K" without the unit word, for columns that say "tokens" once. */
export const tok = (n: number): string => formatTokens(n).replace(/ tok$/, '')

/** Dollars, or tokens in Tokens mode. No price is never $0: it shows its tokens with the no-price mark. */
export function Amount({ usd, tokens, unit, unpriced = 0, unpricedTokens, separate = false, className }: { usd: number | null; tokens: number; unit: Unit; unpriced?: number; unpricedTokens?: number; /** The caller shows the no-price mark itself. */ separate?: boolean; className?: string }) {
	if (unit === 'tokens') return <span className={cn('tabular-nums', className)}>{formatTokens(tokens)}</span>
	if (usd === null)
		return (
			<span className={cn('tabular-nums', className)}>
				<Basis kind="noPrice" explain="No price for these models: shown in tokens.">
					{formatTokens(tokens)}
				</Basis>
			</span>
		)
	return (
		<span className={cn('tabular-nums', className)}>
			{formatUsd(usd)}
			{unpriced > 0 && !separate && (
				<>
					{' '}
					<NoPrice unpriced={unpriced} unpricedTokens={unpricedTokens} />
				</>
			)}
		</span>
	)
}

/** The no-price mark with the tokens left out of the dollars. */
export function NoPrice({ unpriced, unpricedTokens }: { unpriced: number; unpricedTokens?: number }) {
	return (
		<Basis kind="noPrice" explain={`${unpriced.toLocaleString('en-US')} request${unpriced === 1 ? ' has' : 's have'} no price and ${unpriced === 1 ? 'is' : 'are'} left out of the dollars.`}>
			{unpricedTokens === undefined ? <span className="sr-only">some requests have no price</span> : <span className="text-[0.85em] font-normal text-muted-foreground">+{formatTokens(unpricedTokens)}</span>}
		</Basis>
	)
}

/** The level of section titles below: `h2` under the page's h1, `h3` in a detail shown beside the list under its h2. */
export const SectionLevel = createContext<'h2' | 'h3'>('h2')

const FoldState = createContext<{ open: boolean; toggle: () => void } | null>(null)

/** A secondary section that starts closed: its title (with its count) is the headline, the rest opens on a tap. */
export function Fold({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false)
	return (
		<FoldState.Provider value={{ open, toggle: () => setOpen((o) => !o) }}>
			<div className="fold" data-open={open || undefined}>
				{children}
			</div>
		</FoldState.Provider>
	)
}

export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
	const Heading = useContext(SectionLevel)
	const fold = useContext(FoldState)
	return (
		<div className="mb-2 flex min-w-0 items-baseline gap-2">
			<Heading className="text-[13px] font-semibold">
				{fold === null ? (
					children
				) : (
					<button type="button" aria-expanded={fold.open} onClick={fold.toggle} className="-ml-1 inline-flex min-h-7 items-center gap-1 rounded-sm pr-1 text-left hover:text-foreground/80">
						<ChevronRightIcon aria-hidden className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-150', fold.open && 'rotate-90')} />
						<span>{children}</span>
					</button>
				)}
			</Heading>
			{aside !== undefined && <div className="ml-auto flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground">{aside}</div>}
		</div>
	)
}

/** A count next to a title, quieter than it. */
export const Count = ({ children }: { children: ReactNode }) => <span className="text-xs font-normal text-muted-foreground tabular-nums">{children}</span>

export function Figure({ label, children }: { label: ReactNode; children: ReactNode }) {
	return (
		<div className="min-w-0">
			<div className="text-xs text-muted-foreground">{label}</div>
			<div className="truncate text-[17px] font-semibold tabular-nums tracking-[-0.01em]">{children}</div>
		</div>
	)
}

/** A thin bar for a row, its length a share of the largest row. */
export function RowBar({ share, className }: { share: number; className?: string }) {
	return (
		<div className={cn('h-1.5 min-w-0 rounded-full bg-[var(--chart-track)]', className)} aria-hidden>
			<div className="h-full rounded-full bg-[var(--chart-n2)]" style={{ width: `${Math.max(1.5, Math.min(1, share) * 100)}%` }} />
		</div>
	)
}

export function ShowMore({ shown, total, open, onToggle }: { shown: number; total: number; open: boolean; onToggle: () => void }) {
	if (total <= shown && !open) return null
	return (
		<button type="button" className="mt-0.5 inline-flex min-h-8 items-center rounded-sm text-[13px] text-muted-foreground hover:text-foreground" onClick={onToggle}>
			{open ? 'Show fewer' : `Show all ${total.toLocaleString('en-US')}`}
		</button>
	)
}

/** A placeholder block while a region loads: the region keeps its place, so nothing jumps when it lands. */
export function Pending({ height = 120, label }: { height?: number; label: string }) {
	return <div role="status" aria-label={label} className="animate-pulse rounded-md bg-[var(--chart-track)]" style={{ height }} />
}

export function Note({ children, role }: { children: ReactNode; role?: 'alert' }) {
	return (
		<p role={role} className="py-6 text-sm text-muted-foreground">
			{children}
		</p>
	)
}

/** A short mark next to a number or a title. Its meaning is in the tooltip, never in a sentence on screen. */
export function Chip({ children, title }: { children: ReactNode; title?: string }) {
	const className = 'inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-px text-[11px] whitespace-nowrap text-muted-foreground'
	if (title === undefined) return <span className={className}>{children}</span>
	return (
		<Basis kind="term" explain={title} className={cn(className, 'no-underline')}>
			{children}
		</Basis>
	)
}

/** A term with its definition in a tooltip (the text rule: definitions never sit on screen). */
export const Term = ({ children, explain }: { children: ReactNode; explain: string }) => (
	<Basis kind="term" explain={explain}>
		{children}
	</Basis>
)

/** What the `~` on a call's tokens says, in the call drawer and in the Tools section alike. */
export const OUT_EXPLAIN = 'Estimated from the number of characters in the result. The text is not kept.'
export const CARRY_EXPLAIN = 'What later requests paid to read it from cache, until the next compaction.'
export const IN_EXPLAIN = "From the characters of the call's arguments. The text is not kept."

/** Label and value pairs in a drawer; a `null` or `false` row is left out. */
export function Facts({ rows }: { rows: readonly (readonly [ReactNode, ReactNode] | null | false)[] }) {
	return (
		<dl className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-x-3 gap-y-1.5">
			{rows.filter((r): r is readonly [ReactNode, ReactNode] => Array.isArray(r)).map(([k, v], i) => (
				<div key={i} className="contents">
					<dt className="text-muted-foreground">{k}</dt>
					<dd className="min-w-0 break-words tabular-nums">{v}</dd>
				</div>
			))}
		</dl>
	)
}

export const Block = ({ title, children }: { title: ReactNode; children: ReactNode }) => (
	<section className="mt-4 first:mt-0">
		<h3 className="mb-1.5 text-xs font-semibold">{title}</h3>
		{children}
	</section>
)

/** A context source in the unit: tokens, or the dollars of carrying them. */
export function AddedAmount({ source: a, unit }: { source: AddedSource; unit: Unit }) {
	if (unit === 'tokens') return <span className="text-right tabular-nums">{tok(a.tokens)}</span>
	return <Amount className="text-right" usd={a.usd} tokens={a.tokens} unit={unit} unpriced={a.unpriced} unpricedTokens={a.unpricedTokens} />
}
