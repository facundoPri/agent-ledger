import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SENTINEL_PRIVATE = 'SENTINEL-PRIVATE'

export interface ClaudeFixtureOptions {
	readonly driftCostState?: boolean
}

export interface ClaudeFixtureInfo {
	readonly claudeDir: string
	readonly expected: {
		readonly threads: number
		readonly requests: number
		readonly claudeFamilyRequests: number
		readonly replays: number
		readonly unpricedRequests: number
		readonly derivedPriceRequests: number
		readonly partialUsageRequests: number
		readonly parseErrors: number
		readonly claudeFamilyCostUsd: number
	}
}

export function createClaudeFixture(
	claudeDir: string,
	options?: ClaudeFixtureOptions,
): ClaudeFixtureInfo {
	const projectDir = join(claudeDir, 'projects', 'proj-alpha')
	const subagentsDir = join(projectDir, 'sess-main-001', 'subagents')
	const workflowDir = join(subagentsDir, 'workflows', 'wf_001')

	mkdirSync(workflowDir, { recursive: true })

	// Exact list-price expectations from src/prices/2026-11-25.json:
	// 1) msg_split_001 (claude-opus-5-5, last block wins):
	//    uncached=200 (4/M), cacheRead=50000 (0.2/M), cacheWrite5m=10000 (5/M), cacheWrite1h=5000 (8/M), output=450 (20/M)
	//    = (800 + 10000 + 50000 + 40000 + 9000) / 1e6 = 0.1098
	// 2) msg_haiku_small (claude-haiku-5-5, P=100000 -> base card, uses derived cacheRead):
	//    uncached=10000 (0.1/M), cacheRead=90000 (0.01/M), output=1000 (0.5/M)
	//    = (1000 + 900 + 500) / 1e6 = 0.0024
	// 3) msg_haiku_large (claude-haiku-5-5, P=100001 -> largePrompt card, uses derived cacheRead):
	//    uncached=10001 (0.5/M), cacheRead=90000 (0.05/M), output=1000 (2.5/M)
	//    = (5000.5 + 4500 + 2500) / 1e6 = 0.0120005
	// 4) msg_sub_001 (claude-sonnet-5-5):
	//    uncached=1000 (2/M), cacheRead=40000 (0.1/M), cacheWrite5m=10000 (2.5/M), output=2000 (10/M)
	//    = (2000 + 4000 + 25000 + 20000) / 1e6 = 0.051
	// 5) msg_wf_001 (claude-fable-5-2):
	//    uncached=500 (8/M), cacheRead=10000 (0.2/M), cacheWrite5m=2000 (10/M), output=500 (40/M)
	//    = (4000 + 2000 + 20000 + 20000) / 1e6 = 0.046
	// 6) msg_gpt_001 (gpt-5.3-codex-spark): partial usageTrust, unpriced (null)
	// 7) msg_fork_unknown (claude-sonnet-4-6): exact usageTrust, unpriced (null)
	// 8) msg_split_001 in sess-fork-002: replayOf msg_split_001 -> excluded from $
	// 9) msg_synth_001 (<synthetic>): skipped by adapter
	const opusCostUsd = 0.1098
	const sonnetCostUsd = 0.051
	const driftFactor = options?.driftCostState ? 1.25 : 1.0

	const mainLines = [
		// Prefix-skipped records carrying private sentinel text (and malformed payload after prefix)
		`{"type":"api-request-blob","body":"${SENTINEL_PRIVATE}","broken":`,
		JSON.stringify({ type: 'api-request', shapeHash: 'abc', body: SENTINEL_PRIVATE }),
		JSON.stringify({ type: 'last-prompt', prompt: SENTINEL_PRIVATE }),
		JSON.stringify({
			parentUuid: null,
			type: 'user',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:00:00.000Z',
			message: { role: 'user', content: SENTINEL_PRIVATE },
		}),
		// Split content block 1 (intermediate usage - must be superseded by block 2)
		JSON.stringify({
			parentUuid: 'u1',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			attributionSkill: 'synth-skill',
			timestamp: '2026-11-24T10:00:05.000Z',
			message: {
				id: 'msg_split_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5[1m]',
				content: [{ type: 'thinking', thinking: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 200,
					cache_read_input_tokens: 50000,
					cache_creation_input_tokens: 15000,
					cache_creation: {
						ephemeral_5m_input_tokens: 10000,
						ephemeral_1h_input_tokens: 5000,
					},
					output_tokens: 100,
				},
			},
			type: 'assistant',
		}),
		// Split content block 2 (final cumulative usage - must win)
		JSON.stringify({
			parentUuid: 'u1',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:00:07.000Z',
			message: {
				id: 'msg_split_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5[1m]',
				content: [
					{ type: 'text', text: SENTINEL_PRIVATE },
					{ type: 'tool_use', id: 'toolu_sub_001', name: 'Agent', input: { prompt: SENTINEL_PRIVATE } },
				],
				usage: {
					input_tokens: 200,
					cache_read_input_tokens: 50000,
					cache_creation_input_tokens: 15000,
					cache_creation: {
						ephemeral_5m_input_tokens: 10000,
						ephemeral_1h_input_tokens: 5000,
					},
					output_tokens: 450,
					output_tokens_details: { thinking_tokens: 80 },
				},
			},
			type: 'assistant',
		}),
		// User follow-up before Haiku small
		JSON.stringify({
			parentUuid: 'u1',
			type: 'user',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:00:50.000Z',
			message: { role: 'user', content: SENTINEL_PRIVATE },
		}),
		// Haiku 5.5 at exact 100,000 prompt boundary (base card)
		JSON.stringify({
			parentUuid: 'u2',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:01:00.000Z',
			message: {
				id: 'msg_haiku_small',
				type: 'message',
				role: 'assistant',
				model: 'claude-haiku-5-5-20260901',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 10000,
					cache_read_input_tokens: 90000,
					cache_creation_input_tokens: 0,
					output_tokens: 1000,
				},
			},
			type: 'assistant',
		}),
		// User follow-up before Haiku large
		JSON.stringify({
			parentUuid: 'u2',
			type: 'user',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:01:50.000Z',
			message: { role: 'user', content: SENTINEL_PRIVATE },
		}),
		// Haiku 5.5 above 100,000 prompt boundary (largePrompt card)
		JSON.stringify({
			parentUuid: 'u3',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:02:00.000Z',
			message: {
				id: 'msg_haiku_large',
				type: 'message',
				role: 'assistant',
				model: 'claude-haiku-5-5-20260901',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 10001,
					cache_read_input_tokens: 90000,
					cache_creation_input_tokens: 0,
					output_tokens: 1000,
				},
			},
			type: 'assistant',
		}),
		// Non-Claude gpt-family request inside Claude Code
		JSON.stringify({
			parentUuid: 'u4',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:03:00.000Z',
			message: {
				id: 'msg_gpt_001',
				type: 'message',
				role: 'assistant',
				model: 'gpt-5.3-codex-spark',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 500,
					cache_read_input_tokens: 2000,
					cache_creation_input_tokens: 0,
					output_tokens: 300,
				},
			},
			type: 'assistant',
		}),
		// Synthetic local stub - must be skipped
		JSON.stringify({
			parentUuid: 'u5',
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:04:00.000Z',
			message: {
				id: 'msg_synth_001',
				type: 'message',
				role: 'assistant',
				model: '<synthetic>',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 999999,
					output_tokens: 999999,
				},
			},
			type: 'assistant',
		}),
		// Cost-state oracle record matching list prices
		JSON.stringify({
			type: 'cost-state',
			sessionId: 'sess-main-001',
			totalCostUSD: opusCostUsd * driftFactor + sonnetCostUsd,
			startTime: Date.UTC(2026, 10, 24, 10, 0, 0),
			modelUsage: {
				'claude-opus-5-5[1m]': {
					inputTokens: 200,
					outputTokens: 450,
					cacheReadInputTokens: 50000,
					cacheCreationInputTokens: 15000,
					cacheCreationEphemeral5mInputTokens: 10000,
					cacheCreationEphemeral1hInputTokens: 5000,
					costUSD: opusCostUsd * driftFactor,
				},
				'claude-sonnet-5-5': {
					inputTokens: 1000,
					outputTokens: 2000,
					cacheReadInputTokens: 40000,
					cacheCreationInputTokens: 10000,
					cacheCreationEphemeral5mInputTokens: 10000,
					cacheCreationEphemeral1hInputTokens: 0,
					costUSD: sonnetCostUsd,
				},
			},
		}),
		// Torn last line containing private sentinel text (must record SyntaxError without quoting text)
		`{"parentUuid":"u99","type":"assistant","message":{"id":"msg_torn","content":[{"type":"text","text":"${SENTINEL_PRIVATE}`,
	]
	writeFileSync(join(projectDir, 'sess-main-001.jsonl'), mainLines.join('\n'), 'utf8')

	// Subagent transcript + meta.json
	const subLines = [
		JSON.stringify({
			parentUuid: null,
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:00:30.000Z',
			message: {
				id: 'msg_sub_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-sonnet-5-5',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 1000,
					cache_read_input_tokens: 40000,
					cache_creation_input_tokens: 10000,
					cache_creation: {
						ephemeral_5m_input_tokens: 10000,
						ephemeral_1h_input_tokens: 0,
					},
					output_tokens: 2000,
				},
			},
			type: 'assistant',
		}),
	]
	writeFileSync(join(subagentsDir, 'agent-sub01.jsonl'), `${subLines.join('\n')}\n`, 'utf8')
	writeFileSync(
		join(subagentsDir, 'agent-sub01.meta.json'),
		JSON.stringify({
			agentType: 'Explore',
			toolUseId: 'toolu_sub_001',
			description: SENTINEL_PRIVATE,
		}),
		'utf8',
	)

	// Workflow transcript + meta.json + non-agent journal.jsonl (ignored)
	const wfLines = [
		JSON.stringify({
			parentUuid: null,
			sessionId: 'sess-main-001',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'main',
			timestamp: '2026-11-24T10:01:30.000Z',
			message: {
				id: 'msg_wf_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-fable-5-2',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 500,
					cache_read_input_tokens: 10000,
					cache_creation_input_tokens: 2000,
					cache_creation: {
						ephemeral_5m_input_tokens: 2000,
						ephemeral_1h_input_tokens: 0,
					},
					output_tokens: 500,
				},
			},
			type: 'assistant',
		}),
	]
	writeFileSync(join(workflowDir, 'agent-wf01.jsonl'), `${wfLines.join('\n')}\n`, 'utf8')
	writeFileSync(
		join(workflowDir, 'agent-wf01.meta.json'),
		JSON.stringify({
			agentType: 'workflow-worker',
			description: SENTINEL_PRIVATE,
		}),
		'utf8',
	)
	writeFileSync(
		join(workflowDir, 'journal.jsonl'),
		`${JSON.stringify({ type: 'assistant', note: SENTINEL_PRIVATE })}\n`,
		'utf8',
	)

	// Forked main thread repeating msg_split_001 (started later -> replayOf) + unpriced Claude model
	const forkLines = [
		JSON.stringify({
			parentUuid: 'u1',
			sessionId: 'sess-fork-002',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'feat-fork',
			timestamp: '2026-11-24T11:00:00.000Z',
			message: {
				id: 'msg_split_001',
				type: 'message',
				role: 'assistant',
				model: 'claude-opus-5-5[1m]',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 200,
					cache_read_input_tokens: 50000,
					cache_creation_input_tokens: 15000,
					cache_creation: {
						ephemeral_5m_input_tokens: 10000,
						ephemeral_1h_input_tokens: 5000,
					},
					output_tokens: 450,
				},
			},
			type: 'assistant',
		}),
		JSON.stringify({
			parentUuid: 'u2',
			sessionId: 'sess-fork-002',
			cwd: '/tmp/synthetic-workspace',
			gitBranch: 'feat-fork',
			timestamp: '2026-11-24T11:01:00.000Z',
			message: {
				id: 'msg_fork_unknown',
				type: 'message',
				role: 'assistant',
				model: 'claude-sonnet-4-6',
				content: [{ type: 'text', text: SENTINEL_PRIVATE }],
				usage: {
					input_tokens: 400,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
					output_tokens: 100,
				},
			},
			type: 'assistant',
		}),
	]
	writeFileSync(join(projectDir, 'sess-fork-002.jsonl'), `${forkLines.join('\n')}\n`, 'utf8')

	return {
		claudeDir,
		expected: {
			threads: 4,
			requests: 7,
			claudeFamilyRequests: 6,
			replays: 1,
			unpricedRequests: 2,
			derivedPriceRequests: 2,
			partialUsageRequests: 1,
			parseErrors: 1,
			claudeFamilyCostUsd: 0.1098 + 0.0024 + 0.0120005 + 0.051 + 0.046,
		},
	}
}

export const V2_FIXTURE_COMMANDS = {
	chained: `cd /tmp/${SENTINEL_PRIVATE}-dir && git diff --stat ${SENTINEL_PRIVATE}/secret.ts | wc -l`,
	plain: `echo ${SENTINEL_PRIVATE}`,
} as const

export const V2_FIXTURE_BRANCH = `${SENTINEL_PRIVATE}/raw-branch-slug`

/** A transcript with the v2 Claude facts: effort, thinking time, Bash commands, slash commands. All text is synthetic. */
export function createClaudeV2Fixture(claudeDir: string): { readonly claudeDir: string } {
	const projectDir = join(claudeDir, 'projects', 'proj-v2')
	mkdirSync(projectDir, { recursive: true })

	const usage = { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 }
	const base = { sessionId: 'sess-v2-001', cwd: '/tmp/synthetic-v2-workspace', gitBranch: V2_FIXTURE_BRANCH }
	const assistant = (
		uuid: string,
		time: string,
		id: string,
		model: string,
		content: readonly unknown[],
		extra: Record<string, unknown> = {},
	) =>
		JSON.stringify({
			...base,
			type: 'assistant',
			uuid,
			timestamp: `2026-11-24T11:${time}.000Z`,
			message: { id, type: 'message', role: 'assistant', model, content, usage },
			...extra,
		})
	const user = (time: string, content: unknown, extra: Record<string, unknown> = {}) =>
		JSON.stringify({
			...base,
			type: 'user',
			timestamp: `2026-11-24T11:${time}.000Z`,
			message: { role: 'user', content },
			...extra,
		})
	const thinking = [{ type: 'thinking', thinking: SENTINEL_PRIVATE }]
	const dupe = assistant('u-a1', '00:01', 'msg_v2_a', 'claude-opus-5-5', thinking, {
		effort: 'high',
		perTurnEffort: 'medium',
		thinkingDurationMs: 6066,
	})

	const lines = [
		user('00:00', SENTINEL_PRIVATE),
		// Per-turn effort wins over the session effort. Records of one message add up, and a repeated record counts once.
		dupe,
		dupe,
		assistant('u-a2', '00:02', 'msg_v2_a', 'claude-opus-5-5', thinking, {
			effort: 'high',
			perTurnEffort: 'medium',
			thinkingDurationMs: 1,
		}),
		assistant(
			'u-a3',
			'00:03',
			'msg_v2_a',
			'claude-opus-5-5',
			[
				{ type: 'tool_use', id: 'toolu_v2_chain', name: 'Bash', input: { command: V2_FIXTURE_COMMANDS.chained } },
				{ type: 'tool_use', id: 'toolu_v2_plain', name: 'Bash', input: { command: V2_FIXTURE_COMMANDS.plain } },
			],
			{ effort: 'high', perTurnEffort: 'medium' },
		),
		user('00:04', [
			{ type: 'tool_result', tool_use_id: 'toolu_v2_chain', content: SENTINEL_PRIVATE },
			{ type: 'tool_result', tool_use_id: 'toolu_v2_plain', content: SENTINEL_PRIVATE },
		]),
		// Session effort only, then a record with neither field.
		assistant('u-b1', '00:10', 'msg_v2_b', 'claude-sonnet-5-5', [{ type: 'text', text: SENTINEL_PRIVATE }], {
			effort: 'low',
		}),
		assistant('u-c1', '00:20', 'msg_v2_c', 'gpt-5.3-codex-spark', [{ type: 'text', text: SENTINEL_PRIVATE }]),
		// The session effort in one record and the turn effort in a later record of the same message: the turn effort wins.
		assistant('u-e1', '00:21', 'msg_v2_e', 'claude-opus-5-5', thinking, { effort: 'low' }),
		assistant('u-e2', '00:22', 'msg_v2_e', 'claude-opus-5-5', [{ type: 'text', text: SENTINEL_PRIVATE }], {
			effort: 'low',
			perTurnEffort: 'high',
		}),
		// A prompt that quotes a command tag is not a command, even when a meta record follows.
		user('00:25', `see <command-name>/Users/${SENTINEL_PRIVATE}</command-name> above`),
		user('00:26', [{ type: 'text', text: `Base directory for this skill: ${SENTINEL_PRIVATE}` }], { isMeta: true }),
		// Built-in commands are not skills, including a built-in that injects a meta prompt of its own.
		user('00:27', '<command-name>/builtin-prompt</command-name>'),
		user('00:28', [{ type: 'text', text: `Meta prompt ${SENTINEL_PRIVATE}` }], { isMeta: true }),
		user('00:29', '<command-name>/clear</command-name>'),
		user('00:29', [{ type: 'text', text: `Base directory for this skill: ${SENTINEL_PRIVATE}` }], {
			isMeta: true,
			sourceToolUseID: 'toolu_unrelated',
		}),
		user('00:30', `<command-name>/compact</command-name>\n<command-args>${SENTINEL_PRIVATE}</command-args>`),
		user('00:31', `<local-command-stdout>${SENTINEL_PRIVATE}</local-command-stdout>`),
		user('00:32', `<command-name>/compact</command-name>`),
		user('00:33', `summary ${SENTINEL_PRIVATE}`, { isCompactSummary: true }),
		user('00:34', [{ type: 'text', text: `Base directory for this skill: ${SENTINEL_PRIVATE}` }], { isMeta: true }),
		// A slash skill is followed by its body, injected as a meta record.
		user('00:40', `<command-message>v2-skill</command-message>\n<command-name>/v2-skill</command-name>\n<command-args>${SENTINEL_PRIVATE}</command-args>`),
		user('00:41', [{ type: 'text', text: `Base directory for this skill: /tmp/${SENTINEL_PRIVATE}` }], { isMeta: true }),
		assistant('u-d1', '00:42', 'msg_v2_d', 'claude-opus-5-5', [
			{ type: 'tool_use', id: 'toolu_v2_skill', name: 'Skill', input: { skill: 'v2-tool-skill', args: SENTINEL_PRIVATE } },
		], { perTurnEffort: 'xhigh', thinkingDurationMs: 250 }),
		// A flushed slash skill is not repeated by later requests.
		assistant('u-f1', '00:50', 'msg_v2_f', 'claude-opus-5-5', [{ type: 'text', text: SENTINEL_PRIVATE }]),
		// A skill listed in the catalog counts without the body marker.
		JSON.stringify({
			...base,
			type: 'attachment',
			timestamp: '2026-11-24T11:00:55.000Z',
			attachment: { type: 'skill_listing', content: `- v2-catalog-skill: ${SENTINEL_PRIVATE} description` },
		}),
		user('00:56', '<command-name>/v2-catalog-skill</command-name>'),
		user('00:57', [{ type: 'text', text: `Meta body ${SENTINEL_PRIVATE}` }], { isMeta: true }),
		assistant('u-g1', '00:58', 'msg_v2_g', 'claude-opus-5-5', [{ type: 'text', text: SENTINEL_PRIVATE }]),
		// A slash skill pending when the context is compacted belongs to no later request.
		user('01:00', '<command-name>/v2-compacted-skill</command-name>'),
		user('01:01', [{ type: 'text', text: `Base directory for this skill: ${SENTINEL_PRIVATE}` }], { isMeta: true }),
		JSON.stringify({ ...base, type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-24T11:01:02.000Z' }),
		assistant('u-h1', '01:03', 'msg_v2_h', 'claude-opus-5-5', [{ type: 'text', text: SENTINEL_PRIVATE }]),
		// A meta record after an assistant reply does not start a skill.
		user('01:10', '<command-name>/v2-late-skill</command-name>'),
		assistant('u-i1', '01:11', 'msg_v2_i', 'claude-opus-5-5', [{ type: 'text', text: SENTINEL_PRIVATE }]),
		user('01:12', [{ type: 'text', text: `Base directory for this skill: ${SENTINEL_PRIVATE}` }], { isMeta: true }),
		assistant('u-j1', '01:13', 'msg_v2_j', 'claude-opus-5-5', [{ type: 'text', text: SENTINEL_PRIVATE }]),
	]
	writeFileSync(join(projectDir, 'sess-v2-001.jsonl'), `${lines.join('\n')}\n`, 'utf8')
	return { claudeDir }
}

export interface CacheBreakFixtureInfo {
	readonly claudeDir: string
	readonly ids: {
		readonly hitRequestId: string
		readonly coldStartRequestId: string
		readonly ttl5mPartialRequestId: string
		readonly ttl1hHitRequestId: string
		readonly ttl1hIdleResumeRequestId: string
		readonly ttlLowConfidenceRequestId: string
		readonly compactionRequestId: string
		readonly modelSwitchRequestId: string
		readonly prefixMutationRequestId: string
		readonly unexplainedRequestId: string
		readonly unpricedBreakRequestId: string
	}
}

function assistantLine(params: {
	readonly sessionId: string
	readonly id: string
	readonly model: string
	readonly timestamp: string
	readonly uncached: number
	readonly cacheRead: number
	readonly cacheWrite5m?: number
	readonly cacheWrite1h?: number
	readonly output?: number
}): string {
	const w5 = params.cacheWrite5m ?? 0
	const w1 = params.cacheWrite1h ?? 0
	return JSON.stringify({
		parentUuid: null,
		sessionId: params.sessionId,
		cwd: '/tmp/synthetic-cache-workspace',
		gitBranch: 'main',
		timestamp: params.timestamp,
		message: {
			id: params.id,
			type: 'message',
			role: 'assistant',
			model: params.model,
			content: [{ type: 'text', text: SENTINEL_PRIVATE }],
			usage: {
				input_tokens: params.uncached,
				cache_read_input_tokens: params.cacheRead,
				cache_creation_input_tokens: w5 + w1,
				cache_creation: {
					ephemeral_5m_input_tokens: w5,
					ephemeral_1h_input_tokens: w1,
				},
				output_tokens: params.output ?? 200,
			},
		},
		type: 'assistant',
	})
}

export function createCacheBreakFixture(claudeDir: string): CacheBreakFixtureInfo {
	const projectDir = join(claudeDir, 'projects', 'proj-cache')
	const mainSubagentsDir = join(projectDir, 'sess-cache-main', 'subagents')
	mkdirSync(mainSubagentsDir, { recursive: true })

	// 1) Main thread on 1h tier:
	//    - req0 cold start (P=100,000, W1h=100,000)
	//    - req1 clean hit after 1 min (cacheRead=100,000, W1h=5,000 -> P=105,000)
	//    - req2 clean hit after 20 min on 1h tier (MUST NOT break! cacheRead=105,000, W1h=5,000 -> P=110,000)
	//    - req3 idle resume after 2h gap on 1h tier (partial TTL break: cacheRead=30,000, W1h=85,000, uncached=500)
	//      L=80,000, rewrite=80,000, waste = 80,000 * (8 - 0.2) / 1e6 = $0.624
	//    - compact_boundary + req4 compaction break even with 2h gap (compaction > ttl_expiry)
	//      prev P=115,500, cacheRead=0 (full break), W1h=40,000, uncached=500 -> L=115,500, rewrite=40,500
	//      waste = 40,500 * (8 - 0.2) / 1e6 = $0.3159
	//    - req5 model_switch from opus-5-5 to sonnet-5-5 (even with 2h gap, model_switch > ttl_expiry)
	//      prev P=40,500, cacheRead=0 (full break), W1h=42,000, uncached=200 -> L=40,500, rewrite=40,500
	//      sonnet-5-5: waste = 40,500 * (4 - 0.1) / 1e6 = $0.15795
	//    - attachment deferred_tools_delta (carrying SENTINEL_PRIVATE) + req6 prefix_mutation break after 1 min
	//      prev P=42,200, cacheRead=10,000 (partial), W1h=35,000, uncached=100 -> L=32,200, rewrite=32,200
	//      sonnet-5-5: waste = 32,200 * (4 - 0.1) / 1e6 = $0.12558
	//    - req7 unexplained break after 1 min (same segment, same model, no prefix signal)
	//      prev P=45,100, cacheRead=20,000 (partial), W1h=26,000, uncached=100 -> L=25,100, rewrite=25,100
	//      sonnet-5-5: waste = 25,100 * (4 - 0.1) / 1e6 = $0.09789
	const mainLines = [
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_cache_cold',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T10:00:00.000Z',
			uncached: 0,
			cacheRead: 0,
			cacheWrite1h: 100_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_cache_hit',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T10:01:00.000Z',
			uncached: 0,
			cacheRead: 100_000,
			cacheWrite1h: 5_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_cache_1h_hit_20m',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T10:21:00.000Z',
			uncached: 0,
			cacheRead: 105_000,
			cacheWrite1h: 5_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_cache_1h_idle_2h',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T12:21:00.000Z',
			uncached: 500,
			cacheRead: 30_000,
			cacheWrite1h: 85_000,
		}),
		JSON.stringify({
			type: 'system',
			subtype: 'compact_boundary',
			sessionId: 'sess-cache-main',
			timestamp: '2026-11-24T14:20:00.000Z',
			content: SENTINEL_PRIVATE,
			compactMetadata: { trigger: 'auto', preTokens: 115_500, postTokens: 40_500 },
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_cache_compaction',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T14:21:00.000Z',
			uncached: 500,
			cacheRead: 0,
			cacheWrite1h: 40_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_cache_model_switch',
			model: 'claude-sonnet-5-5',
			timestamp: '2026-11-24T16:21:00.000Z',
			uncached: 200,
			cacheRead: 0,
			cacheWrite1h: 42_000,
		}),
		JSON.stringify({
			type: 'attachment',
			sessionId: 'sess-cache-main',
			timestamp: '2026-11-24T16:21:30.000Z',
			attachment: {
				type: 'deferred_tools_delta',
				addedNames: [SENTINEL_PRIVATE],
				addedLines: [SENTINEL_PRIVATE],
			},
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_cache_prefix_mut',
			model: 'claude-sonnet-5-5',
			timestamp: '2026-11-24T16:22:00.000Z',
			uncached: 100,
			cacheRead: 10_000,
			cacheWrite1h: 35_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_cache_unexplained',
			model: 'claude-sonnet-5-5',
			timestamp: '2026-11-24T16:23:00.000Z',
			uncached: 100,
			cacheRead: 20_000,
			cacheWrite1h: 26_000,
		}),
	]
	writeFileSync(join(projectDir, 'sess-cache-main.jsonl'), `${mainLines.join('\n')}\n`, 'utf8')

	// 2) Subagent thread on 5m tier:
	//    - req0 cold start (P=60,000, W5m=60,000)
	//    - req1 partial TTL break after 20 min (cacheRead=20,000, W5m=45,000, uncached=0)
	//      L=40,000, rewrite=40,000, growth=5,000; opus-5-5: waste = 40,000 * (5 - 0.2) / 1e6 = $0.192
	//    - req2 partial TTL break at 5m59s (359s = 59s past 5m TTL -> confidence: 'low'!)
	//      prev P=65,000, cacheRead=35,000, W5m=35,000 -> L=30,000, rewrite=30,000, growth=5,000
	//      opus-5-5: waste = 30,000 * (5 - 0.2) / 1e6 = $0.144
	//    - req3 large growth hit after 1m so subagent 5m -> 1h counterfactual has negative net!
	//      prev P=70,000, cacheRead=70,000, W5m=200,000 (premium for 270k non-rewrite 5m writes = 270k * 3 / 1e6 = $0.81 > gross $0.336)
	const subLines = [
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_sub_cold',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T10:00:00.000Z',
			uncached: 0,
			cacheRead: 0,
			cacheWrite5m: 60_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_sub_ttl_20m',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T10:20:00.000Z',
			uncached: 0,
			cacheRead: 20_000,
			cacheWrite5m: 45_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_sub_ttl_5m59s',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T10:25:59.000Z',
			uncached: 0,
			cacheRead: 35_000,
			cacheWrite5m: 35_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-main',
			id: 'msg_sub_growth_hit',
			model: 'claude-opus-5-5',
			timestamp: '2026-11-24T10:26:30.000Z',
			uncached: 0,
			cacheRead: 70_000,
			cacheWrite5m: 200_000,
		}),
	]
	writeFileSync(join(mainSubagentsDir, 'agent-subcache01.jsonl'), `${subLines.join('\n')}\n`, 'utf8')
	writeFileSync(
		join(mainSubagentsDir, 'agent-subcache01.meta.json'),
		JSON.stringify({ agentType: 'Explore', toolUseId: 'toolu_cache_01', description: SENTINEL_PRIVATE }),
		'utf8',
	)

	// 3) Unpriced Claude model thread (claude-sonnet-4-6): wasteUsd MUST be null, never 0
	const unpricedLines = [
		assistantLine({
			sessionId: 'sess-cache-unpriced',
			id: 'msg_unpriced_cold',
			model: 'claude-sonnet-4-6',
			timestamp: '2026-11-24T11:00:00.000Z',
			uncached: 0,
			cacheRead: 0,
			cacheWrite5m: 50_000,
		}),
		assistantLine({
			sessionId: 'sess-cache-unpriced',
			id: 'msg_unpriced_break',
			model: 'claude-sonnet-4-6',
			timestamp: '2026-11-24T11:20:00.000Z',
			uncached: 0,
			cacheRead: 0,
			cacheWrite5m: 50_000,
		}),
	]
	writeFileSync(
		join(projectDir, 'sess-cache-unpriced.jsonl'),
		`${unpricedLines.join('\n')}\n`,
		'utf8',
	)

	return {
		claudeDir,
		ids: {
			coldStartRequestId: 'msg_cache_cold',
			hitRequestId: 'msg_cache_hit',
			ttl1hHitRequestId: 'msg_cache_1h_hit_20m',
			ttl1hIdleResumeRequestId: 'msg_cache_1h_idle_2h',
			compactionRequestId: 'msg_cache_compaction',
			modelSwitchRequestId: 'msg_cache_model_switch',
			prefixMutationRequestId: 'msg_cache_prefix_mut',
			unexplainedRequestId: 'msg_cache_unexplained',
			ttl5mPartialRequestId: 'msg_sub_ttl_20m',
			ttlLowConfidenceRequestId: 'msg_sub_ttl_5m59s',
			unpricedBreakRequestId: 'msg_unpriced_break',
		},
	}
}

export interface OrcaFixtureOptions {
	readonly includeCorruptSessionJson?: boolean
}

export interface OrcaFixtureInfo {
	readonly orcaDir: string
	readonly orchestrationDb: string
	readonly sessionDomainDb: string
	readonly botWorkDb: string
	readonly botItemsDb: string
	readonly expected: {
		readonly dispatches: number
		readonly dispatchesJoined: number
		readonly tasks: number
		readonly runs: number
		readonly runsJoined: number
		readonly itemLinks: number
		readonly botWork: number
	}
}

export function createOrcaFixture(
	orcaDir: string,
	options?: OrcaFixtureOptions,
): OrcaFixtureInfo {
	mkdirSync(orcaDir, { recursive: true })

	const orchestrationDb = join(orcaDir, 'orchestration.db')
	const sessionDomainDb = join(orcaDir, 'agent-session-domain.db')
	const botWorkDb = join(orcaDir, 'bot-work.sqlite')
	const botItemsDb = join(orcaDir, 'bot-items.sqlite')

	buildOrchestrationDb(orchestrationDb)
	buildSessionDomainDb(sessionDomainDb, options?.includeCorruptSessionJson ?? false)
	buildBotWorkDb(botWorkDb)
	buildBotItemsDb(botItemsDb)

	return {
		orcaDir,
		orchestrationDb,
		sessionDomainDb,
		botWorkDb,
		botItemsDb,
		expected: {
			dispatches: 3,
			dispatchesJoined: 2,
			tasks: 3,
			runs: 2,
			runsJoined: 1,
			itemLinks: 2,
			botWork: 1,
		},
	}
}

function buildOrchestrationDb(dbPath: string): void {
	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE runs (
				id TEXT PRIMARY KEY,
				objective TEXT NOT NULL,
				coordinator_handle TEXT,
				coordinator_pane_key TEXT,
				coordinator_orca_session_id TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE tasks (
				id TEXT PRIMARY KEY,
				parent_id TEXT,
				run_id TEXT NOT NULL,
				task_title TEXT,
				display_name TEXT,
				spec TEXT NOT NULL,
				status TEXT NOT NULL,
				deps TEXT NOT NULL DEFAULT '[]',
				result TEXT,
				last_error TEXT,
				start_options TEXT,
				reason TEXT,
				created_at TEXT NOT NULL,
				completed_at TEXT
			);

			CREATE TABLE dispatch_contexts (
				id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				assignee_handle TEXT,
				assignee_pane_key TEXT,
				status TEXT NOT NULL,
				failure_count INTEGER NOT NULL DEFAULT 0,
				last_failure TEXT,
				last_error TEXT,
				termination_reason TEXT,
				start_options TEXT,
				reason TEXT,
				retry_of_dispatch_id TEXT,
				creator_dispatch_id TEXT,
				follow_up_of_dispatch_id TEXT,
				origin_ref TEXT,
				assignee_orca_session_id TEXT,
				creator_orca_session_id TEXT,
				depth INTEGER NOT NULL DEFAULT 1,
				created_at TEXT NOT NULL,
				dispatched_at TEXT,
				completed_at TEXT,
				last_heartbeat_at TEXT
			);

			CREATE TABLE messages (
				id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL,
				from_handle TEXT NOT NULL,
				to_handle TEXT NOT NULL,
				subject TEXT NOT NULL,
				body TEXT NOT NULL,
				type TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
		`)

		db.prepare(
			`INSERT INTO runs (id, objective, coordinator_handle, coordinator_pane_key, coordinator_orca_session_id, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'claude_coord_001',
			'2026-11-24 10:00:00',
			'2026-11-24 10:30:00',
		)
		db.prepare(
			`INSERT INTO runs (id, objective, coordinator_handle, coordinator_pane_key, coordinator_orca_session_id, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'run_000000000002',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			null,
			'2026-11-24 11:00:00',
			'2026-11-24 11:05:00',
		)

		const insertTask = db.prepare(
			`INSERT INTO tasks (id, parent_id, run_id, task_title, display_name, spec, status, result, last_error, start_options, reason, created_at, completed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		insertTask.run(
			'task_111111111111',
			null,
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'completed',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'2026-11-24 10:01:00',
			'2026-11-24 10:15:00',
		)
		insertTask.run(
			'task_222222222222',
			'task_111111111111',
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'dispatched',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'2026-11-24 10:16:00',
			null,
		)
		insertTask.run(
			'task_333333333333',
			null,
			'run_000000000002',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'failed',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'2026-11-24 11:01:00',
			'2026-11-24 11:04:00',
		)

		const insertDispatch = db.prepare(
			`INSERT INTO dispatch_contexts (
				id, task_id, run_id, assignee_handle, assignee_pane_key, status,
				failure_count, last_failure, last_error, termination_reason, start_options, reason,
				retry_of_dispatch_id, creator_dispatch_id, follow_up_of_dispatch_id, origin_ref,
				assignee_orca_session_id, creator_orca_session_id, depth,
				created_at, dispatched_at, completed_at, last_heartbeat_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)

		insertDispatch.run(
			'ctx_aaaaaaaaaaaa',
			'task_111111111111',
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'completed',
			0,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			null,
			null,
			null,
			'bot-item:item_001',
			'claude_worker_001',
			'claude_coord_001',
			1,
			'2026-11-24 10:01:05',
			'2026-11-24 10:01:10',
			'2026-11-24 10:15:00',
			'2026-11-24 10:14:55',
		)
		insertDispatch.run(
			'ctx_bbbbbbbbbbbb',
			'task_222222222222',
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'dispatched',
			1,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'ctx_aaaaaaaaaaaa',
			'ctx_aaaaaaaaaaaa',
			'ctx_aaaaaaaaaaaa',
			'bot-item:item_002',
			'orca_session_id:codex_worker_002',
			'claude_coord_001',
			2,
			'2026-11-24 10:16:05',
			'2026-11-24 10:16:10',
			null,
			'2026-11-24 10:20:00',
		)
		insertDispatch.run(
			'ctx_cccccccccccc',
			'task_333333333333',
			'run_000000000002',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'failed',
			2,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			null,
			null,
			null,
			null,
			'unmapped_session_003',
			null,
			1,
			'2026-11-24 11:01:05',
			'2026-11-24 11:01:10',
			'2026-11-24 11:04:00',
			null,
		)

		db.prepare(
			`INSERT INTO messages (id, run_id, from_handle, to_handle, subject, body, type, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'msg_001',
			'run_000000000001',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'worker_done',
			'2026-11-24 10:15:00',
		)
	} finally {
		db.close()
	}
}

function buildSessionDomainDb(dbPath: string, includeCorruptSessionJson: boolean): void {
	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE agent_session_records (
				session_id TEXT PRIMARY KEY,
				record_json TEXT NOT NULL
			);
		`)

		const insert = db.prepare(
			'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)',
		)

		insert.run(
			'claude_coord_001',
			JSON.stringify({
				title: SENTINEL_PRIVATE,
				prompt: SENTINEL_PRIVATE,
				last_error: SENTINEL_PRIVATE,
				providerHandleChain: [
					{
						linkId: 'link_1',
						handle: {
							provider: 'claude',
							sessionId: '11111111-1111-4111-8111-111111111111',
							leafUuid: SENTINEL_PRIVATE,
							cwd: SENTINEL_PRIVATE,
						},
					},
				],
			}),
		)

		insert.run(
			'claude_worker_001',
			JSON.stringify({
				display_name: SENTINEL_PRIVATE,
				start_options: SENTINEL_PRIVATE,
				providerHandleChain: [
					{
						linkId: 'link_old',
						handle: {
							provider: 'claude',
							sessionId: '22222222-2222-4222-8222-222222222220',
						},
					},
					{
						linkId: 'link_latest',
						handle: {
							provider: 'claude',
							sessionId: '22222222-2222-4222-8222-222222222222',
							reason: SENTINEL_PRIVATE,
						},
					},
				],
			}),
		)

		insert.run(
			'codex_worker_002',
			JSON.stringify({
				task_title: SENTINEL_PRIVATE,
				providerHandleChain: [
					{
						linkId: 'link_codex',
						handle: {
							provider: 'codex',
							threadId: '33333333-3333-4333-8333-333333333333',
							nativeId: SENTINEL_PRIVATE,
						},
					},
				],
			}),
		)

		insert.run(
			'unmapped_session_003',
			JSON.stringify({
				body: SENTINEL_PRIVATE,
				providerHandleChain: [
					{
						linkId: 'link_other',
						handle: {
							agent: 'other',
							nativeId: SENTINEL_PRIVATE,
							transport: 'local',
						},
					},
				],
			}),
		)

		if (includeCorruptSessionJson) {
			insert.run('corrupt_session_004', `{${SENTINEL_PRIVATE}`)
		}
	} finally {
		db.close()
	}
}

function buildBotWorkDb(dbPath: string): void {
	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE bot_work (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				source TEXT NOT NULL,
				external_id TEXT NOT NULL,
				generation INTEGER NOT NULL,
				task_id TEXT NOT NULL,
				dispatch_id TEXT NOT NULL,
				host TEXT NOT NULL,
				asked_in_app INTEGER NOT NULL DEFAULT 0,
				current INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL,
				closed_at INTEGER,
				close_reason TEXT
			);
		`)

		db.prepare(
			`INSERT INTO bot_work (id, bot_id, source, external_id, generation, task_id, dispatch_id, host, created_at, closed_at, close_reason)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'bw_0001',
			'bot_alpha',
			'chat',
			SENTINEL_PRIVATE,
			1,
			'task_111111111111',
			'ctx_aaaaaaaaaaaa',
			SENTINEL_PRIVATE,
			1764000000000,
			null,
			SENTINEL_PRIVATE,
		)
	} finally {
		db.close()
	}
}

function buildBotItemsDb(dbPath: string): void {
	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE items (
				uid TEXT PRIMARY KEY,
				number INTEGER NOT NULL UNIQUE,
				owner_bot_id TEXT NOT NULL,
				chat_id TEXT NOT NULL,
				source TEXT NOT NULL,
				title TEXT NOT NULL,
				description TEXT,
				done_means TEXT,
				status TEXT NOT NULL,
				close_note TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);

			CREATE TABLE item_links (
				item_uid TEXT NOT NULL,
				kind TEXT NOT NULL,
				ref TEXT NOT NULL,
				added_event INTEGER NOT NULL,
				PRIMARY KEY (item_uid, kind, ref)
			);

			CREATE TABLE item_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				item_uid TEXT NOT NULL,
				kind TEXT NOT NULL,
				actor TEXT NOT NULL,
				data TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
		`)

		db.prepare(
			`INSERT INTO items (uid, number, owner_bot_id, chat_id, source, title, description, done_means, status, close_note, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			'item_001',
			1,
			'bot_alpha',
			'chat_001',
			'chat',
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			SENTINEL_PRIVATE,
			'working',
			SENTINEL_PRIVATE,
			1764000000000,
			1764000100000,
		)

		const insertLink = db.prepare(
			'INSERT INTO item_links (item_uid, kind, ref, added_event) VALUES (?, ?, ?, ?)',
		)
		insertLink.run('item_001', 'dispatch', 'ctx_aaaaaaaaaaaa', 1)
		insertLink.run('item_001', 'pr', 'owner/repo#42', 2)

		db.prepare(
			'INSERT INTO item_events (item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?)',
		).run('item_001', 'note', SENTINEL_PRIVATE, SENTINEL_PRIVATE, 1764000000000)
	} finally {
		db.close()
	}
}

export function updateDispatchStatus(params: {
	readonly orcaDir: string
	readonly dispatchId: string
	readonly status: string
}): void {
	const db = new DatabaseSync(join(params.orcaDir, 'orchestration.db'))
	try {
		db.prepare('UPDATE dispatch_contexts SET status = ? WHERE id = ?').run(
			params.status,
			params.dispatchId,
		)
	} finally {
		db.close()
	}
}

export function deleteDispatch(params: {
	readonly orcaDir: string
	readonly dispatchId: string
}): void {
	const db = new DatabaseSync(join(params.orcaDir, 'orchestration.db'))
	try {
		db.prepare('DELETE FROM dispatch_contexts WHERE id = ?').run(params.dispatchId)
	} finally {
		db.close()
	}
}
