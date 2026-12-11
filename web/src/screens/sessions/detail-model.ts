import { ADDITION_KINDS, type AdditionKind } from '../../../../src/domain.ts'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import type { Unit } from '@/shell/filters'
import { overlapsStretch, stretchMask, type Stretch } from './stretch'

/** A thread's share of the detail: its request rows (in order), its tool marks and its activity, by index. */
export interface ThreadView {
	readonly id: string
	readonly label: string
	readonly role: string
	readonly requests: number
	readonly rebuilds: number
	readonly usd: number | null
	readonly unpriced: number
	readonly rows: readonly number[]
	readonly marks: readonly number[]
}

export function threadViews(d: SessionDetail): ThreadView[] {
	const rowsBy = new Map<string, number[]>()
	d.requests.rows.thread.forEach((t, i) => {
		const id = d.requests.dims.thread[t]!
		const list = rowsBy.get(id) ?? []
		list.push(i)
		rowsBy.set(id, list)
	})
	const marksBy = new Map<string, number[]>()
	d.spans.rows.thread.forEach((t, i) => {
		const id = d.spans.dims.thread[t]!
		const list = marksBy.get(id) ?? []
		list.push(i)
		marksBy.set(id, list)
	})
	return d.threads.map((t) => ({ id: t.id, label: t.label, role: t.role, requests: t.requests, rebuilds: t.rebuilds, usd: t.usd, unpriced: t.unpriced, rows: rowsBy.get(t.id) ?? [], marks: marksBy.get(t.id) ?? [] }))
}

const rowModel = (d: SessionDetail, i: number) => d.requests.dims.model[d.requests.rows.model[i]!]!
const rowEffort = (d: SessionDetail, i: number) => d.requests.dims.effort[d.requests.rows.effort[i]!]!

/** The model a thread ran at time `at`: the model of its last request row at or before it, else its first. */
export function modelAt(d: SessionDetail, rows: readonly number[], at: number): string | null {
	return modelLookup(d, rows)(at)
}

/** `modelAt` for many times over one thread: the timed rows once, then a binary search per time. */
export function modelLookup(d: SessionDetail, rows: readonly number[]): (at: number) => string | null {
	const times: number[] = []
	const models: string[] = []
	for (const i of rows) {
		const t = d.requests.rows.at[i]
		if (t === null || t === undefined) continue
		times.push(t)
		models.push(rowModel(d, i))
	}
	const first = rows[0] === undefined ? null : rowModel(d, rows[0])
	return (at) => {
		let lo = 0
		let hi = times.length
		while (lo < hi) {
			const mid = (lo + hi) >> 1
			if (times[mid]! <= at) lo = mid + 1
			else hi = mid
		}
		return lo === 0 ? first : models[lo - 1]!
	}
}

const byUnit = <T extends { usd: number | null; tokens: number }>(unit: Unit) => (a: T, b: T): number =>
	unit === 'usd' ? (b.usd ?? 0) - (a.usd ?? 0) || b.tokens - a.tokens : b.tokens - a.tokens

/** Rows where the model differs from the previous row of the same thread. */
export function modelSwitches(d: SessionDetail, rows: readonly number[]): { row: number; from: string; to: string }[] {
	const out: { row: number; from: string; to: string }[] = []
	for (let k = 1; k < rows.length; k += 1) {
		const from = rowModel(d, rows[k - 1]!)
		const to = rowModel(d, rows[k]!)
		if (from !== to) out.push({ row: rows[k]!, from, to })
	}
	return out
}

export interface ModelRoleRow {
	readonly model: string
	readonly role: 'main' | 'subagent'
	readonly requests: number
	readonly usd: number | null
	readonly tokens: number
	/** Requests with no price (a merged row with any unpriced request counts whole), and their tokens. */
	readonly unpriced: number
	readonly unpricedTokens: number
}

/** Requests, dollars and tokens by model and role, sorted by the unit. A merged row counts all its requests under its largest model. */
export function modelRoles(d: SessionDetail, unit: Unit = 'usd', stretch: Stretch | null = null): ModelRoleRow[] {
	const roleOf = new Map(d.threads.map((t) => [t.id, t.role === 'subagent' ? 'subagent' : 'main'] as const))
	const acc = new Map<string, { model: string; role: 'main' | 'subagent'; requests: number; usd: number; priced: boolean; tokens: number; unpriced: number; unpricedTokens: number }>()
	const r = d.requests.rows
	const keep = stretchMask(d, stretch)
	for (let i = 0; i < r.id.length; i += 1) {
		if (keep !== null && !keep[i]) continue
		const model = rowModel(d, i)
		const role = roleOf.get(d.requests.dims.thread[r.thread[i]!]!) ?? 'main'
		const key = `${model}|${role}`
		const a = acc.get(key) ?? { model, role, requests: 0, usd: 0, priced: false, tokens: 0, unpriced: 0, unpricedTokens: 0 }
		const tokens = r.uncached[i]! + r.cacheRead[i]! + r.cacheWrite[i]! + r.output[i]!
		a.requests += r.n[i]!
		a.tokens += tokens
		if (r.usd[i] !== null) {
			a.usd += r.usd[i]!
			a.priced = true
		} else {
			a.unpriced += r.n[i]!
			a.unpricedTokens += tokens
		}
		acc.set(key, a)
	}
	return [...acc.values()].map((a) => ({ model: a.model, role: a.role, requests: a.requests, tokens: a.tokens, usd: a.priced ? a.usd : null, unpriced: a.unpriced, unpricedTokens: a.unpricedTokens })).sort(byUnit(unit))
}

/** Share of requests per effort, largest first. */
export function effortMix(d: SessionDetail, stretch: Stretch | null = null): { effort: string; share: number }[] {
	const acc = new Map<string, number>()
	const keep = stretchMask(d, stretch)
	let total = 0
	d.requests.rows.n.forEach((n, i) => {
		if (keep !== null && !keep[i]) return
		acc.set(rowEffort(d, i), (acc.get(rowEffort(d, i)) ?? 0) + n)
		total += n
	})
	return [...acc].map(([effort, n]) => ({ effort, share: total === 0 ? 0 : n / total })).sort((a, b) => b.share - a.share)
}

export interface SubagentRow {
	readonly id: string
	readonly type: string
	readonly model: string | null
	readonly effort: string | null
	readonly ms: number
	readonly start: number | null
	readonly end: number | null
	readonly tools: number
	readonly usd: number | null
	readonly tokens: number
	readonly unpriced: number
}

const mostOf = (values: readonly string[]): string | null => {
	const count = new Map<string, number>()
	for (const v of values) count.set(v, (count.get(v) ?? 0) + 1)
	return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

/** One row per subagent thread, by dollars then tokens: type, model · effort, time from first to last activity, tool calls. */
export function subagentRows(d: SessionDetail, views: readonly ThreadView[], unit: Unit = 'usd'): SubagentRow[] {
	const extent = new Map<string, { start: number; end: number }>()
	const widen = (thread: string, start: number, end: number) => {
		const e = extent.get(thread)
		extent.set(thread, e === undefined ? { start, end } : { start: Math.min(e.start, start), end: Math.max(e.end, end) })
	}
	d.activity.rows.thread.forEach((t, i) => widen(d.activity.dims.thread[t]!, d.activity.rows.start[i]!, d.activity.rows.end[i]!))
	d.spans.rows.thread.forEach((t, i) => widen(d.spans.dims.thread[t]!, d.spans.rows.start[i]!, d.spans.rows.end[i]!))
	d.requests.rows.thread.forEach((t, i) => {
		const at = d.requests.rows.at[i]
		if (at !== null && at !== undefined) widen(d.requests.dims.thread[t]!, at, at)
	})
	const r = d.requests.rows
	return views
		.filter((v) => v.role === 'subagent')
		.map((v) => {
			const e = extent.get(v.id)
			return {
				id: v.id,
				type: v.label,
				model: mostOf(v.rows.map((i) => rowModel(d, i))),
				effort: mostOf(v.rows.map((i) => rowEffort(d, i))),
				ms: e === undefined ? 0 : e.end - e.start,
				start: e?.start ?? null,
				end: e?.end ?? null,
				tools: v.marks.reduce((sum, m) => sum + d.spans.rows.n[m]!, 0),
				usd: v.usd,
				unpriced: v.unpriced,
				tokens: v.rows.reduce((sum, i) => sum + r.uncached[i]! + r.cacheRead[i]! + r.cacheWrite[i]! + r.output[i]!, 0),
			}
		})
		.sort(byUnit(unit))
}

export interface ToolTime {
	readonly cls: string
	readonly family: string
	readonly ms: number
	readonly calls: number
	readonly errors: number
	/** Marks of this class, slowest first: each opens its slowest call. */
	readonly slowest: readonly { readonly span: string; readonly ms: number; readonly n: number; readonly start: number }[]
}

/** Tool time by class over every thread, or over one, longest first. */
export function toolsByTime(d: SessionDetail, stretch: Stretch | null = null, thread: string | null = null): ToolTime[] {
	const s = d.spans.rows
	const only = thread === null ? -1 : d.spans.dims.thread.indexOf(thread)
	const acc = new Map<number, { ms: number; calls: number; errors: number; marks: number[] }>()
	for (let i = 0; i < s.cls.length; i += 1) {
		if (thread !== null && s.thread[i] !== only) continue
		if (!overlapsStretch(stretch, s.start[i]!, s.end[i]!)) continue
		const a = acc.get(s.cls[i]!) ?? { ms: 0, calls: 0, errors: 0, marks: [] }
		a.ms += s.ms[i]!
		a.calls += s.n[i]!
		a.errors += s.errors[i]!
		a.marks.push(i)
		acc.set(s.cls[i]!, a)
	}
	return [...acc]
		.map(([cls, a]) => ({
			cls: d.spans.dims.cls[cls]!,
			family: d.spans.dims.family[cls]!,
			ms: a.ms,
			calls: a.calls,
			errors: a.errors,
			slowest: a.marks
				.map((m) => ({ span: s.slowest[m]!, ms: s.slowestMs[m]!, n: s.n[m]!, start: s.start[m]! }))
				.sort((x, y) => y.ms - x.ms)
				.slice(0, 5),
		}))
		.sort((a, b) => b.ms - a.ms || b.calls - a.calls)
}

export interface ToolTokens {
	readonly cls: string
	readonly family: string
	readonly calls: number
	/** Estimated tokens of the results, the same figure the call drawer shows as "out". */
	readonly tokensOut: number
	/** Estimated tokens of the arguments of the calls whose length is known; `null` when none is. */
	readonly tokensIn: number | null
	/** Calls whose argument length is not known: they add nothing to `tokensIn`. */
	readonly inputUnknown: number
	/** Marks of this class, largest result first: each opens its largest call. */
	readonly largest: readonly { readonly span: string; readonly tokens: number; readonly n: number; readonly start: number }[]
}

/** Tool tokens by class over every thread, largest result first. Follows the stretch the way `toolsByTime` does. */
export function toolsByTokens(d: SessionDetail, stretch: Stretch | null = null): ToolTokens[] {
	const s = d.spans.rows
	const acc = new Map<number, { calls: number; out: number; into: number; unknown: number; marks: number[] }>()
	for (let i = 0; i < s.cls.length; i += 1) {
		if (!overlapsStretch(stretch, s.start[i]!, s.end[i]!)) continue
		const a = acc.get(s.cls[i]!) ?? { calls: 0, out: 0, into: 0, unknown: 0, marks: [] }
		a.calls += s.n[i]!
		a.out += s.resultTokens[i]!
		a.into += s.inputTokens[i]!
		a.unknown += s.inputUnknown[i]!
		a.marks.push(i)
		acc.set(s.cls[i]!, a)
	}
	return [...acc]
		.map(([cls, a]) => ({
			cls: d.spans.dims.cls[cls]!,
			family: d.spans.dims.family[cls]!,
			calls: a.calls,
			tokensOut: a.out,
			tokensIn: a.unknown === a.calls ? null : a.into,
			inputUnknown: a.unknown,
			largest: a.marks
				.map((m) => ({ span: s.largest[m]!, tokens: s.largestTokens[m]!, n: s.n[m]!, start: s.start[m]! }))
				.sort((x, y) => y.tokens - x.tokens)
				.slice(0, 5),
		}))
		.sort((a, b) => b.tokensOut - a.tokensOut || b.calls - a.calls)
}

export interface SkillUse {
	readonly skill: string
	/** Stretches of consecutive requests tagged with the skill: about one per time it was used. */
	readonly runs: number
	readonly requests: number
	readonly longestMs: number
}

/**
 * Skills by how often they ran, over every thread or one, with the runs that overlap the stretch. No cost: Claude Code's
 * tag stays on the requests after the skill, so their spend is not the skill's.
 */
export function skillUses(d: SessionDetail, stretch: Stretch | null = null, thread: string | null = null): SkillUse[] {
	const acc = new Map<string, { runs: number; requests: number; longest: number }>()
	const k = d.skills.rows
	for (let i = 0; i < k.skill.length; i += 1) {
		if (thread !== null && d.skills.dims.thread[k.thread[i]!] !== thread) continue
		if (!overlapsStretch(stretch, k.start[i]!, k.end[i]!)) continue
		const name = d.skills.dims.skill[k.skill[i]!]!
		const a = acc.get(name) ?? { runs: 0, requests: 0, longest: 0 }
		a.runs += 1
		a.requests += k.requests[i]!
		a.longest = Math.max(a.longest, k.end[i]! - k.start[i]!)
		acc.set(name, a)
	}
	return [...acc]
		.map(([skill, a]) => ({ skill, runs: a.runs, requests: a.requests, longestMs: a.longest }))
		.sort((x, y) => y.runs - x.runs || y.requests - x.requests || x.skill.localeCompare(y.skill))
}

export const ADDED_LABEL: Readonly<Record<AdditionKind, string>> = {
	tool_result: 'Tool results',
	user: 'Your messages',
	injected: 'Hooks and reminders',
	base: 'System prompt and tools',
	compaction_summary: 'Compaction summary',
	skill_body: 'Skill bodies',
	skill_catalog: 'Skill catalog',
}

export interface AddedSource {
	readonly kind: AdditionKind
	readonly tokens: number
	/** What carrying these tokens through the later requests of their context cost; `null` when none of it has a price. */
	readonly usd: number | null
	/** Rows with tokens of this source and no price, and those tokens: left out of `usd`. */
	readonly unpriced: number
	readonly unpricedTokens: number
}

/** A source's figure in the unit: its carry in dollars, or its tokens. */
export const addedValue = (a: AddedSource, unit: Unit): number => (unit === 'usd' ? (a.usd ?? 0) : a.tokens)

/** Tokens that entered the context by source over some request rows, and their carry in dollars, sorted by the unit. Estimated split. */
export function addedBySource(d: SessionDetail, rows: readonly number[], unit: Unit = 'tokens'): AddedSource[] {
	const r = d.requests.rows
	return ADDITION_KINDS.map((kind) => {
		let tokens = 0
		let usd = 0
		let priced = false
		let unpriced = 0
		let unpricedTokens = 0
		for (const i of rows) {
			const t = r.added[kind][i]!
			if (t === 0) continue
			tokens += t
			const rate = r.carryRate[i]
			if (rate === null || rate === undefined) {
				unpriced += 1
				unpricedTokens += t
			} else {
				usd += (t * rate) / 1e6
				priced = true
			}
		}
		return { kind, tokens, usd: priced ? usd : null, unpriced, unpricedTokens }
	})
		.filter((a) => a.tokens > 0)
		.sort(byUnit(unit))
}

/** Cache read over the prompt (cache read + cache write + uncached input). */
export const hitRate = (t: SessionDetail['totals']): number | null => {
	const prompt = t.cacheRead + t.cacheWrite + t.uncached
	return prompt === 0 ? null : t.cacheRead / prompt
}

/**
 * The earliest rebuild that is not a compaction, over every thread, as the id of the request it happened on. Null
 * when none shows in the rows: a merged row keeps only its largest break, so a rebuild can hide behind a compaction.
 */
export function firstRebuild(d: SessionDetail, stretch: Stretch | null = null): string | null {
	const r = d.requests.rows
	let best: number | null = null
	const keep = stretchMask(d, stretch)
	for (let i = 0; i < r.id.length; i += 1) {
		if (keep !== null && !keep[i]) continue
		const c = r.breakCause[i]!
		if (c < 0 || d.requests.dims.cause[c] === 'compaction') continue
		if (best === null || (r.at[i] ?? Infinity) < (r.at[best] ?? Infinity)) best = i
	}
	return best === null ? null : (r.breakId[best] ?? r.id[best]!)
}

/** A row whose largest break rebuilt the cache. A compaction is its own mark, not a rebuild. */
export const isRebuildRow = (d: SessionDetail, i: number): boolean => {
	const c = d.requests.rows.breakCause[i]!
	return d.totals.breakAnalysis && c >= 0 && d.requests.dims.cause[c] !== 'compaction'
}

/** A moment the Timeline marks over its lanes: a cache rebuild, a compaction or a model switch, on a request row of a main thread. */
export interface TimelineMark {
	readonly kind: 'rebuild' | 'compaction' | 'model'
	readonly at: number
	readonly row: number
}

/** The marks of the main threads, in that order of kinds. Model switches are the first main thread's, as in Models. */
export function timelineMarks(d: SessionDetail, views: readonly ThreadView[]): TimelineMark[] {
	const r = d.requests.rows
	const out: TimelineMark[] = []
	for (const v of views) {
		if (v.role === 'subagent') continue
		for (const row of v.rows) {
			const at = r.at[row]
			if (at === null || at === undefined) continue
			if (isRebuildRow(d, row)) out.push({ kind: 'rebuild', at, row })
			if (r.compactions[row]! > 0) out.push({ kind: 'compaction', at, row })
		}
	}
	const main = views.find((v) => v.role !== 'subagent')
	for (const m of main === undefined ? [] : modelSwitches(d, main.rows)) {
		const at = r.at[m.row]
		if (at !== null && at !== undefined) out.push({ kind: 'model', at, row: m.row })
	}
	return out
}

export const CAUSE_LABEL: Readonly<Record<string, string>> = {
	ttl_expiry: 'after idle',
	compaction: 'after compaction',
	model_switch: 'model switch',
	prefix_mutation: 'prefix change',
	unexplained: 'unexplained',
}

/**
 * The stretches each thread worked, by thread id: its activity and tool calls, merged while the gap between them is
 * at most `gapMs`. A subagent idle for days draws as several bars, so the timeline can fold the days between.
 */
export function busyStretches(d: SessionDetail, gapMs: number): Map<string, { start: number; end: number }[]> {
	const byThread = new Map<string, { start: number; end: number }[]>()
	const add = (thread: string, start: number, end: number) => {
		const list = byThread.get(thread) ?? []
		list.push({ start, end: Math.max(start, end) })
		byThread.set(thread, list)
	}
	d.activity.rows.thread.forEach((t, i) => add(d.activity.dims.thread[t]!, d.activity.rows.start[i]!, d.activity.rows.end[i]!))
	d.spans.rows.thread.forEach((t, i) => add(d.spans.dims.thread[t]!, d.spans.rows.start[i]!, d.spans.rows.end[i]!))
	for (const [thread, list] of byThread) {
		list.sort((a, b) => a.start - b.start)
		const merged: { start: number; end: number }[] = []
		for (const s of list) {
			const last = merged.at(-1)
			if (last !== undefined && s.start - last.end <= gapMs) last.end = Math.max(last.end, s.end)
			else merged.push({ ...s })
		}
		byThread.set(thread, merged)
	}
	return byThread
}
