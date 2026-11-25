import {
	QUOTA_ATTACH_METHODS,
	type AntigravityCorpus,
	type MetricBasis,
	type QuotaAttachMethod,
	type ThreadId,
	type TimeRange,
} from '../domain.ts'
import { priceRequest, type PriceSnapshot } from './cost.ts'
import { isInTimeRange } from './range.ts'

// P8: health of the Antigravity facts. The no-model share says whether the transcript still names its model, and the quota
// stalls say how long a worker sat after a rejection.

export interface QuotaStall {
	readonly thread: ThreadId
	readonly at: number
	readonly method: QuotaAttachMethod
	/** Time from the rejection to the next Wake of the thread. Null when no Wake follows. */
	readonly stallMs: number | null
}

export interface AntigravityModelRow {
	readonly model: string
	readonly requests: number
	readonly uncachedTokens: number
	readonly cacheReadTokens: number
	readonly outputTokens: number
	/** Null when any request of the model has no price card: the cost is unavailable, not zero. */
	readonly costUsd: number | null
}

export interface AntigravityDoctor {
	/** Tool spans last until the next step, so the timeline is an estimate. */
	readonly basis: MetricBasis
	readonly sessions: number
	readonly plannerSteps: number
	readonly stepsWithoutModel: number
	/** Null when the range holds no planner step. */
	readonly stepsWithoutModelShare: number | null
	readonly models: readonly AntigravityModelRow[]
	readonly quotaRejections: number
	readonly quotaByMethod: Readonly<Record<QuotaAttachMethod, number>>
	readonly quotaStalls: readonly QuotaStall[]
}

function modelRows(corpus: AntigravityCorpus, snapshots: readonly PriceSnapshot[], range: TimeRange): AntigravityModelRow[] {
	const rows = new Map<string, { requests: number; uncached: number; cacheRead: number; output: number; cost: number; unpriced: boolean }>()
	for (const request of corpus.requests) {
		if (!isInTimeRange(request.at, range)) continue
		const priced = priceRequest(snapshots, request)
		const row = rows.get(request.model) ?? { requests: 0, uncached: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false }
		row.requests += 1
		row.uncached += request.tokens.uncached
		row.cacheRead += request.tokens.cacheRead
		row.output += request.tokens.output
		if (priced.kind === 'priced') row.cost += priced.costUsd
		else row.unpriced = true
		rows.set(request.model, row)
	}
	return [...rows]
		.map(([model, row]) => ({
			model,
			requests: row.requests,
			uncachedTokens: row.uncached,
			cacheReadTokens: row.cacheRead,
			outputTokens: row.output,
			costUsd: row.unpriced ? null : row.cost,
		}))
		.sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model))
}

export function buildAntigravityDoctor(corpus: AntigravityCorpus, snapshots: readonly PriceSnapshot[], range: TimeRange): AntigravityDoctor {
	const inRange = new Set(corpus.threads.filter((thread) => isInTimeRange(thread.startedAt, range)).map((thread) => thread.id))
	let plannerSteps = 0
	let stepsWithoutModel = 0
	for (const facts of corpus.facts) {
		if (!inRange.has(facts.thread)) continue
		plannerSteps += facts.plannerSteps
		stepsWithoutModel += facts.plannerStepsWithoutModel
	}

	const quotaByMethod = Object.fromEntries(QUOTA_ATTACH_METHODS.map((method) => [method, 0])) as Record<QuotaAttachMethod, number>
	const quotaStalls: QuotaStall[] = []
	const errorsByThread = new Map<ThreadId, typeof corpus.timeline.errors>()
	for (const error of corpus.timeline.errors) errorsByThread.set(error.thread, [...(errorsByThread.get(error.thread) ?? []), error])
	for (const attachment of corpus.quotaAttachments) {
		const error = errorsByThread.get(attachment.thread)?.[attachment.ord]
		if (error === undefined || error.kind !== 'quota_rejected' || !isInTimeRange(error.at, range)) continue
		const nextWake = corpus.timeline.wakes
			.filter((wake) => wake.thread === attachment.thread && wake.at > error.at)
			.reduce<number | null>((earliest, wake) => (earliest === null || wake.at < earliest ? wake.at : earliest), null)
		quotaByMethod[attachment.method] += 1
		quotaStalls.push({ thread: attachment.thread, at: error.at, method: attachment.method, stallMs: nextWake === null ? null : nextWake - error.at })
	}
	quotaStalls.sort((a, b) => a.at - b.at)
	return {
		basis: 'estimated',
		sessions: inRange.size,
		plannerSteps,
		stepsWithoutModel,
		stepsWithoutModelShare: plannerSteps === 0 ? null : stepsWithoutModel / plannerSteps,
		models: modelRows(corpus, snapshots, range),
		quotaRejections: quotaStalls.length,
		quotaByMethod,
		quotaStalls,
	}
}

function minutes(ms: number | null): string {
	return ms === null ? 'no later wake' : `${(ms / 60_000).toFixed(1)}min`
}

/** A model name comes from the transcript, so control characters never reach the terminal. */
function label(value: string): string {
	return value.replace(/[^\x20-\x7e]/g, '?')
}

export function formatAntigravityDoctor(doctor: AntigravityDoctor): string[] {
	const share = doctor.stepsWithoutModelShare === null ? 'n/a' : `${(doctor.stepsWithoutModelShare * 100).toFixed(1)}%`
	const methods = QUOTA_ATTACH_METHODS.map((method) => `${method}=${doctor.quotaByMethod[method]}`).join(' ')
	return [
		`antigravity_sessions: ${doctor.sessions} planner_steps=${doctor.plannerSteps} no_model=${doctor.stepsWithoutModel} (${share}) (${doctor.basis})`,
		...doctor.models.map(
			(row) =>
				`  model ${label(row.model)}: requests=${row.requests} uncached=${row.uncachedTokens} cache_read=${row.cacheReadTokens} output=${row.outputTokens} cost=${row.costUsd === null ? 'unavailable' : `$${row.costUsd.toFixed(4)}`}`,
		),
		`antigravity_quota: ${doctor.quotaRejections} ${methods}`,
		...doctor.quotaStalls.map((stall) => `  quota_stall ${new Date(stall.at).toISOString()} thread=${stall.thread.slice(0, 8)} via=${stall.method} stall=${minutes(stall.stallMs)}`),
	]
}
