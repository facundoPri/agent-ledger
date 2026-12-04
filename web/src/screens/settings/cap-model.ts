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

/** The field text for a saved cap: the exact number, so opening the form and saving changes nothing. */
export function draftOf(cap: BudgetCap | null): CapDraft {
	return cap === null ? DEFAULT_DRAFT : { unit: cap.unit, amount: String(cap.amount), resetDay: String(cap.resetDay) }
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
