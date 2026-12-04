import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_FILENAME } from './adapters/github.ts'
import type { BudgetCap } from './engine/budget.ts'
import { withFileLock } from './store.ts'

export class BudgetConfigError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'BudgetConfigError'
	}
}

export function readConfig(ledgerHome: string): Record<string, unknown> {
	const path = join(ledgerHome, CONFIG_FILENAME)
	if (!existsSync(path)) return {}
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		throw new BudgetConfigError(`${path} is not valid JSON`)
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new BudgetConfigError(`${path} must hold a JSON object`)
	return parsed as Record<string, unknown>
}

/**
 * The cap of `<ledgerHome>/config.json`; null when unset. `budget.cap` is `{ unit, amount, resetDay }`; `budget.monthlyUsd`
 * reads as `{ unit: 'usd', resetDay: 1 }`, and `budget.cap` wins when both are set.
 */
export function readBudgetCap(ledgerHome: string): BudgetCap | null {
	const budget = readConfig(ledgerHome).budget
	if (typeof budget !== 'object' || budget === null) return null
	const { cap, monthlyUsd } = budget as { cap?: unknown; monthlyUsd?: unknown }
	if (cap !== undefined && cap !== null) {
		const { unit, amount, resetDay } = (typeof cap === 'object' ? cap : {}) as Record<string, unknown>
		if ((unit !== 'usd' && unit !== 'tokens') || !isValidCap(amount) || !isValidResetDay(resetDay)) {
			throw new BudgetConfigError('budget.cap in config.json must be { "unit": "usd" | "tokens", "amount": a positive number, "resetDay": 1 to 31 }')
		}
		return { unit, amount, resetDay }
	}
	if (monthlyUsd === undefined || monthlyUsd === null) return null
	if (!isValidCap(monthlyUsd)) throw new BudgetConfigError('budget.monthlyUsd in config.json must be a positive number')
	return { unit: 'usd', amount: monthlyUsd, resetDay: 1 }
}

export function isValidCap(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function isValidResetDay(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 31
}

/**
 * Sets or clears the cap, keeping every other key. A dollar cap that resets on the 1st is written as `budget.monthlyUsd`,
 * any other as `budget.cap`; the other form is removed. The read and the write run under `config.json.lock`, and the file is
 * published through a private temp file and `rename()`.
 */
export async function writeBudgetCap(ledgerHome: string, cap: BudgetCap | null): Promise<void> {
	if (cap !== null && (!isValidCap(cap.amount) || !isValidResetDay(cap.resetDay))) throw new BudgetConfigError('the cap must be a positive amount and a reset day from 1 to 31')
	await updateConfig(ledgerHome, (config) => {
		const budget = typeof config.budget === 'object' && config.budget !== null && !Array.isArray(config.budget) ? { ...(config.budget as Record<string, unknown>) } : {}
		delete budget.monthlyUsd
		delete budget.cap
		if (cap !== null && cap.unit === 'usd' && cap.resetDay === 1) budget.monthlyUsd = cap.amount
		else if (cap !== null) budget.cap = { unit: cap.unit, amount: cap.amount, resetDay: cap.resetDay }
		const next = { ...config }
		if (Object.keys(budget).length === 0) delete next.budget
		else next.budget = budget
		return next
	})
}

/** Turns the Claude usage API on or off (`claudeUsageApi.enabled`), keeping every other key. */
export async function writeUsageApiEnabled(ledgerHome: string, enabled: boolean): Promise<void> {
	await updateConfig(ledgerHome, (config) => {
		const next = { ...config }
		if (enabled) next.claudeUsageApi = { enabled: true }
		else delete next.claudeUsageApi
		return next
	})
}

/**
 * Rewrites `config.json` through `change`. The read and the write run under `config.json.lock`, and the file is published
 * through a private temp file and `rename()`.
 */
async function updateConfig(ledgerHome: string, change: (config: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
	mkdirSync(ledgerHome, { recursive: true, mode: 0o700 })
	await withFileLock(join(ledgerHome, `${CONFIG_FILENAME}.lock`), () => writeUnderLock(ledgerHome, change(readConfig(ledgerHome))))
}

function writeUnderLock(ledgerHome: string, next: Record<string, unknown>): void {
	const path = join(ledgerHome, CONFIG_FILENAME)
	const temp = join(ledgerHome, `.${CONFIG_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
	try {
		writeFileSync(temp, `${JSON.stringify(next, null, '\t')}\n`, { mode: 0o600, flag: 'wx' })
		renameSync(temp, path)
	} catch (error) {
		rmSync(temp, { force: true })
		throw error
	}
}
