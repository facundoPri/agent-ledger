import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { extractBashSubcommand, readClaudeCorpus } from '../src/adapters/claude.ts'
import { runCli } from '../src/cli.ts'
import type { ModelId, Request, RequestId, ThreadId, TimelineFacts, ToolSpan, Wake } from '../src/domain.ts'
import { buildSlices } from '../src/engine/slices.ts'
import { CacheStore, resolveCacheDbPath } from '../src/store.ts'
import { syncCache } from '../src/sync.ts'
import { SENTINEL_PRIVATE } from './fixtures/make.ts'

const BASE = Date.parse('2026-11-20T10:00:00.000Z')
const SESSION = 'sess-timeline'

function at(offsetSec: number): string {
	return new Date(BASE + offsetSec * 1000).toISOString()
}

function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-timeline-test-'))
	return fn(root).finally(() => {
		rmSync(root, { recursive: true, force: true })
	})
}

const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

type Block = Record<string, unknown>

function assistant(sec: number, id: string, content: Block[], extra: Record<string, unknown> = {}, stop: string | null = null): Record<string, unknown> {
	return {
		type: 'assistant',
		sessionId: SESSION,
		timestamp: at(sec),
		cwd: '/tmp/synthetic-timeline',
		message: { id, role: 'assistant', model: 'claude-opus-5-5', stop_reason: stop, content, usage: USAGE },
		...extra,
	}
}

function toolUse(id: string, name: string, input: Record<string, unknown>): Block {
	return { type: 'tool_use', id, name, input }
}

function results(sec: number, blocks: Block[]): Record<string, unknown> {
	return { type: 'user', sessionId: SESSION, timestamp: at(sec), message: { role: 'user', content: blocks } }
}

function toolResult(id: string, text: string, isError = false): Block {
	return { type: 'tool_result', tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }
}

function prompt(sec: number, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { type: 'user', sessionId: SESSION, timestamp: at(sec), entrypoint: 'cli', message: { role: 'user', content: text }, ...extra }
}

function writeSession(claudeDir: string, records: readonly Record<string, unknown>[], session = SESSION): string {
	const dir = join(claudeDir, 'projects', 'proj-timeline')
	mkdirSync(dir, { recursive: true })
	const file = join(dir, `${session}.jsonl`)
	writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)
	return file
}

async function mainFacts(records: readonly Record<string, unknown>[]): Promise<TimelineFacts> {
	return withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		writeSession(claudeDir, records)
		const corpus = await readClaudeCorpus({ claudeDir })
		return corpus.timeline
	})
}

test('tool spans pair by id, keep structure only, and leave a torn pair with end null', async () => {
	const facts = await mainFacts([
		prompt(0, 'start', { promptSource: 'typed' }),
		assistant(
			1,
			'msg_1',
			[
				toolUse('toolu_gh', 'Bash', { command: `cd /tmp/x && gh pr checks 12 --watch # ${SENTINEL_PRIVATE}`, run_in_background: true }),
				toolUse('toolu_agent', 'Agent', { subagent_type: 'Explore', model: 'claude-sonnet-5-5', prompt: SENTINEL_PRIVATE }),
				toolUse('toolu_torn', 'Read', { file_path: '/tmp/never-answered' }),
				toolUse('toolu_mcp', 'mcp__pencil__browser', {}),
			],
			{},
			'tool_use',
		),
		results(5, [
			toolResult('toolu_gh', 'x'.repeat(40)),
			toolResult('toolu_agent', 'y'.repeat(7), true),
			toolResult('toolu_mcp', 'z'),
		]),
	])

	const byId = new Map(facts.toolSpans.map((span) => [span.toolUseId, span]))
	assert.equal(facts.toolSpans.length, 4)

	const gh = byId.get('toolu_gh')!
	assert.equal(gh.tool, 'Bash')
	assert.equal(gh.program, 'gh')
	assert.equal(gh.sub, 'pr checks')
	assert.equal(gh.background, true)
	assert.equal(gh.resultChars, 40)
	assert.equal(gh.end! - gh.start, 4000)
	assert.equal(gh.isError, false)

	const agent = byId.get('toolu_agent')!
	assert.equal(agent.subagentType, 'Explore')
	assert.equal(agent.subagentModel, 'claude-sonnet-5-5')
	assert.equal(agent.isError, true)
	assert.equal(agent.resultChars, 7)

	assert.equal(byId.get('toolu_torn')!.end, null)
	assert.equal(byId.get('toolu_mcp')!.tool, 'mcp:pencil')
	assert.deepEqual(
		facts.errors.map((event) => event.kind),
		['tool_error'],
	)
	assert.ok(!JSON.stringify(facts).includes(SENTINEL_PRIVATE))
})

test('a span keeps the length of its serialized arguments and never their text', async () => {
	const args = { command: `echo ${SENTINEL_PRIVATE}`, description: SENTINEL_PRIVATE }
	const facts = await mainFacts([
		prompt(0, 'start', { promptSource: 'typed' }),
		assistant(1, 'msg_1', [toolUse('toolu_a', 'Bash', args), toolUse('toolu_b', 'Read', {})], {}, 'tool_use'),
		results(2, [toolResult('toolu_a', SENTINEL_PRIVATE), toolResult('toolu_b', 'ok')]),
	])
	const byId = new Map(facts.toolSpans.map((span) => [span.toolUseId, span]))
	assert.equal(byId.get('toolu_a')!.inputChars, JSON.stringify(args).length)
	assert.equal(byId.get('toolu_b')!.inputChars, 2)
	const text = JSON.stringify(facts)
	assert.ok(!text.includes(SENTINEL_PRIVATE), 'no argument or result text leaves the parser')
})

test('an MCP span keeps the tool name beside the server label, and nothing else of the call', async () => {
	const facts = await mainFacts([
		prompt(0, 'start', { promptSource: 'typed' }),
		assistant(
			1,
			'msg_1',
			[
				toolUse('toolu_linear', 'mcp__claude_ai_Linear__save_issue', { title: SENTINEL_PRIVATE }),
				toolUse('toolu_nested', 'mcp__srv__group__do_it', {}),
				toolUse('toolu_odd', 'mcp__srv__bad tool!', {}),
				toolUse('toolu_bare', 'mcp__srv', {}),
				toolUse('toolu_long', `mcp__claude_ai_Linear__${'t'.repeat(100)}`, {}),
				toolUse('toolu_plain', 'Read', {}),
			],
			{},
			'tool_use',
		),
		results(2, ['toolu_linear', 'toolu_nested', 'toolu_odd', 'toolu_bare', 'toolu_long', 'toolu_plain'].map((id) => toolResult(id, 'ok'))),
	])
	const byId = new Map(facts.toolSpans.map((span) => [span.toolUseId, span]))
	assert.equal(byId.get('toolu_linear')!.tool, 'mcp:claude_ai_Linear')
	assert.equal(byId.get('toolu_linear')!.mcpTool, 'save_issue')
	assert.equal(byId.get('toolu_nested')!.mcpTool, 'group__do_it')
	assert.equal(byId.get('toolu_odd')!.mcpTool, undefined)
	assert.equal(byId.get('toolu_bare')!.mcpTool, undefined)
	assert.equal(byId.get('toolu_long')!.mcpTool, 't'.repeat(100))
	assert.equal(byId.get('toolu_plain')!.mcpTool, undefined)
	assert.ok(!JSON.stringify(facts).includes(SENTINEL_PRIVATE))
})

test('a call a human approved just now keeps its source and wait, and a rule, a mode, a hook or a forged source keeps neither', async () => {
	const decide = (id: string, sec: number, decision: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
		...results(sec, [toolResult(id, 'ok')]),
		permissionDecision: decision,
		...extra,
	})
	const facts = await mainFacts([
		prompt(0, 'start', { promptSource: 'typed' }),
		assistant(
			1,
			'msg_1',
			['live', 'session_rule', 'saved_rule', 'forged', 'classifier', 'hook', 'rejected', 'user_rejected', 'none', 'two'].map((name) => toolUse(`toolu_${name}`, 'Bash', { command: 'ls' })),
			{},
			'tool_use',
		),
		decide('toolu_live', 31, { decision: 'accept', source: 'user_temporary', grantScope: 'once', reasonCode: 'unknown' }),
		decide('toolu_session_rule', 3, { decision: 'accept', source: 'user_temporary', reasonType: 'rule', ruleSource: 'session' }),
		decide('toolu_saved_rule', 4, { decision: 'accept', source: 'user_permanent', reasonType: 'rule', ruleSource: 'userSettings' }),
		decide('toolu_forged', 5, { decision: 'accept', source: 'user_reject' }),
		decide('toolu_classifier', 5, { decision: 'accept', source: 'config', reasonType: 'classifier' }),
		decide('toolu_hook', 6, { decision: 'accept', source: 'hook', reasonType: 'hook' }),
		decide('toolu_rejected', 7, { decision: 'reject', source: 'config', reasonType: 'classifier' }),
		decide('toolu_user_rejected', 8, { decision: 'reject', source: 'user_reject' }),
		results(9, [toolResult('toolu_none', 'ok')]),
		{
			...results(10, [toolResult('toolu_two', 'a'), toolResult('toolu_extra', 'b')]),
			permissionDecision: { decision: 'accept', source: 'user_temporary' },
		},
	])
	const byId = new Map(facts.toolSpans.map((span) => [span.toolUseId, span]))
	const live = byId.get('toolu_live')!
	assert.equal(live.permissionSource, 'user_temporary')
	assert.equal(live.permissionWaitMs, 30_000)
	for (const id of ['toolu_session_rule', 'toolu_saved_rule', 'toolu_forged', 'toolu_classifier', 'toolu_hook', 'toolu_rejected', 'toolu_user_rejected', 'toolu_none', 'toolu_two']) {
		const span = byId.get(id)!
		assert.equal(span.permissionSource, undefined, id)
		assert.equal(span.permissionWaitMs, undefined, id)
	}
})

test('a permission wait needs a timestamp on the call and on its result, cannot outlast its span, and the first result decides', async () => {
	const approved = { decision: 'accept', source: 'user_temporary' }
	const stamped = (id: string, sec: number): Record<string, unknown> => ({ ...results(sec, [toolResult(id, 'ok')]), permissionDecision: approved })
	const unstamped = (id: string): Record<string, unknown> => {
		const { timestamp: _timestamp, ...record } = stamped(id, 0)
		return record
	}
	const facts = await mainFacts([
		prompt(0, 'start', { promptSource: 'typed' }),
		assistant(1, 'msg_1', ['ok', 'no_result_time', 'again'].map((name) => toolUse(`toolu_${name}`, 'Bash', { command: 'ls' })), {}, 'tool_use'),
		stamped('toolu_ok', 11),
		unstamped('toolu_no_result_time'),
		results(12, [toolResult('toolu_again', 'first')]),
		stamped('toolu_again', 20),
		(() => {
			const { timestamp: _timestamp, ...record } = assistant(21, 'msg_2', [toolUse('toolu_no_call_time', 'Bash', { command: 'ls' })], {}, 'tool_use')
			return record
		})(),
		stamped('toolu_no_call_time', 30),
		// The clock already ran to 40 s, so the next call is clamped to 40 s and its result at 35 s cannot give a wait.
		assistant(40, 'msg_3', [toolUse('toolu_other', 'Bash', { command: 'ls' })], {}, 'tool_use'),
		assistant(30, 'msg_4', [toolUse('toolu_backwards', 'Bash', { command: 'ls' })], {}, 'tool_use'),
		stamped('toolu_backwards', 35),
		stamped('toolu_other', 41),
	])
	const byId = new Map(facts.toolSpans.map((span) => [span.toolUseId, span]))
	assert.equal(byId.get('toolu_ok')!.permissionWaitMs, 10_000)
	assert.equal(byId.get('toolu_no_result_time')!.permissionSource, undefined)
	assert.equal(byId.get('toolu_again')!.permissionSource, undefined)
	assert.equal(byId.get('toolu_no_call_time')!.permissionSource, undefined)
	assert.equal(byId.get('toolu_no_call_time')!.permissionWaitMs, undefined)
	assert.equal(byId.get('toolu_backwards')!.permissionSource, undefined)
	assert.equal(byId.get('toolu_other')!.permissionWaitMs, 1_000)
})

test('extractBashSubcommand keeps only known subcommand words and never an argument', () => {
	assert.equal(extractBashSubcommand('gh pr view 12'), 'pr view')
	assert.equal(extractBashSubcommand('GH_TOKEN=x gh api repos/o/r'), 'api')
	assert.equal(extractBashSubcommand('orca orchestration check --wait'), 'orchestration check')
	assert.equal(extractBashSubcommand('git checkout feature-branch'), 'checkout')
	assert.equal(extractBashSubcommand('npm run check'), 'run')
	assert.equal(extractBashSubcommand('cd /tmp && gh issue create --title "x"'), 'issue create')
	assert.equal(extractBashSubcommand('gh repo clone confidential-project'), 'repo clone')
	assert.equal(extractBashSubcommand('gh pr checks confidential'), 'pr checks')
	assert.equal(extractBashSubcommand('npm run confidential-script'), 'run')
	assert.equal(extractBashSubcommand('ls -la'), null)
	assert.equal(extractBashSubcommand('git -C /tmp log'), null)
	assert.equal(extractBashSubcommand('gh confidential-thing'), null)
	assert.equal(extractBashSubcommand('gh repo clone status'), 'repo clone')
	assert.equal(extractBashSubcommand('gh pr checkout review'), 'pr checkout')
	assert.equal(extractBashSubcommand('gh api status'), 'api')
})

test('each Wake source classifies from a synthetic user record', async () => {
	const cases: readonly { readonly source: string; readonly detail: string; readonly record: (sec: number) => Record<string, unknown> }[] = [
		{ source: 'human', detail: 'typed', record: (sec) => prompt(sec, 'hello', { promptSource: 'typed' }) },
		{ source: 'dispatch', detail: 'dispatch', record: (sec) => prompt(sec, 'You are working inside Orca, a multi-agent IDE.') },
		{ source: 'orca_message', detail: 'peer', record: (sec) => prompt(sec, 'reply', { origin: { kind: 'peer' } }) },
		{ source: 'orca_message', detail: 'orca_inbox', record: (sec) => prompt(sec, '──── From: worker ────') },
		{ source: 'task_notification', detail: 'task_notification', record: (sec) => prompt(sec, '<task-notification>done</task-notification>') },
		{ source: 'scheduled', detail: 'scheduled', record: (sec) => prompt(sec, 'tick', { wakeupSource: 'cron' }) },
		{ source: 'system', detail: 'auto_continuation', record: (sec) => prompt(sec, 'continue', { turnOrigin: 'auto_continuation' }) },
		{ source: 'unknown', detail: 'unmatched', record: (sec) => prompt(sec, 'mystery', { entrypoint: 'unheard-of' }) },
	]
	const records: Record<string, unknown>[] = []
	cases.forEach((entry, index) => {
		const sec = index * 100
		records.push(entry.record(sec))
		records.push(assistant(sec + 1, `msg_wake_${index}`, [{ type: 'text', text: 'ok' }], {}, 'end_turn'))
	})
	const facts = await mainFacts(records)
	assert.deepEqual(
		facts.wakes.map((wake) => [wake.source, wake.detail]),
		cases.map((entry) => [entry.source, entry.detail]),
	)
})

test('a prompt that arrives mid-turn is not a Wake, and an unprompted assistant record is an unknown Wake', async () => {
	const facts = await mainFacts([
		prompt(0, 'go', { promptSource: 'typed' }),
		assistant(1, 'msg_a', [toolUse('toolu_a', 'Bash', { command: 'sleep 1' })], {}, 'tool_use'),
		prompt(2, 'queued while the tool runs', { promptSource: 'queued' }),
		results(3, [toolResult('toolu_a', 'ok')]),
		assistant(4, 'msg_b', [{ type: 'text', text: 'done' }], {}, 'end_turn'),
		assistant(500, 'msg_c', [{ type: 'text', text: 'no prompt before me' }], {}, 'end_turn'),
	])
	assert.deepEqual(
		facts.wakes.map((wake) => [wake.at - BASE, wake.source, wake.detail]),
		[
			[0, 'human', 'typed'],
			[500_000, 'unknown', 'assistant_unprompted'],
		],
	)
})

test('a headless turn whose prompt is ignored starts at that prompt, so Active is not 0 (#247)', async () => {
	const facts = await mainFacts([
		prompt(0, 'context from the bot', { isMeta: true }),
		assistant(30, 'msg_a', [{ type: 'text', text: 'answer' }], {}, 'end_turn'),
		prompt(600, 'more context', { isMeta: true }),
		assistant(620, 'msg_b', [{ type: 'text', text: 'again' }], {}, 'end_turn'),
	])
	assert.deepEqual(
		facts.wakes.map((wake) => [wake.at - BASE, (wake.end ?? 0) - BASE, wake.detail]),
		[
			[0, 30_000, 'assistant_unprompted'],
			[600_000, 620_000, 'assistant_unprompted'],
		],
	)
	const slices = buildSlices([], [], facts.wakes)
	assert.deepEqual(shape(slices), [
		['model', 0, 30],
		['wait_input', 30, 600],
		['model', 600, 620],
	])
})

test("a Wake ends at the turn's last timed record, later blocks of the closing message included (#247)", async () => {
	const facts = await mainFacts([
		prompt(0, 'go', { promptSource: 'typed' }),
		assistant(5, 'msg_a', [{ type: 'thinking', thinking: '' }], {}, 'end_turn'),
		assistant(40, 'msg_a', [{ type: 'text', text: 'the long answer' }], {}, 'end_turn'),
		prompt(300, 'next', { promptSource: 'typed' }),
		assistant(301, 'msg_b', [toolUse('toolu_a', 'Bash', { command: 'sleep 1' })], {}, 'tool_use'),
		results(320, [toolResult('toolu_a', 'ok')]),
		assistant(330, 'msg_c', [{ type: 'text', text: 'done' }], {}, 'end_turn'),
		prompt(400, 'context after the turn', { isMeta: true }),
	])
	assert.deepEqual(
		facts.wakes.map((wake) => [wake.at - BASE, (wake.end ?? 0) - BASE]),
		[
			[0, 40_000],
			[300_000, 330_000],
		],
	)
})

test('a typed prompt inside a turn left open by a killed tool does not move its end, and an ignored prompt long before an answer stays a wait (#247)', async () => {
	const facts = await mainFacts([
		prompt(0, 'go', { promptSource: 'typed' }),
		assistant(2, 'msg_a', [toolUse('toolu_killed', 'Bash', { command: 'sleep 9' })], {}, 'tool_use'),
		prompt(7_200, 'back after hours', { promptSource: 'typed' }),
		prompt(7_300, '[Request interrupted by user]'),
		prompt(7_400, 'hook context', { isMeta: true }),
		assistant(20_000, 'msg_b', [{ type: 'text', text: 'late' }], {}, 'end_turn'),
	])
	assert.deepEqual(
		facts.wakes.map((wake) => [wake.at - BASE, (wake.end ?? 0) - BASE]),
		[
			[0, 2_000],
			[20_000_000, 20_000_000],
		],
	)
})

test('a final message ends a turn that still has an unanswered tool call, so the next prompt wakes', async () => {
	const facts = await mainFacts([
		prompt(0, 'go', { promptSource: 'typed' }),
		assistant(1, 'msg_1', [toolUse('toolu_torn', 'Bash', { command: 'sleep 1' })], {}, 'tool_use'),
		assistant(5, 'msg_2', [{ type: 'text', text: 'moving on' }], {}, 'end_turn'),
		prompt(100, 'next', { promptSource: 'typed' }),
	])
	assert.deepEqual(
		facts.wakes.map((wake) => wake.at - BASE),
		[0, 100_000],
	)
	assert.equal(facts.toolSpans[0]!.end, null)
})

test('compaction boundaries, API errors, and interrupts become facts with no text', async () => {
	const facts = await mainFacts([
		prompt(0, 'go', { promptSource: 'typed' }),
		{ type: 'system', subtype: 'compact_boundary', timestamp: at(10), compactMetadata: { trigger: 'auto', preTokens: 900, postTokens: 100 } },
		assistant(20, 'msg_err', [{ type: 'text', text: SENTINEL_PRIVATE }], { isApiErrorMessage: true, apiErrorStatus: 429 }),
		prompt(30, '[Request interrupted by user]'),
	])
	assert.deepEqual(facts.compactions, [{ thread: facts.compactions[0]!.thread, at: BASE + 10_000, trigger: 'auto', preTokens: 900, postTokens: 100 }])
	assert.deepEqual(
		facts.errors.map((event) => event.kind),
		['rate_limit_429', 'interrupted'],
	)
	assert.ok(!JSON.stringify(facts).includes(SENTINEL_PRIVATE))
})

test('timestamps that go backwards are counted, not reordered', async () => {
	const facts = await mainFacts([
		prompt(10, 'go', { promptSource: 'typed' }),
		assistant(5, 'msg_early', [{ type: 'text', text: 'ok' }], {}, 'end_turn'),
	])
	assert.equal(facts.outOfOrder, 1)
})

test('a system record advances the clock, so an earlier record after it counts as out of order', async () => {
	const facts = await mainFacts([
		prompt(0, 'go', { promptSource: 'typed' }),
		{ type: 'system', subtype: 'compact_boundary', timestamp: at(10), compactMetadata: { trigger: 'auto' } },
		assistant(5, 'msg_early', [{ type: 'text', text: 'ok' }], {}, 'end_turn'),
	])
	assert.equal(facts.outOfOrder, 1)
})

function syntheticRequest(thread: ThreadId, sec: number, id: string): Request {
	return {
		id: id as RequestId,
		thread,
		seq: 0,
		segment: 0,
		at: BASE + sec * 1000,
		model: 'claude-opus-5-5' as ModelId,
		tokens: { uncached: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0 },
		usageTrust: 'exact',
		skill: null,
		branch: null,
		cwd: null,
		replayOf: null,
		window: null,
	}
}

function syntheticSpan(thread: ThreadId, id: string, startSec: number, endSec: number | null): ToolSpan {
	return {
		thread,
		toolUseId: id,
		tool: 'Bash',
		program: null,
		sub: null,
		start: BASE + startSec * 1000,
		end: endSec === null ? null : BASE + endSec * 1000,
		background: false,
		resultChars: 0,
		isError: false,
		subagentType: null,
		subagentModel: null,
	}
}

function syntheticWake(thread: ThreadId, sec: number): Wake {
	return { thread, at: BASE + sec * 1000, source: 'human', detail: 'typed', end: null }
}

const T = 'thread-a' as ThreadId

function shape(slices: ReturnType<typeof buildSlices>): [string, number, number][] {
	return slices.map((slice) => [slice.state, (slice.start - BASE) / 1000, (slice.end - BASE) / 1000])
}

test('parallel tool calls make one tool slice that ends at the last end, and tool wins over model', () => {
	const slices = buildSlices(
		[syntheticRequest(T, 2, 'r1'), syntheticRequest(T, 20, 'r2')],
		[syntheticSpan(T, 'a', 2, 6), syntheticSpan(T, 'b', 2, 10), syntheticSpan(T, 'c', 4, 8)],
		[syntheticWake(T, 0)],
	)
	assert.deepEqual(shape(slices), [
		['model', 0, 2],
		['tool', 2, 10],
		['model', 10, 20],
	])
})

test('a model request inside a tool span does not split the tool slice', () => {
	const slices = buildSlices([syntheticRequest(T, 5, 'r1')], [syntheticSpan(T, 'a', 2, 9)], [syntheticWake(T, 0)])
	assert.deepEqual(shape(slices), [
		['model', 0, 2],
		['tool', 2, 9],
	])
})

test('a wait runs from the end of one turn to the next Wake and names that Wake', () => {
	const wakes = [syntheticWake(T, 0), { ...syntheticWake(T, 100), source: 'orca_message' as const }]
	const slices = buildSlices([syntheticRequest(T, 4, 'r1'), syntheticRequest(T, 104, 'r2')], [], wakes)
	assert.deepEqual(shape(slices), [
		['model', 0, 4],
		['wait_input', 4, 100],
		['model', 100, 104],
	])
	assert.equal(slices[1]!.wake?.source, 'orca_message')
})

test("a Wake's end extends its turn past the last request, and never past the next Wake", () => {
	const slices = buildSlices(
		[syntheticRequest(T, 2, 'r1'), syntheticRequest(T, 102, 'r2')],
		[],
		[{ ...syntheticWake(T, 0), end: BASE + 30_000 }, { ...syntheticWake(T, 100), end: BASE + 900_000 }, syntheticWake(T, 200)],
	)
	assert.deepEqual(shape(slices), [
		['model', 0, 30],
		['wait_input', 30, 100],
		['model', 100, 200],
	])
})

test('a torn span adds no tool time past its start, and a tool outliving its turn is clipped at the next Wake', () => {
	const slices = buildSlices(
		[syntheticRequest(T, 1, 'r1')],
		[syntheticSpan(T, 'torn', 3, null), syntheticSpan(T, 'long', 4, 500)],
		[syntheticWake(T, 0), syntheticWake(T, 50)],
	)
	assert.deepEqual(shape(slices), [
		['model', 0, 4],
		['tool', 4, 50],
	])
})

function toolHeavySession(): Record<string, unknown>[] {
	return [
		prompt(0, 'start', { promptSource: 'typed' }),
		assistant(2, 'msg_1', [toolUse('toolu_1', 'Bash', { command: 'sleep 3' }), toolUse('toolu_2', 'Read', { file_path: '/tmp/a' })], {}, 'tool_use'),
		results(8, [toolResult('toolu_1', 'out'), toolResult('toolu_2', 'out')]),
		assistant(10, 'msg_2', [{ type: 'text', text: 'done' }], {}, 'end_turn'),
		prompt(3600, 'You are working inside Orca.'),
		assistant(3603, 'msg_3', [{ type: 'text', text: 'again' }], {}, 'end_turn'),
	]
}

async function slicesFromCache(ledgerHome: string): Promise<unknown> {
	const store = new CacheStore({ ledgerHome })
	try {
		const data = store.loadClaudeData({ includeTimeline: true, includeAdditions: false, includeCatalogs: false })
		return buildSlices(data.requests, data.timeline.toolSpans, data.timeline.wakes)
	} finally {
		store.close()
	}
}

test('a rebuild and an incremental sync give identical slices, and the cache holds no private text', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		const records = [
			...toolHeavySession().map((record) => structuredClone(record)),
		]
		records[0] = prompt(0, `start ${SENTINEL_PRIVATE}`, { promptSource: 'typed' })
		records[1] = assistant(
			2,
			'msg_1',
			[
				toolUse('toolu_1', 'Bash', { command: `sleep 3 # ${SENTINEL_PRIVATE}` }),
				toolUse('toolu_2', 'Read', { file_path: `/tmp/${SENTINEL_PRIVATE}` }),
			],
			{},
			'tool_use',
		)
		records[2] = results(8, [toolResult('toolu_1', SENTINEL_PRIVATE), toolResult('toolu_2', SENTINEL_PRIVATE)])
		const file = writeSession(claudeDir, records)

		await syncCache({ claudeDir, ledgerHome, includeJournal: false })
		const before = (await slicesFromCache(ledgerHome)) as unknown[]
		assert.ok(before.length > 0)

		appendFileSync(file, `${JSON.stringify(prompt(7200, 'typed again', { promptSource: 'typed' }))}\n`)
		appendFileSync(file, `${JSON.stringify(assistant(7203, 'msg_4', [{ type: 'text', text: 'last' }], {}, 'end_turn'))}\n`)
		await syncCache({ claudeDir, ledgerHome, includeJournal: false })
		const incremental = await slicesFromCache(ledgerHome)

		await syncCache({ claudeDir, ledgerHome, includeJournal: false, rebuild: true })
		const rebuilt = await slicesFromCache(ledgerHome)
		assert.deepEqual(incremental, rebuilt)
		assert.ok((incremental as unknown[]).length > before.length)

		const dbPath = resolveCacheDbPath({ ledgerHome })
		const db = new DatabaseSync(dbPath, { readOnly: true })
		try {
			for (const name of ['tool_span', 'wake', 'compaction_event', 'error_event', 'timeline_file']) {
				const rows = db.prepare(`SELECT * FROM "${name}"`).all()
				assert.ok(rows.length > 0 || name === 'compaction_event' || name === 'error_event', `${name} is empty`)
				assert.ok(!JSON.stringify(rows).includes(SENTINEL_PRIVATE), `private text in ${name}`)
			}
		} finally {
			db.close()
		}
		assert.ok(!readFileSync(dbPath, 'latin1').includes(SENTINEL_PRIVATE))
	})
})

test('the cache stores the MCP tool name and the permission facts of a span', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		writeSession(claudeDir, [
			prompt(0, 'start', { promptSource: 'typed' }),
			assistant(1, 'msg_1', [toolUse('toolu_mcp', 'mcp__claude_ai_Linear__save_issue', { title: SENTINEL_PRIVATE })], {}, 'tool_use'),
			{
				...results(46, [toolResult('toolu_mcp', 'ok')]),
				permissionDecision: { decision: 'accept', source: 'user_temporary', grantScope: 'once' },
			},
			assistant(47, 'msg_2', [{ type: 'text', text: 'done' }], {}, 'end_turn'),
		])
		await syncCache({ claudeDir, ledgerHome, includeJournal: false })
		const db = new DatabaseSync(resolveCacheDbPath({ ledgerHome }), { readOnly: true })
		try {
			const row = db.prepare('SELECT tool, mcp_tool, permission_source, permission_wait_ms FROM tool_span').get()
			assert.deepEqual({ ...row }, { tool: 'mcp:claude_ai_Linear', mcp_tool: 'save_issue', permission_source: 'user_temporary', permission_wait_ms: 45_000 })
		} finally {
			db.close()
		}
	})
})

test('doctor reports the Wake source mix, torn spans, and out-of-order timestamps without private text', async () => {
	await withTempDir(async (root) => {
		const claudeDir = join(root, 'claude')
		const ledgerHome = join(root, 'ledger-home')
		writeSession(claudeDir, [
			prompt(0, SENTINEL_PRIVATE, { promptSource: 'typed' }),
			assistant(1, 'msg_1', [toolUse('toolu_torn', 'Bash', { command: 'sleep 1' })], {}, 'tool_use'),
			assistant(100, 'msg_err', [{ type: 'text', text: 'API Error' }], { isApiErrorMessage: true, apiErrorStatus: 529 }),
			assistant(500, 'msg_2', [{ type: 'text', text: SENTINEL_PRIVATE }], {}, 'end_turn'),
			assistant(400, 'msg_2', [{ type: 'text', text: 'late block of the same message' }], {}, 'end_turn'),
		])
		const stdout: string[] = []
		const code = await runCli(['doctor', '--json'], { stdout: (line) => stdout.push(line), stderr: () => {} }, { claudeDir, ledgerHome })
		assert.equal(code, 0)
		const output = stdout.join('\n')
		assert.ok(!output.includes(SENTINEL_PRIVATE))
		const view = JSON.parse(output) as { timeline: Record<string, unknown> & { wakesBySource: Record<string, number> } }
		assert.equal(view.timeline.wakes, 2)
		assert.equal(view.timeline.wakesBySource.human, 1)
		assert.equal(view.timeline.unknownWakes, 1)
		assert.equal(view.timeline.unknownWakeShare, 0.5)
		assert.equal(view.timeline.toolSpans, 1)
		assert.equal(view.timeline.tornSpans, 1)
		assert.equal(view.timeline.outOfOrderTimestamps, 1)

		const text: string[] = []
		await runCli(['doctor', '--summary'], { stdout: (line) => text.push(line), stderr: () => {} }, { claudeDir, ledgerHome })
		assert.match(text.join('\n'), /timeline_wakes: 2 unknown=1 \(50\.0%\)/)
		assert.match(text.join('\n'), /timeline_spans: 1 torn=1 out_of_order_timestamps=1/)
	})
})
