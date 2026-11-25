import type { CodexLaunch, CodexThreadFacts, ErrorEvent, Request, Thread, ThreadId, TimeRange, ToolSpan, Wake, WakeSource, WindowSample } from '../domain.ts'
import { isInTimeRange } from './range.ts'
import { linkCodexLaunchers, type CodexRun, type LaunchCandidate } from './join.ts'

// P7: what the Codex rollouts say, as numbers. Every figure is exact: it is a count or a sum over rollout records.
// Dollars are absent on purpose: no price is configured for the gpt family.

export interface CodexRunSummary {
	/** `codex exec` runs started in range. */
	readonly runs: number
	/** Runs with at least one `quota_rejected` error. */
	readonly hitLimit: number
	/** Of `hitLimit`, runs whose first limit hit came before their first request, or that made no request. */
	readonly hitBeforeFirstRequest: number
	/** Runs whose launcher was found. */
	readonly launched: number
}

export interface CodexWindowReading {
	readonly windowMinutes: 300 | 10080
	readonly usedPercent: number
	readonly resetsAt: number
	readonly at: number
	readonly basis: 'exact'
}

export interface CodexView {
	readonly view: 'codex'
	readonly range: string
	readonly sessions: number
	readonly sessionsWithRequests: number
	/** Requests that are not replays of a parent's history. */
	readonly requests: number
	readonly replays: number
	readonly inputTokens: number
	readonly cachedTokens: number
	/** `cachedTokens / inputTokens`, or null with no input. */
	readonly cachedShare: number | null
	readonly outputTokens: number
	readonly toolSpans: number
	readonly browserSpans: number
	readonly wakes: Readonly<Record<WakeSource, number>>
	readonly quotaRejected: number
	readonly exec: CodexRunSummary
	readonly latestWindows: readonly CodexWindowReading[]
	readonly launches: readonly CodexLaunch[]
}

export interface CodexViewInput {
	readonly threads: readonly Thread[]
	readonly requests: readonly Request[]
	readonly codex: readonly CodexThreadFacts[]
	readonly toolSpans: readonly ToolSpan[]
	readonly wakes: readonly Wake[]
	readonly errors: readonly ErrorEvent[]
	readonly windowSamples: readonly WindowSample[]
	readonly range: TimeRange
}

function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
	const groups = new Map<K, T[]>()
	for (const item of items) {
		const list = groups.get(key(item))
		if (list === undefined) groups.set(key(item), [item])
		else list.push(item)
	}
	return groups
}

export function buildCodexView(input: CodexViewInput): CodexView {
	const startById = new Map<ThreadId, Thread>(input.threads.map((thread) => [thread.id, thread]))
	const codexThreads = input.threads.filter((thread) => thread.provider === 'codex')
	const inRange = new Set(codexThreads.filter((thread) => isInTimeRange(thread.startedAt, input.range)).map((thread) => thread.id))
	const codexById = new Map(input.codex.map((facts) => [facts.thread, facts]))

	const codexRequests = input.requests.filter((request) => inRange.has(request.thread))
	const live = codexRequests.filter((request) => request.replayOf === null)
	const requestsByThread = groupBy(live, (request) => request.thread)
	const inputTokens = live.reduce((sum, request) => sum + request.tokens.uncached + request.tokens.cacheRead, 0)
	const cachedTokens = live.reduce((sum, request) => sum + request.tokens.cacheRead, 0)

	const errorsByThread = groupBy(
		input.errors.filter((error) => error.kind === 'quota_rejected' && inRange.has(error.thread)),
		(error) => error.thread,
	)
	const wakes = Object.fromEntries(
		['human', 'dispatch', 'orca_message', 'task_notification', 'scheduled', 'system', 'unknown'].map((source) => [source, 0]),
	) as Record<WakeSource, number>
	for (const wake of input.wakes) if (inRange.has(wake.thread)) wakes[wake.source] += 1
	const spans = input.toolSpans.filter((span) => inRange.has(span.thread))

	// Launch candidates are every other session's shell calls; the join keeps only those running when a run began.
	const cwdByThread = new Map<ThreadId, string>()
	for (const request of input.requests) if (request.cwd !== null && !cwdByThread.has(request.thread)) cwdByThread.set(request.thread, request.cwd)
	const spansByThread = groupBy(input.toolSpans, (span) => span.thread)
	const candidates: LaunchCandidate[] = input.threads
		.filter((thread) => thread.provider !== 'codex' && spansByThread.has(thread.id))
		.map((thread) => ({ thread: thread.id, provider: thread.provider, cwd: cwdByThread.get(thread.id) ?? null, spans: spansByThread.get(thread.id)! }))
	const runs: CodexRun[] = [...inRange].flatMap((id) => {
		const facts = codexById.get(id)
		const thread = startById.get(id)
		return facts?.oneShot === true && thread !== undefined ? [{ thread: id, startedAt: thread.startedAt, endedAt: facts.endedAt, cwd: facts.cwd }] : []
	})
	const launches = linkCodexLaunchers(runs, candidates)

	let hitLimit = 0
	let hitBeforeFirstRequest = 0
	for (const run of runs) {
		const hits = errorsByThread.get(run.thread)
		if (hits === undefined) continue
		hitLimit += 1
		const first = Math.min(...hits.map((hit) => hit.at))
		const firstRequest = requestsByThread.get(run.thread)?.reduce((min, request) => Math.min(min, request.at), Number.POSITIVE_INFINITY) ?? Number.POSITIVE_INFINITY
		if (first <= firstRequest) hitBeforeFirstRequest += 1
	}

	const latest = new Map<number, WindowSample>()
	for (const sample of input.windowSamples) {
		if (sample.provider !== 'codex') continue
		const known = latest.get(sample.windowMinutes)
		if (known === undefined || sample.at > known.at) latest.set(sample.windowMinutes, sample)
	}

	return {
		view: 'codex',
		range: input.range.label,
		sessions: inRange.size,
		sessionsWithRequests: requestsByThread.size,
		requests: live.length,
		replays: codexRequests.length - live.length,
		inputTokens,
		cachedTokens,
		cachedShare: inputTokens === 0 ? null : cachedTokens / inputTokens,
		outputTokens: live.reduce((sum, request) => sum + request.tokens.output, 0),
		toolSpans: spans.length,
		browserSpans: spans.filter((span) => span.browser === true).length,
		wakes,
		quotaRejected: [...errorsByThread.values()].reduce((sum, list) => sum + list.length, 0),
		exec: { runs: runs.length, hitLimit, hitBeforeFirstRequest, launched: launches.length },
		latestWindows: [...latest.values()]
			.sort((a, b) => a.windowMinutes - b.windowMinutes)
			.map((sample) => ({ windowMinutes: sample.windowMinutes, usedPercent: sample.usedPercent, resetsAt: sample.resetsAt, at: sample.at, basis: 'exact' as const })),
		launches,
	}
}

export function formatCodexView(view: CodexView, format: 'text' | 'json' | 'summary'): string {
	if (format === 'json') return JSON.stringify(view, null, 2)
	const share = view.cachedShare === null ? 'n/a' : `${(view.cachedShare * 100).toFixed(1)}%`
	const lines = [
		`codex range=${view.range}`,
		`sessions=${view.sessions} with_requests=${view.sessionsWithRequests}`,
		`requests=${view.requests} replays=${view.replays} input_tokens=${view.inputTokens} cached=${share} output_tokens=${view.outputTokens} cost_usd=null`,
		`exec_runs=${view.exec.runs} hit_limit=${view.exec.hitLimit} hit_before_first_request=${view.exec.hitBeforeFirstRequest} launcher_found=${view.exec.launched}`,
		`tool_spans=${view.toolSpans} browser_spans=${view.browserSpans} quota_rejected=${view.quotaRejected}`,
	]
	for (const window of view.latestWindows) {
		lines.push(`window ${window.windowMinutes === 300 ? '5h' : 'weekly'} used=${window.usedPercent}% resets_at=${new Date(window.resetsAt).toISOString()} basis=${window.basis}`)
	}
	if (format === 'summary') return lines.join('\n')
	lines.push(`wakes ${Object.entries(view.wakes).map(([source, count]) => `${source}=${count}`).join(' ')}`)
	return lines.join('\n')
}
