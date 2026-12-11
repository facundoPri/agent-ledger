import type { WindowBurndown } from '../../../src/engine/plan.ts'
import type { CorePart, HourlyPart } from '../../../src/engine/snapshot.ts'
import type { PlanData } from '../../../src/plan-cli.ts'
import { hasFiveHour } from '@/screens/plan/model'
import { hourInRange, isoDay, NO_WINDOWS, type DayRange, type OpenWindows, type WindowSpan } from './filters'

const HOUR_MS = 3_600_000
const WINDOW_HARNESSES = ['claude', 'codex'] as const
const MAIN_BUCKETS: ReadonlySet<string> = new Set(['default', 'codex'])

/** A window that is open now: started, not reset, and used since its last reset (the meter's own rule). */
function openSpan(window: WindowBurndown, now: number): WindowSpan | null {
	const { startsAt, resetsAt } = window
	if (window.current === null || window.status === 'idle' || startsAt === null || resetsAt === null || resetsAt <= now) return null
	return { fromMs: startsAt, toMs: resetsAt }
}

/**
 * The open windows the range presets follow: of the first plan among the chosen harnesses (Claude, then Codex) that has
 * each one open. The 5 h preset follows Plan's rule for a 5 h window: a plan read only in its weekly window has none.
 * `harnesses` null is every harness.
 */
export function openWindows(plan: PlanData | null, harnesses: readonly string[] | null, now: number): OpenWindows {
	if (plan === null) return NO_WINDOWS
	let fiveHour: WindowSpan | null = null
	let weekly: WindowSpan | null = null
	for (const harness of WINDOW_HARNESSES) {
		if (harnesses !== null && !harnesses.includes(harness)) continue
		const view = plan[harness]
		const sub = plan.subscriptions.find((s) => s.harness === harness && s.kind === 'windows' && !s.inactive && MAIN_BUCKETS.has(s.limitBucket))
		if (view === null || sub === undefined) continue
		weekly ??= openSpan(view.weekly, now)
		if (hasFiveHour(sub)) fiveHour ??= openSpan(view.fiveHour, now)
	}
	return { 'five-hour-window': fiveHour, 'weekly-window': weekly }
}

class Index<T> {
	readonly values: T[]
	private readonly ids = new Map<T, number>()
	constructor(values: readonly T[]) {
		this.values = [...values]
		this.values.forEach((v, i) => this.ids.set(v, i))
	}
	id(value: T): number {
		let id = this.ids.get(value)
		if (id === undefined) {
			id = this.values.push(value) - 1
			this.ids.set(value, id)
		}
		return id
	}
}

/**
 * `core` as if its daily rows held only the window: one row per hourly row inside it, on the local day of its hour (the
 * window's start for the hour it opens in). Hours are whole, so the hour a window opens in counts whole. The dimension
 * lists extend `core`'s, so model colors and the subscriptions requests spend stay those of `core`.
 */
export function windowCore(core: CorePart, hourly: HourlyPart, range: DayRange): CorePart {
	const span = range.window
	if (span === undefined) return core
	const dims = {
		day: new Index(core.dims.day),
		harness: new Index(core.dims.harness),
		subscription: new Index(core.dims.subscription),
		model: new Index(core.dims.model),
		effort: new Index(core.dims.effort),
		role: new Index(core.dims.role),
		repo: new Index(core.dims.repo),
	}
	const h = hourly.hourly
	const d = hourly.dims
	const out = {
		day: [] as number[],
		harness: [] as number[],
		subscription: [] as number[],
		model: [] as number[],
		effort: [] as number[],
		role: [] as number[],
		repo: [] as number[],
		requests: [] as number[],
		uncached: [] as number[],
		cacheRead: [] as number[],
		cacheWrite: [] as number[],
		output: [] as number[],
		usd: [] as (number | null)[],
		unpriced: [] as number[],
		usdUncached: [] as (number | null)[],
		usdCacheRead: [] as (number | null)[],
		usdCacheWrite: [] as (number | null)[],
	}
	for (let i = 0; i < h.hour.length; i += 1) {
		const at = h.hour[i]! * HOUR_MS
		if (!hourInRange(at, range)) continue
		out.day.push(dims.day.id(isoDay(new Date(Math.max(at, span.fromMs)))))
		out.harness.push(dims.harness.id(d.harness[h.harness[i]!]!))
		out.subscription.push(dims.subscription.id(d.subscription[h.subscription[i]!] ?? null))
		out.model.push(dims.model.id(d.model[h.model[i]!]!))
		out.effort.push(dims.effort.id(d.effort[h.effort[i]!]!))
		out.role.push(dims.role.id(d.role[h.role[i]!]!))
		out.repo.push(dims.repo.id(d.repo[h.repo[i]!] ?? null))
		out.requests.push(h.requests[i]!)
		out.uncached.push(h.uncached[i]!)
		out.cacheRead.push(h.cacheRead[i]!)
		out.cacheWrite.push(h.cacheWrite[i]!)
		out.output.push(h.output[i]!)
		out.usd.push(h.usd[i] ?? null)
		out.unpriced.push(h.unpriced[i]!)
		// A part built before the split carries none: the kinds read as unpriced, never as $0.
		out.usdUncached.push(h.usdUncached?.[i] ?? null)
		out.usdCacheRead.push(h.usdCacheRead?.[i] ?? null)
		out.usdCacheWrite.push(h.usdCacheWrite?.[i] ?? null)
	}
	return {
		...core,
		// Screens key their memos on the version: a window's rows are other data.
		version: `${core.version}:${span.fromMs}-${span.toMs}`,
		dims: { day: dims.day.values, harness: dims.harness.values, subscription: dims.subscription.values, model: dims.model.values, effort: dims.effort.values, role: dims.role.values, repo: dims.repo.values },
		daily: out,
	}
}
