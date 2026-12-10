import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMainThread } from 'node:worker_threads'

// Loaded with --import before every test file, so no test reads the developer's ~/.agent-ledger, prices.local.json or agent logs.
// Worker threads inherit the flag and keep the env their test gave them.
if (isMainThread) {
	const home = mkdtempSync(join(tmpdir(), 'agent-ledger-test-home-'))
	process.env.HOME = home
	process.env.AGENT_LEDGER_HOME = join(home, '.agent-ledger')
	process.on('exit', () => rmSync(home, { recursive: true, force: true }))
}
