import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
	extractBashProgramKey,
	extractMcpServerKey,
	parsePersistedOutputBytes,
	readClaudeCorpus,
} from '../src/adapters/claude.ts'
import { runCli } from '../src/cli.ts'
import type { Addition, ModelId, Request, RequestId, Thread, ThreadId } from '../src/domain.ts'
import { analyzeLedger, fitCharsPerTokenRatios } from '../src/engine/ledger.ts'
import { analyzeTools } from '../src/engine/tools.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { syncClaude } from '../src/sync.ts'
import { buildDoctorView, buildToolsView, type DoctorView, type ToolsView } from '../src/views.ts'
import { createCacheBreakFixture, createClaudeFixture, SENTINEL_PRIVATE } from './fixtures/make.ts'

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-pr5-test-'))
	return fn(dir).finally(() => {
		rmSync(dir, { recursive: true, force: true })
	})
}

function makeThread(id: string, source: 'main' | 'subagent' = 'main'): Thread {
	return {
		id: id as ThreadId,
		provider: 'claude',
		sessionId: id,
		parent: null,
		agentType: null,
		source,
		startedAt: Date.UTC(2026, 10, 24, 10, 0, 0),
		file: `proj/${id}.jsonl`,
	}
}

function makeRequest(params: {
	readonly id: string
	readonly thread: string
	readonly seq: number
	readonly segment?: number
	readonly at: number
	readonly model?: string
	readonly uncached?: number
	readonly cacheRead?: number
	readonly cacheWrite5m?: number
	readonly cacheWrite1h?: number
	readonly output?: number
	readonly usageTrust?: 'exact' | 'partial'
	readonly replayOf?: string | null
	readonly nonThinkingOutputChars?: number
}): Request {
	return {
		id: params.id as RequestId,
		thread: params.thread as ThreadId,
		seq: params.seq,
		segment: params.segment ?? 0,
		at: params.at,
		model: (params.model ?? 'claude-opus-5-5') as ModelId,
		tokens: {
			uncached: params.uncached ?? 0,
			cacheRead: params.cacheRead ?? 0,
			cacheWrite5m: params.cacheWrite5m ?? 0,
			cacheWrite1h: params.cacheWrite1h ?? 0,
			output: params.output ?? 0,
			reasoning: 0,
		},
		usageTrust: params.usageTrust ?? 'exact',
		skill: null,
		branch: 'main',
		cwd: '/tmp/synthetic',
		replayOf: (params.replayOf ?? null) as RequestId | null,
		window: null,
		nonThinkingOutputChars: params.nonThinkingOutputChars,
	}
}

function makeAddition(params: {
	readonly thread: string
	readonly seq: number
	readonly kind: Addition['kind']
	readonly name?: string | null
	readonly key?: string | null
	readonly toolUseId?: string | null
	readonly chars: number
	readonly callChars?: number
	readonly image?: boolean
	readonly persisted?: boolean
	readonly piped?: boolean
	readonly persistedBytes?: number | null
}): Addition {
	return {
		thread: params.thread as ThreadId,
		seq: params.seq,
		kind: params.kind,
		name: params.name ?? null,
		key: params.key ?? null,
		toolUseId: params.toolUseId ?? null,
		chars: params.chars,
		callChars: params.callChars ?? 0,
		image: params.image ?? false,
		persisted: params.persisted ?? false,
		...(params.piped !== undefined ? { piped: params.piped } : {}),
		...(params.persistedBytes !== undefined ? { persistedBytes: params.persistedBytes } : {}),
	}
}

test('single-addition step gets exact tokens and multi-addition step splits by chars / fitted ratio (allocated)', () => {
	const snapshots = loadPriceSnapshots()
	const thread = makeThread('t-alloc')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)

	// Step 0: P(0) = 10,000, O(0) = 500
	// Step 1: P(1) = 13,500 -> appended(1) = 13,500 - 10,000 - 500 = 3,000 (single tool_result with 6,000 chars -> fitted ratio = 2.0)
	// Step 2: P(2) = 18,500 (O(1) = 1,000) -> appended(2) = 18,500 - 13,500 - 1,000 = 4,000
	//         Two tool_results: 6,000 chars and 2,000 chars -> 3:1 split -> 3,000 and 1,000 (allocated)
	// Step 3: partial usageTrust (gpt-5.3-codex-spark, not on the price page) -> excluded from ratio fit, receives estimated tokens
	const requests: Request[] = [
		makeRequest({
			id: 'r0',
			thread: 't-alloc',
			seq: 0,
			at: baseAt,
			cacheWrite5m: 10_000,
			output: 500,
			nonThinkingOutputChars: 1_000,
		}),
		makeRequest({
			id: 'r1',
			thread: 't-alloc',
			seq: 1,
			at: baseAt + 30_000,
			cacheRead: 10_000,
			cacheWrite5m: 3_500,
			output: 1_000,
			nonThinkingOutputChars: 1_000,
		}),
		makeRequest({
			id: 'r2',
			thread: 't-alloc',
			seq: 2,
			at: baseAt + 60_000,
			cacheRead: 13_500,
			cacheWrite5m: 5_000,
			output: 200,
		}),
		makeRequest({
			id: 'r3',
			thread: 't-alloc',
			seq: 3,
			at: baseAt + 90_000,
			model: 'gpt-5.3-codex-spark',
			usageTrust: 'partial',
			uncached: 20_000,
			output: 100,
		}),
	]

	const additions: Addition[] = [
		makeAddition({ thread: 't-alloc', seq: 0, kind: 'user', chars: 460 }),
		makeAddition({
			thread: 't-alloc',
			seq: 1,
			kind: 'tool_result',
			name: 'Bash',
			key: 'vitest',
			toolUseId: 'toolu_1',
			chars: 6_000,
			callChars: 400,
			piped: true,
		}),
		makeAddition({
			thread: 't-alloc',
			seq: 2,
			kind: 'tool_result',
			name: 'Read',
			toolUseId: 'toolu_2a',
			chars: 6_000,
			callChars: 200,
		}),
		makeAddition({
			thread: 't-alloc',
			seq: 2,
			kind: 'tool_result',
			name: 'Grep',
			toolUseId: 'toolu_2b',
			chars: 2_000,
			callChars: 100,
		}),
		// Partial step with wild chars count must not pollute ratio fits
		makeAddition({
			thread: 't-alloc',
			seq: 3,
			kind: 'tool_result',
			name: 'Bash',
			key: 'echo',
			toolUseId: 'toolu_3',
			chars: 40_000,
		}),
	]

	const fitted = fitCharsPerTokenRatios(requests, additions)
	assert.equal(fitted.length, 1)
	assert.equal(fitted[0]!.family, 'claude')
	assert.equal(fitted[0]!.kind, 'tool_result')
	assert.equal(fitted[0]!.samples, 1)
	assert.ok(Math.abs(fitted[0]!.medianRatio - 2.0) < 1e-9)

	const analysis = analyzeLedger({ threads: [thread], requests, additions, snapshots })

	const byToolUse = new Map(
		analysis.entries
			.filter((e) => e.addition.toolUseId !== null)
			.map((e) => [e.addition.toolUseId!, e]),
	)

	const e1 = byToolUse.get('toolu_1')!
	assert.equal(e1.ownBasis, 'exact')
	assert.ok(Math.abs(e1.ownTokens - 3_000) < 1e-9)
	// Call cost allocation: O(0)=500 * 400/1000 = 200 output tokens at Opus 5.5 $20/M = $0.004
	assert.equal(e1.callCostBasis, 'allocated')
	assert.ok(Math.abs(e1.callTokens - 200) < 1e-9)
	assert.ok(e1.callCostUsd !== null && Math.abs(e1.callCostUsd - 0.004) < 1e-9)

	const e2a = byToolUse.get('toolu_2a')!
	const e2b = byToolUse.get('toolu_2b')!
	assert.equal(e2a.ownBasis, 'allocated')
	assert.equal(e2b.ownBasis, 'allocated')
	assert.ok(Math.abs(e2a.ownTokens - 3_000) < 1e-9)
	assert.ok(Math.abs(e2b.ownTokens - 1_000) < 1e-9)

	const e3 = byToolUse.get('toolu_3')!
	assert.equal(e3.ownBasis, 'estimated')
	// Non-Claude default ratio is 4.0 -> 40,000 / 4.0 = 10,000
	assert.ok(Math.abs(e3.ownTokens - 10_000) < 1e-9)
	assert.equal(e3.carryCostUsd, null)

	// Conservation on every priced request
	for (const band of analysis.requestBands) {
		if (band.inputCostUsd !== null) {
			assert.ok(band.conservationErrorUsd < 1e-12)
		}
	}
	assert.equal(analysis.closure.ok, true)
	assert.ok(Math.abs(analysis.closure.costClosureRatio - 1) < 1e-9)
})

test('band pricing charges partial-break rewrite to tail additions while keeping cached front at cacheRead price, with exact conservation', () => {
	const snapshots = loadPriceSnapshots()
	const thread = makeThread('t-band')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)

	// Opus 5.5 list prices: cacheRead = $0.2/M, cacheWrite5m = $5/M, input = $4/M
	// Req 0: P(0) = 10,000 (W5m = 10,000), O(0) = 0 -> explicit base (10,000)
	// Req 1: P(1) = 15,000 (R = 10,000, W5m = 5,000), O(1) = 0 -> tool_result A (exact 5,000)
	// Req 2: P(2) = 20,000 (R = 15,000, W5m = 5,000), O(2) = 0 -> tool_result B (exact 5,000)
	// Req 3 (partial break): R = 12,000, W5m = 8,000, U = 2,000 (P = 22,000) -> tool_result C (exact 2,000)
	//   Layout at Req 3:
	//     [0, 10,000)      base -> fully inside [0, 12,000) -> 10,000 * cacheRead ($0.002)
	//     [10,000, 15,000) A    -> 2,000 in cacheRead ($0.0004) + 3,000 in cacheWrite5m ($0.015) = $0.0154
	//     [15,000, 20,000) B    -> 5,000 in cacheWrite5m ($0.025)
	//     [20,000, 22,000) C    -> 2,000 in uncached ($0.008)
	const requests: Request[] = [
		makeRequest({ id: 'b0', thread: 't-band', seq: 0, at: baseAt, cacheWrite5m: 10_000, output: 0 }),
		makeRequest({
			id: 'b1',
			thread: 't-band',
			seq: 1,
			at: baseAt + 30_000,
			cacheRead: 10_000,
			cacheWrite5m: 5_000,
			output: 0,
		}),
		makeRequest({
			id: 'b2',
			thread: 't-band',
			seq: 2,
			at: baseAt + 60_000,
			cacheRead: 15_000,
			cacheWrite5m: 5_000,
			output: 0,
		}),
		makeRequest({
			id: 'b3',
			thread: 't-band',
			seq: 3,
			at: baseAt + 20 * 60_000,
			cacheRead: 12_000,
			cacheWrite5m: 8_000,
			uncached: 2_000,
			output: 0,
		}),
	]

	const additions: Addition[] = [
		makeAddition({ thread: 't-band', seq: 0, kind: 'base', chars: 30_000 }),
		makeAddition({
			thread: 't-band',
			seq: 1,
			kind: 'tool_result',
			name: 'Read',
			toolUseId: 'tu_A',
			chars: 12_000,
		}),
		makeAddition({
			thread: 't-band',
			seq: 2,
			kind: 'tool_result',
			name: 'Bash',
			key: 'vitest',
			toolUseId: 'tu_B',
			chars: 12_000,
		}),
		makeAddition({
			thread: 't-band',
			seq: 3,
			kind: 'tool_result',
			name: 'Bash',
			key: 'git',
			toolUseId: 'tu_C',
			chars: 4_800,
		}),
	]

	const analysis = analyzeLedger({ threads: [thread], requests, additions, snapshots })
	const baseEntry = analysis.entries.find((e) => e.addition.kind === 'base')!
	const entryA = analysis.entries.find((e) => e.addition.toolUseId === 'tu_A')!
	const entryB = analysis.entries.find((e) => e.addition.toolUseId === 'tu_B')!
	const entryC = analysis.entries.find((e) => e.addition.toolUseId === 'tu_C')!

	// base: Req0 W5m(10k=$0.05) + Req1 R(10k=$0.002) + Req2 R(10k=$0.002) + Req3 R(10k=$0.002) = $0.056
	assert.ok(baseEntry.carryCostUsd !== null && Math.abs(baseEntry.carryCostUsd - 0.056) < 1e-12)
	// A: Req1 W5m(5k=$0.025) + Req2 R(5k=$0.001) + Req3 (2k R=$0.0004 + 3k W5m=$0.015) = $0.0414
	assert.ok(entryA.carryCostUsd !== null && Math.abs(entryA.carryCostUsd - 0.0414) < 1e-12)
	// B: Req2 W5m(5k=$0.025) + Req3 W5m(5k=$0.025) = $0.050
	assert.ok(entryB.carryCostUsd !== null && Math.abs(entryB.carryCostUsd - 0.05) < 1e-12)
	// C: Req3 U(2k=$0.008) = $0.008
	assert.ok(entryC.carryCostUsd !== null && Math.abs(entryC.carryCostUsd - 0.008) < 1e-12)

	// Sum of all addition costs equals sum of all request input-side costs exactly
	const sumEntryCarryUsd = analysis.entries.reduce((sum, e) => sum + (e.carryCostUsd ?? 0), 0)
	const expectedTotalInputUsd = analysis.requestBands.reduce((sum, b) => sum + (b.inputCostUsd ?? 0), 0)
	assert.ok(Math.abs(sumEntryCarryUsd - expectedTotalInputUsd) < 1e-12)
	assert.ok(analysis.closure.maxRequestConservationErrorUsd < 1e-12)
	assert.equal(analysis.closure.costClosureRatio, 1)
})

test('extractBashProgramKey enforces home-path basename, wrapper unwrapping, pipe flag, and strict allowlist', () => {
	// Home-folder path -> basename only
	assert.deepEqual(
		extractBashProgramKey('/Users/synthetic-user/.local/bin/my-cli --secret SENTINEL-PRIVATE'),
		{ key: 'my-cli', piped: false },
	)
	assert.deepEqual(extractBashProgramKey('~/scripts/check_all.sh'), {
		key: 'check_all.sh',
		piped: false,
	})

	// Leading cd ... && and env assignments + pipe
	assert.deepEqual(
		extractBashProgramKey(
			'cd "/Users/synthetic-user/my repo" && NODE_ENV=test FOO="bar baz" git status | head -n 20',
		),
		{ key: 'git', piped: true },
	)

	// One wrapper level
	assert.deepEqual(extractBashProgramKey('npx --yes vitest run'), { key: 'vitest', piped: false })
	assert.deepEqual(extractBashProgramKey('bunx tsc --noEmit'), { key: 'tsc', piped: false })
	assert.deepEqual(extractBashProgramKey('python3 -u -m pytest tests/'), {
		key: 'pytest',
		piped: false,
	})
	assert.deepEqual(extractBashProgramKey('node --import tsx /Users/synthetic-user/app/bench.mjs'), {
		key: 'bench.mjs',
		piped: false,
	})
	assert.deepEqual(extractBashProgramKey('node -e "console.log(1)"'), {
		key: 'node',
		piped: false,
	})
	assert.deepEqual(extractBashProgramKey('bash /Users/synthetic-user/scripts/run.sh'), {
		key: 'run.sh',
		piped: false,
	})
	assert.deepEqual(extractBashProgramKey('bash -c "echo hi"'), { key: 'bash', piped: false })
	assert.deepEqual(extractBashProgramKey('timeout 30s /Users/synthetic-user/bin/worker --fast'), {
		key: 'worker',
		piped: false,
	})
	assert.deepEqual(extractBashProgramKey('pnpm run check | tail -n 5'), {
		key: 'pnpm check',
		piped: true,
	})
	// Only one wrapper level unwrapped
	assert.deepEqual(extractBashProgramKey('timeout 30 npx vitest'), { key: 'npx', piped: false })

	// Logical OR (||), quoted pipe, and comment pipe are NOT piped
	assert.deepEqual(extractBashProgramKey('git diff || true'), { key: 'git', piped: false })
	assert.deepEqual(extractBashProgramKey('echo "a|b"'), { key: 'echo', piped: false })
	assert.deepEqual(extractBashProgramKey('git status # | next step'), { key: 'git', piped: false })
	assert.deepEqual(extractBashProgramKey('echo a\\ # | wc -c'), { key: 'echo', piped: true })
	assert.deepEqual(extractBashProgramKey('git status | head -n 5 # comment'), {
		key: 'git',
		piped: true,
	})

	// bash -s reads commands from stdin, so positional args must NEVER be retained as keys
	assert.deepEqual(extractBashProgramKey('bash -s private-label < script.sh'), {
		key: 'bash',
		piped: false,
	})
	assert.deepEqual(extractBashProgramKey('sh -e -s private-label'), {
		key: 'sh',
		piped: false,
	})

	// Unclean / disallowed / over-long tokens yield 'other'
	assert.deepEqual(extractBashProgramKey('$(cat /etc/passwd)'), { key: 'other', piped: false })
	assert.deepEqual(extractBashProgramKey('a'.repeat(33)), { key: 'other', piped: false })
	assert.deepEqual(extractBashProgramKey('bad$token --flag'), { key: 'other', piped: false })
	assert.deepEqual(extractBashProgramKey('pnpm run $(evil)'), { key: 'other', piped: false })

	// MCP server extraction & persisted-output wrapper framing
	assert.equal(extractMcpServerKey('mcp__github__list_issues'), 'github')
	assert.equal(extractMcpServerKey('Bash'), null)
	assert.equal(
		parsePersistedOutputBytes('<persisted-output>\nOutput too large (128.5KB). Full output saved'),
		Math.round(128.5 * 1024),
	)
	assert.equal(
		parsePersistedOutputBytes('<persisted-output>\nOutput too large (2MB). Full output saved'),
		2 * 1024 * 1024,
	)
	assert.equal(parsePersistedOutputBytes('plain text Output too large (2MB)'), null)
	assert.equal(
		parsePersistedOutputBytes(
			'Documentation mentions <persisted-output> and Output too large (180KB) mid-output',
		),
		null,
	)
})

test('Claude adapter extracts all addition kinds, groups tools/programs/mcp, passes SENTINEL-PRIVATE, and conserves input cost', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const projectDir = join(claudeDir, 'projects', 'proj-additions')
		mkdirSync(projectDir, { recursive: true })

		const bigBashPreview = `<persisted-output>\nOutput too large (180KB). Preview:\n${SENTINEL_PRIVATE}\n${'x'.repeat(23_500)}\n</persisted-output>`
		const lines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:00:00.000Z',
				attachment: { type: 'environment', snapshot: { workingDirectory: `/tmp/${SENTINEL_PRIVATE}` } },
				rendered: [{ content: `env ${SENTINEL_PRIVATE} ${'e'.repeat(400)}` }],
			}),
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:00:01.000Z',
				message: { role: 'user', content: `Prompt ${SENTINEL_PRIVATE}` },
			}),
			// Req 0: invokes Bash (large persisted output), MCP tool, and Skill
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:00:05.000Z',
				message: {
					id: 'msg_add_0',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [
						{ type: 'thinking', thinking: `${SENTINEL_PRIVATE}${'t'.repeat(5_000)}` },
						{
							type: 'tool_use',
							id: 'toolu_bash_big',
							name: 'Bash',
							input: {
								command: `cd /Users/synthetic/repo && /Users/synthetic/bin/my-runner --note ${SENTINEL_PRIVATE} | head -n 50`,
							},
						},
					],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 20_000,
						cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 400,
						output_tokens_details: { thinking_tokens: 300 },
					},
				},
			}),
			// Single large Bash tool_result (persisted preview) -> exact 11,000 tokens (> 10k triggers recommendation!)
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:00:10.000Z',
				message: {
					role: 'user',
					content: [{ type: 'tool_result', tool_use_id: 'toolu_bash_big', content: bigBashPreview }],
				},
			}),
			// Req 1: P(1) = 31,400 -> appended = 31,400 - 20,000 - 400 = 11,000
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:00:20.000Z',
				message: {
					id: 'msg_add_1',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [
						{
							type: 'tool_use',
							id: 'toolu_mcp_1',
							name: 'mcp__linear__get_issue',
							input: { query: SENTINEL_PRIVATE },
						},
						{
							type: 'tool_use',
							id: 'toolu_skill_1',
							name: 'Skill',
							input: { skill: 'my-synth-skill' },
						},
					],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 20_000,
						cache_creation_input_tokens: 11_400,
						cache_creation: { ephemeral_5m_input_tokens: 11_400, ephemeral_1h_input_tokens: 0 },
						output_tokens: 600,
					},
				},
			}),
			// MCP tool_result + image + Skill body (isMeta + sourceToolUseID)
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:00:25.000Z',
				message: {
					role: 'user',
					content: [
						{
							type: 'tool_result',
							tool_use_id: 'toolu_mcp_1',
							content: [
								{ type: 'text', text: `${SENTINEL_PRIVATE} ${'m'.repeat(2_000)}` },
								{ type: 'image', source: { type: 'base64', data: SENTINEL_PRIVATE } },
							],
						},
					],
				},
			}),
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:00:26.000Z',
				isMeta: true,
				sourceToolUseID: 'toolu_skill_1',
				message: { role: 'user', content: `Skill body ${SENTINEL_PRIVATE} ${'s'.repeat(3_000)}` },
			}),
			// Req 2: P(2) = 36,000 -> appended = 36,000 - 31,400 - 600 = 4,000 (allocated across MCP tool_result + skill_body)
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:00:35.000Z',
				message: {
					id: 'msg_add_2',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: SENTINEL_PRIVATE }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 31_400,
						cache_creation_input_tokens: 4_600,
						cache_creation: { ephemeral_5m_input_tokens: 4_600, ephemeral_1h_input_tokens: 0 },
						output_tokens: 200,
					},
				},
			}),
			// Compaction + compaction_summary + invoked_skills
			JSON.stringify({
				type: 'system',
				subtype: 'compact_boundary',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:01:00.000Z',
				compactMetadata: { trigger: 'auto', preTokens: 36_000, postTokens: 8_000 },
			}),
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:01:01.000Z',
				isCompactSummary: true,
				isVisibleInTranscriptOnly: true,
				message: { role: 'user', content: `Summary ${SENTINEL_PRIVATE} ${'c'.repeat(3_000)}` },
			}),
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:01:02.000Z',
				attachment: {
					type: 'invoked_skills',
					skills: [{ name: 'my-synth-skill', content: `${SENTINEL_PRIVATE}${'k'.repeat(1_500)}` }],
				},
			}),
			// Req 3 (new segment 1)
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-add-001',
				timestamp: '2026-11-24T10:01:10.000Z',
				message: {
					id: 'msg_add_3',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: SENTINEL_PRIVATE }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 8_000,
						cache_creation: { ephemeral_5m_input_tokens: 8_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 100,
					},
				},
			}),
		]
		writeFileSync(join(projectDir, 'sess-add-001.jsonl'), `${lines.join('\n')}\n`, 'utf8')

		const corpus = await readClaudeCorpus({ claudeDir })
		assert.ok(!JSON.stringify(corpus).includes(SENTINEL_PRIVATE))

		const kinds = new Set(corpus.additions.map((a) => a.kind))
		assert.ok(kinds.has('injected'))
		assert.ok(kinds.has('user'))
		assert.ok(kinds.has('tool_result'))
		assert.ok(kinds.has('skill_body'))
		assert.ok(kinds.has('compaction_summary'))

		const bashAdd = corpus.additions.find((a) => a.toolUseId === 'toolu_bash_big')!
		assert.equal(bashAdd.name, 'Bash')
		assert.equal(bashAdd.key, 'my-runner')
		assert.equal(bashAdd.piped, true)
		assert.equal(bashAdd.persisted, true)
		assert.equal(bashAdd.persistedBytes, 180 * 1024)
		assert.ok(bashAdd.callChars > 0)

		const mcpAdd = corpus.additions.find((a) => a.toolUseId === 'toolu_mcp_1')!
		assert.equal(mcpAdd.name, 'mcp__linear__get_issue')
		assert.equal(mcpAdd.key, 'linear')
		assert.equal(mcpAdd.image, true)

		const synced = await syncClaude({ claudeDir })
		const byTool = buildToolsView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			snapshots: synced.snapshots,
			by: 'tool',
		})
		const byProgram = buildToolsView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			snapshots: synced.snapshots,
			by: 'program',
		})
		const byMcp = buildToolsView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			snapshots: synced.snapshots,
			by: 'mcp',
		})
		const doctor = buildDoctorView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			costStates: synced.costStates,
			parseErrors: synced.parseErrors,
			snapshots: synced.snapshots,
		})

		assert.equal(doctor.ok, true)
		assert.equal(doctor.ledgerClosure.ok, true)
		assert.ok(doctor.ledgerClosure.maxRequestConservationErrorUsd < 1e-12)
		assert.equal(byTool.totals.calls, 2)
		assert.equal(byTool.totals.persistedCalls, 1)
		assert.equal(byTool.totals.persistedFullBytes, 180 * 1024)
		assert.equal(byTool.totals.imageCalls, 1)
		assert.equal(byTool.recommendation.kind, 'filter_bash_output')
		assert.equal(byProgram.rows.length, 1)
		assert.equal(byProgram.rows[0]!.key, 'my-runner')
		assert.equal(byProgram.rows[0]!.pipedCalls, 1)
		assert.equal(byMcp.rows.length, 1)
		assert.equal(byMcp.rows[0]!.key, 'linear')
		assert.equal(byTool.topResults[0]!.tool, 'Bash')

		// Verify CLI tools + doctor across --summary, --json, and text; no SENTINEL-PRIVATE leaks
		const ledgerHome = join(root, 'ledger')
		const runCapture = async (argv: string[]) => {
			const stdout: string[] = []
			const stderr: string[] = []
			const code = await runCli(
				argv,
				{ stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
				{ claudeDir, ledgerHome },
			)
			return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
		}

		const summaryOut = await runCapture(['tools', '--summary'])
		assert.equal(summaryOut.code, 0)
		assert.match(summaryOut.stdout, /^bash_results:/m)
		assert.ok(!summaryOut.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!summaryOut.stdout.includes('my-runner'), '--summary must not leak custom Bash program names')
		assert.ok(!summaryOut.stdout.includes('linear'), '--summary must not leak MCP server names')
		assert.ok(!summaryOut.stdout.includes('sess-add-001'), '--summary must not leak session IDs')

		const programSummaryOut = await runCapture(['tools', '--by', 'program', '--summary'])
		assert.equal(programSummaryOut.code, 0)
		assert.ok(!programSummaryOut.stdout.includes('my-runner'))
		assert.ok(!programSummaryOut.stdout.includes(SENTINEL_PRIVATE))

		const mcpJsonOut = await runCapture(['tools', '--by=mcp', '--json'])
		assert.equal(mcpJsonOut.code, 0)
		const parsedMcp = JSON.parse(mcpJsonOut.stdout) as ToolsView
		assert.equal(parsedMcp.by, 'mcp')
		assert.equal(parsedMcp.rows[0]!.key, 'linear')
		assert.ok(!mcpJsonOut.stdout.includes(SENTINEL_PRIVATE))

		const doctorSummaryOut = await runCapture(['doctor', '--summary'])
		assert.equal(doctorSummaryOut.code, 0)
		assert.match(doctorSummaryOut.stdout, /^ledger_closure: ok /m)
		assert.match(doctorSummaryOut.stdout, /^ratio_fits:$/m)
		assert.ok(!doctorSummaryOut.stdout.includes(SENTINEL_PRIVATE))

		const doctorJsonOut = await runCapture(['doctor', '--json'])
		assert.equal(doctorJsonOut.code, 0)
		const parsedDoctor = JSON.parse(doctorJsonOut.stdout) as DoctorView
		assert.equal(parsedDoctor.ledgerClosure.ok, true)
		assert.ok(!doctorJsonOut.stdout.includes(SENTINEL_PRIVATE))

		const invalidBy = await runCapture(['tools', '--by', 'invalid'])
		assert.equal(invalidBy.code, 2)
		assert.match(invalidBy.stderr, /Invalid value for --by/)
	})
})

test('exact input-cost conservation holds across existing Claude core and cache-break fixtures', async () => {
	await withTempDir(async (root) => {
		const coreDir = join(root, 'claude-core')
		createClaudeFixture(coreDir)
		const coreSynced = await syncClaude({ claudeDir: coreDir })
		const coreLedger = analyzeLedger({
			threads: coreSynced.threads,
			requests: coreSynced.requests,
			additions: coreSynced.additions,
			snapshots: coreSynced.snapshots,
		})
		assert.ok(coreLedger.closure.maxRequestConservationErrorUsd < 1e-12)
		assert.ok(!JSON.stringify(coreLedger).includes(SENTINEL_PRIVATE))

		const cacheDir = join(root, 'claude-cache')
		createCacheBreakFixture(cacheDir)
		const cacheSynced = await syncClaude({ claudeDir: cacheDir })
		const cacheLedger = analyzeLedger({
			threads: cacheSynced.threads,
			requests: cacheSynced.requests,
			additions: cacheSynced.additions,
			snapshots: cacheSynced.snapshots,
		})
		assert.ok(cacheLedger.closure.maxRequestConservationErrorUsd < 1e-12)
		assert.ok(!JSON.stringify(cacheLedger).includes(SENTINEL_PRIVATE))

		// Verify analyzeTools runs cleanly on empty additions
		const emptyTools = analyzeTools({
			threads: [],
			requests: [],
			additions: [],
			snapshots: coreSynced.snapshots,
		})
		assert.equal(emptyTools.totals.calls, 0)
		assert.equal(emptyTools.recommendation.kind, 'none')

		// Forked replay does not double-count tool calls or ownTokens while keeping fork carry cost
		const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)
		const forkAnalysis = analyzeTools({
			threads: [makeThread('t-orig'), makeThread('t-fork')],
			requests: [
				makeRequest({ id: 'orig-0', thread: 't-orig', seq: 0, at: baseAt, cacheWrite5m: 10_000 }),
				makeRequest({
					id: 'orig-1',
					thread: 't-orig',
					seq: 1,
					at: baseAt + 30_000,
					cacheRead: 10_000,
					cacheWrite5m: 2_000,
				}),
				makeRequest({
					id: 'orig-0',
					thread: 't-fork',
					seq: 0,
					at: baseAt + 60_000,
					cacheWrite5m: 10_000,
					replayOf: 'orig-0',
				}),
				makeRequest({
					id: 'orig-1',
					thread: 't-fork',
					seq: 1,
					at: baseAt + 90_000,
					cacheRead: 10_000,
					cacheWrite5m: 2_000,
					replayOf: 'orig-1',
				}),
				makeRequest({
					id: 'fork-2',
					thread: 't-fork',
					seq: 2,
					at: baseAt + 120_000,
					cacheRead: 12_000,
					cacheWrite5m: 1_000,
				}),
			],
			additions: [
				makeAddition({
					thread: 't-orig',
					seq: 1,
					kind: 'tool_result',
					name: 'Bash',
					key: 'git',
					toolUseId: 'tu_shared',
					chars: 4_800,
				}),
				makeAddition({
					thread: 't-fork',
					seq: 1,
					kind: 'tool_result',
					name: 'Bash',
					key: 'git',
					toolUseId: 'tu_shared',
					chars: 4_800,
				}),
				makeAddition({ thread: 't-fork', seq: 2, kind: 'user', chars: 2_300 }),
			],
			snapshots: coreSynced.snapshots,
		})
		assert.equal(forkAnalysis.totals.calls, 1)
		assert.ok(Math.abs(forkAnalysis.totals.ownTokens - 2_000) < 1e-9)
		// Carried once on orig-1 (2,000) + once on fork-2 (2,000) = 4,000 (orig-1 replay skipped)
		assert.ok(Math.abs(forkAnalysis.totals.carriedTokens - 4_000) < 1e-9)
		// Fork carry is credited to the matching original topResult
		assert.equal(forkAnalysis.topResults.length, 1)
		assert.ok(Math.abs(forkAnalysis.topResults[0]!.carriedTokens - 4_000) < 1e-9)
	})
})

test('ledger handles contraction persistence, uncovered prompt growth offset, image+text weight, non-thinking callTokens, unpriced fork dedupe, and >200 toolSummary', () => {
	const snapshots = loadPriceSnapshots()
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)

	// 1) Same-segment contraction persists reduced span length so next addition keeps full 2,000 tokens
	const contractRes = analyzeLedger({
		threads: [makeThread('t-contract')],
		requests: [
			makeRequest({ id: 'c0', thread: 't-contract', seq: 0, at: baseAt, cacheWrite5m: 10_000 }),
			makeRequest({
				id: 'c1',
				thread: 't-contract',
				seq: 1,
				at: baseAt + 30_000,
				cacheRead: 5_000,
			}),
			makeRequest({
				id: 'c2',
				thread: 't-contract',
				seq: 2,
				at: baseAt + 60_000,
				cacheRead: 5_000,
				cacheWrite5m: 2_000,
			}),
		],
		additions: [
			makeAddition({ thread: 't-contract', seq: 0, kind: 'base', chars: 30_000 }),
			makeAddition({
				thread: 't-contract',
				seq: 2,
				kind: 'tool_result',
				name: 'Read',
				toolUseId: 'tu_after_contract',
				chars: 4_800,
			}),
		],
		snapshots,
	})
	const afterContract = contractRes.entries.find((e) => e.addition.toolUseId === 'tu_after_contract')!
	assert.ok(Math.abs(afterContract.ownTokens - 2_000) < 1e-9)
	assert.ok(Math.abs(afterContract.carriedTokens - 2_000) < 1e-9)
	// Priced fully in cacheWrite5m ($5/M) -> 2,000 * 5 / 1e6 = $0.01
	assert.ok(afterContract.carryCostUsd !== null && Math.abs(afterContract.carryCostUsd - 0.01) < 1e-12)

	// 2) Uncovered same-segment prompt growth stays unowned and preserves subsequent addition's prompt band offset
	const gapRes = analyzeLedger({
		threads: [makeThread('t-gap')],
		requests: [
			makeRequest({ id: 'g0', thread: 't-gap', seq: 0, at: baseAt, cacheWrite5m: 10_000 }),
			// Prompt grows by 10,000 with NO addition and NO prior output -> unowned!
			makeRequest({
				id: 'g1',
				thread: 't-gap',
				seq: 1,
				at: baseAt + 30_000,
				cacheRead: 10_000,
				cacheWrite5m: 10_000,
			}),
			// Next request reads 20,000 cached and writes 1,000 for tool_result -> must sit at [20,000, 21,000) in write band!
			makeRequest({
				id: 'g2',
				thread: 't-gap',
				seq: 2,
				at: baseAt + 60_000,
				cacheRead: 20_000,
				cacheWrite5m: 1_000,
			}),
		],
		additions: [
			makeAddition({ thread: 't-gap', seq: 0, kind: 'base', chars: 30_000 }),
			makeAddition({
				thread: 't-gap',
				seq: 2,
				kind: 'tool_result',
				name: 'Bash',
				key: 'git',
				toolUseId: 'tu_after_gap',
				chars: 2_400,
			}),
		],
		snapshots,
	})
	const afterGap = gapRes.entries.find((e) => e.addition.toolUseId === 'tu_after_gap')!
	// Positioned at [20,000, 21,000) -> cacheWrite5m ($5/M) -> $0.005, NOT cacheRead ($0.0002)!
	assert.ok(afterGap.carryCostUsd !== null && Math.abs(afterGap.carryCostUsd - 0.005) < 1e-12)
	// The 10,000 unowned tokens persist into g2 as unowned (not silently promoted to owned)
	assert.ok(gapRes.closure.unownedPromptTokens >= 20_000 - 1e-9)
	assert.ok(gapRes.closure.maxRequestConservationErrorUsd < 1e-12)

	// 3) Image+text result keeps IMAGE_FALLBACK_TOKENS when splitting multi-addition step
	const imgRes = analyzeLedger({
		threads: [makeThread('t-img')],
		requests: [
			makeRequest({ id: 'im0', thread: 't-img', seq: 0, at: baseAt, cacheWrite5m: 10_000 }),
			makeRequest({
				id: 'im1',
				thread: 't-img',
				seq: 1,
				at: baseAt + 30_000,
				cacheRead: 10_000,
				cacheWrite5m: 2_000,
			}),
		],
		additions: [
			makeAddition({ thread: 't-img', seq: 0, kind: 'base', chars: 30_000 }),
			makeAddition({
				thread: 't-img',
				seq: 1,
				kind: 'tool_result',
				name: 'Read',
				toolUseId: 'tu_img_caption',
				chars: 1,
				image: true,
			}),
			makeAddition({
				thread: 't-img',
				seq: 1,
				kind: 'tool_result',
				name: 'Read',
				toolUseId: 'tu_text_only',
				chars: 948,
			}),
		],
		snapshots,
	})
	const imgEntry = imgRes.entries.find((e) => e.addition.toolUseId === 'tu_img_caption')!
	const txtEntry = imgRes.entries.find((e) => e.addition.toolUseId === 'tu_text_only')!
	// Image+caption (~1,600.4 weight) must receive ~80% of 2,000 tokens, NOT < 1 token!
	assert.ok(imgEntry.ownTokens > 1_500)
	assert.ok(txtEntry.ownTokens < 500)

	// 4) Non-thinking callTokens subtracts reasoning from output tokens
	const callRes = analyzeLedger({
		threads: [makeThread('t-call')],
		requests: [
			{
				...makeRequest({
					id: 'cl0',
					thread: 't-call',
					seq: 0,
					at: baseAt,
					cacheWrite5m: 10_000,
					output: 400,
					nonThinkingOutputChars: 100,
				}),
				tokens: {
					uncached: 0,
					cacheRead: 0,
					cacheWrite5m: 10_000,
					cacheWrite1h: 0,
					output: 400,
					reasoning: 300,
				},
			},
			makeRequest({
				id: 'cl1',
				thread: 't-call',
				seq: 1,
				at: baseAt + 30_000,
				cacheRead: 10_000,
				cacheWrite5m: 1_400,
			}),
		],
		additions: [
			makeAddition({ thread: 't-call', seq: 0, kind: 'base', chars: 30_000 }),
			makeAddition({
				thread: 't-call',
				seq: 1,
				kind: 'tool_result',
				name: 'Bash',
				key: 'git',
				toolUseId: 'tu_call',
				chars: 2_400,
				callChars: 100,
			}),
		],
		snapshots,
	})
	const callEntry = callRes.entries.find((e) => e.addition.toolUseId === 'tu_call')!
	// Non-thinking output = 400 - 300 = 100 tokens -> at Opus $20/M = $0.002 (NOT $0.008)
	assert.ok(Math.abs(callEntry.callTokens - 100) < 1e-9)
	assert.ok(callEntry.callCostUsd !== null && Math.abs(callEntry.callCostUsd - 0.002) < 1e-12)

	// 5) Unpriced logical call carried in both original and fork counts unpricedCalls ONCE
	const unpricedFork = analyzeTools({
		threads: [makeThread('t-uo'), makeThread('t-uf')],
		requests: [
			makeRequest({
				id: 'uo-0',
				thread: 't-uo',
				seq: 0,
				at: baseAt,
				model: 'claude-sonnet-4-6',
				cacheWrite5m: 10_000,
			}),
			makeRequest({
				id: 'uo-1',
				thread: 't-uo',
				seq: 1,
				at: baseAt + 30_000,
				model: 'claude-sonnet-4-6',
				cacheRead: 10_000,
				cacheWrite5m: 2_000,
			}),
			makeRequest({
				id: 'uo-0',
				thread: 't-uf',
				seq: 0,
				at: baseAt + 60_000,
				model: 'claude-sonnet-4-6',
				cacheWrite5m: 10_000,
				replayOf: 'uo-0',
			}),
			makeRequest({
				id: 'uo-1',
				thread: 't-uf',
				seq: 1,
				at: baseAt + 90_000,
				model: 'claude-sonnet-4-6',
				cacheRead: 10_000,
				cacheWrite5m: 2_000,
				replayOf: 'uo-1',
			}),
			makeRequest({
				id: 'uf-2',
				thread: 't-uf',
				seq: 2,
				at: baseAt + 120_000,
				model: 'claude-sonnet-4-6',
				cacheRead: 12_000,
				cacheWrite5m: 1_000,
			}),
		],
		additions: [
			makeAddition({
				thread: 't-uo',
				seq: 1,
				kind: 'tool_result',
				name: 'Bash',
				key: 'git',
				toolUseId: 'tu_unpriced_shared',
				chars: 4_800,
			}),
			makeAddition({
				thread: 't-uf',
				seq: 1,
				kind: 'tool_result',
				name: 'Bash',
				key: 'git',
				toolUseId: 'tu_unpriced_shared',
				chars: 4_800,
			}),
		],
		snapshots,
	})
	assert.equal(unpricedFork.totals.calls, 1)
	assert.equal(unpricedFork.totals.unpricedCalls, 1)
	assert.equal(unpricedFork.rows[0]!.unpricedCalls, 1)

	// 6) buildToolsView computes full toolSummary across >200 groups before truncating detailed rows
	const manyReqs: Request[] = [
		makeRequest({ id: 'm0', thread: 't-many', seq: 0, at: baseAt, cacheWrite5m: 10_000 }),
	]
	const manyAdds: Addition[] = []
	for (let i = 1; i <= 205; i += 1) {
		manyReqs.push(
			makeRequest({
				id: `m${i}`,
				thread: 't-many',
				seq: i,
				at: baseAt + i * 1_000,
				cacheRead: 10_000 + (i - 1) * 100,
				cacheWrite5m: 100,
			}),
		)
		manyAdds.push(
			makeAddition({
				thread: 't-many',
				seq: i,
				kind: 'tool_result',
				name: `mcp__srv${i}__op`,
				key: `srv${i}`,
				toolUseId: `tu_many_${i}`,
				chars: 240,
			}),
		)
	}
	const manyView = buildToolsView({
		threads: [makeThread('t-many')],
		requests: manyReqs,
		additions: manyAdds,
		snapshots,
		by: 'tool',
	})
	assert.equal(manyView.totalGroups, 205)
	assert.equal(manyView.rows.length, 200)
	const mcpSummary = manyView.toolSummary.find((r) => r.label === 'mcp')
	assert.ok(mcpSummary)
	assert.equal(mcpSummary.calls, 205)

	// 7) Same-segment contraction preserves confirmed cached prefix intact and drops evicted tail instead of assigning cacheRead to it
	const prefixRes = analyzeLedger({
		threads: [makeThread('t-prefix-contract')],
		requests: [
			makeRequest({
				id: 'pc0',
				thread: 't-prefix-contract',
				seq: 0,
				at: baseAt,
				cacheWrite5m: 4_096,
			}),
			makeRequest({
				id: 'pc1',
				thread: 't-prefix-contract',
				seq: 1,
				at: baseAt + 30_000,
				cacheRead: 4_096,
				cacheWrite5m: 4_096,
			}),
			// Prompt rolls back to the original 4,096 cached base -> tool_result from pc1 is evicted, NOT read at 2,048 tokens
			makeRequest({
				id: 'pc2',
				thread: 't-prefix-contract',
				seq: 2,
				at: baseAt + 60_000,
				cacheRead: 4_096,
			}),
		],
		additions: [
			makeAddition({ thread: 't-prefix-contract', seq: 0, kind: 'base', chars: 12_000 }),
			makeAddition({
				thread: 't-prefix-contract',
				seq: 1,
				kind: 'tool_result',
				name: 'Bash',
				key: 'git',
				toolUseId: 'tu_evicted',
				chars: 9_600,
			}),
		],
		snapshots,
	})
	const evictedEntry = prefixRes.entries.find((e) => e.addition.toolUseId === 'tu_evicted')!
	// Carried ONLY once (at pc1, 4,096 tokens), never charged cacheRead at pc2
	assert.equal(evictedEntry.carryRequests, 1)
	assert.ok(Math.abs(evictedEntry.carriedTokens - 4_096) < 1e-9)

	// 8) Orphan unpriced replay-only fork carry reports carryCostUsd: null (not 0) while keeping calls: 0
	const orphanReplay = analyzeTools({
		threads: [makeThread('t-orphan-fork')],
		requests: [
			makeRequest({
				id: 'of-0',
				thread: 't-orphan-fork',
				seq: 0,
				at: baseAt,
				model: 'claude-sonnet-4-6',
				cacheWrite5m: 10_000,
				replayOf: 'of-0',
			}),
			makeRequest({
				id: 'of-1',
				thread: 't-orphan-fork',
				seq: 1,
				at: baseAt + 30_000,
				model: 'claude-sonnet-4-6',
				cacheRead: 10_000,
				cacheWrite5m: 2_000,
				replayOf: 'of-1',
			}),
			makeRequest({
				id: 'of-2',
				thread: 't-orphan-fork',
				seq: 2,
				at: baseAt + 60_000,
				model: 'claude-sonnet-4-6',
				cacheRead: 12_000,
				cacheWrite5m: 1_000,
			}),
		],
		additions: [
			makeAddition({
				thread: 't-orphan-fork',
				seq: 1,
				kind: 'tool_result',
				name: 'Bash',
				key: 'git',
				toolUseId: 'tu_orphan_only',
				chars: 4_800,
			}),
		],
		snapshots,
	})
	assert.equal(orphanReplay.totals.calls, 0)
	assert.equal(orphanReplay.totals.carryCostUsd, null)
	assert.equal(orphanReplay.rows[0]!.calls, 0)
	assert.equal(orphanReplay.rows[0]!.carryCostUsd, null)
})
