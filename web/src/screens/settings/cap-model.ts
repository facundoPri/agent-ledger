import { isValidCap, isValidResetDay, parseCapAmount, type BudgetCap, type CapUnit } from '../../../../src/engine/budget.ts'

export interface CapDraft {
	readonly unit: CapUnit
	readonly amount: string
	readonly resetDay: string
}

export interface CapErrors {
	readonly amount?: string
	readonly resetDay?: string
}

export type CapParse = { readonly ok: true; readonly cap: BudgetCap } | { readonly ok: false; readonly errors: CapErrors }

export const DEFAULT_DRAFT: CapDraft = { unit: 'usd', amount: '', resetDay: '1' }

/** A token amount as the user types it: 600M, 1.5B, 250K. The short form only when it reads back to the same number. */
export function tokenText(amount: number): string {
	for (const [suffix, size] of [['B', 1e9], ['M', 1e6], ['K', 1e3]] as const) {
		const text = `${amount / size}${suffix}`
		if (amount >= size && parseCapAmount(text) === amount) return text
	}
	return String(amount)
}

/** The field text for a saved cap: the amount as the user would type it, so opening the form and saving changes nothing. */
export function draftOf(cap: BudgetCap | null): CapDraft {
	return cap === null ? DEFAULT_DRAFT : { unit: cap.unit, amount: cap.unit === 'tokens' ? tokenText(cap.amount) : String(cap.amount), resetDay: String(cap.resetDay) }
}

/** Nothing to save: no cap is set and the amount is empty. */
export const isBlank = (saved: BudgetCap | null, draft: CapDraft): boolean => saved === null && draft.amount.trim() === ''

/** Switching unit keeps what the user is typing, but drops the amount when it is only the saved cap of the other unit. */
export function withUnit(draft: CapDraft, unit: CapUnit, saved: BudgetCap | null): CapDraft {
	const isSavedAmount = saved !== null && saved.unit !== unit && draft.amount === draftOf(saved).amount
	return { ...draft, unit, amount: isSavedAmount ? '' : draft.amount }
}

/** The same rules as `agent-ledger budget set`: a positive amount (tokens take K, M or B) and a reset day from 1 to 31. */
export function parseDraft(draft: CapDraft): CapParse {
	const text = draft.amount.trim()
	const amount = draft.unit === 'tokens' ? parseCapAmount(text) : Number(text)
	const day = draft.resetDay.trim()
	const resetDay = /^\d+$/.test(day) ? Number(day) : NaN
	const errors: { amount?: string; resetDay?: string } = {}
	if (text === '' || !isValidCap(amount)) errors.amount = draft.unit === 'usd' ? 'Enter an amount above 0' : 'Enter an amount above 0, such as 600M'
	if (!isValidResetDay(resetDay)) errors.resetDay = 'Enter a day from 1 to 31'
	return errors.amount === undefined && errors.resetDay === undefined ? { ok: true, cap: { unit: draft.unit, amount, resetDay } } : { ok: false, errors }
}

export const sameCap = (a: BudgetCap | null, b: BudgetCap | null): boolean => (a === null || b === null ? a === b : a.unit === b.unit && a.amount === b.amount && a.resetDay === b.resetDay)
