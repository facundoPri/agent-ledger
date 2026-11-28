import { useMemo } from 'react'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import { Legend, TipRow, type Series } from '@/charts/base'
import { PackedLanes, type Lane, type LaneMarker, type LaneSpan } from '@/charts/packed-lanes'
import { STATUS, TIME_KIND, type ModelPalette } from '@/charts/palette'
import { Basis } from '@/shell/basis'
import { modelLookup, modelSwitches, type SubagentRow, type ThreadView } from './detail-model'
import { clock, formatDuration } from './list-model'
import { Amount } from './ui'
import type { Unit } from '@/shell/filters'

export interface TimelineProps {
	readonly detail: SessionDetail
	readonly views: readonly ThreadView[]
	readonly subagents: readonly SubagentRow[]
	readonly palette: ModelPalette
	readonly unit: Unit
	readonly onCall: (spanId: string) => void
	readonly onGroup: (mark: number) => void
}

/** Lanes for Model, Tools, Skills, You and Subagents, every subagent drawn, idle gaps folded. */
export function Timeline({ detail: d, views, subagents, palette, unit, onCall, onGroup }: TimelineProps) {
	const { lanes, markers, models, anyTool, anyFailed, anyYou } = useMemo(() => {
		const roots = new Set(views.filter((v) => v.role !== 'subagent').map((v) => v.id))
		const lookups = new Map(views.map((v) => [v.id, modelLookup(d, v.rows)]))
		const a = d.activity.rows
		const model: LaneSpan[] = []
		const you: LaneSpan[] = []
		const seen = new Set<string>()
		for (let i = 0; i < a.thread.length; i += 1) {
			const thread = d.activity.dims.thread[a.thread[i]!]!
			if (!roots.has(thread)) continue
			const start = a.start[i]!
			const durMs = a.end[i]! - start
			if (a.state[i] === 'wait') {
				you.push({ id: `w${i}`, start, durMs, color: TIME_KIND.wait.color, tip: <TipRow label="Waiting on you" value={`${clock(start)} · ${formatDuration(durMs)}`} /> })
				continue
			}
			const m = lookups.get(thread)?.(start) ?? null
			if (m !== null) seen.add(m)
			model.push({ id: `m${i}`, start, durMs, color: m === null ? 'var(--chart-ring)' : palette.color(m), ring: m === null ? false : palette.ring(m), tip: <TipRow label={m ?? 'model'} value={`${clock(start)} · ${formatDuration(a.ms[i]!)}`} /> })
		}
		const s = d.spans.rows
		const tools: LaneSpan[] = []
		for (let i = 0; i < s.cls.length; i += 1) {
			if (!roots.has(d.spans.dims.thread[s.thread[i]!]!)) continue
			const cls = d.spans.dims.cls[s.cls[i]!]!
			const n = s.n[i]!
			const failed = s.errors[i]! > 0
			tools.push({
				id: `t${i}`,
				start: s.start[i]!,
				durMs: s.end[i]! - s.start[i]!,
				color: failed ? STATUS.crit : TIME_KIND.tool.color,
				tip: <TipRow label={n > 1 ? `${cls} ×${n}` : cls} value={`${clock(s.start[i]!)} · ${formatDuration(s.ms[i]!)}${failed ? ' · failed' : ''}`} />,
				onOpen: n === 1 ? () => onCall(s.slowest[i]!) : () => onGroup(i),
			})
		}
		const k = d.skills.rows
		const skills: LaneSpan[] = []
		for (let i = 0; i < k.skill.length; i += 1) {
			if (!roots.has(d.skills.dims.thread[k.thread[i]!]!)) continue
			const name = d.skills.dims.skill[k.skill[i]!]!
			skills.push({ id: `k${i}`, start: k.start[i]!, durMs: Math.max(1, k.end[i]! - k.start[i]!), color: 'var(--chart-ink-2)', outline: true, tip: <TipRow label={`/${name}`} value={`${k.requests[i]} req · ${formatDuration(k.end[i]! - k.start[i]!)}`} /> })
		}
		const subs: LaneSpan[] = subagents
			.filter((r) => r.start !== null && r.end !== null)
			.map((r) => {
				if (r.model !== null) seen.add(r.model)
				return {
					id: `s${r.id}`,
					start: r.start!,
					durMs: Math.max(1, r.end! - r.start!),
					color: r.model === null ? 'var(--chart-ring)' : palette.color(r.model),
					ring: r.model === null ? false : palette.ring(r.model),
					tip: (
						<>
							<TipRow label={r.type} value={formatDuration(r.ms)} />
							<TipRow label={[r.model, r.effort].filter(Boolean).join(' · ')} value={<Amount usd={r.usd} tokens={r.tokens} unit={unit} />} />
						</>
					),
				}
			})
		const lanes: Lane[] = [
			{ key: 'model', label: 'Model', spans: model },
			{ key: 'tools', label: 'Tools', spans: tools },
			...(skills.length > 0 ? [{ key: 'skills', label: 'Skills', spans: skills }] : []),
			...(you.length > 0 ? [{ key: 'you', label: 'You', spans: you }] : []),
			...(subs.length > 0 ? [{ key: 'subagents', label: 'Subagents', spans: subs, rows: subs.length }] : []),
		]
		const main = views.find((v) => v.role !== 'subagent')
		const markers: LaneMarker[] = (main === undefined ? [] : modelSwitches(d, main.rows))
			.filter((m) => d.requests.rows.at[m.row] !== null)
			.map((m) => ({ at: d.requests.rows.at[m.row]!, tip: <TipRow label="Model" value={`${m.from} → ${m.to}`} /> }))
		return { lanes, markers, models: [...seen], anyTool: tools.some((t) => t.color !== STATUS.crit), anyFailed: tools.some((t) => t.color === STATUS.crit), anyYou: you.length > 0 }
	}, [d, views, subagents, palette, unit, onCall, onGroup])
	const legend: Series[] = [
		...palette.order(models).map((m) => ({ key: m, label: m, color: palette.color(m), ring: palette.ring(m) })),
		...(anyTool ? [{ key: 'tool', label: 'tool call', color: TIME_KIND.tool.color }] : []),
		...(anyFailed ? [{ key: 'failed', label: 'failed tool call', color: STATUS.crit }] : []),
		...(anyYou ? [{ key: 'you', label: 'waiting on you', color: TIME_KIND.wait.color }] : []),
	]
	const sampled = d.spans.marks < d.spans.toolCalls || d.requests.merged
	return (
		<div className="flex flex-col gap-1.5">
			<PackedLanes lanes={lanes} markers={markers} label="Session timeline" />
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Legend items={legend} />
				{sampled && (
					<Basis
						kind="sample"
						explain={`Drawing ${d.spans.marks.toLocaleString('en-US')} of ${d.spans.toolCalls.toLocaleString('en-US')} tool calls${d.requests.merged ? ` and ${d.requests.rows.id.length.toLocaleString('en-US')} of ${d.requests.total.toLocaleString('en-US')} requests` : ''}; small neighbours merged. Every call is counted.`}
					>
						≈ sample
					</Basis>
				)}
			</div>
		</div>
	)
}
