import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Provider, WindowSample } from '../domain.ts'

export interface CodexbarOptions {
	readonly codexbarDir?: string
}

/** One provider's samples for one CodexBar account. The account key is opaque and never printed. */
export interface CodexbarHistory {
	readonly provider: Provider
	readonly account: string
	readonly samples: readonly WindowSample[]
}

const FILES: Readonly<Record<'claude' | 'codex', string>> = { claude: 'claude.json', codex: 'codex.json' }

export function resolveCodexbarDir(options?: CodexbarOptions, env: NodeJS.ProcessEnv = process.env): { dir: string; explicit: boolean } {
	const configured = options?.codexbarDir ?? env.AGENT_LEDGER_CODEXBAR_DIR
	if (configured !== undefined) {
		const dir = resolve(configured.trim())
		if (configured.trim().length === 0 || !existsSync(dir) || !statSync(dir).isDirectory()) {
			const error = new Error(`CodexBar history directory not found: ${dir}`)
			error.name = 'CodexbarDirNotFoundError'
			throw error
		}
		return { dir, explicit: true }
	}
	return { dir: join(homedir(), 'Library', 'Application Support', 'com.steipete.codexbar', 'history'), explicit: false }
}

/**
 * Reads only `history/<provider>.json`: a sibling account snapshot in the CodexBar folder holds an email address.
 * Picks `preferredAccountKey`, else the account with the newest sample. A missing file returns null.
 */
export function readCodexbarHistory(provider: 'claude' | 'codex', options?: CodexbarOptions): CodexbarHistory | null {
	const { dir } = resolveCodexbarDir(options)
	const path = join(dir, FILES[provider])
	if (!existsSync(path)) return null
	const text = readFileSync(path, 'utf8')
	let raw: unknown
	try {
		raw = JSON.parse(text)
	} catch {
		// The parser's message can quote the file, which holds the account key; say only which file failed.
		const error = new Error(`CodexBar history ${FILES[provider]} is not valid JSON (CodexBar may be writing it; retry)`)
		error.name = 'CodexbarParseError'
		throw error
	}
	return parseCodexbarHistory(provider, raw)
}

export function parseCodexbarHistory(provider: Provider, raw: unknown): CodexbarHistory | null {
	if (!isRecord(raw) || !isRecord(raw.accounts)) return null
	const accounts = new Map<string, WindowSample[]>()
	for (const [key, windows] of Object.entries(raw.accounts)) {
		if (!Array.isArray(windows)) continue
		const samples: WindowSample[] = []
		for (const window of windows) {
			if (!isRecord(window) || (window.windowMinutes !== 300 && window.windowMinutes !== 10080)) continue
			if (!Array.isArray(window.entries)) continue
			for (const entry of window.entries) {
				const sample = parseEntry(provider, key, window.windowMinutes, entry)
				if (sample !== null) samples.push(sample)
			}
		}
		samples.sort((a, b) => a.at - b.at || a.windowMinutes - b.windowMinutes)
		accounts.set(key, samples)
	}
	const preferred = typeof raw.preferredAccountKey === 'string' ? raw.preferredAccountKey : null
	let account = preferred !== null && (accounts.get(preferred)?.length ?? 0) > 0 ? preferred : null
	if (account === null) {
		let newest = -Infinity
		for (const [key, samples] of accounts) {
			const last = samples.at(-1)?.at ?? -Infinity
			if (last > newest) {
				newest = last
				account = key
			}
		}
	}
	if (account === null) return null
	return { provider, account, samples: accounts.get(account)! }
}

function parseEntry(provider: Provider, account: string, windowMinutes: 300 | 10080, entry: unknown): WindowSample | null {
	if (!isRecord(entry)) return null
	const at = typeof entry.capturedAt === 'string' ? Date.parse(entry.capturedAt) : NaN
	const resetsAt = typeof entry.resetsAt === 'string' ? Date.parse(entry.resetsAt) : NaN
	const usedPercent = entry.usedPercent
	if (!Number.isFinite(at) || !Number.isFinite(resetsAt) || typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return null
	return { provider, account, windowMinutes, at, usedPercent, resetsAt, source: 'codexbar' }
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
