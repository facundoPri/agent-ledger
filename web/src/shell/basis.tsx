import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { rangeLabel, type DayRange, type IsoDay } from './filters'
import { anchorUnder } from './place'

/** How a number was obtained (design.md, section 5). `exact` draws no mark; as a kind it only gives an exact figure the explanation it needs (a formula). `missing`: there is no number, and the mark says why. `term`: not a number's basis, a word or chip that carries its definition. */
export type BasisKind = 'exact' | 'allocated' | 'estimated' | 'ceiling' | 'floor' | 'noPrice' | 'sample' | 'term' | 'missing'

interface BasisProps {
	readonly kind: BasisKind
	/** What the mark means here. Required: a mark without its explanation is noise. */
	readonly explain: string
	readonly children: ReactNode
	readonly className?: string
}

/**
 * The one mark that says "this number is not exact". The dotted underline means it has an explanation, which opens
 * on hover, on keyboard focus, and on tap; a second tap, Escape, or a tap elsewhere closes it.
 */
export function Basis({ kind, explain, children, className }: BasisProps) {
	const id = useId()
	const trigger = useRef<HTMLButtonElement>(null)
	const tip = useRef<HTMLDivElement>(null)
	const [hover, setHover] = useState(false)
	const [focus, setFocus] = useState(false)
	const [pinned, setPinned] = useState(false)
	const open = hover || focus || pinned

	useEffect(() => {
		const el = tip.current
		if (el === null || typeof el.showPopover !== 'function') return
		if (!open) return
		el.showPopover()
		const release = anchorUnder(trigger.current!, el)
		return () => {
			release()
			if (el.matches(':popover-open')) el.hidePopover()
		}
	}, [open])

	useEffect(() => {
		if (!pinned) return
		const onDown = (event: PointerEvent) => {
			if (!trigger.current?.contains(event.target as Node)) setPinned(false)
		}
		document.addEventListener('pointerdown', onDown)
		return () => document.removeEventListener('pointerdown', onDown)
	}, [pinned])

	return (
		<>
			<button
				ref={trigger}
				type="button"
				aria-describedby={id}
				data-basis={kind}
				className={cn('inline cursor-help rounded-sm text-inherit underline decoration-current/50 decoration-dotted underline-offset-[3px] focus-visible:outline-2', kind === 'sample' && 'rounded-full bg-muted px-1.5 py-px text-muted-foreground', className)}
				onPointerEnter={(e) => e.pointerType === 'mouse' && setHover(true)}
				onPointerLeave={(e) => e.pointerType === 'mouse' && setHover(false)}
				onFocus={(e) => setFocus(e.currentTarget.matches(':focus-visible'))}
				onBlur={() => {
					setFocus(false)
					setPinned(false)
				}}
				onClick={() => setPinned((p) => !p)}
				onKeyDown={(e) => {
					if (e.key !== 'Escape') return
					setFocus(false)
					setPinned(false)
					setHover(false)
				}}
			>
				<Glyph kind={kind} />
				{children}
			</button>
			<div ref={tip} id={id} role="tooltip" popover="manual" className="invisible fixed m-0 w-max max-h-[calc(100vh-16px)] max-w-[min(280px,calc(100vw-16px))] overflow-x-hidden overflow-y-auto rounded-md bg-foreground px-2.5 py-1.5 text-left text-xs leading-snug font-normal tracking-normal whitespace-normal text-background shadow-md [inset:auto]">
				{explain}
			</div>
		</>
	)
}

function Glyph({ kind }: { kind: BasisKind }) {
	if (kind === 'estimated') return <span aria-hidden>~</span>
	if (kind === 'ceiling') return <span aria-hidden>≤</span>
	if (kind === 'floor') return <span aria-hidden>≥</span>
	if (kind === 'noPrice') return <span aria-hidden className="mr-1 inline-block size-2 rounded-full border border-dotted border-current align-[0.05em]" />
	return null
}

/** Data kept by day under a window preset (tool calls, skill runs): it counts the whole days the window touches. */
export function WholeDays({ range, today }: { range: DayRange; today: IsoDay }) {
	return (
		<Basis kind="sample" explain={`Kept by day, so this counts all of ${rangeLabel({ from: range.from, to: range.to }, today)}.`}>
			whole days
		</Basis>
	)
}
