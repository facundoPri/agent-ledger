/**
 * Pack what a user needs to install the plugin and run the CLI.
 *
 *   node scripts/pack-release.ts [outDir]   writes <outDir>/agent-ledger-<version>.tgz (default: dist)
 *
 * The file list comes from `git ls-files`, so ignored folders such as `src/.orca/` never enter the archive.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRIVATE_PREFIXES } from './check-private-paths.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const REQUIRED_FILES = ['src/orca-plugin.json', 'src/plugin/app/index.html', 'src/cli.ts', 'package.json', 'LICENSE', 'README.md'] as const
const FORBIDDEN_PREFIXES = ['test/', 'docs/', '.agents/', 'web/', ...PRIVATE_PREFIXES, 'src/.orca/'] as const

export function isPackaged(path: string): boolean {
	if (path === 'package.json' || path === 'LICENSE' || path === 'README.md') return true
	return path.startsWith('src/') && !/\.test\.ts$/.test(path)
}

/** Problems in a list of archive entries (paths relative to the archive's top folder). Empty when it is sound. */
export function archiveProblems(entries: readonly string[]): string[] {
	const problems = REQUIRED_FILES.filter((file) => !entries.includes(file)).map((file) => `missing ${file}`)
	for (const entry of entries) {
		if (FORBIDDEN_PREFIXES.some((prefix) => entry.startsWith(prefix)) || /\.test\.ts$/.test(entry)) problems.push(`must not be packed: ${entry}`)
	}
	return problems
}

export function listArchive(archive: string): string[] {
	const names = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n').filter(Boolean)
	return names.map((name) => name.split('/').slice(1).join('/')).filter((name) => name !== '' && !name.endsWith('/'))
}

export function packRelease(outDir: string): { archive: string; entries: string[] } {
	const version = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version
	const top = `agent-ledger-${version}`
	const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean).filter(isPackaged)
	const staging = mkdtempSync(join(tmpdir(), 'agent-ledger-pack-'))
	try {
		for (const file of files) {
			mkdirSync(dirname(join(staging, top, file)), { recursive: true })
			cpSync(join(ROOT, file), join(staging, top, file))
		}
		mkdirSync(outDir, { recursive: true })
		const archive = resolve(outDir, `${top}.tgz`)
		execFileSync('tar', ['-czf', archive, '-C', staging, top])
		const entries = listArchive(archive)
		const problems = archiveProblems(entries)
		if (problems.length > 0) throw new Error(`Bad archive ${archive}:\n  ${problems.join('\n  ')}`)
		return { archive, entries }
	} finally {
		rmSync(staging, { recursive: true, force: true })
	}
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { archive, entries } = packRelease(resolve(process.argv[2] ?? join(ROOT, 'dist')))
	console.log(entries.join('\n'))
	console.log(`\n${archive}: ${entries.length} files`)
}
