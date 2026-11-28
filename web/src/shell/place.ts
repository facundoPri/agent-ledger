const GAP = 6
const EDGE = 8

/** Puts a top-layer popover under its trigger (above when there is no room), kept inside the viewport. */
export function placeUnder(trigger: HTMLElement, floating: HTMLElement, align: 'start' | 'end' = 'start'): void {
	const t = trigger.getBoundingClientRect()
	const f = floating.getBoundingClientRect()
	const vw = document.documentElement.clientWidth
	const vh = document.documentElement.clientHeight
	const wanted = align === 'start' ? t.left : t.right - f.width
	const left = Math.max(EDGE, Math.min(wanted, vw - f.width - EDGE))
	const below = t.bottom + GAP
	const top = below + f.height <= vh - EDGE || t.top - GAP - f.height < EDGE ? below : t.top - GAP - f.height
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
