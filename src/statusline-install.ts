import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveClaudeDir } from './adapters/claude.ts'

// `agent-ledger statusline install` makes the owner's Claude Code statusline also run `statusline record`, without
// changing what the statusline prints. It rewrites only `statusLine.command` of `<claude dir>/settings.json`: the new
// command copies stdin to the original command untouched, and hands the same stdin to `record` in the background with all
// output discarded. The original command is kept verbatim between two marker lines inside the new one, so `uninstall`
// puts back exactly what was there and the command is the only state: nothing is stored beside it.

const HEADER = '# agent-ledger statusline tee: `agent-ledger statusline uninstall` restores the original command'
const ORIGINAL_BEGIN = '# agent-ledger:original'
const ORIGINAL_END = '# agent-ledger:end'

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`
}

/** The command that records in the background, then runs `original` on the same stdin. An empty `original` prints nothing. */
export function wrapStatusLineCommand(original: string, recordCommand: string): string {
	const body = original.replace(/\n+$/, '')
	return [
		HEADER,
		`input=$(cat); printf '%s\\n' "$input" | ${recordCommand} >/dev/null 2>&1 &`,
		`printf '%s\\n' "$input" | {`,
		ORIGINAL_BEGIN,
		...(body === '' ? [] : [body]),
		ORIGINAL_END,
		...(body === '' ? [':'] : []),
		'}',
	].join('\n')
}

/** The original command inside a wrapper written by `wrapStatusLineCommand`, or `null` when `command` is not one. */
export function unwrapStatusLineCommand(command: string): string | null {
	if (!command.startsWith(`${HEADER}\n`)) return null
	const lines = command.split('\n')
	const begin = lines.indexOf(ORIGINAL_BEGIN)
	const end = lines.lastIndexOf(ORIGINAL_END)
	if (begin < 0 || end < begin) return null
	return lines.slice(begin + 1, end).join('\n')
}

export function recordCommandFor(nodePath: string, cliPath: string): string {
	return `${shellQuote(nodePath)} ${shellQuote(cliPath)} statusline record`
}

export function currentRecordCommand(): string {
	return recordCommandFor(process.execPath, realpathSync(fileURLToPath(new URL('./cli.ts', import.meta.url))))
}

export interface StatuslineInstallOptions {
	/** Directory that holds `settings.json`. Defaults to Claude Code's own (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
	readonly claudeDir?: string
	readonly recordCommand?: string
	readonly dryRun?: boolean
}

export type StatuslineInstallOutcome = 'installed' | 'updated' | 'unchanged' | 'removed' | 'not-installed'

export interface StatuslineInstallResult {
	readonly outcome: StatuslineInstallOutcome
	readonly settingsPath: string
	/** Whether the owner had a statusline before the install. */
	readonly hadStatusLine: boolean
	readonly written: boolean
	readonly backupPath: string | null
	readonly command: string | null
}

export class StatuslineInstallError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'StatuslineInstallError'
	}
}

export function resolveSettingsPath(options: Pick<StatuslineInstallOptions, 'claudeDir'> = {}, env: NodeJS.ProcessEnv = process.env): string {
	const configured = options.claudeDir ?? env.CLAUDE_CONFIG_DIR?.trim()
	const dir = configured !== undefined && configured !== '' ? configured : resolveClaudeDir(undefined, env)
	return join(dir, 'settings.json')
}

interface LoadedSettings {
	readonly path: string
	readonly text: string | null
	readonly mtimeMs: number | null
	readonly mode: number
	readonly data: Record<string, unknown>
}

function loadSettings(path: string): LoadedSettings {
	if (!existsSync(path)) return { path, text: null, mtimeMs: null, mode: 0o600, data: {} }
	const text = readFileSync(path, 'utf8')
	const info = statSync(path)
	let data: unknown
	try {
		data = text.trim() === '' ? {} : JSON.parse(text)
	} catch {
		throw new StatuslineInstallError(`${path} is not valid JSON; fix it first, nothing was changed`)
	}
	if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new StatuslineInstallError(`${path} must hold a JSON object; nothing was changed`)
	return { path, text, mtimeMs: info.mtimeMs, mode: info.mode & 0o777, data: data as Record<string, unknown> }
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function serialize(settings: LoadedSettings, next: Record<string, unknown>): string {
	const indent = /^([ \t]+)"/m.exec(settings.text ?? '')?.[1] ?? '  '
	return `${JSON.stringify(next, null, indent)}\n`
}

/** Publishes through a private temp file and `rename()`, and refuses if the file changed since it was read. */
function publish(settings: LoadedSettings, text: string): string | null {
	const dir = dirname(settings.path)
	mkdirSync(dir, { recursive: true })
	let backupPath: string | null = null
	if (settings.text !== null) {
		backupPath = `${settings.path}.agent-ledger.bak`
		copyFileSync(settings.path, backupPath)
	}
	const temp = join(dir, `.settings.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
	try {
		writeFileSync(temp, text, { mode: settings.mode })
		const now = existsSync(settings.path) ? statSync(settings.path).mtimeMs : null
		if (now !== settings.mtimeMs) throw new StatuslineInstallError(`${settings.path} changed while it was being updated; nothing was written, run the command again`)
		renameSync(temp, settings.path)
	} catch (error) {
		rmSync(temp, { force: true })
		throw error
	}
	return backupPath
}

function statusLineOf(data: Record<string, unknown>, path: string): { readonly entry: Record<string, unknown> | null; readonly command: string } {
	const raw = data.statusLine
	if (raw === undefined) return { entry: null, command: '' }
	if (!isRecord(raw) || (raw.type !== undefined && raw.type !== 'command') || typeof raw.command !== 'string') {
		throw new StatuslineInstallError(`statusLine in ${path} is not a command statusline; nothing was changed`)
	}
	return { entry: raw, command: raw.command }
}

export function installStatusline(options: StatuslineInstallOptions = {}): StatuslineInstallResult {
	const settings = loadSettings(resolveSettingsPath(options))
	const recordCommand = options.recordCommand ?? currentRecordCommand()
	const { entry, command } = statusLineOf(settings.data, settings.path)
	const wrapped = unwrapStatusLineCommand(command)
	const original = wrapped ?? command
	const next = wrapStatusLineCommand(original, recordCommand)
	const hadStatusLine = original !== ''
	if (command === next) return { outcome: 'unchanged', settingsPath: settings.path, hadStatusLine, written: false, backupPath: null, command: next }
	const data = { ...settings.data, statusLine: { type: 'command', ...(entry ?? {}), command: next } }
	const written = options.dryRun !== true
	const backupPath = written ? publish(settings, serialize(settings, data)) : null
	return { outcome: wrapped === null ? 'installed' : 'updated', settingsPath: settings.path, hadStatusLine, written, backupPath, command: next }
}

export function uninstallStatusline(options: StatuslineInstallOptions = {}): StatuslineInstallResult {
	const settings = loadSettings(resolveSettingsPath(options))
	const { entry, command } = statusLineOf(settings.data, settings.path)
	const original = unwrapStatusLineCommand(command)
	if (entry === null || original === null) return { outcome: 'not-installed', settingsPath: settings.path, hadStatusLine: command !== '', written: false, backupPath: null, command: null }
	const data: Record<string, unknown> = { ...settings.data }
	// An install that found no statusline wrapped an empty command: removing it puts the missing statusline back.
	if (original === '') delete data.statusLine
	else data.statusLine = { ...entry, command: original }
	const written = options.dryRun !== true
	const backupPath = written ? publish(settings, serialize(settings, data)) : null
	return { outcome: 'removed', settingsPath: settings.path, hadStatusLine: original !== '', written, backupPath, command: original }
}

export function formatInstallResult(result: StatuslineInstallResult, kind: 'install' | 'uninstall', dryRun: boolean): string {
	const lines: string[] = []
	const prefix = dryRun ? 'dry run: ' : ''
	switch (result.outcome) {
		case 'installed':
		case 'updated':
			lines.push(`${prefix}statusline ${result.outcome === 'installed' ? 'installed' : 'updated'} in ${result.settingsPath}`)
			lines.push(result.hadStatusLine ? 'your statusline command is kept as it was and still prints the same line' : 'no statusline was set; the ledger records readings and the prompt line stays empty')
			if (result.backupPath !== null) lines.push(`previous settings saved to ${result.backupPath}`)
			if (!dryRun) lines.push('undo with: agent-ledger statusline uninstall')
			if (dryRun) lines.push('new command:', result.command ?? '')
			break
		case 'unchanged':
			lines.push(`statusline already installed in ${result.settingsPath}; nothing to change`)
			break
		case 'removed':
			lines.push(`${prefix}statusline restored in ${result.settingsPath}${result.hadStatusLine ? '' : ' (there was none before the install, so it was removed)'}`)
			if (result.backupPath !== null) lines.push(`previous settings saved to ${result.backupPath}`)
			break
		case 'not-installed':
			lines.push(`statusline not installed in ${result.settingsPath}; nothing to ${kind === 'uninstall' ? 'remove' : 'change'}`)
			break
	}
	return lines.join('\n')
}
