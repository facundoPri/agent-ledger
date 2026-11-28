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
const LEADERS = new Set(['do', 'then', 'else'])
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const BROWSER_PROGRAMS = new Set(['ego-browser', 'agent-browser', 'playwright', 'puppeteer'])
const BROWSER_LAUNCHERS = new Set(['npx', 'bunx', 'pnpm', 'node'])
/** Programs whose subcommand names what the call does and so is kept in the class. */
const SUBCOMMAND_PROGRAMS = new Set(['git', 'gh', 'orca'])
/** Package and build runners: the subcommand is kept only when it is a known verb, never a package, script or target name. */
const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'bunx', 'cargo', 'go', 'make', 'deno', 'uv', 'pip', 'pip3'])
const TEST_WORDS = /^(?:test|check|lint|typecheck|tsc|vitest|jest|pytest|spec)$/
const RUNNER_VERBS = new Set(['install', 'add', 'ci', 'i', 'build', 'run', 'exec', 'dev', 'start', 'init', 'x', 'create', 'sync'])
/** Other tools whose first word is a verb, kept in the shape only. */
const VERB_PROGRAMS = new Set(['docker', 'kubectl', 'brew'])
const SUBCOMMAND_WORD = /^[a-z][a-z0-9-]{0,20}$/
/** `-x`, `-la`, `--stat`. A short flag longer than three letters could be glued to a value (`-pSECRET`), so it is dropped. */
const FLAG_NAME = /^(?:-[A-Za-z]{1,3}|--[A-Za-z][A-Za-z0-9-]{1,29})$/
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash'])
/** `git -C <dir>` and its kin: flags before the subcommand that take a value. */
const VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
	git: new Set(['-C', '-c']),
	gh: new Set(['--repo', '-R']),
}
const MAX_FLAGS = 3
const MAX_SHAPE_LENGTH = 60
const WRAPPED_SHELL = /^\s*(?:\S*\/)?(?:ba|z|da)?sh\s+-\w*c\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*$/

function stripQuotes(command: string): string {
	return command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""')
}

/** Drops heredoc bodies: their lines are text, not commands. The opening line stays. */
function stripHeredocs(command: string): string {
	return command.replace(/(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[\s\S]*?(\n\s*\3(?=\n|$))/g, '$1$4')
}

function programOf(raw: string): string {
	const base = raw.replace(/^["'`$(]+|["'`)]+$/g, '').split('/').pop()!.toLowerCase()
	if (!/^[a-z0-9][a-z0-9_.+-]{0,31}$/.test(base)) return 'other'
	if (/\.(?:sh|ts|tsx|js|mjs|cjs|py|rb|pl|mts)$/.test(base)) return 'script'
	return /^python3?(?:\.\d+)?$/.test(base) ? 'python3' : base
}

function segmentsOf(stripped: string): string[][] {
	return stripped
		.split(/\n|&&|\|\||;|\|/g)
		.map((segment) => segment.trim().replace(/^[({\s]+/, '').split(/\s+/).filter(Boolean))
		.filter((tokens) => tokens.length > 0)
}

/** The index of the command word in a segment, past assignments, leaders and prefixes like `env` and `timeout 30`. */
function commandIndex(tokens: readonly string[]): number {
	let at = 0
	for (;;) {
		const token = tokens[at]
		if (token === undefined) return -1
		if (ENV_ASSIGNMENT.test(token) || LEADERS.has(token)) {
			at += 1
			continue
		}
		if (PREFIXES.has(token)) {
			at += 1
			if (token === 'timeout' && /^[0-9.]+[smhd]?$/.test(tokens[at] ?? '')) at += 1
			continue
		}
		return at
	}
}

function classifyFirst(stripped: string): { cls: string; shape: string | null } {
	for (const tokens of segmentsOf(stripped)) {
		const at = commandIndex(tokens)
		if (at === -1) continue
		const program = programOf(tokens[at]!)
		if (SKIPPED.has(program) || program.startsWith('#')) continue
		const valueFlags = VALUE_FLAGS[program]
		const args: string[] = []
		const rest = tokens.slice(at + 1)
		for (let i = 0; i < rest.length; i += 1) {
			if (valueFlags?.has(rest[i]!)) {
				i += 1
				continue
			}
			args.push(rest[i]!)
		}
		const words = args.filter((arg) => !arg.startsWith('-'))
		let sub: string | null = SUBCOMMAND_WORD.test(words[0] ?? '') ? words[0]! : null
		let viaRun = false
		if (sub === 'run' && SUBCOMMAND_WORD.test(words[1] ?? '')) {
			sub = words[1]!
			viaRun = true
		}
		const flags = [...new Set(args.filter((arg) => arg.startsWith('-')).map((arg) => arg.replace(/=.*$/, '')).filter((arg) => FLAG_NAME.test(arg)))].slice(0, MAX_FLAGS)
		const browser = BROWSER_PROGRAMS.has(program) || (BROWSER_LAUNCHERS.has(program) && args.some((arg) => BROWSER_PROGRAMS.has(arg)))
		const testWord = sub !== null && TEST_WORDS.test(sub)
		let cls = program
		if (browser) cls = 'browser'
		else if (SUBCOMMAND_PROGRAMS.has(program)) cls = sub === null ? program : `${program} ${sub}`
		else if (RUNNERS.has(program)) {
			if (testWord) cls = `${program === 'npx' ? 'npm' : program} test`
			else if (sub !== null && RUNNER_VERBS.has(sub)) cls = `${program} ${sub}`
		}
		const freeText = stripped.includes('<<') || program === 'other' || program === 'script' || program === 'echo' || program === 'printf' || SHELLS.has(program)
		if (freeText) return { cls, shape: program === 'other' ? null : program }
		const keepsSub = browser || SUBCOMMAND_PROGRAMS.has(program) || VERB_PROGRAMS.has(program) || (RUNNERS.has(program) && sub !== null && (testWord || RUNNER_VERBS.has(sub)))
		// `bun run typecheck` keeps the script word only when it is a test-like one; any other script name stays out.
		const subWords = viaRun ? (testWord ? ['run', sub] : ['run']) : keepsSub ? [sub] : []
		const second = program === 'gh' && sub !== null && SUBCOMMAND_WORD.test(words[1] ?? '') ? words[1]! : null
		const shape = [program, ...subWords, second, ...flags].filter((part): part is string => part !== null && part !== undefined).join(' ')
		return { cls, shape: shape.slice(0, MAX_SHAPE_LENGTH) }
	}
	return { cls: 'other', shape: null }
}

/**
 * Classifies one shell command. Skips `cd`, `export`, assignments and loops to find the first real program; `browser`
 * for ego-browser, agent-browser, playwright and puppeteer. A `sh -c '...'` wrapper is looked through once.
 */
export function classifyCommand(command: string): CommandShape {
	const wrapped = WRAPPED_SHELL.exec(command)
	const inner = wrapped?.[1] ?? wrapped?.[2]
	if (inner !== undefined) return classifyCommand(inner)
	const stripped = stripQuotes(stripHeredocs(command))
	const chain = /&&|\|\||;|\|/.test(stripped.replace(/\|\s*$/, ''))
	return { ...classifyFirst(stripped), chain }
}
