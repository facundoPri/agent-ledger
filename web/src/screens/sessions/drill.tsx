import { useEffect, type ReactNode } from 'react'
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react'
import { ADDITION_KINDS } from '../../../../src/domain.ts'
import type { RequestDetail, SessionDetail, SpanDetail } from '../../../../src/engine/session-detail.ts'
import { STATUS } from '@/charts/palette'
import { Basis } from '@/shell/basis'
import { DrillDialog } from '@/shell/drawer'
import { formatTokens, formatUsd, modelLabel } from '@/shell/format'
import type { Unit } from '@/shell/filters'
import { CallText } from './call-text'
import { ADDED_LABEL, CAUSE_LABEL } from './detail-model'
import { formatDuration, shortDateTime } from './list-model'
import { answerOf, useSessionAnswer, type AnswerState } from './use-session'
import { Amount, Block, Facts, IN_EXPLAIN, Note, OUT_EXPLAIN, Pending, RowBar, Term, tok } from './ui'

function Linked({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a href={href} className="rounded-sm underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground">
			{children}
		</a>
	)
}

function stateNote(state: AnswerState<unknown>, what: string): ReactNode | null {
	if (state.kind === 'loading') return <Pending height={220} label={`Loading the ${what}`} />
	if (state.kind === 'not_found') return <Note>This {what} is not in the data any more.</Note>
	if (state.kind === 'error') return <Note role="alert">Could not read the {what} ({state.errorName}).</Note>
	return null
}

export interface RequestDrillProps {
	readonly state: AnswerState<RequestDetail>
	readonly unit: Unit
	readonly hrefRequest: (id: string) => string
	readonly hrefCall: (spanId: string) => string
	readonly onClose: () => void
}

export function RequestDrill({ state, unit, hrefRequest, hrefCall, onClose }: RequestDrillProps) {
	const r = state.kind === 'ready' ? state.answer : null
	useEffect(() => {
		if (r === null) return
		const onKey = (e: KeyboardEvent) => {
			// Cmd or Alt with an arrow is the browser's Back or Forward; a handler that took the key keeps it.
			if (e.metaKey || e.altKey || e.ctrlKey || e.shiftKey || e.defaultPrevented) return
			const to = e.key === 'ArrowLeft' ? r.prev : e.key === 'ArrowRight' ? r.next : null
			if (to !== null && !(e.target instanceof HTMLSelectElement)) window.location.replace(hrefRequest(to))
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [r, hrefRequest])
	const title = r === null ? 'Request' : `${r.threadLabel} · ${r.at === null ? 'request' : shortDateTime(r.at)}`
	return (
		<DrillDialog title={title} onClose={onClose}>
			{r === null ? stateNote(state, 'request') : <RequestBody r={r} unit={unit} hrefRequest={hrefRequest} hrefCall={hrefCall} />}
		</DrillDialog>
	)
}

function RequestBody({ r, unit, hrefRequest, hrefCall }: { r: RequestDetail; unit: Unit; hrefRequest: (id: string) => string; hrefCall: (spanId: string) => string }) {
	const t = r.tokens
	const write = t.cacheWrite5m + t.cacheWrite1h
	const total = t.uncached + t.cacheRead + write + t.output
	const added = ADDITION_KINDS.map((kind) => ({ kind, tokens: r.added[kind] })).filter((a) => a.tokens > 0).sort((a, b) => b.tokens - a.tokens)
	const b = r.break
	const names = new Map(r.additions.filter((a) => a.toolUseId !== null && a.name !== null).map((a) => [a.toolUseId!, a.name!]))
	const nav = (to: string | null, label: ReactNode, aria: string) =>
		to === null ? (
			<span className="inline-flex items-center gap-0.5 text-muted-foreground/50">{label}</span>
		) : (
			<a href={hrefRequest(to)} aria-label={aria} onClick={(e) => (e.preventDefault(), window.location.replace(hrefRequest(to)))} className="inline-flex items-center gap-0.5 rounded-sm hover:underline">
				{label}
			</a>
		)
	return (
		<>
			<div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
				{nav(r.prev, <><ChevronLeftIcon className="size-3.5" aria-hidden />previous</>, 'Previous request')}
				{nav(r.next, <>next<ChevronRightIcon className="size-3.5" aria-hidden /></>, 'Next request')}
				<span className="ml-auto inline-flex gap-3">
					{nav(r.prevRebuild, <><span style={{ color: STATUS.warn }}>▼</span> previous rebuild</>, 'Previous rebuild')}
					{nav(r.nextRebuild, <>next rebuild <span style={{ color: STATUS.warn }}>▼</span></>, 'Next rebuild')}
				</span>
			</div>
			<div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
				<span className="text-lg font-semibold tabular-nums">
					<Amount usd={r.usd} tokens={total} unit={unit} />
				</span>
				<span className="text-xs text-muted-foreground">
					{modelLabel(r.model)} · {r.effort}
				</span>
			</div>
			<p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
				{[r.gapMs !== null && `${formatDuration(r.gapMs)} after the previous`, r.cacheReadShare !== null && `${Math.round(r.cacheReadShare * 100)}% read from cache`].filter(Boolean).join(' · ')}
			</p>
			<Block title="In and out">
				<TokenKinds r={r} unit={unit} />
				<p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
					Prompt {tok(r.prompt)}
					{r.prevPrompt !== null && r.prevPrompt !== r.prompt && ` · ${r.prompt > r.prevPrompt ? '+' : '−'}${tok(Math.abs(r.prompt - r.prevPrompt))} since the previous`}
					{r.compaction && ' · compacted here'}
				</p>
			</Block>
			{b !== null && b.cause !== 'compaction' && (
				<section className="mt-4 rounded-md border px-3 py-2.5" style={{ borderColor: STATUS.warn }}>
					<h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold">
						<span style={{ color: STATUS.warn }}>▼</span> Cache rebuild · {CAUSE_LABEL[b.cause] ?? b.cause}
					</h3>
					<Facts
						rows={[
							['Prefix', b.kind === 'full' ? 'whole prefix lost' : 'part of the prefix lost'],
							['Dropped from cache', `${tok(b.lossTokens)}${b.cause === 'ttl_expiry' && b.gapMs !== null ? ` after ${formatDuration(b.gapMs)} idle` : ''}`],
							['Written again', tok(b.rewriteTokens)],
							b.wasteUsd !== null && unit === 'usd' && [
								'Lost',
								<Basis kind="estimated" explain="The cache write paid again for the dropped prefix, over what reading it would have cost.">
									{formatUsd(b.wasteUsd)}
								</Basis>,
							],
							['Confidence', b.confidence],
						]}
					/>
				</section>
			)}
			{added.length > 0 && (
				<Block
					title={
						<span className="flex items-baseline gap-2">
							New since the previous request
							<Basis kind="estimated" explain="Split by characters per source, scaled to how much the prompt grew.">
								estimated split
							</Basis>
						</span>
					}
				>
					<ul className="flex flex-col gap-1">
						{added.map((a) => (
							<li key={a.kind} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_3.5rem] items-center gap-2">
								<span className="truncate">{ADDED_LABEL[a.kind]}</span>
								<RowBar share={a.tokens / added[0]!.tokens} />
								<span className="text-right tabular-nums">{tok(a.tokens)}</span>
							</li>
						))}
					</ul>
				</Block>
			)}
			{(r.readFirst.length > 0 || r.called.length > 0) && (
				<Block title="Tool calls">
					<Facts
						rows={[
							r.readFirst.length > 0 && ['Results read first', <CallLinks ids={r.readFirst} names={names} hrefCall={hrefCall} />],
							r.called.length > 0 && ['Asked for', <CallLinks ids={r.called} names={names} hrefCall={hrefCall} />],
						]}
					/>
				</Block>
			)}
		</>
	)
}

/** What each token kind of the request was and cost: the chosen unit on screen, the other one in a short tooltip. */
const KINDS = [
	{ key: 'uncached', label: 'Uncached input', explain: 'Prompt sent at the input price, not cached.' },
	{ key: 'cacheRead', label: 'Cache read', explain: 'Prompt read from the cache, the cheapest input.' },
	{ key: 'cacheWrite', label: 'Cache write', explain: 'Prompt written to the cache for the next requests.' },
	{ key: 'output', label: 'Output', explain: 'What the model wrote, thinking included.' },
] as const

/** Under a cent reads "<$0.01", never "$0.00": the kind did cost something. */
const usdText = (v: number) => (v > 0 && v < 0.01 ? '<$0.01' : formatUsd(v))

function TokenKinds({ r, unit }: { r: RequestDetail; unit: Unit }) {
	const t = r.tokens
	const tokens = { uncached: t.uncached, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite5m + t.cacheWrite1h, output: t.output }
	const usd = r.usdByKind
	// Without a price the dollars fall back to tokens, as Amount does, so the rows never mix units.
	const inUsd = unit === 'usd' && usd !== null
	const value = (k: keyof typeof tokens) => (inUsd ? usd[k] : tokens[k])
	const max = Math.max(...KINDS.map((k) => value(k.key)), 1e-9)
	return (
		<ul className="flex flex-col gap-1">
			{KINDS.map((k) => (
				<li key={k.key} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_4.5rem] items-center gap-2">
					{/* The label's tooltip carries the other unit, so it opens on focus and tap like every tooltip of the panel. */}
					<span className="min-w-0 justify-self-start truncate">
						<Term explain={usd === null ? k.explain : `${k.explain} ${inUsd ? formatTokens(tokens[k.key]) : usdText(usd[k.key])}.`}>{k.label}</Term>
					</span>
					<RowBar share={value(k.key) / max} />
					<span data-kind-value={k.key} className="text-right tabular-nums">
						{inUsd ? usdText(usd[k.key]) : tok(tokens[k.key])}
					</span>
				</li>
			))}
		</ul>
	)
}

function CallLinks({ ids, names, hrefCall }: { ids: readonly string[]; names: ReadonlyMap<string, string>; hrefCall: (spanId: string) => string }) {
	const shown = ids.slice(0, 12)
	return (
		<span className="flex flex-wrap gap-x-2 gap-y-0.5">
			{shown.map((id, i) => (
				<Linked key={id} href={hrefCall(id)}>
					{names.get(id) ?? `call ${i + 1}`}
				</Linked>
			))}
			{ids.length > shown.length && <span className="text-muted-foreground">+{ids.length - shown.length}</span>}
		</span>
	)
}

export interface CallDrillProps {
	readonly state: AnswerState<SpanDetail>
	readonly unit: Unit
	/** `null` outside the session: the requests are then named, not linked, so the footer is the one way out. */
	readonly hrefRequest: ((id: string) => string) | null
	readonly onClose: () => void
	readonly footer?: ReactNode
}

export function CallDrill({ state, unit, hrefRequest, onClose, footer }: CallDrillProps) {
	const request = (id: string | null, label: ReactNode) => (id === null ? '–' : hrefRequest === null ? label : <Linked href={hrefRequest(id)}>{label}</Linked>)
	const c = state.kind === 'ready' ? state.answer : null
	const shape = c === null ? null : c.shape !== null && c.shape !== c.cls ? c.shape : null
	const title = c === null ? 'Tool call' : (c.mcpTool ?? c.cls)
	return (
		<DrillDialog title={title} onClose={onClose} footer={footer}>
			{c === null ? (
				stateNote(state, 'tool call')
			) : (
				<>
					{shape !== null && <p className="mb-3 rounded-md bg-muted px-2.5 py-1.5 font-mono text-[11.5px] break-words">{shape}</p>}
					<CallLead c={c} unit={unit} />
					<Facts
						rows={[
							c.tool !== title && ['Tool', c.tool],
							['Thread', c.threadLabel],
							['Started', shortDateTime(c.start)],
							c.permissionWaitMs !== null && ['Waited for permission', `${formatDuration(c.permissionWaitMs)}${c.permissionSource === null ? '' : ` · ${c.permissionSource}`}`],
							c.failed && ['Failed', 'yes'],
							c.background && ['Background', 'yes'],
							c.chained && ['Chained', 'yes, in one command line'],
							c.subagentType !== null && ['Subagent', [c.subagentType, c.subagentModel].filter(Boolean).join(' · ')],
						]}
					/>
					<Block title={<Basis kind="estimated" explain="Tokens from characters; dollars at each request's prices.">What it cost</Basis>}>
						<Facts
							rows={[
								['Arguments', c.inputTokens === null ? 'unknown' : <CostLine usd={c.inputUsd} tokens={c.inputTokens} unit={unit} note="written by the model" explain={IN_EXPLAIN} />],
								[
									'Result',
									c.firstReadBy === null ? (
										<span className="text-muted-foreground">{unit === 'tokens' ? `${tok(c.resultTokens)} tok, ` : ''}not read by a later request</span>
									) : (
										<CostLine usd={c.resultUsd} tokens={c.resultTokens} unit={unit} note="read into the context" explain={OUT_EXPLAIN} />
									),
								],
								c.carriedBy > 0 && [
									'Carried',
									<CostLine usd={c.carryUsd} tokens={c.carryTokens} unit={unit} note={`read again from cache by ${c.carriedBy.toLocaleString('en-US')} later request${c.carriedBy === 1 ? '' : 's'}`} explain="The result read again from cache in every later request of the thread, until a compaction drops it." />,
								],
							]}
						/>
					</Block>
					{c.spawned !== null && (
						<Block title={c.spawned.threads === 1 ? 'Thread it started' : `${c.spawned.threads} threads it started`}>
							<Facts
								rows={[
									['Requests', c.spawned.requests.toLocaleString('en-US')],
									[unit === 'usd' ? 'Cost' : 'Tokens', <Amount usd={c.spawned.usd} tokens={c.spawned.uncached + c.spawned.cacheRead + c.spawned.cacheWrite + c.spawned.output} unit={unit} unpriced={c.spawned.unpriced} />],
									hrefRequest !== null && c.spawned.firstRequest !== null && ['Open', request(c.spawned.firstRequest, 'its first request')],
								]}
							/>
						</Block>
					)}
					{hrefRequest !== null && (
						<Block title="In the thread">
							<Facts
								rows={[
									['Asked for by', request(c.calledBy, 'Open that request')],
									['First read by', request(c.firstReadBy, 'Open that request')],
								]}
							/>
						</Block>
					)}
					<CallText key={c.id} sessionId={c.sessionId} spanId={c.id} />
				</>
			)}
		</DrillDialog>
	)
}

/** The call's two headline figures: how long it ran and what it cost in the chosen unit, arguments, result and carry together. */
function CallLead({ c, unit }: { c: SpanDetail; unit: Unit }) {
	const { tokens, usd } = callCost(c)
	return (
		<div className="mb-3 flex flex-wrap items-baseline gap-x-5 gap-y-1">
			<span>
				<span className="text-[22px] leading-tight font-semibold tabular-nums">{c.ms === null ? '–' : formatDuration(c.ms)}</span> <span className="text-xs text-muted-foreground">{c.ms === null ? 'no end recorded' : 'took'}</span>
			</span>
			<span>
				<span className="text-[22px] leading-tight font-semibold">
					{unit === 'usd' && usd !== null && usd < 0.005 ? '' : '~'}
					<CostAmount usd={usd} tokens={tokens} unit={unit} />
				</span>{' '}
				<span className="text-xs text-muted-foreground">in context</span>
			</span>
			{c.spawned !== null && (
				<span>
					<span className="text-[22px] leading-tight font-semibold">
						<Amount usd={c.spawned.usd} tokens={c.spawned.uncached + c.spawned.cacheRead + c.spawned.cacheWrite + c.spawned.output} unit={unit} unpriced={c.spawned.unpriced} />
					</span>{' '}
					<span className="text-xs text-muted-foreground">{c.spawned.threads === 1 ? 'its thread' : 'its threads'}</span>
				</span>
			)}
		</div>
	)
}

/** The parts of a call's cost that exist: its arguments when their length is known, its result once read, its carry. No dollars when any part lacks a price, so a partial sum never reads as the whole. */
export function callCost(c: SpanDetail): { tokens: number; usd: number | null } {
	const parts = [c.inputTokens === null ? null : { tokens: c.inputTokens, usd: c.inputUsd }, c.firstReadBy === null ? null : { tokens: c.resultTokens, usd: c.resultUsd }, c.carriedBy > 0 ? { tokens: c.carryTokens, usd: c.carryUsd } : null].filter((p) => p !== null)
	const tokens = parts.reduce((s, p) => s + p.tokens, 0)
	const usd = parts.some((p) => p.usd === null && p.tokens > 0) ? null : parts.reduce((s, p) => s + (p.usd ?? 0), 0)
	return { tokens, usd }
}

/** Dollars or tokens, with "<$0.01" for a cost that rounds to zero. */
function CostAmount({ usd, tokens, unit }: { usd: number | null; tokens: number; unit: Unit }) {
	return unit === 'usd' && usd !== null && usd > 0 && usd < 0.005 ? '<$0.01' : <Amount usd={usd} tokens={tokens} unit={unit} />
}

/** One cost of the call in the chosen unit, with what it is after it. */
function CostLine({ usd, tokens, unit, note, explain }: { usd: number | null; tokens: number; unit: Unit; note: string; explain: string }) {
	return (
		<span>
			<Basis kind="term" explain={explain}>
				<CostAmount usd={usd} tokens={tokens} unit={unit} />
			</Basis>{' '}
			<span className="text-muted-foreground">{note}</span>
		</span>
	)
}

/** A merged timeline mark: how many calls, their total time, and the slowest with its shape, which opens its own drill-down. */
export function GroupDrill({ detail: d, mark, hrefCall, onClose }: { detail: SessionDetail; mark: number; hrefCall: (spanId: string) => string; onClose: () => void }) {
	const s = d.spans.rows
	const cls = d.spans.dims.cls[s.cls[mark]!] ?? 'tool'
	const slowest = answerOf(useSessionAnswer({ id: d.id, span: s.slowest[mark]! }), 'span')
	const shape = slowest.kind === 'ready' && slowest.answer.shape !== null && slowest.answer.shape !== slowest.answer.cls ? slowest.answer.shape : null
	return (
		<DrillDialog title={`${cls} ×${s.n[mark]}`} onClose={onClose}>
			<Facts
				rows={[
					['Calls', s.n[mark]!.toLocaleString('en-US')],
					['Total time', formatDuration(s.ms[mark]!)],
					['From', `${shortDateTime(s.start[mark]!)} to ${shortDateTime(s.end[mark]!)}`],
					s.errors[mark]! > 0 && ['Failed', s.errors[mark]!.toLocaleString('en-US')],
					['Thread', d.threads.find((t) => t.id === d.spans.dims.thread[s.thread[mark]!])?.label ?? '–'],
				]}
			/>
			<Block title="Slowest">
				{shape !== null && <p className="mb-2 rounded-md bg-muted px-2.5 py-1.5 font-mono text-[11.5px] break-words">{shape}</p>}
				<Linked href={hrefCall(s.slowest[mark]!)}>{formatDuration(s.slowestMs[mark]!)}, open the call</Linked>
			</Block>
		</DrillDialog>
	)
}
