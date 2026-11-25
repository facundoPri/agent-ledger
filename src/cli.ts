#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { RequestId } from './domain.ts'
import { TOOLS_GROUP_BY_VALUES, type ToolsGroupBy } from './engine/tools.ts'
import { MIN_NODE_MAJOR, probe, type ProbeCheck, type RuntimeProbe } from './runtime.ts'
import {
	loadClaudeFromCache,
	syncAll,
	syncOrca,
	type FullSyncResult,
	type OrcaSyncResult,
	type SyncAllOptions,
} from './sync.ts'
import {
	buildCacheView,
	buildDoctorView,
	buildExplainBreakView,
	buildSkillsView,
	buildSummaryView,
	buildToolsView,
	type CacheView,
	type DoctorView,
	type ExplainBreakView,
	type SkillsView,
	type SummaryView,
	type ToolsView,
} from './views.ts'

export type CliOutputFormat = 'text' | 'json' | 'summary'

export type CliCommand =
	| { readonly kind: 'version' }
	| { readonly kind: 'help' }
	| { readonly kind: 'doctor-runtime'; readonly format: CliOutputFormat }
	| { readonly kind: 'doctor'; readonly noCache: boolean; readonly format: CliOutputFormat }
	| { readonly kind: 'summary'; readonly noCache: boolean; readonly format: CliOutputFormat }
	| { readonly kind: 'cache'; readonly noCache: boolean; readonly format: CliOutputFormat }
	| {
			readonly kind: 'tools'
			readonly by: ToolsGroupBy
			readonly noCache: boolean
			readonly format: CliOutputFormat
	  }
	| {
			readonly kind: 'skills'
			readonly unusedOnly: boolean
			readonly noCache: boolean
			readonly format: CliOutputFormat
	  }
	| {
			readonly kind: 'explain-break'
			readonly requestId: RequestId
			readonly noCache: boolean
			readonly format: CliOutputFormat
	  }
	| { readonly kind: 'sync'; readonly rebuild: boolean; readonly format: CliOutputFormat }
	| { readonly kind: 'sync-orca'; readonly format: CliOutputFormat }
	| { readonly kind: 'error'; readonly message: string }

function readPluginVersion(): string {
	const manifestUrl = new URL('./orca-plugin.json', import.meta.url)
	const parsed: unknown = JSON.parse(readFileSync(manifestUrl, 'utf8'))
	if (typeof parsed !== 'object' || parsed === null || !('version' in parsed)) {
		throw new Error('Invalid plugin manifest: missing version')
	}
	const { version } = parsed as { version: unknown }
	if (typeof version !== 'string' || version.length === 0) {
		throw new Error('Invalid plugin manifest: version must be a non-empty string')
	}
	return version
}

function parseFormatFlag(
	flag: string,
	current: CliOutputFormat | null,
): { readonly matched: boolean; readonly format: CliOutputFormat | null; readonly conflict: boolean } {
	if (flag === '--json') {
		if (current !== null && current !== 'json') {
			return { matched: true, format: current, conflict: true }
		}
		return { matched: true, format: 'json', conflict: false }
	}
	if (flag === '--summary') {
		if (current !== null && current !== 'summary') {
			return { matched: true, format: current, conflict: true }
		}
		return { matched: true, format: 'summary', conflict: false }
	}
	return { matched: false, format: current, conflict: false }
}

export function parseArgs(argv: readonly string[]): CliCommand {
	if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
		return { kind: 'help' }
	}

	if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
		return { kind: 'version' }
	}

	const [command, ...rest] = argv
	if (command === 'doctor') {
		let runtime = false
		let noCache = false
		let format: CliOutputFormat | null = null

		for (const flag of rest) {
			if (flag === '--runtime') {
				runtime = true
				continue
			}
			if (flag === '--no-cache') {
				noCache = true
				continue
			}
			const parsed = parseFormatFlag(flag, format)
			if (parsed.conflict) {
				return { kind: 'error', message: 'Cannot combine --json and --summary' }
			}
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			return { kind: 'error', message: `Unknown option for doctor: ${flag}` }
		}

		if (runtime && noCache) {
			return { kind: 'error', message: 'Cannot combine --runtime and --no-cache' }
		}

		const resolvedFormat: CliOutputFormat = format ?? 'text'
		return runtime
			? { kind: 'doctor-runtime', format: resolvedFormat }
			: { kind: 'doctor', noCache, format: resolvedFormat }
	}

	if (command === 'summary') {
		let noCache = false
		let format: CliOutputFormat | null = null
		for (const flag of rest) {
			if (flag === '--no-cache') {
				noCache = true
				continue
			}
			const parsed = parseFormatFlag(flag, format)
			if (parsed.conflict) {
				return { kind: 'error', message: 'Cannot combine --json and --summary' }
			}
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			return { kind: 'error', message: `Unknown option for summary: ${flag}` }
		}
		return { kind: 'summary', noCache, format: format ?? 'text' }
	}

	if (command === 'cache') {
		let noCache = false
		let format: CliOutputFormat | null = null
		for (const flag of rest) {
			if (flag === '--no-cache') {
				noCache = true
				continue
			}
			const parsed = parseFormatFlag(flag, format)
			if (parsed.conflict) {
				return { kind: 'error', message: 'Cannot combine --json and --summary' }
			}
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			return { kind: 'error', message: `Unknown option for cache: ${flag}` }
		}
		return { kind: 'cache', noCache, format: format ?? 'text' }
	}

	if (command === 'tools') {
		let noCache = false
		let format: CliOutputFormat | null = null
		let by: ToolsGroupBy = 'tool'
		for (let i = 0; i < rest.length; i += 1) {
			const token = rest[i]!
			if (token === '--no-cache') {
				noCache = true
				continue
			}
			const parsed = parseFormatFlag(token, format)
			if (parsed.conflict) {
				return { kind: 'error', message: 'Cannot combine --json and --summary' }
			}
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			if (token === '--by' || token.startsWith('--by=')) {
				const rawBy = token === '--by' ? rest[i + 1] : token.slice('--by='.length)
				if (token === '--by') i += 1
				if (!rawBy || !TOOLS_GROUP_BY_VALUES.includes(rawBy as ToolsGroupBy)) {
					return {
						kind: 'error',
						message: `Invalid value for --by: ${rawBy ?? '(missing)'} (expected: ${TOOLS_GROUP_BY_VALUES.join('|')})`,
					}
				}
				by = rawBy as ToolsGroupBy
				continue
			}
			return { kind: 'error', message: `Unknown option for tools: ${token}` }
		}
		return { kind: 'tools', by, noCache, format: format ?? 'text' }
	}

	if (command === 'skills') {
		let noCache = false
		let format: CliOutputFormat | null = null
		let unusedOnly = false
		for (const flag of rest) {
			if (flag === '--unused') {
				unusedOnly = true
				continue
			}
			if (flag === '--no-cache') {
				noCache = true
				continue
			}
			const parsed = parseFormatFlag(flag, format)
			if (parsed.conflict) {
				return { kind: 'error', message: 'Cannot combine --json and --summary' }
			}
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			return { kind: 'error', message: `Unknown option for skills: ${flag}` }
		}
		return { kind: 'skills', unusedOnly, noCache, format: format ?? 'text' }
	}

	if (command === 'explain') {
		let noCache = false
		let format: CliOutputFormat | null = null
		const positionals: string[] = []
		for (const token of rest) {
			if (token === '--no-cache') {
				noCache = true
				continue
			}
			const parsed = parseFormatFlag(token, format)
			if (parsed.conflict) {
				return { kind: 'error', message: 'Cannot combine --json and --summary' }
			}
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			if (token.startsWith('-')) {
				return { kind: 'error', message: `Unknown option for explain: ${token}` }
			}
			positionals.push(token)
		}

		if (positionals.length === 0) {
			return { kind: 'error', message: 'Missing explain target (expected: explain break <requestId>)' }
		}
		const [target, id, ...extra] = positionals
		if (target !== 'break') {
			return { kind: 'error', message: `Unsupported explain target: ${target}` }
		}
		if (!id || id.length === 0) {
			return { kind: 'error', message: 'Missing requestId for explain break' }
		}
		if (extra.length > 0) {
			return { kind: 'error', message: `Unexpected extra argument for explain break: ${extra[0]}` }
		}
		return { kind: 'explain-break', requestId: id as RequestId, noCache, format: format ?? 'text' }
	}

	if (command === 'sync') {
		let orca = false
		let rebuild = false
		let format: CliOutputFormat | null = null

		for (const flag of rest) {
			if (flag === '--orca') {
				orca = true
				continue
			}
			if (flag === '--rebuild') {
				rebuild = true
				continue
			}
			const parsed = parseFormatFlag(flag, format)
			if (parsed.conflict) {
				return { kind: 'error', message: 'Cannot combine --json and --summary' }
			}
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			return { kind: 'error', message: `Unknown option for sync: ${flag}` }
		}

		if (orca && rebuild) {
			return { kind: 'error', message: 'Cannot combine --orca and --rebuild' }
		}

		const resolvedFormat: CliOutputFormat = format ?? 'text'
		return orca
			? { kind: 'sync-orca', format: resolvedFormat }
			: { kind: 'sync', rebuild, format: resolvedFormat }
	}

	return { kind: 'error', message: `Unknown command: ${command}` }
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/g

function sanitizeTerminalLabel(value: string): string {
	return value.replace(CONTROL_CHAR_PATTERN, '')
}

function formatCheck(check: ProbeCheck): string {
	return check.status === 'ok' ? 'ok' : `error (${check.errorName})`
}

function formatUsd(value: number | null): string {
	if (value === null) return 'null'
	if (value < 0) return `-$${Math.abs(value).toFixed(2)}`
	return `$${value.toFixed(2)}`
}

function formatPct(share: number | null): string {
	if (share === null) return 'n/a'
	return `${(share * 100).toFixed(1)}%`
}

function formatDurationMs(ms: number | null): string {
	if (ms === null) return 'n/a'
	const abs = Math.abs(ms)
	const sign = ms < 0 ? '-' : ''
	if (abs >= 3_600_000) return `${sign}${(abs / 3_600_000).toFixed(2)}h`
	if (abs >= 60_000) return `${sign}${(abs / 60_000).toFixed(1)}m`
	return `${sign}${(abs / 1_000).toFixed(1)}s`
}

export function formatProbe(result: RuntimeProbe, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(result, null, 2)
	}

	const nodeStatus = result.nodeSupported ? 'ok' : `unsupported (need >=${MIN_NODE_MAJOR})`
	const lines = [
		`status: ${result.ok ? 'ok' : 'error'}`,
		`node: v${result.nodeVersion} (${nodeStatus})`,
		`sqlite: ${formatCheck(result.checks.sqlite)}`,
		`zstd: ${formatCheck(result.checks.zstd)}`,
		`worker_threads: ${formatCheck(result.checks.workerThreads)}`,
		`sqlite_readonly_refusal: ${formatCheck(result.checks.readOnlyWriteRefusal)}`,
	]
	return lines.join('\n')
}

export function formatOrcaSync(result: OrcaSyncResult, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(result, null, 2)
	}

	const lines = [
		`dispatches: ${result.stats.dispatches}`,
		`dispatches_joined: ${result.stats.dispatchesJoined}`,
		`tasks: ${result.stats.tasks}`,
		`runs: ${result.stats.runs}`,
		`runs_joined: ${result.stats.runsJoined}`,
		`item_links: ${result.stats.itemLinks}`,
		`bot_work: ${result.stats.botWork}`,
		`records_seen: ${result.totalSeen}`,
		`lines_appended: ${result.appended}`,
		`parse_errors: ${result.stats.parseErrors}`,
	]
	if (format === 'text') {
		lines.push(`journal_file: ${result.journalFile}`)
	}
	return lines.join('\n')
}

export function formatFullSync(result: FullSyncResult, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(result, null, 2)
	}

	const lines = [
		`cache_mode: ${result.cache.mode}`,
		`cache_schema_version: ${result.cache.schemaVersion}`,
		`cache_files_changed: ${result.cache.filesChanged}`,
		`cache_files_unchanged: ${result.cache.filesUnchanged}`,
		`cache_files_removed: ${result.cache.filesRemoved}`,
		`cache_journal_files_synced: ${result.cache.journalFilesSynced}`,
		`cache_dispatches: ${result.cache.dispatchesCached}`,
		`claude_files: ${result.claude.filesScanned}`,
		`claude_threads: ${result.claude.threads}`,
		`claude_requests: ${result.claude.requests}`,
		`claude_replays: ${result.claude.replays}`,
		`claude_cost_state_observations: ${result.claude.costStateObservations}`,
		`claude_parse_errors: ${result.claude.parseErrors}`,
		`claude_duration_ms: ${result.claude.durationMs}`,
		`orca_dispatches: ${result.orca.stats.dispatches}`,
		`orca_dispatches_joined: ${result.orca.stats.dispatchesJoined}`,
		`orca_lines_appended: ${result.orca.appended}`,
		`orca_parse_errors: ${result.orca.stats.parseErrors}`,
	]
	if (format === 'text') {
		lines.push(`orca_journal_file: ${result.orca.journalFile}`)
	}
	return lines.join('\n')
}

export function formatSummaryView(view: SummaryView, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(view, null, 2)
	}

	const t = view.totals
	const snapshotsUsed =
		view.priceSnapshotIdsUsed.length > 0 ? view.priceSnapshotIdsUsed.join(',') : 'none'
	const lines = [
		`price_snapshot_used: ${snapshotsUsed}`,
		`latest_price_snapshot: ${view.latestAvailableSnapshotId ?? 'none'}`,
		`counts_basis: ${t.countsBasis}`,
		`threads: ${t.threads}`,
		`requests: ${t.requests}`,
		`claude_family_requests: ${t.claudeFamilyRequests}`,
		`replays: ${t.replays}`,
		`api_equivalent_usd: ${formatUsd(t.costUsd)} (${t.costBasis})`,
		`claude_family_api_equivalent_usd: ${formatUsd(t.claudeFamilyCostUsd)} (${t.claudeFamilyCostBasis})`,
		`tokens_uncached: ${t.tokens.uncached} (${t.tokens.basis})`,
		`tokens_cache_read: ${t.tokens.cacheRead} (${t.tokens.basis})`,
		`tokens_cache_write_5m: ${t.tokens.cacheWrite5m} (${t.tokens.basis})`,
		`tokens_cache_write_1h: ${t.tokens.cacheWrite1h} (${t.tokens.basis})`,
		`tokens_output: ${t.tokens.output} (${t.tokens.basis})`,
		`tokens_reasoning: ${t.tokens.reasoning} (${t.tokens.basis})`,
		`priced_requests: ${t.pricedRequests}`,
		`unpriced_requests: ${t.unpricedRequests}`,
		`derived_price_requests: ${t.derivedPriceRequests}`,
		`partial_usage_requests: ${t.partialUsageRequests}`,
	]

	lines.push('by_thread_class:')
	for (const row of view.byThreadClass) {
		lines.push(
			`  ${row.threadClass}: threads=${row.threads} requests=${row.requests} replays=${row.replays} cost=${formatUsd(row.costUsd)} (${row.costBasis}) tokens_basis=${row.tokens.basis} unpriced=${row.unpricedRequests} derived=${row.derivedPriceRequests}`,
		)
	}

	lines.push('by_model:')
	for (const row of view.byModel) {
		lines.push(
			`  ${sanitizeTerminalLabel(row.model)}: requests=${row.requests} replays=${row.replays} prompt=${row.tokens.prompt} output=${row.tokens.output} tokens_basis=${row.tokens.basis} cost=${formatUsd(row.costUsd)} (${row.costBasis}) unpriced=${row.unpricedRequests} derived=${row.derivedPriceRequests}`,
		)
	}

	return lines.join('\n')
}

export function formatDoctorView(view: DoctorView, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(view, null, 2)
	}

	const c = view.coverage
	const p = view.priceCheck
	const cl = view.ledgerClosure
	const snapshotsUsed =
		view.priceSnapshotIdsUsed.length > 0 ? view.priceSnapshotIdsUsed.join(',') : 'none'
	const checkSnapshotsUsed =
		p.priceSnapshotIdsUsed.length > 0 ? p.priceSnapshotIdsUsed.join(',') : 'none'
	const lines = [
		`status: ${view.ok ? 'ok' : 'error'}`,
		`price_snapshot_used: ${snapshotsUsed}`,
		`price_check_snapshots_used: ${checkSnapshotsUsed}`,
		`latest_price_snapshot: ${view.latestAvailableSnapshotId ?? 'none'}`,
		`counts_basis: ${c.countsBasis}`,
		`threads: ${c.threads} (main=${c.mainThreads} subagent=${c.subagentThreads} workflow=${c.workflowThreads})`,
		`unlinked_subagents: ${c.unlinkedSubagents}`,
		`requests: ${c.requests} (claude_family=${c.claudeFamilyRequests} non_claude=${c.nonClaudeRequests})`,
		`replays: ${c.replays}`,
		`partial_usage_requests: ${c.partialUsageRequests}`,
		`priced_requests: ${c.pricedRequests}`,
		`unpriced_requests: ${c.unpricedRequests}`,
		`derived_price_requests: ${c.derivedPriceRequests}`,
		`parse_errors: ${view.parseErrors.count}`,
		`price_check: ${p.status} (checked=${p.checkedObservations} skipped_unsplit=${p.skippedUnsplit} unpriced=${p.unpricedObservations} range=${p.toleranceMin}-${p.toleranceMax})`,
	]

	for (const m of p.models) {
		lines.push(
			`  ${sanitizeTerminalLabel(m.model)}: samples=${m.samples} within_1pct=${m.withinTolerance} median=${m.medianRatio.toFixed(4)} min=${m.minRatio.toFixed(4)} max=${m.maxRatio.toFixed(4)} status=${m.ok ? 'ok' : 'fail'}`,
		)
	}

	lines.push(
		`ledger_closure: ${cl.ok ? 'ok' : 'fail'} (cost=${(cl.costClosureRatio * 100).toFixed(2)}% tokens=${(cl.tokenClosureRatio * 100).toFixed(2)}% threshold=${(cl.threshold * 100).toFixed(0)}% max_drift=${formatUsd(cl.maxRequestConservationErrorUsd)} ${cl.basis})`,
	)

	const sk = view.skills
	const nm = sk.nameMatch
	const matchLabel =
		sk.entryMatchRatio !== null ? `${(sk.entryMatchRatio * 100).toFixed(2)}%` : 'n/a'
	lines.push(
		`skill_catalogs: distinct=${sk.distinctCatalogs} listings=${sk.listingsSeen} compared=${sk.comparedListings} parsed=${sk.parsedEntries} expected=${sk.expectedNames} compared_entries=${sk.comparedEntries} mismatches=${sk.mismatchedListings} entries_mismatched=${sk.mismatchedEntries} match=${matchLabel} (${sk.basis})`,
	)
	lines.push(
		`skill_name_match: matched=${nm.matchedPairs}/${nm.invokedPairs} (${formatPct(nm.matchRatio)} unlisted_threads=${nm.unlistedThreadPairs} unmatched=${nm.unmatchedPairs} ${nm.basis})`,
	)

	if (view.ratios.length > 0) {
		lines.push('ratio_fits:')
		for (const r of view.ratios) {
			lines.push(
				`  ${r.family}/${r.kind}: median=${r.medianRatio.toFixed(3)} p25=${r.p25Ratio.toFixed(3)} p75=${r.p75Ratio.toFixed(3)} samples=${r.samples} (${r.basis})`,
			)
		}
	}

	if (format === 'text' && view.parseErrors.records.length > 0) {
		lines.push('parse_error_samples:')
		for (const err of view.parseErrors.records.slice(0, 10)) {
			lines.push(`  ${sanitizeTerminalLabel(err.file)}:${err.line} (${err.errorName})`)
		}
	}

	return lines.join('\n')
}

export function formatCacheView(view: CacheView, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(view, null, 2)
	}

	const t = view.totals
	const w = view.writeSplit
	const rec = view.recommendation
	const idle = view.idleResume.totals
	const snapshotsUsed =
		view.priceSnapshotIdsUsed.length > 0 ? view.priceSnapshotIdsUsed.join(',') : 'none'

	const lines = [
		`price_snapshot_used: ${snapshotsUsed}`,
		`latest_price_snapshot: ${view.latestAvailableSnapshotId ?? 'none'}`,
		`counts_basis: ${t.countsBasis}`,
		`pairs: ${t.pairs}`,
		`breaks: ${t.breaks} (partial=${t.partialBreaks} ${formatPct(t.partialCountShare)}, full=${t.fullBreaks})`,
		`partial_waste_share: ${formatPct(t.partialWasteShare)}`,
		`rewrite_tokens: ${t.rewriteTokens} (${t.countsBasis})`,
		`waste_usd: ${formatUsd(t.wasteUsd)} (${t.wasteBasis})`,
		`unpriced_breaks: ${t.unpricedBreaks}`,
		`low_confidence_breaks: ${t.lowConfidenceBreaks}`,
		`skipped_partial_usage_requests: ${t.skippedPartialUsageRequests}`,
		`recommendation: ${rec.kind} gross=${formatUsd(rec.grossUsd)} premium=${formatUsd(rec.premiumUsd)} net=${formatUsd(rec.netUsd)} (${rec.basis})`,
		`recommendation_action: ${sanitizeTerminalLabel(rec.action)}`,
		`write_split (${w.basis}): total=${w.totalWriteTokens} growth=${w.growthTokens} (${formatPct(w.growthShare)}) rewrite=${w.rewriteTokens} (${formatPct(w.rewriteShare)}) cold_start=${w.coldStartTokens} (${formatPct(w.coldStartShare)})`,
		`idle_resume: threads=${idle.threads} breaks=${idle.breaks} rewrite=${idle.rewriteTokens} waste=${formatUsd(idle.wasteUsd)} (${idle.wasteBasis})`,
	]

	lines.push('by_cause:')
	for (const row of view.byCause) {
		lines.push(
			`  ${row.cause}: breaks=${row.breaks} (partial=${row.partialBreaks} full=${row.fullBreaks} low_conf=${row.lowConfidenceBreaks}) rewrite=${row.rewriteTokens} waste=${formatUsd(row.wasteUsd)} (${formatPct(row.wasteShare)}, ${row.wasteBasis})`,
		)
	}

	lines.push('by_thread_class:')
	for (const row of view.byThreadClass) {
		lines.push(
			`  ${row.threadClass}: pairs=${row.pairs} breaks=${row.breaks} (partial=${row.partialBreaks} full=${row.fullBreaks}) rewrite=${row.rewriteTokens} waste=${formatUsd(row.wasteUsd)} (${row.wasteBasis})`,
		)
	}

	lines.push('ttl_counterfactual:')
	for (const row of view.ttlCounterfactual) {
		const incompleteSuffix = row.incomplete ? ` incomplete=yes` : ''
		lines.push(
			`  ${row.threadClass} (${row.currentTier}->${row.candidateTier}): eligible=${row.eligibleEvents} gross=${formatUsd(row.grossSavingUsd)} premium=${formatUsd(row.premiumUsd)} net=${formatUsd(row.netSavingUsd)} recommend=${row.recommendChange ? 'yes' : 'no'}${incompleteSuffix} (${row.basis})`,
		)
	}

	if (format === 'text' && view.worstBreaks.length > 0) {
		lines.push('worst_breaks:')
		for (const ev of view.worstBreaks) {
			lines.push(
				`  ${sanitizeTerminalLabel(ev.requestId)} class=${ev.threadClass} cause=${ev.cause} kind=${ev.kind} conf=${ev.confidence} gap=${formatDurationMs(ev.gapMs)} rewrite=${ev.rewriteTokens} waste=${formatUsd(ev.wasteUsd)} (${ev.wasteBasis})`,
			)
		}
	}

	if (format === 'text' && view.idleResume.threads.length > 0) {
		lines.push('idle_resume_threads:')
		for (const row of view.idleResume.threads) {
			lines.push(
				`  ${sanitizeTerminalLabel(row.thread)} breaks=${row.breaks} max_gap=${formatDurationMs(row.maxGapMs)} rewrite=${row.rewriteTokens} waste=${formatUsd(row.wasteUsd)} (${row.wasteBasis})`,
			)
		}
	}

	return lines.join('\n')
}

export function formatExplainBreakView(view: ExplainBreakView, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(view, null, 2)
	}

	const res = view.result
	if (res.status === 'not_found') {
		const lines = ['status: not_found']
		if (format === 'text') {
			lines.push(`request_id: ${sanitizeTerminalLabel(res.requestId)}`)
		}
		return lines.join('\n')
	}

	if (res.status === 'not_a_break') {
		const lines = [`status: not_a_break`, `reason: ${res.reason}`, `seq: ${res.seq}`]
		if (format === 'text') {
			lines.push(`request_id: ${sanitizeTerminalLabel(res.requestId)}`)
			lines.push(`prev_request_id: ${res.prevRequestId ? sanitizeTerminalLabel(res.prevRequestId) : 'none'}`)
			lines.push(`thread: ${sanitizeTerminalLabel(res.thread)}`)
		}
		lines.push(
			`prev_prompt_tokens: ${res.prevPromptTokens ?? 'n/a'}`,
			`cache_read_tokens: ${res.cacheReadTokens}`,
			`loss_tokens: ${res.lossTokens ?? 'n/a'}`,
			`loss_ratio: ${formatPct(res.lossRatio)}`,
			`gap: ${formatDurationMs(res.gapMs)}`,
			`prev_ttl: ${formatDurationMs(res.prevTtlMs)}`,
			`signals: ${res.signals.length > 0 ? res.signals.join(',') : 'none'}`,
		)
		return lines.join('\n')
	}

	const ev = res.event
	const lines = [
		'status: break',
		`thread_class: ${ev.threadClass}`,
		`kind: ${ev.kind}`,
		`cause: ${ev.cause}`,
		`confidence: ${ev.confidence}`,
	]
	if (format === 'text') {
		lines.push(
			`request_id: ${sanitizeTerminalLabel(ev.requestId)}`,
			`prev_request_id: ${sanitizeTerminalLabel(ev.prevRequestId)}`,
			`thread: ${sanitizeTerminalLabel(ev.thread)}`,
			`session_id: ${sanitizeTerminalLabel(ev.sessionId)}`,
		)
	}
	lines.push(
		`pair_seq: ${ev.prevSeq} -> ${ev.seq}`,
		`segment: ${ev.prevSegment} -> ${ev.currSegment}`,
		`model: ${sanitizeTerminalLabel(ev.prevModel)} -> ${sanitizeTerminalLabel(ev.currModel)}`,
		`prev_prompt_tokens: ${ev.prevPromptTokens}`,
		`cache_read_tokens: ${ev.cacheReadTokens}`,
		`loss_tokens: ${ev.lossTokens} (${formatPct(ev.lossRatio)})`,
		`rewrite_tokens: ${ev.rewriteTokens}`,
		`waste_usd: ${formatUsd(ev.wasteUsd)} (${ev.wasteBasis})`,
		`price_snapshot_used: ${ev.priceSnapshotId ?? 'none'}`,
		`gap: ${formatDurationMs(ev.gapMs)}`,
		`prev_tier: ${ev.prevTier} (ttl=${formatDurationMs(ev.prevTtlMs)})`,
		`curr_tier: ${ev.currTier}`,
		`signals: ${ev.signals.length > 0 ? ev.signals.join(',') : 'none'}`,
	)
	return lines.join('\n')
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)}MB`
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`
	return `${bytes}B`
}

export function formatToolsView(view: ToolsView, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(view, null, 2)
	}

	const t = view.totals
	const rec = view.recommendation
	const snapshotsUsed =
		view.priceSnapshotIdsUsed.length > 0 ? view.priceSnapshotIdsUsed.join(',') : 'none'

	const lines = [
		`by: ${view.by}`,
		`price_snapshot_used: ${snapshotsUsed}`,
		`latest_price_snapshot: ${view.latestAvailableSnapshotId ?? 'none'}`,
		`counts_basis: ${t.countsBasis}`,
		`calls: ${t.calls} (groups=${view.totalGroups} image=${t.imageCalls} persisted=${t.persistedCalls} persisted_full=${formatBytes(t.persistedFullBytes)})`,
		`tool_context_tokens: ${Math.round(t.toolContextTokens)} / ${Math.round(t.totalContextTokens)} (${formatPct(t.toolContextShare)})`,
		`own_tokens: ${Math.round(t.ownTokens)} carried_tokens: ${Math.round(t.carriedTokens)} amplification: ${t.amplification.toFixed(1)}x`,
		`carry_usd: ${formatUsd(t.carryCostUsd)} (${t.carryCostBasis})`,
		`call_usd: ${formatUsd(t.callCostUsd)} (${t.callCostBasis})`,
		`unpriced_calls: ${t.unpricedCalls}`,
		`bash_results: calls=${t.bashCalls} context_share=${formatPct(t.bashContextShare)} own=${Math.round(t.bashOwnTokens)} carried=${Math.round(t.bashCarriedTokens)} amp=${t.bashAmplification.toFixed(1)}x carry=${formatUsd(t.bashCarryCostUsd)} (${t.bashCarryBasis})`,
		`recommendation: ${rec.kind} affected_calls=${rec.affectedCalls} gross=${formatUsd(rec.grossUsd)} net=${formatUsd(rec.netUsd)} (${rec.basis})`,
	]

	if (format === 'summary') {
		// Summary mode uses the pre-truncation fixed-label rollup so no groups are omitted and no custom names leak.
		if (view.by === 'tool' && view.toolSummary.length > 0) {
			lines.push('by_tool_summary:')
			for (const row of view.toolSummary) {
				lines.push(
					`  ${row.label}: calls=${row.calls} share=${formatPct(row.contextTokenShare)} own=${Math.round(row.ownTokens)} carried=${Math.round(row.carriedTokens)} amp=${row.amplification.toFixed(1)}x carry=${formatUsd(row.carryCostUsd)}`,
				)
			}
		}
		return lines.join('\n')
	}

	lines.push(`recommendation_action: ${sanitizeTerminalLabel(rec.action)}`)
	lines.push(`by_${view.by}:`)
	for (const row of view.rows) {
		lines.push(
			`  ${sanitizeTerminalLabel(row.key)}: calls=${row.calls} p50=${Math.round(row.ownTokensP50)} p90=${Math.round(row.ownTokensP90)} own=${Math.round(row.ownTokens)} carried=${Math.round(row.carriedTokens)} (${formatPct(row.contextTokenShare)}) amp=${row.amplification.toFixed(1)}x call=${formatUsd(row.callCostUsd)} carry=${formatUsd(row.carryCostUsd)} (${row.basis})`,
		)
	}

	if (view.topResults.length > 0) {
		lines.push('top_results:')
		for (const item of view.topResults) {
			const progSuffix = item.program ? ` program=${sanitizeTerminalLabel(item.program)}` : ''
			const persistedSuffix = item.persisted
				? ` persisted=${item.persistedBytes !== null ? formatBytes(item.persistedBytes) : 'yes'}`
				: ''
			lines.push(
				`  ${sanitizeTerminalLabel(item.tool)}${progSuffix} seq=${item.seq} own=${Math.round(item.ownTokens)} carried=${Math.round(item.carriedTokens)} amp=${item.amplification.toFixed(1)}x carry=${formatUsd(item.carryCostUsd)} (${item.basis})${persistedSuffix}`,
			)
		}
	}

	return lines.join('\n')
}

export function formatSkillsView(view: SkillsView, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(view, null, 2)
	}

	const t = view.totals
	const rec = view.recommendation
	const nm = view.nameMatch
	const snapshotsUsed =
		view.priceSnapshotIdsUsed.length > 0 ? view.priceSnapshotIdsUsed.join(',') : 'none'

	const lines = [
		`filter: ${view.unusedOnly ? 'unused' : 'all'}`,
		`price_snapshot_used: ${snapshotsUsed}`,
		`latest_price_snapshot: ${view.latestAvailableSnapshotId ?? 'none'}`,
		`counts_basis: ${t.countsBasis}`,
		`distinct_catalogs: ${t.distinctCatalogs}`,
		`threads_with_catalog: ${t.threadsWithCatalog} (main=${t.mainThreadsWithCatalog} subagent=${t.subagentThreadsWithCatalog} workflow=${t.workflowThreadsWithCatalog})`,
		`skills: total=${t.totalSkills} listed=${t.listedSkills} invoked=${t.invokedSkills} unused=${t.unusedSkills} dead_weight=${t.deadWeightSkills} invocations=${t.invocations}`,
		`catalog_context_tokens: ${Math.round(t.catalogCarriedTokens)} / ${Math.round(t.totalContextTokens)} (${formatPct(t.catalogContextShare)})`,
		`catalog_thread_split: main=${formatPct(t.catalogMainShare)} subagent=${formatPct(t.catalogSubagentShare)} cost=${formatUsd(t.catalogCarryCostUsd)} (${t.catalogCarryBasis})`,
		`unused_skill_context_tax: tokens=${Math.round(t.taxTokens)} usd=${formatUsd(t.taxCostUsd)} (main=${formatUsd(t.mainTaxCostUsd)} subagent=${formatUsd(t.subagentTaxCostUsd)} workflow=${formatUsd(t.workflowTaxCostUsd)} ${t.taxBasis})`,
		`dead_weight_tax: skills=${t.deadWeightSkills} tokens=${Math.round(t.deadWeightTaxTokens)} usd=${formatUsd(t.deadWeightTaxCostUsd)} (${t.deadWeightTaxBasis})`,
		`body_carry: own=${Math.round(t.bodyCarryOwnTokens)} carried=${Math.round(t.bodyCarryTokens)} usd=${formatUsd(t.bodyCarryCostUsd)} (${t.bodyCarryBasis})`,
		`work_under_skills: requests=${t.workRequests} usd=${formatUsd(t.workCostUsd)} (${t.workBasis})`,
		`entry_chars_distribution: p10=${Math.round(t.entryCharsP10)} p50=${Math.round(t.entryCharsP50)} p90=${Math.round(t.entryCharsP90)}`,
		`name_match: matched=${nm.matchedPairs}/${nm.invokedPairs} (${formatPct(nm.matchRatio)} unlisted_threads=${nm.unlistedThreadPairs} unmatched=${nm.unmatchedPairs} ${nm.basis})`,
		`recommendation: ${rec.kind} dead_weight=${rec.deadWeightSkills} unused=${rec.unusedSkills} threads=${rec.affectedThreads} gross=${formatUsd(rec.grossUsd)} net=${formatUsd(rec.netUsd)} (${rec.basis})`,
		`recommendation_action: ${sanitizeTerminalLabel(rec.action)}`,
	]

	if (view.byThreadClass.length > 0) {
		lines.push('by_thread_class:')
		for (const row of view.byThreadClass) {
			lines.push(
				`  ${row.threadClass}: threads=${row.threadsWithCatalog} catalog_tokens=${Math.round(row.catalogCarriedTokens)} (${formatPct(row.catalogShareOfCatalog)} of catalog, ${formatPct(row.catalogContextShare)} of context) catalog_usd=${formatUsd(row.catalogCarryCostUsd)} tax_usd=${formatUsd(row.taxCostUsd)} (${row.basis})`,
			)
		}
	}

	if (format === 'summary') {
		return lines.join('\n')
	}

	if (view.totalRows > view.rows.length) {
		lines.push(
			`showing: ${view.rows.length} of ${view.totalRows} skills (top ${view.rows.length} by tax/body/work; sorting applies to displayed rows)`,
		)
	}
	lines.push(view.unusedOnly ? 'unused_skills:' : 'skills_rows:')
	for (const row of view.rows) {
		const status = row.deadWeight ? 'dead_weight' : row.invocations === 0 ? 'unused' : 'active'
		lines.push(
			`  ${sanitizeTerminalLabel(row.name)}: status=${status} threads=${row.listedThreads} (main=${row.mainThreads} subagent=${row.subagentThreads}) invocations=${row.invocations} work=${formatUsd(row.workCostUsd)} (${row.workBasis}) body_carry=${formatUsd(row.bodyCarryCostUsd)} (${row.bodyCarryBasis}) tax=${formatUsd(row.taxCostUsd)} (main=${formatUsd(row.mainTaxCostUsd)} subagent=${formatUsd(row.subagentTaxCostUsd)} ${row.taxBasis})`,
		)
	}

	return lines.join('\n')
}

const USAGE = [
	'Usage:',
	'  agent-ledger --version',
	'  agent-ledger sync [--rebuild] [--orca] [--json|--summary]',
	'  agent-ledger summary [--no-cache] [--json|--summary]',
	'  agent-ledger cache [--no-cache] [--json|--summary]',
	'  agent-ledger tools [--by tool|program|mcp] [--no-cache] [--json|--summary]',
	'  agent-ledger skills [--unused] [--no-cache] [--json|--summary]',
	'  agent-ledger explain break <requestId> [--no-cache] [--json|--summary]',
	'  agent-ledger doctor [--runtime] [--no-cache] [--json|--summary]',
].join('\n')

export async function runCli(
	argv: readonly string[],
	io: { stdout: (line: string) => void; stderr: (line: string) => void } = {
		stdout: (line) => process.stdout.write(`${line}\n`),
		stderr: (line) => process.stderr.write(`${line}\n`),
	},
	syncOptions?: SyncAllOptions,
): Promise<number> {
	const command = parseArgs(argv)

	switch (command.kind) {
		case 'version': {
			io.stdout(`agent-ledger ${readPluginVersion()}`)
			return 0
		}
		case 'help': {
			io.stdout(USAGE)
			return 0
		}
		case 'doctor-runtime': {
			const result = await probe()
			io.stdout(formatProbe(result, command.format))
			return result.ok ? 0 : 1
		}
		case 'doctor': {
			const synced = await loadClaudeFromCache({
				...syncOptions,
				noCache: command.noCache,
			})
			const view = buildDoctorView({
				threads: synced.threads,
				requests: synced.requests,
				additions: synced.additions,
				catalogs: synced.catalogs,
				skillInvocations: synced.skillInvocations,
				skillCatalogStats: synced.skillCatalogStats,
				costStates: synced.costStates,
				parseErrors: synced.parseErrors,
				snapshots: synced.snapshots,
			})
			io.stdout(formatDoctorView(view, command.format))
			return view.ok ? 0 : 1
		}
		case 'summary': {
			const synced = await loadClaudeFromCache({
				...syncOptions,
				noCache: command.noCache,
				includeAdditions: false,
				includeCatalogs: false,
				includePrefixMutations: false,
				includeSkillInvocations: false,
				includeCostStates: false,
				includeParseErrors: false,
			})
			const view = buildSummaryView({
				threads: synced.threads,
				requests: synced.requests,
				snapshots: synced.snapshots,
			})
			io.stdout(formatSummaryView(view, command.format))
			return 0
		}
		case 'cache': {
			const synced = await loadClaudeFromCache({
				...syncOptions,
				noCache: command.noCache,
				includeAdditions: false,
				includeCatalogs: false,
				includePrefixMutations: true,
				includeSkillInvocations: false,
				includeCostStates: false,
				includeParseErrors: false,
			})
			const view = buildCacheView({
				threads: synced.threads,
				requests: synced.requests,
				prefixMutations: synced.prefixMutations,
				snapshots: synced.snapshots,
			})
			io.stdout(formatCacheView(view, command.format))
			return 0
		}
		case 'tools': {
			const synced = await loadClaudeFromCache({
				...syncOptions,
				noCache: command.noCache,
				includeAdditions: true,
				includeCatalogs: false,
				includePrefixMutations: false,
				includeSkillInvocations: false,
				includeCostStates: false,
				includeParseErrors: false,
			})
			const view = buildToolsView({
				threads: synced.threads,
				requests: synced.requests,
				additions: synced.additions,
				snapshots: synced.snapshots,
				by: command.by,
			})
			io.stdout(formatToolsView(view, command.format))
			return 0
		}
		case 'skills': {
			const synced = await loadClaudeFromCache({
				...syncOptions,
				noCache: command.noCache,
				includeAdditions: true,
				includeCatalogs: true,
				includePrefixMutations: false,
				includeSkillInvocations: true,
				includeCostStates: false,
				includeParseErrors: false,
			})
			const view = buildSkillsView({
				threads: synced.threads,
				requests: synced.requests,
				additions: synced.additions,
				catalogs: synced.catalogs,
				invocations: synced.skillInvocations,
				snapshots: synced.snapshots,
				unusedOnly: command.unusedOnly,
			})
			io.stdout(formatSkillsView(view, command.format))
			return 0
		}
		case 'explain-break': {
			const synced = await loadClaudeFromCache({
				...syncOptions,
				noCache: command.noCache,
				includeAdditions: false,
				includeCatalogs: false,
				includePrefixMutations: true,
				includeSkillInvocations: false,
				includeCostStates: false,
				includeParseErrors: false,
			})
			const view = buildExplainBreakView({
				threads: synced.threads,
				requests: synced.requests,
				prefixMutations: synced.prefixMutations,
				snapshots: synced.snapshots,
				requestId: command.requestId,
			})
			io.stdout(formatExplainBreakView(view, command.format))
			return view.result.status === 'not_found' ? 1 : 0
		}
		case 'sync-orca': {
			const result = await syncOrca(syncOptions)
			io.stdout(formatOrcaSync(result, command.format))
			return 0
		}
		case 'sync': {
			const result = await syncAll({ ...syncOptions, rebuild: command.rebuild })
			io.stdout(formatFullSync(result, command.format))
			return 0
		}
		case 'error': {
			io.stderr(command.message)
			io.stderr(USAGE)
			return 2
		}
	}
}

function isDirectEntry(): boolean {
	const entry = process.argv[1]
	if (!entry) return false
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
	} catch {
		return false
	}
}

if (isDirectEntry()) {
	const exitCode = await runCli(process.argv.slice(2))
	process.exitCode = exitCode
}
