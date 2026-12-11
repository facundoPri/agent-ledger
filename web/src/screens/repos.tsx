import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Legend, shareText, type Series } from '@/charts/base'
import { NEUTRAL } from '@/charts/palette'
import { SegmentedBar } from '@/charts/segmented-bar'
import { cn } from '@/lib/utils'
import { Basis } from '@/shell/basis'
import { isoDay, rangeLabel, type IsoDay, type Unit } from '@/shell/filters'
import { formatTokens, formatUsd } from '@/shell/format'
import { routeHref } from '@/shell/route'
import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { useSessionsPart } from '@/shell/use-sessions-part'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import { prInfos, REPO_ROOT, reposView, sessionRows, valueOf, type Amount, type Coverage, type FolderRow, type FolderSession, type PrRow, type RepoDetail, type RepoRow, type SessionRow, type WorktreeRow } from './repos/model'
import { formatDuration, shortDateTime } from './sessions/list-model'

const WIDE = '(min-width: 900px)'
const NO_PRICE = 'No price for these models: shown in tokens, never as $0.'

function useWide(): boolean {
	const [wide, setWide] = useState(() => typeof matchMedia === 'function' && matchMedia(WIDE).matches)
	useEffect(() => {
		const query = matchMedia(WIDE)
		const read = () => setWide(query.matches)
		read()
		query.addEventListener('change', read)
		return () => query.removeEventListener('change', read)
	}, [])
	return wide
}

/** `null` keys Others; the map needs a string. */
const rowKey = (repo: string | null) => (repo === null ? '\0others' : `repo:${repo}`)

export function ReposScreen({ snapshot, filters, today }: ScreenProps) {
	// Every page: a PR's rows count its sessions from any range.
	const sessionsPart = useSessionsPart(null)
	const reposPart = useSnapshotPart('repos')
	const rows = useMemo(() => (sessionsPart.kind === 'ready' ? sessionRows(sessionsPart.part) : null), [sessionsPart])
	const infos = useMemo(() => (reposPart.kind === 'ready' ? prInfos(reposPart.part) : null), [reposPart])
	const view = useMemo(() => reposView(snapshot, filters, rows, infos), [snapshot, filters, rows, infos])
	const wide = useWide()
	const [picked, setPicked] = useState<string | null>(null)
	const [closed, setClosed] = useState(false)
	const range = rangeLabel(filters.range, today)
	const unit = filters.unit
	const failed = sessionsPart.kind === 'error' ? sessionsPart.errorName : null

	const current = view.repos.find((r) => rowKey(r.repo) === picked) ?? view.repos[0] ?? null
	const open = wide ? current : closed ? null : current
	const pick = (row: RepoRow) => {
		const key = rowKey(row.repo)
		if (!wide && open !== null && rowKey(open.repo) === key) setClosed(true)
		else {
			setPicked(key)
			setClosed(false)
		}
	}

	if (view.repos.length === 0) {
		return (
			<div className="space-y-2">
				<ScreenTitle>Repos</ScreenTitle>
				<p className="text-[13px] text-muted-foreground">No spend in {range}</p>
			</div>
		)
	}

	const detailOf = (row: RepoRow) => <Detail key={rowKey(row.repo)} row={row} detail={view.detail(row.repo)} failed={failed} unit={unit} today={today} />
	return (
		<div className="space-y-5">
			<ScreenTitle>Repos</ScreenTitle>
			<CoverageSection coverage={view.coverage} failed={failed} unit={unit} />
			<div className="border-t" />
			<div className={cn(wide && 'grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-8')}>
				<section aria-labelledby="repos-ranking" className="min-w-0">
					<SectionTitle
						id="repos-ranking"
						note={<Money amount={view.total} unit={unit} />}
					>
						Spend by repo
					</SectionTitle>
					<ol className="-mx-2 mt-2 space-y-0.5">
						{view.repos.map((row, i) => {
							const isOpen = open !== null && rowKey(open.repo) === rowKey(row.repo)
							return (
								<li key={rowKey(row.repo)}>
									<RepoButton row={row} rank={i + 1} max={valueOf(view.repos[0]!.amount, unit)} unit={unit} open={isOpen} wide={wide} onPick={() => pick(row)} />
									{!wide && isOpen && <div className="pt-2 pr-2 pb-5 pl-[2.125rem]">{detailOf(row)}</div>}
								</li>
							)
						})}
					</ol>
				</section>
				{wide && current !== null && (
					<section aria-label={current.label} className="min-w-0">
						<h2 className="truncate text-[15px] font-semibold">{current.label}</h2>
						<div className="mt-3">{detailOf(current)}</div>
					</section>
				)}
			</div>
		</div>
	)
}

function SectionTitle({ id, children, note, aside }: { id?: string; children: ReactNode; note?: ReactNode; aside?: ReactNode }) {
	return (
		<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
			<h2 id={id} className="shrink-0 text-[13px] font-semibold">
				{children}
			</h2>
			{note !== undefined && <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">{note}</span>}
			{aside !== undefined && <span className="ml-auto shrink-0">{aside}</span>}
		</div>
	)
}

/** The tooltip text of an amount: dollars, or tokens, and what has no price. */
function amountText(a: Amount, unit: Unit): string {
	if (unit === 'tokens') return formatTokens(a.tokens)
	if (a.unpricedTokens === 0) return formatUsd(a.usd)
	const noPrice = `${formatTokens(a.unpricedTokens)} no price`
	return a.usd > 0 ? `${formatUsd(a.usd)} + ${noPrice}` : noPrice
}

/**
 * Dollars, or tokens. In `$`, tokens without a price show with the no-price mark next to the dollars, never as $0.
 * Inside a row that is itself a button or a link, `inline` draws the mark without its own button.
 */
function Money({ amount, unit, className, inline = false }: { amount: Amount; unit: Unit; className?: string; inline?: boolean }) {
	if (unit === 'tokens') return <span className={cn('tabular-nums', className)}>{formatTokens(amount.tokens)}</span>
	const text = amount.unpricedTokens > 0 ? formatTokens(amount.unpricedTokens) : ''
	const explain = NO_PRICE
	const noPrice =
		text === '' ? null : inline ? (
			<span data-basis="noPrice" title={explain} className="font-normal whitespace-nowrap text-muted-foreground underline decoration-current/50 decoration-dotted underline-offset-[3px]">
				<span aria-hidden className="mr-1 inline-block size-2 rounded-full border border-dotted border-current align-[0.05em]" />
				{text}
			</span>
		) : (
			<Basis kind="noPrice" explain={explain} className="font-normal whitespace-nowrap text-muted-foreground">
				{text}
			</Basis>
		)
	if (amount.usd === 0 && amount.unpricedTokens > 0) return <span className={cn('tabular-nums', className)}>{noPrice}</span>
	return (
		<span className={cn('inline-flex flex-wrap items-baseline justify-end gap-x-1.5 tabular-nums', className)}>
			<span>{formatUsd(amount.usd)}</span>
			{noPrice !== null && <span className="text-xs font-normal">+ {noPrice}</span>}
		</span>
	)
}

/** A thin ranking bar against the largest row. */
function Bar({ value, max, className }: { value: number; max: number; className?: string }) {
	const share = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0
	return (
		<div className={cn('h-1.5 min-w-0', className)} aria-hidden>
			{share > 0 && <div className="h-full rounded-full" style={{ width: `max(3px, ${share * 100}%)`, background: 'var(--chart-n2)' }} />}
		</div>
	)
}

const COVERAGE_PARTS = [
	{ key: 'linked', label: 'Linked to a PR', fill: NEUTRAL[0]! },
	{ key: 'noPr', label: 'In a repo, no PR', fill: NEUTRAL[2]! },
	{ key: 'outside', label: 'Outside any repo', fill: NEUTRAL[4]! },
] as const

function CoverageSection({ coverage, failed, unit }: { coverage: Coverage | null; failed: string | null; unit: Unit }) {
	const held =
		coverage?.held != null ? (
			<Basis kind="sample" explain="Only sessions that start and end in the range count here; the ranking below holds every request.">
				from sessions holding {shareText(coverage.held)} of it
			</Basis>
		) : undefined
	return (
		<section aria-labelledby="repos-coverage" className="space-y-2">
			<SectionTitle id="repos-coverage" aside={held}>
				How much is tied to a PR
			</SectionTitle>
			{coverage === null ? (
				<div role="status" className="h-[22px] rounded bg-[var(--chart-track)]" aria-label={failed === null ? 'Reading sessions' : `Sessions could not be read (${failed})`} />
			) : (
				<CoverageBar coverage={coverage} unit={unit} />
			)}
			{failed !== null && coverage === null && <p className="text-xs text-muted-foreground">Sessions could not be read ({failed})</p>}
		</section>
	)
}

function CoverageBar({ coverage, unit }: { coverage: Coverage; unit: Unit }) {
	const parts = COVERAGE_PARTS.map((p) => ({ key: p.key, label: p.label, color: p.fill.color, ink: p.fill.ink, value: valueOf(coverage[p.key], unit), text: amountText(coverage[p.key], unit) }))
	const legend: Series[] = parts.map(({ key, label, color }) => ({ key, label, color }))
	const values: Record<string, ReactNode> = Object.fromEntries(COVERAGE_PARTS.map((p) => [p.key, <Money key={p.key} amount={coverage[p.key]} unit={unit} />]))
	return (
		<div className="space-y-1.5">
			<SegmentedBar parts={parts} height={22} label="Spend tied to a PR" />
			<Legend items={legend} values={values} />
		</div>
	)
}

function RepoButton({ row, rank, max, unit, open, wide, onPick }: { row: RepoRow; rank: number; max: number; unit: Unit; open: boolean; wide: boolean; onPick: () => void }) {
	const meta = [
		row.share === null ? null : `${shareText(row.share)} of the total`,
		row.prs !== null && row.prs > 0 ? `${row.prs} ${row.prs === 1 ? 'PR' : 'PRs'}` : null,
		row.worktrees !== null && row.worktrees > 1 ? `${row.worktrees} worktrees` : null,
	].filter((x): x is string => x !== null)
	const Chevron = open ? ChevronDownIcon : ChevronRightIcon
	return (
		<button
			type="button"
			aria-expanded={wide ? undefined : open}
			aria-pressed={wide ? open : undefined}
			onClick={onPick}
			className={cn('grid w-full grid-cols-[1.25rem_minmax(0,1fr)_auto] items-baseline gap-x-1.5 gap-y-1 rounded-lg px-2 py-2 text-left hover:bg-accent/60', open && 'bg-accent')}
		>
			<span className="text-xs text-muted-foreground tabular-nums">{rank}</span>
			<span className="min-w-0 truncate text-[14px] font-medium">
				{row.repo === null ? (
					<>
						No repo <span className="text-xs font-normal text-muted-foreground">outside any repo</span>
					</>
				) : (
					row.label
				)}
			</span>
			<span className="flex items-baseline gap-1">
				<Money amount={row.amount} unit={unit} inline className="text-[14px] font-semibold" />
				{!wide && <Chevron aria-hidden className="size-3.5 translate-y-0.5 text-muted-foreground" />}
			</span>
			<Bar value={valueOf(row.amount, unit)} max={max} className="col-start-2 col-end-4" />
			<span className="col-start-2 col-end-4 flex flex-wrap gap-x-2.5 text-xs text-muted-foreground tabular-nums">
				{meta.map((m) => (
					<span key={m}>{m}</span>
				))}
				{row.byFolderName && <span title="The worktree folder is gone; the repo comes from the Orca workspace path">matched by folder name</span>}
			</span>
		</button>
	)
}

const VIEWS = [
	{ id: 'prs', label: 'PRs' },
	{ id: 'worktrees', label: 'Worktrees' },
	{ id: 'folders', label: 'Folders' },
	{ id: 'sessions', label: 'Sessions' },
] as const
type DetailView = (typeof VIEWS)[number]['id']

function Detail({ row, detail, failed, unit, today }: { row: RepoRow; detail: RepoDetail | null; failed: string | null; unit: Unit; today: IsoDay }) {
	const [view, setView] = useState<DetailView>('prs')
	if (detail === null) return <p className="text-xs text-muted-foreground">{failed === null ? 'Reading sessions…' : `Sessions could not be read (${failed})`}</p>
	const sessions = (
		<p className="text-[13px] text-muted-foreground tabular-nums">
			{detail.sessions} {detail.sessions === 1 ? 'session' : 'sessions'} in {detail.folders.length} {detail.folders.length === 1 ? 'folder' : 'folders'}
		</p>
	)
	if (row.repo === null) return <div className="space-y-4">{sessions}<FolderList folders={detail.folders} unit={unit} /></div>
	return (
		<div className="space-y-4">
			<div role="group" aria-label="Group by" className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
				{VIEWS.map((v) => (
					<button
						key={v.id}
						type="button"
						aria-pressed={view === v.id}
						onClick={() => setView(v.id)}
						className={cn(
							'h-7 rounded-md px-2.5 max-[900px]:h-[30px] text-[13px] transition-[background-color,color,box-shadow] duration-100',
							view === v.id ? 'bg-background font-medium text-foreground shadow-[0_0_0_1px_var(--border),0_1px_2px_oklch(0_0_0/0.08)]' : 'text-muted-foreground hover:text-foreground',
						)}
					>
						{v.label}
					</button>
				))}
			</div>
			{view === 'prs' && <PrList detail={detail} unit={unit} today={today} />}
			{view === 'worktrees' && <WorktreeList worktrees={detail.worktrees} unit={unit} />}
			{view === 'folders' && <FolderList folders={detail.folders} unit={unit} />}
			{view === 'sessions' && <SessionList sessions={detail.list} unit={unit} />}
		</div>
	)
}

function PrList({ detail, unit, today }: { detail: RepoDetail; unit: Unit; today: IsoDay }) {
	const max = Math.max(0, ...detail.prs.map((p) => valueOf(p.amount, unit)))
	return (
		<section className="space-y-2.5">
			<SectionTitle
				aside={
					detail.prs.length > 0 ? (
						<span title="A PR shows its whole spend, every day it had sessions, not only the days in the range. A session that opened several PRs counts in full under each of them, so the rows can add up to more than the repo; the line below counts it once." className="cursor-help rounded-full bg-muted px-1.5 py-px text-xs text-muted-foreground">
							whole PR
						</span>
					) : undefined
				}
			>
				Pull requests
			</SectionTitle>
			{detail.prs.length === 0 ? (
				<p className="text-xs text-muted-foreground">No PR (work on main)</p>
			) : (
				<Capped
					items={detail.prs}
					limit={8}
					className="-mx-2"
					render={(pr) => (
						<li key={pr.key}>
							<PrLink pr={pr} max={max} unit={unit} today={today} />
						</li>
					)}
				/>
			)}
			{detail.prs.length > 0 && (
				<p className="text-xs text-muted-foreground tabular-nums">
					<Money amount={detail.withPr} unit={unit} /> with PR · <Money amount={detail.withoutPr} unit={unit} /> no PR (work on main)
				</p>
			)}
			{detail.prs.some((p) => p.shared.length > 0) && <p className="text-xs text-muted-foreground">A session that opened several PRs counts in full under each of them, and once in the line above.</p>}
		</section>
	)
}

export function WorktreeList({ worktrees, unit }: { worktrees: readonly WorktreeRow[]; unit: Unit }) {
	const max = Math.max(0, ...worktrees.map((w) => valueOf(w.amount, unit)))
	return (
		<section className="space-y-2.5">
			<SectionTitle>Worktrees</SectionTitle>
			<Capped items={worktrees} limit={10} className="space-y-3" render={(w) => <GroupLine key={w.name} name={w.name} prs={w.prs.length === 0 ? null : `PR ${w.prs.join(', ')}`} sessions={w.sessions} activeMs={w.activeMs} amount={w.amount} top={w.top} max={max} unit={unit} />} />
		</section>
	)
}

export function FolderList({ folders, unit }: { folders: readonly FolderRow[]; unit: Unit }) {
	const max = Math.max(0, ...folders.map((f) => valueOf(f.amount, unit)))
	const only = folders.length === 1 && folders[0]!.name === REPO_ROOT ? folders[0]! : null
	if (only !== null) return <p className="text-[13px] text-muted-foreground">All {only.sessions} {only.sessions === 1 ? 'session ran' : 'sessions ran'} at the repo root.</p>
	return (
		<section className="space-y-2.5">
			<SectionTitle>Folders</SectionTitle>
			<Capped items={folders} limit={10} className="space-y-3" render={(f) => <GroupLine key={f.name} name={f.name} sessions={f.sessions} activeMs={f.activeMs} amount={f.amount} top={f.top} max={max} unit={unit} />} />
		</section>
	)
}

export function SessionList({ sessions, unit }: { sessions: readonly SessionRow[]; unit: Unit }) {
	const max = Math.max(0, ...sessions.map((s) => valueOf(s.amount, unit)))
	return (
		<section className="space-y-2.5">
			<SectionTitle>Sessions</SectionTitle>
			<Capped
				items={sessions}
				limit={10}
				className="-mx-2"
				render={(s) => (
					<li key={s.id}>
						<a href={routeHref({ kind: 'session', id: s.id })} className="block space-y-1 rounded-md px-2 py-1.5 hover:bg-muted/60">
							<span className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3">
								<span className="min-w-0">
									<span className="block truncate text-[13px] text-foreground tabular-nums">{shortDateTime(s.start)}</span>
									<span className="block truncate text-xs text-muted-foreground tabular-nums">{[s.worktree ?? s.folder, s.prs.length > 0 ? s.prs.map((p) => `#${p.split('#')[1] ?? p}`).join(' ') : null, s.activeMs > 0 ? `${formatDuration(s.activeMs)} active` : null].filter((x) => x !== null).join(', ')}</span>
								</span>
								<Money amount={s.amount} unit={unit} className="text-[13px] font-semibold" />
							</span>
							<Bar value={valueOf(s.amount, unit)} max={max} />
						</a>
					</li>
				)}
			/>
		</section>
	)
}

/** One row for a worktree or a folder: name, spend with its bar, sessions, active time, and the costliest sessions. */
function GroupLine({ name, prs, sessions, activeMs, amount, top, max, unit }: { name: string; prs?: string | null; sessions: number; activeMs: number; amount: Amount; top: readonly FolderSession[]; max: number; unit: Unit }) {
	const meta = [prs ?? null, `${sessions} ${sessions === 1 ? 'session' : 'sessions'}`, activeMs > 0 ? formatActive(activeMs) : null].filter((x): x is string => x !== null)
	return (
		<li className="space-y-1">
			<div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3">
				<span className="min-w-0">
					<span className="block truncate text-[13px] text-foreground" title={name}>
						{name}
					</span>
					<span className="block truncate text-xs text-muted-foreground tabular-nums">{meta.join(', ')}</span>
				</span>
				<Money amount={amount} unit={unit} className="text-[13px] font-semibold" />
			</div>
			<Bar value={valueOf(amount, unit)} max={max} />
			<ul className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
				{top.map((s) => (
					<li key={s.id}>
						<a href={routeHref({ kind: 'session', id: s.id })} className="tabular-nums underline decoration-dotted underline-offset-[3px] hover:text-foreground" aria-label={`Open the session of ${shortDateTime(s.start)}`}>
							{shortDateTime(s.start)}
						</a>{' '}
						<Money amount={s.amount} unit={unit} inline className="text-xs font-normal" />
					</li>
				))}
			</ul>
		</li>
	)
}

const STATE: Readonly<Record<string, string>> = { open: 'open', merged: 'merged', closed: 'closed', draft: 'draft' }

function formatActive(ms: number): string {
	const minutes = Math.round(ms / 60_000)
	if (minutes < 60) return `${minutes}m active`
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m active`
}

function PrLink({ pr, max, unit, today }: { pr: PrRow; max: number; unit: Unit; today: IsoDay }) {
	const state = pr.info?.state == null ? null : (STATE[pr.info.state] ?? pr.info.state)
	const days = rangeLabel({ from: isoDay(new Date(pr.from)), to: isoDay(new Date(pr.to)) }, today)
	const meta = [state, `${pr.sessions} ${pr.sessions === 1 ? 'session' : 'sessions'}`, pr.activeMs > 0 ? formatActive(pr.activeMs) : null, days].filter((x): x is string => x !== null)
	const shared = pr.shared.map((g) => `${g.sessions === 1 ? 'session' : `${g.sessions} sessions`} with ${g.prs.length} PRs: ${g.prs.join(' ')}`)
	return (
		<a
			href={routeHref({ kind: 'screen', screen: 'sessions', pr: pr.key })}
			className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-1 rounded-md px-2 py-1.5 hover:bg-accent/60"
			aria-label={[`${pr.label}: open its sessions`, ...shared].join('. ')}
		>
			<span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
				<span className="text-[13px] font-medium tabular-nums">{pr.label}</span>
				{meta.map((m) => (
					<span key={m} className="text-xs text-muted-foreground tabular-nums">
						{m}
					</span>
				))}
			</span>
			<Money amount={pr.amount} unit={unit} inline className="text-[13px] font-semibold" />
			{shared.length > 0 && <span className="col-span-2 text-xs text-muted-foreground tabular-nums">{shared.join(' · ')}</span>}
			<Bar value={valueOf(pr.amount, unit)} max={max} className="col-span-2" />
		</a>
	)
}

/** The first rows of a long list, and a button for the rest. */
function Capped<T>({ items, limit, render, className }: { items: readonly T[]; limit: number; render: (item: T) => ReactNode; className?: string }) {
	const [all, setAll] = useState(false)
	const shown = all || items.length <= limit + 2 ? items : items.slice(0, limit)
	return (
		<>
			<ul className={className}>{shown.map(render)}</ul>
			{shown.length < items.length && (
				<button type="button" onClick={() => setAll(true)} className="rounded-sm text-xs text-muted-foreground underline decoration-dotted underline-offset-[3px] hover:text-foreground">
					Show all {items.length}
				</button>
			)}
		</>
	)
}
