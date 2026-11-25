import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { argValue, isMainModule, parseSince, writeProcessFile } from './shared.ts'
import type { EpochMs } from './types.ts'

const PROVIDERS = ['claude', 'codex', 'antigravity'] as const
/** Only these three files are read: a sibling snapshot in the same folder holds an email address. */
const HISTORY_DIR = join(homedir(), 'Library', 'Application Support', 'com.steipete.codexbar', 'history')

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const FIVE_HOUR_MIN = 300
const WEEKLY_MIN = 10_080
/** Matches `resetsAt` values of one window and `capturedAt` jitter around a rolled-forward reset. */
const RESET_TOLERANCE_MS = 2 * MINUTE_MS
const MAX_HOLD_MS = 2 * HOUR_MS
const CLIMB_SPAN_MS = HOUR_MS
const HIGH_USE_PERCENT = 95
const CLIMB_COUNT = 3

/** Fixed windows are named by length; named windows (Antigravity models) keep their own name. */
const WINDOW_LABELS: Readonly<Record<number, string>> = { [FIVE_HOUR_MIN]: 'fiveHour', [WEEKLY_MIN]: 'weekly' }

export interface WindowSample {
	at: EpochMs
	usedPercent: number
	resetsAt: EpochMs | null
}

export interface FiveHourWindow {
	resetsAt: EpochMs
	sampleCount: number
	firstAt: EpochMs
	firstPercent: number
	peakPercent: number
	firstAt90: EpochMs | null
	firstAt95: EpochMs | null
	firstAt100: EpochMs | null
	minutesFrom95ToReset: number | null
	minutesFrom100ToReset: number | null
}

export interface Climb {
	startAt: EpochMs
	endAt: EpochMs
	startPercent: number
	endPercent: number
	risePp: number
	minutes: number
}

export interface WeeklySummary {
	startAt: EpochMs
	endAt: EpochMs
	startPercent: number
	endPercent: number
	diffPp: number
	startResetsAt: EpochMs | null
	endResetsAt: EpochMs | null
	/** Sum of upward steps, so a mid-range reset does not hide earlier use. */
	gainPp: number
	/** `gainPp` over the span between the first and last sample in range; null for a single sample. */
	ppPerDay: number | null
}

export interface WindowSeries {
	window: string
	windowMinutes: number
	samples: WindowSample[]
	fiveHourWindows?: FiveHourWindow[]
	minutesAtOrAbove95?: number
	/** Hold time dropped because the next sample was more than 2 hours away. */
	minutesSkippedForGaps?: number
	steepestClimbs?: Climb[]
	weekly?: WeeklySummary | null
}

export interface WindowAccount {
	/** `A`, `B`, ... in file order; the account key is never written. */
	account: string
	preferred: boolean
	windows: WindowSeries[]
}

export interface WindowProvider {
	provider: string
	accounts: WindowAccount[]
}

export interface WindowsFile {
	collectedAt: EpochMs
	since: EpochMs
	until: EpochMs
	providers: WindowProvider[]
}

// ---------- rules ----------

/** The provider rolls an idle 5-hour window's reset forward on every poll, so 0% with reset = capture + 5h is no real window. */
export function isRollingZero(sample: WindowSample): boolean {
	if (sample.usedPercent !== 0 || sample.resetsAt === null) return false
	return Math.abs(sample.resetsAt - sample.at - FIVE_HOUR_MIN * MINUTE_MS) <= RESET_TOLERANCE_MS
}

/** Without a reset time there is no window to join the sample to. */
export function isGroupable(sample: WindowSample): boolean {
	return sample.resetsAt !== null && !isRollingZero(sample)
}

function sameReset(a: EpochMs | null, b: EpochMs | null): boolean {
	return a !== null && b !== null && Math.abs(a - b) <= RESET_TOLERANCE_MS
}

const minutesBetween = (fromMs: number, toMs: number): number => Math.round((toMs - fromMs) / MINUTE_MS)
const round1 = (value: number): number => Math.round(value * 10) / 10

// ---------- derivations ----------

/** Groups samples (sorted by time) by `resetsAt` within the tolerance. The first reset seen names the group. */
export function groupFiveHourWindows(samples: readonly WindowSample[]): FiveHourWindow[] {
	const groups: { resetsAt: EpochMs; samples: WindowSample[] }[] = []
	for (const sample of samples) {
		if (!isGroupable(sample)) continue
		const found = groups.find((group) => sameReset(group.resetsAt, sample.resetsAt))
		if (found !== undefined) found.samples.push(sample)
		else groups.push({ resetsAt: sample.resetsAt as EpochMs, samples: [sample] })
	}
	groups.sort((a, b) => a.resetsAt - b.resetsAt)
	return groups.map(({ resetsAt, samples: members }) => {
		const firstAtOrAbove = (percent: number): EpochMs | null => members.find((m) => m.usedPercent >= percent)?.at ?? null
		const at95 = firstAtOrAbove(95)
		const at100 = firstAtOrAbove(100)
		return {
			resetsAt,
			sampleCount: members.length,
			firstAt: members[0].at,
			firstPercent: members[0].usedPercent,
			peakPercent: Math.max(...members.map((m) => m.usedPercent)),
			firstAt90: firstAtOrAbove(90),
			firstAt95: at95,
			firstAt100: at100,
			minutesFrom95ToReset: at95 === null ? null : minutesBetween(at95, resetsAt),
			minutesFrom100ToReset: at100 === null ? null : minutesBetween(at100, resetsAt),
		}
	})
}

/**
 * Sample-and-hold: each sample at or above `threshold` counts until the next sample, its reset, or `until`,
 * clipped to `[from, until]`. `samples` must be sorted and may start before `from`.
 */
export function holdMinutesAtOrAbove(
	samples: readonly WindowSample[],
	threshold: number,
	from: EpochMs,
	until: EpochMs,
): { minutes: number; skippedMinutes: number } {
	let heldMs = 0
	let skippedMs = 0
	for (let index = 0; index < samples.length; index++) {
		const sample = samples[index]
		if (sample.resetsAt === null || sample.usedPercent < threshold || sample.at >= until) continue
		const next = index + 1 < samples.length ? samples[index + 1].at : until
		const end = Math.min(next, sample.resetsAt, until)
		const start = Math.max(sample.at, from)
		if (end <= start) continue
		if (next - sample.at > MAX_HOLD_MS) skippedMs += end - start
		else heldMs += end - start
	}
	return { minutes: Math.round(heldMs / MINUTE_MS), skippedMinutes: Math.round(skippedMs / MINUTE_MS) }
}

/** For each sample, the highest same-window reading within 60 minutes; then the biggest rises whose starts are 60+ minutes apart. */
export function steepestClimbs(samples: readonly WindowSample[], count: number = CLIMB_COUNT): Climb[] {
	const usable = samples.filter((sample) => sample.resetsAt !== null)
	const candidates: { start: WindowSample; end: WindowSample; rise: number }[] = []
	for (let index = 0; index < usable.length; index++) {
		const start = usable[index]
		let best: WindowSample | null = null
		for (let next = index + 1; next < usable.length; next++) {
			const other = usable[next]
			if (other.at - start.at > CLIMB_SPAN_MS) break
			if (!sameReset(other.resetsAt, start.resetsAt)) continue
			if (best === null || other.usedPercent > best.usedPercent) best = other
		}
		// A flat or falling reading is not a climb.
		if (best !== null && best.usedPercent > start.usedPercent) candidates.push({ start, end: best, rise: best.usedPercent - start.usedPercent })
	}
	candidates.sort((a, b) => b.rise - a.rise)
	const chosen: typeof candidates = []
	for (const candidate of candidates) {
		if (chosen.every((picked) => Math.abs(candidate.start.at - picked.start.at) >= CLIMB_SPAN_MS)) chosen.push(candidate)
		if (chosen.length === count) break
	}
	return chosen.map(({ start, end, rise }) => ({
		startAt: start.at,
		endAt: end.at,
		startPercent: start.usedPercent,
		endPercent: end.usedPercent,
		risePp: round1(rise),
		minutes: minutesBetween(start.at, end.at),
	}))
}

export function summarizeWeekly(samples: readonly WindowSample[]): WeeklySummary | null {
	if (samples.length === 0) return null
	const first = samples[0]
	const last = samples[samples.length - 1]
	let gain = 0
	for (let index = 1; index < samples.length; index++) {
		gain += Math.max(0, samples[index].usedPercent - samples[index - 1].usedPercent)
	}
	const spanDays = (last.at - first.at) / DAY_MS
	return {
		startAt: first.at,
		endAt: last.at,
		startPercent: first.usedPercent,
		endPercent: last.usedPercent,
		diffPp: round1(last.usedPercent - first.usedPercent),
		startResetsAt: first.resetsAt,
		endResetsAt: last.resetsAt,
		gainPp: round1(gain),
		ppPerDay: spanDays > 0 ? round1(gain / spanDays) : null,
	}
}

/** `all` is the full sorted history, `since`/`until` bound the reported range. Hold time reads past `until` to find the real next poll. */
export function buildSeries(
	name: string | undefined,
	windowMinutes: number,
	all: readonly WindowSample[],
	since: EpochMs,
	until: EpochMs,
): WindowSeries {
	const history = all.filter((sample) => sample.at <= until)
	const inRange = history.filter((sample) => sample.at >= since)
	const series: WindowSeries = {
		window: WINDOW_LABELS[windowMinutes] ?? name ?? `${windowMinutes}m`,
		windowMinutes,
		samples: inRange,
	}
	if (windowMinutes === FIVE_HOUR_MIN) {
		const held = holdMinutesAtOrAbove(all, HIGH_USE_PERCENT, since, until)
		series.fiveHourWindows = groupFiveHourWindows(inRange)
		series.minutesAtOrAbove95 = held.minutes
		series.minutesSkippedForGaps = held.skippedMinutes
		series.steepestClimbs = steepestClimbs(inRange)
	} else if (windowMinutes === WEEKLY_MIN) {
		series.weekly = summarizeWeekly(inRange)
	}
	return series
}

// ---------- loading ----------

interface RawEntry {
	capturedAt?: unknown
	usedPercent?: unknown
	resetsAt?: unknown
}

interface RawWindow {
	name?: unknown
	windowMinutes?: unknown
	entries?: unknown
}

interface RawHistory {
	preferredAccountKey?: unknown
	accounts?: Record<string, unknown>
}

const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i

/** History timestamps are UTC; a string with no zone suffix must not be read as local time. */
export function parseUtc(value: unknown): EpochMs | null {
	if (typeof value !== 'string' || value === '') return null
	const parsed = Date.parse(HAS_ZONE.test(value) ? value : `${value}Z`)
	return Number.isNaN(parsed) ? null : parsed
}

function toSamples(entries: unknown): WindowSample[] {
	if (!Array.isArray(entries)) return []
	const samples: WindowSample[] = []
	for (const entry of entries as RawEntry[]) {
		const at = parseUtc(entry?.capturedAt)
		if (at === null || typeof entry.usedPercent !== 'number') continue
		samples.push({ at, usedPercent: round1(entry.usedPercent), resetsAt: parseUtc(entry.resetsAt) })
	}
	return samples.sort((a, b) => a.at - b.at)
}

interface LoadedAccount {
	account: string
	preferred: boolean
	windows: { name: string | undefined; windowMinutes: number; samples: WindowSample[] }[]
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A malformed root, account list, or window (no numeric `windowMinutes` or no `entries` list) is skipped; `warn` gets a count only, never source data. */
export function parseHistory(raw: unknown, warn: (message: string) => void = () => {}): LoadedAccount[] {
	if (!isObject(raw)) {
		warn('history root is not an object')
		return []
	}
	const history: RawHistory = raw
	const preferredKey = typeof history.preferredAccountKey === 'string' ? history.preferredAccountKey : null
	const accounts = isObject(history.accounts) ? history.accounts : {}
	let skipped = 0
	const loaded = Object.entries(accounts).map(([key, windows], index) => {
		if (!Array.isArray(windows)) skipped += 1
		const valid = (Array.isArray(windows) ? windows : []).filter((window): window is RawWindow => {
			if (isObject(window) && typeof window.windowMinutes === 'number' && Array.isArray(window.entries)) return true
			skipped += 1
			return false
		})
		return {
			account: String.fromCharCode(65 + index),
			preferred: key === preferredKey,
			windows: valid.map((window) => ({
				name: typeof window.name === 'string' ? window.name : undefined,
				windowMinutes: window.windowMinutes as number,
				samples: toSamples(window.entries),
			})),
		}
	})
	if (skipped > 0) warn(`skipped ${skipped} invalid window entries`)
	return loaded
}

async function loadProvider(provider: string): Promise<LoadedAccount[] | null> {
	try {
		return parseHistory(JSON.parse(await readFile(join(HISTORY_DIR, `${provider}.json`), 'utf8')), (message) => process.stderr.write(`${provider}: ${message}\n`))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
		throw error
	}
}

// ---------- summary ----------

const pad = (value: number): string => String(value).padStart(2, '0')

export function formatTime(ms: EpochMs | null): string {
	if (ms === null) return '-'
	const d = new Date(ms)
	const utc = `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}Z`
	return `${utc} [${pad(d.getHours())}:${pad(d.getMinutes())}]`
}

const cell = (value: number | null): string => (value === null ? '-' : String(value))

function markdownTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
	if (rows.length === 0) return '_none_'
	const line = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`
	return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n')
}

export function formatSummary(providers: readonly WindowProvider[]): string {
	const fiveHourRows: string[][] = []
	const weeklyRows: string[][] = []
	const loadRows: string[][] = []
	for (const { provider, accounts } of providers) {
		for (const { account, windows } of accounts) {
			for (const series of windows) {
				for (const w of series.fiveHourWindows ?? []) {
					fiveHourRows.push([
						provider,
						account,
						formatTime(w.resetsAt),
						String(w.sampleCount),
						`${w.firstPercent}`,
						`${w.peakPercent}`,
						formatTime(w.firstAt90),
						formatTime(w.firstAt95),
						formatTime(w.firstAt100),
						cell(w.minutesFrom95ToReset),
						cell(w.minutesFrom100ToReset),
					])
				}
				if (series.weekly) {
					const w = series.weekly
					weeklyRows.push([
						provider,
						account,
						`${w.startPercent}`,
						`${w.endPercent}`,
						`${w.diffPp >= 0 ? '+' : ''}${w.diffPp}`,
						formatTime(w.endResetsAt),
						cell(w.ppPerDay),
					])
				}
				if (series.minutesAtOrAbove95 !== undefined && (series.samples.length > 0 || series.minutesAtOrAbove95 > 0)) {
					const climbs = (series.steepestClimbs ?? []).map((c) => `+${c.risePp}pp/${c.minutes}m @ ${formatTime(c.startAt)}`)
					loadRows.push([provider, account, String(series.minutesAtOrAbove95), ...[0, 1, 2].map((i) => climbs[i] ?? '-')])
				}
			}
		}
	}
	return [
		'### 5-hour windows in range',
		markdownTable(
			['provider', 'acct', 'reset', 'n', 'first %', 'peak %', '>=90', '>=95', '>=100', 'min 95 to reset', 'min 100 to reset'],
			fiveHourRows,
		),
		'### Weekly windows',
		markdownTable(['provider', 'acct', 'start %', 'end %', 'diff pp', 'reset', 'pp/day'], weeklyRows),
		'### Time at or above 95% (5-hour) and steepest 60-minute climbs',
		markdownTable(['provider', 'acct', 'min >=95%', 'climb 1', 'climb 2', 'climb 3'], loadRows),
	].join('\n\n')
}

// ---------- main ----------

async function main(argv: readonly string[]): Promise<void> {
	const since = parseSince(argValue(argv, '--since'))
	const untilArg = argValue(argv, '--until')
	const loaded: { provider: string; accounts: LoadedAccount[] }[] = []
	for (const provider of PROVIDERS) {
		const accounts = await loadProvider(provider)
		if (accounts === null) process.stderr.write(`${provider}: no history file\n`)
		else loaded.push({ provider, accounts })
	}
	let newest = since
	for (const { accounts } of loaded) {
		for (const account of accounts) {
			for (const window of account.windows) {
				const last = window.samples[window.samples.length - 1]
				if (last !== undefined && last.at > newest) newest = last.at
			}
		}
	}
	const until = untilArg === undefined ? newest : parseUtc(untilArg)
	if (until === null) throw new Error('--until: expected an ISO date')

	const providers: WindowProvider[] = loaded.map(({ provider, accounts }) => ({
		provider,
		accounts: accounts.map(({ account, preferred, windows }) => ({
			account,
			preferred,
			windows: windows.map((w) => buildSeries(w.name, w.windowMinutes, w.samples, since, until)),
		})),
	}))
	const file: WindowsFile = { collectedAt: Date.now(), since, until, providers }
	const target = await writeProcessFile('windows.json', file)
	process.stdout.write(`wrote ${providers.length} providers to ${target}\n`)
	if (argv.includes('--summary')) process.stdout.write(`${formatSummary(providers)}\n`)
}

if (isMainModule(import.meta.url)) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
		process.exitCode = 1
	})
}
