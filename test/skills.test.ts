import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseSkillListingContent, readClaudeCorpus } from '../src/adapters/claude.ts'
import { runCli } from '../src/cli.ts'
import type {
	Addition,
	Catalog,
	ModelId,
	Request,
	RequestId,
	SkillInvocation,
	Thread,
	ThreadId,
} from '../src/domain.ts'
import { analyzeLedger, fitCharsPerTokenRatios } from '../src/engine/ledger.ts'
import type { PriceSnapshot } from '../src/engine/cost.ts'
import { analyzeSkills, DEAD_WEIGHT_MIN_THREADS } from '../src/engine/skills.ts'
import { loadPriceSnapshots } from '../src/prices/load.ts'
import { syncClaude } from '../src/sync.ts'
import {
	buildDoctorView,
	buildSkillsView,
	SKILLS_VIEW_MAX_ROWS,
	type DoctorView,
	type SkillsView,
} from '../src/views.ts'
import { formatSkillsView } from '../src/cli.ts'
import { SENTINEL_PRIVATE } from './fixtures/make.ts'

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-pr6-skills-'))
	return fn(dir).finally(() => {
		rmSync(dir, { recursive: true, force: true })
	})
}

function makeThread(id: string, source: 'main' | 'subagent' | 'workflow' = 'main'): Thread {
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
	readonly skill?: string | null
	readonly replayOf?: string | null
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
		usageTrust: 'exact',
		skill: params.skill ?? null,
		branch: 'main',
		cwd: '/tmp/synthetic-skills',
		replayOf: (params.replayOf ?? null) as RequestId | null,
		window: null,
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
}): Addition {
	return {
		thread: params.thread as ThreadId,
		seq: params.seq,
		kind: params.kind,
		name: params.name ?? null,
		key: params.key ?? null,
		toolUseId: params.toolUseId ?? null,
		chars: params.chars,
		callChars: 0,
		image: false,
		persisted: false,
	}
}

test('charges Unused Skill Context Tax strictly proportional to entry.chars and zero to invoked skill, split main vs subagent', () => {
	const snapshots = loadPriceSnapshots()
	const mainThread = makeThread('t-main', 'main')
	const subThread = makeThread('t-sub', 'subagent')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)

	// Catalog with 3 skills of uneven entry sizes: 100, 200, 700 chars (total 1000).
	const catalog: Catalog = {
		hash: 'cat_hash_uneven',
		entries: [
			{ name: 'skill-used', chars: 100 },
			{ name: 'skill-small', chars: 200 },
			{ name: 'skill-large', chars: 700 },
		],
	}

	const requests: Request[] = [
		// Main thread: cold start P=20,000 (W5m=20,000), then 2 hits reading cache (R=20,000)
		makeRequest({ id: 'm0', thread: 't-main', seq: 0, at: baseAt, cacheWrite5m: 20_000, output: 100 }),
		makeRequest({
			id: 'm1',
			thread: 't-main',
			seq: 1,
			at: baseAt + 10_000,
			cacheRead: 20_000,
			cacheWrite5m: 500,
			output: 100,
		}),
		// Subagent thread: cold start P=20,000 (W5m=20,000), invokes nothing
		makeRequest({ id: 's0', thread: 't-sub', seq: 0, at: baseAt + 20_000, cacheWrite5m: 20_000, output: 100 }),
	]

	const additions: Addition[] = [
		makeAddition({ thread: 't-main', seq: 0, kind: 'skill_catalog', name: 'skill_listing', key: catalog.hash, chars: 2_610 }),
		makeAddition({ thread: 't-sub', seq: 0, kind: 'skill_catalog', name: 'skill_listing', key: catalog.hash, chars: 2_610 }),
	]

	const invocations: SkillInvocation[] = [
		{ thread: 't-main' as ThreadId, seq: 0, name: 'skill-used', toolUseId: 'tu_skill_1' },
	]

	const ledger = analyzeLedger({ threads: [mainThread, subThread], requests, additions, snapshots })
	const mainCatalogEntry = ledger.entries.find(
		(e) => e.addition.kind === 'skill_catalog' && e.addition.thread === ('t-main' as ThreadId),
	)!
	const subCatalogEntry = ledger.entries.find(
		(e) => e.addition.kind === 'skill_catalog' && e.addition.thread === ('t-sub' as ThreadId),
	)!
	assert.ok(mainCatalogEntry.carryCostUsd !== null && mainCatalogEntry.carryCostUsd > 0)
	assert.ok(subCatalogEntry.carryCostUsd !== null && subCatalogEntry.carryCostUsd > 0)

	const analysis = analyzeSkills({
		threads: [mainThread, subThread],
		requests,
		additions,
		catalogs: [catalog],
		invocations,
		snapshots,
		ledger,
	})

	const usedRow = analysis.rows.find((r) => r.name === 'skill-used')!
	const smallRow = analysis.rows.find((r) => r.name === 'skill-small')!
	const largeRow = analysis.rows.find((r) => r.name === 'skill-large')!

	// Main thread invoked skill-used -> 0 main tax for skill-used; subagent did NOT invoke it -> 10% of subagent catalog cost.
	assert.equal(usedRow.mainTaxCostUsd, 0)
	assert.ok(Math.abs((usedRow.subagentTaxCostUsd ?? -1) - subCatalogEntry.carryCostUsd * 0.1) < 1e-12)
	assert.ok(Math.abs((usedRow.taxCostUsd ?? -1) - subCatalogEntry.carryCostUsd * 0.1) < 1e-12)
	assert.equal(usedRow.invocations, 1)
	assert.equal(usedRow.listedThreads, 2)
	assert.equal(usedRow.mainThreads, 1)
	assert.equal(usedRow.subagentThreads, 1)

	// skill-small (200/1000 = 20%) and skill-large (700/1000 = 70%) pay proportional to entry.chars, NOT equal halves!
	const expectedSmallMain = mainCatalogEntry.carryCostUsd * 0.2
	const expectedSmallSub = subCatalogEntry.carryCostUsd * 0.2
	const expectedLargeMain = mainCatalogEntry.carryCostUsd * 0.7
	const expectedLargeSub = subCatalogEntry.carryCostUsd * 0.7

	assert.ok(Math.abs((smallRow.mainTaxCostUsd ?? -1) - expectedSmallMain) < 1e-12)
	assert.ok(Math.abs((smallRow.subagentTaxCostUsd ?? -1) - expectedSmallSub) < 1e-12)
	assert.ok(Math.abs((smallRow.taxCostUsd ?? -1) - (expectedSmallMain + expectedSmallSub)) < 1e-12)

	assert.ok(Math.abs((largeRow.mainTaxCostUsd ?? -1) - expectedLargeMain) < 1e-12)
	assert.ok(Math.abs((largeRow.subagentTaxCostUsd ?? -1) - expectedLargeSub) < 1e-12)
	assert.ok(Math.abs((largeRow.taxCostUsd ?? -1) - (expectedLargeMain + expectedLargeSub)) < 1e-12)

	// Strictly proportional ratio 700 / 200 = 3.5 (would be 1.0 under equal split)
	assert.ok(Math.abs((largeRow.taxCostUsd! / smallRow.taxCostUsd!) - 3.5) < 1e-9)
	assert.ok(Math.abs((largeRow.taxTokens / smallRow.taxTokens) - 3.5) < 1e-9)
})

test('marks deadWeight only for skills listed in >= 20 threads with 0 invocations and produces actionable recommendation', () => {
	const snapshots = loadPriceSnapshots()
	const baseAt = Date.UTC(2026, 10, 1, 10, 0, 0)

	const cat20: Catalog = {
		hash: 'cat_20',
		entries: [
			{ name: 'dead-skill', chars: 500 },
			{ name: 'active-skill', chars: 300 },
			{ name: 'almost-dead', chars: 200 },
		],
	}
	const cat20OnlyTwo: Catalog = {
		hash: 'cat_20_two',
		entries: [
			{ name: 'dead-skill', chars: 500 },
			{ name: 'active-skill', chars: 300 },
		],
	}

	const threads: Thread[] = []
	const requests: Request[] = []
	const additions: Addition[] = []
	const invocations: SkillInvocation[] = []

	for (let i = 0; i < DEAD_WEIGHT_MIN_THREADS; i += 1) {
		const id = `t-dw-${i}`
		const source = i < 5 ? 'main' : 'subagent'
		threads.push(makeThread(id, source))
		requests.push(
			makeRequest({
				id: `req-${i}`,
				thread: id,
				seq: 0,
				at: baseAt + i * 86_400_000,
				cacheWrite5m: 10_000,
				output: 100,
			}),
		)
		// First 19 threads include almost-dead; 20th thread excludes almost-dead so it sits at 19 threads.
		const cat = i < DEAD_WEIGHT_MIN_THREADS - 1 ? cat20 : cat20OnlyTwo
		additions.push(
			makeAddition({
				thread: id,
				seq: 0,
				kind: 'skill_catalog',
				name: 'skill_listing',
				key: cat.hash,
				chars: 2_610,
			}),
		)
	}
	invocations.push({ thread: 't-dw-0' as ThreadId, seq: 0, name: 'active-skill', toolUseId: 'tu_act_0' })

	const analysis = analyzeSkills({
		threads,
		requests,
		additions,
		catalogs: [cat20, cat20OnlyTwo],
		invocations,
		snapshots,
	})

	const deadRow = analysis.rows.find((r) => r.name === 'dead-skill')!
	const almostRow = analysis.rows.find((r) => r.name === 'almost-dead')!
	const activeRow = analysis.rows.find((r) => r.name === 'active-skill')!

	assert.equal(deadRow.listedThreads, 20)
	assert.equal(deadRow.invocations, 0)
	assert.equal(deadRow.deadWeight, true)

	assert.equal(almostRow.listedThreads, 19)
	assert.equal(almostRow.invocations, 0)
	assert.equal(almostRow.deadWeight, false)

	assert.equal(activeRow.listedThreads, 20)
	assert.equal(activeRow.invocations, 1)
	assert.equal(activeRow.deadWeight, false)

	assert.equal(analysis.totals.deadWeightSkills, 1)
	assert.equal(analysis.totals.unusedSkills, 2)
	assert.equal(analysis.recommendation.kind, 'prune_dead_weight_skills')
	assert.equal(analysis.recommendation.deadWeightSkills, 1)
	assert.ok(analysis.recommendation.netUsd > 0)
	assert.ok(analysis.recommendation.netPerWeekUsd !== null && analysis.recommendation.netPerWeekUsd > 0)
	assert.equal(analysis.recommendation.basis, 'estimated')
	// Recommendation prose must stay privacy-safe (no skill names embedded).
	assert.ok(!analysis.recommendation.action.includes('dead-skill'))
})

test('workCost sums Request.skill with exact basis, never adds to taxCost, and unpriced models yield null', () => {
	// Test-owned snapshot: prices claude-opus-5-5 explicitly and deliberately omits synth-unpriced-model.
	const fixedSnapshots: readonly PriceSnapshot[] = [
		{
			asOf: '2026-11-24',
			asOfMs: Date.UTC(2026, 10, 24, 0, 0, 0),
			source: 'test-fixture',
			models: {
				'claude-opus-5-5': {
					input: 4,
					output: 20,
					cacheRead: 0.2,
					cacheWrite5m: 5,
					cacheWrite1h: 8,
					derived: [],
					largePrompt: null,
				},
			},
		},
	]
	const t1 = makeThread('t-work-1', 'main')
	const t2 = makeThread('t-work-2', 'main')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)
	const catalog: Catalog = {
		hash: 'cat_work',
		entries: [
			{ name: 'work-skill', chars: 500 },
			{ name: 'other-skill', chars: 500 },
		],
	}

	// Opus 5.5 request under work-skill:
	// cacheRead=100,000 (0.2/M = 0.02) + cacheWrite5m=10,000 (5/M = 0.05) + output=1,000 (20/M = 0.02) = $0.09
	const requests: Request[] = [
		makeRequest({
			id: 'w1',
			thread: 't-work-1',
			seq: 0,
			at: baseAt,
			cacheRead: 100_000,
			cacheWrite5m: 10_000,
			output: 1_000,
			skill: 'work-skill',
		}),
		// Unpriced model omitted from fixedSnapshots -> workCostUsd must be null, never 0
		makeRequest({
			id: 'w2',
			thread: 't-work-2',
			seq: 0,
			at: baseAt + 60_000,
			model: 'synth-unpriced-model',
			uncached: 1_000,
			output: 500,
			skill: 'unpriced-skill',
		}),
	]
	const additions: Addition[] = [
		makeAddition({ thread: 't-work-1', seq: 0, kind: 'skill_catalog', name: 'skill_listing', key: catalog.hash, chars: 2_610 }),
	]

	const analysis = analyzeSkills({
		threads: [t1, t2],
		requests,
		additions,
		catalogs: [catalog],
		snapshots: fixedSnapshots,
	})

	const workRow = analysis.rows.find((r) => r.name === 'work-skill')!
	assert.equal(workRow.workRequests, 1)
	assert.ok(Math.abs((workRow.workCostUsd ?? -1) - 0.09) < 1e-12)
	assert.equal(workRow.workBasis, 'exact')
	assert.equal(workRow.taxCostUsd, 0)
	assert.equal(workRow.invocations, 1)

	const unpricedRow = analysis.rows.find((r) => r.name === 'unpriced-skill')!
	assert.equal(unpricedRow.workRequests, 1)
	assert.equal(unpricedRow.workCostUsd, null)
	assert.equal(unpricedRow.workBasis, 'estimated')
})

test('bodyCarryCost includes both initial user.isMeta skill_body and post-compaction invoked_skills re-injection', async () => {
	await withTempDir(async (claudeDir) => {
		const projectDir = join(claudeDir, 'projects', 'proj-compact')
		mkdirSync(projectDir, { recursive: true })
		const listingContent = '- compact-skill: Handles compaction testing\n- idle-skill: Never used'
		const lines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-compact',
				timestamp: '2026-11-24T10:00:00.000Z',
				attachment: {
					type: 'skill_listing',
					content: listingContent,
					skillCount: 2,
					isInitial: true,
					names: ['compact-skill', 'idle-skill'],
				},
			}),
			// Segment 0, seq 0: assistant calls Skill(compact-skill)
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-compact',
				timestamp: '2026-11-24T10:00:05.000Z',
				message: {
					id: 'msg_c0',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [
						{ type: 'tool_use', id: 'tu_compact_skill', name: 'Skill', input: { skill: 'compact-skill' } },
					],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 10_000,
						cache_creation: { ephemeral_5m_input_tokens: 10_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 100,
					},
				},
			}),
			// Segment 0: user.isMeta skill_body for compact-skill
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-compact',
				timestamp: '2026-11-24T10:00:06.000Z',
				isMeta: true,
				sourceToolUseID: 'tu_compact_skill',
				message: { role: 'user', content: 'S'.repeat(6_300) },
			}),
			// Segment 0, seq 1: carries initial skill_body (appended = 12,100 - 10,000 - 100 = 2,000 exact tokens)
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-compact',
				timestamp: '2026-11-24T10:00:10.000Z',
				attributionSkill: 'compact-skill',
				message: {
					id: 'msg_c1',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: 'working' }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 10_000,
						cache_creation_input_tokens: 2_100,
						cache_creation: { ephemeral_5m_input_tokens: 2_100, ephemeral_1h_input_tokens: 0 },
						output_tokens: 100,
					},
				},
			}),
			// Compaction boundary -> segment 1
			JSON.stringify({
				type: 'system',
				subtype: 'compact_boundary',
				sessionId: 'sess-compact',
				timestamp: '2026-11-24T10:01:00.000Z',
				compactMetadata: { trigger: 'auto', preTokens: 12_100, postTokens: 6_000 },
			}),
			// Post-compaction invoked_skills re-injection
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-compact',
				timestamp: '2026-11-24T10:01:01.000Z',
				attachment: {
					type: 'invoked_skills',
					skills: [{ name: 'compact-skill', content: 'R'.repeat(6_300) }],
				},
			}),
			// Segment 1, seq 2: carries re-injected skill_body
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-compact',
				timestamp: '2026-11-24T10:01:05.000Z',
				attributionSkill: 'compact-skill',
				message: {
					id: 'msg_c2',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: 'after compaction' }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 6_000,
						cache_creation: { ephemeral_5m_input_tokens: 6_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 100,
					},
				},
			}),
			// Segment 1, seq 3: re-reads re-injected skill_body from cache
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-compact',
				timestamp: '2026-11-24T10:01:10.000Z',
				attributionSkill: 'compact-skill',
				message: {
					id: 'msg_c3',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: 'done' }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 6_000,
						cache_creation_input_tokens: 200,
						cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 0 },
						output_tokens: 50,
					},
				},
			}),
		]
		writeFileSync(join(projectDir, 'sess-compact.jsonl'), `${lines.join('\n')}\n`, 'utf8')

		const synced = await syncClaude({ claudeDir })
		const bodyAdditions = synced.additions.filter((a) => a.kind === 'skill_body')
		assert.equal(bodyAdditions.length, 2, 'expected both initial skill_body and post-compaction invoked_skills')

		const ledger = analyzeLedger({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			snapshots: synced.snapshots,
		})
		const bodyEntries = ledger.entries.filter((e) => e.addition.kind === 'skill_body')
		assert.equal(bodyEntries.length, 2)
		const expectedBodyCarryUsd =
			(bodyEntries[0]!.carryCostUsd ?? 0) + (bodyEntries[1]!.carryCostUsd ?? 0)
		assert.ok((bodyEntries[0]!.carryCostUsd ?? 0) > 0)
		assert.ok((bodyEntries[1]!.carryCostUsd ?? 0) > 0)

		const analysis = analyzeSkills({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			catalogs: synced.catalogs,
			invocations: synced.skillInvocations,
			snapshots: synced.snapshots,
			ledger,
		})

		const row = analysis.rows.find((r) => r.name === 'compact-skill')!
		assert.equal(row.invocations, 1, 're-injection after compaction must not double-count invocation')
		assert.ok(Math.abs((row.bodyCarryCostUsd ?? -1) - expectedBodyCarryUsd) < 1e-12)
		assert.ok(row.bodyCarryCostUsd! > (bodyEntries[0]!.carryCostUsd ?? 0))
		assert.equal(row.taxCostUsd, 0)
	})
})

test('deduplicates shared skill_listing by hash, parses qualifiers/multiline entries with 100% match, counts mismatches, and blocks SENTINEL-PRIVATE everywhere', async () => {
	await withTempDir(async (claudeDir) => {
		const projectDir = join(claudeDir, 'projects', 'proj-dedupe')
		const subDir = join(projectDir, 'sess-one', 'subagents')
		mkdirSync(subDir, { recursive: true })

		// Shared listing across main + subagent, carrying SENTINEL_PRIVATE in every description + multi-line + prose bullet + bare + qualified + namespaced.
		const sharedListing = [
			`- alpha-skill: ${SENTINEL_PRIVATE} first line`,
			`continuation line carrying ${SENTINEL_PRIVATE}`,
			`- Use this when the user asks about ${SENTINEL_PRIVATE}`,
			`- bare-skill`,
			`- bun (Bundled): ${SENTINEL_PRIVATE} bundled description`,
			`- plugin:sub-skill: ${SENTINEL_PRIVATE} ${'x'.repeat(300)}`,
		].join('\n')
		const sharedNames = ['alpha-skill', 'bare-skill', 'bun', 'plugin:sub-skill']

		// Verify pure parser rejects delimiter-free prose bullets deterministically from content alone while keeping bare-skill
		const parsedEntries = parseSkillListingContent(sharedListing)
		assert.deepEqual(
			parsedEntries.map((e) => e.name),
			sharedNames,
		)
		assert.ok(!JSON.stringify(parsedEntries).includes(SENTINEL_PRIVATE))
		// Multi-line continuation and prose bullet must be folded into alpha-skill chars
		assert.ok(
			parsedEntries[0]!.chars >
				`- alpha-skill: ${SENTINEL_PRIVATE} first line`.length +
					`- Use this when the user asks about ${SENTINEL_PRIVATE}`.length,
		)

		const mainLines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-one',
				timestamp: '2026-11-24T10:00:00.000Z',
				attachment: {
					type: 'skill_listing',
					content: sharedListing,
					skillCount: sharedNames.length,
					isInitial: true,
					names: sharedNames,
				},
			}),
			// Split assistant blocks repeating the same Skill tool_use id -> must count 1 invocation
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-one',
				timestamp: '2026-11-24T10:00:05.000Z',
				attributionSkill: 'alpha-skill',
				message: {
					id: 'msg_d1',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [
						{ type: 'tool_use', id: 'tu_sk_1', name: 'Skill', input: { skill: 'alpha-skill', args: SENTINEL_PRIVATE } },
					],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 8_000,
						cache_creation: { ephemeral_5m_input_tokens: 8_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 50,
					},
				},
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-one',
				timestamp: '2026-11-24T10:00:06.000Z',
				attributionSkill: 'alpha-skill',
				message: {
					id: 'msg_d1',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [
						{ type: 'tool_use', id: 'tu_sk_1', name: 'Skill', input: { skill: 'alpha-skill', args: SENTINEL_PRIVATE } },
						{ type: 'text', text: SENTINEL_PRIVATE },
					],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 8_000,
						cache_creation: { ephemeral_5m_input_tokens: 8_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 150,
					},
				},
			}),
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-one',
				timestamp: '2026-11-24T10:00:07.000Z',
				isMeta: true,
				sourceToolUseID: 'tu_sk_1',
				message: { role: 'user', content: `Skill instructions containing ${SENTINEL_PRIVATE}` },
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-one',
				timestamp: '2026-11-24T10:00:10.000Z',
				attributionSkill: 'ghost-skill',
				message: {
					id: 'msg_d2',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: SENTINEL_PRIVATE }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 8_000,
						cache_creation_input_tokens: 1_000,
						cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 100,
					},
				},
			}),
			`{"type":"assistant","broken":"${SENTINEL_PRIVATE}`,
		]
		writeFileSync(join(projectDir, 'sess-one.jsonl'), `${mainLines.join('\n')}\n`, 'utf8')

		// Subagent shares the EXACT SAME skill_listing content!
		const subLines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-one',
				timestamp: '2026-11-24T10:00:15.000Z',
				attachment: {
					type: 'skill_listing',
					content: sharedListing,
					skillCount: sharedNames.length,
					isInitial: true,
					names: sharedNames,
				},
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-one',
				timestamp: '2026-11-24T10:00:20.000Z',
				message: {
					id: 'msg_sub_d1',
					role: 'assistant',
					model: 'claude-sonnet-5-5',
					content: [{ type: 'text', text: SENTINEL_PRIVATE }],
					usage: {
						input_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 6_000,
						cache_creation: { ephemeral_5m_input_tokens: 6_000, ephemeral_1h_input_tokens: 0 },
						output_tokens: 100,
					},
				},
			}),
		]
		writeFileSync(join(subDir, 'agent-sub1.jsonl'), `${subLines.join('\n')}\n`, 'utf8')
		writeFileSync(
			join(subDir, 'agent-sub1.meta.json'),
			JSON.stringify({ agentType: 'Explore', toolUseId: 'tu_parent_sub', description: SENTINEL_PRIVATE }),
			'utf8',
		)

		const corpus = await readClaudeCorpus({ claudeDir })
		// Shared listing across 2 threads is stored ONCE in Catalog!
		assert.equal(corpus.catalogs.length, 1)
		assert.equal(corpus.skillCatalogStats.distinctCatalogs, 1)
		assert.equal(corpus.skillCatalogStats.listingsSeen, 2)
		assert.equal(corpus.skillCatalogStats.mismatchedListings, 0)
		assert.equal(corpus.skillCatalogStats.mismatchedEntries, 0)

		const catalogAdditions = corpus.additions.filter((a) => a.kind === 'skill_catalog')
		assert.equal(catalogAdditions.length, 2)
		assert.equal(catalogAdditions[0]!.key, corpus.catalogs[0]!.hash)
		assert.equal(catalogAdditions[1]!.key, corpus.catalogs[0]!.hash)
		assert.equal(catalogAdditions[0]!.chars, sharedListing.length)

		// Split Skill tool_use block counted once
		assert.equal(corpus.skillInvocations.length, 1)
		assert.equal(corpus.skillInvocations[0]!.name, 'alpha-skill')

		// SENTINEL-PRIVATE must not leak into any adapter fact or parse error
		assert.ok(!JSON.stringify(corpus).includes(SENTINEL_PRIVATE))

		const synced = await syncClaude({ claudeDir })
		const skillsView: SkillsView = buildSkillsView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			catalogs: synced.catalogs,
			invocations: synced.skillInvocations,
			snapshots: synced.snapshots,
		})
		const doctorView: DoctorView = buildDoctorView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			catalogs: synced.catalogs,
			skillInvocations: synced.skillInvocations,
			skillCatalogStats: synced.skillCatalogStats,
			costStates: synced.costStates,
			parseErrors: synced.parseErrors,
			snapshots: synced.snapshots,
		})

		assert.equal(doctorView.skills.distinctCatalogs, 1)
		assert.equal(doctorView.skills.mismatchedListings, 0)
		assert.equal(doctorView.skills.entryMatchRatio, 1)
		// Name match: alpha-skill matched listing; ghost-skill was not in listing -> 1/2
		assert.equal(doctorView.skills.nameMatch.invokedPairs, 2)
		assert.equal(doctorView.skills.nameMatch.matchedPairs, 1)
		assert.equal(doctorView.skills.nameMatch.unmatchedPairs, 1)
		assert.equal(doctorView.skills.nameMatch.unlistedThreadPairs, 0)

		assert.ok(!JSON.stringify(skillsView).includes(SENTINEL_PRIVATE))
		assert.ok(!JSON.stringify(doctorView).includes(SENTINEL_PRIVATE))

		// CLI checks: skills --summary must contain ZERO skill names, paths, or private sentinel
		const ledgerHome = join(claudeDir, '.test-ledger-home')
		const run = async (args: string[]) => {
			const out: string[] = []
			const err: string[] = []
			const code = await runCli(
				args,
				{ stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
				{ claudeDir, ledgerHome },
			)
			return { code, stdout: out.join('\n'), stderr: err.join('\n') }
		}

		const summaryOut = await run(['skills', '--summary'])
		assert.equal(summaryOut.code, 0)
		assert.ok(!summaryOut.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(!summaryOut.stdout.includes('alpha-skill'))
		assert.ok(!summaryOut.stdout.includes('plugin:sub-skill'))
		assert.ok(!summaryOut.stdout.includes('ghost-skill'))
		assert.ok(!summaryOut.stdout.includes('sess-one'))
		assert.ok(summaryOut.stdout.includes('distinct_catalogs: 1'))
		assert.ok(!summaryOut.stdout.includes('usd'), 'skills shows counts, no cost')

		const countsJson = await run(['skills', '--json'])
		assert.equal(countsJson.code, 0)
		assert.ok(!countsJson.stdout.includes(SENTINEL_PRIVATE))
		const counts = JSON.parse(countsJson.stdout) as { rows: { name: string; invocations: number }[] }
		assert.ok(counts.rows.find((r) => r.name === 'alpha-skill')!.invocations > 0)
		assert.equal(counts.rows.find((r) => r.name === 'plugin:sub-skill')!.invocations, 0)
		assert.ok(!countsJson.stdout.includes('Usd'), 'no cost fields in --json')

		const doctorSummary = await run(['doctor', '--summary'])
		assert.equal(doctorSummary.code, 0)
		assert.ok(!doctorSummary.stdout.includes(SENTINEL_PRIVATE))
		assert.ok(doctorSummary.stdout.includes('skill_catalogs: distinct=1 listings=2'))
		assert.ok(doctorSummary.stdout.includes('mismatches=0'))
		assert.ok(doctorSummary.stdout.includes('skill_name_match: matched=1/2'))
	})
})

test('doctor reports mismatches when skill_listing content diverges from names[]', async () => {
	await withTempDir(async (claudeDir) => {
		const projectDir = join(claudeDir, 'projects', 'proj-mismatch')
		mkdirSync(projectDir, { recursive: true })
		const lines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-mm',
				timestamp: '2026-11-24T10:00:00.000Z',
				attachment: {
					type: 'skill_listing',
					content: '- alpha: desc\n- unexpected-entry: desc',
					skillCount: 2,
					isInitial: true,
					names: ['alpha', 'beta'],
				},
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-mm',
				timestamp: '2026-11-24T10:00:05.000Z',
				message: {
					id: 'msg_mm1',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: 'ok' }],
					usage: {
						input_tokens: 100,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 1_000,
						output_tokens: 50,
					},
				},
			}),
		]
		writeFileSync(join(projectDir, 'sess-mm.jsonl'), `${lines.join('\n')}\n`, 'utf8')

		const synced = await syncClaude({ claudeDir })
		const doctor = buildDoctorView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			catalogs: synced.catalogs,
			skillInvocations: synced.skillInvocations,
			skillCatalogStats: synced.skillCatalogStats,
			costStates: synced.costStates,
			parseErrors: synced.parseErrors,
			snapshots: synced.snapshots,
		})
		assert.equal(doctor.skills.listingsSeen, 1)
		assert.equal(doctor.skills.comparedListings, 1)
		assert.equal(doctor.skills.comparedEntries, 2)
		assert.equal(doctor.skills.mismatchedListings, 1)
		assert.equal(doctor.skills.mismatchedEntries, 1)
		assert.equal(doctor.skills.entryMatchRatio, 0.5)
	})
})

test('doctor match rate counts only compared listing slots and reports null/n/a when no listing has names[]', async () => {
	await withTempDir(async (claudeDir) => {
		const projectDir = join(claudeDir, 'projects', 'proj-slots')
		mkdirSync(projectDir, { recursive: true })
		// Listing 1: compared (1 expected vs 2 parsed -> 2 slots, 1 mismatch)
		// Listing 2: compared (2 expected vs 1 parsed -> 2 slots, 1 mismatch) -> total comparedEntries = 4, mismatchedEntries = 2 -> 50%
		// Listing 3: uncompared (no names[], 5 parsed entries) -> MUST NOT dilute match rate!
		const lines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-slots',
				timestamp: '2026-11-24T10:00:00.000Z',
				attachment: {
					type: 'skill_listing',
					content: '- s1: a\n- s2: b',
					names: ['s1'],
				},
			}),
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-slots',
				timestamp: '2026-11-24T10:00:01.000Z',
				attachment: {
					type: 'skill_listing',
					content: '- s1: a',
					names: ['s1', 's3'],
				},
			}),
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-slots',
				timestamp: '2026-11-24T10:00:02.000Z',
				attachment: {
					type: 'skill_listing',
					content: '- u1: x\n- u2: x\n- u3: x\n- u4: x\n- u5: x',
				},
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-slots',
				timestamp: '2026-11-24T10:00:05.000Z',
				message: {
					id: 'msg_sl1',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: 'ok' }],
					usage: { input_tokens: 100, cache_creation_input_tokens: 1_000, output_tokens: 50 },
				},
			}),
		]
		writeFileSync(join(projectDir, 'sess-slots.jsonl'), `${lines.join('\n')}\n`, 'utf8')

		const synced = await syncClaude({ claudeDir })
		const doctor = buildDoctorView({
			threads: synced.threads,
			requests: synced.requests,
			additions: synced.additions,
			catalogs: synced.catalogs,
			skillInvocations: synced.skillInvocations,
			skillCatalogStats: synced.skillCatalogStats,
			costStates: synced.costStates,
			parseErrors: synced.parseErrors,
			snapshots: synced.snapshots,
		})
		assert.equal(doctor.skills.listingsSeen, 3)
		assert.equal(doctor.skills.comparedListings, 2)
		assert.equal(doctor.skills.comparedEntries, 4)
		assert.equal(doctor.skills.parsedEntries, 8)
		assert.equal(doctor.skills.mismatchedEntries, 2)
		assert.equal(doctor.skills.entryMatchRatio, 0.5)

		// No compared listings -> entryMatchRatio must be null (unavailable)
		const emptyDoctor = buildDoctorView({
			threads: [],
			requests: [],
			costStates: [],
			parseErrors: [],
			snapshots: synced.snapshots,
		})
		assert.equal(emptyDoctor.skills.comparedListings, 0)
		assert.equal(emptyDoctor.skills.entryMatchRatio, null)
	})
})

test('buffers zero-prompt stub catalog into first populated request weighted split and excludes stub from ratio fitting', () => {
	const snapshots = loadPriceSnapshots()
	const thread = makeThread('t-zero-first', 'main')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)
	const catalog: Catalog = {
		hash: 'cat_zero_first',
		entries: [
			{ name: 'used-skill', chars: 200 },
			{ name: 'idle-skill', chars: 800 },
		],
	}
	const requests: Request[] = [
		// seq 0: zero-prompt stub carrying skill_catalog (2,610 chars -> 1,000 est tokens at 2.61)
		makeRequest({ id: 'z0', thread: 't-zero-first', seq: 0, at: baseAt, uncached: 0, cacheRead: 0, cacheWrite5m: 0, output: 0 }),
		// seq 1: first populated request (P=10,000) carrying a user addition (2,300 chars -> 1,000 est tokens at 2.30)
		makeRequest({
			id: 'z1',
			thread: 't-zero-first',
			seq: 1,
			at: baseAt + 5_000,
			cacheWrite5m: 10_000,
			output: 100,
			skill: 'used-skill',
		}),
	]
	const additions: Addition[] = [
		makeAddition({ thread: 't-zero-first', seq: 0, kind: 'skill_catalog', name: 'skill_listing', key: catalog.hash, chars: 2_610 }),
		makeAddition({ thread: 't-zero-first', seq: 1, kind: 'user', chars: 2_300 }),
	]

	// Ratio fitting MUST ignore the zero-prompt stub predecessor (must not emit a bogus 2300/10000 = 0.23 sample)
	const fitted = fitCharsPerTokenRatios(requests, additions)
	assert.equal(fitted.length, 0)

	const ledger = analyzeLedger({ threads: [thread], requests, additions, snapshots })
	const catEntry = ledger.entries.find((e) => e.addition.kind === 'skill_catalog')!
	const userEntry = ledger.entries.find((e) => e.addition.kind === 'user')!
	// Both entered before the first populated request: catalog gets 1,000 tokens (unshrunk), user gets 1,000 tokens (NOT 10,000!)
	assert.ok(Math.abs(catEntry.ownTokens - 1_000) < 1e-6)
	assert.ok(Math.abs(userEntry.ownTokens - 1_000) < 1e-6)

	const analysis = analyzeSkills({
		threads: [thread],
		requests,
		additions,
		catalogs: [catalog],
		snapshots,
		ledger,
	})

	assert.equal(analysis.nameMatch.invokedPairs, 1)
	assert.equal(analysis.nameMatch.matchedPairs, 1)
	assert.equal(analysis.nameMatch.unlistedThreadPairs, 0)
	const idleRow = analysis.rows.find((r) => r.name === 'idle-skill')!
	// 80% of 1,000 catalog tokens = 800 tokens, priced at Opus 5m write ($5/M) = $0.004
	assert.ok(Math.abs(idleRow.taxTokens - 800) < 1e-6)
	assert.ok(Math.abs((idleRow.taxCostUsd ?? -1) - 0.004) < 1e-9)
})

test('does not double-count replayed skill invocations on forked threads while still suppressing tax for already-invoked skills', () => {
	const snapshots = loadPriceSnapshots()
	const tOrig = makeThread('t-orig', 'main')
	const tFork = makeThread('t-fork', 'main')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)
	const catalog: Catalog = {
		hash: 'cat_fork',
		entries: [
			{ name: 'alpha', chars: 500 },
			{ name: 'beta', chars: 500 },
		],
	}

	const requests: Request[] = [
		makeRequest({ id: 'orig_0', thread: 't-orig', seq: 0, at: baseAt, cacheWrite5m: 10_000, output: 100, skill: 'alpha' }),
		// Fork replays orig_0 (with skill: 'alpha') and then continues with a new non-replay request without skill attribution
		makeRequest({
			id: 'orig_0',
			thread: 't-fork',
			seq: 0,
			at: baseAt + 60_000,
			cacheWrite5m: 10_000,
			output: 100,
			skill: 'alpha',
			replayOf: 'orig_0',
		}),
		makeRequest({
			id: 'fork_1',
			thread: 't-fork',
			seq: 1,
			at: baseAt + 65_000,
			cacheRead: 10_000,
			cacheWrite5m: 500,
			output: 100,
		}),
	]
	const additions: Addition[] = [
		makeAddition({ thread: 't-orig', seq: 0, kind: 'skill_catalog', name: 'skill_listing', key: catalog.hash, chars: 2_610 }),
		makeAddition({ thread: 't-fork', seq: 0, kind: 'skill_catalog', name: 'skill_listing', key: catalog.hash, chars: 2_610 }),
	]
	const invocations: SkillInvocation[] = [
		{ thread: 't-orig' as ThreadId, seq: 0, name: 'alpha', toolUseId: 'tu_alpha_1' },
		{ thread: 't-fork' as ThreadId, seq: 0, name: 'alpha', toolUseId: 'tu_alpha_1' },
	]

	const analysis = analyzeSkills({
		threads: [tOrig, tFork],
		requests,
		additions,
		catalogs: [catalog],
		invocations,
		snapshots,
	})

	const alpha = analysis.rows.find((r) => r.name === 'alpha')!
	const beta = analysis.rows.find((r) => r.name === 'beta')!
	// Original call is counted exactly once (not duplicated by the fork's replayed prefix), and alpha pays $0 tax on both threads.
	assert.equal(alpha.invocations, 1)
	assert.equal(alpha.invokedThreads, 1)
	assert.equal(alpha.taxCostUsd, 0)
	assert.ok((beta.taxCostUsd ?? 0) > 0)
})

test('counts zero-prompt stub thread toward listedThreads and deadWeight without adding tax', () => {
	const snapshots = loadPriceSnapshots()
	const baseAt = Date.UTC(2026, 10, 1, 10, 0, 0)
	const catalog: Catalog = {
		hash: 'cat_stub_20',
		entries: [{ name: 'stub-dead', chars: 400 }],
	}

	const threads: Thread[] = []
	const requests: Request[] = []
	const additions: Addition[] = []
	for (let i = 0; i < DEAD_WEIGHT_MIN_THREADS; i += 1) {
		const id = `t-sd-${i}`
		threads.push(makeThread(id, 'subagent'))
		// First 19 threads have populated prompts; 20th thread has only a zero-prompt stub!
		requests.push(
			makeRequest({
				id: `req-sd-${i}`,
				thread: id,
				seq: 0,
				at: baseAt + i * 3_600_000,
				cacheWrite5m: i < DEAD_WEIGHT_MIN_THREADS - 1 ? 5_000 : 0,
				output: i < DEAD_WEIGHT_MIN_THREADS - 1 ? 50 : 0,
			}),
		)
		additions.push(
			makeAddition({
				thread: id,
				seq: 0,
				kind: 'skill_catalog',
				name: 'skill_listing',
				key: catalog.hash,
				chars: 2_610,
			}),
		)
	}

	const analysis = analyzeSkills({ threads, requests, additions, catalogs: [catalog], snapshots })
	const row = analysis.rows.find((r) => r.name === 'stub-dead')!
	assert.equal(row.listedThreads, 20)
	assert.equal(row.deadWeight, true)
	assert.equal(analysis.totals.deadWeightSkills, 1)
	// Tax comes strictly from the 19 populated threads (19 * 1,000 tokens * $5/M = $0.095)
	assert.ok(Math.abs((row.taxCostUsd ?? -1) - 0.095) < 1e-9)
})

test('discloses row truncation in CLI text output when totalRows exceeds SKILLS_VIEW_MAX_ROWS', () => {
	const snapshots = loadPriceSnapshots()
	const thread = makeThread('t-many', 'main')
	const entries = Array.from({ length: SKILLS_VIEW_MAX_ROWS + 5 }, (_, idx) => ({
		name: `skill-${String(idx).padStart(3, '0')}`,
		chars: 100,
	}))
	const catalog: Catalog = { hash: 'cat_many', entries }
	const requests = [
		makeRequest({
			id: 'r-many-0',
			thread: 't-many',
			seq: 0,
			at: Date.UTC(2026, 10, 24, 10, 0, 0),
			cacheWrite5m: 50_000,
			output: 100,
		}),
	]
	const additions = [
		makeAddition({
			thread: 't-many',
			seq: 0,
			kind: 'skill_catalog',
			name: 'skill_listing',
			key: catalog.hash,
			chars: entries.length * 100,
		}),
	]
	const view = buildSkillsView({ threads: [thread], requests, additions, catalogs: [catalog], snapshots })
	assert.equal(view.totalRows, SKILLS_VIEW_MAX_ROWS + 5)
	assert.equal(view.rows.length, SKILLS_VIEW_MAX_ROWS)

	const textOut = formatSkillsView(view, 'text')
	assert.ok(textOut.includes(`showing: ${SKILLS_VIEW_MAX_ROWS} of ${SKILLS_VIEW_MAX_ROWS + 5} skills`))
})

test('preserves introducedOnReplay on buffered zero-prompt stub skill_body merged into a non-replay request', () => {
	const snapshots = loadPriceSnapshots()
	const tFork = makeThread('t-stub-replay-fork', 'main')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)
	const requests: Request[] = [
		// seq 0: zero-prompt REPLAY stub carrying a replayed skill_body
		makeRequest({
			id: 'orig_stub',
			thread: 't-stub-replay-fork',
			seq: 0,
			at: baseAt,
			uncached: 0,
			cacheRead: 0,
			cacheWrite5m: 0,
			output: 0,
			replayOf: 'orig_stub',
		}),
		// seq 1: populated NON-replay continuation request
		makeRequest({
			id: 'fork_cont_1',
			thread: 't-stub-replay-fork',
			seq: 1,
			at: baseAt + 5_000,
			cacheWrite5m: 10_000,
			output: 100,
		}),
	]
	const additions: Addition[] = [
		makeAddition({
			thread: 't-stub-replay-fork',
			seq: 0,
			kind: 'skill_body',
			name: 'replayed-skill',
			toolUseId: 'tu_rep_body',
			chars: 3_150,
		}),
	]

	const ledger = analyzeLedger({ threads: [tFork], requests, additions, snapshots })
	const bodyEntry = ledger.entries.find((e) => e.addition.kind === 'skill_body')!
	assert.equal(bodyEntry.introducedOnReplay, true)

	const analysis = analyzeSkills({ threads: [tFork], requests, additions, catalogs: [], snapshots, ledger })
	const row = analysis.rows.find((r) => r.name === 'replayed-skill')!
	// Replayed body must not inflate ownTokens or create a spurious fallback invocation on the fork.
	assert.equal(row.bodyCarryOwnTokens, 0)
	assert.ok(row.bodyCarryTokens > 0)
	assert.equal(row.invocations, 0)
	assert.equal(row.invokedThreads, 0)
})

test('preserves chronological tool-call producer across a zero-prompt intermediate request', () => {
	const snapshots = loadPriceSnapshots()
	const thread = makeThread('t-producer-zero', 'main')
	const baseAt = Date.UTC(2026, 10, 24, 10, 0, 0)
	// Request A: populated, 100 output tokens, 100 nonThinkingOutputChars
	// Request B: zero prompt tokens, 200 output tokens, 400 nonThinkingOutputChars (produces 100-char tool_use)
	// Request C: populated, receives B's tool_result -> must allocate 200 * (100 / 400) = 50 callTokens from B, NOT 100 from A.
	const requests: Request[] = [
		{
			...makeRequest({ id: 'req_a', thread: 't-producer-zero', seq: 0, at: baseAt, cacheWrite5m: 5_000, output: 100 }),
			nonThinkingOutputChars: 100,
		},
		{
			...makeRequest({
				id: 'req_b',
				thread: 't-producer-zero',
				seq: 1,
				at: baseAt + 5_000,
				uncached: 0,
				cacheRead: 0,
				cacheWrite5m: 0,
				output: 200,
			}),
			nonThinkingOutputChars: 400,
		},
		makeRequest({
			id: 'req_c',
			thread: 't-producer-zero',
			seq: 2,
			at: baseAt + 10_000,
			cacheRead: 5_000,
			cacheWrite5m: 2_000,
			output: 50,
		}),
	]
	const additions: Addition[] = [
		{
			...makeAddition({
				thread: 't-producer-zero',
				seq: 2,
				kind: 'tool_result',
				name: 'Read',
				toolUseId: 'tu_from_b',
				chars: 1_000,
			}),
			callChars: 100,
		},
	]

	const ledger = analyzeLedger({ threads: [thread], requests, additions, snapshots })
	const toolEntry = ledger.entries.find((e) => e.addition.kind === 'tool_result')!
	assert.ok(Math.abs(toolEntry.callTokens - 50) < 1e-9)
	// rawDelta = 7,000 - 5,000 = 2,000; retained output = A(100) + B(200) = 300 -> appended ownTokens = 1,700 (not 1,900)
	assert.ok(Math.abs(toolEntry.ownTokens - 1_700) < 1e-9)
	assert.ok(ledger.closure.maxRequestConservationErrorUsd < 1e-12)
})

test('catalog parsing depends strictly on hashed content and is independent of names[] attachment order', async () => {
	await withTempDir(async (claudeDir) => {
		const projectDir = join(claudeDir, 'projects', 'proj-order')
		mkdirSync(projectDir, { recursive: true })
		const sharedContent = '- alpha\n- beta'
		const lines = [
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-order',
				timestamp: '2026-11-24T10:00:00.000Z',
				attachment: { type: 'skill_listing', content: sharedContent, names: ['alpha'] },
			}),
			JSON.stringify({
				type: 'attachment',
				sessionId: 'sess-order',
				timestamp: '2026-11-24T10:00:01.000Z',
				attachment: { type: 'skill_listing', content: sharedContent, names: ['alpha', 'beta'] },
			}),
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-order',
				timestamp: '2026-11-24T10:00:05.000Z',
				message: {
					id: 'msg_ord1',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'text', text: 'ok' }],
					usage: { input_tokens: 100, cache_creation_input_tokens: 1_000, output_tokens: 50 },
				},
			}),
		]
		writeFileSync(join(projectDir, 'sess-order.jsonl'), `${lines.join('\n')}\n`, 'utf8')

		const corpus = await readClaudeCorpus({ claudeDir })
		assert.equal(corpus.catalogs.length, 1)
		assert.deepEqual(
			corpus.catalogs[0]!.entries.map((e) => e.name),
			['alpha', 'beta'],
		)
		// Only the first attachment (names: ['alpha']) mismatched; the second (['alpha', 'beta']) matched cleanly!
		assert.equal(corpus.skillCatalogStats.comparedListings, 2)
		assert.equal(corpus.skillCatalogStats.mismatchedListings, 1)
		assert.equal(corpus.skillCatalogStats.mismatchedEntries, 1)
	})
})

test('a Skill call whose input is a sentence rather than a skill name stores no invocation and no body name', async () => {
	await withTempDir(async (claudeDir) => {
		const projectDir = join(claudeDir, 'projects', 'proj-sentence')
		mkdirSync(projectDir, { recursive: true })
		const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
		const lines = [
			JSON.stringify({
				type: 'assistant',
				sessionId: 'sess-sentence',
				timestamp: '2026-11-24T10:00:05.000Z',
				message: {
					id: 'msg_s1',
					role: 'assistant',
					model: 'claude-opus-5-5',
					content: [{ type: 'tool_use', id: 'tu_s1', name: 'Skill', input: { skill: `please fix ${SENTINEL_PRIVATE} now` } }],
					usage,
				},
			}),
			JSON.stringify({
				type: 'user',
				sessionId: 'sess-sentence',
				timestamp: '2026-11-24T10:00:06.000Z',
				isMeta: true,
				sourceToolUseID: 'tu_s1',
				message: { role: 'user', content: 'body' },
			}),
		]
		writeFileSync(join(projectDir, 'sess-sentence.jsonl'), `${lines.join('\n')}\n`, 'utf8')
		const synced = await syncClaude({ claudeDir })
		assert.deepEqual(synced.skillInvocations, [])
		assert.ok(!JSON.stringify([synced.additions, synced.skillInvocations]).includes(SENTINEL_PRIVATE))
	})
})
