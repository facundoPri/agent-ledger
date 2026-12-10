import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { resolveLedgerHome } from '../src/store.ts'

test('tests run against a temp home, never the real ~/.agent-ledger', () => {
	assert.ok(homedir().startsWith(tmpdir()), `HOME is ${homedir()}; run tests through npm test`)
	assert.equal(resolveLedgerHome(), join(homedir(), '.agent-ledger'))
})
