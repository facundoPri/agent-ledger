#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WORKER_CLASSES, type RequestId, type SpecClause, type SpecLintResult, type TimeRange, type WorkerClass } from './domain.ts'
import { isWorkerClass, lintSpec, requiredClauses } from './engine/clauses.ts'
import { formatOrcaMailCoverage, type OrcaMailCoverage } from './engine/mail-coverage.ts'
import { resolveOrcaDir } from './adapters/orca.ts'
import { readStatuslineDoctor, statuslineFile, withStatuslineDoctor } from './adapters/claude-statusline.ts'
import { readClaudeUsageCacheDoctor, withClaudeUsageCacheDoctor } from './adapters/claude-usage-cache.ts'
import { resolveTimeRange } from './engine/range.ts'
import {
	parsePrsArgs,
	readGithubDoctorStats,
	parseSyncGithubArgs,
	runPrs,
	runSyncGithub,
	withGithubDoctor,
	type GithubCliCommand,
} from './github-cli.ts'
import { groupSessions, resolveSessionPrefix } from './engine/session-view.ts'
import { readRepoRoots } from './repo-roots.ts'
import { formatSessionsView, formatSessionView } from './session-format.ts'
import { loadOrcaMailCoverage } from './mail-coverage.ts'
import { loadAntigravityDoctor } from './antigravity-doctor.ts'
import { formatAntigravityDoctor, type AntigravityDoctor } from './engine/antigravity-doctor.ts'
import type { ToolsGroupBy } from './engine/tools.ts'
import { loadClauseTable } from './process/load.ts'
import { writeBudgetCap, writeUsageApiEnabled } from './budget-config.ts'
import { isValidCap, isValidResetDay, parseCapAmount, type BudgetCap } from './engine/budget.ts'
import { formatBudgetView, formatPlanView, loadPlanData, type PlanCliOptions } from './plan-cli.ts'
import { AUTO_PRICES_FILE_NAME, loadPriceTable } from './prices/load.ts'
import { refreshPrices } from './prices/refresh.ts'
import { formatInstallResult, installStatusline, StatuslineInstallError, uninstallStatusline } from './statusline-install.ts'
import { runStatuslineRecord } from './statusline-record.ts'
import { formatUsageApiStatus, KEYCHAIN_FOREGROUND_TIMEOUT_MS, readUsageApiState, refreshClaudeUsageApi, resetUsageApiState, USAGE_API_ENABLE_NOTE, usageApiEnabled } from './adapters/claude-usage-api.ts'
import { resolveLedgerHome } from './store.ts'
import { probe, type ProbeCheck, type RuntimeProbe } from './runtime.ts'
import { MIN_NODE_MAJOR } from './runtime-floor.ts'
import {
	loadClaudeFromCache,
	syncAll,
	syncOrca,
	type FullSyncResult,
	type OrcaSyncResult,
	type SyncAllOptions,
} from './sync.ts'
import {
	buildDoctorView,
	buildExplainBreakView,
	buildSkillsView,
	buildSessionsView,
	buildSessionView,
	buildSummaryView,
	buildToolsView,
	SKILLS_VIEW_MAX_ROWS,
	type DoctorView,
	type ExplainBreakView,
	type SkillsView,
	type SummaryView,
	type ToolsView,
} from './views.ts'
import { buildWaitingView } from './views.ts'
import { formatWaitingView, loadWaitingNow } from './waiting.ts'

export type CliOutputFormat = 'text' | 'json' | 'summary'

export type CliCommand =
	| { readonly kind: 'version' }
	| { readonly kind: 'help' }
	| { readonly kind: 'doctor-runtime'; readonly format: CliOutputFormat }
	| {
			readonly kind: 'doctor'
			readonly range: TimeRange
			readonly noCache: boolean
			readonly format: CliOutputFormat
	  }
	| {
			readonly kind: 'summary'
			/** `null`: every harness. */
			readonly harness: SummaryHarness | null
			readonly range: TimeRange
			readonly noCache: boolean
			readonly format: CliOutputFormat
	  }
	| {
			readonly kind: 'tools'
			readonly by: ToolsGroupBy
			readonly range: TimeRange
			readonly noCache: boolean
			readonly format: CliOutputFormat
	  }
	| {
			readonly kind: 'skills'
			readonly range: TimeRange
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
	| {
			readonly kind: 'spec-lint'
			readonly file: string
			readonly workerClass: WorkerClass
			readonly format: CliOutputFormat
	  }
	| { readonly kind: 'spec-clauses'; readonly workerClass: WorkerClass | null; readonly format: CliOutputFormat }
	| Exclude<GithubCliCommand, { readonly kind: 'error' }>
	| { readonly kind: 'windows'; readonly provider: 'claude' | 'codex'; readonly format: CliOutputFormat }
	| { readonly kind: 'budget'; readonly format: CliOutputFormat }
	| { readonly kind: 'budget-set'; readonly cap: BudgetCap | null }
	| { readonly kind: 'prices-refresh' }
	| { readonly kind: 'claude-usage-api'; readonly action: 'enable' | 'disable' | 'status' }
	| { readonly kind: 'statusline-record' }
	| { readonly kind: 'statusline-install'; readonly action: 'install' | 'uninstall'; readonly dryRun: boolean }
	| {
			readonly kind: 'sessions'
			readonly project: string | null
			readonly range: TimeRange
			readonly noCache: boolean
			readonly format: CliOutputFormat
	  }
	| { readonly kind: 'session'; readonly prefix: string; readonly noCache: boolean; readonly format: CliOutputFormat }
	| { readonly kind: 'waits-now'; readonly at: number; readonly format: CliOutputFormat }
	| { readonly kind: 'error'; readonly message: string }
	/** A command this release removed: one line naming its replacement, exit 2. */
	| { readonly kind: 'removed'; readonly message: string }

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

type SummaryHarness = 'claude' | 'codex'

/** `program` grouping left the CLI; the worker's tools view still answers it. */
const CLI_TOOLS_GROUP_BY: readonly ToolsGroupBy[] = ['tool', 'mcp']

const REPOS_SCREEN = 'the Repos screen in the panel'
const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
	waste: 'agent-ledger summary',
	cache: 'agent-ledger explain break <requestId>',
	work: REPOS_SCREEN,
	codex: 'agent-ledger summary --harness codex',
}

/** The removal notice for a command this release dropped, or `null` for a command that still exists. */
function removedCommand(command: string, rest: readonly string[]): string | null {
	const notice = (name: string, replacement: string) => `agent-ledger ${name} was removed; use ${replacement}`
	if (Object.hasOwn(REMOVED_COMMANDS, command)) return notice(command, REMOVED_COMMANDS[command]!)
	if (command === 'explain' && rest[0] === 'ref') return notice('explain ref', REPOS_SCREEN)
	if (command === 'skills' && rest.includes('--unused')) return notice('skills --unused', 'agent-ledger skills')
	if (command === 'tools' && rest.some((token, i) => token === '--by=program' || (token === '--by' && rest[i + 1] === 'program'))) return notice('tools --by program', 'agent-ledger tools --by tool')
	return null
}

const BUDGET_SET_USAGE = 'budget set takes an amount, for example `budget set 400` or `budget set 600M --tokens --reset-day 15`'

function parseBudgetSet(args: readonly string[]): Extract<CliCommand, { kind: 'error' | 'budget-set' }> {
	let unit: BudgetCap['unit'] = 'usd'
	let resetDay = 1
	let amount: number | null = null
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!
		if (arg === '--tokens') unit = 'tokens'
		else if (arg === '--usd') unit = 'usd'
		else if (arg === '--reset-day' || arg.startsWith('--reset-day=')) {
			const value = arg === '--reset-day' ? args[(i += 1)] : arg.slice('--reset-day='.length)
			resetDay = value !== undefined && /^\d+$/.test(value) ? Number(value) : NaN
			if (!isValidResetDay(resetDay)) return { kind: 'error', message: '--reset-day takes a day of the month from 1 to 31' }
		} else if (amount === null && !arg.startsWith('--')) amount = parseCapAmount(arg)
		else return { kind: 'error', message: BUDGET_SET_USAGE }
	}
	if (amount === null || !isValidCap(amount)) return { kind: 'error', message: BUDGET_SET_USAGE }
	return { kind: 'budget-set', cap: { unit, amount, resetDay } }
}

interface ParsedQueryFlags {
	readonly ok: true
	readonly noCache: boolean
	readonly format: CliOutputFormat
	readonly range: TimeRange
	readonly hasRangeFlags: boolean
	readonly extras: readonly string[]
}

interface ParsedQueryFlagsError {
	readonly ok: false
	readonly message: string
}

interface ParseQueryFlagsOptions {
	readonly tokens: readonly string[]
	readonly commandLabel: string
	readonly nowMs: number
	readonly extraFlags?: ReadonlySet<string>
	readonly extraValueFlags?: ReadonlySet<string>
}

function parseQueryFlags(options: ParseQueryFlagsOptions): ParsedQueryFlags | ParsedQueryFlagsError {
	const { tokens, commandLabel, nowMs, extraFlags, extraValueFlags } = options
	let noCache = false
	let format: CliOutputFormat | null = null
	let rawSince: string | null = null
	let rawUntil: string | null = null
	const extras: string[] = []

	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]!
		if (token === '--no-cache') {
			noCache = true
			continue
		}
		const parsedFormat = parseFormatFlag(token, format)
		if (parsedFormat.conflict) {
			return { ok: false, message: 'Cannot combine --json and --summary' }
		}
		if (parsedFormat.matched) {
			format = parsedFormat.format
			continue
		}
		if (token === '--since' || token.startsWith('--since=')) {
			if (rawSince !== null) {
				return { ok: false, message: 'Duplicate option: --since' }
			}
			const val = token === '--since' ? tokens[i + 1] : token.slice('--since='.length)
			if (token === '--since') i += 1
			if (val === undefined || val.length === 0) {
				return {
					ok: false,
					message: 'Missing value for --since (expected: 7d|30d|all|<ISO-8601>)',
				}
			}
			rawSince = val
			continue
		}
		if (token === '--until' || token.startsWith('--until=')) {
			if (rawUntil !== null) {
				return { ok: false, message: 'Duplicate option: --until' }
			}
			const val = token === '--until' ? tokens[i + 1] : token.slice('--until='.length)
			if (token === '--until') i += 1
			if (val === undefined || val.length === 0) {
				return {
					ok: false,
					message: 'Missing value for --until (expected ISO-8601 date or timestamp)',
				}
			}
			rawUntil = val
			continue
		}
		if (extraFlags?.has(token)) {
			extras.push(token)
			continue
		}
		if (extraValueFlags) {
			const eqIdx = token.indexOf('=')
			const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token
			if (extraValueFlags.has(flagName)) {
				if (eqIdx >= 0) {
					extras.push(token)
				} else {
					const val = tokens[i + 1]
					i += 1
					extras.push(flagName, val ?? '')
				}
				continue
			}
		}
		const suffix = commandLabel.length > 0 ? ` for ${commandLabel}` : ''
		return { ok: false, message: `Unknown option${suffix}: ${token}` }
	}

	const resolved = resolveTimeRange({ since: rawSince, until: rawUntil }, nowMs)
	if (!resolved.ok) {
		return { ok: false, message: resolved.message }
	}

	return {
		ok: true,
		noCache,
		format: format ?? 'text',
		range: resolved.range,
		hasRangeFlags: rawSince !== null || rawUntil !== null,
		extras,
	}
}

export function parseArgs(argv: readonly string[], nowMs = Date.now()): CliCommand {
	const gone = argv.length > 0 ? removedCommand(argv[0]!, argv.slice(1)) : null
	if (gone !== null) return { kind: 'removed', message: gone }
	if (argv.includes('--help') || argv.includes('-h')) {
		return { kind: 'help' }
	}

	if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
		return { kind: 'version' }
	}

	const [command, ...rest] = argv.length === 0 || argv[0]!.startsWith('-') ? ['summary', ...argv] : argv
	if (command === 'doctor') {
		const parsed = parseQueryFlags({
			tokens: rest,
			commandLabel: 'doctor',
			nowMs,
			extraFlags: new Set(['--runtime']),
		})
		if (!parsed.ok) {
			return { kind: 'error', message: parsed.message }
		}
		const runtime = parsed.extras.includes('--runtime')
		if (runtime && parsed.noCache) {
			return { kind: 'error', message: 'Cannot combine --runtime and --no-cache' }
		}
		if (runtime && parsed.hasRangeFlags) {
			return { kind: 'error', message: 'Cannot combine --runtime with --since or --until' }
		}
		return runtime
			? { kind: 'doctor-runtime', format: parsed.format }
			: { kind: 'doctor', range: parsed.range, noCache: parsed.noCache, format: parsed.format }
	}

	if (command === 'summary') {
		const parsed = parseQueryFlags({ tokens: rest, commandLabel: 'summary', nowMs, extraValueFlags: new Set(['--harness']) })
		if (!parsed.ok) {
			return { kind: 'error', message: parsed.message }
		}
		let harness: SummaryHarness | null = null
		for (let i = 0; i < parsed.extras.length; i += 1) {
			const token = parsed.extras[i]!
			const value = token === '--harness' ? parsed.extras[i + 1] : token.slice('--harness='.length)
			if (token === '--harness') i += 1
			if (harness !== null) return { kind: 'error', message: 'Duplicate option: --harness' }
			if (value !== 'claude' && value !== 'codex') return { kind: 'error', message: `Invalid value for --harness: ${value || '(missing)'} (expected: claude|codex)` }
			harness = value
		}
		return { kind: 'summary', harness, range: parsed.range, noCache: parsed.noCache, format: parsed.format }
	}

	if (command === 'windows') {
		let provider: 'claude' | 'codex' = 'claude'
		let format: CliOutputFormat | null = null
		for (let i = 0; i < rest.length; i += 1) {
			const token = rest[i]!
			const parsedFormat = parseFormatFlag(token, format)
			if (parsedFormat.conflict) return { kind: 'error', message: 'Cannot combine --json and --summary' }
			if (parsedFormat.matched) {
				format = parsedFormat.format
				continue
			}
			if (token === '--provider') {
				const value = rest[i + 1]
				if (value !== 'claude' && value !== 'codex') return { kind: 'error', message: 'windows --provider takes claude or codex' }
				provider = value
				i += 1
				continue
			}
			return { kind: 'error', message: `Unknown option for windows: ${token}` }
		}
		return { kind: 'windows', provider, format: format ?? 'text' }
	}

	if (command === 'claude-usage-api') {
		const [action, ...extra] = rest
		if ((action === 'enable' || action === 'disable' || action === 'status') && extra.length === 0) return { kind: 'claude-usage-api', action }
		return { kind: 'error', message: 'Expected: claude-usage-api enable | disable | status' }
	}

	if (command === 'prices') {
		return rest.length === 1 && rest[0] === 'refresh' ? { kind: 'prices-refresh' } : { kind: 'error', message: 'Expected: prices refresh' }
	}

	if (command === 'budget') {
		if (rest[0] === 'set' || rest[0] === 'clear') {
			if (rest[0] === 'clear') return rest.length === 1 ? { kind: 'budget-set', cap: null } : { kind: 'error', message: 'budget clear takes no arguments' }
			return parseBudgetSet(rest.slice(1))
		}
		let format: CliOutputFormat | null = null
		for (const token of rest) {
			const parsedFormat = parseFormatFlag(token, format)
			if (parsedFormat.conflict) return { kind: 'error', message: 'Cannot combine --json and --summary' }
			if (!parsedFormat.matched) return { kind: 'error', message: `Unknown option for budget: ${token}` }
			format = parsedFormat.format
		}
		return { kind: 'budget', format: format ?? 'text' }
	}

	if (command === 'statusline') {
		const [sub, ...statuslineRest] = rest
		// `record` runs inside the owner's statusline: it takes no options and ignores any it is given.
		if (sub === 'record') return { kind: 'statusline-record' }
		if (sub !== 'install' && sub !== 'uninstall') return { kind: 'error', message: 'Missing statusline subcommand (expected: statusline record | install | uninstall)' }
		const unknown = statuslineRest.find((token) => token !== '--dry-run')
		if (unknown !== undefined) return { kind: 'error', message: `Unknown option for statusline ${sub}: ${unknown}` }
		return { kind: 'statusline-install', action: sub, dryRun: statuslineRest.length > 0 }
	}

	if (command === 'tools') {
		const parsed = parseQueryFlags({
			tokens: rest,
			commandLabel: 'tools',
			nowMs,
			extraValueFlags: new Set(['--by']),
		})
		if (!parsed.ok) {
			return { kind: 'error', message: parsed.message }
		}
		let by: ToolsGroupBy = 'tool'
		for (let i = 0; i < parsed.extras.length; i += 1) {
			const token = parsed.extras[i]!
			const rawBy = token === '--by' ? parsed.extras[i + 1] : token.slice('--by='.length)
			if (token === '--by') i += 1
			const matchedBy = CLI_TOOLS_GROUP_BY.find((value) => value === rawBy)
			if (matchedBy === undefined) {
				return {
					kind: 'error',
					message: `Invalid value for --by: ${rawBy || '(missing)'} (expected: ${CLI_TOOLS_GROUP_BY.join('|')})`,
				}
			}
			by = matchedBy
		}
		return {
			kind: 'tools',
			by,
			range: parsed.range,
			noCache: parsed.noCache,
			format: parsed.format,
		}
	}

	if (command === 'skills') {
		const parsed = parseQueryFlags({ tokens: rest, commandLabel: 'skills', nowMs })
		if (!parsed.ok) {
			return { kind: 'error', message: parsed.message }
		}
		return {
			kind: 'skills',
			range: parsed.range,
			noCache: parsed.noCache,
			format: parsed.format,
		}
	}

	if (command === 'explain') {
		const flagTokens: string[] = []
		const positionals: string[] = []
		for (let i = 0; i < rest.length; i += 1) {
			const token = rest[i]!
			if (token === '--since' || token === '--until') {
				flagTokens.push(token)
				if (i + 1 < rest.length) {
					flagTokens.push(rest[i + 1]!)
					i += 1
				}
				continue
			}
			if (token.startsWith('-')) {
				flagTokens.push(token)
				continue
			}
			positionals.push(token)
		}

		if (positionals.length === 0) {
			return {
				kind: 'error',
				message: 'Missing explain target (expected: explain break <requestId>)',
			}
		}
		const [target, id, ...extra] = positionals
		if (target === 'break') {
			const parsed = parseQueryFlags({ tokens: flagTokens, commandLabel: 'explain', nowMs })
			if (!parsed.ok) {
				return { kind: 'error', message: parsed.message }
			}
			if (parsed.hasRangeFlags) {
				return { kind: 'error', message: 'Cannot combine explain break with --since or --until' }
			}
			if (!id || id.length === 0) {
				return { kind: 'error', message: 'Missing requestId for explain break' }
			}
			if (extra.length > 0) {
				return { kind: 'error', message: `Unexpected extra argument for explain break: ${extra[0]}` }
			}
			return {
				kind: 'explain-break',
				requestId: id as RequestId,
				noCache: parsed.noCache,
				format: parsed.format,
			}
		}
		return { kind: 'error', message: `Unsupported explain target: ${target}` }
	}

	if (command === 'sessions') {
		const parsed = parseQueryFlags({ tokens: rest, commandLabel: 'sessions', nowMs, extraValueFlags: new Set(['--project']) })
		if (!parsed.ok) return { kind: 'error', message: parsed.message }
		let project: string | null = null
		for (let i = 0; i < parsed.extras.length; i += 1) {
			const token = parsed.extras[i]!
			const value = token === '--project' ? parsed.extras[i + 1] : token.slice('--project='.length)
			if (token === '--project') i += 1
			if (value === undefined || value.length === 0) return { kind: 'error', message: 'Missing value for --project' }
			if (project !== null) return { kind: 'error', message: 'Duplicate option: --project' }
			project = value
		}
		return { kind: 'sessions', project, range: parsed.range, noCache: parsed.noCache, format: parsed.format }
	}

	if (command === 'session') {
		let noCache = false
		let format: CliOutputFormat | null = null
		const positionals: string[] = []
		for (const token of rest) {
			if (token === '--no-cache') {
				noCache = true
				continue
			}
			const parsed = parseFormatFlag(token, format)
			if (parsed.conflict) return { kind: 'error', message: 'Cannot combine --json and --summary' }
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			if (token.startsWith('-')) return { kind: 'error', message: `Unknown option for session: ${token}` }
			positionals.push(token)
		}
		if (format === 'summary') return { kind: 'error', message: 'session does not support --summary' }
		if (positionals.length === 0) return { kind: 'error', message: 'Missing session id prefix' }
		if (positionals.length > 1) return { kind: 'error', message: `Unexpected extra argument for session: ${positionals[1]}` }
		return { kind: 'session', prefix: positionals[0]!, noCache, format: format ?? 'text' }
	}

	if (command === 'sync' && rest.includes('--github')) {
		return parseSyncGithubArgs(rest, nowMs)
	}

	if (command === 'prs') {
		return parsePrsArgs(rest, nowMs)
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

	if (command === 'waits') {
		let now = false
		let rawAt: string | null = null
		let format: CliOutputFormat | null = null
		for (let i = 0; i < rest.length; i += 1) {
			const token = rest[i]!
			if (token === '--now') {
				now = true
				continue
			}
			if (token === '--at' || token.startsWith('--at=')) {
				if (rawAt !== null) return { kind: 'error', message: 'Duplicate option: --at' }
				const value = token === '--at' ? rest[i + 1] : token.slice('--at='.length)
				if (token === '--at') i += 1
				if (value === undefined || value.length === 0) {
					return { kind: 'error', message: 'Missing value for --at (expected ISO-8601 timestamp)' }
				}
				rawAt = value
				continue
			}
			const parsed = parseFormatFlag(token, format)
			if (parsed.conflict) return { kind: 'error', message: 'Cannot combine --json and --summary' }
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			return { kind: 'error', message: `Unknown option for waits: ${token}` }
		}
		if (!now && rawAt === null) return { kind: 'error', message: 'waits needs --now (the history mode is not available yet)' }
		let at = nowMs
		if (rawAt !== null) {
			at = Date.parse(rawAt)
			if (!Number.isFinite(at)) return { kind: 'error', message: `Invalid value for --at: ${rawAt} (expected ISO-8601 timestamp)` }
		}
		return { kind: 'waits-now', at, format: format ?? 'text' }
	}

	if (command === 'spec') {
		const [sub, ...specRest] = rest
		if (sub !== 'lint' && sub !== 'clauses') {
			return { kind: 'error', message: 'Missing spec subcommand (expected: spec lint <file> | spec clauses)' }
		}
		let workerClass: WorkerClass | null = null
		let format: CliOutputFormat | null = null
		const positionals: string[] = []
		for (let i = 0; i < specRest.length; i += 1) {
			const token = specRest[i]!
			if (token === '--class' || token.startsWith('--class=')) {
				if (workerClass !== null) return { kind: 'error', message: 'Duplicate option: --class' }
				const value = token === '--class' ? specRest[i + 1] : token.slice('--class='.length)
				if (token === '--class') i += 1
				if (value === undefined || !isWorkerClass(value)) {
					return {
						kind: 'error',
						message: `Invalid value for --class: ${value || '(missing)'} (expected: ${WORKER_CLASSES.join('|')})`,
					}
				}
				workerClass = value
				continue
			}
			const parsed = parseFormatFlag(token, format)
			if (parsed.conflict) return { kind: 'error', message: 'Cannot combine --json and --summary' }
			if (parsed.matched) {
				format = parsed.format
				continue
			}
			if (token.startsWith('-')) return { kind: 'error', message: `Unknown option for spec ${sub}: ${token}` }
			positionals.push(token)
		}
		const resolvedFormat: CliOutputFormat = format ?? 'text'
		if (sub === 'clauses') {
			if (positionals.length > 0) {
				return { kind: 'error', message: `Unexpected argument for spec clauses: ${positionals[0]}` }
			}
			return { kind: 'spec-clauses', workerClass, format: resolvedFormat }
		}
		if (positionals.length === 0) return { kind: 'error', message: 'Missing spec file for spec lint' }
		if (positionals.length > 1) {
			return { kind: 'error', message: `Unexpected extra argument for spec lint: ${positionals[1]}` }
		}
		return { kind: 'spec-lint', file: positionals[0]!, workerClass: workerClass ?? 'implementation', format: resolvedFormat }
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
		`item_events: ${result.mail.itemEvents}`,
		`messages: ${result.mail.messages}`,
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
		`orca_item_events: ${result.orca.mail.itemEvents}`,
		`orca_messages: ${result.orca.mail.messages}`,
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

function formatDoctorWithOrcaMail(
	view: DoctorView,
	orcaMail: OrcaMailCoverage,
	format: CliOutputFormat,
	antigravity: AntigravityDoctor | null,
): string {
	if (format === 'json') {
		return JSON.stringify({ ...view, orcaMail, antigravity }, null, 2)
	}
	return [
		formatDoctorView(view, format),
		...formatOrcaMailCoverage(orcaMail),
		...(antigravity === null ? [] : formatAntigravityDoctor(antigravity)),
	].join('\n')
}

export function formatDoctorView(view: DoctorView, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(view, null, 2)
	}

	const c = view.coverage
	const p = view.priceCheck
	const cl = view.ledgerClosure
	const boundedScope = view.range !== undefined && view.range.kind !== 'all'
	const fullLedgerTag = boundedScope ? ' [full ledger]' : ''
	const snapshotsUsed =
		view.priceSnapshotIdsUsed.length > 0 ? view.priceSnapshotIdsUsed.join(',') : 'none'
	const checkSnapshotsUsed =
		p.priceSnapshotIdsUsed.length > 0 ? p.priceSnapshotIdsUsed.join(',') : 'none'
	const lines = [
		`status: ${view.ok ? 'ok' : 'error'}`,
		...(boundedScope ? [`range: ${view.range!.label}`] : []),
		`price_snapshot_used: ${snapshotsUsed}`,
		`price_check_snapshots_used: ${checkSnapshotsUsed}`,
		`latest_price_snapshot: ${view.latestAvailableSnapshotId ?? 'none'}`,
		...view.priceWarnings.map((warning) => `price_warning: ${sanitizeTerminalLabel(warning.message)}`),
		`counts_basis: ${c.countsBasis}`,
		`threads: ${c.threads} (main=${c.mainThreads} subagent=${c.subagentThreads} workflow=${c.workflowThreads})`,
		`unlinked_subagents: ${c.unlinkedSubagents}`,
		`requests: ${c.requests} (claude_family=${c.claudeFamilyRequests} non_claude=${c.nonClaudeRequests})`,
		`replays: ${c.replays}`,
		`partial_usage_requests: ${c.partialUsageRequests}`,
		`priced_requests: ${c.pricedRequests}`,
		`unpriced_requests: ${c.unpricedRequests}`,
		`derived_price_requests: ${c.derivedPriceRequests}`,
		`parse_errors: ${view.parseErrors.count}${fullLedgerTag}`,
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
		`skill_catalogs: distinct=${sk.distinctCatalogs} listings=${sk.listingsSeen} compared=${sk.comparedListings} parsed=${sk.parsedEntries} expected=${sk.expectedNames} compared_entries=${sk.comparedEntries} mismatches=${sk.mismatchedListings} entries_mismatched=${sk.mismatchedEntries} match=${matchLabel} (${sk.basis})${fullLedgerTag}`,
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

	const tl = view.timeline
	lines.push(
		`timeline_wakes: ${tl.wakes} unknown=${tl.unknownWakes} (${formatPct(tl.unknownWakeShare)}) human=${tl.wakesBySource.human} dispatch=${tl.wakesBySource.dispatch} orca_message=${tl.wakesBySource.orca_message} task_notification=${tl.wakesBySource.task_notification} scheduled=${tl.wakesBySource.scheduled} system=${tl.wakesBySource.system} (${tl.basis})`,
	)
	lines.push(
		`timeline_spans: ${tl.toolSpans} torn=${tl.tornSpans} out_of_order_timestamps=${tl.outOfOrderTimestamps}${fullLedgerTag}`,
	)

	if (format === 'text' && view.parseErrors.records.length > 0) {
		lines.push(`parse_error_samples${fullLedgerTag}:`)
		for (const err of view.parseErrors.records.slice(0, 10)) {
			lines.push(`  ${sanitizeTerminalLabel(err.file)}:${err.line} (${err.errorName})`)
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

/** What `skills` shows: catalogs and invocations, counts only. Costs of skills left the CLI with the Waste screen. */
function skillCounts(view: SkillsView) {
	const t = view.totals
	return {
		view: 'skills' as const,
		range: view.range,
		countsBasis: t.countsBasis,
		totals: {
			distinctCatalogs: t.distinctCatalogs,
			threadsWithCatalog: t.threadsWithCatalog,
			skills: t.totalSkills,
			listed: t.listedSkills,
			invoked: t.invokedSkills,
			unused: t.unusedSkills,
			invocations: t.invocations,
		},
		totalRows: view.totalRows,
		rows: [...view.rows]
			.sort((a, b) => b.invocations - a.invocations || b.listedThreads - a.listedThreads || a.name.localeCompare(b.name))
			.slice(0, SKILLS_VIEW_MAX_ROWS)
			.map((row) => ({ name: row.name, listedThreads: row.listedThreads, mainThreads: row.mainThreads, subagentThreads: row.subagentThreads, invokedThreads: row.invokedThreads, invocations: row.invocations })),
	}
}

export function formatSkillsView(view: SkillsView, format: CliOutputFormat): string {
	const counts = skillCounts(view)
	if (format === 'json') return JSON.stringify(counts, null, 2)
	const t = counts.totals
	const lines = [
		`counts_basis: ${counts.countsBasis}`,
		`distinct_catalogs: ${t.distinctCatalogs}`,
		`threads_with_catalog: ${t.threadsWithCatalog}`,
		`skills: total=${t.skills} listed=${t.listed} invoked=${t.invoked} unused=${t.unused} invocations=${t.invocations}`,
	]
	if (format === 'summary') return lines.join('\n')
	if (counts.totalRows > counts.rows.length) lines.push(`showing: ${counts.rows.length} of ${counts.totalRows} skills (most invoked first)`)
	lines.push('skills_rows:')
	for (const row of counts.rows) {
		lines.push(`  ${sanitizeTerminalLabel(row.name)}: threads=${row.listedThreads} (main=${row.mainThreads} subagent=${row.subagentThreads}) invoked_threads=${row.invokedThreads} invocations=${row.invocations}`)
	}
	return lines.join('\n')
}

export function formatSpecLint(result: SpecLintResult, format: CliOutputFormat): string {
	if (format === 'json') {
		return JSON.stringify(result, null, 2)
	}
	const list = (ids: readonly string[]) => (ids.length > 0 ? ids.join(',') : 'none')
	return [
		`status: ${result.missing.length === 0 ? 'ok' : 'missing'}`,
		`class: ${result.workerClass}`,
		`present: ${result.present.length}/${result.required.length}`,
		`missing: ${list(result.missing)}`,
		`extra: ${list(result.extra)}`,
	].join('\n')
}

export function formatSpecClauses(table: readonly SpecClause[], workerClass: WorkerClass | null, format: CliOutputFormat): string {
	const clauses = workerClass === null ? table : requiredClauses(table, workerClass)
	if (format === 'json') {
		return JSON.stringify({ workerClass, clauses }, null, 2)
	}
	return clauses.map((clause) => `${clause.id}: ${clause.why}`).join('\n')
}

const USAGE = [
	'Usage:',
	'  agent-ledger [summary] [--harness claude|codex] [--since 7d|30d|all|<ISO>] [--until <ISO>] [--no-cache] [--json|--summary]',
	'  agent-ledger --version',
	'  agent-ledger sync [--rebuild|--orca] [--json|--summary]',
	'  agent-ledger sync --github [--repo owner/name] [--since 7d|30d|all|<ISO>] [--json|--summary]',
	'  agent-ledger prs [--repo owner/name] [--since 7d|30d|all|<ISO>] [--until <ISO>] [--json|--summary]',
	'  agent-ledger windows [--provider claude|codex] [--json|--summary]',
	'  agent-ledger budget [--json|--summary]',
	'  agent-ledger budget set <usd> | budget set <amount> [--tokens] [--reset-day <1-31>] | budget clear',
	'    amount takes K, M or B: `budget set 600M --tokens --reset-day 15`',
	'  agent-ledger prices refresh',
	'  agent-ledger claude-usage-api enable | disable | status',
	'  agent-ledger statusline install [--dry-run] | statusline uninstall [--dry-run]',
	'  agent-ledger statusline record   (reads the Claude Code statusline JSON on stdin; the installed statusline runs it)',
	'  agent-ledger tools [--by tool|mcp] [--since 7d|30d|all|<ISO>] [--until <ISO>] [--no-cache] [--json|--summary]',
	'  agent-ledger skills [--since 7d|30d|all|<ISO>] [--until <ISO>] [--no-cache] [--json|--summary]',
	'  agent-ledger explain break <requestId> [--no-cache] [--json|--summary]',
	'  agent-ledger sessions [--project <name>] [--since 7d|30d|all|<ISO>] [--until <ISO>] [--no-cache] [--json|--summary]',
	'  agent-ledger session <id-prefix> [--no-cache] [--json]',
	'  agent-ledger spec lint <file> [--class implementation|arena|retro] [--json|--summary]',
	'  agent-ledger spec clauses [--class implementation|arena|retro] [--json|--summary]',
	'  agent-ledger waits --now [--at <ISO>] [--json|--summary]',
	'  agent-ledger doctor --runtime [--json|--summary]',
	'  agent-ledger doctor [--no-cache] [--since 7d|30d|all|<ISO>] [--until <ISO>] [--json|--summary]',
].join('\n')

export interface RunCliOptions extends SyncAllOptions, PlanCliOptions {
	readonly nowMs?: number
}

export async function runCli(
	argv: readonly string[],
	io: { stdout: (line: string) => void; stderr: (line: string) => void } = {
		stdout: (line) => process.stdout.write(`${line}\n`),
		stderr: (line) => process.stderr.write(`${line}\n`),
	},
	syncOptions?: RunCliOptions,
): Promise<number> {
	const nowMs = syncOptions?.nowMs ?? Date.now()
	const command = parseArgs(argv, nowMs)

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
				includeTimeline: true,
				includeParseErrors: true,
				includeEvidence: false,
				includeDispatches: false,
			})
			const view = buildDoctorView({
				threads: synced.threads,
				requests: synced.requests,
				additions: synced.additions,
				catalogs: synced.catalogs,
				skillInvocations: synced.skillInvocations,
				skillCatalogStats: synced.skillCatalogStats,
				costStates: synced.costStates,
				timeline: synced.timeline,
				parseErrors: synced.parseErrors,
				snapshots: synced.snapshots,
				priceWarnings: loadPriceTable({ pricesDir: syncOptions?.pricesDir }).warnings,
				range: command.range,
				nowMs,
			})
			const orcaMail = await loadOrcaMailCoverage(syncOptions)
			const antigravity = command.noCache ? null : loadAntigravityDoctor(syncOptions ?? {}, command.range)
			io.stdout(
				withClaudeUsageCacheDoctor(
					withStatuslineDoctor(
						withGithubDoctor(
							formatDoctorWithOrcaMail(view, orcaMail, command.format, antigravity),
							command.format,
							readGithubDoctorStats(syncOptions),
						),
						command.format,
						readStatuslineDoctor(resolveLedgerHome(syncOptions), nowMs),
					),
					command.format,
					readClaudeUsageCacheDoctor(syncOptions, nowMs),
				),
			)
			return view.ok ? 0 : 1
		}
		case 'summary': {
			const synced = await loadClaudeFromCache({
				...syncOptions,
				noCache: command.noCache,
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
			const harness = command.harness
			const threads = harness === null ? synced.threads : synced.threads.filter((thread) => thread.provider === harness)
			const kept = new Set(threads.map((thread) => thread.id))
			const view = buildSummaryView({
				threads,
				requests: harness === null ? synced.requests : synced.requests.filter((request) => kept.has(request.thread)),
				snapshots: synced.snapshots,
				range: command.range,
			})
			io.stdout(formatSummaryView(view, command.format))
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
				includeEvidence: false,
				includeDispatches: false,
			})
			const view = buildToolsView({
				threads: synced.threads,
				requests: synced.requests,
				additions: synced.additions,
				snapshots: synced.snapshots,
				by: command.by,
				range: command.range,
				nowMs,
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
				includeEvidence: false,
				includeDispatches: false,
			})
			const view = buildSkillsView({
				threads: synced.threads,
				requests: synced.requests,
				additions: synced.additions,
				catalogs: synced.catalogs,
				invocations: synced.skillInvocations,
				snapshots: synced.snapshots,
				unusedOnly: false,
				range: command.range,
				nowMs,
				maxRows: Number.POSITIVE_INFINITY,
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
				includeEvidence: false,
				includeDispatches: false,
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
		case 'spec-lint': {
			let text: string
			try {
				text = readFileSync(command.file, 'utf8')
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
				io.stderr(`Cannot read spec file (${code})`)
				return 2
			}
			const result = lintSpec(text, loadClauseTable(), command.workerClass)
			io.stdout(formatSpecLint(result, command.format))
			return result.missing.length === 0 ? 0 : 1
		}
		case 'spec-clauses': {
			io.stdout(formatSpecClauses(loadClauseTable(), command.workerClass, command.format))
			return 0
		}
		case 'sync-github':
			return await runSyncGithub(command, syncOptions, io)
		case 'prs':
			return await runPrs(command, syncOptions, io)
		case 'windows': {
			const data = await loadPlanData(syncOptions, nowMs)
			io.stdout(
				formatPlanView(
					command.provider === 'claude' ? data.claude : data.codex,
					command.provider,
					command.format,
					command.provider === 'claude' ? data.windowsSource.claude : undefined,
				),
			)
			return 0
		}
		case 'budget': {
			const data = await loadPlanData(syncOptions, nowMs)
			if (data.errors.cap !== null) {
				io.stderr(data.errors.cap)
				return 1
			}
			io.stdout(formatBudgetView(data.budget, command.format))
			return 0
		}
		case 'statusline-record':
			return await runStatuslineRecord(syncOptions)
		case 'statusline-install': {
			try {
				const result = command.action === 'install' ? installStatusline({ dryRun: command.dryRun }) : uninstallStatusline({ dryRun: command.dryRun })
				io.stdout(formatInstallResult(result, command.action, command.dryRun, statuslineFile(resolveLedgerHome(syncOptions))))
				return 0
			} catch (error) {
				if (!(error instanceof StatuslineInstallError)) throw error
				io.stderr(error.message)
				return 1
			}
		}
		case 'prices-refresh': {
			const result = await refreshPrices({ force: true, path: join(resolveLedgerHome(syncOptions), AUTO_PRICES_FILE_NAME) })
			if (result.kind === 'failed') {
				io.stderr(`price refresh failed (${result.code}): prices stay as they were`)
				return 1
			}
			const models = result.kind === 'checked' ? result.models : []
			io.stdout(models.length === 0 ? 'prices: no changes' : `prices: ${models.length} new or changed (${models.slice(0, 10).join(', ')}${models.length > 10 ? ', ...' : ''})`)
			return 0
		}
		case 'claude-usage-api': {
			const home = resolveLedgerHome(syncOptions)
			try {
				if (command.action === 'status') {
					io.stdout(formatUsageApiStatus(usageApiEnabled(home), readUsageApiState(home), Date.now()))
					return 0
				}
				if (command.action === 'disable') {
					await writeUsageApiEnabled(home, false)
					await resetUsageApiState(home)
					io.stdout('claude usage api: off. Claude windows come from the statusline and Claude Code\'s cached usage only.')
					return 0
				}
				await resetUsageApiState(home)
				io.stdout(USAGE_API_ENABLE_NOTE)
				// The first request runs here, in the foreground and before the config says on, so a Keychain dialog meets a
				// person who can answer it and no background tick takes it first.
				const first = await refreshClaudeUsageApi({ ledgerHome: home, keychainTimeoutMs: KEYCHAIN_FOREGROUND_TIMEOUT_MS, enabling: true })
				await writeUsageApiEnabled(home, true)
				io.stdout(first.kind === 'recorded' ? 'first reading: ok' : `first reading: ${first.kind === 'failed' || first.kind === 'stopped' ? first.code : first.kind} (see agent-ledger claude-usage-api status)`)
				return 0
			} catch (error) {
				io.stderr(error instanceof Error ? error.message : String(error))
				return 1
			}
		}
		case 'budget-set': {
			await writeBudgetCap(resolveLedgerHome(syncOptions), command.cap)
			const cap = command.cap
			io.stdout(cap === null ? 'budget: cap cleared' : `budget: cap set to ${cap.amount} ${cap.unit === 'usd' ? 'USD' : 'tokens'}, the period resets on day ${cap.resetDay} of the month`)
			return 0
		}
		case 'sessions': {
			const synced = await loadClaudeFromCache({ ...syncOptions, noCache: command.noCache, includeTimeline: true })
			const view = buildSessionsView({
				sessions: groupSessions(synced),
				snapshots: synced.snapshots,
				roots: readRepoRoots(resolveOrcaDir(syncOptions)),
				range: command.range,
				project: command.project,
			})
			io.stdout(formatSessionsView(view, command.format))
			return 0
		}
		case 'session': {
			const synced = await loadClaudeFromCache({ ...syncOptions, noCache: command.noCache, includeTimeline: true })
			const sessions = groupSessions(synced)
			const match = resolveSessionPrefix(
				sessions.map((session) => session.sessionId),
				command.prefix,
			)
			if (match.kind === 'many') {
				io.stderr(`Ambiguous session prefix: ${match.count} sessions match`)
				return 2
			}
			if (match.kind === 'none') {
				io.stderr('No session matches the prefix')
				return 1
			}
			const facts = sessions.find((session) => session.sessionId === match.sessionId)!
			const view = buildSessionView({ facts, snapshots: synced.snapshots, roots: readRepoRoots(resolveOrcaDir(syncOptions)) })
			io.stdout(formatSessionView(view, command.format === 'json' ? 'json' : 'text'))
			return 0
		}
		case 'waits-now': {
			// Sync first so item events and messages reach the journal, then read the cache.
			await syncAll(syncOptions)
			const waiting = await loadWaitingNow(syncOptions, command.at)
			io.stdout(formatWaitingView(buildWaitingView({ waiting, generatedAt: nowMs }), command.format))
			return 0
		}
		case 'error': {
			io.stderr(command.message)
			io.stderr(USAGE)
			return 2
		}
		case 'removed': {
			io.stderr(command.message)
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
