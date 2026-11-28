import type { ReactNode } from 'react'
import { Basis } from '@/shell/basis'
import { HARNESSES, harnessColor as kitHarnessColor, type Harness } from '@/charts/palette'
import type { Unit } from '@/shell/filters'
import { formatTokens, formatUsd } from '@/shell/format'
import { cn } from '@/lib/utils'
import { hasUnpriced, type Agg } from './model'

const HARNESS_LABEL: Readonly<Record<string, string>> = { claude: 'Claude', codex: 'Codex', gemini: 'Antigravity', opencode: 'opencode', pi: 'Pi' }
export const harnessLabel = (id: string): string => (Object.hasOwn(HARNESS_LABEL, id) ? HARNESS_LABEL[id]! : id)
export const harnessColor = (id: string): string => ((HARNESSES as readonly string[]).includes(id) ? kitHarnessColor(id as Harness) : 'var(--chart-ring)')

/** "opus-5-5" for "claude-opus-5-5"; other names as logged. */
export const modelLabel = (model: string): string => model.replace(/^claude-/, '')

/** "$1,061", "1.70B tok". */
export const amount = (a: Agg, unit: Unit): string => (unit === 'usd' ? formatUsd(a.usd) : formatTokens(a.tokens))
export const axisValue = (v: number, unit: Unit): string => (unit === 'usd' ? compactUsd(v) : compactTokens(v))

function compactTokens(v: number): string {
	for (const [size, suffix] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']] as const) if (v >= size) return `${Number((v / size).toFixed(v >= 10 * size ? 0 : 1))}${suffix}`
	return String(Math.round(v))
}

function compactUsd(v: number): string {
	if (v >= 1000) return `$${Number((v / 1000).toFixed(v >= 10_000 ? 0 : 1))}k`
	if (v >= 10 || v === 0) return `$${Math.round(v)}`
	return `$${v.toFixed(v >= 1 ? 1 : 2)}`
}

export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
	return (
		<div className="mb-2 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
			<h2 className="text-[13px] font-semibold tracking-[-0.005em]">{children}</h2>
			{aside}
		</div>
	)
}

/** A small text-only segmented control for a view inside a section. */
export function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (v: T) => void }) {
	return (
		<div role="group" aria-label={label} className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
			{options.map((o) => (
				<button
					key={o.value}
					type="button"
					aria-pressed={value === o.value}
					onClick={() => onChange(o.value)}
					className={cn(
						'h-6 rounded-md px-2 text-xs whitespace-nowrap transition-[background-color,color,box-shadow] duration-100 active:scale-[0.96]',
						value === o.value ? 'bg-background font-medium text-foreground shadow-[0_0_0_1px_var(--border),0_1px_2px_oklch(0_0_0/0.08)]' : 'text-muted-foreground hover:text-foreground',
					)}
				>
					{o.label}
				</button>
			))}
		</div>
	)
}

/** A line key for a chart legend: solid, dotted or dashed. */
export function LineKey({ dash, label, color }: { dash?: string; label: string; color: string }) {
	return (
		<span className="inline-flex items-center gap-1.5 whitespace-nowrap">
			<svg width="16" height="4" aria-hidden>
				<line x1="1" x2="15" y1="2" y2="2" stroke={color} strokeWidth="2" strokeDasharray={dash} strokeLinecap="round" />
			</svg>
			{label}
		</span>
	)
}

export function NoPrice({ tokens }: { tokens: number }) {
	return (
		<Basis kind="noPrice" explain="No price for these models, so they count in tokens.">
			no price, {formatTokens(tokens)}
		</Basis>
	)
}

/** Dollars that leave out some tokens: "+ no price, 12M tok" after the figure. Under half a token reads as none. */
export function AlsoUnpriced({ tokens }: { tokens: number }) {
	if (!hasUnpriced({ unpricedTokens: tokens })) return null
	return (
		<span className="ml-1.5 text-xs font-normal text-muted-foreground">
			+ <NoPrice tokens={tokens} />
		</span>
	)
}
