/** The oldest Node major the ledger runs on: it needs `node:sqlite` and zlib's zstd. */
export const MIN_NODE_MAJOR = 24

/** What a runtime lacks: a Node older than `MIN_NODE_MAJOR`, `node:sqlite`, or zlib's zstd. */
export type RuntimeGap = 'node' | 'sqlite' | 'zstd'

const MODULE_NAMES: Readonly<Record<Exclude<RuntimeGap, 'node'>, string>> = { sqlite: 'node:sqlite', zstd: 'zstd in node:zlib' }

/**
 * What this Node lacks, found without importing the modules. A static import of a builtin that is missing fails the
 * whole module graph at link time, before any of its code can run or report it.
 */
export function runtimeGaps(): RuntimeGap[] {
	const load = (id: string): unknown => process.getBuiltinModule?.(id)
	const gaps: RuntimeGap[] = []
	if (Number.parseInt(process.versions.node, 10) < MIN_NODE_MAJOR) gaps.push('node')
	if (load('node:sqlite') === undefined) gaps.push('sqlite')
	if (typeof (load('node:zlib') as { zstdDecompressSync?: unknown } | undefined)?.zstdDecompressSync !== 'function') gaps.push('zstd')
	return gaps
}

/** The one explanation of an unsupported runtime, for the panel, the status bar tooltip and the summary command. */
export function unsupportedRuntimeMessage(nodeVersion: string, missing: readonly RuntimeGap[]): string {
	const modules = missing.flatMap((gap) => (gap === 'node' ? [] : [MODULE_NAMES[gap]]))
	const lacks = modules.length === 0 ? '' : `, which lacks ${modules.join(' and ')}`
	return `Agent Ledger needs Node ${MIN_NODE_MAJOR} or newer, with node:sqlite and zstd. This Orca runs Node ${nodeVersion}${lacks}. Update Orca to its latest version, then reopen this panel.`
}
