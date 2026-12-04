import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { WindowSample } from '../domain.ts'
import { STATUSLINE_RETENTION_MS } from './claude-statusline.ts'
import { codexbarHistoryDir } from './platform-paths.ts'

// `agent-ledger windows import-codexbar`: copies the Claude window history CodexBar kept on disk into the ledger home,
// once, so Plan's curves keep the readings taken while CodexBar ran. Only `history/claude.json` is read (a sibling file
// holds an email address) and the CodexBar account key is never stored. Running it again adds only readings not yet
// imported. Nothing else reads CodexBar.

export const IMPORTED_READINGS_FILENAME = 'claude-imported-readings.jsonl'

/** CodexBar's history folder on this machine, or null off macOS (CodexBar is a macOS app). */
export function defaultCodexbarHistoryDir(): string | null {
	return codexbarHistoryDir({ platform: process.platform, home: homedir(), env: process.env })
}

export const MACOS_ONLY = 'The CodexBar import is macOS-only: CodexBar keeps its history only there. Pass --from <history dir> to import a copy.'

/** One imported reading: percent 0 to 100, times in epoch ms. */
export interface ImportedReading {
	readonly at: number
	readonly window_minutes: 300 | 10080
	readonly used_percentage: number
	readonly resets_at: number
}

/** The readings of CodexBar's preferred Claude account, else of the account with the newest reading. Oldest first. */
export function parseCodexbarClaudeHistory(raw: unknown): ImportedReading[] {
	if (!isRecord(raw) || !isRecord(raw.accounts)) return []
	const accounts = new Map<string, ImportedReading[]>()
	for (const [key, windows] of Object.entries(raw.accounts)) {
		const readings: ImportedReading[] = []
		for (const window of Array.isArray(windows) ? windows : []) {
			if (!isRecord(window) || (window.windowMinutes !== 300 && window.windowMinutes !== 10080) || !Array.isArray(window.entries)) continue
			for (const entry of window.entries) {
				if (!isRecord(entry)) continue
				const at = typeof entry.capturedAt === 'string' ? Date.parse(entry.capturedAt) : NaN
				const resetsAt = typeof entry.resetsAt === 'string' ? Date.parse(entry.resetsAt) : NaN
				const used = entry.usedPercent
				if (!Number.isFinite(at) || !Number.isFinite(resetsAt) || typeof used !== 'number' || !(used >= 0 && used <= 100)) continue
				readings.push({ at, window_minutes: window.windowMinutes, used_percentage: used, resets_at: resetsAt })
			}
		}
		accounts.set(key, readings.sort(byTime))
	}
	const preferred = typeof raw.preferredAccountKey === 'string' ? accounts.get(raw.preferredAccountKey) : undefined
	if (preferred !== undefined && preferred.length > 0) return preferred
	let newest: ImportedReading[] = []
	for (const readings of accounts.values()) if ((readings.at(-1)?.at ?? -Infinity) > (newest.at(-1)?.at ?? -Infinity)) newest = readings
	return newest
}

export interface ImportResult {
	readonly read: number
	readonly added: number
	readonly total: number
	readonly from: number | null
	readonly to: number | null
}

/** Merges CodexBar's Claude history into `<ledgerHome>/claude-imported-readings.jsonl`. Throws when the history is missing or unreadable. */
export function importCodexbarHistory(ledgerHome: string, historyDir?: string): ImportResult {
	const dir = historyDir ?? defaultCodexbarHistoryDir()
	if (dir === null) throw new Error(MACOS_ONLY)
	const path = join(dir, 'claude.json')
	if (!existsSync(path)) throw new Error('No CodexBar Claude history found (history/claude.json).')
	let raw: unknown
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		// The parser's message can quote the file, which holds the account key.
		throw new Error('CodexBar history claude.json is not valid JSON (CodexBar may be writing it; retry).')
	}
	const incoming = parseCodexbarClaudeHistory(raw)
	const existing = readImportedReadings(ledgerHome)
	const key = (r: ImportedReading) => `${r.window_minutes}:${r.at}`
	const seen = new Set(existing.map(key))
	const added = incoming.filter((r) => !seen.has(key(r)) && seen.add(key(r)))
	const all = [...existing, ...added].sort(byTime)
	if (added.length > 0) {
		mkdirSync(ledgerHome, { recursive: true, mode: 0o700 })
		const target = join(ledgerHome, IMPORTED_READINGS_FILENAME)
		const temp = join(ledgerHome, `.${IMPORTED_READINGS_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
		try {
			writeFileSync(temp, all.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600, flag: 'wx' })
			renameSync(temp, target)
		} catch (error) {
			rmSync(temp, { force: true })
			throw error
		}
	}
	return { read: incoming.length, added: added.length, total: all.length, from: all[0]?.at ?? null, to: all.at(-1)?.at ?? null }
}

export function readImportedReadings(ledgerHome: string): ImportedReading[] {
	const path = join(ledgerHome, IMPORTED_READINGS_FILENAME)
	if (!existsSync(path)) return []
	const out: ImportedReading[] = []
	for (const row of readFileSync(path, 'utf8').split('\n')) {
		if (row === '') continue
		try {
			const r: unknown = JSON.parse(row)
			if (!isRecord(r) || (r.window_minutes !== 300 && r.window_minutes !== 10080)) continue
			if (typeof r.at !== 'number' || typeof r.used_percentage !== 'number' || typeof r.resets_at !== 'number') continue
			out.push({ at: r.at, window_minutes: r.window_minutes, used_percentage: r.used_percentage, resets_at: r.resets_at })
		} catch {
			// A torn line: skip it.
		}
	}
	return out
}

/** Window samples from the imported readings, on the current Claude login's account, inside the statusline's retention. */
export function importedSamples(readings: readonly ImportedReading[], account: string, nowMs: number): WindowSample[] {
	return readings
		.filter((r) => r.at <= nowMs && nowMs - r.at <= STATUSLINE_RETENTION_MS)
		.map((r) => ({ provider: 'claude', account, windowMinutes: r.window_minutes, at: r.at, usedPercent: r.used_percentage, resetsAt: r.resets_at, source: 'imported' }))
}

const byTime = (a: ImportedReading, b: ImportedReading) => a.at - b.at || a.window_minutes - b.window_minutes

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
