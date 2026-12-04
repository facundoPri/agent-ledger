// Real-data check for the v2 snapshot (#86): part sizes, build time, the largest session's answer, rebuilds by
// cause on the top sessions, the tick's cost with and without Codex, and first paint of Plan through the dev bridge.
//
//   AGENT_LEDGER_HOME=<scratch dir> node scripts/snapshot-summary.ts --summary
//
// Run it with a scratch ledger home: it builds a cache there from this machine's transcripts and never writes the
// owner's cache. Pull requests are copied, read-only, from `--prs-from <cache.db>` when given. Prints counts, sizes and
// times only: no ids, paths, or prompt text. Sizes are Orca's (`answerSize`); exits 1 when a part is over
// `PART_BUDGET_BYTES` or the largest session's answer is over Orca's limit.
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { detectSubscriptions } from '../src/adapters/subscriptions.ts'
import { syncCodexCache } from '../src/codex-sync.ts'
import type { SessionDetail } from '../src/engine/session-detail.ts'
import { pageSessions } from '../src/engine/sessions-pages.ts'
import { ANSWER_MAX_BYTES, answerSize, PART_BUDGET_BYTES, SNAPSHOT_PARTS } from '../src/engine/snapshot.ts'
import { localTimeZone, planSpend, readPlanSources } from '../src/plan-cli.ts'
import { buildPanelSnapshot, indexSessions, prepareCorpus, sessionAnswer } from '../src/plugin/snapshot-handler.ts'
import { loadPriceTable } from '../src/prices/load.ts'
import { carryOverPullRequests } from '../src/store-prs.ts'
import { CACHE_DB_FILENAME, CacheStore, resolveLedgerHome } from '../src/store.ts'
import { loadClaudeFromCache, syncCache } from '../src/sync.ts'

const args = process.argv.slice(2)
const prsFrom = args.includes('--prs-from') ? args[args.indexOf('--prs-from') + 1] : undefined
const home = resolveLedgerHome()
if (process.env.AGENT_LEDGER_HOME === undefined) {
	console.error('Set AGENT_LEDGER_HOME to a scratch directory: this script builds a cache there.')
	process.exit(2)
}
mkdirSync(home, { recursive: true })

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`
const ms = (start: number) => Math.round(performance.now() - start)
const usd = (value: number | null) => (value === null ? 'no price' : `$${value.toFixed(2)}`)
const lines: string[] = []
const print = (line: string) => lines.push(line)
const over: string[] = []

const store = new CacheStore()
try {
	let t = performance.now()
	await syncCache({ store, includeJournal: true })
	await syncCodexCache(store, {})
	print(`cache sync (cold or incremental): ${ms(t)} ms`)
	if (prsFrom !== undefined && existsSync(prsFrom)) print(`pull requests copied: ${carryOverPullRequests(prsFrom, join(home, CACHE_DB_FILENAME))}`)

	t = performance.now()
	await loadClaudeFromCache({ store, skipSync: true, includeCostStates: false, includeParseErrors: false, includeEvidence: true, includeDispatches: true })
	const claudeLoadMs = ms(t)
	t = performance.now()
	const loaded = await loadClaudeFromCache({ store, skipSync: true, includeCodex: true, includeTimeline: true, includeCostStates: false, includeParseErrors: false, includeEvidence: true, includeDispatches: true })
	const full = prepareCorpus(store, loaded)
	const models = new Map()
	const fullLoadMs = ms(t)
	t = performance.now()
	await syncCodexCache(store, {})
	const codexNoopMs = ms(t)
	print(`tick load: before (Claude only, no spans) ${claudeLoadMs} ms; after (Claude, Codex, opencode, spans) ${fullLoadMs} ms; Codex sync with nothing changed ${codexNoopMs} ms`)

	t = performance.now()
	const prices = loadPriceTable()
	const sources = readPlanSources(store, undefined)
	const spend = planSpend(full.threads, full.requests, prices.snapshots)
	const subscriptions = detectSubscriptions({ nowMs: Date.now(), sources: sources.subscriptionSources, codexSamples: sources.codexSamples, lastRequestAt: spend.lastRequestAt, cap: sources.cap })
	const snapshot = buildPanelSnapshot(store, full, { version: `summary|${prices.version}`, prices, subscriptions, builtAt: Date.now(), timeZone: localTimeZone() })
	print(`snapshot build: ${ms(t)} ms (${full.requests.length} requests, ${full.timeline.toolSpans.length} tool calls, ${full.threads.length} threads)`)

	for (const name of SNAPSHOT_PARTS) {
		// The sessions part travels in pages: each answer is one page, so the largest page is what the budget bounds.
		const pages = name === 'sessions' ? pageSessions(snapshot.parts.sessions) : null
		const size = pages === null ? answerSize(snapshot.parts[name]) : Math.max(...pages.map((p) => answerSize(p)))
		if (size >= PART_BUDGET_BYTES) over.push(`part ${name}`)
		const note = pages === null ? '' : `, ${pages.length} pages of ${pages.map((p) => kb(answerSize(p))).join(' / ')}; unpaged ${kb(answerSize(snapshot.parts[name]))}`
		print(`part ${name}: ${kb(size)} (JSON ${kb(Buffer.byteLength(JSON.stringify(snapshot.parts[name])))})${size >= PART_BUDGET_BYTES ? `  OVER ${kb(PART_BUDGET_BYTES)}` : ''}${note}`)
	}
	const { usdUncached, usdCacheRead, usdCacheWrite } = snapshot.parts.core.daily
	print(`core daily: ${usdUncached.length} rows; the three dollars-by-kind columns weigh ${kb(answerSize([usdUncached, usdCacheRead, usdCacheWrite]))}`)
	for (const cov of snapshot.parts.core.coverage) {
		const pct = (n: number) => (cov.requests === 0 ? '-' : `${((100 * n) / cov.requests).toFixed(1)} %`)
		print(`coverage ${cov.harness}: ${cov.requests} requests, effort ${pct(cov.effortKnown)}, repo ${pct(cov.repoResolved)}, priced ${pct(cov.priced)}, time own ${pct(cov.timeOwn)} / interpolated ${pct(cov.timeInterpolated)} / none ${pct(cov.timeNone)}, replays dropped ${cov.replaysDropped}`)
	}

	const s = snapshot.parts.sessions.sessions
	const order = s.id.map((_, i) => i)
	const index = indexSessions(full)
	const largest = order.reduce((best, i) => (s.requests[i]! > s.requests[best]! ? i : best), 0)
	t = performance.now()
	const answer = sessionAnswer(full, index, models, snapshot, { id: s.id[largest]! }) as SessionDetail
	const answerMs = ms(t)
	const answerBytes = answerSize(answer)
	if (answerBytes >= ANSWER_MAX_BYTES) over.push('largest session')
	print(
		`largest session (${answer.totals.requests} requests, ${answer.spans.toolCalls} tool calls): answer ${kb(answerBytes)} in ${answerMs} ms; request rows ${answer.requests.rows.id.length}${answer.requests.merged ? ` (merged by ${answer.requests.groupSize})` : ''}; drawing ${answer.spans.marks} marks for ${answer.spans.toolCalls} tool calls`,
	)

	const byUsd = (h: string) => order.filter((i) => snapshot.parts.sessions.dims.harness[s.harness[i]!] === h).sort((a, b) => (s.usd[b] ?? 0) - (s.usd[a] ?? 0) || s.requests[b]! - s.requests[a]!)
	for (const harness of ['claude', 'codex']) {
		const top = byUsd(harness).slice(0, 28)
		const acc = { idle: [0, 0], compaction: [0, 0], other: [0, 0], resets: 0 }
		for (const i of top) {
			const a = sessionAnswer(full, index, models, snapshot, { id: s.id[i]! }) as SessionDetail
			const b = a.totals.breaks
			acc.idle[0]! += b.afterIdle.count
			acc.idle[1]! += b.afterIdle.usd ?? 0
			acc.compaction[0]! += b.afterCompaction.count
			acc.compaction[1]! += b.afterCompaction.usd ?? 0
			for (const c of [b.modelSwitch, b.prefixChange, b.unexplained]) {
				acc.other[0]! += c.count
				acc.other[1]! += c.usd ?? 0
			}
			acc.resets += a.totals.compactions
		}
		print(
			`top ${top.length} ${harness} sessions: after idle ${acc.idle[0]} (~${usd(acc.idle[1]!)}), after compaction ${acc.compaction[0]} (~${usd(acc.compaction[1]!)}), model switch + prefix change + unexplained ${acc.other[0]} (~${usd(acc.other[1]!)}); compactions and context resets ${acc.resets}`,
		)
	}
	const claudeUsd = order.filter((i) => snapshot.parts.sessions.dims.harness[s.harness[i]!] === 'claude').reduce((sum, i) => sum + (s.usd[i] ?? 0), 0)
	print(`Claude total from deduplicated requests: ${usd(claudeUsd)}`)
} finally {
	store.close()
}

// First paint of Plan through the dev bridge: the worker as the panel sees it, after its first sync.
const { startBridge } = (await import(new URL('../web/dev/bridge.ts', import.meta.url).href)) as typeof import('../web/dev/bridge.ts')
const log = console.log
console.log = () => undefined
const bridge = await startBridge('real')
const ask = (part: string, version: string | null = null) => bridge.request('snapshot', { part, version }) as Promise<{ status: string; version: string | null; part: unknown }>
const waitStart = performance.now()
while ((await ask('core')).status !== 'ready') {
	if (performance.now() - waitStart > 15 * 60_000) throw new Error('the bridge never answered ready')
	await new Promise((resolve) => setTimeout(resolve, 250))
}
const paints: number[] = []
for (let run = 0; run < 20; run += 1) {
	const start = performance.now()
	const [core, hourly] = await Promise.all([ask('core'), ask('hourly')])
	JSON.parse(JSON.stringify(core))
	JSON.parse(JSON.stringify(hourly))
	paints.push(performance.now() - start)
}
paints.sort((a, b) => a - b)
const cached = performance.now()
const current = await ask('core')
await ask('core', current.version)
const unchangedMs = performance.now() - cached
console.log = log
print(`first paint of Plan (core + hourly through the bridge, 20 runs): p50 ${paints[10]!.toFixed(1)} ms, p95 ${paints[18]!.toFixed(1)} ms, max ${paints[19]!.toFixed(1)} ms; a refetch at the same version ${unchangedMs.toFixed(1)} ms`)

console.log(lines.join('\n'))
const worker = (await import(new URL('../src/plugin/worker.ts', import.meta.url).href)) as typeof import('../src/plugin/worker.ts')
await worker.deactivate()
if (over.length > 0) console.error(`over budget: ${over.join(', ')}`)
process.exit(over.length > 0 ? 1 : 0)
