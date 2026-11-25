import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { argValue } from './shared.ts'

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
	const reportArgs = ['--summary']
	for (const flag of ['--since', '--until']) {
		const value = argValue(argv, flag)
		if (value !== undefined) reportArgs.push(flag, value)
	}

	if (!argv.includes('--no-collect')) {
		const collectSince = argValue(argv, '--collect-since') ?? COLLECT_SINCE
		for (const script of COLLECTORS) run(script, ['--since', collectSince], true)
	}
	for (const script of REPORTS) run(script, reportArgs, false)
}

main(process.argv.slice(2))
