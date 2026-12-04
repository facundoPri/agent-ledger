// `span-text`: the input and output text of one tool call, read from its transcript when the drawer asks. The sync thread
// only says where the call's transcript is (a path from its own index); this thread reads that one file and answers. The
// text is not cached, not logged and not sent to the sync thread: it lives in the answer to this one request.
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { readClaudeCallText, resolveClaudeTranscript, type CallText } from '../adapters/claude-call-text.ts'
import type { SpanTextRequestInput, SpanTextResponse } from './protocol.ts'
import type { ThreadJob, ThreadReply } from './sync-thread.ts'

const MAX_ID_LENGTH = 256

export interface SpanTextHandlerDeps {
	readonly call: (job: Extract<ThreadJob, { type: 'span-source' }>) => Promise<{ seq: number; reply: ThreadReply }>
	/** A sync is running: a job sent now would wait behind it, so the panel is told to ask again. */
	readonly busy: () => boolean
	readonly disposed: () => boolean
	/** Reads one call's text from a transcript. A test replaces it; the answer is never kept. */
	readonly read?: (fullPath: string, toolUseId: string) => Promise<CallText | null>
}

function invalid(message: string): Error & { code: string } {
	return Object.assign(new Error(message), { code: 'invalid_params' })
}

/** Exactly two ids and nothing else: no path, no file name, no range, no extra field. */
export function parseSpanTextInput(input: unknown): SpanTextRequestInput {
	const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
	if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalid('the request is a session id and a tool call id')
	const keys = Object.keys(input)
	if (keys.length !== 2 || !keys.includes('id') || !keys.includes('span')) throw invalid('the request is a session id and a tool call id, nothing else')
	const { id, span } = input as Record<string, unknown>
	if (!isId(id)) throw invalid('id must be a session id')
	if (!isId(span)) throw invalid('span must be a tool call id')
	return { id, span }
}

function toErrorName(error: unknown): string {
	return error instanceof Error && error.name.length > 0 ? error.name : 'Error'
}

export function registerSpanTextHandler(orca: OrcaWorkerApi, deps: SpanTextHandlerDeps): Disposable {
	const read = deps.read ?? readClaudeCallText
	return orca.panels.handle('span-text', async (input: SpanTextRequestInput): Promise<SpanTextResponse> => {
		const query = parseSpanTextInput(input)
		if (deps.disposed() || deps.busy()) return { status: 'syncing' }
		try {
			const { reply } = await deps.call({ type: 'span-source', sessionId: query.id, spanId: query.span })
			if (reply.type !== 'span-source' || !reply.ready) return { status: 'syncing' }
			if (reply.source === null) return { status: 'not_found' }
			if (reply.source.provider !== 'claude') return { status: 'unsupported', provider: reply.source.provider }
			const path = await resolveClaudeTranscript(reply.source.file)
			if (path === null) return { status: 'gone' }
			const text = await read(path, query.span)
			return text === null ? { status: 'gone' } : { status: 'ready', input: text.input, output: text.output }
		} catch (error) {
			return { status: 'error', errorName: toErrorName(error) }
		}
	})
}
