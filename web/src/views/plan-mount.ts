// The Plan cards: plan-chart.js renders HTML and SVG strings; this file owns the DOM around them (hover, keyboard,
// the cap form) the way the old plan.html script did.
import * as chart from '../../../src/plugin/plan-chart.js'
import type { PlanResponse } from '../../../src/plugin/protocol.ts'
import { host } from '../orca.ts'

export type PlanProvider = 'claude' | 'codex'

interface Stop {
	x: number
	y: number
	h: string
	r: [string, string][]
	band?: number
	bw?: number
}

export interface PlanMount {
	setProvider(provider: PlanProvider): void
	refresh(): void
	dispose(): void
}

export function mountPlan(root: HTMLElement, live: HTMLElement, initialProvider: PlanProvider): PlanMount {
	let provider = initialProvider
	let last: PlanResponse | null = null
	let widths: Record<string, number> = {}
	let capDraft: string | null = null
	let capNotice: string | null = null
	const active = new Map<string, number>()
	let rendering = false
	let disposed = false

	function measure(): Record<string, number> {
		const next: Record<string, number> = {}
		for (const plot of root.querySelectorAll<HTMLElement>('.plot[data-chart]')) next[plot.dataset.chart!] = Math.round(plot.clientWidth)
		return next
	}

	function render(): void {
		if (disposed) return
		// A tick re-renders the whole section: keep what the reader is doing (open tables, cap draft, focused chart).
		const openDetails = [...root.querySelectorAll('details')].map((d) => d.open)
		const focused = document.activeElement as HTMLInputElement | null
		const focusChart = (focused?.closest?.('.plot') as HTMLElement | null)?.dataset.chart ?? null
		const focusIndex = focusChart === null ? undefined : active.get(focusChart)
		const capFocused = focused?.name === 'cap' && root.contains(focused)
		const selection = capFocused ? [focused.selectionStart, focused.selectionEnd] : null
		for (const key of [...active.keys()]) if (key !== focusChart) active.delete(key)
		rendering = true
		try {
			for (let pass = 0; pass < 2; pass += 1) {
				root.innerHTML = chart.renderPlan(last, { provider, nowMs: Date.now(), widths, capNotice })
				const measured = measure()
				const changed = Object.keys(measured).some((k) => Math.abs((widths[k] ?? 0) - measured[k]!) > 1)
				widths = { ...widths, ...measured }
				if (!changed) break
			}
			root.querySelectorAll('details').forEach((d, i) => (d.open = openDetails[i] ?? false))
			const cap = root.querySelector<HTMLInputElement>('input[name="cap"]')
			if (cap !== null && capDraft !== null) cap.value = capDraft
			if (cap !== null && capFocused) {
				cap.focus({ preventScroll: true })
				if (selection !== null && selection[0] !== null) cap.setSelectionRange(selection[0], selection[1])
			}
		} finally {
			rendering = false
		}
		if (focusChart !== null) {
			const plot = root.querySelector<HTMLElement>(`.plot[data-chart="${focusChart}"]`)
			if (plot !== null) {
				rendering = true
				try {
					plot.focus({ preventScroll: true })
				} finally {
					rendering = false
				}
				if (focusIndex !== undefined) setActive(plot, focusIndex, { instant: true })
			}
		}
	}

	// Requests run one at a time; a reload asked for while one is queued joins it (see createLoadQueue).
	const queue = chart.createLoadQueue(async (raw: unknown) => {
		const input = raw as { capUsd: number | null } | undefined
		try {
			last = await host.request('plan', input ?? {})
			if (input !== undefined) {
				capNotice = null
				capDraft = null
			}
		} catch (error) {
			const err = error as { message?: string; code?: string }
			const reason = err?.message ?? err?.code ?? 'Error'
			if (input !== undefined) capNotice = `Cap not saved: ${reason}`
			else last = { status: 'error', errorName: err?.code ?? 'Error', plan: last?.plan ?? null, timeZone: last?.timeZone ?? 'UTC' }
		}
		render()
	})
	const load = (input?: { capUsd: number | null }) => queue.load(input)

	const onClick = (event: MouseEvent) => {
		const target = (event.target as HTMLElement).closest('button')
		if (target?.dataset.action === 'clear-cap') void load({ capUsd: null })
	}
	const onInput = (event: Event) => {
		const target = event.target as HTMLInputElement
		if (target.name !== 'cap') return
		capDraft = target.value
		// Editing the amount answers a "Cap not saved" notice; it goes on the next render.
		capNotice = null
	}
	const onSubmit = (event: SubmitEvent) => {
		event.preventDefault()
		const raw = String(new FormData(event.target as HTMLFormElement).get('cap') ?? '').replace(/[$,\s]/g, '')
		const value = Number(raw)
		if (raw === '' || !Number.isFinite(value) || value <= 0) {
			capNotice = 'Cap not saved: enter a positive amount in USD'
			render()
			return
		}
		void load({ capUsd: value })
	}

	function stopsOf(plot: HTMLElement): Stop[] {
		const svg = plot.querySelector<SVGElement>('svg.chart')
		if (svg === null) return []
		try {
			return JSON.parse(svg.dataset.stops ?? '[]') as Stop[]
		} catch {
			return []
		}
	}

	function tipContent(tip: HTMLElement, stop: Stop): void {
		tip.replaceChildren()
		const head = document.createElement('div')
		head.className = 'tip-head'
		head.textContent = stop.h
		tip.append(head)
		for (const [key, text] of stop.r) {
			const row = document.createElement('div')
			row.className = 'tip-row'
			const swatch = document.createElement('span')
			swatch.className = `key ${key}`
			const label = document.createElement('span')
			label.textContent = text
			row.append(swatch, label)
			tip.append(row)
		}
	}

	function setActive(plot: HTMLElement, index: number, { instant = false, announce = false } = {}): void {
		const stops = stopsOf(plot)
		if (stops.length === 0) return
		const i = Math.max(0, Math.min(stops.length - 1, index))
		const stop = stops[i]!
		active.set(plot.dataset.chart!, i)
		const svg = plot.querySelector('svg.chart')!
		const hover = svg.querySelector('g.hover')!
		const line = hover.querySelector('.crosshair')
		if (line !== null) {
			line.setAttribute('x1', String(stop.x))
			line.setAttribute('x2', String(stop.x))
		}
		const dot = hover.querySelector('.hover-dot')
		if (dot !== null) {
			dot.setAttribute('cx', String(stop.x))
			dot.setAttribute('cy', String(stop.y))
		}
		hover.setAttribute('visibility', 'visible')
		const band = svg.querySelector('.band')
		if (band !== null) {
			if (stop.band === undefined) band.setAttribute('visibility', 'hidden')
			else {
				band.setAttribute('x', String(stop.band))
				if (stop.bw !== undefined) band.setAttribute('width', String(stop.bw))
				band.setAttribute('visibility', 'visible')
			}
		}
		const tip = plot.querySelector<HTMLElement>('.tooltip')!
		tipContent(tip, stop)
		tip.classList.toggle('instant', instant)
		tip.classList.add('open')
		const w = tip.offsetWidth
		const h = tip.offsetHeight
		const x = Math.max(0, Math.min(plot.clientWidth - w, stop.x - w / 2))
		const above = stop.y - h - 10
		const y = above >= -4 ? above : stop.y + 12
		tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
		if (announce) live.textContent = [stop.h, ...stop.r.map((r) => r[1])].join(', ')
	}

	function clear(plot: HTMLElement): void {
		active.delete(plot.dataset.chart!)
		plot.querySelector('g.hover')?.setAttribute('visibility', 'hidden')
		plot.querySelector('.band')?.setAttribute('visibility', 'hidden')
		plot.querySelector('.tooltip')?.classList.remove('open', 'instant')
	}

	function nearest(stops: Stop[], px: number): number {
		let best = 0
		for (let i = 1; i < stops.length; i += 1) if (Math.abs(stops[i]!.x - px) < Math.abs(stops[best]!.x - px)) best = i
		return best
	}

	const plotOf = (target: EventTarget | null) => ((target as HTMLElement | null)?.closest?.('.plot') as HTMLElement | null) ?? null

	const onPointerMove = (event: PointerEvent) => {
		const plot = plotOf(event.target)
		for (const other of root.querySelectorAll<HTMLElement>('.plot')) if (other !== plot && active.has(other.dataset.chart!)) clear(other)
		if (plot === null) return
		const stops = stopsOf(plot)
		if (stops.length === 0) return
		const px = event.clientX - plot.getBoundingClientRect().left
		const i = nearest(stops, px)
		if (active.get(plot.dataset.chart!) !== i) setActive(plot, i, { instant: active.has(plot.dataset.chart!) })
	}
	const onPointerLeave = () => {
		for (const plot of root.querySelectorAll<HTMLElement>('.plot')) if (plot !== document.activeElement) clear(plot)
	}
	const onFocusIn = (event: FocusEvent) => {
		if (rendering) return
		const plot = plotOf(event.target)
		if (plot === null || plot !== event.target || active.has(plot.dataset.chart!)) return
		// Focus starts at "now": the last reading, or today's day.
		const stops = stopsOf(plot)
		const isProjection = (s: Stop) => String(s.r[0]?.[0] ?? '').startsWith('projection')
		const nowIndex = Math.max(0, stops.findIndex(isProjection) - 1)
		setActive(plot, stops.some(isProjection) ? nowIndex : stops.length - 1, { instant: true, announce: true })
	}
	const onFocusOut = (event: FocusEvent) => {
		if (rendering) return
		const plot = plotOf(event.target)
		if (plot !== null && plot === event.target) clear(plot)
	}
	const onKeyDown = (event: KeyboardEvent) => {
		const plot = plotOf(event.target)
		if (plot === null || plot !== event.target) return
		const stops = stopsOf(plot)
		const at = active.get(plot.dataset.chart!) ?? 0
		const moves: Record<string, number> = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: stops.length - 1 }
		if (event.key in moves) {
			event.preventDefault()
			setActive(plot, moves[event.key]!, { instant: true, announce: true })
		} else if (event.key === 'Escape') clear(plot)
	}

	root.addEventListener('click', onClick)
	root.addEventListener('input', onInput)
	root.addEventListener('submit', onSubmit)
	root.addEventListener('pointermove', onPointerMove)
	root.addEventListener('pointerleave', onPointerLeave)
	root.addEventListener('focusin', onFocusIn)
	root.addEventListener('focusout', onFocusOut)
	root.addEventListener('keydown', onKeyDown)

	let lastWidth = 0
	let frame = 0
	const resize = new ResizeObserver((entries) => {
		const width = Math.round(entries[0]!.contentRect.width)
		if (width === lastWidth) return
		lastWidth = width
		cancelAnimationFrame(frame)
		frame = requestAnimationFrame(() => render())
	})
	resize.observe(root)

	const changed = host.on('plan.changed', () => void load())
	const theme = host.onTheme(() => render())
	// Status lines say "in 2h 10m": re-render each minute so they stay true without a new reading.
	const tick = setInterval(() => render(), 60_000)
	render()
	void load()

	return {
		setProvider(next) {
			if (next === provider) return
			provider = next
			active.clear()
			render()
		},
		refresh: () => void load(),
		dispose() {
			disposed = true
			clearInterval(tick)
			cancelAnimationFrame(frame)
			resize.disconnect()
			changed.dispose()
			theme.dispose()
			root.removeEventListener('click', onClick)
			root.removeEventListener('input', onInput)
			root.removeEventListener('submit', onSubmit)
			root.removeEventListener('pointermove', onPointerMove)
			root.removeEventListener('pointerleave', onPointerLeave)
			root.removeEventListener('focusin', onFocusIn)
			root.removeEventListener('focusout', onFocusOut)
			root.removeEventListener('keydown', onKeyDown)
		},
	}
}
