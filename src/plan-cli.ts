import { claudeWindowsSource, formatAge, mergeClaudeSamples, type ClaudeWindowsSourceView } from './adapters/claude-statusline.ts'
import type { ModelCapsReading } from './adapters/claude-model-caps.ts'
import type { OpencodeAdapterOptions } from './adapters/opencode.ts'
import { detectSubscriptions, readSubscriptionSources, type ClaudeAccountOptions, type Subscription, type SubscriptionSources } from './adapters/subscriptions.ts'
import { readBudgetCap } from './budget-config.ts'
import type { Provider, Request, Thread, WindowSample } from './domain.ts'
import { buildBudgetView, type BudgetCap, type BudgetView } from './engine/budget.ts'
import { priceRequest, type PriceSnapshot } from './engine/cost.ts'
import { buildPlanView, indexSpend, type PlanView, type QuotaRejection, type SpendIndex, type SpendPoint, type WindowBurndown } from './engine/plan.ts'
import { CacheStore, resolveLedgerHome } from './store.ts'
import { refreshClaudeUsageApi } from './adapters/claude-usage-api.ts'
import { loadClaudeFromCache, type LoadClaudeFromCacheOptions, type SyncAllOptions } from './sync.ts'

export interface PlanCliOptions extends SyncAllOptions, ClaudeAccountOptions, OpencodeAdapterOptions, Pick<LoadClaudeFromCacheOptions, 'codexHome'> {
	readonly timeZone?: string
}

export interface PlanData {
	readonly claude: PlanView | null
	readonly codex: PlanView | null
	readonly budget: BudgetView
	/** Plans found on this machine, one per harness, account and limit bucket. */
	readonly subscriptions: readonly Subscription[]
	/** Where each window's freshest reading came from, or `estimated` when none exists. */
	readonly windowsSource: { readonly claude: ClaudeWindowsSourceView }
	/** Claude's weekly caps on one model (Fable), the newest reading, with caps past their reset left out. Absent in older answers. */
	readonly claudeModelCaps?: ModelCapsReading | null
	readonly errors: PlanErrors
}

/** Priced local spend, replays dropped: per provider for the windows. `all` is every request, priced or not, with its tokens, for the cap. */
export interface PlanSpend {
	readonly byProvider: ReadonlyMap<Provider, SpendIndex>
	readonly all: readonly SpendPoint[]
	/** Newest request per harness, priced or not, replays dropped. */
	readonly lastRequestAt: ReadonlyMap<Provider, number>
}

/** The inputs that change outside the transcripts: Claude window readings (statusline and Claude Code's cache), Codex window samples, rejections, and the cap. */
export interface PlanSources {
	/** Statusline and Claude Code cache readings as one series. `null` when neither source has a reading. */
	readonly claudeSamples: readonly WindowSample[] | null
	readonly codexSamples: readonly WindowSample[]
	readonly claudeRejections: readonly QuotaRejection[]
	readonly cap: BudgetCap | null
	/** What the subscription list is built from: the Claude login, the statusline, Claude Code's cache and opencode. */
	readonly subscriptionSources: SubscriptionSources
	/** A source that failed to read: the other views still build. */
	readonly errors: PlanErrors
}

export interface PlanErrors {
	readonly cap: string | null
	readonly subscriptions: string | null
}

export function planSpend(threads: readonly Thread[], requests: readonly Request[], snapshots: readonly PriceSnapshot[]): PlanSpend {
	const providerOf = new Map(threads.map((t) => [t.id, t.provider]))
	const points = new Map<Provider, SpendPoint[]>()
	const all: SpendPoint[] = []
	const lastRequestAt = new Map<Provider, number>()
	for (const request of requests) {
		if (request.replayOf !== null) continue
		const provider = providerOf.get(request.thread) ?? 'claude'
		if (request.at > (lastRequestAt.get(provider) ?? -Infinity)) lastRequestAt.set(provider, request.at)
		const priced = priceRequest(snapshots, request)
		const t = request.tokens
		const tokens = t.uncached + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output
		const costUsd = priced.costUsd === null || priced.costUsd <= 0 ? 0 : priced.costUsd
		// An unpriced request still counts against a cap in tokens; the dollar views skip points with no cost.
		all.push({ at: request.at, costUsd, tokens })
		if (costUsd === 0) continue
		let list = points.get(provider)
		if (list === undefined) points.set(provider, (list = []))
		list.push({ at: request.at, costUsd })
	}
	return { byProvider: new Map([...points].map(([provider, list]) => [provider, indexSpend(list)])), all, lastRequestAt }
}

export function readPlanSources(store: CacheStore, options: PlanCliOptions | undefined): PlanSources {
	const attempt = <T>(read: () => T): { value: T | null; error: string | null } => {
		try {
			return { value: read(), error: null }
		} catch (error) {
			return { value: null, error: error instanceof Error ? error.message : String(error) }
		}
	}
	const cap = attempt(() => readBudgetCap(resolveLedgerHome(options)))
	const subscriptions = readSubscriptionSources(options)
	return {
		claudeSamples: mergeClaudeSamples(subscriptions.sources.statuslineSamples, subscriptions.sources.usageApiSamples, subscriptions.sources.usageCacheSamples),
		codexSamples: store.loadWindowSamples().filter((s) => s.provider === 'codex'),
		claudeRejections: store.loadQuotaRejections('claude'),
		cap: cap.value,
		subscriptionSources: subscriptions.sources,
		errors: { cap: cap.error, subscriptions: subscriptions.error },
	}
}

const EMPTY_SPEND = indexSpend([])

export function buildPlanData(spend: PlanSpend, sources: PlanSources, nowMs: number, timeZone: string): PlanData {
	const claude =
		sources.claudeSamples === null
			? null
			: buildPlanView({ provider: 'claude', samples: sources.claudeSamples, spend: spend.byProvider.get('claude') ?? EMPTY_SPEND, rejections: sources.claudeRejections, nowMs })
	const codex =
		sources.codexSamples.length === 0
			? null
			: buildPlanView({ provider: 'codex', samples: sources.codexSamples, spend: spend.byProvider.get('codex') ?? EMPTY_SPEND, nowMs })
	const budget = buildBudgetView({ spend: spend.all, cap: sources.cap, nowMs, timeZone })
	const subscriptions = detectSubscriptions({ nowMs, sources: sources.subscriptionSources, codexSamples: sources.codexSamples, lastRequestAt: spend.lastRequestAt, cap: sources.cap })
	const caps = sources.subscriptionSources.claudeModelCaps
	const claudeModelCaps = caps === null ? null : { ...caps, caps: caps.caps.filter((c) => c.resetsAt > nowMs) }
	return { claude, codex, budget, subscriptions, windowsSource: { claude: claudeWindowsSource(sources.claudeSamples, nowMs) }, claudeModelCaps, errors: sources.errors }
}

export function localTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone
}

export async function loadPlanData(options: PlanCliOptions | undefined, nowMs: number): Promise<PlanData> {
	// Off unless the owner turned it on; throttled across processes, and a failure falls back to the local readings.
	// A run pointed at a synthetic Claude directory (a fixture) never reaches the owner's token, as in `readSubscriptionSources`.
	const synthetic = options?.claudeDir !== undefined || process.env.AGENT_LEDGER_CLAUDE_DIR !== undefined
	const namesLedgerHome = options?.ledgerHome !== undefined || process.env.AGENT_LEDGER_HOME !== undefined
	if (!synthetic || namesLedgerHome) await refreshClaudeUsageApi({ ledgerHome: resolveLedgerHome(options), nowMs })
	const synced = await loadClaudeFromCache({
		...options,
		includeCodex: true,
		includeAdditions: false,
		includeCatalogs: false,
		includePrefixMutations: false,
		includeSkillInvocations: false,
		includeCostStates: false,
		includeParseErrors: false,
		includeEvidence: false,
		includeDispatches: false,
	})
	const store = new CacheStore(options)
	let sources: PlanSources
	try {
		sources = readPlanSources(store, options)
	} finally {
		store.close()
	}
	return buildPlanData(planSpend(synced.threads, synced.requests, synced.snapshots), sources, nowMs, options?.timeZone ?? localTimeZone())
}

// ---------- formatting ----------

const label = (w: WindowBurndown) => (w.windowMinutes === 300 ? '5h' : 'weekly')
const iso = (ms: number | null) => (ms === null ? 'null' : new Date(ms).toISOString())
const num = (v: number | null, digits = 1) => (v === null ? 'null' : v.toFixed(digits))

function formatWindow(w: WindowBurndown): string {
	const used = w.current === null ? 'null' : `${num(w.current.usedPercent)}%`
	return [
		`${label(w)} status=${w.status} reading=${w.reading === null ? 'none' : `${num(w.reading.usedPercent)}%@${iso(w.reading.at)}`} used=${used} basis=${w.current?.basis ?? 'null'} resets_at=${iso(w.resetsAt)}${w.resetsAt !== null && !w.resetKnown ? ' reset=estimated' : ''}`,
		`  pace_now=${num(w.pace.currentPctPerHour, 2)}%/h pace_avg=${num(w.pace.averagePctPerHour, 2)}%/h sustainable=${num(w.pace.sustainablePctPerHour, 2)}%/h usd_now=${num(w.pace.currentUsdPerHour, 2)}/h usd_avg=${num(w.pace.averageUsdPerHour, 2)}/h`,
		`  exhausts_at=${iso(w.exhaustsAt)} projected_at_reset=${num(w.projectedAtResetPercent)}% avg_exhausts_at=${iso(w.averageExhaustsAt)} avg_projected_at_reset=${num(w.averageProjectedAtResetPercent)}% rate=${num(w.pctPerUsd, 3)}%/$ last_sample_at=${iso(w.lastSampleAt)}`,
	].join('\n')
}

/** `source_5h=claude_json age_5h=3.0d`: a reading that is not estimated shows how old it is. */
function sourceFields(source: ClaudeWindowsSourceView, nowMs: number): string {
	const age = (name: string, at: number | null) => (at === null ? '' : ` age_${name}=${formatAge(Math.max(0, nowMs - at))}`)
	return ` source_5h=${source.fiveHour}${age('5h', source.fiveHourAt)} source_weekly=${source.weekly}${age('weekly', source.weeklyAt)}`
}

export function formatPlanView(view: PlanView | null, provider: 'claude' | 'codex', format: 'text' | 'json' | 'summary', source?: ClaudeWindowsSourceView): string {
	if (format === 'json') return JSON.stringify(view === null || source === undefined ? view : { ...view, windowsSource: source }, null, 2)
	if (view === null) return `windows provider=${provider}: no samples (${provider === 'claude' ? 'no statusline reading and no cached usage in ~/.claude.json; run `agent-ledger statusline install`' : 'no Codex rate_limits in the cache'})`
	const allowance = view.fiveHourAllowance
	const lines = [
		`windows provider=${view.provider} generated_at=${iso(view.generatedAt)}${source === undefined ? '' : sourceFields(source, view.generatedAt)}`,
		formatWindow(view.fiveHour),
		formatWindow(view.weekly),
		allowance === null
			? 'five_hour_windows_left: null'
			: `five_hour_windows_left by_time=${allowance.byTime} by_weekly_budget=${num(allowance.byWeeklyBudget)} weekly_pct_per_full_5h=${num(allowance.weeklyPercentPerFiveHour)}${allowance.weeklyRunsOut === null ? '' : ` weekly_runs_out_at_5h=${num(allowance.weeklyRunsOut.fiveHourPercent)}% points_left=${num(allowance.weeklyRunsOut.pointsLeft)} usd_left=${num(allowance.weeklyRunsOut.usd)} at=${allowance.weeklyRunsOut.at === null ? 'null' : iso(allowance.weeklyRunsOut.at)}`}`,
		`five_hour_windows count=${view.fiveHourWindows.length}`,
		...view.fiveHourWindows.map(
			(f) => `  ${iso(f.startsAt)} .. ${iso(f.endsAt)} basis=${f.basis}${f.open ? ' open' : ''} weekly_used=${num(f.weeklyUsedPercent)}% peak_5h=${f.peakFiveHourPercent === null ? 'null' : `${num(f.peakFiveHourPercent)}%`}`,
		),
		`calibration intervals_5h=${view.calibrationIntervals.fiveHour} intervals_weekly=${view.calibrationIntervals.weekly} outside_use_share=${view.outsideUseShare === null ? 'null' : `${(view.outsideUseShare * 100).toFixed(1)}%`}`,
	]
	if (format === 'text') {
		lines.push('basis: exact = provider reading; estimated = last reading + local $ x rate; held = last reading, no rate yet')
		lines.push('projections: exhausts_at at the current pace (60 min for 5h, 24 h for weekly); avg_* at the average pace since the window opened')
	}
	return lines.join('\n')
}

export function formatBudgetView(view: BudgetView, format: 'text' | 'json' | 'summary'): string {
	if (format === 'json') return JSON.stringify(view, null, 2)
	const digits = view.unit === 'usd' ? 2 : 0
	const lines = [
		`budget period=${view.periodStart}..${view.periodEnd} reset_day=${view.resetDay} unit=${view.unit} tz=${view.timeZone} status=${view.status} cap=${num(view.cap, digits)} spent=${num(view.spent, digits)} remaining=${num(view.remaining, digits)}`,
		`  avg_per_day=${num(view.averagePerDay, digits)} cadence_per_day=${num(view.cadencePerDay, digits)} sustainable_per_day=${num(view.sustainablePerDay, digits)} projected_at_reset=${num(view.projectedAtEnd, digits)}`,
		`  cap_reached_at=${iso(view.capReachedAt)}${view.capReachedProjected ? ' (projected)' : ''}`,
	]
	if (format === 'text') {
		for (const day of view.days) lines.push(`  ${day.date} spent=${day.spent.toFixed(digits)} cumulative=${day.cumulative.toFixed(digits)}`)
		lines.push(view.unit === 'usd' ? 'costs are API-equivalent USD from local transcripts' : 'tokens of every kind (input, output, cache read, cache write) from local transcripts')
		lines.push('set the cap with `agent-ledger budget set <usd>` or `agent-ledger budget set 600M --tokens --reset-day 15`')
	}
	return lines.join('\n')
}
