/**
 * Runs the collectors, then the three reports, over one range. Two runs at the same time share one
 * output folder, so their files can mix. Give each run its own `AGENT_LEDGER_PROCESS_HOME`.
 *
 * Without `--since`, the reports start at `DEFAULT_REPORT_SINCE`, passed to them explicitly. The
 * collectors start at the earlier of the `--collect-since` look-back (default 14d) and the report start.
 *
 * Relative `--since`, `--until`, and `--collect-since` values are resolved once and passed to every
 * child as ISO timestamps. Without `--until`, a run that collects ends its reports at the time the
 * collection finished. With `--no-collect` and no `--until`, no `--until` is passed, so each report
 * ends at the time its own data was collected. An explicit `--until` always wins.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { argValue, DEFAULT_REPORT_SINCE, isMainModule, parseSince } from './shared.ts'

const here = dirname(fileURLToPath(import.meta.url))

/** Collectors look back further than the reports so that sessions resumed inside the window keep their history. */
const COLLECT_SINCE = '14d'

const COLLECTORS = ['collect-claude.ts', 'collect-codex.ts', 'collect-gemini.ts', 'collect-orca.ts', 'collect-github.ts']
/** `collect-windows.ts` prints its own summary, so it runs with the reports and takes their range. */
const REPORTS = ['report-flow.ts', 'report-sessions.ts', 'collect-windows.ts']

function run(script: string, args: readonly string[], quiet: boolean): void {
	const result = spawnSync(process.execPath, [join(here, script), ...args], {
		stdio: ['ignore', quiet ? 'ignore' : 'inherit', 'inherit'],
	})
	if (result.status !== 0) {
		throw new Error(`${script} exited with ${result.status ?? result.signal}`)
	}
}

export interface RunPlan {
	/** ISO start for the collectors, or null with `--no-collect`. */
	collectSince: string | null
	/** Arguments for the three reports. Lacks `--until` when `endsAtCollection` is true or collection is skipped. */
	reportArgs: string[]
	/** True when the reports should end at the time the collection finished. */
	endsAtCollection: boolean
}

export function planRun(argv: readonly string[], nowMs: number): RunPlan {
	const toIso = (raw: string): string => new Date(parseSince(raw, nowMs)).toISOString()
	const sinceRaw = argValue(argv, '--since') ?? DEFAULT_REPORT_SINCE
	const untilRaw = argValue(argv, '--until')
	const reportArgs = ['--summary']
	reportArgs.push('--since', toIso(sinceRaw))
	if (untilRaw !== undefined) reportArgs.push('--until', toIso(untilRaw))

	if (argv.includes('--no-collect')) return { collectSince: null, reportArgs, endsAtCollection: false }
	// The collectors must reach back at least as far as the reports.
	const collectMs = parseSince(argValue(argv, '--collect-since') ?? COLLECT_SINCE, nowMs)
	return {
		collectSince: new Date(Math.min(collectMs, parseSince(sinceRaw, nowMs))).toISOString(),
		reportArgs,
		endsAtCollection: untilRaw === undefined,
	}
}

function main(argv: readonly string[]): void {
	const plan = planRun(argv, Date.now())
	if (plan.collectSince !== null) {
		for (const script of COLLECTORS) run(script, ['--since', plan.collectSince], true)
	}
	const reportArgs = plan.endsAtCollection ? [...plan.reportArgs, '--until', new Date().toISOString()] : plan.reportArgs
	for (const script of REPORTS) run(script, reportArgs, false)
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2))
