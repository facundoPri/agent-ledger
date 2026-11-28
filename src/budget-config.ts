import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_FILENAME } from './adapters/github.ts'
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

/** `budget.monthlyUsd` of `<ledgerHome>/config.json`; null when unset. */
export function readMonthlyCap(ledgerHome: string): number | null {
	const budget = readConfig(ledgerHome).budget
	if (budget === undefined) return null
	const cap = (budget as { monthlyUsd?: unknown } | null)?.monthlyUsd
	if (cap === undefined || cap === null) return null
	if (!isValidCap(cap)) throw new BudgetConfigError('budget.monthlyUsd in config.json must be a positive number')
	return cap
}

export function isValidCap(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Sets or clears `budget.monthlyUsd`, keeping every other key. The read and the write run under `config.json.lock`, and the
 * file is published through a private temp file and `rename()`.
 */
export async function writeMonthlyCap(ledgerHome: string, cap: number | null): Promise<void> {
	if (cap !== null && !isValidCap(cap)) throw new BudgetConfigError('the monthly cap must be a positive number of USD')
	await updateConfig(ledgerHome, (config) => {
		const budget = typeof config.budget === 'object' && config.budget !== null && !Array.isArray(config.budget) ? { ...(config.budget as Record<string, unknown>) } : {}
		if (cap === null) delete budget.monthlyUsd
		else budget.monthlyUsd = cap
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
