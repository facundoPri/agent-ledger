import { DottedRule, Glyph, type MarkShape } from '@/charts/marks'
import { STATUS } from '@/charts/palette'

/** What a glyph over the Timeline or Context and cache means. One kind, one glyph, on both charts. */
export type SessionMark = 'rebuild' | 'compaction' | 'model'

export const SESSION_MARK: Readonly<Record<SessionMark, { shape: MarkShape; color: string; label: string; explain: string }>> = {
	rebuild: { shape: 'down', color: STATUS.warn, label: 'cache rebuild', explain: 'The cached prompt was lost and written to the cache again. Click a mark to open its request.' },
	compaction: { shape: 'diamond', color: 'var(--chart-ink-2)', label: 'compaction', explain: 'The context started over, so the prompt drops. Click a mark to open its request.' },
	model: { shape: 'up', color: 'var(--chart-ink)', label: 'model switch', explain: 'This request ran on another model than the one before.' },
}

/** Legend entries for the marks drawn, in one fixed order, each with a short tooltip. `fold` adds the dotted rule. */
export function MarkLegend({ marks, fold, labels = {} }: { marks: ReadonlySet<SessionMark>; fold?: { label: string; explain: string }; labels?: Partial<Record<SessionMark, string>> }) {
	const kinds = (['rebuild', 'compaction', 'model'] as const).filter((k) => marks.has(k))
	if (kinds.length === 0 && fold === undefined) return null
	return (
		<div className="ck-legend">
			{kinds.map((k) => (
				<span key={k} title={SESSION_MARK[k].explain}>
					<Glyph shape={SESSION_MARK[k].shape} color={SESSION_MARK[k].color} />
					{labels[k] ?? SESSION_MARK[k].label}
				</span>
			))}
			{fold !== undefined && (
				<span title={fold.explain}>
					<DottedRule />
					{fold.label}
				</span>
			)}
		</div>
	)
}
