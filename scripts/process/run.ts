/**
 * Runs the collectors, then the three reports, over one range. Two runs at the same time share one
 * output folder, so their files can mix. Give each run its own `AGENT_LEDGER_PROCESS_HOME`.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { argValue, parseSince } from './shared.ts'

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

function main(argv: readonly string[]): void {
	const since = argValue(argv, '--since')
	// One upper bound for all three reports, so they count the same requests.
	const until = argValue(argv, '--until') ?? new Date().toISOString()
	const reportArgs = ['--summary', '--until', until]
	if (since !== undefined) reportArgs.push('--since', since)

	if (!argv.includes('--no-collect')) {
		let collectSince = argValue(argv, '--collect-since') ?? COLLECT_SINCE
		// The collectors must reach back at least as far as the reports.
		if (since !== undefined && parseSince(since) < parseSince(collectSince)) collectSince = since
		for (const script of COLLECTORS) run(script, ['--since', collectSince], true)
	}
	for (const script of REPORTS) run(script, reportArgs, false)
}

main(process.argv.slice(2))
