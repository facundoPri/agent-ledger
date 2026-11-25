#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MIN_NODE_MAJOR, probe, type ProbeCheck, type RuntimeProbe } from './runtime.ts'
import { syncOrca, type OrcaSyncResult, type SyncOrcaOptions } from './sync.ts'

export type CliOutputFormat = 'text' | 'json' | 'summary'

export type CliCommand =
	| { readonly kind: 'version' }
	| { readonly kind: 'help' }
	| { readonly kind: 'doctor-runtime'; readonly format: CliOutputFormat }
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
		let format: CliOutputFormat = 'text'

		for (const flag of rest) {
			if (flag === '--runtime') {
				runtime = true
			} else if (flag === '--json') {
				format = 'json'
			} else if (flag === '--summary') {
				format = 'summary'
			} else {
				return { kind: 'error', message: `Unknown option for doctor: ${flag}` }
			}
		}

		if (!runtime) {
			return { kind: 'error', message: 'Usage: agent-ledger doctor --runtime [--json|--summary]' }
		}

		return { kind: 'doctor-runtime', format }
	}

	if (command === 'sync') {
		let orca = false
		let format: CliOutputFormat = 'text'

		for (const flag of rest) {
			if (flag === '--orca') {
				orca = true
			} else if (flag === '--json') {
				format = 'json'
			} else if (flag === '--summary') {
				format = 'summary'
			} else {
				return { kind: 'error', message: `Unknown option for sync: ${flag}` }
			}
		}

		if (!orca) {
			return { kind: 'error', message: 'Usage: agent-ledger sync --orca [--json|--summary]' }
		}

		return { kind: 'sync-orca', format }
	}

	return { kind: 'error', message: `Unknown command: ${command}` }
}

function formatCheck(check: ProbeCheck): string {
	return check.status === 'ok' ? 'ok' : `error (${check.errorName})`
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

const USAGE = [
	'Usage:',
	'  agent-ledger --version',
	'  agent-ledger doctor --runtime [--json|--summary]',
	'  agent-ledger sync --orca [--json|--summary]',
].join('\n')

export async function runCli(
	argv: readonly string[],
	io: { stdout: (line: string) => void; stderr: (line: string) => void } = {
		stdout: (line) => process.stdout.write(`${line}\n`),
		stderr: (line) => process.stderr.write(`${line}\n`),
	},
	syncOptions?: SyncOrcaOptions,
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
		case 'sync-orca': {
			const result = await syncOrca(syncOptions)
			io.stdout(formatOrcaSync(result, command.format))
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
