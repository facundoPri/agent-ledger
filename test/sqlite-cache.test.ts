import assert from 'node:assert/strict'
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import type { ModelId, RequestId, ThreadId } from '../src/domain.ts'
import { CACHE_SCHEMA_VERSION, CacheStore, type CacheClaudeFileInput, resolveCacheDbPath } from '../src/store.ts'
import { syncAll, syncCache } from '../src/sync.ts'
import {
	createCacheBreakFixture,
	createClaudeFixture,
	createOrcaFixture,
	deleteDispatch,
	SENTINEL_PRIVATE,
	updateDispatchStatus,
} from './fixtures/make.ts'

function createRichToolsAndSkillsFixture(claudeDir: string): { readonly subagentPath: string } {
	const projDir = join(claudeDir, 'projects', 'proj-rich')
	const subDir = join(projDir, 'sess-rich-main', 'subagents')
	mkdirSync(subDir, { recursive: true })

	const mainListing = [
		`- alpha-skill: ${SENTINEL_PRIVATE} ${'a'.repeat(180)}`,
		`- beta-unused: ${SENTINEL_PRIVATE} ${'b'.repeat(320)}`,
	].join('\n')
	const subOnlyListing = [
		`- sub-only-skill: ${SENTINEL_PRIVATE} ${'c'.repeat(240)}`,
		`- beta-unused: ${SENTINEL_PRIVATE} ${'b'.repeat(320)}`,
	].join('\n')

	const mainLines = [
		JSON.stringify({
			type: 'attachment',
			sessionId: 'sess-rich-main',
			timestamp: '2026-11-24T13:00:00.000Z',
			attachment: {
				type: 'skill_listing',
				content: mainListing,
				skillCount: 2,
				isInitial: true,
				names: ['alpha-skill', 'beta-unused'],
			},
		}),
		JSON.stringify({
			type: 'assistant',
			sessionId: 'sess-rich-main',
			cwd: '/tmp/synthetic-rich',
			gitBranch: 'main',
			attributionSkill: 'alpha-skill',
			timestamp: '2026-11-24T13:00:01.000Z',
			message: {
				id: 'msg_rich_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5',
				content: [
					{ type: 'text', text: SENTINEL_PRIVATE },
					{
						type: 'tool_use',
						id: 'toolu_rich_skill',
						name: 'Skill',
						input: { skill: 'alpha-skill', args: SENTINEL_PRIVATE },
					},
					{
						type: 'tool_use',
						id: 'toolu_rich_bash',
						name: 'Bash',
						input: { command: `cd /tmp && /Users/synthetic/bin/vitest run | head -n 20 # ${SENTINEL_PRIVATE}` },
					},
					{
						type: 'tool_use',
						id: 'toolu_rich_mcp',
						name: 'mcp__linear__list_issues',
						input: { query: SENTINEL_PRIVATE },
					},
				],
				usage: {
					input_tokens: 500,
					cache_read_input_tokens: 20_000,
					cache_creation_input_tokens: 8_000,
					cache_creation: { ephemeral_5m_input_tokens: 8_000, ephemeral_1h_input_tokens: 0 },
					output_tokens: 400,
				},
			},
		}),
		JSON.stringify({
			type: 'user',
			sessionId: 'sess-rich-main',
			isMeta: true,
			sourceToolUseID: 'toolu_rich_skill',
			timestamp: '2026-11-24T13:00:02.000Z',
			message: {
				role: 'user',
				content: `${SENTINEL_PRIVATE} ${'k'.repeat(2_400)}`,
			},
		}),
		JSON.stringify({
			type: 'user',
			sessionId: 'sess-rich-main',
			timestamp: '2026-11-24T13:00:03.000Z',
			message: {
				role: 'user',
				content: [
					{
						type: 'tool_result',
						tool_use_id: 'toolu_rich_bash',
						content: `<persisted-output>Output too large (42.5 KB). Preview: ${SENTINEL_PRIVATE} ${'o'.repeat(2_200)}</persisted-output>`,
					},
					{
						type: 'tool_result',
						tool_use_id: 'toolu_rich_mcp',
						content: [
							{ type: 'text', text: `${SENTINEL_PRIVATE} ${'m'.repeat(1_200)}` },
							{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
						],
					},
				],
			},
		}),
		JSON.stringify({
			type: 'assistant',
			sessionId: 'sess-rich-main',
			cwd: '/tmp/synthetic-rich',
			gitBranch: 'main',
			attributionSkill: 'alpha-skill',
			timestamp: '2026-11-24T13:00:10.000Z',
			message: {
				id: 'msg_rich_002',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 200,
					cache_read_input_tokens: 28_500,
					cache_creation_input_tokens: 3_500,
					cache_creation: { ephemeral_5m_input_tokens: 3_500, ephemeral_1h_input_tokens: 0 },
					output_tokens: 250,
				},
			},
		}),
	]
	writeFileSync(join(projDir, 'sess-rich-main.jsonl'), `${mainLines.join('\n')}\n`, 'utf8')

	const subagentPath = join(subDir, 'agent-rich01.jsonl')
	const subLines = [
		JSON.stringify({
			type: 'attachment',
			sessionId: 'sess-rich-main',
			timestamp: '2026-11-24T13:00:15.000Z',
			attachment: {
				type: 'skill_listing',
				content: subOnlyListing,
				skillCount: 2,
				isInitial: true,
				names: ['sub-only-skill', 'beta-unused'],
			},
		}),
		JSON.stringify({
			type: 'assistant',
			sessionId: 'sess-rich-main',
			cwd: '/tmp/synthetic-rich',
			gitBranch: 'main',
			timestamp: '2026-11-24T13:00:16.000Z',
			message: {
				id: 'msg_rich_sub_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-sonnet-5-5',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 100,
					cache_read_input_tokens: 5_000,
					cache_creation_input_tokens: 2_000,
					cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 0 },
					output_tokens: 100,
				},
			},
		}),
	]
	writeFileSync(subagentPath, `${subLines.join('\n')}\n`, 'utf8')
	writeFileSync(
		join(subDir, 'agent-rich01.meta.json'),
		JSON.stringify({ agentType: 'Explore', toolUseId: 'toolu_rich_sub', description: SENTINEL_PRIVATE }),
		'utf8',
	)

	return { subagentPath }
}

function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-cache-test-'))
	return fn(root).finally(() => {
		rmSync(root, { recursive: true, force: true })
	})
}

async function captureCli(
	argv: readonly string[],
	syncOptions: { readonly claudeDir: string; readonly orcaDir?: string; readonly ledgerHome: string },
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
	const stdout: string[] = []
	const stderr: string[] = []
	const code = await runCli(
		argv,
		{
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		},
		syncOptions,
	)
	return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
}

function stripGeneratedAt(rawJson: string): unknown {
	const parsed = JSON.parse(rawJson) as Record<string, unknown>
	const { generatedAt: _ignored, ...rest } = parsed
	return rest
}

/** `orcaMail` reads the journal, which lives in the ledger home, so two homes can differ on it alone. */
function stripHomeState(rawJson: string): unknown {
	const { orcaMail: _mail, ...rest } = stripGeneratedAt(rawJson) as Record<string, unknown>
	return rest
}

const VIEW_COMMANDS: readonly (readonly string[])[] = [
	['--json'],
	['summary', '--json'],
	['tools', '--by', 'tool', '--json'],
	['tools', '--by', 'mcp', '--json'],
	['skills', '--json'],
	['doctor', '--json'],
]

async function assertAllViewsMatchNoCache(opts: {
	readonly claudeDir: string
	readonly ledgerHome: string
	readonly explainBreakId?: string
}): Promise<void> {
	const commands = opts.explainBreakId
		? [...VIEW_COMMANDS, ['explain', 'break', opts.explainBreakId, '--json']]
		: VIEW_COMMANDS

	for (const cmd of commands) {
		const cached = await captureCli(cmd, opts)
		const uncached = await captureCli([...cmd, '--no-cache'], opts)
		assert.equal(cached.code, uncached.code, `exit code mismatch for ${cmd.join(' ')}`)
		assert.equal(cached.stderr, '', `unexpected stderr for ${cmd.join(' ')}`)
		assert.equal(uncached.stderr, '', `unexpected stderr for ${cmd.join(' ')} --no-cache`)
		assert.deepEqual(
			stripGeneratedAt(cached.stdout),
			stripGeneratedAt(uncached.stdout),
			`cached JSON diverged from --no-cache for ${cmd.join(' ')}`,
		)
		assert.ok(!cached.stdout.includes(SENTINEL_PRIVATE), `sentinel leaked in ${cmd.join(' ')}`)
	}
}

test('rebuild and incremental sync after appending lines produce identical JSON across all views and match --no-cache', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const orcaDir = join(root, 'orca')
		const ledgerHome = join(root, 'ledger-home')
		const freshRebuildHome = join(root, 'ledger-fresh-rebuild')

		createClaudeFixture(claudeDir)
		const breakFixture = createCacheBreakFixture(claudeDir)
		createRichToolsAndSkillsFixture(claudeDir)
		createOrcaFixture(orcaDir)

		// Cold rebuild via CLI
		const cold = await captureCli(['sync', '--rebuild', '--summary'], {
			claudeDir,
			orcaDir,
			ledgerHome,
		})
		assert.equal(cold.code, 0)
		assert.equal(cold.stderr, '')
		assert.match(cold.stdout, /^cache_mode: rebuild$/m)
		assert.match(cold.stdout, new RegExp(`^cache_schema_version: ${CACHE_SCHEMA_VERSION}$`, 'm'))
		assert.match(cold.stdout, /^cache_files_removed: 0$/m)
		assert.ok(!cold.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!cold.stdout.includes(claudeDir))

		// Verify owner-only permissions and WAL mode on cache.db
		const dbPath = resolveCacheDbPath({ ledgerHome })
		assert.equal(statSync(ledgerHome).mode & 0o777, 0o700)
		assert.equal(statSync(dbPath).mode & 0o777, 0o600)

		const inspectDb = new DatabaseSync(dbPath, { readOnly: true })
		try {
			const jm = inspectDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
			assert.equal(jm.journal_mode.toLowerCase(), 'wal')
			const tables = (
				inspectDb
					.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
					.all() as { name: string }[]
			)
				.map((r) => r.name)
				.sort()
			for (const expectedTable of [
				'addition',
				'catalog',
				'catalog_entry',
				'cost_state',
				'dispatch',
				'evidence',
				'parse_error',
				'prefix_mutation',
				'request',
				'schema_version',
				'skill_invocation',
				'source_catalog',
				'source_file',
				'thread',
				'window_sample',
			]) {
				assert.ok(tables.includes(expectedTable), `missing table ${expectedTable}`)
			}
		} finally {
			inspectDb.close()
		}

		// Second sync with no changes must do zero file reparses
		const unchanged = await captureCli(['sync', '--json'], {
			claudeDir,
			orcaDir,
			ledgerHome,
		})
		assert.equal(unchanged.code, 0)
		const unchangedJson = JSON.parse(unchanged.stdout) as {
			cache: { mode: string; filesChanged: number; filesUnchanged: number; filesRemoved: number }
		}
		assert.equal(unchangedJson.cache.mode, 'incremental')
		assert.equal(unchangedJson.cache.filesChanged, 0)
		assert.equal(unchangedJson.cache.filesRemoved, 0)
		assert.ok(unchangedJson.cache.filesUnchanged > 0)

		await assertAllViewsMatchNoCache({
			claudeDir,
			ledgerHome,
			explainBreakId: breakFixture.ids.ttl5mPartialRequestId,
		})

		// Append new user + tool_result + skill_listing + assistant lines to one fixture transcript
		const appendedTranscript = join(claudeDir, 'projects', 'proj-alpha', 'sess-fork-002.jsonl')
		const appendedListing = [
			`- appended-skill: ${SENTINEL_PRIVATE} ${'z'.repeat(180)}`,
			`- alpha-skill: ${SENTINEL_PRIVATE} ${'y'.repeat(120)}`,
		].join('\n')
		const appendedLines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-fork-002',
				timestamp: '2026-11-24T11:30:00.000Z',
				attachment: {
					type: 'skill_listing',
					content: appendedListing,
					skillCount: 2,
					isInitial: false,
					names: ['appended-skill', 'alpha-skill'],
				},
			}),
			JSON.stringify({
				parentUuid: 'u2',
				sessionId: 'sess-fork-002',
				cwd: '/tmp/synthetic-workspace',
				gitBranch: 'feat-fork',
				timestamp: '2026-11-24T11:30:01.000Z',
				message: {
					role: 'user',
					content: `follow-up prompt ${SENTINEL_PRIVATE}`,
				},
				type: 'user',
			}),
			JSON.stringify({
				parentUuid: 'u3',
				sessionId: 'sess-fork-002',
				cwd: '/tmp/synthetic-workspace',
				gitBranch: 'feat-fork',
				attributionSkill: 'appended-skill',
				timestamp: '2026-11-24T11:30:05.000Z',
				message: {
					id: 'msg_fork_appended_001',
					type: 'message',
					role: 'assistant',
					model: 'claude-sonnet-5-5',
					content: [
						{ type: 'text', text: SENTINEL_PRIVATE },
						{
							type: 'tool_use',
							id: 'toolu_appended_skill',
							name: 'Skill',
							input: { skill: 'appended-skill', args: SENTINEL_PRIVATE },
						},
					],
					usage: {
						input_tokens: 150,
						cache_read_input_tokens: 100,
						cache_creation_input_tokens: 600,
						cache_creation: {
							ephemeral_5m_input_tokens: 600,
							ephemeral_1h_input_tokens: 0,
						},
						output_tokens: 120,
					},
				},
				type: 'assistant',
			}),
		]
		appendFileSync(appendedTranscript, `${appendedLines.join('\n')}\n`, 'utf8')

		// Incremental sync updates only the 1 appended file
		const incremental = await syncCache({ claudeDir, ledgerHome })
		assert.equal(incremental.mode, 'incremental')
		assert.equal(incremental.filesChanged, 1)
		assert.equal(incremental.filesRemoved, 0)

		// Fresh rebuild in a separate ledgerHome for rebuild-vs-incremental comparison
		const rebuilt = await syncCache({ claudeDir, ledgerHome: freshRebuildHome, rebuild: true })
		assert.equal(rebuilt.mode, 'rebuild')

		for (const cmd of VIEW_COMMANDS) {
			const fromIncremental = await captureCli(cmd, { claudeDir, ledgerHome })
			const fromRebuild = await captureCli(cmd, { claudeDir, ledgerHome: freshRebuildHome })
			const fromNoCache = await captureCli([...cmd, '--no-cache'], { claudeDir, ledgerHome })

			assert.equal(fromIncremental.code, fromRebuild.code)
			assert.equal(fromIncremental.code, fromNoCache.code)
			assert.deepEqual(
				stripHomeState(fromIncremental.stdout),
				stripHomeState(fromRebuild.stdout),
				`incremental diverged from rebuild on ${cmd.join(' ')}`,
			)
			assert.deepEqual(
				stripGeneratedAt(fromIncremental.stdout),
				stripGeneratedAt(fromNoCache.stdout),
				`incremental diverged from --no-cache on ${cmd.join(' ')}`,
			)
		}
	})
})

test('truncating, deleting, or updating subagent meta replaces or removes rows and prunes orphan catalogs', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')

		createClaudeFixture(claudeDir)
		const rich = createRichToolsAndSkillsFixture(claudeDir)

		const first = await syncCache({ claudeDir, ledgerHome, rebuild: true })
		assert.equal(first.mode, 'rebuild')
		await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })

		// 1) Truncate a transcript to a single request line
		const forkPath = join(claudeDir, 'projects', 'proj-alpha', 'sess-fork-002.jsonl')
		const firstLine = readFileSync(forkPath, 'utf8').split('\n')[0]!
		writeFileSync(forkPath, `${firstLine}\n`, 'utf8')

		const afterTruncate = await syncCache({ claudeDir, ledgerHome })
		assert.equal(afterTruncate.mode, 'incremental')
		assert.equal(afterTruncate.filesChanged, 1)
		assert.equal(afterTruncate.filesRemoved, 0)
		await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })

		// 2) Update subagent meta.json without touching its .jsonl file
		const subMetaPath = join(
			claudeDir,
			'projects',
			'proj-alpha',
			'sess-main-001',
			'subagents',
			'agent-sub01.meta.json',
		)
		writeFileSync(
			subMetaPath,
			JSON.stringify({
				agentType: 'CodeReviewer',
				toolUseId: 'toolu_sub_updated',
				description: SENTINEL_PRIVATE,
			}),
			'utf8',
		)

		const afterMeta = await syncCache({ claudeDir, ledgerHome })
		assert.equal(afterMeta.mode, 'incremental')
		assert.equal(afterMeta.filesChanged, 1)
		const store = new CacheStore({ ledgerHome })
		try {
			const loaded = store.loadClaudeData({ includeAdditions: false })
			const subThread = loaded.threads.find((t) => t.source === 'subagent' && t.sessionId === 'sess-main-001')
			assert.ok(subThread)
			assert.equal(subThread.agentType, 'CodeReviewer')
			assert.equal(subThread.parent?.toolUseId, 'toolu_sub_updated')
		} finally {
			store.close()
		}
		await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })

		// 3) Delete a subagent transcript that was the sole holder of a distinct skill catalog
		unlinkSync(rich.subagentPath)

		const afterDelete = await syncCache({ claudeDir, ledgerHome })
		assert.equal(afterDelete.mode, 'incremental')
		assert.equal(afterDelete.filesRemoved, 1)
		await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })
	})
})

test('open handle detects inode change after atomic rebuild and reads new data cleanly', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)

		await syncCache({ claudeDir, ledgerHome, rebuild: true })

		const openReader = new CacheStore({ ledgerHome })
		try {
			const idBefore = openReader.getHandleIdentity()
			assert.ok(idBefore !== null)
			const dataBefore = openReader.loadClaudeData({ includeAdditions: false })
			assert.equal(dataBefore.requests.length, 8)

			// Append a new request and rebuild atomically from another CacheStore while openReader stays open.
			const forkPath = join(claudeDir, 'projects', 'proj-alpha', 'sess-fork-002.jsonl')
			const newReq = JSON.stringify({
				parentUuid: 'u9',
				sessionId: 'sess-fork-002',
				cwd: '/tmp/synthetic-workspace',
				gitBranch: 'feat-fork',
				timestamp: '2026-11-24T12:00:00.000Z',
				message: {
					id: 'msg_after_rebuild',
					type: 'message',
					role: 'assistant',
					model: 'claude-sonnet-5-5',
					content: [{ type: 'text', text: SENTINEL_PRIVATE }],
					usage: {
						input_tokens: 100,
						cache_read_input_tokens: 1000,
						cache_creation_input_tokens: 0,
						output_tokens: 50,
					},
				},
				type: 'assistant',
			})
			appendFileSync(forkPath, `${newReq}\n`, 'utf8')

			const rebuilt = await syncCache({ claudeDir, ledgerHome, rebuild: true })
			assert.equal(rebuilt.mode, 'rebuild')

			// Verify no leftover temp files remain
			const leftoverTmps = readdirSync(ledgerHome).filter((name) => name.startsWith('cache.db.tmp'))
			assert.deepEqual(leftoverTmps, [])

			// Open reader detects the new inode and automatically reopens without error
			const idAfter = openReader.getHandleIdentity()
			assert.ok(idAfter !== null)
			assert.notEqual(idAfter.ino, idBefore.ino)

			const dataAfter = openReader.loadClaudeData({ includeAdditions: false })
			assert.equal(dataAfter.requests.length, 9)
			assert.ok(dataAfter.requests.some((r) => r.id === 'msg_after_rebuild'))
		} finally {
			openReader.close()
		}
	})
})

test('schema_version mismatch or corrupt cache.db triggers automatic rebuild without failing', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)

		await syncCache({ claudeDir, ledgerHome, rebuild: true })
		const dbPath = resolveCacheDbPath({ ledgerHome })

		// 1) Simulate schema version bump in-place on the same inode
		const reader = new CacheStore({ ledgerHome })
		try {
			const beforeState = reader.inspect()
			assert.equal(beforeState.kind, 'ready')

			const mutator = new DatabaseSync(dbPath)
			try {
				mutator.exec(`UPDATE schema_version SET version = ${CACHE_SCHEMA_VERSION - 1} WHERE id = 1`)
			} finally {
				mutator.close()
			}

			const mismatchState = reader.inspect()
			assert.equal(mismatchState.kind, 'schema_mismatch')
			if (mismatchState.kind === 'schema_mismatch') {
				assert.equal(mismatchState.foundVersion, CACHE_SCHEMA_VERSION - 1)
				assert.equal(mismatchState.expectedVersion, CACHE_SCHEMA_VERSION)
			}

			const recovered = await syncCache({ claudeDir, ledgerHome })
			assert.equal(recovered.mode, 'schema_rebuild')
			assert.equal(recovered.schemaVersion, CACHE_SCHEMA_VERSION)

			const afterState = reader.inspect()
			assert.equal(afterState.kind, 'ready')
			assert.equal(reader.loadClaudeData({ includeAdditions: false }).threads.length, 4)
		} finally {
			reader.close()
		}

		// 2) Simulate missing data table with valid schema_version -> unchanged sync path recovers via schema_rebuild
		const dropDb = new DatabaseSync(dbPath)
		try {
			dropDb.exec('PRAGMA foreign_keys = OFF')
			dropDb.exec('DROP TABLE request')
		} finally {
			dropDb.close()
		}
		const recoveredMissingTable = await syncCache({ claudeDir, ledgerHome })
		assert.equal(recoveredMissingTable.mode, 'schema_rebuild')
		assert.equal(recoveredMissingTable.stats.threads, 4)
		await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })

		// 3) Simulate missing data table when a transcript ALSO changed -> write-lock boundary recovers via schema_rebuild
		const forkPath = join(claudeDir, 'projects', 'proj-alpha', 'sess-fork-002.jsonl')
		appendFileSync(forkPath, '\n', 'utf8')
		const dropDb2 = new DatabaseSync(dbPath)
		try {
			dropDb2.exec('PRAGMA foreign_keys = OFF')
			dropDb2.exec('DROP TABLE request')
		} finally {
			dropDb2.close()
		}
		const recoveredWritePath = await syncCache({ claudeDir, ledgerHome })
		assert.equal(recoveredWritePath.mode, 'schema_rebuild')
		assert.equal(recoveredWritePath.stats.threads, 4)
		await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })

		// 4) Simulate corrupted cache.db bytes
		writeFileSync(dbPath, 'not-a-valid-sqlite-database', 'utf8')
		const recoveredCorrupt = await syncCache({ claudeDir, ledgerHome })
		assert.equal(recoveredCorrupt.mode, 'schema_rebuild')
		await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })
	})
})

test('unreadable subagent meta.json records per-file error and retries once permissions are restored', async (t) => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)

		const metaPath = join(
			claudeDir,
			'projects',
			'proj-alpha',
			'sess-main-001',
			'subagents',
			'agent-sub01.meta.json',
		)
		chmodSync(metaPath, 0o000)
		try {
			let denied = false
			try {
				readFileSync(metaPath, 'utf8')
			} catch (error) {
				denied = (error as NodeJS.ErrnoException).code === 'EACCES'
			}
			if (!denied) {
				t.skip('environment bypasses 0o000 read denial (e.g. root or CAP_DAC_OVERRIDE)')
				return
			}

			const first = await syncCache({ claudeDir, ledgerHome, rebuild: true })
			assert.equal(first.stats.threads, 4)
			await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })

			const store = new CacheStore({ ledgerHome })
			try {
				const before = store.loadClaudeData({ includeAdditions: false })
				const sub = before.threads.find((t) => t.source === 'subagent')
				assert.ok(sub)
				assert.equal(sub.parent, null)
				assert.ok(before.parseErrors.some((e) => e.file.endsWith('agent-sub01.meta.json')))
			} finally {
				store.close()
			}

			// Restore read permissions without modifying content (size and mtime stay unchanged)
			chmodSync(metaPath, 0o644)
			const retry = await syncCache({ claudeDir, ledgerHome })
			assert.equal(retry.mode, 'incremental')
			assert.equal(retry.filesChanged, 1)

			const storeAfter = new CacheStore({ ledgerHome })
			try {
				const after = storeAfter.loadClaudeData({ includeAdditions: false })
				const sub = after.threads.find((t) => t.source === 'subagent')
				assert.ok(sub)
				assert.equal(sub.parent?.toolUseId, 'toolu_sub_001')
				assert.equal(sub.agentType, 'Explore')
				assert.equal(
					after.parseErrors.some((e) => e.file.endsWith('agent-sub01.meta.json')),
					false,
				)
			} finally {
				storeAfter.close()
			}
			await assertAllViewsMatchNoCache({ claudeDir, ledgerHome })
		} finally {
			chmodSync(metaPath, 0o644)
		}
	})
})

test('Orca journal is ingested deterministically on incremental sync and --rebuild even after Orca prunes rows', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const orcaDir = join(root, 'orca')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)
		createOrcaFixture(orcaDir)

		const t1 = Date.UTC(2026, 10, 25, 12, 0, 0)
		const t2 = Date.UTC(2026, 10, 25, 12, 10, 0)

		const first = await syncAll({ claudeDir, orcaDir, ledgerHome, nowMs: t1 })
		assert.equal(first.cache.dispatchesCached, 3)
		assert.equal(first.cache.journalFilesSynced, 1)

		// Prune one dispatch from orchestration.db and update another
		deleteDispatch({ orcaDir, dispatchId: 'ctx_aaaaaaaaaaaa' })
		updateDispatchStatus({ orcaDir, dispatchId: 'ctx_bbbbbbbbbbbb', status: 'completed' })

		const second = await syncAll({ claudeDir, orcaDir, ledgerHome, nowMs: t2 })
		assert.equal(second.orca.appended, 1)
		assert.equal(second.cache.mode, 'incremental')
		assert.equal(second.cache.journalFilesSynced, 1)
		assert.equal(second.cache.dispatchesCached, 3)

		// Rebuild cache.db from journal alone (without touching orchestration.db)
		const rebuilt = await syncCache({ claudeDir, ledgerHome, rebuild: true })
		assert.equal(rebuilt.mode, 'rebuild')
		assert.equal(rebuilt.dispatchesCached, 3)

		const store = new CacheStore({ ledgerHome })
		try {
			const dispatches = store.loadDispatches()
			assert.equal(dispatches.length, 3)
			const pruned = dispatches.find((d) => d.id === 'ctx_aaaaaaaaaaaa')
			const updated = dispatches.find((d) => d.id === 'ctx_bbbbbbbbbbbb')
			assert.ok(pruned, 'pruned dispatch must survive rebuild via append-only journal')
			assert.ok(updated)
			assert.equal(updated.status, 'completed')
			assert.equal(updated.firstSeen, t1)
			assert.equal(updated.lastSeen, t2)
		} finally {
			store.close()
		}
	})
})

test('SENTINEL-PRIVATE never appears in any cache.db row, journal line, view output, or parse error', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const orcaDir = join(root, 'orca')
		const ledgerHome = join(root, 'ledger-home')

		createClaudeFixture(claudeDir)
		createRichToolsAndSkillsFixture(claudeDir)
		createOrcaFixture(orcaDir, { includeCorruptSessionJson: true })

		const syncRes = await captureCli(['sync', '--rebuild', '--summary'], {
			claudeDir,
			orcaDir,
			ledgerHome,
		})
		assert.equal(syncRes.code, 0)
		assert.ok(!syncRes.stdout.includes(SENTINEL_PRIVATE))

		// Scan every row of every table in cache.db
		const dbPath = resolveCacheDbPath({ ledgerHome })
		const db = new DatabaseSync(dbPath, { readOnly: true })
		try {
			const tables = db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
				.all() as { name: string }[]
			assert.ok(tables.length >= 10)
			for (const { name } of tables) {
				const rows = db.prepare(`SELECT * FROM "${name}"`).all()
				const serialized = JSON.stringify(rows)
				assert.ok(
					!serialized.includes(SENTINEL_PRIVATE),
					`SENTINEL-PRIVATE leaked into cache.db table ${name}`,
				)
			}

			// Verify parse_error rows record only { file, line, error_name } without e.message text
			const parseErrors = db.prepare('SELECT file, line, error_name FROM parse_error').all() as {
				file: string
				line: number
				error_name: string
			}[]
			assert.ok(parseErrors.length >= 1)
			for (const err of parseErrors) {
				assert.ok(!err.file.includes(SENTINEL_PRIVATE))
				assert.ok(!err.error_name.includes(SENTINEL_PRIVATE))
				assert.ok(!err.error_name.includes('Unexpected'))
			}
		} finally {
			db.close()
		}

		// Also inspect raw database file bytes and journal NDJSON files to ensure sentinel is nowhere on disk
		const rawDbText = readFileSync(dbPath, 'latin1')
		assert.ok(!rawDbText.includes(SENTINEL_PRIVATE), 'SENTINEL-PRIVATE found in raw cache.db bytes')

		const journalDir = join(ledgerHome, 'journal')
		const journalFiles = readdirSync(journalDir).filter((name) => name.endsWith('.ndjson'))
		assert.ok(journalFiles.length >= 1, 'expected at least one Orca journal file')
		let journalBytes = 0
		for (const journalFile of journalFiles) {
			const content = readFileSync(join(journalDir, journalFile), 'utf8')
			journalBytes += content.length
			assert.ok(
				!content.includes(SENTINEL_PRIVATE),
				`SENTINEL-PRIVATE leaked into journal file ${journalFile}`,
			)
		}
		assert.ok(journalBytes > 0, 'expected non-empty Orca journal output')

		// Verify CLI flag validation for new PR 7 options
		const badSync = await captureCli(['sync', '--orca', '--rebuild'], {
			claudeDir,
			orcaDir,
			ledgerHome,
		})
		assert.equal(badSync.code, 2)
		assert.match(badSync.stderr, /Cannot combine --orca and --rebuild/)

		const badDoctor = await captureCli(['doctor', '--runtime', '--no-cache'], {
			claudeDir,
			orcaDir,
			ledgerHome,
		})
		assert.equal(badDoctor.code, 2)
		assert.match(badDoctor.stderr, /Cannot combine --runtime and --no-cache/)
	})
})

test('handles empty Claude directory and concurrent incremental sync + atomic rebuild safely', async () => {
	await withTempDir(async (root) => {
		const emptyClaudeDir = join(root, 'empty-claude')
		const emptyLedgerHome = join(root, 'empty-ledger')
		mkdirSync(emptyClaudeDir, { recursive: true })

		const emptyRes = await syncCache({ claudeDir: emptyClaudeDir, ledgerHome: emptyLedgerHome, rebuild: true })
		assert.equal(emptyRes.mode, 'rebuild')
		assert.equal(emptyRes.filesScanned, 0)
		assert.equal(emptyRes.stats.threads, 0)
		assert.equal(emptyRes.stats.requests, 0)
		await assertAllViewsMatchNoCache({ claudeDir: emptyClaudeDir, ledgerHome: emptyLedgerHome })

		// Concurrent rebuild + incremental sync + open reader on populated fixture
		const claudeDir = join(root, 'concurrent-claude')
		const ledgerHome = join(root, 'concurrent-ledger')
		createClaudeFixture(claudeDir)
		await syncCache({ claudeDir, ledgerHome, rebuild: true })

		const reader = new CacheStore({ ledgerHome })
		try {
			const [r1, r2, r3] = await Promise.all([
				syncCache({ claudeDir, ledgerHome, rebuild: true }),
				syncCache({ claudeDir, ledgerHome }),
				Promise.resolve().then(() => reader.loadClaudeData({ includeAdditions: false })),
			])
			assert.equal(r1.stats.threads, 4)
			assert.equal(r2.stats.threads, 4)
			assert.equal(r3.threads.length, 4)
			assert.equal(reader.loadClaudeData({ includeAdditions: false }).threads.length, 4)
		} finally {
			reader.close()
		}
	})
})

const V2_COLUMNS = {
	thread: ['repo_key', 'repo_resolution', 'worktree'],
	request: ['effort', 'thinking_ms'],
	tool_span: ['cls', 'mcp_tool', 'chain', 'shape', 'permission_source', 'permission_wait_ms', 'input_chars'],
	skill_invocation: ['via'],
	window_sample: ['limit_id', 'plan_type', 'credits_json'],
} as const

const ZERO_STATS = {
	listingsSeen: 0,
	comparedListings: 0,
	parsedEntries: 0,
	expectedNames: 0,
	comparedEntries: 0,
	mismatchedListings: 0,
	mismatchedEntries: 0,
}

function syntheticFile(path: string, thread: ThreadId, v2: boolean): CacheClaudeFileInput {
	const request = {
		id: `r-${path}` as RequestId,
		thread,
		seq: 0,
		segment: 0,
		at: 1_000,
		model: 'claude-synthetic' as ModelId,
		tokens: { uncached: 1, cacheRead: 2, cacheWrite5m: 3, cacheWrite1h: 4, output: 5, reasoning: 0 },
		usageTrust: 'exact' as const,
		skill: null,
		branch: null,
		cwd: null,
		replayOf: null,
		window: null,
	}
	const span = {
		thread,
		toolUseId: `tu-${path}`,
		tool: 'Bash',
		program: 'git',
		sub: 'status',
		start: 1_000,
		end: 1_500,
		background: false,
		resultChars: 10,
		isError: false,
		subagentType: null,
		subagentModel: null,
	}
	const sample = {
		provider: 'codex' as const,
		account: 'acct',
		windowMinutes: 300 as const,
		at: 1_000,
		usedPercent: 12.5,
		resetsAt: 9_000,
		source: 'codex_rollout' as const,
	}
	return {
		sourcePath: path,
		size: 1,
		mtimeMs: 1,
		metaSize: null,
		metaMtimeMs: null,
		thread: {
			id: thread,
			provider: 'claude',
			sessionId: `s-${path}`,
			parent: null,
			agentType: null,
			source: 'main',
			startedAt: 1_000,
			file: path,
			...(v2 ? { repoKey: 'repo-a', repoResolution: 'git' as const, worktree: 'wt-a' } : {}),
		},
		requests: [v2 ? { ...request, effort: 'xhigh', thinkingMs: 2_500 } : request],
		additions: [],
		catalogs: [],
		skillInvocations: [{ thread, seq: 0, name: 'synthetic-skill', toolUseId: null, ...(v2 ? { via: 'slash' as const } : {}) }],
		catalogStats: ZERO_STATS,
		prefixMutations: [],
		costStates: [],
		timeline: {
			toolSpans: [
				v2
					? { ...span, cls: 'vcs', mcpTool: 'save_issue', chain: false, shape: 'git status --short', permissionSource: 'human', permissionWaitMs: 4_200, inputChars: 237 }
					: span,
				...(v2 ? [{ ...span, toolUseId: `tu2-${path}`, chain: true }] : []),
			],
			wakes: [],
			compactions: [],
			errors: [],
			outOfOrder: 0,
		},
		parseErrors: [],
		windowSamples: [
			v2 ? { ...sample, source: 'statusline' as const, limitId: 'limit-1', planType: 'plus', creditsJson: '{"balance":"1"}' } : sample,
		],
	}
}

test('a rebuilt cache holds every v2 column and leaves it NULL when no adapter sets it', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)
		await syncCache({ claudeDir, ledgerHome, rebuild: true })
		const db = new DatabaseSync(resolveCacheDbPath({ ledgerHome }), { readOnly: true })
		try {
			const version = db.prepare('SELECT version FROM schema_version WHERE id = 1').get() as { version: number }
			assert.equal(version.version, CACHE_SCHEMA_VERSION)
			for (const [table, columns] of Object.entries(V2_COLUMNS)) {
				const present = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
				for (const column of columns) {
					assert.ok(present.includes(column), `${table}.${column} exists`)
					// #85: every thread gets a resolution, `none` for a session outside any repo.
					if (table === 'thread' && column === 'repo_resolution') continue
					// #82: the Claude adapter writes `unknown` when a transcript has no effort. Its other facts need a Bash call
					// or a slash skill, which this fixture lacks, so they stay NULL here; test/claude-core.test.ts covers them.
					if (table === 'request' && column === 'effort') continue
					// #174: every Claude tool call carries the length of its arguments.
					if (table === 'tool_span' && column === 'input_chars') continue
					const filled = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IS NOT NULL`).get() as { n: number }
					assert.equal(filled.n, 0, `${table}.${column} is NULL after a rebuild`)
				}
			}
			const rows = db.prepare('SELECT COUNT(*) AS n FROM request').get() as { n: number }
			assert.ok(rows.n > 0, 'the fixture wrote requests')
			const efforts = db.prepare('SELECT DISTINCT effort FROM request').all() as { effort: string | null }[]
			assert.deepEqual(
				efforts.map((row) => row.effort),
				['unknown'],
			)
		} finally {
			db.close()
		}
	})
})

test('a sync at an older schema leaves a newer cache alone instead of rebuilding it down', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)
		await syncCache({ claudeDir, ledgerHome, rebuild: true })
		const dbPath = resolveCacheDbPath({ ledgerHome })
		const newer = new DatabaseSync(dbPath)
		try {
			newer.exec(`UPDATE schema_version SET version = ${CACHE_SCHEMA_VERSION + 1} WHERE id = 1`)
		} finally {
			newer.close()
		}
		await assert.rejects(syncCache({ claudeDir, ledgerHome }), { name: 'CacheSchemaNewerError' })
		const db = new DatabaseSync(dbPath, { readOnly: true })
		try {
			const row = db.prepare('SELECT version FROM schema_version WHERE id = 1').get() as { version: number }
			assert.equal(row.version, CACHE_SCHEMA_VERSION + 1, 'the newer cache keeps its version')
		} finally {
			db.close()
		}
		const forced = await syncCache({ claudeDir, ledgerHome, rebuild: true })
		assert.equal(forced.mode, 'rebuild', 'an explicit --rebuild still replaces it')
	})
})

test('a rebuild rechecks under the lock and leaves a newer cache published during the build', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)
		await syncCache({ claudeDir, ledgerHome, rebuild: true })
		const dbPath = resolveCacheDbPath({ ledgerHome })
		const setVersion = (version: number) => {
			const db = new DatabaseSync(dbPath)
			try {
				db.exec(`UPDATE schema_version SET version = ${version} WHERE id = 1`)
			} finally {
				db.close()
			}
		}
		const store = new CacheStore({ ledgerHome })
		try {
			await assert.rejects(
				store.rebuildWith(() => setVersion(CACHE_SCHEMA_VERSION + 1)),
				{ name: 'CacheSchemaNewerError' },
			)
		} finally {
			store.close()
		}
		const db = new DatabaseSync(dbPath, { readOnly: true })
		try {
			const row = db.prepare('SELECT version FROM schema_version WHERE id = 1').get() as { version: number }
			assert.equal(row.version, CACHE_SCHEMA_VERSION + 1, 'the cache published during the build stays')
		} finally {
			db.close()
		}
		assert.deepEqual(readdirSync(ledgerHome).filter((name) => name.startsWith('cache.db.tmp.')), [], 'no temp build is left behind')
		const forced = await syncCache({ claudeDir, ledgerHome, rebuild: true })
		assert.equal(forced.mode, 'rebuild', 'the lock was released')
	})
})

test('a cache written at the previous schema version rebuilds with the v2 columns', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)
		await syncCache({ claudeDir, ledgerHome, rebuild: true })
		const dbPath = resolveCacheDbPath({ ledgerHome })
		const old = new DatabaseSync(dbPath)
		try {
			old.exec('ALTER TABLE thread DROP COLUMN repo_key; ALTER TABLE request DROP COLUMN effort')
			old.exec(`UPDATE schema_version SET version = ${CACHE_SCHEMA_VERSION - 1} WHERE id = 1`)
		} finally {
			old.close()
		}
		const result = await syncCache({ claudeDir, ledgerHome })
		assert.equal(result.mode, 'schema_rebuild')
		const db = new DatabaseSync(dbPath, { readOnly: true })
		try {
			assert.doesNotThrow(() => db.prepare('SELECT repo_key FROM thread').all())
			assert.doesNotThrow(() => db.prepare('SELECT effort FROM request').all())
		} finally {
			db.close()
		}
	})
})

test('the store writes the v2 fields an adapter sets and reads them back; unset fields stay absent', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		mkdirSync(claudeDir)
		const store = new CacheStore({ ledgerHome: join(root, 'ledger-home') })
		try {
			await syncCache({ store, claudeDir, includeJournal: false })
			await store.withWriteLock(async (writer) => {
				writer.replaceClaudeFile(syntheticFile('with-v2', 'thread-v2' as ThreadId, true))
				writer.replaceClaudeFile(syntheticFile('without-v2', 'thread-plain' as ThreadId, false))
			})
			const data = store.loadClaudeData({ includeTimeline: true })
			const byThread = <T extends { readonly thread: ThreadId }>(rows: readonly T[], id: string) =>
				rows.filter((row) => row.thread === id)
			const thread = data.threads.find((t) => t.id === 'thread-v2')!
			assert.equal(thread.repoKey, 'repo-a')
			assert.equal(thread.repoResolution, 'git')
			assert.equal(thread.worktree, 'wt-a')
			assert.equal(byThread(data.requests, 'thread-v2')[0]!.effort, 'xhigh')
			assert.equal(byThread(data.requests, 'thread-v2')[0]!.thinkingMs, 2_500)
			assert.deepEqual(
				byThread(data.skillInvocations, 'thread-v2').map((s) => s.via),
				['slash'],
			)
			const span = byThread(data.timeline.toolSpans, 'thread-v2')[0]!
			assert.equal(span.cls, 'vcs')
			assert.equal(span.mcpTool, 'save_issue')
			assert.equal(span.chain, false)
			assert.equal(byThread(data.timeline.toolSpans, 'thread-v2')[1]!.chain, true)
			assert.equal(span.shape, 'git status --short')
			assert.equal(span.permissionSource, 'human')
			assert.equal(span.permissionWaitMs, 4_200)
			assert.equal(span.inputChars, 237)
			const sample = store.loadWindowSamples().find((s) => s.source === 'statusline')!
			assert.equal(sample.limitId, 'limit-1')
			assert.equal(sample.planType, 'plus')
			assert.equal(sample.creditsJson, '{"balance":"1"}')

			const plain = data.threads.find((t) => t.id === 'thread-plain')!
			for (const key of ['repoKey', 'repoResolution', 'worktree']) assert.ok(!(key in plain), `thread.${key} absent`)
			for (const key of ['effort', 'thinkingMs']) assert.ok(!(key in byThread(data.requests, 'thread-plain')[0]!), `request.${key} absent`)
			assert.ok(!('via' in byThread(data.skillInvocations, 'thread-plain')[0]!), 'skill.via absent')
			const plainSpan = byThread(data.timeline.toolSpans, 'thread-plain')[0]!
			for (const key of ['cls', 'mcpTool', 'chain', 'shape', 'permissionSource', 'permissionWaitMs', 'inputChars']) assert.ok(!(key in plainSpan), `span.${key} absent`)
			const plainSample = store.loadWindowSamples().find((s) => s.source === 'codex_rollout')!
			for (const key of ['limitId', 'planType', 'creditsJson']) assert.ok(!(key in plainSample), `sample.${key} absent`)
		} finally {
			store.close()
		}
	})
})

test('a schema bump drops a vanished transcript exactly as an ordinary sync does, so the bump loses no history of its own', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const plain = join(root, 'plain-home')
		const bumped = join(root, 'bumped-home')
		createClaudeFixture(claudeDir)
		await syncCache({ claudeDir, ledgerHome: plain, rebuild: true })
		await syncCache({ claudeDir, ledgerHome: bumped, rebuild: true })
		const threadIds = (ledgerHome: string): string[] => {
			const store = new CacheStore({ ledgerHome })
			try {
				return store.loadClaudeData({ includeAdditions: false }).threads.map((t) => t.id).sort()
			} finally {
				store.close()
			}
		}
		const before = threadIds(bumped)
		const old = new DatabaseSync(resolveCacheDbPath({ ledgerHome: bumped }))
		try {
			old.exec(`UPDATE schema_version SET version = ${CACHE_SCHEMA_VERSION - 1} WHERE id = 1`)
		} finally {
			old.close()
		}
		const gone = readdirSync(claudeDir, { recursive: true }).map(String).find((p) => p.endsWith('.jsonl'))!
		unlinkSync(join(claudeDir, gone))

		const ordinary = await syncCache({ claudeDir, ledgerHome: plain })
		const rebuilt = await syncCache({ claudeDir, ledgerHome: bumped })
		assert.equal(ordinary.mode, 'incremental')
		assert.equal(rebuilt.mode, 'schema_rebuild')
		assert.ok(threadIds(plain).length < before.length, 'an ordinary sync already drops the rows of a transcript gone from disk')
		assert.deepEqual(threadIds(bumped), threadIds(plain), 'the bump keeps nothing an ordinary sync would drop and drops nothing more')
	})
})

test('a cache from before #105 is rebuilt on the next sync, so a free word kept in tool_span.sub does not survive', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)
		await syncCache({ claudeDir, ledgerHome, rebuild: true })
		const db = new DatabaseSync(resolveCacheDbPath({ ledgerHome }))
		try {
			db.exec('PRAGMA foreign_keys = OFF')
			const span = db.prepare('SELECT thread FROM tool_span LIMIT 1').get() as { thread: string } | undefined
			const thread = span?.thread ?? (db.prepare('SELECT id FROM thread LIMIT 1').get() as { id: string }).id
			if (span === undefined) {
				db.prepare(
					`INSERT INTO tool_span (thread, ord, tool_use_id, tool, program, sub, start_at, background, result_chars, is_error)
					 VALUES (?, 9999, 'SENTINEL-PRIVATE', 'exec_command', 'git', 'SENTINEL-PRIVATE', 1, 0, 0, 0)`,
				).run(thread)
			} else {
				db.exec("UPDATE tool_span SET sub = 'SENTINEL-PRIVATE'")
			}
			db.exec(`UPDATE schema_version SET version = ${CACHE_SCHEMA_VERSION - 1} WHERE id = 1`)
		} finally {
			db.close()
		}
		const synced = await syncCache({ claudeDir, ledgerHome })
		assert.equal(synced.mode, 'schema_rebuild')
		const after = new DatabaseSync(resolveCacheDbPath({ ledgerHome }))
		try {
			const left = after.prepare("SELECT COUNT(*) AS n FROM tool_span WHERE sub LIKE '%SENTINEL%' OR tool_use_id LIKE '%SENTINEL%'").get() as { n: number }
			assert.equal(left.n, 0)
		} finally {
			after.close()
		}
	})
})

test('a cache from before #247 is rebuilt on the next sync, and each Claude Wake comes back with the end of its turn', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		createClaudeFixture(claudeDir)
		await syncCache({ claudeDir, ledgerHome, rebuild: true })
		const db = new DatabaseSync(resolveCacheDbPath({ ledgerHome }))
		try {
			db.exec('UPDATE wake SET end_at = NULL')
			db.exec(`UPDATE schema_version SET version = ${CACHE_SCHEMA_VERSION - 1} WHERE id = 1`)
		} finally {
			db.close()
		}
		const synced = await syncCache({ claudeDir, ledgerHome })
		assert.equal(synced.mode, 'schema_rebuild')
		const after = new DatabaseSync(resolveCacheDbPath({ ledgerHome }))
		try {
			const rows = after.prepare('SELECT at, end_at FROM wake').all() as { at: number; end_at: number | null }[]
			assert.ok(rows.length > 0)
			for (const row of rows) assert.ok(row.end_at !== null && row.end_at >= row.at)
		} finally {
			after.close()
		}
	})
})
