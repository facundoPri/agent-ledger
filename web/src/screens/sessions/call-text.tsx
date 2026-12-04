import { useEffect, useRef, useState } from 'react'
import type { CallTextPart } from '../../../../src/adapters/claude-call-text.ts'
import type { SpanTextResponse } from '../../../../src/plugin/protocol.ts'
import { host } from '@/orca'

// The text of one call, shown only when the reader presses "Show text". It lives in this component's state: closing the
// drawer, walking to another call or pressing "Hide text" drops it. It is never put in a store, a URL or the browser's storage.

export type CallTextState =
	| { readonly kind: 'idle' }
	| { readonly kind: 'loading' }
	| { readonly kind: 'done'; readonly reply: SpanTextResponse }

/** One line for every answer that carries no text. `null` when there is text to show. */
export function noteFor(reply: SpanTextResponse): string | null {
	switch (reply.status) {
		case 'ready':
			return null
		case 'syncing':
			return 'Syncing. Try again.'
		case 'not_found':
			return 'This call is not in the data any more.'
		case 'gone':
			return 'The transcript is no longer on disk.'
		case 'unsupported':
			return `Not available for ${reply.provider.charAt(0).toUpperCase()}${reply.provider.slice(1)} yet.`
		case 'error':
			return `Could not read the text (${reply.errorName}).`
	}
}

/** Control characters (an ANSI escape, a bell, a null) and bidi overrides become visible pictures, so they cannot move the layout or reorder what is read. `\n` and `\t` stay. */
export function visible(text: string): string {
	return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, (c) => {
		const code = c.charCodeAt(0)
		return code <= 0x1f ? String.fromCharCode(0x2400 + code) : code === 0x7f ? '\u2421' : '\ufffd'
	})
}

export function Part({ title, part, missing }: { title: string; part: CallTextPart; missing: string }) {
	return (
		<section className="mt-3 first:mt-0">
			<h4 className="mb-1 text-[11px] font-semibold text-muted-foreground">{title}</h4>
			{part.kind === 'text' ? (
				part.text === '' ? (
					<p className="text-muted-foreground">Empty.</p>
				) : (
					<>
						<pre tabIndex={0} aria-label={title} className="max-h-[400px] overflow-auto rounded-md bg-muted px-2.5 py-1.5 font-mono text-[11.5px] break-words whitespace-pre-wrap">
							{visible(part.text)}
						</pre>
						{part.cut > 0 && (
							<p className="mt-1 text-muted-foreground">
								Cut after {part.text.length.toLocaleString('en-US')} characters. {part.cut.toLocaleString('en-US')} more not shown.
							</p>
						)}
					</>
				)
			) : (
				<p className="text-muted-foreground">{part.kind === 'binary' ? 'Not text (an image or other binary content). Its bytes are not shown.' : missing}</p>
			)}
		</section>
	)
}

export function CallText({ sessionId, spanId }: { sessionId: string; spanId: string }) {
	const [state, setState] = useState<CallTextState>({ kind: 'idle' })
	const [ask, setAsk] = useState(0)
	// A button that was pressed leaves the DOM when the state changes: the next one takes focus, so keyboard focus stays in the drawer. Not on first render, or it would take focus from the drawer.
	const [touched, setTouched] = useState(false)
	const section = useRef<HTMLElement>(null)
	useEffect(() => {
		if (ask === 0) return
		const abort = new AbortController()
		setState({ kind: 'loading' })
		section.current?.focus({ preventScroll: true })
		host
			.request('span-text', { id: sessionId, span: spanId }, { signal: abort.signal })
			.then((reply) => !abort.signal.aborted && setState({ kind: 'done', reply }))
			.catch((error: unknown) => !abort.signal.aborted && setState({ kind: 'done', reply: { status: 'error', errorName: error instanceof Error ? error.name : 'Error' } }))
		return () => abort.abort()
	}, [ask, sessionId, spanId])
	const hide = () => {
		setTouched(true)
		setAsk(0)
		setState({ kind: 'idle' })
	}
	const reply = state.kind === 'done' ? state.reply : null
	const note = reply === null ? null : noteFor(reply)
	return (
		<section ref={section} tabIndex={-1} className="mt-4 outline-none" aria-live="polite">
			<h3 className="mb-1.5 text-xs font-semibold">Text</h3>
			{state.kind === 'idle' && (
				<>
					<button type="button" title="Reads the arguments and the result from the transcript on this computer. Nothing is stored." autoFocus={touched} className="rounded-md border px-2.5 py-1 hover:bg-muted" onClick={() => setAsk((n) => n + 1)}>
						Show text
					</button>
				</>
			)}
			{state.kind === 'loading' && <p className="text-muted-foreground">Reading the transcript…</p>}
			{reply !== null && note !== null && (
				<>
					<p role={reply.status === 'error' ? 'alert' : undefined} className="mb-2 text-muted-foreground">
						{note}
					</p>
					<button type="button" autoFocus className="rounded-md border px-2.5 py-1 hover:bg-muted" onClick={() => setAsk((n) => n + 1)}>
						Try again
					</button>
				</>
			)}
			{reply !== null && reply.status === 'ready' && (
				<>
					<Part title="Arguments" part={reply.input} missing="The transcript has no arguments for this call." />
					<Part title="Result" part={reply.output} missing="No result is in the transcript yet." />
					<button type="button" autoFocus className="mt-3 rounded-md border px-2.5 py-1 hover:bg-muted" onClick={hide}>
						Hide text
					</button>
				</>
			)}
		</section>
	)
}
