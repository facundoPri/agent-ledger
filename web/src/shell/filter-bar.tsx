import { CalendarIcon, ChevronDownIcon } from 'lucide-react'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { FieldTitle, HarnessField, RangeField, RepoField, type FieldProps } from './filter-fields'
import { rangeLabel } from './filters'
import { anchorUnder } from './place'
import { harnessColor, repoLabel, type ResolvedFilters, type ShellSnapshot } from './snapshot'

const TRIGGER = 'flex h-8 min-w-0 items-center gap-1.5 rounded-md border bg-background px-2.5 text-[13px] hover:bg-accent'
const WIDE = '(min-width: 900px)'

/** The dialog box has no padding, so a hit on the dialog element outside its rect is the backdrop. */
function onBackdrop(e: { target: EventTarget; currentTarget: HTMLElement; clientX: number; clientY: number }): boolean {
	const box = e.currentTarget.getBoundingClientRect()
	return e.target === e.currentTarget && (e.clientY < box.top || e.clientY > box.bottom || e.clientX < box.left || e.clientX > box.right)
}

function HarnessDots({ snapshot, resolved }: { snapshot: ShellSnapshot; resolved: ResolvedFilters }) {
	return (
		<span aria-hidden className="flex shrink-0 items-center gap-1">
			{snapshot.harnesses.map((h) =>
				resolved.harnesses.has(h.id) ? (
					<span key={h.id} className="size-2 rounded-full" style={{ background: harnessColor(h.id) }} />
				) : (
					<span key={h.id} className="size-2 rounded-full border border-muted-foreground/70" />
				),
			)}
		</span>
	)
}

const harnessSummary = ({ snapshot, resolved }: { snapshot: ShellSnapshot; resolved: ResolvedFilters }) =>
	snapshot.harnesses.filter((h) => resolved.harnesses.has(h.id)).map((h) => h.label).join(' + ')

/** A trigger and its native popover, placed under the trigger while open. */
function Popover({ name, trigger, children }: { name: string; trigger: ReactNode; children: ReactNode }) {
	const id = useId()
	const button = useRef<HTMLButtonElement>(null)
	const panel = useRef<HTMLDivElement>(null)
	useEffect(() => {
		const el = panel.current!
		let release: (() => void) | null = null
		const onToggle = (event: Event) => {
			release?.()
			release = (event as ToggleEvent).newState === 'open' ? anchorUnder(button.current!, el, 'end') : null
		}
		el.addEventListener('toggle', onToggle)
		return () => {
			el.removeEventListener('toggle', onToggle)
			release?.()
		}
	}, [])
	return (
		<>
			<button ref={button} type="button" popoverTarget={id} className={TRIGGER}>
				<span className="sr-only">{name}: </span>
				{trigger}
				<ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
			</button>
			<div ref={panel} id={id} popover="auto" role="dialog" aria-label={name} className="invisible fixed m-0 max-h-[min(32rem,calc(100vh-4rem))] w-[min(24rem,calc(100vw-1rem))] overflow-y-auto rounded-lg border bg-popover p-3 text-[13px] text-popover-foreground shadow-lg [inset:auto]">
				{children}
			</div>
		</>
	)
}

/** 900 px and wider: range, repo and harness as three direct controls. */
export function WideFilters(props: FieldProps) {
	return (
		<div className="flex min-w-0 items-center gap-1.5">
			<Popover name="Range" trigger={<><CalendarIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" /><span className="num truncate">{rangeLabel(props.resolved.range, props.today)}</span></>}>
				<FieldTitle>Range</FieldTitle>
				<RangeField {...props} />
			</Popover>
			<Popover name="Repository" trigger={<span className="max-w-40 truncate">{repoLabel(props.resolved.repo)}</span>}>
				<RepoField {...props} />
			</Popover>
			<Popover name="Harness" trigger={<><HarnessDots {...props} /><span className="max-w-44 truncate">{harnessSummary(props)}</span></>}>
				<HarnessField {...props} />
			</Popover>
		</div>
	)
}

/** Under 900 px: one summary button that opens the filters in a bottom sheet. */
export function NarrowFilters(props: FieldProps) {
	const sheet = useRef<HTMLDialogElement>(null)
	const pressedBackdrop = useRef(false)
	// The sheet belongs to the narrow layout: widening past 900 px hides its row, so close it rather than leave the page inert.
	useEffect(() => {
		const wide = matchMedia(WIDE)
		const onChange = () => wide.matches && sheet.current?.close()
		wide.addEventListener('change', onChange)
		return () => wide.removeEventListener('change', onChange)
	}, [])
	return (
		<>
			<button type="button" onClick={() => sheet.current?.showModal()} aria-haspopup="dialog" className={`${TRIGGER} flex-1 max-[900px]:h-[34px]`}>
				<span className="sr-only">Filters: </span>
				<span className="num min-w-0 shrink truncate">{rangeLabel(props.resolved.range, props.today)}</span>
				<span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
				<span className="min-w-[2.5rem] shrink-[2] truncate">{repoLabel(props.resolved.repo)}</span>
				<span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
				<HarnessDots {...props} />
				<span className="sr-only">{harnessSummary(props)}</span>
				<ChevronDownIcon aria-hidden className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
			</button>
			<dialog
				ref={sheet}
				aria-label="Filters"
				// Close only when the press and the release both land on the backdrop: a drag that starts in the sheet and ends outside it keeps the sheet.
				onPointerDown={(e) => (pressedBackdrop.current = onBackdrop(e))}
				onClick={(e) => {
					if (pressedBackdrop.current && onBackdrop(e)) e.currentTarget.close()
					pressedBackdrop.current = false
				}}
				className="m-0 w-full max-w-none overflow-hidden rounded-t-2xl border-t bg-background p-0 text-[13px] text-foreground [inset:auto_0_0_0] backdrop:bg-black/40"
			>
				<div className="max-h-[85vh] overflow-y-auto overscroll-contain px-4 pb-6">
					<div className="sticky top-0 z-10 -mx-4 mb-2 flex items-center justify-between bg-background px-4 pt-4 pb-2">
						<h2 className="text-[15px] font-semibold">Filters</h2>
						<button type="button" onClick={() => sheet.current?.close()} className="h-[34px] rounded-md border px-3 hover:bg-accent">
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
