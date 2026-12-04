// The `sessions` part travels in pages (#143): one answer per month of session ends, so no answer grows with the age of
// the ledger. Each page is a `SessionsPart` of its own, with dimension tables holding only the values its rows use;
// `joinSessionPages` puts pages back into one part with merged tables, so readers keep one shape.
import { answerSize, PART_BUDGET_BYTES, type SessionsPageBounds, type SessionsPart } from './snapshot.ts'

/** Room kept under the budget for the `page` info each page carries (about 100 bytes per page). */
const PAGE_INFO_RESERVE_BYTES = 16 * 1024

type Cols = Record<string, unknown[]>

/** Session columns that hold an index into a dimension table, and the table. */
const DIM_OF: Readonly<Record<string, keyof SessionsPart['dims']>> = {
	harness: 'harness',
	repo: 'repo',
	worktree: 'worktree',
	folder: 'folder',
	topModel: 'model',
	topClass: 'cls',
	pr: 'pr',
	repoResolution: 'repoResolution',
}
/** Columns that hold a list of indexes into a table. */
const LIST_DIM_OF: Readonly<Record<string, keyof SessionsPart['dims']>> = { classes: 'cls', skills: 'skill' }

/**
 * A part of the given rows of the given parts, in that order. Dimension values are re-indexed into new tables that hold
 * only what the rows use. `pr` keeps `null` at index 0, as the engine builds it.
 */
function assemble(sources: readonly { readonly part: SessionsPart; readonly rows: readonly number[] }[], base: SessionsPart): SessionsPart {
	const names = Object.keys(base.dims) as (keyof SessionsPart['dims'])[]
	const tables = new Map<string, { values: unknown[]; ids: Map<string, number> }>()
	for (const name of names) tables.set(name, { values: [], ids: new Map() })
	const idOf = (name: string, value: unknown): number => {
		const table = tables.get(name)!
		const key = JSON.stringify(value)
		let id = table.ids.get(key)
		if (id === undefined) {
			id = table.values.length
			table.ids.set(key, id)
			table.values.push(value)
		}
		return id
	}
	idOf('pr', null)
	const columns = Object.keys(base.sessions)
	const out: Cols = Object.fromEntries(columns.map((c) => [c, []]))
	for (const { part, rows } of sources) {
		const source = part.sessions as unknown as Cols
		for (const c of columns) {
			const dim = DIM_OF[c]
			const listDim = LIST_DIM_OF[c]
			const values = source[c]!
			const target = out[c]!
			for (const row of rows) {
				const v = values[row]
				if (dim !== undefined) target.push(idOf(dim, (part.dims[dim] as unknown[])[v as number]))
				else if (listDim !== undefined) target.push((v as number[]).map((i) => idOf(listDim, (part.dims[listDim] as unknown[])[i])))
				else target.push(v)
			}
		}
	}
	const dims = Object.fromEntries(names.map((n) => [n, tables.get(n)!.values])) as unknown as SessionsPart['dims']
	return { part: 'sessions', version: base.version, builtAt: base.builtAt, dims, sessions: out as unknown as SessionsPart['sessions'] }
}

const monthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7)

/**
 * The part in pages, newest first: sessions grouped by the UTC month they ended in. A month whose page would reach the
 * budget splits in halves by end time until each page fits, so a busy month never fails the answer; a page of one
 * session is never split. Every page lists the bounds of all pages, so a panel can pick the pages a range needs.
 */
export function pageSessions(part: SessionsPart, budget: number = PART_BUDGET_BYTES): SessionsPart[] {
	const { end } = part.sessions
	const order = end.map((_, i) => i).sort((a, b) => end[b]! - end[a]! || a - b)
	const groups: number[][] = []
	for (const i of order) {
		const last = groups[groups.length - 1]
		if (last !== undefined && monthOf(end[last[0]!]!) === monthOf(end[i]!)) last.push(i)
		else groups.push([i])
	}
	if (groups.length === 0) groups.push([])
	const pages: SessionsPart[] = []
	const fit = (rows: number[]): void => {
		const page = assemble([{ part, rows }], part)
		if (rows.length < 2 || answerSize(page) < budget - PAGE_INFO_RESERVE_BYTES) pages.push(page)
		else {
			const half = Math.ceil(rows.length / 2)
			fit(rows.slice(0, half))
			fit(rows.slice(half))
		}
	}
	for (const rows of groups) fit(rows)
	const bounds: SessionsPageBounds[] = pages.map((p) => ({
		count: p.sessions.id.length,
		startMin: p.sessions.start.length === 0 ? 0 : Math.min(...p.sessions.start),
		endMax: p.sessions.end.length === 0 ? 0 : Math.max(...p.sessions.end),
	}))
	return pages.map((p, index) => ({ ...p, page: { index, pages: bounds } }))
}

/** The pages as one part, in the order given: the rows of every page, one set of dimension tables. */
export function joinSessionPages(pages: readonly SessionsPart[]): SessionsPart {
	const first = pages[0]
	if (first === undefined) throw new Error('joinSessionPages needs a page')
	return assemble(
		pages.map((part) => ({ part, rows: part.sessions.id.map((_, i) => i) })),
		first,
	)
}

/** Indexes of the pages with a session that may overlap the range: it ended at or after `fromMs` and started by `toMs`. `null` from: no lower bound. */
export function neededSessionPages(bounds: readonly SessionsPageBounds[], range: { readonly fromMs: number | null; readonly toMs: number }): number[] {
	return bounds.flatMap((b, i) => ((range.fromMs === null || b.endMax >= range.fromMs) && b.startMin <= range.toMs ? [i] : []))
}
