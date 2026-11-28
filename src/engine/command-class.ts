// FAC-438: the shell command classifier shared by the Claude (W1-a) and Codex (W1-c) adapters. Pure: a command string
// in, a class, a chain flag and a shape out. The command text itself is never returned, so what leaves this file can
// be stored: the class and the shape keep program names, subcommands and flag names, never arguments, paths or text.

export interface CommandShape {
	/** `git add`, `bun test`, `browser`, `python3`, `sed`, `other`. Groups calls in the Tools table. */
	readonly cls: string
	/** True when the command has `&&`, `||`, `;` or `|` outside quotes and heredoc bodies. */
	readonly chain: boolean
	/** Program, subcommand and flag names of the first real command (`bun run typecheck`, `git diff --stat`). `null` when only the class is safe to keep. */
	readonly shape: string | null
}

/** Shell builtins and keywords that set the scene for a command without being the command (`cd`, `export`, loops). */
const SKIPPED = new Set([
	'cd', 'export', 'set', 'source', '.', 'unset', 'true', ':', 'false', 'wait', 'sleep', 'exit', 'return', 'then', 'do', 'else',
	'elif', 'fi', 'done', '{', '}', '(', ')', 'if', 'for', 'while', 'until', 'case', 'esac', 'function', 'local', 'trap', 'shopt',
	'umask', 'ulimit', 'alias', '!', '[', '[[', 'read', 'declare', 'typeset', 'readonly',
])
/** Words that run the next command: skipped so the class names that command. */
const PREFIXES = new Set(['time', 'command', 'builtin', 'exec', 'nohup', 'timeout', 'sudo', 'env', 'nice', 'xargs', 'caffeinate', 'stdbuf'])
const LEADERS = new Set(['do', 'then', 'else', '!', '{', 'if', 'elif', 'while', 'until'])
/** Prefixes that only look a command up (`command -v x`): with a flag they are the command. */
const LOOKUP_PREFIXES = new Set(['command', 'builtin'])
/** Flags of a prefix that take a value in the next word (`sudo -u root tool`). */
const PREFIX_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	['sudo', new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U', '--user', '--group', '--host', '--prompt', '--chdir', '--chroot'])],
	['nice', new Set(['-n', '--adjustment'])],
	['timeout', new Set(['-s', '-k', '--signal', '--kill-after'])],
	['xargs', new Set(['-I', '-n', '-P', '-d', '-L', '-s', '-E', '-a', '--arg-file', '--max-args', '--max-procs', '--delimiter', '--replace', '--max-lines', '--max-chars'])],
	['env', new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string'])],
	['stdbuf', new Set(['-i', '-o', '-e', '--input', '--output', '--error'])],
	['caffeinate', new Set(['-t', '-w'])],
])
const REDIRECTION = /^\d*[<>&]/
/** A redirection operator alone: the next word is its target, not a command. */
const BARE_REDIRECTION = /^(?:\d*(?:>>?|<|>&)|&>>?)$/
/** A command longer than this is classified on its first part: the program comes first, and the regexes below are not linear. */
const MAX_COMMAND_CHARS = 16_384
/** The `sh -c '...'` wrapper is looked through up to this size; its inner text is then cut like any command. */
const MAX_WRAPPED_CHARS = 1_048_576
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const BROWSER_PROGRAMS = new Set(['ego-browser', 'agent-browser', 'playwright', 'puppeteer'])
const BROWSER_LAUNCHERS = new Set(['npx', 'bunx', 'pnpm', 'node'])
const LAUNCH_VERBS = new Set(['exec', 'dlx', 'x'])
/** Package and build runners: the subcommand is kept only when it is a known verb, never a package, script or target name. */
const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'bunx', 'cargo', 'go', 'make', 'deno', 'uv', 'pip', 'pip3'])
/** `test`, and script names built on it (`test:unit`). Only the part before `:` or `-` reaches the shape. */
const TEST_WORDS = /^(?:test|check|lint|typecheck|tsc|vitest|jest|pytest|spec)(?:[:-].*)?$/
const RUNNER_VERBS = new Set(['install', 'add', 'ci', 'i', 'build', 'run', 'exec', 'dev', 'start', 'init', 'x', 'create', 'sync'])
// A subcommand is kept only when it is in a closed list of verbs: the first word after a program can also be a path,
// a branch, a package or a secret, and only a list can tell them apart.
const GIT_VERBS = new Set([
	'add', 'am', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bundle', 'cat-file', 'checkout', 'cherry-pick', 'clean', 'clone',
	'commit', 'config', 'count-objects', 'describe', 'diff', 'difftool', 'fetch', 'for-each-ref', 'format-patch', 'fsck', 'gc', 'grep',
	'hash-object', 'help', 'init', 'lfs', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'maintenance', 'merge', 'merge-base', 'mergetool',
	'mv', 'name-rev', 'notes', 'prune', 'pull', 'push', 'range-diff', 'rebase', 'reflog', 'remote', 'reset', 'restore', 'rev-list',
	'rev-parse', 'revert', 'rm', 'shortlog', 'show', 'show-ref', 'sparse-checkout', 'stash', 'status', 'submodule', 'switch',
	'symbolic-ref', 'tag', 'update-ref', 'version', 'whatchanged', 'worktree',
])
const GH_GROUPS = new Set([
	'alias', 'api', 'attestation', 'auth', 'browse', 'cache', 'codespace', 'completion', 'config', 'extension', 'gist', 'gpg-key', 'help',
	'issue', 'label', 'org', 'pr', 'project', 'release', 'repo', 'ruleset', 'run', 'search', 'secret', 'ssh-key', 'status', 'variable',
	'workflow',
])
const GH_ACTIONS = new Set([
	'archive', 'cancel', 'checkout', 'checks', 'clone', 'close', 'comment', 'create', 'delete', 'develop', 'diff', 'disable', 'download',
	'edit', 'enable', 'fork', 'get', 'list', 'lock', 'merge', 'pin', 'ready', 'rename', 'reopen', 'rerun', 'review', 'run', 'set',
	'status', 'sync', 'transfer', 'unarchive', 'unlock', 'unpin', 'upload', 'view', 'watch',
])
const ORCA_GROUPS = new Set([
	'automations', 'browser', 'comment', 'computer', 'github', 'linear', 'orchestration', 'plugin', 'repo', 'status', 'tab', 'terminal',
	'worktree',
])
const TOOL_VERBS = new Set([
	'apply', 'build', 'cleanup', 'compose', 'config', 'cp', 'delete', 'describe', 'doctor', 'exec', 'get', 'images', 'info', 'install',
	'list', 'logs', 'network', 'port-forward', 'ps', 'pull', 'push', 'rm', 'rmi', 'rollout', 'run', 'scale', 'search', 'services', 'start',
	'stop', 'tap', 'top', 'uninstall', 'update', 'upgrade', 'volume',
])
const VERBS_OF: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	['git', GIT_VERBS],
	['gh', GH_GROUPS],
	['orca', ORCA_GROUPS],
	['docker', TOOL_VERBS],
	['kubectl', TOOL_VERBS],
	['brew', TOOL_VERBS],
])
/** Programs whose known subcommand joins the class (`git add`, `gh pr`); for the others it appears in the shape only. */
const CLASS_SUBCOMMAND_PROGRAMS = new Set(['git', 'gh', 'orca'])
const SUBCOMMAND_WORD = /^[a-z][a-z0-9:-]{0,30}$/
/**
 * `-x` and `--stat`. A short cluster could be glued to a value (`-pSECRET`), so only a single letter is kept. A long flag
 * is lowercase words joined by hyphens, with no digits: a token or key does not fit that shape. The flag vocabulary is open,
 * so a flag the user invents is kept; its value never is.
 */
const FLAG_NAME = /^(?:-[A-Za-z]|--[a-z]+(?:-[a-z]+){0,3})$/
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash'])
/** `git -C <dir>` and its kin: flags before the subcommand that take a value in the next word. */
const VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	['git', new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])],
	['gh', new Set(['--repo', '-R'])],
	['npm', new Set(['--prefix', '-w', '--workspace'])],
	['pnpm', new Set(['-C', '--dir', '--filter', '-F', '--prefix'])],
	['yarn', new Set(['--cwd'])],
	['bun', new Set(['--cwd'])],
	['make', new Set(['-C', '-f'])],
])
const MAX_FLAGS = 3
const MAX_SHAPE_LENGTH = 60
const WRAPPED_SHELL = /^\s*(?:\S*\/)?(?:ba|z|da)?sh\s+-\w*c\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*$/
const PLAIN_WORD = /^[A-Za-z0-9_.\/+-]+$/
/** `$A`, `${A}` and `${A:-orca}`: a variable word, with its literal default when it has one. Never `${A:-$B}` or a default with text. */
const VARIABLE_WORD = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?::?-([A-Za-z0-9_.\/+-]+))?\})$/
/** Builtins that get their own class when nothing else runs: a bare `cd` or `sleep` is not an unknown command. */
const STANDALONE = new Set(['cd', 'sleep'])
/** Skipped builtins that run code of their own: with one of them present, a bare `cd` is not the whole story, so the class stays `other`. */
const RUNS_CODE = new Set(['source', '.', 'trap'])

/**
 * Text with quoted strings and escapes reduced to what the classifier may read. A quoted word of plain characters or a
 * lone variable keeps its text (`"/usr/bin/git" status` still runs git, `"${CLI:-orca}" status` runs orca); any other
 * quoted text becomes `""`, so operators inside it count for nothing.
 */
function stripQuotes(command: string): string {
	return command
		.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_match, double: string | undefined, single: string | undefined) => {
			const inner = double ?? single ?? ''
			return PLAIN_WORD.test(inner) || VARIABLE_WORD.test(inner) ? inner : '""'
		})
		.replace(/\\\n/g, ' ')
		.replace(/\\(\S)/g, (_match, char: string) => (/[A-Za-z0-9]/.test(char) ? char : '_'))
}

/** Command substitutions, process substitutions and array literals hold words that are not commands of this line. */
function stripSubstitutions(command: string): string {
	let text = command
		.replace(/`[^`]*`/g, '""')
		.replace(/\(\([^()]*\)\)/g, '""')
		// Case patterns (`a|b) cmd`) and function definitions (`name () {`) name no command.
		.replace(/(^|\n|;;)[ \t]*\(?[^\s()|;&]+(?:\|[^\s()|;&]+)*\)/g, '$1 ')
		.replace(/\bin[ \t]+\(?[^\s()|;&]+(?:\|[^\s()|;&]+)*\)/g, 'in ')
		.replace(/(^|\n|;|&&|\|\|)[ \t]*[A-Za-z_][\w-]*[ \t]*\([ \t]*\)[ \t]*\{?/g, '$1 ')
	for (let pass = 0; pass < 8; pass += 1) {
		const next = text.replace(/(?:\$|<|>)\([^()]*\)|=\([^()]*\)/g, (match) => (match.startsWith('=') ? '=""' : '""'))
		if (next === text) break
		text = next
	}
	return text
}

/** Drops heredoc bodies: their lines are text, not commands. The opening line stays. */
function stripHeredocs(command: string): string {
	return command.replace(/(<<(?!<)-?\s*(['"]?)([^\s'"<>|&;]+)\2[^\n]*\n)[\s\S]*?\n\s*\3(?=\n|$)/g, '$1')
}

type Variables = ReadonlyMap<string, string>

/** The text a variable word stands for: an earlier assignment in the same command, else its literal default. */
function resolveVariable(raw: string, variables: Variables): string | null {
	const match = VARIABLE_WORD.exec(raw)
	if (match === null) return null
	const name = (match[1] ?? match[2])!
	return variables.get(name) ?? match[3] ?? null
}

function programOf(raw: string, variables: Variables): string {
	if (raw.startsWith('$')) {
		const value = resolveVariable(raw, variables)
		// One level only: a value that is itself a variable stays unresolved.
		if (value === null || value.startsWith('$')) return 'other'
		// A value that is not a name (`1`, `1.2`) is not a program either.
		const program = programOf(value, variables)
		return /^[a-z]/.test(program) ? program : 'other'
	}
	const base = raw.replace(/^["'`(]+|["'`)]+$/g, '').split('/').pop()!.toLowerCase()
	if (!/^[a-z0-9][a-z0-9_.+-]{0,31}$/.test(base)) return 'other'
	if (/\.(?:sh|ts|tsx|js|mjs|cjs|py|rb|pl|mts)$/.test(base)) return 'script'
	return /^python3?(?:\.\d+)?$/.test(base) ? 'python3' : base
}

function segmentsOf(stripped: string): string[][] {
	return stripped
		.split(/\n|&&|\|\||;|\|/g)
		.map((segment) => segment.trim().replace(/^[({\s]+/, '').split(/\s+/).filter(Boolean))
		.filter((tokens) => tokens.length > 0)
		// `(cd x && bun test)`: the group's closing parenthesis is not part of the last word.
		.map((tokens) => tokens.map((token, index) => (index === tokens.length - 1 ? token.replace(/\)+$/, '') || token : token)))
}

/** The index of the command word in a segment, past assignments, leaders, redirections and prefixes like `env` and `timeout 30`. */
function commandIndex(tokens: readonly string[]): number {
	let at = 0
	for (;;) {
		const token = tokens[at]
		if (token === undefined) return -1
		// `pattern) cmd` in a case arm: the pattern is not a command.
		if (BARE_REDIRECTION.test(token)) {
			at += 2
			continue
		}
		if (ENV_ASSIGNMENT.test(token) || LEADERS.has(token) || REDIRECTION.test(token) || (token.endsWith(')') && !token.startsWith('('))) {
			at += 1
			continue
		}
		const prefix = token.split('/').pop()!
		if (!PREFIXES.has(prefix)) return at
		const valueFlags = PREFIX_VALUE_FLAGS.get(prefix)
		let next = at + 1
		while (tokens[next]?.startsWith('-') === true) {
			if (LOOKUP_PREFIXES.has(prefix) || prefix === 'exec') return at
			next += valueFlags?.has(tokens[next]!) === true ? 2 : 1
		}
		if (prefix === 'timeout' && /^[0-9.]+[smhd]?$/.test(tokens[next] ?? '')) next += 1
		at = next
	}
}

/** Arguments before any `--`, minus the values of the program's value-taking flags. */
function argumentsOf(program: string, rest: readonly string[]): string[] {
	const valueFlags = VALUE_FLAGS.get(program)
	const args: string[] = []
	for (let i = 0; i < rest.length; i += 1) {
		const token = rest[i]!
		if (token === '--') break
		if (valueFlags?.has(token) === true) {
			i += 1
			continue
		}
		args.push(token)
	}
	return args
}

/**
 * What a segment of bare assignments (`A=/x/cli`, `export A=cli`) leaves in the variables. An assignment in front of a
 * command (`A=x cmd`) is that command's environment and is not recorded. Only a plain word or a variable default is kept.
 */
function recordAssignments(tokens: readonly string[], variables: Map<string, string>): void {
	if (tokens[0] === 'unset') {
		for (const name of tokens.slice(1)) variables.delete(name)
		return
	}
	const words = tokens[0] === 'export' ? tokens.slice(1) : tokens
	if (words.length === 0 || !words.every((word) => ENV_ASSIGNMENT.test(word))) return
	for (const word of words) {
		const split = word.indexOf('=')
		const name = word.slice(0, split)
		const value = word.slice(split + 1)
		const resolved = VARIABLE_WORD.test(value) ? resolveVariable(value, variables) : value
		// A value that cannot be read replaces the old one: the earlier word no longer stands for the variable.
		if (resolved !== null && PLAIN_WORD.test(resolved)) variables.set(name, resolved)
		else variables.delete(name)
	}
}

function classifyFirst(stripped: string): { cls: string; shape: string | null } {
	const variables = new Map<string, string>()
	let standalone: string | null = null
	let runsCode = false
	for (const tokens of segmentsOf(stripped)) {
		const at = commandIndex(tokens)
		if (at === -1) {
			recordAssignments(tokens, variables)
			continue
		}
		const raw = tokens[at]!
		if (raw.startsWith('#')) continue
		const program = programOf(raw, variables)
		if (SKIPPED.has(raw) || SKIPPED.has(program)) {
			const name = SKIPPED.has(raw) ? raw : program
			if (STANDALONE.has(name)) standalone ??= name
			else if (RUNS_CODE.has(name)) runsCode = true
			if (name === 'export' || name === 'unset') recordAssignments(tokens, variables)
			continue
		}
		const args = argumentsOf(program, tokens.slice(at + 1))
		const words = args.filter((arg) => !arg.startsWith('-')).filter((word) => SUBCOMMAND_WORD.test(word))
		const firstWord = args.find((arg) => !arg.startsWith('-'))
		const flags = [...new Set(args.filter((arg) => arg.startsWith('-')).map((arg) => arg.replace(/=.*$/, '')).filter((arg) => FLAG_NAME.test(arg)))].slice(0, MAX_FLAGS)

		const [first, second] = args.filter((arg) => !arg.startsWith('-'))
		// The tool is the first word, or the word after `pnpm exec`: a package name in front of it is an argument.
		const launched = first !== undefined && LAUNCH_VERBS.has(first) ? second : first
		const browserArg = BROWSER_LAUNCHERS.has(program) && launched !== undefined && BROWSER_PROGRAMS.has(launched) ? launched : undefined
		const browser = BROWSER_PROGRAMS.has(program) || browserArg !== undefined
		const isRunner = RUNNERS.has(program)
		// `bun run typecheck`: the script word decides the class, and only a test-like one reaches the shape.
		const viaRun = isRunner && firstWord === 'run' && words[1] !== undefined && args.indexOf(words[1]) === args.indexOf('run') + 1
		const sub = viaRun ? words[1]! : firstWord !== undefined && SUBCOMMAND_WORD.test(firstWord) ? firstWord : null
		const testWord = isRunner && sub !== null && TEST_WORDS.test(sub)
		const known = sub !== null && (VERBS_OF.get(program)?.has(sub) === true || (isRunner && !viaRun && (testWord || RUNNER_VERBS.has(sub))))

		let cls = program
		if (browser) cls = 'browser'
		else if (CLASS_SUBCOMMAND_PROGRAMS.has(program)) cls = known ? `${program} ${sub}` : program
		else if (isRunner) {
			if (testWord) cls = `${program === 'npx' ? 'npm' : program} test`
			else if (sub !== null && RUNNER_VERBS.has(sub)) cls = `${program} ${sub}`
		}

		const freeText = program === 'other' || program === 'script' || program === 'echo' || program === 'printf' || SHELLS.has(program)
		if (freeText) return { cls, shape: program === 'other' ? null : program }
		let parts: (string | null)[]
		if (browserArg !== undefined) parts = [program, browserArg]
		else if (viaRun) parts = [program, 'run', testWord ? sub!.split(/[:-]/)[0]! : null]
		else {
			const action = program === 'gh' && known ? words[1] : undefined
			parts = [program, known ? (testWord ? sub!.split(/[:-]/)[0]! : sub) : null, action !== undefined && GH_ACTIONS.has(action) ? action : null]
		}
		const shape = [...parts, ...flags].filter((part): part is string => part !== null).join(' ')
		return { cls, shape: shape.slice(0, MAX_SHAPE_LENGTH) }
	}
	const only = runsCode ? null : standalone
	return { cls: only ?? 'other', shape: only }
}

/**
 * Classifies one shell command. Skips `cd`, `export`, assignments and loops to find the first real program; a program held in a
 * variable is the assigned word or the literal default (`${CLI:-orca}`). `cd` or `sleep` alone is its own class. `browser`
 * for ego-browser, agent-browser, playwright and puppeteer. A `sh -c '...'` wrapper is looked through once.
 */
export function classifyCommand(command: string): CommandShape {
	const wrapped = command.length > MAX_WRAPPED_CHARS ? null : WRAPPED_SHELL.exec(command)
	const inner = wrapped?.[1] ?? wrapped?.[2]
	if (inner !== undefined) return classifyCommand(inner)
	const bounded = command.length > MAX_COMMAND_CHARS ? command.slice(0, MAX_COMMAND_CHARS) : command
	const stripped = stripSubstitutions(stripQuotes(stripHeredocs(bounded)))
	const chain = /&&|\|\||;|\|/.test(stripped.replace(/\|\s*$/, ''))
	return { ...classifyFirst(stripped), chain }
}
