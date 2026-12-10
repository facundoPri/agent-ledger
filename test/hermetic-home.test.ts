import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import { test } from 'node:test'
import { SOURCE_OVERRIDES } from './support/hermetic-home.ts'

test('tests run against a temp home, with no override that points at real data', () => {
	assert.ok(homedir().startsWith(tmpdir()), `HOME is ${homedir()}; run tests through npm test`)
	assert.ok(process.env.AGENT_LEDGER_HOME?.startsWith(homedir()), 'the ledger home is inside the temp home')
	const leaked = Object.keys(process.env).filter((key) => (key.startsWith('AGENT_LEDGER_') && key !== 'AGENT_LEDGER_HOME') || SOURCE_OVERRIDES.includes(key))
	assert.deepEqual(leaked, [])
})
