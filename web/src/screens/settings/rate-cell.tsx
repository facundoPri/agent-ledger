import { useEffect, useId, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { formatDay, formatRate, MAX_RATE, parseRate, type RateCell } from './prices-model'
import type { SaveOutcome } from './use-prices'

type Mode = { readonly kind: 'view' } | { readonly kind: 'edit'; readonly draft: string; readonly error: string | null } | { readonly kind: 'saving'; readonly value: number | null }

const INVALID = `0 to ${MAX_RATE.toLocaleString('en-US')}`

function describe(cell: RateCell, label: string): string {
	const what = cell.value === null ? 'no price' : `$${formatRate(cell.value)} per 1M tokens`
	const mark = cell.override !== null ? `, edited ${formatDay(cell.override.setAt)}${cell.table === null ? '' : `, table $${formatRate(cell.table)}`}` : cell.derived ? ', estimated from another rate' : ''
	return `${label}: ${what}${mark}`
}

/**
 * One rate, edited in place. Click to edit; Enter or leaving the field saves, Escape cancels. An empty field returns
 * the rate to the table. A value the worker or the parser refuses keeps the field open with the reason under it.
 */
export function RateCellView({ cell, label, disabled, onSave }: { cell: RateCell; label: string; disabled: boolean; onSave: (value: number | null) => Promise<SaveOutcome> }) {
	const [mode, setMode] = useState<Mode>({ kind: 'view' })
	const input = useRef<HTMLInputElement>(null)
	const errorId = useId()
	const done = useRef(false)

	useEffect(() => {
		if (mode.kind !== 'edit') return
		input.current?.focus()
		done.current = false
	}, [mode.kind])

	const commit = async (draft: string) => {
		if (done.current) return
		const parsed = parseRate(draft)
		if (!parsed.ok) {
			setMode({ kind: 'edit', draft, error: INVALID })
			return
		}
		done.current = true
		if (parsed.value === cell.value && (parsed.value !== null || cell.override === null)) {
			setMode({ kind: 'view' })
			return
		}
		setMode({ kind: 'saving', value: parsed.value ?? cell.table })
		const outcome = await onSave(parsed.value)
		setMode(outcome.ok ? { kind: 'view' } : { kind: 'edit', draft, error: outcome.message })
	}

	if (mode.kind === 'edit') {
		return (
			<span className="relative inline-flex w-full justify-end">
				<input
					ref={input}
					aria-label={label}
					aria-invalid={mode.error !== null}
					aria-describedby={mode.error === null ? undefined : errorId}
					inputMode="decimal"
					autoComplete="off"
					spellCheck={false}
					value={mode.draft}
					placeholder={cell.table === null ? '' : formatRate(cell.table)}
					onChange={(e) => setMode({ kind: 'edit', draft: e.target.value, error: null })}
					onFocus={(e) => e.currentTarget.select()}
					onBlur={() => void commit(mode.draft)}
					onKeyDown={(e) => {
						if (e.key === 'Enter') {
							e.preventDefault()
							void commit(mode.draft)
						} else if (e.key === 'Escape') {
							e.preventDefault()
							done.current = true
							setMode({ kind: 'view' })
						}
					}}
					className={cn(
						'num h-7 w-full min-w-0 rounded-md border bg-background px-1.5 text-right text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
						mode.error !== null && 'border-[var(--chart-crit)] focus-visible:ring-[var(--chart-crit)]/30',
					)}
				/>
				{mode.error !== null && (
					<span id={errorId} role="alert" className="absolute top-full right-0 z-10 mt-0.5 whitespace-nowrap rounded-sm bg-background px-1 text-[11px] leading-4 text-[var(--chart-crit)]">
						{mode.error}
					</span>
				)}
			</span>
		)
	}

	const saving = mode.kind === 'saving'
	const value = saving ? mode.value : cell.value
	const edited = saving ? true : cell.override !== null
	return (
		<button
			type="button"
			disabled={disabled || saving}
			aria-label={describe(cell, label)}
			title={describe(cell, label)}
			data-edited={edited || undefined}
			onClick={() => setMode({ kind: 'edit', draft: cell.override === null ? '' : formatRate(cell.override.usdPerMTok), error: null })}
			className={cn(
				'num inline-flex h-7 w-full items-center justify-end gap-1 rounded-md px-1.5 text-[13px] whitespace-nowrap transition-[background-color,opacity] duration-100 enabled:hover:bg-muted enabled:active:scale-[0.96] disabled:cursor-default',
				saving && 'opacity-60',
				value === null && 'text-muted-foreground',
			)}
		>
			{edited && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-foreground" />}
			{value === null ? (
				<span aria-hidden className="inline-block w-6 border-b border-dashed border-current/60" />
			) : (
				<span>
					{!edited && cell.derived && <span aria-hidden>~</span>}
					{formatRate(value)}
				</span>
			)}
		</button>
	)
}
