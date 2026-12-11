import type { ReactNode } from 'react'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import { Basis } from '@/shell/basis'
import { DrillDialog } from '@/shell/drawer'
import { modelLabel } from '@/shell/format'
import type { Unit } from '@/shell/filters'
import { ADDED_LABEL, addedBySource, skillUses, toolsByTime, type SubagentRow, type ThreadView } from './detail-model'
import { formatDuration, shortDateTime } from './list-model'
import { Amount, Block, Facts, IN_EXPLAIN, OUT_EXPLAIN, RowBar, tok } from './ui'

export interface SubagentDrillProps {
	readonly detail: SessionDetail
	readonly row: SubagentRow
	readonly view: ThreadView
	readonly unit: Unit
	readonly openRequest: (id: string) => void
	readonly openCall: (spanId: string) => void
	readonly onClose: () => void
}

/** One subagent on its own: what it cost, how it was called, and its tools, skills and context. From the session's answer. */
export function SubagentDrill({ detail: d, row, view, unit, openRequest, openCall, onClose }: SubagentDrillProps) {
	const tools = toolsByTime(d, null, row.id)
	const skills = skillUses(d, unit, null, row.id)
	const added = addedBySource(d, view.rows).slice(0, 5)
	const spawn = d.threads.find((t) => t.id === row.id)?.spawn ?? null
	const first = view.rows[0] === undefined ? null : d.requests.rows.id[view.rows[0]]!
	const line = (onClick: () => void, children: ReactNode) => (
		<button type="button" className="flex w-full items-baseline gap-2 rounded-sm py-0.5 text-left hover:bg-muted/60" onClick={onClick}>
			{children}
		</button>
	)
	return (
		<DrillDialog title={[row.type, row.model === null ? null : modelLabel(row.model), row.effort].filter(Boolean).join(' · ')} onClose={onClose}>
			<Facts
				rows={[
					[unit === 'usd' ? 'Cost' : 'Tokens', <Amount usd={row.usd} tokens={row.tokens} unit={unit} unpriced={row.unpriced} />],
					['Requests', view.requests.toLocaleString('en-US')],
					['Tool calls', row.tools.toLocaleString('en-US')],
					row.start !== null && row.end !== null && ['Time', `${formatDuration(row.ms)}, ${shortDateTime(row.start)} to ${shortDateTime(row.end)}`],
					view.rebuilds > 0 && ['Cache rebuilds', view.rebuilds.toLocaleString('en-US')],
					spawn?.inputTokens != null && [
						'Prompt in',
						<Basis kind="estimated" explain={IN_EXPLAIN}>
							{tok(spawn.inputTokens)}
						</Basis>,
					],
					spawn !== null && ['Report out', spawn.background ? <span className="text-muted-foreground">ran in the background</span> : <Basis kind="estimated" explain={OUT_EXPLAIN}>{tok(spawn.resultTokens)}</Basis>],
				]}
			/>
			{tools.length > 0 && (
				<Block title="Tools">
					<ul className="flex flex-col text-xs">
						{tools.slice(0, 8).map((t) => (
							<li key={t.cls}>
								{line(() => openCall(t.slowest[0]!.span), (
									<>
										<span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{t.cls}</span>
										<span className="tabular-nums">{formatDuration(t.ms)}</span>
										<span className="w-10 text-right text-muted-foreground tabular-nums">×{t.calls.toLocaleString('en-US')}</span>
									</>
								))}
							</li>
						))}
					</ul>
				</Block>
			)}
			{skills.length > 0 && (
				<Block title="Skills">
					<ul className="flex flex-col gap-0.5 text-xs">
						{skills.map((k) => (
							<li key={k.skill} className="flex items-baseline gap-2">
								<span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">/{k.skill}</span>
								<span className="text-muted-foreground tabular-nums">×{k.runs}</span>
								<Amount className="w-16 text-right" usd={k.usd} tokens={k.tokens} unit={unit} unpriced={k.unpriced} />
							</li>
						))}
					</ul>
				</Block>
			)}
			{added.length > 0 && (
				<Block title="What entered the context">
					<ul className="flex flex-col gap-1 text-xs">
						{added.map((a) => (
							<li key={a.kind} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_3.25rem] items-center gap-2">
								<span className="truncate">{ADDED_LABEL[a.kind]}</span>
								<RowBar share={a.tokens / added[0]!.tokens} />
								<span className="text-right tabular-nums">{tok(a.tokens)}</span>
							</li>
						))}
					</ul>
				</Block>
			)}
			{first !== null && <Block title="Requests">{line(() => openRequest(first), <span className="underline decoration-muted-foreground/50 underline-offset-2">Open its first request</span>)}</Block>}
		</DrillDialog>
	)
}
