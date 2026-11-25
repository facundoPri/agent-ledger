import type { AntigravityAdapterOptions } from './adapters/antigravity.ts'
import type { TimeRange } from './domain.ts'
import { buildAntigravityDoctor, type AntigravityDoctor } from './engine/antigravity-doctor.ts'
import { loadPriceSnapshots } from './prices/load.ts'
import { CacheStore, type CacheStoreOptions } from './store.ts'

// P8. Null when the cache holds no Antigravity transcript, so a machine without `agy` sees no new lines.
export function loadAntigravityDoctor(
	options: CacheStoreOptions & AntigravityAdapterOptions & { readonly pricesDir?: string },
	range: TimeRange,
): AntigravityDoctor | null {
	const store = new CacheStore(options)
	try {
		const corpus = store.loadAntigravityData()
		return corpus.threads.length === 0 ? null : buildAntigravityDoctor(corpus, loadPriceSnapshots(options.pricesDir), range)
	} finally {
		store.close()
	}
}
