import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { archiveProblems, isPackaged, packRelease, REQUIRED_FILES } from '../scripts/pack-release.ts'

test('isPackaged keeps the plugin and CLI files and drops tests and docs', () => {
	assert.equal(isPackaged('src/cli.ts'), true)
	assert.equal(isPackaged('LICENSE'), true)
	assert.equal(isPackaged('src/plugin/worker.test.ts'), false)
	assert.equal(isPackaged('test/store.test.ts'), false)
	assert.equal(isPackaged('docs/design/v2-screens.md'), false)
	assert.equal(isPackaged('web/main.tsx'), false)
})

test('archiveProblems names missing files and forbidden folders', () => {
	assert.deepEqual(archiveProblems(REQUIRED_FILES), [])
	assert.deepEqual(archiveProblems([...REQUIRED_FILES, 'docs/a.md', 'src/.orca/types/x.d.ts']), ['must not be packed: docs/a.md', 'must not be packed: src/.orca/types/x.d.ts'])
	assert.deepEqual(archiveProblems(REQUIRED_FILES.filter((file) => file !== 'src/cli.ts')), ['missing src/cli.ts'])
})

test('packRelease builds an archive that passes its own check', () => {
	const out = mkdtempSync(join(tmpdir(), 'agent-ledger-pack-test-'))
	try {
		const { archive, entries } = packRelease(out)
		assert.match(archive, /agent-ledger-\d+\.\d+\.\d+.*\.tgz$/)
		assert.deepEqual(archiveProblems(entries), [])
	} finally {
		rmSync(out, { recursive: true, force: true })
	}
})
