import { useEffect, useId, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { formatDay, formatRate, MAX_RATE, parseRate, type RateCell } from './prices-model'
import type { SaveOutcome } from './use-prices'

/** `seed` is what the field opened with: leaving it unchanged sends nothing. `failed` is set after the worker refused a save. */
type Mode =
	| { readonly kind: 'view' }
	| { readonly kind: 'edit'; readonly seed: string; readonly draft: string; readonly error: string | null; readonly failed: boolean }
	| { readonly kind: 'saving'; readonly value: number | null }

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
	const button = useRef<HTMLButtonElement>(null)
	const errorId = useId()
	const done = useRef(false)
	/** Enter or Escape closed the field: give focus back to the cell, so the keyboard stays in the table. */
	const refocus = useRef(false)

	useEffect(() => {
		if (mode.kind === 'edit') {
			input.current?.focus()
			done.current = false
		} else if (mode.kind === 'view' && refocus.current) {
			refocus.current = false
			// Only when nothing else took focus while the save ran.
			if (document.activeElement === null || document.activeElement === document.body) button.current?.focus()
		}
	}, [mode.kind])

	// The file turned unreadable while the field was open: close it, the chip says why.
	useEffect(() => {
		if (disabled && mode.kind === 'edit') setMode({ kind: 'view' })
	}, [disabled, mode.kind])

	const commit = async (edit: Extract<Mode, { kind: 'edit' }>, how: 'enter' | 'blur') => {
		if (done.current) return
		if (how === 'enter') refocus.current = true
		// After a refused save, leaving the field cancels; only Enter retries.
		if (edit.draft === edit.seed || (edit.failed && how === 'blur')) {
			done.current = true
			setMode({ kind: 'view' })
			return
		}
		const parsed = parseRate(edit.draft)
		if (!parsed.ok) {
			refocus.current = false
			setMode({ ...edit, error: INVALID })
			return
		}
		done.current = true
		if (parsed.value === null && cell.override === null) {
			setMode({ kind: 'view' })
			return
		}
		setMode({ kind: 'saving', value: parsed.value ?? cell.table })
		const outcome = await onSave(parsed.value)
		if (outcome.ok) setMode({ kind: 'view' })
		else {
			refocus.current = false
			setMode({ ...edit, error: outcome.message, failed: true })
		}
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
					onChange={(e) => setMode({ ...mode, draft: e.target.value, error: null, failed: false })}
					onFocus={(e) => e.currentTarget.select()}
					onBlur={() => void commit(mode, 'blur')}
					onKeyDown={(e) => {
						if (e.key === 'Enter') {
							e.preventDefault()
							void commit(mode, 'enter')
						} else if (e.key === 'Escape') {
							e.preventDefault()
							done.current = true
							refocus.current = true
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
			ref={button}
			type="button"
			disabled={disabled || saving}
			aria-label={describe(cell, label)}
			title={describe(cell, label)}
			data-edited={edited || undefined}
			onClick={() => {
				// The exact number, never a rounded one: opening and leaving a cell must not change the price.
				const seed = cell.override === null ? '' : String(cell.override.usdPerMTok)
				setMode({ kind: 'edit', seed, draft: seed, error: null, failed: false })
			}}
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
