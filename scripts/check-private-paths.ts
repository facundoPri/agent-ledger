/**
 * Privacy barrier: fail when a change adds or modifies a file under a private folder.
 *
 *   node scripts/check-private-paths.ts                  staged files (the pre-commit hook)
 *   node scripts/check-private-paths.ts <base>...<head>  files in a diff range (CI)
 *
 * A local hook can be skipped with `--no-verify`, so CI runs the same script on the PR diff.
 */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const PRIVATE_PREFIXES = ['local/', 'fixtures/private/', '.scratch/', '.orca/'] as const

export function privatePathsIn(paths: readonly string[]): string[] {
	return paths.filter((path) => PRIVATE_PREFIXES.some((prefix) => path.startsWith(prefix)))
}

function changedFiles(range: string | undefined): string[] {
	const args = range ? ['diff', '--name-only', '-z', '--diff-filter=ACMR', range] : ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR']
	return execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean)
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const offenders = privatePathsIn(changedFiles(process.argv[2]))
	if (offenders.length > 0) {
		console.error(`Private paths must not be committed (${PRIVATE_PREFIXES.join(', ')}):`)
		for (const path of offenders) console.error(`  ${path}`)
		process.exit(1)
	}
}
