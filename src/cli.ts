#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MIN_NODE_MAJOR, probe, type ProbeCheck, type RuntimeProbe } from './runtime.ts'
import {
	syncAll,
	syncClaude,
	syncOrca,
	type FullSyncResult,
	type OrcaSyncResult,
	type SyncAllOptions,
} from './sync.ts'
import { buildDoctorView, buildSummaryView, type DoctorView, type SummaryView } from './views.ts'

export type CliOutputFormat = 'text' | 'json' | 'summary'

export type CliCommand =
	| { readonly kind: 'version' }
	| { readonly kind: 'help' }
	| { readonly kind: 'doctor-runtime'; readonly format: CliOutputFormat }
	| { readonly kind: 'doctor'; readonly format: CliOutputFormat }
	| { readonly kind: 'summary'; readonly format: CliOutputFormat }
	| { readonly kind: 'sync'; readonly format: CliOutputFormat }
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
		let format: CliOutputFormat | null = null

		for (const flag of rest) {
			if (flag === '--runtime') {
				runtime = true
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

		const resolvedFormat: CliOutputFormat = format ?? 'text'
		return runtime
			? { kind: 'doctor-runtime', format: resolvedFormat }
			: { kind: 'doctor', format: resolvedFormat }
	}

	if (command === 'summary') {
		let format: CliOutputFormat | null = null
		for (const flag of rest) {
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
		return { kind: 'summary', format: format ?? 'text' }
	}

	if (command === 'sync') {
		let orca = false
		let format: CliOutputFormat | null = null

		for (const flag of rest) {
			if (flag === '--orca') {
				orca = true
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

		const resolvedFormat: CliOutputFormat = format ?? 'text'
		return orca
			? { kind: 'sync-orca', format: resolvedFormat }
			: { kind: 'sync', format: resolvedFormat }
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
	return `$${value.toFixed(2)}`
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

	if (format === 'text' && view.parseErrors.records.length > 0) {
		lines.push('parse_error_samples:')
		for (const err of view.parseErrors.records.slice(0, 10)) {
			lines.push(`  ${sanitizeTerminalLabel(err.file)}:${err.line} (${err.errorName})`)
		}
	}

	return lines.join('\n')
}

const USAGE = [
	'Usage:',
	'  agent-ledger --version',
	'  agent-ledger sync [--orca] [--json|--summary]',
	'  agent-ledger summary [--json|--summary]',
	'  agent-ledger doctor [--runtime] [--json|--summary]',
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
			const synced = await syncClaude(syncOptions)
			const view = buildDoctorView({
				threads: synced.threads,
				requests: synced.requests,
				costStates: synced.costStates,
				parseErrors: synced.parseErrors,
				snapshots: synced.snapshots,
			})
			io.stdout(formatDoctorView(view, command.format))
			return view.ok ? 0 : 1
		}
		case 'summary': {
			const synced = await syncClaude(syncOptions)
			const view = buildSummaryView({
				threads: synced.threads,
				requests: synced.requests,
				snapshots: synced.snapshots,
			})
			io.stdout(formatSummaryView(view, command.format))
			return 0
		}
		case 'sync-orca': {
			const result = await syncOrca(syncOptions)
			io.stdout(formatOrcaSync(result, command.format))
			return 0
		}
		case 'sync': {
			const result = await syncAll(syncOptions)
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
