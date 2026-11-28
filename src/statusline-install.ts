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
	const body = original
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
	/** Test seam: runs after the new text is written to its temp file and before the file is checked for changes. */
	readonly beforePublish?: () => void
}

export type StatuslineInstallOutcome = 'installed' | 'updated' | 'unchanged' | 'removed' | 'not-installed'

export interface StatuslineInstallResult {
	readonly outcome: StatuslineInstallOutcome
	readonly settingsPath: string
	/** Whether the owner had a statusline before the install. */
	readonly hadStatusLine: boolean
	/** Whether `settings.json` existed before. */
	readonly hadFile: boolean
	readonly written: boolean
	readonly backupPath: string | null
	readonly command: string | null
	/** The owner's own statusline command, as it runs inside the wrapper. `''` when there was none. */
	readonly original: string
	/** The command that records the readings, `null` on uninstall. */
	readonly recordCommand: string | null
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
	/** The file itself: a symlinked `settings.json` is followed, so the link stays a link. */
	readonly path: string
	readonly text: string | null
	/** `mtime:size` taken before the read, compared again before the rename. */
	readonly stamp: string | null
	readonly mode: number
	readonly data: Record<string, unknown>
}

const stampOf = (path: string): string | null => {
	if (!existsSync(path)) return null
	const info = statSync(path)
	return `${info.mtimeMs}:${info.size}`
}

function loadSettings(configuredPath: string): LoadedSettings {
	if (!existsSync(configuredPath)) return { path: configuredPath, text: null, stamp: null, mode: 0o600, data: {} }
	const path = realpathSync(configuredPath)
	const stamp = stampOf(path)
	const text = readFileSync(path, 'utf8')
	const info = statSync(path)
	let data: unknown
	try {
		data = text.trim() === '' ? {} : JSON.parse(text)
	} catch {
		throw new StatuslineInstallError(`${path} is not valid JSON; fix it first, nothing was changed`)
	}
	if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new StatuslineInstallError(`${path} must hold a JSON object; nothing was changed`)
	return { path, text, stamp, mode: info.mode & 0o777, data: data as Record<string, unknown> }
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function serialize(settings: LoadedSettings, next: Record<string, unknown>): string {
	const indent = /^([ \t]+)"/m.exec(settings.text ?? '')?.[1] ?? '  '
	return `${JSON.stringify(next, null, indent)}\n`
}

/** Where the file as it was is kept, and whether this write copies it there. `null` when there is no file yet. */
function backupTarget(settings: LoadedSettings): { readonly path: string | null; readonly copy: boolean } {
	if (settings.text === null) return { path: null, copy: false }
	const path = `${settings.path}.agent-ledger.bak`
	return { path, copy: !existsSync(path) || !settings.text.includes(HEADER) }
}

/**
 * Publishes through a private temp file and `rename()`, and refuses if the file changed since it was read. The first
 * install saves the file as it was to `settings.json.agent-ledger.bak`. While the file still holds the wrapper the copy is
 * left alone, so it stays the file from before the install; a file the owner changed since (no wrapper) is saved again.
 */
function publish(settings: LoadedSettings, text: string, beforePublish?: () => void): string | null {
	const dir = dirname(settings.path)
	mkdirSync(dir, { recursive: true })
	const temp = join(dir, `.settings.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
	try {
		writeFileSync(temp, text, { mode: settings.mode })
		beforePublish?.()
		if (stampOf(settings.path) !== settings.stamp) throw new StatuslineInstallError(`${settings.path} changed while it was being updated; nothing was written, run the command again`)
		const backup = backupTarget(settings)
		if (backup.copy) copyFileSync(settings.path, backup.path!)
		renameSync(temp, settings.path)
		return backup.path
	} catch (error) {
		rmSync(temp, { force: true })
		throw error
	}
}

/**
 * The text of the file with `statusLine.command` replaced and every other byte kept, when the old command appears once as a
 * JSON string literal. Otherwise (no statusline yet, or the same string elsewhere) the file is serialized again.
 */
function replaceCommand(settings: LoadedSettings, oldCommand: string, nextData: Record<string, unknown>, nextCommand: string): string {
	const text = settings.text
	if (text !== null && oldCommand !== '') {
		const literal = JSON.stringify(oldCommand)
		const first = text.indexOf(literal)
		if (first >= 0 && text.indexOf(literal, first + 1) < 0 && /"command"\s*:\s*$/.test(text.slice(0, first))) {
			const replaced = `${text.slice(0, first)}${JSON.stringify(nextCommand)}${text.slice(first + literal.length)}`
			try {
				if (JSON.stringify(JSON.parse(replaced)) === JSON.stringify(nextData)) return replaced
			} catch {
				// Fall through to a full serialization.
			}
		}
	}
	return serialize(settings, nextData)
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
	if (command === next) return { outcome: 'unchanged', settingsPath: settings.path, hadStatusLine, hadFile: settings.text !== null, written: false, backupPath: null, command: next, original, recordCommand }
	const data = { ...settings.data, statusLine: entry === null ? { type: 'command', command: next } : { ...entry, command: next } }
	const written = options.dryRun !== true
	const preview = backupTarget(settings)
	const backupPath = written ? publish(settings, replaceCommand(settings, command, data, next), options.beforePublish) : preview.copy ? preview.path : null
	return { outcome: wrapped === null ? 'installed' : 'updated', settingsPath: settings.path, hadStatusLine, hadFile: settings.text !== null, written, backupPath, command: next, original, recordCommand }
}

export function uninstallStatusline(options: StatuslineInstallOptions = {}): StatuslineInstallResult {
	const settings = loadSettings(resolveSettingsPath(options))
	const { entry, command } = statusLineOf(settings.data, settings.path)
	const original = unwrapStatusLineCommand(command)
	if (entry === null || original === null) return { outcome: 'not-installed', settingsPath: settings.path, hadStatusLine: command !== '', hadFile: settings.text !== null, written: false, backupPath: null, command: null, original: command, recordCommand: null }
	const data: Record<string, unknown> = { ...settings.data }
	// An install that found no statusline created the entry with only `type` and `command`: removing it puts the missing statusline back.
	const created = original === '' && Object.keys(entry).every((key) => key === 'type' || key === 'command')
	if (created) delete data.statusLine
	else data.statusLine = { ...entry, command: original }
	const written = options.dryRun !== true
	const backupPath = written ? publish(settings, created ? serialize(settings, data) : replaceCommand(settings, command, data, original), options.beforePublish) : null
	return { outcome: 'removed', settingsPath: settings.path, hadStatusLine: original !== '', hadFile: true, written, backupPath, command: original, original, recordCommand: null }
}

export function formatInstallResult(result: StatuslineInstallResult, kind: 'install' | 'uninstall', dryRun: boolean, statuslinePath?: string): string {
	if (dryRun && (result.outcome === 'installed' || result.outcome === 'updated')) return formatInstallPreview(result, statuslinePath)
	const lines: string[] = []
	const prefix = dryRun ? 'dry run: ' : ''
	switch (result.outcome) {
		case 'installed':
		case 'updated':
			lines.push(`statusline ${result.outcome === 'installed' ? 'installed' : 'updated'} in ${result.settingsPath}`)
			lines.push(result.hadStatusLine ? 'your statusline command is kept as it was and still prints the same line' : 'no statusline was set; the ledger records readings and the prompt line stays empty')
			if (result.backupPath !== null) lines.push(`previous settings saved to ${result.backupPath}`)
			lines.push('undo with: agent-ledger statusline uninstall')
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

const indent = (text: string) => text.split('\n').map((line) => `  ${line}`)

/** What `install` would change, read before anything is written. */
function formatInstallPreview(result: StatuslineInstallResult, statuslinePath: string | undefined): string {
	return [
		`dry run, nothing written. \`agent-ledger statusline install\` would ${result.outcome === 'installed' ? 'install' : 'update'} the statusline wrapper in ${result.settingsPath}.`,
		'it changes one setting, statusLine (its command, plus type when the setting is new); every other setting stays as it is.',
		...(result.hadStatusLine ? ['your statusline command runs unchanged inside the new one and prints the same line:', ...indent(result.original)] : ['no statusline is set now: the prompt line stays empty.']),
		`each statusline update also hands the same input, in the background, to:`,
		...indent(result.recordCommand ?? ''),
		'that command runs the cli.ts of this checkout: install from the checkout you keep, and run install again after moving it.',
		`it appends the 5 h and weekly readings to ${statuslinePath ?? 'statusline.jsonl in the ledger home'} (AGENT_LEDGER_HOME in Claude Code's environment moves it).`,
		...(!result.hadFile ? [`${result.settingsPath} does not exist yet; it is created with only that setting.`] : result.backupPath !== null ? [`the file as it is now is copied to ${result.backupPath} first.`] : []),
		'the new command:',
		...indent(result.command ?? ''),
		'install with: agent-ledger statusline install. undo later with: agent-ledger statusline uninstall',
	].join('\n')
}
