import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { linkClaudeSkills } from '../scripts/link-claude-skills.ts'

function repoWithSkills(names: readonly string[]): string {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-skills-'))
	for (const name of names) {
		mkdirSync(join(root, '.agents', 'skills', name), { recursive: true })
		writeFileSync(join(root, '.agents', 'skills', name, 'SKILL.md'), `# ${name}\n`)
	}
	return root
}

test('links every bundled skill from .claude/skills, and a second run changes nothing', () => {
	const root = repoWithSkills(['arena', 'tdd'])
	try {
		assert.deepEqual(linkClaudeSkills(root), { linked: ['arena', 'tdd'], removed: [] })
		assert.equal(readFileSync(join(root, '.claude', 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd\n')
		if (process.platform !== 'win32') assert.equal(readlinkSync(join(root, '.claude', 'skills', 'arena')), join('..', '..', '.agents', 'skills', 'arena'))
		assert.deepEqual(linkClaudeSkills(root), { linked: [], removed: [] })
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('removes links to skills that are gone, repoints wrong links, and keeps a real folder of your own', () => {
	const root = repoWithSkills(['arena'])
	try {
		mkdirSync(join(root, '.claude', 'skills', 'mine'), { recursive: true })
		symlinkSync(join('..', '..', '.agents', 'skills', 'gone'), join(root, '.claude', 'skills', 'gone'), 'dir')
		symlinkSync(join(root, '.claude', 'skills', 'mine'), join(root, '.claude', 'skills', 'arena'), 'dir')
		assert.deepEqual(linkClaudeSkills(root), { linked: ['arena'], removed: ['gone'] })
		assert.equal(existsSync(join(root, '.claude', 'skills', 'arena', 'SKILL.md')), true)
		assert.equal(lstatSync(join(root, '.claude', 'skills', 'mine')).isDirectory(), true)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('the repository commits no symlinks, so Orca can install the plugin from a tag', () => {
	const tree = execFileSync('git', ['ls-files', '-s'], { encoding: 'utf8' })
	const links = tree.split('\n').filter((line) => line.startsWith('120000 ') || line.startsWith('160000 '))
	assert.deepEqual(links, [])
})
