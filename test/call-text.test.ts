import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { CALL_TEXT_CAP, claudeTranscriptPath, MAX_LINE_CHARS, readClaudeCallText, resolveClaudeTranscript } from '../src/adapters/claude-call-text.ts'
import type { Thread, ThreadId, ToolSpan } from '../src/domain.ts'
import { answerSize, PART_BUDGET_BYTES } from '../src/engine/snapshot.ts'
import type { SpanTextResponse } from '../src/plugin/protocol.ts'
import { indexSessions, locateSpan } from '../src/plugin/snapshot-handler.ts'
import { parseSpanTextInput, registerSpanTextHandler } from '../src/plugin/span-text-handler.ts'
import type { ThreadReply } from '../src/plugin/sync-thread.ts'
import type { ClaudeSyncResult } from '../src/sync.ts'
import { SENTINEL_PRIVATE } from './fixtures/make.ts'

function scratch(): string {
	return mkdtempSync(join(tmpdir(), 'agent-ledger-call-text-'))
}

const assistant = (id: string, input: unknown) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input }] } })
const result = (id: string, content: unknown) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })

function transcript(dir: string, lines: readonly string[]): string {
	const file = join(dir, 'session.jsonl')
	writeFileSync(file, `${lines.join('\n')}\n`)
	return file
}

test('reads the arguments and the result of one call by id, and nothing of the others', async () => {
	const dir = scratch()
	try {
		const file = transcript(dir, [
			JSON.stringify({ type: 'user', message: { role: 'user', content: `prompt ${SENTINEL_PRIVATE}-prompt` } }),
			assistant('toolu_a', { command: `echo ${SENTINEL_PRIVATE}-a` }),
			assistant('toolu_b', { command: `echo ${SENTINEL_PRIVATE}-b` }),
			result('toolu_b', [{ type: 'text', text: `out ${SENTINEL_PRIVATE}-b1` }, { type: 'text', text: 'second' }]),
			result('toolu_a', `out ${SENTINEL_PRIVATE}-a`),
		])
		const a = await readClaudeCallText(file, 'toolu_a')
		assert.deepEqual(a, { input: { kind: 'text', text: JSON.stringify({ command: `echo ${SENTINEL_PRIVATE}-a` }, null, 2), cut: 0 }, output: { kind: 'text', text: `out ${SENTINEL_PRIVATE}-a`, cut: 0 } })
		const b = await readClaudeCallText(file, 'toolu_b')
		assert.deepEqual(b?.output, { kind: 'text', text: `out ${SENTINEL_PRIVATE}-b1\nsecond`, cut: 0 })
		assert.ok(!JSON.stringify(a).includes('-prompt') && !JSON.stringify(a).includes('-b'))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a missing transcript or an unknown call is null, a call with no result yet has no output, and an image result is binary', async () => {
	const dir = scratch()
	try {
		assert.equal(await readClaudeCallText(join(dir, 'nope.jsonl'), 'toolu_a'), null)
		const file = transcript(dir, [
			`{"broken": "toolu_a ${SENTINEL_PRIVATE}`,
			assistant('toolu_a', { command: 'ls' }),
			assistant('toolu_img', {}),
			result('toolu_img', [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }]),
		])
		assert.equal(await readClaudeCallText(file, 'toolu_other'), null)
		assert.deepEqual((await readClaudeCallText(file, 'toolu_a'))?.output, { kind: 'none' })
		assert.deepEqual((await readClaudeCallText(file, 'toolu_img'))?.output, { kind: 'binary' })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a huge result is cut at the cap, says by how much, and the answer stays far under the part budget', async () => {
	const dir = scratch()
	try {
		const huge = 'é'.repeat(3_000_000)
		const file = transcript(dir, [assistant('toolu_big', { content: huge }), result('toolu_big', huge)])
		const text = await readClaudeCallText(file, 'toolu_big')
		for (const part of [text!.input, text!.output]) {
			assert.equal(part.kind, 'text')
			if (part.kind !== 'text') continue
			assert.equal(part.text.length, CALL_TEXT_CAP)
			assert.ok(part.cut > 0)
		}
		assert.equal((text!.output as { cut: number }).cut, 3_000_000 - CALL_TEXT_CAP)
		const answer: SpanTextResponse = { status: 'ready', ...text! }
		assert.ok(answerSize(answer) < PART_BUDGET_BYTES / 4, `${answerSize(answer)} bytes`)
		const pairs = '😀'.repeat(CALL_TEXT_CAP)
		const cut = await readClaudeCallText(transcript(dir, [result('toolu_pair', pairs)]), 'toolu_pair')
		const kept = (cut!.output as { text: string }).text
		assert.ok(!/[\ud800-\udbff]$/.test(kept), 'never ends on half a surrogate pair')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a transcript path stays inside the projects directory of the Claude directory', () => {
	const env = { AGENT_LEDGER_CLAUDE_DIR: '/claude-root' }
	assert.equal(claudeTranscriptPath('slug/s.jsonl', env), '/claude-root/projects/slug/s.jsonl')
	for (const bad of ['../s.jsonl', 'slug/../../s.jsonl', '/etc/passwd', '/claude-root/projects/../s.jsonl', 'slug/s.txt', '', '.']) assert.equal(claudeTranscriptPath(bad, env), null, bad)
})

test('a symlink inside projects that points outside it is refused, a real transcript and a link inside are read', async () => {
	const root = scratch()
	try {
		const claude = join(root, 'claude')
		const outside = join(root, 'outside')
		mkdirSync(join(claude, 'projects', 'slug'), { recursive: true })
		mkdirSync(outside)
		writeFileSync(join(outside, 'secret.jsonl'), `${result('toolu_x', `${SENTINEL_PRIVATE}-outside`)}\n`)
		writeFileSync(join(claude, 'projects', 'slug', 'real.jsonl'), `${assistant('toolu_x', {})}\n`)
		symlinkSync(join(outside, 'secret.jsonl'), join(claude, 'projects', 'slug', 'link.jsonl'))
		symlinkSync(outside, join(claude, 'projects', 'linkdir'))
		symlinkSync(join(claude, 'projects', 'slug', 'real.jsonl'), join(claude, 'projects', 'slug', 'inner.jsonl'))
		mkdirSync(join(claude, 'projects', 'slug', 'dir.jsonl'))
		const env = { AGENT_LEDGER_CLAUDE_DIR: claude }
		assert.equal(await resolveClaudeTranscript('slug/link.jsonl', env), null, 'a file link out of projects')
		assert.equal(await resolveClaudeTranscript('linkdir/secret.jsonl', env), null, 'a directory link out of projects')
		assert.equal(await resolveClaudeTranscript('slug/dir.jsonl', env), null, 'not a regular file')
		assert.equal(await resolveClaudeTranscript('slug/missing.jsonl', env), null)
		assert.equal(await resolveClaudeTranscript('../outside/secret.jsonl', env), null)
		assert.equal(await resolveClaudeTranscript('slug/real.jsonl', env), join(realpathSync(claude), 'projects', 'slug', 'real.jsonl'))
		assert.ok((await resolveClaudeTranscript('slug/inner.jsonl', env))?.endsWith('real.jsonl'), 'a link that stays inside is followed')
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('a line that quotes the call id inside another record does not leak that record', async () => {
	const dir = scratch()
	try {
		const file = transcript(dir, [
			assistant('toolu_other', { command: `grep toolu_a ${SENTINEL_PRIVATE}-other-input` }),
			result('toolu_other', `the id toolu_a is quoted here ${SENTINEL_PRIVATE}-other-result`),
			JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `see toolu_a ${SENTINEL_PRIVATE}-prompt` }] } }),
			assistant('toolu_c', { command: `echo toolu_a ${SENTINEL_PRIVATE}-c` }),
			result('toolu_b', 'toolu_a'),
		])
		assert.equal(await readClaudeCallText(file, 'toolu_a'), null, 'quoted, never the record of that id')
		const other = JSON.stringify(await readClaudeCallText(file, 'toolu_other'))
		assert.ok(!other.includes('-prompt') && !other.includes('-c"'))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a line over the length bound is skipped, the lines around it are still read, and a last line needs no newline', async () => {
	const dir = scratch()
	try {
		const file = transcript(dir, [
			assistant('toolu_a', { command: 'ls' }),
			result('toolu_big', 'x'.repeat(MAX_LINE_CHARS + 10)),
			`{"torn": "toolu_a ${SENTINEL_PRIVATE}`,
			result('toolu_a', 'fine'),
		])
		assert.equal(await readClaudeCallText(file, 'toolu_big'), null, 'the oversize line is not read')
		assert.deepEqual((await readClaudeCallText(file, 'toolu_a'))?.output, { kind: 'text', text: 'fine', cut: 0 })
		const tail = join(dir, 'tail.jsonl')
		writeFileSync(tail, result('toolu_tail', 'last line'))
		assert.deepEqual((await readClaudeCallText(tail, 'toolu_tail'))?.output, { kind: 'text', text: 'last line', cut: 0 })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the worst answer, every character escaped, stays far under the limit', async () => {
	const dir = scratch()
	try {
		const control = '\u0001'.repeat(100_000)
		const text = await readClaudeCallText(transcript(dir, [assistant('toolu_c', { c: control }), result('toolu_c', control)]), 'toolu_c')
		assert.ok(answerSize({ status: 'ready', ...text! }) < 1_048_576 / 2)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

const thread = (id: string, sessionId: string, file: string, provider: Thread['provider'] = 'claude'): Thread => ({ id: id as ThreadId, provider, sessionId, parent: null, agentType: null, source: 'main', startedAt: 0, file })
const span = (threadId: string, toolUseId: string): ToolSpan => ({ thread: threadId as ThreadId, toolUseId, tool: 'Bash', program: null, sub: null, start: 0, end: 1, background: false, resultChars: 1, isError: false, subagentType: null, subagentModel: null })

test('a call is located by its session and its own id; a call of another session is not found', () => {
	const full = {
		threads: [thread('t1', 's1', 'slug/s1.jsonl'), thread('t2', 's2', 'slug/s2.jsonl', 'codex')],
		requests: [],
		additions: [],
		prefixMutations: [],
		timeline: { toolSpans: [span('t1', 'toolu_1'), span('t2', 'toolu_2')], wakes: [] },
	} as unknown as ClaudeSyncResult
	const index = indexSessions(full)
	assert.deepEqual(locateSpan(index, 's1', 'toolu_1'), { provider: 'claude', file: 'slug/s1.jsonl' })
	assert.deepEqual(locateSpan(index, 's2', 'toolu_2'), { provider: 'codex', file: 'slug/s2.jsonl' })
	assert.equal(locateSpan(index, 's1', 'toolu_2'), null)
	assert.equal(locateSpan(index, 'nope', 'toolu_1'), null)
})

test('parses exactly a session id and a call id', () => {
	assert.deepEqual(parseSpanTextInput({ id: 's', span: 't' }), { id: 's', span: 't' })
	for (const bad of [null, 'x', [], {}, { id: 's' }, { id: 's', span: 't', path: '/etc/hosts' }, { id: 's', span: 't', extra: undefined }, { id: 's', other: 't' }, { id: 1, span: 't' }, { id: 's', span: '' }, { id: 's', span: 'x'.repeat(257) }]) {
		assert.throws(() => parseSpanTextInput(bad), (error: unknown) => (error as { code?: string }).code === 'invalid_params', JSON.stringify(bad))
	}
})

function harness(reply: ThreadReply, options: { busy?: boolean; read?: () => Promise<never> } = {}) {
	const jobs: unknown[] = []
	let handler!: (input: never) => Promise<SpanTextResponse>
	const orca = {
		panels: {
			handle: (_name: string, fn: typeof handler): Disposable => {
				handler = fn
				return { dispose() {} }
			},
		},
	} as unknown as OrcaWorkerApi
	registerSpanTextHandler(orca, {
		call: async (job) => (jobs.push(job), { seq: 1, reply }),
		busy: () => options.busy === true,
		disposed: () => false,
		...(options.read === undefined ? {} : { read: options.read }),
	})
	return { ask: (input: unknown) => handler(input as never), jobs }
}

test('the handler answers each state in one status, and an error leaves as its name only', async () => {
	const source = (provider: string, file: string): ThreadReply => ({ type: 'span-source', ready: true, source: { provider, file } as never })
	const ask = { id: 's', span: 't' }
	assert.deepEqual(await harness({ type: 'span-source', ready: false, source: null }).ask(ask), { status: 'syncing' })
	assert.deepEqual(await harness({ type: 'span-source', ready: true, source: null }).ask(ask), { status: 'not_found' })
	assert.deepEqual(await harness(source('codex', 'x/rollout.jsonl')).ask(ask), { status: 'unsupported', provider: 'codex' })
	const busy = harness(source('claude', 'slug/s.jsonl'), { busy: true })
	assert.deepEqual(await busy.ask(ask), { status: 'syncing' })
	assert.equal(busy.jobs.length, 0, 'a running sync is not queued behind')
	const prev = process.env.AGENT_LEDGER_CLAUDE_DIR
	const dir = scratch()
	process.env.AGENT_LEDGER_CLAUDE_DIR = dir
	try {
		assert.deepEqual(await harness(source('claude', '../../outside.jsonl')).ask(ask), { status: 'gone' })
		assert.deepEqual(await harness(source('claude', 'slug/missing.jsonl')).ask(ask), { status: 'gone' }, 'the transcript is gone')
		mkdirSync(join(dir, 'projects', 'slug'), { recursive: true })
		writeFileSync(join(dir, 'projects', 'slug', 's.jsonl'), `${assistant('t', { command: 'echo' })}\n`)
		assert.deepEqual(await harness(source('claude', 'slug/s.jsonl')).ask({ id: 's', span: 'other' }), { status: 'gone' }, 'the call is not in the transcript')
		const read = harness(source('claude', 'slug/s.jsonl'), { read: () => Promise.reject(Object.assign(new TypeError(`bad ${SENTINEL_PRIVATE}`))) })
		const failed = await read.ask(ask)
		assert.deepEqual(failed, { status: 'error', errorName: 'TypeError' })
		assert.ok(!JSON.stringify(failed).includes(SENTINEL_PRIVATE))
		const ready = await harness(source('claude', 'slug/s.jsonl')).ask(ask)
		assert.equal(ready.status, 'ready')
	} finally {
		if (prev === undefined) delete process.env.AGENT_LEDGER_CLAUDE_DIR
		else process.env.AGENT_LEDGER_CLAUDE_DIR = prev
		rmSync(dir, { recursive: true, force: true })
	}
})
