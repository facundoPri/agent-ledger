import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// A synthetic OMP agent directory: one session with a task it spawned, a nested advisor, a side log and a lock file.
// The shapes follow OMP's session files; every id, path, prompt and number is made up.

export const OMP_PARENT_ID = '01a00000-0000-7000-8000-00000000000a'
export const OMP_CHILD_ID = '01a00000-0000-7000-8000-00000000000b'
export const OMP_ADVISOR_ID = '01a00000-0000-7000-8000-00000000000c'
/** Text that must never reach the cache. */
export const OMP_SECRET = 'PRIVATE-OMP-PROMPT'

const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString()
const jsonl = (records: readonly object[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n'

/** Opus usage the ledger prices at $0.032: 1k input, 500 output, 10k cache read, 2k one-hour cache write. OMP claims $9.99. */
export const OMP_OPUS_USAGE = {
	input: 1_000,
	output: 500,
	cacheRead: 10_000,
	cacheWrite: 2_000,
	totalTokens: 13_500,
	reasoningTokens: 200,
	cttl: { ephemeral1h: 2_000 },
	cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 9.99 },
}
export const OMP_OPUS_LEDGER_USD = 0.032

function header(id: string, cwd: string, offsetMs: number, parentSession?: string): object[] {
	return [
		{ type: 'title', v: 1, title: OMP_SECRET, updatedAt: iso(offsetMs), pad: '          ' },
		{ type: 'session', version: 3, id, timestamp: iso(offsetMs), cwd, ...(parentSession === undefined ? {} : { parentSession, forkTrigger: 'task' }) },
	]
}

function assistant(id: string, offsetMs: number, model: string, usage: object, extra: object = {}): object {
	return {
		type: 'message',
		id,
		parentId: null,
		timestamp: iso(offsetMs),
		message: { role: 'assistant', api: 'anthropic-messages', provider: 'anthropic', model, timestamp: T0 + offsetMs - 500, completedAt: T0 + offsetMs, usage, content: [], stopReason: 'stop', ...extra },
	}
}

/** Writes the tree under `<ompDir>/sessions` and returns the paths a test changes. */
export function writeOmpFixture(ompDir: string, repoCwd: string, worktreeCwd: string): { parent: string; child: string; advisor: string } {
	const folder = join(ompDir, 'sessions', '-repo')
	const stem = `2026-12-01T10-00-00-000Z_${OMP_PARENT_ID}`
	const parent = join(folder, `${stem}.jsonl`)
	const child = join(folder, stem, 'Fixer.jsonl')
	const advisor = join(folder, stem, 'Fixer', '__advisor.jsonl')
	mkdirSync(join(folder, stem, 'Fixer'), { recursive: true })
	writeFileSync(join(folder, `.${stem}.jsonl.lock.os`), '')
	writeFileSync(
		parent,
		jsonl([
			...header(OMP_PARENT_ID, repoCwd, 0),
			{ type: 'model_change', id: 'm1', parentId: null, timestamp: iso(1), model: 'anthropic/claude-opus-5-5' },
			{ type: 'thinking_level_change', id: 't1', parentId: 'm1', timestamp: iso(2), thinkingLevel: 'high' },
			{ type: 'message', id: 'u1', parentId: 't1', timestamp: iso(1_000), message: { role: 'user', attribution: 'user', timestamp: T0 + 1_000, content: [{ type: 'text', text: OMP_SECRET }] } },
			assistant('a1', 3_000, 'claude-opus-5-5', OMP_OPUS_USAGE, {
				responseId: 'msg_synthetic_a1',
				stopReason: 'toolUse',
				content: [
					{ type: 'thinking', thinking: OMP_SECRET },
					{ type: 'toolCall', id: 'toolu_bash', name: 'bash', arguments: { command: `git status && echo ${OMP_SECRET}`, timeout: 30 } },
					{ type: 'toolCall', id: 'toolu_task', name: 'task', arguments: { context: OMP_SECRET, tasks: [] } },
				],
			}),
			{ type: 'message', id: 'r1', parentId: 'a1', timestamp: iso(4_000), message: { role: 'toolResult', toolCallId: 'toolu_bash', toolName: 'bash', isError: true, timestamp: T0 + 4_000, content: [{ type: 'text', text: 'twelve chars' }] } },
			{ type: 'message', id: 'r2', parentId: 'r1', timestamp: iso(9_000), message: { role: 'toolResult', toolCallId: 'toolu_task', toolName: 'task', isError: false, timestamp: T0 + 9_000, content: [{ type: 'text', text: 'done' }] } },
			{ type: 'model_usage', id: 'mu1', parentId: 'r2', timestamp: iso(9_500), purpose: 'cache-warm', provider: 'anthropic', model: 'claude-opus-5-5', usage: { input: 0, output: 1, cacheRead: 5_000, cacheWrite: 0, totalTokens: 5_001, cost: { total: 0.001 } } },
			{ type: 'compaction', id: 'c1', parentId: 'mu1', timestamp: iso(9_600), summary: OMP_SECRET, tokensBefore: 150_000, tokensAfter: 20_000 },
			{ type: 'thinking_level_change', id: 't2', parentId: 'c1', timestamp: iso(9_700), thinkingLevel: 'xhigh' },
			assistant('a2', 12_000, 'claude-opus-5-5', { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0 } }, { stopReason: 'error', errorStatus: 429 }),
		]) + '{"type":"message","id":"torn',
	)
	writeFileSync(
		child,
		jsonl([
			...header(OMP_CHILD_ID, worktreeCwd, 5_000, parent),
			{ type: 'session_init', id: 's1', parentId: null, timestamp: iso(5_001), agent: 'coder', isolated: true, parentToolCallId: 'toolu_task', systemPrompt: OMP_SECRET, task: OMP_SECRET },
			{
				type: 'message',
				id: 'a1',
				parentId: 's1',
				timestamp: iso(6_000),
				message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6-astra', completedAt: T0 + 6_000, usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, reasoningTokens: 20, cost: { total: 0.0035 } }, content: [], stopReason: 'stop' },
			},
		]),
	)
	writeFileSync(
		advisor,
		jsonl([
			...header(OMP_ADVISOR_ID, worktreeCwd, 7_000),
			assistant('a1', 8_000, 'openrouter/unlisted-model', { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.0001 } }),
		]),
	)
	writeFileSync(join(folder, stem, 'changes.jsonl'), jsonl([{ type: 'change', path: OMP_SECRET, tool: 'edit' }]))
	return { parent, child, advisor }
}
