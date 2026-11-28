import type { CorePart } from '../../../../src/engine/snapshot.ts'
import { modelPalette, type ModelPalette } from '@/charts/palette'
import { inRange, type IsoDay, type RepoFilter } from '@/shell/filters'
import type { ResolvedFilters } from '@/shell/snapshot'

const repoMatches = (repo: string | null, filter: RepoFilter): boolean => (filter.kind === 'all' ? true : filter.kind === 'others' ? repo === null : repo === filter.id)

/** The kit's model palette over the models in the current filter, by tokens, so every screen colors a model the same. */
export function paletteFromCore(core: CorePart, filters: Pick<ResolvedFilters, 'range' | 'harnesses' | 'repo'>): ModelPalette {
	const { daily, dims } = core
	const use: { model: string; tokens: number; priced: boolean }[] = []
	for (let i = 0; i < daily.day.length; i += 1) {
		if (!filters.harnesses.has(dims.harness[daily.harness[i]!]!)) continue
		if (!repoMatches(dims.repo[daily.repo[i]!] ?? null, filters.repo)) continue
		if (!inRange(dims.day[daily.day[i]!]! as IsoDay, filters.range)) continue
		use.push({
			model: dims.model[daily.model[i]!]!,
			tokens: daily.uncached[i]! + daily.cacheRead[i]! + daily.cacheWrite[i]! + daily.output[i]!,
			priced: daily.usd[i] !== null && daily.unpriced[i] === 0,
		})
	}
	return modelPalette(use)
}
