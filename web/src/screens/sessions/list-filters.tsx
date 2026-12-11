import { ListFilterIcon, SearchIcon, XIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { sessionsHref, type SessionsFilter } from '@/shell/route'
import type { Facet, FacetOption } from './list-model'

const FACETS: readonly { readonly key: Facet; readonly label: string; readonly all: string }[] = [
	{ key: 'model', label: 'Top model', all: 'All top models' },
	{ key: 'wt', label: 'Worktree', all: 'All worktrees' },
	{ key: 'pr', label: 'PR', all: 'All PRs' },
	{ key: 'folder', label: 'Folder', all: 'All folders' },
]

const FIELD = 'h-8 min-w-0 rounded-md border bg-background px-2 text-[13px] max-[900px]:h-[34px]'

const without = (filter: SessionsFilter, key: keyof SessionsFilter): SessionsFilter => ({ ...filter, [key]: undefined })

/** The filters live in the hash: a pick is a history entry, so Back steps out of it. Typing replaces its own entry. */
function Search({ filter }: { filter: SessionsFilter }) {
	const q = filter.q
	const [text, setText] = useState(q ?? '')
	const written = useRef(q)
	// A change that did not come from typing here (Clear, Back, a link) replaces the text.
	useEffect(() => {
		if (q !== written.current) setText(q ?? '')
		written.current = q
	}, [q])
	return (
		<label className="relative block min-w-0">
			<span className="sr-only">Search sessions</span>
			<SearchIcon aria-hidden className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
			<input
				type="search"
				value={text}
				placeholder="Search name, repo, worktree, PR"
				onChange={(e) => {
					const next = e.target.value
					setText(next)
					const value = next.trim() === '' ? undefined : next
					const href = sessionsHref({ ...filter, q: value })
					written.current = value
					if (q === undefined && value !== undefined) window.location.hash = href
					else window.location.replace(href)
				}}
				className={`${FIELD} w-full pl-7 placeholder:text-muted-foreground`}
			/>
		</label>
	)
}

const chipLabel = (key: keyof SessionsFilter, value: string, options: Record<Facet, readonly FacetOption[]>): string => {
	if (key === 'q') return `Search "${value}"`
	const shown = options[key].find((o) => o.value.toLowerCase() === value.toLowerCase())?.label ?? value
	return `${FACETS.find((f) => f.key === key)!.label} ${shown}`
}

export function SessionsFilters({ filter, options, pickers = true }: { filter: SessionsFilter; options: Record<Facet, readonly FacetOption[]>; /** False while the sessions load: the chips stay, the pickers wait for their values. */ pickers?: boolean }) {
	const root = useRef<HTMLDivElement>(null)
	// Removing a chip unmounts it, so focus would fall to the page: the search box takes it.
	const keepFocus = () => root.current?.querySelector('input')?.focus()
	const active = (['q', 'model', 'wt', 'pr', 'folder'] as const).filter((k) => filter[k] !== undefined)
	const facets = active.filter((k) => k !== 'q').length
	// The four pickers wait behind one button, so the list starts right under the search; the chips say what is on.
	const [more, setMore] = useState(false)
	return (
		<div ref={root} className="flex min-w-0 flex-col gap-2">
			{pickers && (
				<>
					<div className="flex min-w-0 gap-1.5">
						<div className="min-w-0 flex-1">
							<Search filter={filter} />
						</div>
						<button
							type="button"
							aria-expanded={more}
							aria-controls="sessions-pickers"
							onClick={() => setMore((m) => !m)}
							className={`${FIELD} inline-flex shrink-0 items-center gap-1.5 px-2.5 hover:bg-muted ${more ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
						>
							<ListFilterIcon aria-hidden className="size-3.5" />
							Filters
							{facets > 0 && <span className="rounded-full bg-foreground px-1.5 text-[11px] leading-[16px] font-medium text-background tabular-nums">{facets}</span>}
						</button>
					</div>
					<div id="sessions-pickers" hidden={!more} className="grid grid-cols-2 gap-1.5">
						{FACETS.map((f) => {
							const chosen = filter[f.key]
							const value = options[f.key].find((o) => chosen !== undefined && o.value.toLowerCase() === chosen.toLowerCase())?.value ?? ''
							return (
								<select
									key={f.key}
									aria-label={f.label}
									value={value}
									disabled={options[f.key].length === 0}
									onChange={(e) => {
										window.location.hash = sessionsHref({ ...filter, [f.key]: e.target.value === '' ? undefined : e.target.value })
									}}
									className={`${FIELD} w-full truncate`}
								>
									<option value="">{f.all}</option>
									{options[f.key].map((o) => (
										<option key={o.value} value={o.value}>
											{o.label} ({o.count.toLocaleString('en-US')})
										</option>
									))}
								</select>
							)
						})}
					</div>
				</>
			)}
			{active.length > 0 && (
				<ul aria-label="Active filters" className="flex flex-wrap items-center gap-1.5 text-xs">
					{active.map((key) => (
						<li key={key} className="flex max-w-full items-center gap-1 rounded-full bg-muted py-0.5 pr-1 pl-2">
							<span className="truncate">{chipLabel(key, filter[key]!, options)}</span>
							<a href={sessionsHref(without(filter, key))} onClick={keepFocus} aria-label={`Remove filter: ${chipLabel(key, filter[key]!, options)}`} className="rounded-full p-0.5 text-muted-foreground hover:text-foreground">
								<XIcon className="size-3" aria-hidden />
							</a>
						</li>
					))}
					<li>
						<a href="#sessions" onClick={keepFocus} aria-label="Clear all filters" className="rounded-sm px-1 text-muted-foreground hover:text-foreground">
							Clear
						</a>
					</li>
				</ul>
			)}
		</div>
	)
}
