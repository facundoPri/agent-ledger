import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { defaultCodexRoots } from '../src/adapters/codex.ts'
import { resolveOrcaDir } from '../src/adapters/orca.ts'
import { codexbarHistoryDir, orcaUserDataDir } from '../src/adapters/platform-paths.ts'
import { readRepoRoots } from '../src/repo-roots.ts'

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

test('macOS paths are the ones the code used before the platform split', () => {
	const home = '/Users/someone'
	const env = {}
	assert.equal(orcaUserDataDir({ platform: 'darwin', home, env }), '/Users/someone/Library/Application Support/orca')
	assert.equal(resolveOrcaDir(undefined, env, 'darwin', home), '/Users/someone/Library/Application Support/orca')
	assert.equal(codexbarHistoryDir({ platform: 'darwin', home, env }), '/Users/someone/Library/Application Support/com.steipete.codexbar/history')
	assert.deepEqual(
		defaultCodexRoots(home, env, 'darwin').map((r) => r.dir),
		[
			'/Users/someone/.codex/sessions',
			'/Users/someone/.codex/archived_sessions',
			'/Users/someone/.codex/multica-sessions',
			'/Users/someone/Library/Application Support/orca/codex-runtime-home/home/sessions',
		],
	)
})

test('Linux uses XDG_CONFIG_HOME when absolute, else ~/.config', () => {
	assert.equal(orcaUserDataDir({ platform: 'linux', home: '/home/u', env: { XDG_CONFIG_HOME: '/cfg' } }), '/cfg/orca')
	assert.equal(orcaUserDataDir({ platform: 'linux', home: '/home/u', env: { XDG_CONFIG_HOME: 'relative' } }), '/home/u/.config/orca')
	assert.equal(orcaUserDataDir({ platform: 'linux', home: '/home/u', env: {} }), '/home/u/.config/orca')
})

test('Windows uses APPDATA, else the roaming folder under home', () => {
	assert.equal(orcaUserDataDir({ platform: 'win32', home: 'C:\\Users\\u', env: { APPDATA: 'D:\\Roaming' } }), 'D:\\Roaming\\orca')
	assert.equal(orcaUserDataDir({ platform: 'win32', home: 'C:\\Users\\u', env: {} }), 'C:\\Users\\u\\AppData\\Roaming\\orca')
})

test("AGENT_LEDGER_ORCA_DIR wins on every platform and Orca's Codex home derives from it", () => {
	for (const platform of ['darwin', 'linux', 'win32'] as const) {
		const env = { AGENT_LEDGER_ORCA_DIR: '/custom/orca' }
		assert.equal(resolveOrcaDir(undefined, env, platform, '/home/u'), '/custom/orca')
		const orca = defaultCodexRoots('/home/u', env, platform).find((r) => r.label === 'orca')
		assert.equal(orca?.dir, join('/custom/orca', 'codex-runtime-home', 'home', 'sessions'))
	}
	assert.equal(defaultCodexRoots('/home/u', {}, 'linux').find((r) => r.label === 'orca')?.dir, '/home/u/.config/orca/codex-runtime-home/home/sessions')
})

test('there is no CodexBar history folder off macOS', () => {
	assert.equal(codexbarHistoryDir({ platform: 'linux', home: '/home/u', env: {} }), null)
	assert.equal(codexbarHistoryDir({ platform: 'win32', home: 'C:\\Users\\u', env: {} }), null)
})

test('every Orca profile is read, the default first, and a repo listed twice counts once', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ledger-profiles-'))
	try {
		const write = (profile: string, repos: unknown) => {
			mkdirSync(join(dir, 'profiles', profile), { recursive: true })
			writeFileSync(join(dir, 'profiles', profile, 'orca-data.json'), JSON.stringify({ repos }))
		}
		write('alpha', [
			{ displayName: 'shared', path: '/other/shared' },
			{ displayName: 'beta-only', path: '/r/beta' },
		])
		write('local-default', [
			{ displayName: 'shared', path: '/r/shared' },
			{ displayName: 'main', path: '/r/main' },
		])
		write('broken-profile', 'not-a-list')
		assert.deepEqual(readRepoRoots(dir), [
			{ name: 'shared', path: '/r/shared' },
			{ name: 'main', path: '/r/main' },
			{ name: 'beta-only', path: '/r/beta' },
		])
		assert.deepEqual(readRepoRoots(join(dir, 'missing')), [])
		write('local-default', [
			{ displayName: 'twin', path: '/r/one' },
			{ displayName: 'twin', path: '/r/two' },
			{ displayName: 'same-path', path: '/r/one' },
		])
		rmSync(join(dir, 'profiles', 'alpha'), { recursive: true })
		assert.deepEqual(readRepoRoots(dir), [
			{ name: 'twin', path: '/r/one' },
			{ name: 'twin', path: '/r/two' },
			{ name: 'same-path', path: '/r/one' },
		])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('with no Orca installed the CLI runs and says nothing about Orca', () => {
	const home = mkdtempSync(join(tmpdir(), 'ledger-noorca-'))
	try {
		const claude = join(home, 'claude')
		mkdirSync(claude)
		const env = {
			PATH: process.env.PATH ?? '',
			HOME: home,
			USERPROFILE: home,
			APPDATA: join(home, 'AppData'),
			XDG_CONFIG_HOME: join(home, '.config'),
			AGENT_LEDGER_HOME: join(home, 'ledger'),
			AGENT_LEDGER_CLAUDE_DIR: claude,
			AGENT_LEDGER_CODEX_HOME: home,
		}
		for (const args of [['sync'], ['--summary']]) {
			const run = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' })
			assert.equal(run.status, 0, run.stderr)
			assert.equal(run.stderr, '')
			// `sync` prints zeroed orca_* counters; what must not appear is a complaint about a missing Orca.
			assert.doesNotMatch(run.stdout, /orca[^\n]*(not found|missing|does not exist|not installed|warning)/i)
		}
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})
