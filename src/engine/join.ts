import type { CodexLaunch, Provider, ThreadId, ToolSpan } from '../domain.ts'

// P7: pure joins between sources. A `codex exec` run carries no Orca id, so the session that started it is found by
// time: the shell call of another session that was running when the run began.

/** A `codex exec` run: when it ran and where. */
export interface CodexRun {
	readonly thread: ThreadId
	readonly startedAt: number
	readonly endedAt: number
	readonly cwd: string | null
}

/** A session that might have launched a run, with the tool spans it made. */
export interface LaunchCandidate {
	readonly thread: ThreadId
	readonly provider: Provider
	readonly cwd: string | null
	readonly spans: readonly ToolSpan[]
}

const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'run_command'])
/** A call that did not start the run must still have been running within this slack of its start. */
const CLOCK_SLACK_MS = 2_000
const LAUNCH_START_BEFORE_MS = 5_000
const LAUNCH_END_AFTER_MS = 120_000
const BACKGROUND_START_MS = 30_000

/**
 * The launcher of one run, or `null`. A call qualifies when it was running at the run's start, or was a background
 * call started up to 30 s before it. A call whose program is `codex` wins, then the same working directory. A call
 * with another program needs timing evidence that it ran the run (it started at most 5 s before it, or it is a
 * foreground call that ended within 2 min after the run ended) and the same working directory, so a concurrent
 * `npm test` matches neither. Ties go to the latest start.
 */
export function linkCodexLauncher(run: CodexRun, candidates: readonly LaunchCandidate[]): CodexLaunch | null {
	const at = run.startedAt
	let best: { launch: CodexLaunch; rank: number; start: number } | null = null
	for (const candidate of candidates) {
		if (candidate.provider === 'codex') continue
		const sameCwd = run.cwd !== null && candidate.cwd === run.cwd
		for (const span of candidate.spans) {
			if (!SHELL_TOOLS.has(span.tool)) continue
			const running = span.start <= at + CLOCK_SLACK_MS && (span.end ?? Number.POSITIVE_INFINITY) >= at - CLOCK_SLACK_MS
			const backgroundStart = span.background && span.start <= at + CLOCK_SLACK_MS && at - span.start <= BACKGROUND_START_MS
			if (!running && !backgroundStart) continue
			const isCodex = span.program === 'codex'
			if (!isCodex && !sameCwd) continue
			const startsRun = span.start >= at - LAUNCH_START_BEFORE_MS && span.start <= at + CLOCK_SLACK_MS
			const waitsForRun =
				!span.background && span.end !== null && span.end >= run.endedAt - CLOCK_SLACK_MS && span.end <= run.endedAt + LAUNCH_END_AFTER_MS
			if (!isCodex && !startsRun && !waitsForRun) continue
			const via: CodexLaunch['via'] = isCodex ? 'codex_call' : sameCwd ? 'same_cwd' : 'timing'
			const rank = (isCodex ? 4 : 0) + (sameCwd ? 2 : 0)
			if (best === null || rank > best.rank || (rank === best.rank && span.start > best.start)) {
				best = { launch: { run: run.thread, launcher: candidate.thread, toolUseId: span.toolUseId, via }, rank, start: span.start }
			}
		}
	}
	return best?.launch ?? null
}

export function linkCodexLaunchers(runs: readonly CodexRun[], candidates: readonly LaunchCandidate[]): CodexLaunch[] {
	return runs.flatMap((run) => {
		const launch = linkCodexLauncher(run, candidates)
		return launch === null ? [] : [launch]
	})
}
