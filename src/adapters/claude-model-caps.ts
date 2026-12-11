// Claude plans can carry a weekly cap on one model (Fable on Max, for example) next to the weekly window of every model.
// The usage answer (`/api/oauth/usage`, and its copy in `~/.claude.json` under `cachedUsageUtilization.utilization`)
// lists it in `limits[]`: `{ kind: 'weekly_scoped', percent, percent_precise, resets_at (ISO), scope: { model:
// { display_name } } }`. The statusline input does not carry it. Only the model's display name, the percent and the
// reset are kept.

const MINUTE = 60_000
/** A display name is a short model family name ("Fable"); anything else is not shown. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9 .-]{0,31}$/

/** One model's weekly cap as the provider read it: percent 0 to 100, reset in epoch ms. */
export interface ModelCap {
	readonly model: string
	readonly usedPercent: number
	readonly resetsAt: number
}

/** The newest reading of the model caps, with where it came from. `caps` empty: the answer named none. */
export interface ModelCapsReading {
	readonly at: number
	readonly source: 'usage_api' | 'claude_json'
	readonly caps: readonly ModelCap[]
}

/** The model-scoped weekly caps of a usage answer's `utilization` object, by model name. `null` when it has no `limits` list. */
export function parseModelCaps(utilization: unknown, nowMs: number): ModelCap[] | null {
	if (!isRecord(utilization) || !Array.isArray(utilization.limits)) return null
	const caps = new Map<string, ModelCap>()
	for (const limit of utilization.limits) {
		if (!isRecord(limit) || limit.kind !== 'weekly_scoped' || !isRecord(limit.scope) || !isRecord(limit.scope.model)) continue
		const model = limit.scope.model.display_name
		const used = typeof limit.percent_precise === 'number' ? limit.percent_precise : limit.percent
		if (typeof model !== 'string' || !MODEL_NAME.test(model) || caps.has(model)) continue
		if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100 || typeof limit.resets_at !== 'string') continue
		const resetsAt = Date.parse(limit.resets_at)
		if (!Number.isFinite(resetsAt) || resetsAt < nowMs - 2 * MINUTE) continue
		// The reset moves by up to a second between answers; to the minute it is one reset (as the windows).
		caps.set(model, { model, usedPercent: used, resetsAt: Math.round(resetsAt / MINUTE) * MINUTE })
	}
	return [...caps.values()].sort((a, b) => (a.model < b.model ? -1 : 1))
}

/** A stored cap list (`model_weekly` of a usage API line), checked again since the file can be hand-edited. */
export function readStoredModelCaps(value: unknown): ModelCap[] | null {
	if (!Array.isArray(value)) return null
	const caps: ModelCap[] = []
	for (const v of value) {
		if (!isRecord(v) || typeof v.model !== 'string' || !MODEL_NAME.test(v.model)) continue
		if (typeof v.used_percentage !== 'number' || !Number.isFinite(v.used_percentage) || typeof v.resets_at !== 'number' || !Number.isFinite(v.resets_at)) continue
		caps.push({ model: v.model, usedPercent: Math.min(100, Math.max(0, v.used_percentage)), resetsAt: v.resets_at })
	}
	return caps
}

/** The newer of two readings; either may be missing. */
export function newerModelCaps(a: ModelCapsReading | null, b: ModelCapsReading | null): ModelCapsReading | null {
	if (a === null) return b
	if (b === null) return a
	return b.at > a.at ? b : a
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
