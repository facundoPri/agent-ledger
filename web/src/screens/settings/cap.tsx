import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { BudgetCap } from '../../../../src/engine/budget.ts'
import { cn } from '@/lib/utils'
import { amountText } from '../plan/limits'
import { draftOf, isBlank, parseDraft, sameCap, withUnit, type CapDraft, type CapErrors } from './cap-model'
import type { CapSave, CapState } from './use-cap'

const FIELD = 'num h-8 min-w-0 rounded-md border bg-background px-2 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60'
const BUTTON = 'h-8 rounded-md border px-3 text-[13px] transition-[background-color,transform] duration-100 enabled:hover:bg-muted enabled:active:scale-[0.96] disabled:cursor-default disabled:opacity-50'

export function CapSection({ cap, save }: { cap: CapState; save: (cap: BudgetCap | null) => Promise<CapSave> }) {
	let body
	if (cap.kind === 'error') body = <p className="text-[13px] text-muted-foreground">The plan could not be read ({cap.errorName}).</p>
	else if (cap.kind === 'loading') body = <div aria-busy className="h-8 max-w-sm rounded-md bg-muted" />
	else body = <CapForm saved={cap.cap} save={save} />
	return (
		<section aria-labelledby="cap-title" className="mb-8">
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<h2 id="cap-title" className="text-[13px] font-semibold">
					Plan cap
				</h2>
			</div>
			<div className="mt-3">{body}</div>
		</section>
	)
}

/** Seeded from the saved cap; the fields are reset in place when the saved cap changes, so focus stays and they never show a stale cap. */
export function CapForm({ saved, save }: { saved: BudgetCap | null; save: (cap: BudgetCap | null) => Promise<CapSave> }) {
	const [draft, setDraft] = useState<CapDraft>(() => draftOf(saved))
	const [errors, setErrors] = useState<CapErrors>({})
	const [busy, setBusy] = useState(false)
	const [failure, setFailure] = useState<string | null>(null)
	const ids = { amount: useId(), amountError: useId(), day: useId(), dayError: useId() }
	const amountRef = useRef<HTMLInputElement>(null)
	const refocus = useRef(false)
	const savedKey = JSON.stringify(saved)
	const [seenKey, setSeenKey] = useState(savedKey)
	if (seenKey !== savedKey) {
		setSeenKey(savedKey)
		setDraft(draftOf(saved))
		setErrors({})
	}
	// Disabling the fields while saving drops focus to the page; put it back on the amount once they are enabled.
	useEffect(() => {
		if (!busy && refocus.current) {
			refocus.current = false
			amountRef.current?.focus()
		}
	}, [busy])
	const edit = (next: CapDraft) => {
		setDraft(next)
		setErrors({})
		setFailure(null)
	}
	const run = async (cap: BudgetCap | null) => {
		setBusy(true)
		const outcome = await save(cap)
		refocus.current = true
		setBusy(false)
		if (!outcome.ok) setFailure(outcome.message)
	}
	const submit = () => {
		const parsed = parseDraft(draft)
		if (parsed.ok) void run(parsed.cap)
		else setErrors(parsed.errors)
	}
	const parsed = parseDraft(draft)
	const unchanged = parsed.ok && sameCap(parsed.cap, saved)

	return (
		<form
			noValidate
			className="flex max-w-xl flex-col gap-3"
			onSubmit={(e) => {
				e.preventDefault()
				if (!busy) submit()
			}}
		>
			<div className="flex flex-wrap items-start gap-x-4 gap-y-3">
				<div className="flex flex-col gap-1">
					<span className="text-xs text-muted-foreground" id={`${ids.amount}-unit`}>
						Unit
					</span>
					<div role="radiogroup" aria-labelledby={`${ids.amount}-unit`} className="inline-flex h-8 rounded-md border p-0.5">
						{(['usd', 'tokens'] as const).map((unit) => (
							<button
								key={unit}
								type="button"
								role="radio"
								aria-checked={draft.unit === unit}
								disabled={busy}
								onClick={() => edit(withUnit(draft, unit, saved))}
								className={cn('rounded-sm px-3 text-[13px] transition-colors duration-100', draft.unit === unit ? 'bg-muted font-medium' : 'text-muted-foreground enabled:hover:text-foreground')}
							>
								{unit === 'usd' ? '$' : 'Tokens'}
							</button>
						))}
					</div>
				</div>
				<Field id={ids.amount} errorId={ids.amountError} label={draft.unit === 'usd' ? 'Amount (USD)' : 'Amount (tokens)'} error={errors.amount}>
					<input
						ref={amountRef}
						id={ids.amount}
						inputMode="decimal"
						autoComplete="off"
						spellCheck={false}
						value={draft.amount}
						disabled={busy}
						placeholder={draft.unit === 'usd' ? 'e.g. 400' : 'e.g. 600M'}
						aria-invalid={errors.amount !== undefined}
						aria-describedby={errors.amount === undefined ? undefined : ids.amountError}
						onChange={(e) => edit({ ...draft, amount: e.target.value })}
						className={cn(FIELD, 'w-32 text-right', errors.amount !== undefined && 'border-[var(--chart-crit)] focus-visible:ring-[var(--chart-crit)]/30')}
					/>
				</Field>
				<Field id={ids.day} errorId={ids.dayError} label="Resets on day" error={errors.resetDay}>
					<input
						id={ids.day}
						inputMode="numeric"
						autoComplete="off"
						value={draft.resetDay}
						disabled={busy}
						aria-invalid={errors.resetDay !== undefined}
						aria-describedby={errors.resetDay === undefined ? undefined : ids.dayError}
						onChange={(e) => edit({ ...draft, resetDay: e.target.value })}
						className={cn(FIELD, 'w-20 text-right', errors.resetDay !== undefined && 'border-[var(--chart-crit)] focus-visible:ring-[var(--chart-crit)]/30')}
					/>
				</Field>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<button type="submit" disabled={busy || unchanged || isBlank(saved, draft)} className={cn(BUTTON, 'bg-foreground text-background enabled:hover:bg-foreground/90')}>
					{busy ? 'Saving' : 'Save'}
				</button>
				<button type="button" disabled={busy || saved === null} onClick={() => void run(null)} className={BUTTON}>
					Remove
				</button>
				{failure !== null && (
					<span role="alert" className="text-xs text-[var(--chart-crit)]">
						{failure}
					</span>
				)}
				<span role="status" className="num text-xs text-muted-foreground">
					{failure === null && (saved === null ? 'No cap set' : `Saved: ${amountText(saved.amount, saved.unit)}${saved.unit === 'tokens' ? ' tokens' : ''}, resets on day ${saved.resetDay}`)}
				</span>
			</div>
		</form>
	)
}

function Field({ id, errorId, label, error, children }: { id: string; errorId: string; label: string; error: string | undefined; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-xs text-muted-foreground">
				{label}
			</label>
			{children}
			{error !== undefined && (
				<span id={errorId} role="alert" className="text-[11px] leading-4 text-[var(--chart-crit)]">
					{error}
				</span>
			)}
		</div>
	)
}
