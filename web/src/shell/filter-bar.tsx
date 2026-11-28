import { CalendarIcon, ChevronDownIcon } from 'lucide-react'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { FieldTitle, HarnessField, RangeField, RepoField, type FieldProps } from './filter-fields'
import { rangeLabel, resolveRange } from './filters'
import { placeUnder } from './place'
import { harnessColor, repoLabel, selectedHarnesses } from './snapshot'

const TRIGGER = 'flex h-8 min-w-0 items-center gap-1.5 rounded-md border bg-background px-2.5 text-[13px] hover:bg-accent'

function HarnessDots({ snapshot, today, filters }: Omit<FieldProps, 'onChange'>) {
	const selected = selectedHarnesses(snapshot, filters, today)
	return (
		<span aria-hidden className="flex shrink-0 items-center gap-1">
			{snapshot.harnesses.map((h) =>
				selected.has(h.id) ? (
					<span key={h.id} className="size-2 rounded-full" style={{ background: harnessColor(h.id) }} />
				) : (
					<span key={h.id} className="size-2 rounded-full border border-muted-foreground/70" />
				),
			)}
		</span>
	)
}

function harnessSummary(props: Omit<FieldProps, 'onChange'>): string {
	const selected = selectedHarnesses(props.snapshot, props.filters, props.today)
	return props.snapshot.harnesses.filter((h) => selected.has(h.id)).map((h) => h.label).join(' + ')
}

/** A trigger and its native popover, placed under the trigger each time it opens. */
function Popover({ label, trigger, align, children }: { label: string; trigger: ReactNode; align: 'start' | 'end'; children: ReactNode }) {
	const id = useId()
	const button = useRef<HTMLButtonElement>(null)
	const panel = useRef<HTMLDivElement>(null)
	useEffect(() => {
		const el = panel.current!
		const onToggle = (event: Event) => {
			if ((event as ToggleEvent).newState === 'open') placeUnder(button.current!, el, align)
		}
		el.addEventListener('toggle', onToggle)
		return () => el.removeEventListener('toggle', onToggle)
	}, [align])
	return (
		<>
			<button ref={button} type="button" popoverTarget={id} aria-label={label} className={TRIGGER}>
				{trigger}
				<ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
			</button>
			<div ref={panel} id={id} popover="auto" role="dialog" aria-label={label} className="fixed m-0 max-h-[min(32rem,calc(100vh-4rem))] w-[min(24rem,calc(100vw-1rem))] overflow-y-auto rounded-lg border bg-popover p-3 text-[13px] text-popover-foreground shadow-lg [inset:auto]">
				{children}
			</div>
		</>
	)
}

/** 900 px and wider: range, repo and harness as three direct controls. */
export function WideFilters(props: FieldProps) {
	const range = resolveRange(props.filters.range, props.today)
	return (
		<div className="flex min-w-0 items-center gap-1.5">
			<Popover label="Range" align="end" trigger={<><CalendarIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" /><span className="num truncate">{rangeLabel(range, props.today)}</span></>}>
				<FieldTitle>Range</FieldTitle>
				<RangeField {...props} />
			</Popover>
			<Popover label="Repository" align="end" trigger={<span className="max-w-40 truncate">{repoLabel(props.filters.repo)}</span>}>
				<RepoField {...props} />
			</Popover>
			<Popover label="Harness" align="end" trigger={<><HarnessDots {...props} /><span className="max-w-44 truncate">{harnessSummary(props)}</span></>}>
				<HarnessField {...props} />
			</Popover>
		</div>
	)
}

/** Under 900 px: one summary button that opens the filters in a bottom sheet. */
export function NarrowFilters(props: FieldProps) {
	const sheet = useRef<HTMLDialogElement>(null)
	const range = resolveRange(props.filters.range, props.today)
	return (
		<>
			<button type="button" onClick={() => sheet.current?.showModal()} aria-haspopup="dialog" aria-label="Filters" className={`${TRIGGER} flex-1`}>
				<span className="num shrink-0">{rangeLabel(range, props.today)}</span>
				<span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
				<span className="min-w-0 truncate">{repoLabel(props.filters.repo)}</span>
				<span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
				<HarnessDots {...props} />
				<ChevronDownIcon aria-hidden className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
			</button>
			<dialog
				ref={sheet}
				aria-label="Filters"
				onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
				className="m-0 max-h-[85vh] [inset:auto_0_0_0] w-full max-w-none overflow-y-auto rounded-t-2xl border-t bg-background p-0 text-[13px] text-foreground backdrop:bg-black/40"
			>
				<div className="px-4 pt-3 pb-6">
					<div className="sticky top-0 z-10 -mx-4 mb-2 flex items-center justify-between bg-background px-4 pt-1 pb-2">
						<h2 className="text-[15px] font-semibold">Filters</h2>
						<button type="button" onClick={() => sheet.current?.close()} className="h-8 rounded-md border px-3 hover:bg-accent">
							Done
						</button>
					</div>
					<section className="mb-5">
						<FieldTitle>Range</FieldTitle>
						<RangeField {...props} />
					</section>
					<section className="mb-5">
						<FieldTitle>Harness</FieldTitle>
						<HarnessField {...props} />
					</section>
					<section>
						<FieldTitle>Repository</FieldTitle>
						<RepoField {...props} />
					</section>
				</div>
			</dialog>
		</>
	)
}
