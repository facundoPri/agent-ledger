import type { ReactNode } from 'react'

export interface Column<R> {
	readonly key: string
	readonly label: string
	readonly cell: (row: R) => ReactNode
	/** Sort key; a column without one is not sortable. Null sorts last. */
	readonly sort?: (row: R) => number | string | null
	readonly align?: 'start' | 'end'
}

export interface SortState {
	readonly key: string
	readonly dir: 'asc' | 'desc'
}

export function sortRows<R>(rows: readonly R[], columns: readonly Column<R>[], sort: SortState, tieBreak?: (a: R, b: R) => number): readonly R[] {
	const column = columns.find((c) => c.key === sort.key)
	const sortOf = column?.sort
	if (sortOf === undefined) return rows
	const dir = sort.dir === 'asc' ? 1 : -1
	return rows.slice().sort((a, b) => {
		const av = sortOf(a)
		const bv = sortOf(b)
		if (av === bv) return tieBreak?.(a, b) ?? 0
		if (av === null) return 1
		if (bv === null) return -1
		const cmp = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv))
		return cmp * dir
	})
}
