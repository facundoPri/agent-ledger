import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMainThread } from 'node:worker_threads'

/** Variables that point an adapter at real data, whatever HOME is. */
export const SOURCE_OVERRIDES = ['CLAUDE_CONFIG_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'APPDATA']

// Loaded with --import before every test file, so no test reads the developer's ~/.agent-ledger, prices.local.json or agent logs.
// Worker threads inherit the flag and keep the env their test gave them.
if (isMainThread) {
	for (const key of Object.keys(process.env)) if (key.startsWith('AGENT_LEDGER_') || SOURCE_OVERRIDES.includes(key)) delete process.env[key]
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-test-home-'))
	process.env.HOME = home
	process.env.AGENT_LEDGER_HOME = join(home, '.agent-ledger')
	process.on('exit', () => rmSync(home, { recursive: true, force: true }))
}
