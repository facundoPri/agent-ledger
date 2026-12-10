/**
 * Privacy barrier: fail when a change adds a file under a private folder, or adds a line that carries
 * personal data (this machine's home path or user name, the committer's email) or a credential.
 *
 *   node scripts/check-private-paths.ts                  staged changes (the pre-commit hook)
 *   node scripts/check-private-paths.ts <base>...<head>  changes in a diff range (CI)
 *
 * A local hook can be skipped with `--no-verify`, so CI runs the same script on the PR diff.
 * Only added lines are read, so history is not judged again on every commit.
 */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'

export const PRIVATE_PREFIXES = ['local/', 'fixtures/private/', '.scratch/', '.orca/'] as const

export function privatePathsIn(paths: readonly string[]): string[] {
	return paths.filter((path) => PRIVATE_PREFIXES.some((prefix) => path.startsWith(prefix)))
}

/** Credentials and private links that must never be committed, whoever commits them. */
const SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
	{ name: 'Anthropic key or OAuth token', pattern: /sk-ant-[a-z]+\d{2}-[A-Za-z0-9_-]{60,}/ },
	{ name: 'OpenAI key', pattern: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|[A-Za-z0-9]{48})/ },
	{ name: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/ },
	{ name: 'Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
	{ name: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
	{ name: 'private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
	{ name: 'Linear link', pattern: /linear\.app\/[A-Za-z0-9-]+\/(?:issue|project|document)\// },
]

export type Identity = { home: string; user: string; email: string }

export type AddedLine = { path: string; line: string }

/** The identity of whoever runs the check: their home folder, login name and git email. Empty parts never match. */
export function localIdentity(): Identity {
	let email = ''
	try {
		email = execFileSync('git', ['config', 'user.email'], { encoding: 'utf8' }).trim()
	} catch {}
	return { home: homedir(), user: userInfo().username, email }
}

/** Why an added line must not be committed, or null when it is fine. */
export function privateContentIn(line: string, identity: Identity): string | null {
	for (const { name, pattern } of SECRET_PATTERNS) if (pattern.test(line)) return name
	if (identity.home.length > 1 && new RegExp(`${escape(identity.home)}(?![\\w.-])`).test(line)) return 'your home folder path'
	if (identity.user !== '' && new RegExp(`/(?:Users|home)/${escape(identity.user)}(?![\\w.-])`).test(line)) return 'your user name in a path'
	if (identity.email.includes('@') && line.toLowerCase().includes(identity.email.toLowerCase())) return 'your git email'
	return null
}

function escape(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Added lines of a unified diff with no context lines (`git diff -U0`), with the file each belongs to. */
export function addedLines(patch: string): AddedLine[] {
	const lines: AddedLine[] = []
	let path = ''
	let inHeader = false
	for (const raw of patch.split('\n')) {
		if (raw.startsWith('diff --git ')) {
			inHeader = true
			continue
		}
		if (inHeader) {
			if (raw.startsWith('+++ ')) path = raw.slice(4).replace(/^b\//, '')
			if (raw.startsWith('@@')) inHeader = false
			continue
		}
		if (raw.startsWith('+')) lines.push({ path, line: raw.slice(1) })
	}
	return lines
}

function git(args: string[]): string {
	return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 30 })
}

function diffArgs(range: string | undefined): string[] {
	return range ? [range] : ['--cached']
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const range = process.argv[2]
	const files = git(['diff', '--name-only', '-z', '--diff-filter=ACMR', ...diffArgs(range)]).split('\0').filter(Boolean)
	let failed = false
	const offenders = privatePathsIn(files)
	if (offenders.length > 0) {
		failed = true
		console.error(`Private paths must not be committed (${PRIVATE_PREFIXES.join(', ')}):`)
		for (const path of offenders) console.error(`  ${path}`)
	}
	const identity = localIdentity()
	const patch = git(['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=ACMR', ...diffArgs(range)])
	const leaks = addedLines(patch).flatMap(({ path, line }) => {
		const why = privateContentIn(line, identity)
		return why === null ? [] : [`  ${path}: ${why}`]
	})
	if (leaks.length > 0) {
		failed = true
		console.error('Personal data or credentials must not be committed. Use synthetic values (for example /Users/someone):')
		for (const leak of [...new Set(leaks)]) console.error(leak)
	}
	if (failed) process.exit(1)
}
