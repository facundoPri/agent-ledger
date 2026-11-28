import type { ModelId } from '../../src/domain.ts'
import { selectModelSnapshot } from '../../src/engine/cost.ts'
import { loadPriceSnapshots } from '../../src/prices/load.ts'
import { argValue, coverageNote, DEFAULT_REPORT_SINCE, isMainModule, parseSince, readProcessFile, writeProcessFile } from './shared.ts'
import type {
	CacheBreakPoint,
	CompactionEvent,
	DispatchFact,
	ErrorEvent,
	OrcaFile,
	OrcaMessage,
	RequestPoint,
	SessionFact,
	SessionsFile,
	SkillUse,
	ThreadFact,
	TimelineSlice,
	TokenTotals,
	ToolCall,
} from './types.ts'

// ---------- Lookup tables ----------

const LOCAL_OFFSET_MS = -3 * 3_600_000
const MINUTE_MS = 60_000
const BUCKET_MS = 5 * MINUTE_MS
const BUCKETS_PER_HALF_HOUR = 6

const PROJECT_GROUPS = ['account-entry-manager', 'agent-ledger', 'link-log', 'bots', 'other']
const NAMED_PROJECTS = new Set(PROJECT_GROUPS.slice(0, 3))

/** First marker contained in the model name wins. */
const FAMILY_MARKERS: readonly (readonly [string, string])[] = [
	['fable', 'fable'],
	['opus', 'opus'],
	['sonnet', 'sonnet'],
	['haiku', 'haiku'],
	['gpt', 'gpt'],
	['codex', 'gpt'],
	['gemini', 'gemini'],
]
const PROVIDERS = ['claude', 'gemini', 'codex']
const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku', 'gpt', 'gemini', 'other']
const STRONG_FAMILIES = new Set(['opus', 'fable'])
/** One step down the price ladder for the what-if in table 6g. */
const REPRICE_TARGET: Readonly<Record<string, string>> = { fable: 'claude-opus-5-5', opus: 'claude-sonnet-5-5' }

/** Ordered: first matching worktree pattern wins, no match is an implementation worker. */
const WORKER_CLASS_RULES: readonly (readonly [RegExp, string])[] = [
	[/^arena-|-arena$/, 'arena'],
	[/^retro-/, 'retro'],
	[/-conflicts$/, 'conflict'],
	[/research/, 'research'],
]
const NON_WORKER_CLASS: Readonly<Record<string, string>> = { bot_chat: 'orchestrator', plain: 'plain' }

/** What the orchestrator's process skill requires of every implementation worker spec. */
const REQUIRED_FEATURES = [
	'poteto_mode',
	'one_pr_per_ticket',
	'no_merge',
	'babysit',
	'coderabbit',
	'coderabbit_cap',
	'gpt_review',
	'status_before_wait',
	'linear_ticket',
]
const WORKER_MESSAGE_TYPES = ['ask', 'status', 'escalation', 'handoff', 'worker_done']
/** Endpoint classes that mean the worker itself sent the message. */
const WORKER_SENDER_KINDS = new Set(['dispatch', 'structured'])

/** Tool time that is the owner answering, not work. */
const NON_WORK_TOOLS = new Set(['AskUserQuestion'])

const LENGTH_BUCKETS: readonly (readonly [number, string])[] = [
	[50, '20-49'],
	[100, '50-99'],
	[200, '100-199'],
	[400, '200-399'],
	[Infinity, '400+'],
]
const GAP_BUCKETS: readonly (readonly [number, string])[] = [
	[10, '5-10 min'],
	[30, '10-30 min'],
	[60, '30-60 min'],
	[120, '1-2 h'],
	[360, '2-6 h'],
	[Infinity, '>6 h'],
]

const MIN_REQUESTS_FOR_TABLE = 200
const MIN_REQUESTS_FOR_RANKING = 100
const MIN_REQUESTS_FOR_BUCKETS = 20
const MIN_GROUP_FOR_OUTLIERS = 5
const RETRY_WINDOW_MS = 2 * MINUTE_MS
const SMALL_SUBAGENT_REQUESTS = 3
const SHORT_SUBAGENT_REQUESTS = 10
const OVERSIZED_SHARE = 0.8
const OVERSIZED_MIN_THREADS = 5
const CHARS_PER_TOKEN = 4
const LONG_TOOL_MS = 3_600_000
const ACTIVITY_ROWS = 14

function projectGroup(project: string): string {
	if (NAMED_PROJECTS.has(project)) return project
	return project.startsWith('bot:') ? 'bots' : 'other'
}

function familyOf(model: string): string {
	return FAMILY_MARKERS.find(([marker]) => model.includes(marker))?.[1] ?? 'other'
}

function classOfWorktree(worktree: string | null): string {
	if (worktree === null) return 'implementation'
	return WORKER_CLASS_RULES.find(([pattern]) => pattern.test(worktree))?.[1] ?? 'implementation'
}

function sessionClass(s: SessionFact): string {
	return s.orca.role === 'worker' ? classOfWorktree(s.worktree) : (NON_WORKER_CLASS[s.orca.role] ?? 'plain')
}

// ---------- Numeric helpers ----------

function sum(values: readonly number[]): number {
	let total = 0
	for (const value of values) total += value
	return total
}

function quantile(values: readonly number[], q: number): number | null {
	if (values.length === 0) return null
	const sorted = [...values].sort((a, b) => a - b)
	const position = (sorted.length - 1) * q
	const low = Math.floor(position)
	const high = Math.ceil(position)
	return sorted[low] + (sorted[high] - sorted[low]) * (position - low)
}

const median = (values: readonly number[]): number | null => quantile(values, 0.5)

function coefficientOfVariation(values: readonly number[]): number | null {
	if (values.length < 2) return null
	const mean = sum(values) / values.length
	if (mean === 0) return null
	const variance = sum(values.map((value) => (value - mean) ** 2)) / values.length
	return Math.sqrt(variance) / mean
}

function ratio(numerator: number, denominator: number): number | null {
	return denominator > 0 ? numerator / denominator : null
}

function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
	const groups = new Map<K, T[]>()
	for (const item of items) {
		const k = key(item)
		const list = groups.get(k)
		if (list === undefined) groups.set(k, [item])
		else list.push(item)
	}
	return groups
}

function mostCommon<T>(items: readonly T[]): T | null {
	let best: T | null = null
	let bestCount = 0
	for (const [value, list] of groupBy(items, (item) => item)) {
		if (list.length > bestCount) {
			best = value
			bestCount = list.length
		}
	}
	return best
}

interface Stat {
	n: number
	median: number | null
	p90: number | null
	cv: number | null
}

function stat(values: readonly number[]): Stat {
	return {
		n: values.length,
		median: median(values),
		p90: quantile(values, 0.9),
		cv: coefficientOfVariation(values),
	}
}

const zeroTokens = (): TokenTotals => ({
	uncached: 0,
	cacheRead: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
	output: 0,
	reasoning: 0,
})

function addTokens(target: TokenTotals, add: TokenTotals): void {
	target.uncached += add.uncached
	target.cacheRead += add.cacheRead
	target.cacheWrite5m += add.cacheWrite5m
	target.cacheWrite1h += add.cacheWrite1h
	target.output += add.output
	target.reasoning += add.reasoning
}

const promptOf = (t: TokenTotals): number => t.uncached + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h

// ---------- Inputs and views ----------

export interface Range {
	since: number
	until: number
}

export interface Files {
	claude: SessionsFile | null
	codex: SessionsFile | null
	gemini: SessionsFile | null
	orca: OrcaFile | null
}

const inRange = (at: number, range: Range): boolean => at >= range.since && at < range.until

export function allSessions(files: Files): SessionFact[] {
	return [files.claude, files.codex, files.gemini].flatMap((file) => file?.sessions ?? [])
}

export interface ThreadView {
	index: number
	fact: ThreadFact
	requests: RequestPoint[]
}

/** One session clipped to the range. Sessions with no request in range have no view. */
export interface View {
	s: SessionFact
	id8: string
	group: string
	cls: string
	clipped: boolean
	mainIndex: number
	threads: ThreadView[]
	requests: RequestPoint[]
	toolCalls: ToolCall[]
	slices: TimelineSlice[]
	skills: SkillUse[]
	compactions: CompactionEvent[]
	cacheBreaks: CacheBreakPoint[]
	errors: ErrorEvent[]
}

export function buildViews(files: Files, range: Range): View[] {
	const views: View[] = []
	for (const s of allSessions(files)) {
		const requests = s.requests.filter((r) => inRange(r.at, range))
		if (requests.length === 0) continue
		const threads = s.threads.map((fact, index): ThreadView => ({ index, fact, requests: [] }))
		for (const r of requests) threads[r.thread].requests.push(r)
		const mainIndex = Math.max(0, s.threads.findIndex((t) => t.kind === 'main'))
		views.push({
			s,
			id8: s.sessionId.slice(0, 8),
			group: projectGroup(s.project),
			cls: sessionClass(s),
			clipped: s.startedAt < range.since,
			mainIndex,
			threads,
			requests,
			toolCalls: s.toolCalls.filter((c) => inRange(c.start, range)),
			slices: s.timeline
				.map((slice) => ({ ...slice, start: Math.max(slice.start, range.since), end: Math.min(slice.end, range.until) }))
				.filter((slice) => slice.end > slice.start),
			skills: s.skills.filter((u) => inRange(u.at, range)),
			compactions: s.compactions.filter((c) => inRange(c.at, range)),
			cacheBreaks: s.cacheBreaks.filter((b) => inRange(b.at, range)),
			errors: s.errors.filter((e) => inRange(e.at, range)),
		})
	}
	return views
}

const threadKind = (v: View, thread: number): string => v.s.threads[thread]?.kind ?? 'main'

function toolOfSlice(v: View, slice: TimelineSlice): ToolCall | null {
	return slice.call === undefined ? null : (v.s.toolCalls[slice.call] ?? null)
}

function isActiveSlice(v: View, slice: TimelineSlice): boolean {
	if (slice.state === 'model') return true
	if (slice.state !== 'tool') return false
	const tool = toolOfSlice(v, slice)?.tool
	return tool === undefined || !NON_WORK_TOOLS.has(tool)
}

function activeMsIn(v: View, from: number, to: number): number {
	let total = 0
	for (const slice of v.slices) {
		if (!isActiveSlice(v, slice)) continue
		total += Math.max(0, Math.min(slice.end, to) - Math.max(slice.start, from))
	}
	return total
}

function dispatchesOf(s: SessionFact, orca: OrcaFile | null): DispatchFact[] {
	if (orca === null) return []
	const ids = new Set(s.orca.dispatchIds)
	return orca.dispatches.filter((d) => ids.has(d.id))
}

function messagesOf(s: SessionFact, orca: OrcaFile | null, range: Range): OrcaMessage[] {
	if (orca === null) return []
	const ids = new Set(s.orca.dispatchIds)
	return orca.messages.filter((m) => m.dispatchId !== null && ids.has(m.dispatchId) && inRange(m.at, range))
}

// ---------- Usage cells: tokens by session, thread, and model ----------

/**
 * Requests of one model on one thread, clipped to the range. `RequestPoint` has no cache-write
 * tiers, so a clipped thread's tiers are the thread totals scaled by the in-range share of each
 * quantity. Threads wholly in range keep exact totals (`exact`).
 */
export interface UsageCell {
	v: View
	thread: number
	kind: string
	model: string
	requests: RequestPoint[]
	/** Requests with a recorded cost. GPT and Gemini have no price, so their cells have none and their `usd` is not a cost. */
	priced: number
	usd: number
	prompt: number
	tokens: TokenTotals
	exact: boolean
}

interface FullSums {
	n: number
	out: number
	read: number
	rest: number
}

function scaledTokens(requests: readonly RequestPoint[], full: TokenTotals | undefined, all: FullSums | undefined): { tokens: TokenTotals; exact: boolean } {
	const out = sum(requests.map((r) => r.outputTokens))
	const read = sum(requests.map((r) => r.cacheReadTokens))
	const rest = sum(requests.map((r) => r.promptTokens - r.cacheReadTokens))
	if (full === undefined || all === undefined) {
		return { tokens: { ...zeroTokens(), uncached: rest, cacheRead: read, output: out }, exact: false }
	}
	if (requests.length === all.n) return { tokens: { ...full }, exact: true }
	const outShare = ratio(out, all.out) ?? requests.length / all.n
	const readShare = ratio(read, all.read) ?? requests.length / all.n
	const restShare = ratio(rest, all.rest) ?? requests.length / all.n
	return {
		tokens: {
			uncached: full.uncached * restShare,
			cacheRead: full.cacheRead * readShare,
			cacheWrite5m: full.cacheWrite5m * restShare,
			cacheWrite1h: full.cacheWrite1h * restShare,
			output: full.output * outShare,
			reasoning: full.reasoning * outShare,
		},
		exact: false,
	}
}

export function buildCells(views: readonly View[]): UsageCell[] {
	const cells: UsageCell[] = []
	for (const v of views) {
		const full = new Map<string, FullSums>()
		for (const r of v.s.requests) {
			const key = `${r.thread}|${r.model}`
			const sums = full.get(key) ?? { n: 0, out: 0, read: 0, rest: 0 }
			sums.n += 1
			sums.out += r.outputTokens
			sums.read += r.cacheReadTokens
			sums.rest += r.promptTokens - r.cacheReadTokens
			full.set(key, sums)
		}
		for (const t of v.threads) {
			for (const [model, requests] of groupBy(t.requests, (r) => r.model)) {
				const usage = t.fact.models.find((m) => m.model === model)
				const { tokens, exact } = scaledTokens(requests, usage?.tokens, full.get(`${t.index}|${model}`))
				cells.push({
					v,
					thread: t.index,
					kind: t.fact.kind,
					model,
					requests,
					priced: requests.filter((r) => r.costUsd !== null).length,
					usd: sum(requests.map((r) => r.costUsd ?? 0)),
					prompt: sum(requests.map((r) => r.promptTokens)),
					tokens,
					exact,
				})
			}
		}
	}
	return cells
}

interface Agg {
	requests: number
	/** Requests with a recorded cost; `usd` sums only these. */
	priced: number
	usd: number
	prompt: number
	tokens: TokenTotals
	exact: boolean
}

function aggregate(cells: readonly UsageCell[]): Agg {
	const agg: Agg = { requests: 0, priced: 0, usd: 0, prompt: 0, tokens: zeroTokens(), exact: true }
	for (const cell of cells) {
		agg.requests += cell.requests.length
		agg.priced += cell.priced
		agg.usd += cell.usd
		agg.prompt += cell.prompt
		agg.exact = agg.exact && cell.exact
		addTokens(agg.tokens, cell.tokens)
	}
	return agg
}

// ---------- Prices ----------

interface PriceCard {
	input: number | null
	output: number | null
	cacheRead: number | null
	cacheWrite5m: number | null
	cacheWrite1h: number | null
}

function priceCardFor(model: string): PriceCard | null {
	const snapshots = loadPriceSnapshots()
	return selectModelSnapshot(snapshots, Number.POSITIVE_INFINITY, model as ModelId)?.models[model] ?? null
}

interface TierUsd {
	uncached: number
	cacheRead: number
	cacheWrite5m: number
	cacheWrite1h: number
	output: number
}

/** List price of the tokens by tier; ignores the large-prompt band, which only Haiku has. Null when the model has no card. */
function listPriceTiers(model: string, tokens: TokenTotals): TierUsd | null {
	const card = priceCardFor(model)
	if (card === null) return null
	const perMillion = (count: number, price: number | null): number => (count * (price ?? 0)) / 1e6
	return {
		uncached: perMillion(tokens.uncached, card.input),
		cacheRead: perMillion(tokens.cacheRead, card.cacheRead),
		cacheWrite5m: perMillion(tokens.cacheWrite5m, card.cacheWrite5m),
		cacheWrite1h: perMillion(tokens.cacheWrite1h, card.cacheWrite1h),
		output: perMillion(tokens.output, card.output),
	}
}

function listPriceUsd(model: string, tokens: TokenTotals): number | null {
	const tiers = listPriceTiers(model, tokens)
	return tiers === null ? null : sum(Object.values(tiers))
}

function cacheWriteUsd(model: string, tokens: TokenTotals): number {
	const card = priceCardFor(model)
	if (card === null) return 0
	return (tokens.cacheWrite5m * (card.cacheWrite5m ?? 0) + tokens.cacheWrite1h * (card.cacheWrite1h ?? 0)) / 1e6
}

// ---------- 1. By model ----------

interface UsageRow {
	requests: number
	priced: number
	tokens: TokenTotals
	usd: number
	shareUsd: number | null
	subagentShareOfUsd: number | null
	medianPromptTokens: number | null
	medianUsdPerRequest: number | null
	exactTokens: boolean
}

function usageRow(cells: readonly UsageCell[], totalUsd: number): UsageRow {
	const agg = aggregate(cells)
	const requests = cells.flatMap((c) => c.requests)
	const priced = requests.filter((r) => r.costUsd !== null).map((r) => r.costUsd as number)
	return {
		requests: agg.requests,
		priced: agg.priced,
		tokens: agg.tokens,
		usd: agg.usd,
		shareUsd: ratio(agg.usd, totalUsd),
		subagentShareOfUsd: ratio(sum(cells.filter((c) => c.kind === 'subagent').map((c) => c.usd)), agg.usd),
		medianPromptTokens: median(requests.map((r) => r.promptTokens)),
		medianUsdPerRequest: median(priced),
		exactTokens: agg.exact,
	}
}

export function computeByModel(cells: readonly UsageCell[], totalUsd: number) {
	const models = [...groupBy(cells, (c) => c.model).entries()]
		.map(([model, list]) => ({ model, family: familyOf(model), ...usageRow(list, totalUsd) }))
		.sort((a, b) => b.usd - a.usd || b.requests - a.requests)
	const byModelProject = [...groupBy(cells, (c) => `${c.model}|${c.v.group}`).entries()].map(([key, list]) => {
		const [model, project] = key.split('|')
		const agg = aggregate(list)
		return { model, project, requests: agg.requests, priced: agg.priced, usd: agg.usd }
	})
	const byProject = PROJECT_GROUPS.map((project) => {
		const agg = aggregate(cells.filter((c) => c.v.group === project))
		return { project, requests: agg.requests, usd: agg.usd }
	})
	const familyKind = [...groupBy(cells, (c) => `${familyOf(c.model)}|${c.kind}`).entries()]
		.map(([key, list]) => {
			const [family, kind] = key.split('|')
			const agg = aggregate(list)
			return {
				family,
				kind,
				threads: new Set(list.map((c) => `${c.v.s.sessionId}|${c.thread}`)).size,
				requests: agg.requests,
				priced: agg.priced,
				promptTokens: agg.prompt,
				outputTokens: agg.tokens.output,
				usd: agg.usd,
				shareUsd: ratio(agg.usd, totalUsd),
			}
		})
		.sort((a, b) => FAMILIES.indexOf(a.family) - FAMILIES.indexOf(b.family) || a.kind.localeCompare(b.kind))
	const tierModels = [...new Set(cells.filter((c) => priceCardFor(c.model) !== null).map((c) => c.model))]
	const tierUsd = tierModels.map((model) => {
		const tiers: TierUsd = { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }
		for (const c of cells.filter((x) => x.model === model)) {
			const t = listPriceTiers(model, c.tokens)
			if (t === null) continue
			for (const key of Object.keys(tiers) as (keyof TierUsd)[]) tiers[key] += t[key]
		}
		return { model, ...tiers }
	})
	return {
		total: usageRow(cells, totalUsd),
		tierUsd,
		models,
		byModelProject,
		byProject,
		familyKind,
		allocatedCells: cells.filter((c) => !c.exact).length,
		cells: cells.length,
	}
}

export function computeCodexKinds(views: readonly View[], range: Range) {
	const codex = views.filter((v) => v.s.provider === 'codex')
	return [...groupBy(codex, (v) => v.s.codex?.kind ?? 'other').entries()].map(([kind, list]) => {
		const requests = list.flatMap((v) => v.requests)
		const prompt = sum(requests.map((r) => r.promptTokens))
		return {
			kind,
			sessions: list.length,
			requests: requests.length,
			promptTokens: prompt,
			outputTokens: sum(requests.map((r) => r.outputTokens)),
			cacheReadShare: ratio(sum(requests.map((r) => r.cacheReadTokens)), prompt),
			activeMin: sum(list.map((v) => activeMsIn(v, range.since, range.until))) / MINUTE_MS,
			models: [...new Set(requests.map((r) => r.model))].sort(),
		}
	})
}

// ---------- 2. By skill ----------

export function computeSkills(views: readonly View[], totalUsd: number) {
	interface Acc {
		sessions: Set<string>
		invocations: number
		requests: number
		usd: number
		activeMs: number
		usdByGroup: Record<string, number>
	}
	const accs = new Map<string, Acc>()
	const acc = (name: string): Acc => {
		let a = accs.get(name)
		if (a === undefined) {
			a = { sessions: new Set(), invocations: 0, requests: 0, usd: 0, activeMs: 0, usdByGroup: {} }
			accs.set(name, a)
		}
		return a
	}
	let unattributed = { requests: 0, usd: 0 }
	for (const v of views) {
		for (const use of v.skills) {
			const a = acc(use.name)
			a.sessions.add(v.s.sessionId)
			a.invocations += 1
		}
		for (const [name, requests] of groupBy(v.requests, (r) => r.skill)) {
			const usd = sum(requests.map((r) => r.costUsd ?? 0))
			if (name === null) {
				unattributed = { requests: unattributed.requests + requests.length, usd: unattributed.usd + usd }
				continue
			}
			const a = acc(name)
			a.sessions.add(v.s.sessionId)
			a.requests += requests.length
			a.usd += usd
			a.usdByGroup[v.group] = (a.usdByGroup[v.group] ?? 0) + usd
			// Limitation: one span from the first to the last attributed request, so idle time between separate uses of a skill is included and alternating skills overlap. Exact segments need a new attribution model.
			const times = requests.map((r) => r.at)
			a.activeMs += activeMsIn(v, Math.min(...times), Math.max(...times))
		}
	}
	const rows = [...accs.entries()]
		.map(([name, a]) => ({
			skill: name,
			sessions: a.sessions.size,
			invocations: a.invocations,
			requests: a.requests,
			usd: a.usd,
			shareUsd: ratio(a.usd, totalUsd),
			activeMin: a.activeMs / MINUTE_MS,
			usdByGroup: a.usdByGroup,
		}))
		.sort((a, b) => b.usd - a.usd || b.invocations - a.invocations)
	const catalogs = views.filter((v) => v.s.provider === 'claude' && v.s.catalogSkills !== null).map((v) => v.s.catalogSkills as number)
	return {
		top: rows.slice(0, 25),
		skillsSeen: rows.length,
		attributedUsd: sum(rows.map((r) => r.usd)),
		unattributed,
		catalogSessions: catalogs.length,
		catalogSkillsMedian: median(catalogs),
	}
}

// ---------- 3. Standardization of workers ----------

export interface WorkerRow {
	id8: string
	provider: string
	project: string
	rawProject: string
	worktree: string | null
	cls: string
	agent: string
	model: string
	clipped: boolean
	specChars: number | null
	specSource: 'spec' | 'dispatch' | 'none'
	headings: number | null
	features: string[] | null
	activeMin: number
	requests: number
	usd: number | null
	tokens: number
	subagentThreads: number
	skillsInvoked: number
	sent: Record<string, number>
	messages: number
	received: number
	compactions: number
	cacheBreaks: number
	errors: Record<string, number>
	maxPromptTokens: number
	conformance: number | null
	flags: string[]
}

function workerRow(v: View, orca: OrcaFile | null, range: Range): WorkerRow {
	const s = v.s
	const dispatches = dispatchesOf(s, orca)
	const messages = messagesOf(s, orca, range)
	const sent: Record<string, number> = {}
	for (const type of WORKER_MESSAGE_TYPES) sent[type] = 0
	for (const m of messages) {
		if (m.fromKind !== undefined && WORKER_SENDER_KINDS.has(m.fromKind) && m.type in sent) sent[m.type] += 1
	}
	const errors: Record<string, number> = {}
	for (const e of v.errors) errors[e.kind] = (errors[e.kind] ?? 0) + 1
	const dispatchChars = dispatches.map((d) => d.specChars).filter((n): n is number => n !== null)
	const specSource = s.spec !== undefined ? 'spec' : dispatchChars.length > 0 ? 'dispatch' : 'none'
	const priced = v.requests.some((r) => r.costUsd !== null)
	const features = s.spec?.features ?? null
	const required = REQUIRED_FEATURES.filter((f) => features?.includes(f))
	return {
		id8: v.id8,
		provider: s.provider,
		project: v.group,
		rawProject: s.project,
		worktree: s.worktree,
		cls: v.cls,
		agent: dispatches[0]?.agent ?? s.provider,
		model: (mostCommon(v.requests.filter((r) => r.thread === v.mainIndex).map((r) => r.model)) ?? '?').replace(/^claude-/, ''),
		clipped: v.clipped,
		specChars: s.spec?.chars ?? (dispatchChars.length > 0 ? sum(dispatchChars) : null),
		specSource,
		headings: s.spec?.headings ?? null,
		features,
		activeMin: activeMsIn(v, range.since, range.until) / MINUTE_MS,
		requests: v.requests.length,
		usd: priced ? sum(v.requests.map((r) => r.costUsd ?? 0)) : null,
		tokens: sum(v.requests.map((r) => r.promptTokens + r.outputTokens)),
		subagentThreads: v.threads.filter((t) => t.fact.kind === 'subagent' && t.requests.length > 0).length,
		skillsInvoked: new Set(v.skills.map((u) => u.name)).size,
		sent,
		messages: sum(Object.values(sent)),
		received: messages.filter((m) => m.toKind === 'dispatch').length,
		compactions: v.compactions.length,
		cacheBreaks: v.cacheBreaks.length,
		errors,
		maxPromptTokens: Math.max(...v.requests.map((r) => r.promptTokens)),
		conformance: v.cls === 'implementation' && features !== null ? required.length / REQUIRED_FEATURES.length : null,
		flags: [],
	}
}

const DISPERSION_METRICS: readonly (readonly [string, (r: WorkerRow) => number | null])[] = [
	['specChars', (r) => r.specChars],
	['activeMin', (r) => r.activeMin],
	['requests', (r) => r.requests],
	['usd', (r) => r.usd],
	['messages', (r) => r.messages],
	['subagents', (r) => r.subagentThreads],
]

function dispersion(rows: readonly WorkerRow[], groupOf: (r: WorkerRow) => string, order: readonly string[]) {
	return order
		.map((group) => {
			const members = rows.filter((r) => groupOf(r) === group)
			const metrics: Record<string, Stat> = {}
			for (const [name, pick] of DISPERSION_METRICS) {
				metrics[name] = stat(members.map(pick).filter((x): x is number => x !== null))
			}
			return { group, n: members.length, metrics }
		})
		.filter((row) => row.n > 0)
}

export function computeStandardization(views: readonly View[], orca: OrcaFile | null, range: Range) {
	const rows = views.filter((v) => v.s.orca.role === 'worker').map((v) => workerRow(v, orca, range))

	const outlierMetrics: readonly (readonly [string, (r: WorkerRow) => number | null])[] = [
		['requests', (r) => r.requests],
		['usd', (r) => r.usd],
		['activeMin', (r) => r.activeMin],
	]
	for (const members of groupBy(rows, (r) => r.project).values()) {
		if (members.length < MIN_GROUP_FOR_OUTLIERS) continue
		for (const [name, pick] of outlierMetrics) {
			const p90 = quantile(members.map(pick).filter((x): x is number => x !== null), 0.9)
			if (p90 === null) continue
			for (const r of members) {
				const value = pick(r)
				if (value !== null && value > p90) r.flags.push(`${name}>p90`)
			}
		}
	}
	for (const r of rows) if (r.conformance !== null && r.conformance < 0.5) r.flags.push('conformance<50%')

	const classes = [...new Set(rows.map((r) => r.cls))].sort()
	const withSpec = rows.filter((r) => r.features !== null)
	const otherFeatures = [...new Set(withSpec.flatMap((r) => r.features ?? []))]
		.filter((f) => !REQUIRED_FEATURES.includes(f))
		.sort()
	const features = [...REQUIRED_FEATURES, ...otherFeatures]
	const groups = [...PROJECT_GROUPS, 'ALL']
	const featureShare: Record<string, Record<string, number | null>> = {}
	const specWorkers: Record<string, number> = {}
	for (const group of groups) {
		const members = withSpec.filter((r) => group === 'ALL' || r.project === group)
		specWorkers[group] = members.length
		for (const feature of features) {
			featureShare[feature] ??= {}
			featureShare[feature][group] = ratio(members.filter((r) => r.features?.includes(feature)).length, members.length)
		}
	}
	const conformanceByProject = PROJECT_GROUPS.map((project) => {
		const scores = rows.filter((r) => r.project === project && r.conformance !== null).map((r) => r.conformance as number)
		return {
			project,
			n: scores.length,
			min: scores.length > 0 ? Math.min(...scores) : null,
			median: median(scores),
			mean: scores.length > 0 ? sum(scores) / scores.length : null,
			max: scores.length > 0 ? Math.max(...scores) : null,
			under50: scores.filter((x) => x < 0.5).length,
		}
	}).filter((row) => row.n > 0)

	return {
		workers: rows,
		byProject: dispersion(rows, (r) => r.project, PROJECT_GROUPS),
		byClass: dispersion(rows, (r) => r.cls, classes),
		byAgent: dispersion(rows, (r) => r.agent, [...new Set(rows.map((r) => r.agent))].sort()),
		features: { names: features, groups, share: featureShare, specWorkers, required: REQUIRED_FEATURES },
		conformanceByProject,
		workersWithoutSpec: rows.length - withSpec.length,
	}
}

// ---------- 4. Degradation ----------

export interface Degradation {
	id8: string
	provider: string
	project: string
	worktree: string | null
	cls: string
	mainRequests: number
	compactions: number
	maxPromptTokens: number
	breaks: number
	/** False when no request of the session has a price (GPT, Gemini), so waste USD is unknown rather than zero. */
	priced: boolean
	breakWasteUsd: number
	toolErrorRate: { first: number | null; last: number | null; all: number | null }
	usdPerRequest: { first: number | null; last: number | null }
	usdPerMPrompt: { first: number | null; last: number | null }
	promptTokens: { first: number | null; last: number | null }
	gapMin: { first: number | null; last: number | null }
	quotaRejected: number
	apiError: number
	score: number
}

function gapsMin(requests: readonly RequestPoint[]): number[] {
	return requests.slice(1).map((r, i) => (r.at - requests[i].at) / MINUTE_MS)
}

function errorRate(calls: readonly ToolCall[]): number | null {
	return ratio(calls.filter((c) => c.isError).length, calls.length)
}

/** Cost and prompt tokens are both taken over priced requests, so an unpriced model gives null, not $0. */
export function usdPerMPrompt(requests: readonly RequestPoint[]): number | null {
	const priced = requests.filter((r) => r.costUsd !== null)
	const prompt = sum(priced.map((r) => r.promptTokens))
	return prompt > 0 ? (sum(priced.map((r) => r.costUsd as number)) / prompt) * 1e6 : null
}

function degradationOf(v: View): Degradation {
	const main = v.requests.filter((r) => r.thread === v.mainIndex).sort((a, b) => a.at - b.at)
	const third = Math.floor(main.length / 3)
	const first = main.slice(0, third)
	const last = main.slice(main.length - third)
	const calls = v.toolCalls.filter((c) => c.thread === v.mainIndex && !NON_WORK_TOOLS.has(c.tool))
	const firstCalls = calls.filter((c) => c.start < main[third].at)
	const lastCalls = calls.filter((c) => c.start >= main[main.length - third].at)
	const breaks = v.cacheBreaks.filter((b) => b.thread === v.mainIndex)
	const priced = (rs: readonly RequestPoint[]): number[] => rs.filter((r) => r.costUsd !== null).map((r) => r.costUsd as number)
	return {
		id8: v.id8,
		provider: v.s.provider,
		project: v.group,
		worktree: v.s.worktree,
		cls: v.cls,
		mainRequests: main.length,
		compactions: v.compactions.length,
		maxPromptTokens: Math.max(...main.map((r) => r.promptTokens)),
		breaks: breaks.length,
		priced: v.requests.some((r) => r.costUsd !== null),
		breakWasteUsd: sum(breaks.map((b) => b.wasteUsd ?? 0)),
		toolErrorRate: { first: errorRate(firstCalls), last: errorRate(lastCalls), all: errorRate(calls) },
		usdPerRequest: { first: median(priced(first)), last: median(priced(last)) },
		usdPerMPrompt: { first: usdPerMPrompt(first), last: usdPerMPrompt(last) },
		promptTokens: { first: median(first.map((r) => r.promptTokens)), last: median(last.map((r) => r.promptTokens)) },
		gapMin: { first: median(gapsMin(first)), last: median(gapsMin(last)) },
		quotaRejected: v.errors.filter((e) => e.kind === 'quota_rejected').length,
		apiError: v.errors.filter((e) => e.kind === 'api_error').length,
		score: 0,
	}
}

const ratioOf = (pair: { first: number | null; last: number | null }): number | null =>
	pair.first !== null && pair.last !== null && pair.first > 0 ? pair.last / pair.first : null

/** Signals where a larger value means a worse session; each is turned into a percentile rank among the ranked sessions. */
const DEGRADATION_SIGNALS: readonly (readonly [string, (d: Degradation) => number | null])[] = [
	['usd per request, last/first', (d) => ratioOf(d.usdPerRequest)],
	['usd per Mtok prompt, last/first', (d) => ratioOf(d.usdPerMPrompt)],
	['tool-error rate, last minus first', (d) => (d.toolErrorRate.first !== null && d.toolErrorRate.last !== null ? d.toolErrorRate.last - d.toolErrorRate.first : null)],
	['gap between requests, last/first', (d) => ratioOf(d.gapMin)],
	['compactions', (d) => d.compactions],
	['cache-break waste usd', (d) => d.breakWasteUsd],
	['quota_rejected + api_error', (d) => d.quotaRejected + d.apiError],
]

function rankScores(items: Degradation[]): void {
	for (const [, pick] of DEGRADATION_SIGNALS) {
		const sorted = items.map(pick).filter((x): x is number => x !== null).sort((a, b) => a - b)
		for (const d of items) {
			const value = pick(d)
			if (value === null || sorted.length < 2) continue
			const below = sorted.filter((x) => x < value).length
			const ties = sorted.filter((x) => x === value).length
			d.score += (below + (ties - 1) / 2) / (sorted.length - 1)
		}
	}
}

export interface RetryTally {
	calls: number
	failed: number
	failedRepeated: number
	repeatCalls: number
}

const emptyRetryTally = (): RetryTally => ({ calls: 0, failed: 0, failedRepeated: 0, repeatCalls: 0 })

/**
 * Calls of one key on one thread, in start order. A retry is a same-key call that starts at or after a
 * failure ended and within the window; a call that started before the failure ended is not a retry.
 * The scan indexes into `calls` instead of slicing, so it allocates nothing per call; it stays
 * quadratic in the calls of one key on one thread, which is small in practice.
 */
export function scanRetries(calls: readonly ToolCall[], tally: RetryTally, repeatsByKey: Map<string, number> | null, key: string): void {
	const failEnd = (c: ToolCall): number => c.end ?? c.start
	const isRetryOf = (failure: ToolCall, next: ToolCall): boolean => {
		const delay = next.start - failEnd(failure)
		return delay >= 0 && delay <= RETRY_WINDOW_MS
	}
	for (let i = 0; i < calls.length; i++) {
		tally.calls += 1
		if (!calls[i].isError) continue
		tally.failed += 1
		for (let j = i + 1; j < calls.length; j++) {
			if (isRetryOf(calls[i], calls[j])) {
				tally.failedRepeated += 1
				break
			}
		}
	}
	for (let j = 0; j < calls.length; j++) {
		let repeated = false
		for (let i = 0; i < j && !repeated; i++) repeated = calls[i].isError && isRetryOf(calls[i], calls[j])
		if (!repeated) continue
		tally.repeatCalls += 1
		repeatsByKey?.set(key, (repeatsByKey.get(key) ?? 0) + 1)
	}
}

function retryCounts(views: readonly View[]) {
	const all = new Map<string, RetryTally>()
	const keyed = new Map<string, RetryTally>()
	const repeatsByKey = new Map<string, number>()
	for (const v of views) {
		const bash = v.toolCalls.filter((c) => c.tool === 'Bash' && c.program !== undefined).sort((a, b) => a.start - b.start)
		const allTally = all.get(v.group) ?? emptyRetryTally()
		const keyedTally = keyed.get(v.group) ?? emptyRetryTally()
		all.set(v.group, allTally)
		keyed.set(v.group, keyedTally)
		for (const onThread of groupBy(bash, (c) => c.thread).values()) {
			for (const [key, calls] of groupBy(onThread, (c) => (c.sub !== undefined ? `${c.program} ${c.sub}` : (c.program as string)))) {
				const hasSub = calls[0].sub !== undefined
				scanRetries(calls, allTally, null, key)
				if (hasSub) scanRetries(calls, keyedTally, repeatsByKey, key)
			}
		}
	}
	return {
		byGroup: PROJECT_GROUPS.map((project) => ({ project, all: all.get(project) ?? emptyRetryTally(), keyed: keyed.get(project) ?? emptyRetryTally() })),
		topKeys: [...repeatsByKey.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
	}
}

export function computeDegradation(views: readonly View[]) {
	const considered = views.filter((v) => v.requests.filter((r) => r.thread === v.mainIndex).length >= MIN_REQUESTS_FOR_BUCKETS)
	const byView = new Map(considered.map((v) => [v, degradationOf(v)]))
	const candidates = [...byView.values()]
	const ranked = candidates.filter((d) => d.mainRequests >= MIN_REQUESTS_FOR_RANKING)
	rankScores(ranked)
	const table = candidates.filter((d) => d.mainRequests >= MIN_REQUESTS_FOR_TABLE).sort((a, b) => b.mainRequests - a.mainRequests)

	const buckets = PROVIDERS.flatMap((provider) => LENGTH_BUCKETS.map(([upper, label], i) => {
		const lower = i === 0 ? MIN_REQUESTS_FOR_BUCKETS : LENGTH_BUCKETS[i - 1][0]
		const members = candidates.filter((d) => d.provider === provider && d.mainRequests >= lower && d.mainRequests < upper)
		const memberViews = considered.filter((v) => members.includes(byView.get(v) as Degradation))
		const main = memberViews.flatMap((v) => v.requests.filter((r) => r.thread === v.mainIndex))
		const calls = memberViews.flatMap((v) => v.toolCalls.filter((c) => c.thread === v.mainIndex && !NON_WORK_TOOLS.has(c.tool)))
		return {
			provider,
			label,
			sessions: members.length,
			medianUsdPerRequest: median(main.filter((r) => r.costUsd !== null).map((r) => r.costUsd as number)),
			medianPromptTokens: median(main.map((r) => r.promptTokens)),
			toolErrorRate: errorRate(calls),
			medianUsdRatioLastFirst: median(members.map((d) => ratioOf(d.usdPerRequest)).filter((x): x is number => x !== null)),
			medianPromptRatioLastFirst: median(members.map((d) => ratioOf(d.promptTokens)).filter((x): x is number => x !== null)),
			medianErrorDelta: median(
				members
					.map((d) => (d.toolErrorRate.first !== null && d.toolErrorRate.last !== null ? d.toolErrorRate.last - d.toolErrorRate.first : null))
					.filter((x): x is number => x !== null),
			),
		}
	})).filter((bucket) => bucket.sessions > 0)

	const compaction = PROVIDERS.map((provider) => compactionSummary(considered.filter((v) => v.s.provider === provider), provider)).filter((c) => c.sessionsConsidered > 0)

	return {
		table,
		buckets,
		compaction,
		top: [...ranked].sort((a, b) => b.score - a.score).slice(0, 10),
		rankedSessions: ranked.length,
		signals: DEGRADATION_SIGNALS.map(([name]) => name),
		retries: retryCounts(views),
	}
}

function compactionSummary(considered: readonly View[], provider: string) {
	const compacted = considered.filter((v) => v.compactions.length > 0)
	const priced = compacted.some((v) => v.requests.some((r) => r.costUsd !== null))
	const afterFirst = compacted.map((v) => {
		const firstAt = Math.min(...v.compactions.map((c) => c.at))
		const after = v.requests.filter((r) => r.at > firstAt)
		return {
			usd: sum(v.requests.map((r) => r.costUsd ?? 0)),
			usdAfter: sum(after.map((r) => r.costUsd ?? 0)),
			requests: v.requests.length,
			requestsAfter: after.length,
		}
	})
	return {
		provider,
		sessionsConsidered: considered.length,
		sessionsCompacted: compacted.length,
		usdShareAfterFirst: ratio(sum(afterFirst.map((a) => a.usdAfter)), sum(afterFirst.map((a) => a.usd))),
		requestShareAfterFirst: ratio(sum(afterFirst.map((a) => a.requestsAfter)), sum(afterFirst.map((a) => a.requests))),
		compactedUsd: priced ? sum(afterFirst.map((a) => a.usd)) : null,
	}
}

// ---------- 5. Cache ----------

function gapBucket(minutes: number): string {
	return (GAP_BUCKETS.find(([upper]) => minutes < upper) ?? GAP_BUCKETS[GAP_BUCKETS.length - 1])[1]
}

function toolLabel(call: ToolCall | null): string {
	if (call === null) return '?'
	return `${call.tool}${call.program !== undefined ? `:${call.program}` : ''}${call.sleepSec !== undefined ? '+sleep' : ''}`
}

/** The tool call that started a wait: the nearest tool slice before it, if it ended within two minutes of the wait. */
function toolBeforeWait(v: View, index: number): ToolCall | null {
	for (let i = index - 1; i >= Math.max(0, index - 4); i--) {
		if (v.slices[i].state !== 'tool') continue
		return v.slices[index].start - v.slices[i].end <= 2 * MINUTE_MS ? toolOfSlice(v, v.slices[i]) : null
	}
	return null
}

/**
 * The non-model slice with the largest overlap of the gap: what the main thread was doing while the
 * cache expired. A wait is named by what ended it and by the tool call that started it.
 */
function gapActivity(v: View, from: number, to: number): string {
	let best: { label: string; overlap: number } | null = null
	v.slices.forEach((slice, index) => {
		if (slice.state === 'model') return
		const overlap = Math.min(slice.end, to) - Math.max(slice.start, from)
		if (overlap <= 0 || (best !== null && overlap <= best.overlap)) return
		if (slice.state === 'tool') {
			best = { label: `tool:${toolLabel(toolOfSlice(v, slice))}`, overlap }
			return
		}
		const before = toolBeforeWait(v, index)
		best = { label: `wait ended by ${slice.wokenBy ?? 'unknown'}${before === null ? '' : `, after ${toolLabel(before)}`}`, overlap }
	})
	return (best as { label: string } | null)?.label ?? 'no main slice'
}

export function computeCache(views: readonly View[], cells: readonly UsageCell[], range: Range) {
	const claudeCells = cells.filter((c) => c.v.s.provider === 'claude')
	const byGroupKind = PROJECT_GROUPS.flatMap((project) =>
		['main', 'subagent'].map((kind) => {
			const list = claudeCells.filter((c) => c.v.group === project && c.kind === kind)
			const agg = aggregate(list)
			const writes = agg.tokens.cacheWrite5m + agg.tokens.cacheWrite1h
			return {
				project,
				kind,
				requests: agg.requests,
				promptTokens: agg.prompt,
				cacheReadShare: ratio(agg.tokens.cacheRead, promptOf(agg.tokens)),
				cacheWriteTokens: writes,
				cacheWriteUsd: sum(list.map((c) => cacheWriteUsd(c.model, c.tokens))),
				usd: agg.usd,
				exact: agg.exact,
			}
		}),
	).filter((row) => row.requests > 0)
	const byProvider = ['claude', 'codex', 'gemini'].map((provider) => {
		const list = cells.filter((c) => c.v.s.provider === provider)
		const agg = aggregate(list)
		return {
			provider,
			requests: agg.requests,
			promptTokens: agg.prompt,
			cacheReadShare: ratio(agg.tokens.cacheRead, promptOf(agg.tokens)),
		}
	})

	const breaks = views.flatMap((v) => v.cacheBreaks.map((b) => ({ v, b, kind: threadKind(v, b.thread) })))
	const causes = [...new Set(breaks.map((x) => x.b.cause))].sort()
	const byCause = causes.map((cause) => {
		const row: Record<string, number | string> = { cause }
		for (const kind of ['main', 'subagent']) {
			const list = breaks.filter((x) => x.b.cause === cause && x.kind === kind)
			row[`${kind}Count`] = list.length
			row[`${kind}WasteUsd`] = sum(list.map((x) => x.b.wasteUsd ?? 0))
		}
		for (const project of PROJECT_GROUPS) {
			row[`${project}Count`] = breaks.filter((x) => x.b.cause === cause && x.v.group === project).length
		}
		return row
	})

	const ttl = breaks.filter((x) => x.b.cause === 'ttl_expiry')
	const gapDistribution = GAP_BUCKETS.map(([, label]) => {
		const list = ttl.filter((x) => gapBucket(x.b.gapMs / MINUTE_MS) === label)
		return { label, count: list.length, wasteUsd: sum(list.map((x) => x.b.wasteUsd ?? 0)) }
	})
	const activity = [...groupBy(ttl, (x) => `${x.kind}|${gapActivity(x.v, x.b.at - x.b.gapMs, x.b.at)}`).entries()]
		.map(([key, list]) => {
			const [kind, label] = key.split('|')
			return {
				kind,
				label,
				count: list.length,
				wasteUsd: sum(list.map((x) => x.b.wasteUsd ?? 0)),
				medianGapMin: median(list.map((x) => x.b.gapMs / MINUTE_MS)),
			}
		})
		.sort((a, b) => b.wasteUsd - a.wasteUsd)

	const subagentThreads = claudeCells.filter((c) => c.kind === 'subagent')
	const coldStarts = [...groupBy(subagentThreads, (c) => `${c.v.s.sessionId}|${c.thread}`).values()]
		.map((list) => {
			const v = list[0].v
			const fact = v.s.threads[list[0].thread]
			if (fact.startedAt < range.since) return null
			const first = v.s.requests.filter((r) => r.thread === list[0].thread).sort((a, b) => a.at - b.at)[0]
			const threadTokens = zeroTokens()
			for (const c of list) addTokens(threadTokens, c.tokens)
			const tier = threadTokens.cacheWrite1h > threadTokens.cacheWrite5m ? 'cacheWrite1h' : 'cacheWrite5m'
			const asWrite = cacheWriteUsd(first.model, { ...zeroTokens(), [tier]: fact.firstPromptTokens })
			return {
				asWriteUsd: asWrite,
				firstRequestUsd: first.costUsd ?? 0,
				firstPromptTokens: fact.firstPromptTokens,
				firstCacheReadTokens: first.cacheReadTokens,
				threadUsd: sum(list.map((c) => c.usd)),
			}
		})
		.filter((x): x is NonNullable<typeof x> => x !== null)
	const subagentUsd = sum(coldStarts.map((x) => x.threadUsd))
	const coldStart = {
		threads: coldStarts.length,
		asWriteUsd: sum(coldStarts.map((x) => x.asWriteUsd)),
		shareOfSubagentUsd: ratio(sum(coldStarts.map((x) => x.asWriteUsd)), subagentUsd),
		firstRequestUsd: sum(coldStarts.map((x) => x.firstRequestUsd)),
		firstRequestShareOfSubagentUsd: ratio(sum(coldStarts.map((x) => x.firstRequestUsd)), subagentUsd),
		firstPromptTokens: sum(coldStarts.map((x) => x.firstPromptTokens)),
		firstPromptCacheReadShare: ratio(sum(coldStarts.map((x) => x.firstCacheReadTokens)), sum(coldStarts.map((x) => x.firstPromptTokens))),
		subagentUsd,
	}

	const repriced = claudeCells.map((c) => ({ usd: c.usd, list: listPriceUsd(c.model, c.tokens) }))
	const recorded = sum(repriced.map((x) => x.usd))
	const listed = sum(repriced.map((x) => x.list ?? 0))
	return {
		byGroupKind,
		byProvider,
		byCause,
		ttl: { count: ttl.length, wasteUsd: sum(ttl.map((x) => x.b.wasteUsd ?? 0)), gapDistribution, activity },
		coldStart,
		repriceCheck: {
			recordedUsd: recorded,
			listPriceUsd: listed,
			/** (list - recorded) / recorded; null when nothing is recorded. */
			difference: recorded > 0 ? (listed - recorded) / recorded : null,
			/** Claude models with no card in the latest price snapshot: their recorded USD has no repriced counterpart. */
			modelsWithoutCard: [...new Set(claudeCells.filter((c) => priceCardFor(c.model) === null).map((c) => c.model))].sort(),
		},
	}
}

// ---------- 6. Subagent split ----------

export interface SubagentThread {
	id8: string
	project: string
	cls: string
	type: string
	requestedModel: string
	model: string
	family: string
	requests: number
	usd: number
	firstPromptTokens: number
	maxPromptTokens: number
	resultChars: number | null
	startedAt: number
	endedAt: number
	sessionId: string
	sonnetUsd: number | null
}

/** The parent `Agent` call of each subagent thread: latest call of the same type that started no later than the thread (+1 s). */
function matchAgentCalls(v: View): Map<number, ToolCall> {
	const calls = v.s.toolCalls.filter((c) => c.tool === 'Agent').sort((a, b) => a.start - b.start)
	const used = new Set<ToolCall>()
	const matched = new Map<number, ToolCall>()
	const subagents = v.threads.filter((t) => t.fact.kind === 'subagent').sort((a, b) => a.fact.startedAt - b.fact.startedAt)
	for (const t of subagents) {
		let best: ToolCall | null = null
		for (const c of calls) {
			if (used.has(c) || (c.subagentType ?? 'general-purpose') !== t.fact.agentType) continue
			if (c.start <= t.fact.startedAt + 1000 && (best === null || c.start > best.start)) best = c
		}
		if (best !== null) {
			used.add(best)
			matched.set(t.index, best)
		}
	}
	return matched
}

function subagentThreads(views: readonly View[], cells: readonly UsageCell[]): SubagentThread[] {
	const cellsByThread = groupBy(cells.filter((c) => c.kind === 'subagent'), (c) => `${c.v.s.sessionId}|${c.thread}`)
	const out: SubagentThread[] = []
	for (const v of views) {
		const matched = matchAgentCalls(v)
		for (const t of v.threads) {
			if (t.fact.kind !== 'subagent' || t.requests.length === 0) continue
			const list = cellsByThread.get(`${v.s.sessionId}|${t.index}`) ?? []
			const call = matched.get(t.index)
			const model = mostCommon(t.requests.map((r) => r.model)) ?? '?'
			const sonnet = list.map((c) => listPriceUsd('claude-sonnet-5-5', c.tokens))
			out.push({
				id8: v.id8,
				project: v.group,
				cls: v.cls,
				type: t.fact.agentType ?? '?',
				requestedModel: call?.subagentModel ?? 'inherit',
				model,
				family: familyOf(model),
				requests: t.requests.length,
				usd: sum(t.requests.map((r) => r.costUsd ?? 0)),
				firstPromptTokens: t.fact.firstPromptTokens,
				maxPromptTokens: Math.max(...t.requests.map((r) => r.promptTokens)),
				resultChars: call?.resultChars ?? null,
				startedAt: t.fact.startedAt,
				endedAt: t.fact.endedAt,
				sessionId: v.s.sessionId,
				sonnetUsd: sonnet.every((x) => x !== null) ? sum(sonnet as number[]) : null,
			})
		}
	}
	return out
}

function threadStats(threads: readonly SubagentThread[]) {
	const requests = threads.map((t) => t.requests)
	const usd = threads.map((t) => t.usd)
	const withResult = threads.filter((t) => t.resultChars !== null)
	const resultTokens = sum(withResult.map((t) => (t.resultChars as number) / CHARS_PER_TOKEN))
	return {
		threads: threads.length,
		requestsMedian: median(requests),
		requestsP90: quantile(requests, 0.9),
		usdMedian: median(usd),
		usdP90: quantile(usd, 0.9),
		usdTotal: sum(usd),
		firstPromptMedian: median(threads.map((t) => t.firstPromptTokens)),
		shareSmall: ratio(threads.filter((t) => t.requests <= SMALL_SUBAGENT_REQUESTS).length, threads.length),
		shareShort: ratio(threads.filter((t) => t.requests < SHORT_SUBAGENT_REQUESTS).length, threads.length),
		resultCharsMedian: median(withResult.map((t) => t.resultChars as number)),
		contextPerResultToken: ratio(sum(withResult.map((t) => t.maxPromptTokens)), resultTokens),
		usdPerKResultChars: ratio(sum(withResult.map((t) => t.usd)), sum(withResult.map((t) => t.resultChars as number)) / 1000),
		matchedResults: withResult.length,
	}
}

/** Thread lifetimes are clipped to the range first, so time outside the report window does not count as concurrency. */
export function parallelism(threads: readonly SubagentThread[], range: Range) {
	const peaks: number[] = []
	const msAtLevel = new Map<number, number>()
	for (const list of groupBy(threads, (t) => t.sessionId).values()) {
		const clipped = list
			.map((t) => ({ start: Math.max(t.startedAt, range.since), end: Math.min(t.endedAt, range.until) }))
			.filter((t) => t.end >= t.start)
		if (clipped.length === 0) continue
		const edges = clipped.flatMap((t) => [[t.start, 1] as const, [t.end, -1] as const]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
		let level = 0
		let peak = 0
		let previous = edges[0][0]
		for (const [at, delta] of edges) {
			if (level > 0) msAtLevel.set(level, (msAtLevel.get(level) ?? 0) + (at - previous))
			level += delta
			peak = Math.max(peak, level)
			previous = at
		}
		peaks.push(peak)
	}
	const total = sum([...msAtLevel.values()])
	let weightedMedian: number | null = null
	let cumulative = 0
	for (const level of [...msAtLevel.keys()].sort((a, b) => a - b)) {
		cumulative += msAtLevel.get(level) ?? 0
		if (weightedMedian === null && cumulative >= total / 2) weightedMedian = level
	}
	return {
		sessionsWithSubagents: peaks.length,
		peakMedian: median(peaks),
		peakP90: quantile(peaks, 0.9),
		peakMax: peaks.length > 0 ? Math.max(...peaks) : null,
		timeWeightedMedianWhileAny: weightedMedian,
		shareOfSubagentTimeWith2Plus: ratio(sum([...msAtLevel.entries()].filter(([level]) => level >= 2).map(([, ms]) => ms)), total),
	}
}

export function computeSubagents(views: readonly View[], cells: readonly UsageCell[], range: Range) {
	const threads = subagentThreads(views, cells)
	const keyed = (key: (t: SubagentThread) => string) =>
		[...groupBy(threads, key).entries()]
			.map(([group, list]) => ({ group, ...threadStats(list) }))
			.sort((a, b) => b.usdTotal - a.usdTotal)
	const oversized = [...groupBy(threads.filter((t) => STRONG_FAMILIES.has(t.family)), (t) => `${t.type}|${t.family}`).entries()]
		.map(([key, list]) => {
			const [type, family] = key.split('|')
			const short = list.filter((t) => t.requests < SHORT_SUBAGENT_REQUESTS)
			const shortShare = short.length / list.length
			const repriced = short.map((t) => t.sonnetUsd)
			return {
				type,
				family,
				threads: list.length,
				shortShare,
				flagged: list.length >= OVERSIZED_MIN_THREADS && shortShare > OVERSIZED_SHARE,
				shortThreads: short.length,
				shortUsd: sum(short.map((t) => t.usd)),
				shortUsdAtSonnet: repriced.every((x) => x !== null) ? sum(repriced as number[]) : null,
			}
		})
		.sort((a, b) => b.shortUsd - a.shortUsd)
	const strongShort = threads.filter((t) => STRONG_FAMILIES.has(t.family) && t.requests < SHORT_SUBAGENT_REQUESTS)
	const sonnetPrices = strongShort.map((t) => t.sonnetUsd)

	const repriceDown = Object.entries(REPRICE_TARGET).map(([from, to]) => {
		const list = cells.filter((c) => c.kind === 'subagent' && familyOf(c.model) === from)
		const repriced = list.map((c) => listPriceUsd(to, c.tokens))
		return {
			from,
			to,
			threads: new Set(list.map((c) => `${c.v.s.sessionId}|${c.thread}`)).size,
			usd: sum(list.map((c) => c.usd)),
			repricedUsd: repriced.every((x) => x !== null) ? sum(repriced as number[]) : null,
		}
	}).filter((row) => row.threads > 0)
	const kindUsd = (list: readonly UsageCell[]) => {
		const claude = list.filter((c) => c.v.s.provider === 'claude')
		const main = sum(claude.filter((c) => c.kind === 'main').map((c) => c.usd))
		const sub = sum(claude.filter((c) => c.kind !== 'main').map((c) => c.usd))
		return { mainUsd: main, subagentUsd: sub, subagentShare: ratio(sub, main + sub) }
	}
	const classes = [...new Set(views.map((v) => v.cls))].sort()
	const perClass = classes.map((cls) => {
		const classViews = views.filter((v) => v.cls === cls && v.s.provider === 'claude')
		const perSession = classViews.map((v) => v.threads.filter((t) => t.fact.kind === 'subagent' && t.requests.length > 0).length)
		return {
			cls,
			sessions: classViews.length,
			withoutSubagents: perSession.filter((n) => n === 0).length,
			medianSubagentThreads: median(perSession),
			...kindUsd(cells.filter((c) => c.v.cls === cls)),
		}
	}).filter((row) => row.sessions > 0)
	const perProject = PROJECT_GROUPS.map((project) => ({ project, ...kindUsd(cells.filter((c) => c.v.group === project)) }))
		.filter((row) => row.mainUsd + row.subagentUsd > 0)

	const mainOnlyWorkers = views
		.filter((v) => v.s.provider === 'claude' && v.s.orca.role === 'worker')
		.filter((v) => v.requests.length >= MIN_REQUESTS_FOR_RANKING && !v.threads.some((t) => t.fact.kind === 'subagent' && t.requests.length > 0))
		.map((v) => ({ id8: v.id8, project: v.group, worktree: v.s.worktree, requests: v.requests.length, usd: sum(v.requests.map((r) => r.costUsd ?? 0)) }))
		.sort((a, b) => b.usd - a.usd)

	return {
		threads: threads.length,
		matchedToParentCall: threads.filter((t) => t.resultChars !== null).length,
		byType: keyed((t) => t.type),
		byModel: keyed((t) => t.model),
		byRequestedModel: keyed((t) => t.requestedModel),
		oversized,
		oversizedTotals: {
			threads: strongShort.length,
			usd: sum(strongShort.map((t) => t.usd)),
			usdAtSonnet: sonnetPrices.every((x) => x !== null) ? sum(sonnetPrices as number[]) : null,
		},
		repriceDown,
		parallelism: parallelism(threads, range),
		perProject,
		perClass,
		mainOnlyWorkers,
	}
}

// ---------- 7. Concurrency ----------

export function computeConcurrency(views: readonly View[], range: Range) {
	const first = Math.floor(range.since / BUCKET_MS)
	const last = Math.floor((range.until - 1) / BUCKET_MS)
	const size = last - first + 1
	const active = new Int32Array(size)
	const withSubagents = new Int32Array(size)
	const halves = new Map<number, { all: Set<string>; byGroup: Map<string, Set<string>> }>()
	for (const v of views) {
		const id = `${v.s.provider}:${v.s.sessionId}`
		const buckets = new Set<number>()
		for (const slice of v.slices) {
			if (!isActiveSlice(v, slice)) continue
			for (let i = Math.floor(slice.start / BUCKET_MS); i <= Math.floor((slice.end - 1) / BUCKET_MS); i++) buckets.add(i)
		}
		const expanded = new Set(buckets)
		for (const r of v.requests) if (threadKind(v, r.thread) !== 'main') expanded.add(Math.floor(r.at / BUCKET_MS))
		for (const i of buckets) if (i >= first && i <= last) active[i - first] += 1
		for (const i of expanded) if (i >= first && i <= last) withSubagents[i - first] += 1
		for (const i of buckets) {
			if (i < first || i > last) continue
			const half = Math.floor(i / BUCKETS_PER_HALF_HOUR)
			const entry = halves.get(half) ?? { all: new Set<string>(), byGroup: new Map<string, Set<string>>() }
			entry.all.add(id)
			const groupSet = entry.byGroup.get(v.group) ?? new Set<string>()
			groupSet.add(id)
			entry.byGroup.set(v.group, groupSet)
			halves.set(half, entry)
		}
	}
	const describe = (counts: Int32Array) => {
		const all = [...counts]
		const nonEmpty = all.filter((n) => n > 0)
		return {
			buckets: all.length,
			median: median(all),
			p90: quantile(all, 0.9),
			max: Math.max(...all),
			nonEmptyBuckets: nonEmpty.length,
			medianNonEmpty: median(nonEmpty),
			p90NonEmpty: quantile(nonEmpty, 0.9),
		}
	}
	const busiest = [...halves.entries()]
		.map(([half, entry]) => {
			const from = half * BUCKETS_PER_HALF_HOUR
			const counts = Array.from({ length: BUCKETS_PER_HALF_HOUR }, (_, k) => active[from + k - first] ?? 0)
			const inside = counts.filter((_, k) => from + k >= first && from + k <= last)
			return {
				startMs: half * BUCKETS_PER_HALF_HOUR * BUCKET_MS,
				meanActive: sum(inside) / inside.length,
				peakActive: Math.max(...inside),
				distinctSessions: entry.all.size,
				byProvider: Object.fromEntries(PROVIDERS.map((p) => [p, [...entry.all].filter((id) => id.startsWith(`${p}:`)).length])),
				byProject: Object.fromEntries(PROJECT_GROUPS.map((g) => [g, entry.byGroup.get(g)?.size ?? 0])),
			}
		})
		.sort((a, b) => b.meanActive - a.meanActive)
		.slice(0, 5)
	return { timelineActive: describe(active), includingSubagentRequests: describe(withSubagents), busiest }
}

// ---------- Session breakdown ----------

export function computeSessionBreakdown(cells: readonly UsageCell[], views: readonly View[], prefix: string) {
	return views
		.filter((v) => v.s.sessionId.startsWith(prefix))
		.map((v) => {
			const mine = cells.filter((c) => c.v === v)
			const rows = [...groupBy(mine, (c) => `${c.kind}|${c.model}`).entries()].map(([key, list]) => {
				const [kind, model] = key.split('|')
				const agg = aggregate(list)
				return {
					kind,
					model,
					threads: new Set(list.map((c) => c.thread)).size,
					requests: agg.requests,
					tokens: agg.tokens,
					usd: agg.usd,
					exact: agg.exact,
				}
			})
			return {
				id8: v.id8,
				provider: v.s.provider,
				project: v.group,
				worktree: v.s.worktree,
				firstRequestAt: Math.min(...v.requests.map((r) => r.at)),
				lastRequestAt: Math.max(...v.requests.map((r) => r.at)),
				rows: rows.sort((a, b) => a.kind.localeCompare(b.kind) || b.usd - a.usd),
				total: aggregate(mine),
			}
		})
}

// ---------- Report ----------

function reconcile(files: Files, range: Range, cells: readonly UsageCell[], byModel: ReturnType<typeof computeByModel>, skills: ReturnType<typeof computeSkills>) {
	let expected = 0
	for (const s of allSessions(files)) for (const r of s.requests) if (inRange(r.at, range)) expected += r.costUsd ?? 0
	const checks: Record<string, number> = {
		'by-model total': sum(byModel.models.map((m) => m.usd)),
		'by-project total': sum(byModel.byProject.map((p) => p.usd)),
		'model x project total': sum(byModel.byModelProject.map((m) => m.usd)),
		'family x kind total': sum(byModel.familyKind.map((f) => f.usd)),
		'cells total': sum(cells.map((c) => c.usd)),
		'skills + unattributed total': skills.attributedUsd + skills.unattributed.usd,
	}
	for (const [name, value] of Object.entries(checks)) {
		if (Math.abs(value - expected) > 1e-6) {
			throw new Error(`reconciliation failed: ${name} = ${value} but in-range request costUsd sums to ${expected}`)
		}
	}
	return { expectedUsd: expected, checks }
}

/** One note per loaded file whose collection starts after the requested start, so a short collection is not read as a quiet period. */
export function coverageNotes(files: Files, requestedSinceMs: number): string[] {
	const named = [['Claude sessions', files.claude], ['Codex sessions', files.codex], ['Gemini sessions', files.gemini], ['Orca data', files.orca]] as const
	return named.flatMap(([name, file]) => {
		if (file === null || typeof file.since !== 'number') return []
		const note = coverageNote(name, file.since, requestedSinceMs)
		return note === null ? [] : [note]
	})
}

export function buildReport(files: Files, range: Range, sessionPrefix: string | null) {
	const views = buildViews(files, range)
	const cells = buildCells(views)
	const byModel = computeByModel(cells, sum(cells.map((c) => c.usd)))
	const skills = computeSkills(views, byModel.total.usd)
	const reconciliation = reconcile(files, range, cells, byModel, skills)
	const standardization = computeStandardization(views, files.orca, range)
	const longToolMs = sum(
		views.flatMap((v) => v.slices.filter((s) => s.state === 'tool' && s.end - s.start > LONG_TOOL_MS && isActiveSlice(v, s)).map((s) => s.end - s.start)),
	)
	const activeMs = sum(views.map((v) => activeMsIn(v, range.since, range.until)))
	return {
		meta: {
			since: range.since,
			until: range.until,
			sessions: views.length,
			clippedSessions: views.filter((v) => v.clipped).length,
			byProvider: Object.fromEntries(['claude', 'codex', 'gemini'].map((p) => [p, views.filter((v) => v.s.provider === p).length])),
			requests: sum(views.map((v) => v.requests.length)),
			collectedAt: Object.fromEntries(
				(['claude', 'codex', 'gemini', 'orca'] as const).map((k) => [k, files[k]?.collectedAt ?? null]),
			),
			longToolShareOfActive: ratio(longToolMs, activeMs),
			coverageNotes: coverageNotes(files, range.since),
		},
		reconciliation,
		byModel,
		skills,
		codexKinds: computeCodexKinds(views, range),
		standardization,
		degradation: computeDegradation(views),
		cache: computeCache(views, cells, range),
		subagents: computeSubagents(views, cells, range),
		concurrency: computeConcurrency(views, range),
		session: sessionPrefix === null ? null : computeSessionBreakdown(cells, views, sessionPrefix),
	}
}

export type Report = ReturnType<typeof buildReport>

// ---------- Markdown ----------

const fmtN = (n: number | null, digits = 0): string =>
	n === null ? '-' : n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
const fmtUsd = (n: number | null): string => (n === null ? '-' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
const fmtPct = (n: number | null): string => (n === null ? '-' : `${(n * 100).toFixed(n < 0.1 && n !== 0 ? 1 : 0)}%`)
const fmtMin = (n: number | null): string => (n === null ? '-' : n >= 120 ? `${(n / 60).toFixed(1)}h` : `${n.toFixed(1)}m`)
function fmtTok(n: number | null): string {
	if (n === null) return '-'
	if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
	if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
	return String(Math.round(n))
}
const fmtLocal = (ms: number): string => new Date(ms + LOCAL_OFFSET_MS).toISOString().slice(5, 16).replace('T', ' ')
const fmtSignedPct = (n: number | null): string => (n === null ? '-' : `${n >= 0 ? '+' : ''}${(n * 100).toFixed(2)}%`)
/** An unpriced group has no cost, which is not the same as a cost of zero. */
const usdOrNa = (usd: number, priced: number): string => (priced === 0 ? 'n/a' : fmtUsd(usd))
const fmtX = (n: number | null): string => (n === null ? '-' : `${n.toFixed(2)}x`)
const fmtStat = (s: Stat, f: (n: number | null) => string = (n) => fmtN(n)): string =>
	s.n === 0 ? '-' : `${f(s.median)} / ${f(s.p90)} / ${s.cv === null ? '-' : s.cv.toFixed(2)}`

function table(caption: string, head: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
	return [
		`**${caption}**`,
		'',
		`| ${head.join(' | ')} |`,
		`| ${head.map(() => '---').join(' | ')} |`,
		...rows.map((row) => `| ${row.join(' | ')} |`),
		'',
	].join('\n')
}

const tierCells = (t: TokenTotals): string[] => [t.uncached, t.cacheRead, t.cacheWrite5m, t.cacheWrite1h, t.output].map(fmtTok)
const TIER_HEAD = ['uncached', 'cache read', 'write 5m', 'write 1h', 'output']

function renderModel(r: Report): string {
	const m = r.byModel
	const out: string[] = ['## 1. By model', '']
	const usageRows = [...m.models.map((x) => ({ name: x.model, ...x })), { name: 'TOTAL', model: 'TOTAL', family: '', ...m.total }]
	out.push(
		table(
			`1a. Model totals. Basis: exact for requests, USD, and median columns; tokens by tier exact for threads wholly in range and allocated for ${m.allocatedCells} of ${m.cells} model-thread cells clipped by the range. USD is Claude list price; GPT and Gemini have no price, so their USD and share are n/a (not free) and the TOTAL row covers priced requests only. Excludes requests outside the range.`,
			['model', 'requests', ...TIER_HEAD, 'USD', 'share USD', 'subagent share of USD', 'median prompt tok / request', 'median USD / request'],
			usageRows.map((x) => [
				x.name,
				fmtN(x.requests),
				...tierCells(x.tokens),
				usdOrNa(x.usd, x.priced),
				x.priced === 0 ? 'n/a' : fmtPct(x.shareUsd),
				x.model.startsWith('claude') || x.model === 'TOTAL' ? fmtPct(x.subagentShareOfUsd) : 'n/a',
				fmtTok(x.medianPromptTokens),
				x.medianUsdPerRequest === null ? '-' : `$${x.medianUsdPerRequest.toFixed(4)}`,
			]),
		),
	)
	const models = m.models.map((x) => x.model)
	out.push(
		table(
			'1b. Model by project: USD (requests). Basis: exact; n/a = unpriced model. Projects not among the three named are grouped: bots = Orca bot homes, other = everything else.',
			['model', ...PROJECT_GROUPS, 'total'],
			models.map((model) => {
				const cellFor = (project: string): string => {
					const x = m.byModelProject.find((e) => e.model === model && e.project === project)
					return x === undefined ? '-' : `${usdOrNa(x.usd, x.priced)} (${fmtN(x.requests)})`
				}
				const total = m.models.find((e) => e.model === model)
				return [model, ...PROJECT_GROUPS.map(cellFor), `${usdOrNa(total?.usd ?? 0, total?.priced ?? 0)} (${fmtN(total?.requests ?? 0)})`]
			}),
		),
	)
	out.push(
		table(
			'1c. Model family by thread kind. Basis: exact; USD is n/a for unpriced families. Threads counted once per session and thread; tokens are prompt (uncached + read + writes) and output.',
			['family', 'thread kind', 'threads', 'requests', 'prompt tok', 'output tok', 'USD', 'share USD'],
			m.familyKind.map((x) => [x.family, x.kind, fmtN(x.threads), fmtN(x.requests), fmtTok(x.promptTokens), fmtTok(x.outputTokens), usdOrNa(x.usd, x.priced), x.priced === 0 ? 'n/a' : fmtPct(x.shareUsd)]),
		),
	)
	const tierTotal: TierUsd = { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }
	for (const t of m.tierUsd) for (const key of Object.keys(tierTotal) as (keyof TierUsd)[]) tierTotal[key] += t[key]
	const tierSum = (t: TierUsd): number => t.uncached + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output
	out.push(
		table(
			`1d. Where the Claude dollars go: tokens by tier x list price. Basis: estimated (tier tokens allocated for clipped threads; no large-prompt band; the total differs from recorded USD by ${fmtSignedPct(r.cache.repriceCheck.difference)}, see 5b).`,
			['model', 'uncached input', 'cache read', 'cache write 5m', 'cache write 1h', 'output', 'total'],
			[...m.tierUsd, { model: 'ALL CLAUDE', ...tierTotal }].map((t) => [
				t.model,
				...[t.uncached, t.cacheRead, t.cacheWrite5m, t.cacheWrite1h, t.output].map((x) => `${fmtUsd(x)} (${fmtPct(ratio(x, tierSum(t)))})`),
				fmtUsd(tierSum(t)),
			]),
		),
		table(
			'1e. GPT sessions (`codex exec` and CLI) by what the session did (collector classification). Basis: exact tokens and active minutes (model + tool slices); not priced, so USD is unknown.',
			['kind', 'sessions', 'requests', 'prompt tok', 'output tok', 'cache-read share', 'active min', 'models'],
			r.codexKinds.map((x) => [x.kind, x.sessions, fmtN(x.requests), fmtTok(x.promptTokens), fmtTok(x.outputTokens), fmtPct(x.cacheReadShare), fmtN(x.activeMin), x.models.join(', ')]),
		),
	)
	return out.join('\n')
}

function renderSkills(r: Report): string {
	const k = r.skills
	const out: string[] = ['## 2. By skill', '']
	out.push(
		table(
			`2a. Top 25 skills by attributed USD (of ${k.skillsSeen} seen). Basis: invocations and requests exact; USD is the request cost attributed by RequestPoint.skill (allocated: a request carries one skill, the collector's rule); active minutes estimated as main-thread model + tool time between the skill's first and last attributed request in each session, so activity between separate uses of a skill is counted and two skills used in turn overlap; read it as an upper bound that does not add up across skills. Unattributed requests: ${fmtN(k.unattributed.requests)} requests, ${fmtUsd(k.unattributed.usd)}.`,
			['skill', 'sessions', 'invocations', 'requests', 'USD', 'share USD', 'active min', ...PROJECT_GROUPS.map((p) => `USD ${p}`)],
			k.top.map((x) => [
				x.skill,
				x.sessions,
				x.invocations,
				fmtN(x.requests),
				fmtUsd(x.usd),
				fmtPct(x.shareUsd),
				fmtN(x.activeMin),
				...PROJECT_GROUPS.map((p) => (x.usdByGroup[p] === undefined ? '-' : fmtUsd(x.usdByGroup[p]))),
			]),
		),
	)
	out.push(
		`Skills listed in catalogs but never invoked cannot be named: the collectors keep only the count of skills in the first listing (\`catalogSkills\`). ${k.catalogSessions} Claude sessions recorded one; median catalog size ${fmtN(k.catalogSkillsMedian)}.`,
		'',
	)
	return out.join('\n')
}

function renderStandardization(r: Report): string {
	const s = r.standardization
	const out: string[] = ['## 3. Standardization of workers', '']
	out.push(
		table(
			`3a. One row per worker session in range (${s.workers.length}). Basis: exact except features (regex on the spec, may under-count; Gemini workers have no spec text, so spec chars come from the dispatch and features are blank). Active min = main-thread model + tool time, AskUserQuestion excluded. USD is Claude list price; "tok" is prompt + output for unpriced GPT/Gemini. Messages sent = ask/status/escalation/handoff/worker_done carried by the session's dispatch (handoff messages carry no dispatch id, so that column cannot be non-zero). Conformance = required features present / ${REQUIRED_FEATURES.length}, implementation class only. * = session started before the range (clipped).`,
			['session', 'project', 'worktree', 'class', 'agent', 'model', 'spec chars', 'heads', 'feat', 'active min', 'req', 'USD / tok', 'subag', 'skills', 'ask', 'status', 'escal', 'handoff', 'done', 'compact', 'breaks', 'errors', 'max prompt', 'conf', 'flags'],
			s.workers.map((w) => [
				w.id8 + (w.clipped ? '*' : ''),
				w.project,
				w.worktree ?? '-',
				w.cls,
				w.agent,
				w.model,
				fmtN(w.specChars) + (w.specSource === 'dispatch' ? 'd' : ''),
				w.headings ?? '-',
				w.features === null ? '-' : w.features.length,
				fmtN(w.activeMin),
				fmtN(w.requests),
				w.usd === null ? fmtTok(w.tokens) : fmtUsd(w.usd),
				w.subagentThreads,
				w.skillsInvoked,
				w.sent.ask,
				w.sent.status,
				w.sent.escalation,
				w.sent.handoff,
				w.sent.worker_done,
				w.compactions,
				w.cacheBreaks,
				Object.entries(w.errors).map(([kind, n]) => `${kind}:${n}`).join(' ') || '-',
				fmtTok(w.maxPromptTokens),
				w.conformance === null ? '-' : fmtPct(w.conformance),
				w.flags.join(' ') || '-',
			]),
		),
	)
	const metricHead = ['spec chars', 'active min', 'requests', 'USD (priced only)', 'messages sent', 'subagent threads']
	const metricNames = DISPERSION_METRICS.map(([name]) => name)
	const dispersionRows = (rows: Report['standardization']['byProject']) =>
		rows.map((row) => [
			row.group,
			row.n,
			...metricNames.map((name) => fmtStat(row.metrics[name], name === 'usd' ? fmtUsd : name === 'activeMin' ? (n) => fmtN(n, 1) : (n) => fmtN(n))),
		])
	out.push(
		table('3b. Dispersion by project. Cells are median / p90 / coefficient of variation (stdev / mean, population). Basis: exact over the rows of 3a; small groups make p90 and CV unstable.', ['project', 'n', ...metricHead], dispersionRows(s.byProject)),
		table('3b-2. Dispersion by worker agent (dispatch agent: claude, or antigravity for Gemini Neon). Same cells as 3b; Gemini spec chars come from the dispatch, and its USD is unpriced so that column is empty.', ['agent', 'n', ...metricHead], dispersionRows(s.byAgent)),
		table('3c. Dispersion by worker class (worktree pattern lookup: arena = `arena-*` or `*-arena`, retro = `retro-*`, conflict = `*-conflicts`, research = `*research*`, else implementation). Same cells as 3b.', ['class', 'n', ...metricHead], dispersionRows(s.byClass)),
	)
	const f = s.features
	out.push(
		table(
			`3d. Feature matrix: share of worker specs carrying each feature, by project. Basis: estimated (regex on the spec text; absence may mean the regex missed a paraphrase). Denominators are workers with spec text: ${f.groups.map((g) => `${g} ${f.specWorkers[g]}`).join(', ')}. Required features first (marked *).`,
			['feature', ...f.groups],
			f.names.map((name) => [f.required.includes(name) ? `${name} *` : name, ...f.groups.map((g) => fmtPct(f.share[name][g]))]),
		),
		table(
			`3e. Conformance to the ${REQUIRED_FEATURES.length} required features, implementation workers with spec text, by project. Basis: estimated (same regex caveat).`,
			['project', 'n', 'min', 'median', 'mean', 'max', 'under 50%'],
			s.conformanceByProject.map((c) => [c.project, c.n, fmtPct(c.min), fmtPct(c.median), fmtPct(c.mean), fmtPct(c.max), c.under50]),
		),
	)
	const flagged = s.workers.filter((w) => w.flags.length > 0)
	out.push(
		table(
			`3f. Outliers: workers beyond their project's p90 on requests, USD, or active minutes (projects with at least ${MIN_GROUP_FOR_OUTLIERS} workers), or conformance under 50%. Basis: exact thresholds over small groups; with n near ${MIN_GROUP_FOR_OUTLIERS} to 12 the p90 sits just under the maximum, so the largest worker per metric is always flagged.`,
			['session', 'project', 'worktree', 'class', 'req', 'USD', 'active min', 'flags'],
			flagged.map((w) => [w.id8, w.project, w.worktree ?? '-', w.cls, fmtN(w.requests), fmtUsd(w.usd), fmtN(w.activeMin), w.flags.join(' ')]),
		),
	)
	return out.join('\n')
}

function renderDegradation(r: Report): string {
	const d = r.degradation
	const pair = (p: { first: number | null; last: number | null }, f: (n: number | null) => string): string => `${f(p.first)} → ${f(p.last)}`
	const row = (x: Degradation): (string | number)[] => [
		x.id8,
		x.project,
		x.worktree ?? '-',
		x.cls,
		x.mainRequests,
		x.compactions,
		fmtTok(x.maxPromptTokens),
		`${x.breaks} / ${x.priced ? fmtUsd(x.breakWasteUsd) : 'n/a'}`,
		pair(x.toolErrorRate, fmtPct),
		pair(x.usdPerRequest, (n) => (n === null ? '-' : `$${n.toFixed(3)}`)),
		pair(x.usdPerMPrompt, (n) => (n === null ? '-' : `$${n.toFixed(2)}`)),
		pair(x.promptTokens, fmtTok),
		pair(x.gapMin, fmtMin),
		x.quotaRejected,
		x.apiError,
	]
	const head = ['session', 'project', 'worktree', 'class', 'main req', 'compact', 'max prompt', 'breaks / waste', 'tool-error rate first → last third', 'median USD/req first → last', 'USD per Mtok prompt first → last', 'median prompt first → last', 'median gap between requests first → last', 'quota_rejected', 'api_error']
	const out: string[] = ['## 4. Degradation', '']
	out.push(
		table(
			`4a. Sessions with at least ${MIN_REQUESTS_FOR_TABLE} main-thread requests (in range). Basis: exact per session; thirds are by request order on the main thread. Tool-error rate = main-thread tool calls with isError / calls (AskUserQuestion excluded; a failing test run counts as an error). Breaks are main-thread only. USD per Mtok prompt separates price growth from prompt growth. Median gaps include the owner's thinking time and waits.`,
			head,
			d.table.map(row),
		),
		table(
			`4b. By provider and session length (main-thread requests), sessions with at least ${MIN_REQUESTS_FOR_BUCKETS}. Basis: exact pooled medians; ratios are medians of per-session last-third / first-third values. A longer session is also a different kind of task (babysitting CI, review loops), so this shows association, not the effect of length.`,
			['provider', 'main requests', 'sessions', 'median USD/req', 'median prompt tok', 'tool-error rate', 'USD/req last/first', 'prompt last/first', 'error-rate delta (last - first)'],
			d.buckets.map((b) => [b.provider, b.label, b.sessions, b.medianUsdPerRequest === null ? '-' : `$${b.medianUsdPerRequest.toFixed(4)}`, fmtTok(b.medianPromptTokens), fmtPct(b.toolErrorRate), fmtX(b.medianUsdRatioLastFirst), fmtX(b.medianPromptRatioLastFirst), b.medianErrorDelta === null ? '-' : `${(b.medianErrorDelta * 100).toFixed(1)} pts`]),
		),
		table(
			'Compaction. Basis: exact. Share of a compacted session\'s USD and requests that came after its first compaction (Gemini USD is not priced). Compaction happens in long sessions, so "after" is also "late in a big session": compare the two shares.',
			['provider', 'sessions (in 4b)', 'compacted', 'their USD', 'USD after first compaction', 'requests after first compaction'],
			d.compaction.map((c) => [c.provider, c.sessionsConsidered, c.sessionsCompacted, c.compactedUsd === null ? 'n/a' : fmtUsd(c.compactedUsd), fmtPct(c.usdShareAfterFirst), fmtPct(c.requestShareAfterFirst)]),
		),
		table(
			`4c. Ten strongest degradation signals among ${d.rankedSessions} sessions with at least ${MIN_REQUESTS_FOR_RANKING} main-thread requests. Basis: estimated; score = sum of percentile ranks (0 to 1 each) over: ${d.signals.join('; ')}. Missing signals score 0.`,
			['session', 'score', ...head.slice(1)],
			d.top.map((x) => [x.id8, x.score.toFixed(2), ...row(x).slice(1)]),
		),
		table(
			`4d. Retries: a failed Bash call is "repeated" when a call with the same \`program sub\` key starts on the same thread within 2 minutes of its end; a "repeat call" is a call that follows such a failure. Basis: estimated; the key is the program and up to two subcommand words, so a different \`cat\` after a failed \`cat\` counts. The right-hand columns keep only keys with a subcommand (gh, git, orca, codex, npm, bun, pnpm), where the key is closer to the command. Top repeated keys among those: ${d.retries.topKeys.map(([k, n]) => `${k} (${n})`).join(', ') || 'none'}.`,
			['project', 'Bash calls', 'failed', 'failed then repeated', 'repeat calls', 'keyed calls', 'keyed failed', 'keyed failed then repeated', 'keyed repeat calls'],
			d.retries.byGroup.map((g) => [g.project, fmtN(g.all.calls), fmtN(g.all.failed), `${fmtN(g.all.failedRepeated)} (${fmtPct(ratio(g.all.failedRepeated, g.all.failed))})`, fmtN(g.all.repeatCalls), fmtN(g.keyed.calls), fmtN(g.keyed.failed), `${fmtN(g.keyed.failedRepeated)} (${fmtPct(ratio(g.keyed.failedRepeated, g.keyed.failed))})`, fmtN(g.keyed.repeatCalls)]),
		),
	)
	return out.join('\n')
}

function renderCache(r: Report): string {
	const c = r.cache
	const out: string[] = ['## 5. Cache', '']
	out.push(
		table(
			'5a. Claude prompt cache by project and thread kind. Basis: requests, prompt tokens, read share exact; write tokens exact for threads wholly in range, allocated otherwise; cache-write USD estimated (tokens x list price of the write tier, no large-prompt band).',
			['project', 'kind', 'requests', 'prompt tok', 'cache-read share', 'write tok', 'write USD', 'total USD', 'write USD / total'],
			c.byGroupKind.map((x) => [x.project, x.kind, fmtN(x.requests), fmtTok(x.promptTokens), fmtPct(x.cacheReadShare), fmtTok(x.cacheWriteTokens), fmtUsd(x.cacheWriteUsd), fmtUsd(x.usd), fmtPct(ratio(x.cacheWriteUsd, x.usd))]),
		),
		table(
			`5b. Cache-read share by provider (all threads). Basis: exact. Check: Claude cells repriced at list price sum to ${fmtUsd(c.repriceCheck.listPriceUsd)} against ${fmtUsd(c.repriceCheck.recordedUsd)} recorded, a difference of ${fmtSignedPct(c.repriceCheck.difference)}${c.repriceCheck.modelsWithoutCard.length > 0 ? ` (no price card in the latest snapshot for ${c.repriceCheck.modelsWithoutCard.join(', ')}; their recorded USD has no repriced counterpart)` : ''}.`,
			['provider', 'requests', 'prompt tok', 'cache-read share'],
			c.byProvider.map((x) => [x.provider, fmtN(x.requests), fmtTok(x.promptTokens), fmtPct(x.cacheReadShare)]),
		),
		table(
			'5c. Cache breaks by cause. Basis: exact counts; waste USD as computed by the collector (estimated: the extra write cost versus a read).',
			['cause', 'main', 'main waste', 'subagent', 'subagent waste', ...PROJECT_GROUPS.map((p) => `n ${p}`)],
			c.byCause.map((x) => [x.cause, x.mainCount, fmtUsd(x.mainWasteUsd as number), x.subagentCount, fmtUsd(x.subagentWasteUsd as number), ...PROJECT_GROUPS.map((p) => x[`${p}Count`])]),
		),
		table(
			`5d. ttl_expiry gaps (${c.ttl.count} breaks, ${fmtUsd(c.ttl.wasteUsd)} waste). Basis: exact counts.`,
			['gap', 'breaks', 'waste'],
			c.ttl.gapDistribution.map((x) => [x.label, x.count, fmtUsd(x.wasteUsd)]),
		),
		table(
			`5e. What the main thread was doing during each ttl_expiry gap (top ${ACTIVITY_ROWS} of ${c.ttl.activity.length} labels by waste): the non-model slice with the largest overlap of the gap. A wait is named by the wake source that ended it plus the tool call that started it. Basis: estimated; for subagent-thread breaks the main timeline is only a proxy (the subagent may have been waiting inside its own tool).`,
			['thread kind', 'main thread activity', 'breaks', 'waste', 'median gap'],
			c.ttl.activity.slice(0, ACTIVITY_ROWS).map((x) => [x.kind, x.label, x.count, fmtUsd(x.wasteUsd), fmtMin(x.medianGapMin)]),
		),
	)
	const s = c.coldStart
	out.push(
		`Subagent cold start. Basis: estimated. ${fmtN(s.threads)} subagent threads started in range with ${fmtTok(s.firstPromptTokens)} first-request prompt tokens. Priced as a cache write that is ${fmtUsd(s.asWriteUsd)}, ${fmtPct(s.shareOfSubagentUsd)} of their ${fmtUsd(s.subagentUsd)}. That is an upper bound: ${fmtPct(s.firstPromptCacheReadShare)} of those first-request tokens were already cache reads (shared prefix), and the first requests actually cost ${fmtUsd(s.firstRequestUsd)} (${fmtPct(s.firstRequestShareOfSubagentUsd)}), output included.`,
		'',
	)
	return out.join('\n')
}

function renderSubagents(r: Report): string {
	const s = r.subagents
	const out: string[] = ['## 6. Subagent split', '']
	const head = ['threads', 'req median', 'req p90', 'USD median', 'USD p90', 'USD total', 'first prompt median', `<=${SMALL_SUBAGENT_REQUESTS} req`, `<${SHORT_SUBAGENT_REQUESTS} req`, 'result chars median', 'context tok per result tok', 'USD per 1k result chars']
	const rowOf = (x: Report['subagents']['byType'][number]): (string | number)[] => [
		x.group,
		x.threads,
		fmtN(x.requestsMedian, 1),
		fmtN(x.requestsP90, 1),
		fmtUsd(x.usdMedian),
		fmtUsd(x.usdP90),
		fmtUsd(x.usdTotal),
		fmtTok(x.firstPromptMedian),
		fmtPct(x.shareSmall),
		fmtPct(x.shareShort),
		fmtN(x.resultCharsMedian),
		fmtN(x.contextPerResultToken, 0),
		x.usdPerKResultChars === null ? '-' : `$${x.usdPerKResultChars.toFixed(2)}`,
	]
	const base = `${s.threads} subagent threads with in-range requests, ${s.matchedToParentCall} matched to their parent Agent call (latest same-type call at or before the thread start; estimated). Result tokens = result chars / ${CHARS_PER_TOKEN}; context tokens = the thread's max prompt tokens.`
	out.push(
		table(`6a. By agent type. Basis: exact thread counts, USD, requests; compression estimated. ${base}`, ['agent type', ...head.slice(0)], s.byType.map(rowOf)),
		table('6b. By model the thread actually ran on. Basis: as 6a.', ['model', ...head], s.byModel.map(rowOf)),
		table('6c. By the model the parent asked for (`inherit` = the Agent call named none). Basis: as 6a.', ['requested', ...head], s.byRequestedModel.map(rowOf)),
		table(
			`6d. Oversized-model rule: a subagent type on opus or fable is flagged when more than ${OVERSIZED_SHARE * 100}% of its threads finish in under ${SHORT_SUBAGENT_REQUESTS} requests (and at least ${OVERSIZED_MIN_THREADS} threads). Basis: estimated; the repriced column prices the short threads' own tokens at Sonnet list prices, assuming the same cache behavior and the same work, which a weaker model may not deliver. Totals for all strong-model short threads: ${s.oversizedTotals.threads} threads, ${fmtUsd(s.oversizedTotals.usd)} recorded, ${fmtUsd(s.oversizedTotals.usdAtSonnet)} at Sonnet.`,
			['agent type', 'family', 'threads', `share < ${SHORT_SUBAGENT_REQUESTS} req`, 'flagged', 'short threads', 'their USD', 'at Sonnet price'],
			s.oversized.map((x) => [x.type, x.family, x.threads, fmtPct(x.shortShare), x.flagged ? 'yes' : 'no', x.shortThreads, fmtUsd(x.shortUsd), fmtUsd(x.shortUsdAtSonnet)]),
		),
	)
	const p = s.parallelism
	out.push(
		table(
			'6g. What-if: every subagent thread of a family repriced at the next cheaper model (fable to opus, opus to sonnet), same tokens, same cache behavior. Basis: estimated upper bound on saving; a weaker model may need more turns or fail the task, and the prompt-cache prefix differs per model.',
			['from', 'to', 'threads', 'recorded USD', 'repriced USD', 'saving'],
			s.repriceDown.map((x) => [x.from, x.to.replace('claude-', ''), x.threads, fmtUsd(x.usd), fmtUsd(x.repricedUsd), x.repricedUsd === null ? '-' : fmtUsd(x.usd - x.repricedUsd)]),
		),
	)
	out.push(
		`Parallelism. Basis: exact on thread start/end times, clipped to the range. ${p.sessionsWithSubagents} sessions used subagents. Peak concurrent subagents per session: median ${fmtN(p.peakMedian, 1)}, p90 ${fmtN(p.peakP90, 1)}, max ${fmtN(p.peakMax)}. Time-weighted median concurrency while any subagent ran: ${fmtN(p.timeWeightedMedianWhileAny)}; ${fmtPct(p.shareOfSubagentTimeWith2Plus)} of subagent time had 2 or more running.`,
		'',
		table(
			'6e. Main versus subagent USD by project (Claude only). Basis: exact. Subagent = every non-main thread.',
			['project', 'main USD', 'subagent USD', 'subagent share'],
			s.perProject.map((x) => [x.project, fmtUsd(x.mainUsd), fmtUsd(x.subagentUsd), fmtPct(x.subagentShare)]),
		),
		table(
			'6f. Main versus subagent USD by session class (Claude only). Basis: exact; class from the worktree pattern lookup, orchestrator = bot chat.',
			['class', 'sessions', 'with no subagent', 'median subagent threads', 'main USD', 'subagent USD', 'subagent share'],
			s.perClass.map((x) => [x.cls, x.sessions, x.withoutSubagents, fmtN(x.medianSubagentThreads, 1), fmtUsd(x.mainUsd), fmtUsd(x.subagentUsd), fmtPct(x.subagentShare)]),
		),
	)
	out.push('**Observations the data supports** (basis: estimated where it prices a counterfactual)', '')
	const flagged = s.oversized.filter((x) => x.flagged)
	const byType = s.byType
	const strongShare = ratio(sum(s.byModel.filter((m) => STRONG_FAMILIES.has(familyOf(m.group))).map((m) => m.usdTotal)), sum(s.byModel.map((m) => m.usdTotal)))
	out.push(`- ${fmtPct(strongShare)} of subagent USD is spent on opus or fable threads.`)
	out.push(
		flagged.length > 0
			? `- Flagged for a cheaper model: ${flagged.map((x) => `${x.type} on ${x.family} (${x.threads} threads, ${fmtPct(x.shortShare)} under ${SHORT_SUBAGENT_REQUESTS} requests)`).join('; ')}. All strong-model short threads cost ${fmtUsd(s.oversizedTotals.usd)}, about ${fmtUsd(s.oversizedTotals.usdAtSonnet)} at Sonnet prices.`
			: `- No agent type meets the oversized-model rule. All strong-model short threads still cost ${fmtUsd(s.oversizedTotals.usd)} (${fmtUsd(s.oversizedTotals.usdAtSonnet)} at Sonnet prices).`,
	)
	out.push(`- ${fmtPct(sum(byType.map((t) => (t.shareSmall ?? 0) * t.threads)) / Math.max(1, s.threads))} of subagent threads make ${SMALL_SUBAGENT_REQUESTS} requests or fewer.`)
	out.push(
		`- Claude workers with at least ${MIN_REQUESTS_FOR_RANKING} requests ran everything in the main thread: ${s.mainOnlyWorkers.length} sessions, ${fmtUsd(sum(s.mainOnlyWorkers.map((w) => w.usd)))}; largest: ${s.mainOnlyWorkers.slice(0, 5).map((w) => `${w.id8} ${w.project}/${w.worktree ?? '-'} ${w.requests} req ${fmtUsd(w.usd)}`).join('; ') || 'none'}.`,
		'',
	)
	return out.join('\n')
}

function renderConcurrency(r: Report): string {
	const c = r.concurrency
	const row = (label: string, x: Report['concurrency']['timelineActive']): (string | number)[] => [label, x.buckets, fmtN(x.median, 1), fmtN(x.p90, 1), x.max, x.nonEmptyBuckets, fmtN(x.medianNonEmpty, 1), fmtN(x.p90NonEmpty, 1)]
	return [
		'## 7. Concurrency',
		'',
		table(
			'7a. Sessions (all providers) in a model or tool slice per 5-minute bucket. Basis: exact on slices; AskUserQuestion time excluded; a long blocking tool such as a sleep or watch counts as active, which over-states load. The second row also counts a session active when any subagent request landed in the bucket.',
			['definition', 'buckets', 'median', 'p90', 'max', 'non-empty buckets', 'median (non-empty)', 'p90 (non-empty)'],
			[row('main-thread slices', c.timelineActive), row('plus subagent requests', c.includingSubagentRequests)],
		),
		table(
			'7b. Five busiest half-hours by mean active sessions (UTC-3). Basis: exact; distinct sessions per project and per provider in the half-hour (each group of columns sums to the distinct count).',
			['half-hour start', 'mean active', 'peak 5-min', 'distinct sessions', ...PROJECT_GROUPS, ...PROVIDERS],
			c.busiest.map((x) => [fmtLocal(x.startMs), x.meanActive.toFixed(1), x.peakActive, x.distinctSessions, ...PROJECT_GROUPS.map((g) => x.byProject[g]), ...PROVIDERS.map((p) => x.byProvider[p])]),
		),
	].join('\n')
}

function renderSession(r: Report): string {
	if (r.session === null) return ''
	const out: string[] = ['## Session breakdown', '']
	if (r.session.length === 0) return `${out.join('\n')}No session in range matches the prefix.\n`
	for (const s of r.session) {
		const collected = r.meta.collectedAt[s.provider] ?? null
		const mark = (exact: boolean): string => (exact ? '' : '*')
		out.push(
			table(
				`Session ${s.id8} (${s.provider}, ${s.project}/${s.worktree ?? '-'}) by thread kind and model. Basis: exact requests and USD; tokens are ${s.total.exact ? 'exact for every row' : 'allocated for rows marked * (threads that extend past the range)'}. Requests from ${fmtLocal(s.firstRequestAt)} to ${fmtLocal(s.lastRequestAt)} (UTC-3); source file collected ${collected === null ? '?' : fmtLocal(collected)} (UTC-3), so a running session may have grown since.`,
				['thread kind', 'model', 'threads', 'requests', ...TIER_HEAD, 'USD'],
				[
					...s.rows.map((x) => [`${x.kind}${mark(x.exact)}`, x.model, x.threads, fmtN(x.requests), ...tierCells(x.tokens), fmtUsd(x.usd)]),
					[`TOTAL${mark(s.total.exact)}`, '', '', fmtN(s.total.requests), ...tierCells(s.total.tokens), fmtUsd(s.total.usd)],
				],
			),
		)
	}
	return out.join('\n')
}

export function renderSummary(r: Report): string {
	const m = r.meta
	const header = [
		'# Session process report',
		'',
		...(m.coverageNotes.length > 0 ? ['**Incomplete coverage.** The numbers below cover only what was collected.', '', ...m.coverageNotes.map((note) => `- ${note}`), ''] : []),
		`Range: ${fmtLocal(m.since)} to ${fmtLocal(m.until)} (UTC-3). ${m.sessions} sessions with requests in range (claude ${m.byProvider.claude}, codex ${m.byProvider.codex}, gemini ${m.byProvider.gemini}); ${m.clippedSessions} started before the range and are clipped to it. ${fmtN(m.requests)} requests, ${fmtUsd(r.reconciliation.expectedUsd)} recorded (priced requests only). Reconciliation passed: by-model, by-project, model x project, family x kind, usage cells, and skills + unattributed all equal the sum of in-range request costUsd.`,
		'',
		`Caveats: tool durations are inflated (host load average above 100 while agents ran); ${fmtPct(m.longToolShareOfActive)} of active time sits in tool slices longer than 1 h; wait_input slices are never counted as duration; USD is API-equivalent list price, not billed cost; GPT and Gemini USD is not priced.`,
		'',
	]
	return [header.join('\n'), renderModel(r), renderSkills(r), renderStandardization(r), renderDegradation(r), renderCache(r), renderSubagents(r), renderConcurrency(r), renderSession(r)].join('\n')
}

// ---------- CLI ----------

async function loadFiles(): Promise<Files> {
	return {
		claude: await readProcessFile<SessionsFile>('claude-sessions.json', ['sessions']),
		codex: await readProcessFile<SessionsFile>('codex-sessions.json', ['sessions']),
		gemini: await readProcessFile<SessionsFile>('gemini-sessions.json', ['sessions']),
		orca: await readProcessFile<OrcaFile>('orca.json', ['items', 'dispatches', 'messages']),
	}
}

async function main(argv: readonly string[]): Promise<void> {
	const files = await loadFiles()
	const collected = [files.claude, files.codex, files.gemini, files.orca].flatMap((f) => (f === null ? [] : [f.collectedAt]))
	if (collected.length === 0) throw new Error('no collector output found; run the collectors first')
	const untilArg = argValue(argv, '--until')
	const range: Range = {
		since: parseSince(argValue(argv, '--since') ?? DEFAULT_REPORT_SINCE),
		until: untilArg === undefined ? Math.max(...collected) : parseSince(untilArg),
	}
	const report = buildReport(files, range, argValue(argv, '--session') ?? null)
	for (const note of report.meta.coverageNotes) process.stderr.write(`warning: ${note}\n`)
	await writeProcessFile('report-sessions.json', report)
	if (argv.includes('--summary')) process.stdout.write(`${renderSummary(report)}\n`)
	else if (report.session !== null) process.stdout.write(`${renderSession(report)}\n`)
	else process.stdout.write('wrote report-sessions.json\n')
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2))
