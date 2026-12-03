const GAP = 6
const EDGE = 8

interface Box {
	readonly left: number
	readonly right: number
	readonly top: number
	readonly bottom: number
}

/** Where a popover of `size` goes: under the trigger, above when it does not fit below and does above, inside the viewport. */
export function placement(t: Box, size: { width: number; height: number }, viewport: { width: number; height: number }, align: 'start' | 'end' = 'start'): { left: number; top: number } {
	const wanted = align === 'start' ? t.left : t.right - size.width
	const left = Math.max(EDGE, Math.min(wanted, viewport.width - size.width - EDGE))
	const below = t.bottom + GAP
	const above = t.top - GAP - size.height
	const top = below + size.height <= viewport.height - EDGE || above < EDGE ? below : above
	return { left, top: Math.max(EDGE, Math.min(top, viewport.height - size.height - EDGE)) }
}

/** Puts a top-layer popover under its trigger (above when there is no room), kept inside the viewport. Call it once the popover is shown, so it measures its wrapped size. */
export function placeUnder(trigger: HTMLElement, floating: HTMLElement, align: 'start' | 'end' = 'start'): void {
	const f = floating.getBoundingClientRect()
	const { left, top } = placement(trigger.getBoundingClientRect(), f, { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight }, align)
	floating.style.left = `${Math.round(left)}px`
	floating.style.top = `${Math.round(top)}px`
}

/**
 * Places an open popover and keeps it placed while the panel resizes or scrolls. The popover starts `invisible`, so it
 * never paints at its unplaced position. Returns the cleanup to run when it closes.
 */
export function anchorUnder(trigger: HTMLElement, floating: HTMLElement, align: 'start' | 'end' = 'start'): () => void {
	const place = () => placeUnder(trigger, floating, align)
	place()
	floating.style.visibility = 'visible'
	window.addEventListener('resize', place)
	window.addEventListener('scroll', place, true)
	return () => {
		window.removeEventListener('resize', place)
		window.removeEventListener('scroll', place, true)
		floating.style.visibility = ''
	}
}
