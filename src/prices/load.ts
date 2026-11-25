import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { parsePriceSnapshot, type PriceSnapshot } from '../engine/cost.ts'

const PRICES_DIR = fileURLToPath(new URL('./', import.meta.url))
const SNAPSHOT_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.json$/

let cachedSnapshots: readonly PriceSnapshot[] | null = null

export function loadPriceSnapshots(pricesDir: string = PRICES_DIR): readonly PriceSnapshot[] {
	if (pricesDir === PRICES_DIR && cachedSnapshots !== null) {
		return cachedSnapshots
	}

	const files = readdirSync(pricesDir)
		.filter((name) => SNAPSHOT_FILE_PATTERN.test(name))
		.sort((a, b) => a.localeCompare(b))

	const snapshots = files
		.map((fileName) => {
			try {
				const raw: unknown = JSON.parse(readFileSync(join(pricesDir, fileName), 'utf8'))
				return parsePriceSnapshot(raw)
			} catch (error) {
				const wrapped = new Error(`Failed to load price snapshot "${fileName}"`, {
					cause: error,
				})
				wrapped.name = 'PriceSnapshotLoadError'
				throw wrapped
			}
		})
		.sort((a, b) => a.asOfMs - b.asOfMs)

	if (pricesDir === PRICES_DIR) {
		cachedSnapshots = snapshots
	}
	return snapshots
}
