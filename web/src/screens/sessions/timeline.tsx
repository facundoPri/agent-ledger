import { useMemo } from 'react'
import { modelLabel } from '@/shell/format'
import type { SessionDetail } from '../../../../src/engine/session-detail.ts'
import { Legend, TipRow, type Series } from '@/charts/base'
import { clipLanes, foldGaps, PackedLanes, type Lane, type LaneMarker, type LaneSpan } from '@/charts/packed-lanes'
import { STATUS, TIME_KIND, type ModelPalette } from '@/charts/palette'
import { Basis } from '@/shell/basis'
import { busyStretches, CAUSE_LABEL, modelLookup, modelSwitches, timelineMarks, type SubagentRow, type ThreadView } from './detail-model'
import { clock, formatDuration } from './list-model'
import { stretchLabel, type Stretch } from './stretch'
import { MarkLegend, SESSION_MARK, type SessionMark } from './marks'
import { Amount, tok } from './ui'
import type { Unit } from '@/shell/filters'

/** Idle past this folds on the axis (as in Context and cache, a gap past the cache TTL is worth showing). */
const FOLD_OVER_MS = 3 * 60_000

export interface TimelineProps {
	readonly detail: SessionDetail
	readonly views: readonly ThreadView[]
	readonly subagents: readonly SubagentRow[]
	readonly palette: ModelPalette
	readonly unit: Unit
	readonly onCall: (spanId: string) => void
	readonly onRequest: (requestId: string) => void
	readonly onGroup: (mark: number) => void
	readonly stretch: Stretch | null
	readonly onStretch: (stretch: Stretch | null) => void
}

/** Lanes for Model, Tools, Skills, You and Subagents, every subagent drawn, idle gaps folded. */
export function Timeline({ detail: d, views, subagents, palette, unit, onCall, onRequest, onGroup, stretch, onStretch }: TimelineProps) {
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
			model.push({ id: `m${i}`, start, durMs, color: m === null ? 'var(--chart-ring)' : palette.color(m), ring: m === null ? false : palette.ring(m), tip: <TipRow label={m === null ? 'model' : modelLabel(m)} value={`${clock(start)} · ${formatDuration(a.ms[i]!)}`} /> })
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
		// One bar per stretch a subagent worked, not one from its first to its last activity: a bar across days of idle
		// would keep the axis from folding those days.
		const stretches = busyStretches(d, FOLD_OVER_MS)
		const subs: LaneSpan[] = subagents
			.filter((r) => r.start !== null && r.end !== null)
			.flatMap((r) => {
				if (r.model !== null) seen.add(r.model)
				const tip = (
					<>
						<TipRow label={r.type} value={formatDuration(r.ms)} />
						<TipRow label={[r.model === null ? null : modelLabel(r.model), r.effort].filter(Boolean).join(' · ')} value={<Amount usd={r.usd} tokens={r.tokens} unit={unit} />} />
					</>
				)
				return (stretches.get(r.id) ?? [{ start: r.start!, end: r.end! }]).map((s, k) => ({
					id: `s${r.id}:${k}`,
					start: s.start,
					durMs: Math.max(1, s.end - s.start),
					color: r.model === null ? 'var(--chart-ring)' : palette.color(r.model),
					ring: r.model === null ? false : palette.ring(r.model),
					tip,
				}))
			})
		const lanes: Lane[] = [
			{ key: 'model', label: 'Model', spans: model },
			{ key: 'tools', label: 'Tools', spans: tools },
			...(skills.length > 0 ? [{ key: 'skills', label: 'Skills', spans: skills }] : []),
			...(you.length > 0 ? [{ key: 'you', label: 'You', spans: you }] : []),
			...(subs.length > 0 ? [{ key: 'subagents', label: 'Subagents', spans: subs, rows: subagents.length }] : []),
		]
		const r = d.requests.rows
		const main = views.find((v) => v.role !== 'subagent')
		const switches = new Map((main === undefined ? [] : modelSwitches(d, main.rows)).map((m) => [m.row, m]))
		const markers = timelineMarks(d, views).map(({ kind, at, row }): LaneMarker & { kind: SessionMark } => {
			const base = { kind, at, shape: SESSION_MARK[kind].shape, color: SESSION_MARK[kind].color }
			if (kind === 'model') return { ...base, tip: <TipRow label="Model" value={`${switches.get(row)?.from} → ${switches.get(row)?.to}`} /> }
			const what = kind === 'compaction' ? (d.totals.breakAnalysis ? 'Compaction' : 'Context reset') : 'Cache rebuild'
			const label = `${what} at ${clock(at)}, open the request`
			// A merged row has no id for its compacted request: its first request opens, and the tip says the row holds more.
			if (kind === 'compaction') return { ...base, label, tip: <TipRow label={what} value={r.n[row]! > 1 ? `in ${r.n[row]} requests from ${clock(at)}` : clock(at)} />, onOpen: () => onRequest(r.id[row]!) }
			const cause = d.requests.dims.cause[r.breakCause[row]!]!
			return {
				...base,
				label,
				tip: (
					<>
						<TipRow color={STATUS.warn} label="Cache rebuild" value={CAUSE_LABEL[cause] ?? cause} />
						{r.lostTokens[row] !== null && <TipRow label="Dropped" value={tok(r.lostTokens[row]!)} />}
					</>
				),
				onOpen: () => onRequest(r.breakId[row] ?? r.id[row]!),
			}
		})
		return { lanes, markers, models: [...seen], anyTool: tools.some((t) => t.color !== STATUS.crit), anyFailed: tools.some((t) => t.color === STATUS.crit), anyYou: you.length > 0 }
	}, [d, views, subagents, palette, unit, onCall, onRequest, onGroup])
	const marks = new Set((stretch === null ? markers : markers.filter((m) => m.at >= stretch.start && m.at <= stretch.end)).map((m) => m.kind))
	const folded = useMemo(() => foldGaps(clipLanes(lanes, stretch).flatMap((l) => l.spans), FOLD_OVER_MS).segs.length > 1, [lanes, stretch])
	const legend: Series[] = [
		...palette.order(models).map((m) => ({ key: m, label: modelLabel(m), color: palette.color(m), ring: palette.ring(m) })),
		...(anyTool ? [{ key: 'tool', label: 'tool call', color: TIME_KIND.tool.color }] : []),
		...(anyFailed ? [{ key: 'failed', label: 'failed tool call', color: STATUS.crit }] : []),
		...(anyYou ? [{ key: 'you', label: 'waiting on you', color: TIME_KIND.wait.color }] : []),
	]
	const sampled = d.spans.marks < d.spans.toolCalls || d.requests.merged
	return (
		<div className="flex flex-col gap-1.5">
			{stretch !== null && (
				<div className="flex items-center text-xs tabular-nums">
					<span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-px text-muted-foreground">
						{stretchLabel(stretch)} ·
						<button type="button" className="rounded-sm underline hover:text-foreground" onClick={() => onStretch(null)}>
							Reset
						</button>
					</span>
				</div>
			)}
			<PackedLanes lanes={lanes} markers={markers} foldOverMs={FOLD_OVER_MS} label="Session timeline" view={stretch} onSelect={onStretch} />
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Legend items={legend} />
				<MarkLegend marks={marks} labels={d.totals.breakAnalysis ? {} : { compaction: 'context reset' }} fold={folded ? { label: 'idle folded out', explain: `Stretches with nothing running for over ${FOLD_OVER_MS / 60_000} minutes are cut out of the axis.` } : undefined} />
				{sampled && (
					<Basis
						kind="sample"
						explain={`Drawing ${d.spans.marks.toLocaleString('en-US')} of ${d.spans.toolCalls.toLocaleString('en-US')} tool calls${d.requests.merged ? ` and ${d.requests.rows.id.length.toLocaleString('en-US')} of ${d.requests.total.toLocaleString('en-US')} requests` : ''}; small neighbours merged. Every call is counted.`}
					>
						{d.spans.marks < d.spans.toolCalls ? `≈ ${d.spans.marks.toLocaleString('en-US')} of ${d.spans.toolCalls.toLocaleString('en-US')} calls drawn` : `≈ ${d.requests.rows.id.length.toLocaleString('en-US')} of ${d.requests.total.toLocaleString('en-US')} requests drawn`}
					</Basis>
				)}
			</div>
		</div>
	)
}
