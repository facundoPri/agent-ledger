import { useMemo, type ReactNode } from 'react'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import { Basis } from '@/shell/basis'
import { DrillDialog } from '@/shell/drawer'
import { formatTokens, modelLabel } from '@/shell/format'
import type { Unit } from '@/shell/filters'
import { ADDED_LABEL, addedBySource, addedValue, skillUses, subagentRows, threadViews, toolsByTime } from './detail-model'
import { dateSpan, formatDuration } from './list-model'
import { AddedAmount, Amount, Block, CARRY_EXPLAIN, Facts, IN_EXPLAIN, Note, OUT_EXPLAIN, RowBar, tok } from './ui'

export interface SubagentDrillProps {
	readonly detail: SessionDetail
	readonly thread: string
	readonly unit: Unit
	readonly hrefRequest: (id: string) => string
	readonly hrefCall: (spanId: string) => string
	readonly onClose: () => void
}

const Line = ({ href, children }: { href: string; children: ReactNode }) => (
	<a href={href} className="flex w-full items-baseline gap-2 rounded-sm py-0.5 hover:bg-muted/60">
		{children}
	</a>
)

/** One subagent on its own: what it cost, how it was called, and its tools, skills and context. From the session's answer. */
export function SubagentDrill({ detail: d, thread, unit, hrefRequest, hrefCall, onClose }: SubagentDrillProps) {
	const view = useMemo(() => threadViews(d).find((v) => v.id === thread) ?? null, [d, thread])
	const row = useMemo(() => (view === null ? null : (subagentRows(d, [view], unit)[0] ?? null)), [d, view, unit])
	if (view === null || row === null)
		return (
			<DrillDialog title="Subagent" onClose={onClose}>
				<Note>This subagent is not in the session any more.</Note>
			</DrillDialog>
		)
	const tools = toolsByTime(d, null, thread)
	const skills = skillUses(d, null, thread)
	const added = addedBySource(d, view.rows, unit).slice(0, 5)
	const spawn = d.threads.find((t) => t.id === thread)?.spawn ?? null
	const first = view.rows[0] === undefined ? null : d.requests.rows.id[view.rows[0]]!
	return (
		<DrillDialog title={[row.type, row.model === null ? null : modelLabel(row.model), row.effort].filter(Boolean).join(' · ')} onClose={onClose}>
			<Facts
				rows={[
					[unit === 'usd' ? 'Cost' : 'Tokens', <Amount usd={row.usd} tokens={row.tokens} unit={unit} unpriced={row.unpriced} />],
					[
						'Requests',
						first === null ? (
							view.requests.toLocaleString('en-US')
						) : (
							<a href={hrefRequest(first)} className="underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground">
								{view.requests.toLocaleString('en-US')}, open the first
							</a>
						),
					],
					['Tool calls', row.tools.toLocaleString('en-US')],
					row.start !== null && row.end !== null && ['Time', `${formatDuration(row.ms)}, ${dateSpan(row.start, row.end)}`],
					view.rebuilds > 0 && ['Cache rebuilds', view.rebuilds.toLocaleString('en-US')],
					spawn?.inputTokens != null && [
						'Prompt in',
						<Basis kind="estimated" explain={IN_EXPLAIN}>
							{formatTokens(spawn.inputTokens)}
						</Basis>,
					],
					spawn !== null && [
						'Report out',
						spawn.background ? (
							<span className="text-muted-foreground">ran in the background</span>
						) : (
							<Basis kind="estimated" explain={OUT_EXPLAIN}>
								{formatTokens(spawn.resultTokens)}
							</Basis>
						),
					],
				]}
			/>
			{tools.length > 0 && (
				<Block title="Tools">
					<ul className="flex flex-col text-xs">
						{tools.slice(0, 8).map((t) => (
							<li key={t.cls}>
								<Line href={hrefCall(t.slowest[0]!.span)}>
									<span className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={t.cls}>{t.cls}</span>
									<span className="tabular-nums">{formatDuration(t.ms)}</span>
									<span className="w-10 text-right text-muted-foreground tabular-nums">×{t.calls.toLocaleString('en-US')}</span>
								</Line>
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
								<span className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={`/${k.skill}`}>/{k.skill}</span>
								<span className="text-muted-foreground tabular-nums">
									×{k.runs}, {k.requests.toLocaleString('en-US')} req
								</span>
							</li>
						))}
					</ul>
				</Block>
			)}
			{added.length > 0 && (
				<Block title={<>What entered the context <Basis kind="estimated" explain={unit === 'usd' ? CARRY_EXPLAIN : 'Split by characters per source.'}><span className="font-normal text-muted-foreground">{unit === 'usd' ? 'carry' : 'split'}</span></Basis></>}>
					<ul className="flex flex-col gap-1 text-xs">
						{added.map((a) => (
							<li key={a.kind} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_4rem] items-center gap-2">
								<span className="truncate">{ADDED_LABEL[a.kind]}</span>
								<RowBar share={addedValue(a, unit) / Math.max(1e-9, addedValue(added[0]!, unit))} />
								<AddedAmount source={a} unit={unit} />
							</li>
						))}
					</ul>
				</Block>
			)}
		</DrillDialog>
	)
}
