// Pure rendering for the Plan panel: view data in, HTML and SVG strings out. No DOM access, so Node tests import it.
// Charts render at the plot's real pixel width (viewBox = width x height), so text and strokes never scale.

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export const MAX_MARKERS = 12
export const MIN_WIDTH = 220
export const DEFAULT_WIDTH = 320

/** Height and padding per chart kind, in CSS pixels. */
export const CHART = {
	window: { height: 184, top: 16, right: 12, bottom: 24, left: 34 },
	/** The weekly burndown leaves 10 px more below its baseline for the strip of 5 h windows. */
	weekly: { height: 194, top: 16, right: 12, bottom: 34, left: 34 },
	cumulative: { height: 184, top: 16, right: 12, bottom: 24, left: 46 },
	daily: { height: 132, top: 10, right: 12, bottom: 24, left: 46 },
}

const MAX_BAR_WIDTH = 24
const MIN_BAR_HEIGHT = 2

export function escapeHtml(text) {
	return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

// ---------- time zone ----------

const FORMATS = new Map()
function fmt(timeZone, key, options) {
	const id = `${timeZone}|${key}`
	let f = FORMATS.get(id)
	if (f === undefined) FORMATS.set(id, (f = new Intl.DateTimeFormat(key.startsWith('gb') ? 'en-GB' : 'en-US', { timeZone, ...options })))
	return f
}

const partsFmt = (tz) => fmt(tz, 'us-parts', { hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })

function zonedParts(ms, timeZone) {
	const out = {}
	for (const part of partsFmt(timeZone).formatToParts(new Date(ms))) if (part.type !== 'literal') out[part.type] = Number(part.value)
	return out
}

/** Local wall-clock minus UTC at instant `ms`. */
export function offsetAt(ms, timeZone) {
	const p = zonedParts(ms, timeZone)
	return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
}

const dateNum = (p) => p.year * 10_000 + p.month * 100 + p.day

/**
 * The first instant of local date `year-month-day` (month 1-12; day may overflow, Date.UTC normalizes). Tries the offsets
 * on either side of a DST change; where the change skips midnight itself, the day starts at the transition, found by
 * bisection.
 */
export function localMidnight(year, month, day, timeZone) {
	const wall = Date.UTC(year, month - 1, day)
	const n = new Date(wall)
	const target = n.getUTCFullYear() * 10_000 + (n.getUTCMonth() + 1) * 100 + n.getUTCDate()
	const candidates = [wall - offsetAt(wall - DAY_MS, timeZone), wall - offsetAt(wall + DAY_MS, timeZone)]
	const starts = candidates.filter((c) => dateNum(zonedParts(c, timeZone)) === target && dateNum(zonedParts(c - 1000, timeZone)) < target)
	if (starts.length > 0) return Math.min(...starts)
	let lo = Math.min(...candidates) - 3 * HOUR_MS
	let hi = Math.max(...candidates) + 3 * HOUR_MS
	while (hi - lo > 1000) {
		const mid = Math.floor((lo + hi) / 2000) * 1000
		if (dateNum(zonedParts(mid, timeZone)) < target) lo = mid
		else hi = mid
	}
	return hi
}

const dayKey = (ms, timeZone) => fmt(timeZone, 'ca-day', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))

export function clock(ms, nowMs, timeZone) {
	const time = fmt(timeZone, 'gb-time', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms))
	if (dayKey(ms, timeZone) === dayKey(nowMs, timeZone)) return time
	return `${fmt(timeZone, 'us-weekday', { weekday: 'short' }).format(new Date(ms))} ${time}`
}

/** `Thu, Nov 26`. */
export function dayLabel(ms, timeZone) {
	return fmt(timeZone, 'us-day', { weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ms))
}

export function duration(ms) {
	const minutes = Math.max(0, Math.round(ms / 60_000))
	if (minutes < 60) return `${minutes}m`
	const hours = Math.floor(minutes / 60)
	if (hours < 48) return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
	return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

// ---------- numbers ----------

const pct = (v) => (v === null || v === undefined ? 'n/a' : `${Math.round(v)}%`)
const rate = (v, unit) => (v === null || v === undefined ? 'n/a' : `${v < 10 ? v.toFixed(1) : Math.round(v)}${unit}`)
export const usd = (v) => (v === null || v === undefined ? 'n/a' : v < 100 ? `$${v.toFixed(2)}` : `$${Math.round(v).toLocaleString('en-US')}`)
const cents = (v) => `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** The smallest step from {1, 2, 2.5, 5} x 10^n at or above `raw`. */
export function niceStep(raw) {
	if (!(raw > 0)) return 1
	const p = 10 ** Math.floor(Math.log10(raw))
	for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw - 1e-9) return m * p
	return 10 * p
}

/** Dollar ticks from $0 in about three nice steps; one label format for the whole axis. */
export function dollarTicks(max) {
	const step = niceStep(Math.max(max, 1) / 3)
	const top = Math.ceil(Math.max(max, 1) / step - 1e-9) * step
	const ticks = []
	for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v)
	const label = step % 1000 === 0 ? (v) => (v === 0 ? '$0' : `$${v / 1000}k`) : step < 1 ? (v) => `$${v.toFixed(2)}` : (v) => `$${Math.round(v).toLocaleString('en-US')}`
	return ticks.map((v) => ({ value: v, label: label(v) }))
}

// ---------- geometry ----------

function scale(domain, range) {
	const [d0, d1] = domain
	const [r0, r1] = range
	return (v) => (d1 === d0 ? r0 : r0 + ((v - d0) / (d1 - d0)) * (r1 - r0))
}

const f1 = (v) => v.toFixed(1)

function path(points, x, y) {
	return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${f1(x(p.at))},${f1(y(p.value))}`).join(' ')
}

function frame(kind, width) {
	const box = CHART[kind]
	const w = Math.max(MIN_WIDTH, Math.round(width ?? DEFAULT_WIDTH))
	return { ...box, width: w, plotLeft: box.left, plotRight: w - box.right, plotTop: box.top, plotBottom: box.height - box.bottom }
}

/**
 * Local-time x ticks: the smallest step from `steps` whose labels sit at least `minPx` apart. Hour steps align to local
 * hours (half-hour zones included), day steps to local midnight.
 */
export function timeTicks(x0, x1, plotWidth, timeZone, kind) {
	const span = x1 - x0
	if (!(span > 0)) return []
	const options = kind === 'hours' ? { steps: [1, 2, 3, 6], unit: HOUR_MS, minPx: 44 } : { steps: [1, 2, 3, 7], unit: DAY_MS, minPx: 40 }
	const stepN = options.steps.find((s) => (plotWidth * s * options.unit) / span >= options.minPx) ?? options.steps.at(-1)
	const ticks = []
	if (kind === 'hours') {
		const step = stepN * HOUR_MS
		// Align in local wall time, then map back to the instant.
		let wall = Math.ceil((x0 + offsetAt(x0, timeZone)) / step) * step
		for (let guard = 0; guard < 200; guard += 1, wall += step) {
			const at = wall - offsetAt(wall - offsetAt(x0, timeZone), timeZone)
			if (at > x1) break
			// A wall hour that a DST change skips maps onto another hour: leave it out rather than label it twice.
			if (at < x0 || zonedParts(at, timeZone).hour !== new Date(wall).getUTCHours() || at === ticks.at(-1)?.at) continue
			ticks.push({ at, label: fmt(timeZone, 'gb-hour', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at)) })
		}
		return ticks
	}
	const start = zonedParts(x0, timeZone)
	for (let i = 0, n = 0; n < 400; n += 1) {
		const at = localMidnight(start.year, start.month, start.day + n, timeZone)
		if (at > x1) break
		if (at < x0) continue
		if (i % stepN === 0) ticks.push({ at, label: fmt(timeZone, 'us-weekday', { weekday: 'short' }).format(new Date(at)) })
		i += 1
	}
	return ticks
}

/** Day-of-month ticks for a month axis: step 1, 2, 5 or 7 days; the first label names the month. */
export function monthTicks(daysInMonth, plotWidth, monthLabel) {
	const slot = plotWidth / daysInMonth
	const step = [1, 2, 5, 7].find((s) => slot * s >= 28) ?? 7
	const days = []
	if (step === 5) {
		days.push(1)
		for (let d = 5; d <= daysInMonth; d += 5) days.push(d)
	} else for (let d = 1; d <= daysInMonth; d += step) days.push(d)
	// "Nov 1" is about twice as wide as a day number: keep the next label clear of it.
	return days.filter((day) => day === 1 || (day - 1) * slot >= 40).map((day) => ({ day, label: day === 1 ? `${monthLabel} 1` : String(day) }))
}

/**
 * The remaining-percent line the burndown plots, with the projections from now: the current pace (60 min for the 5 h
 * window, 24 h for the weekly one) and, for the weekly window, the average pace since it opened.
 */
export function burndownGeometry(window) {
	if (window.current === null || window.startsAt === null || window.resetsAt === null) return null
	const x0 = window.startsAt
	const x1 = window.resetsAt
	const measured = window.points.filter((p) => p.basis === 'exact' || p === window.points[0])
	const lastMeasured = measured.at(-1)
	const estimated = window.current.basis === 'exact' ? [] : [lastMeasured, window.current].filter(Boolean)
	const project = (pace) => {
		if (window.status === 'exhausted' || pace === null || pace === undefined) return []
		const remaining = 100 - window.current.usedPercent
		const endAt = pace > 0 ? Math.min(x1, window.current.at + (remaining / pace) * HOUR_MS) : x1
		const endUsed = Math.min(100, window.current.usedPercent + Math.max(0, pace) * ((endAt - window.current.at) / HOUR_MS))
		return [window.current, { at: endAt, usedPercent: endUsed }]
	}
	const projection = project(window.pace.currentPctPerHour)
	// The engine projects the average only for a calibrated, live reading; draw it only when it did.
	const averaged = window.averageExhaustsAt != null || window.averageProjectedAtResetPercent != null
	const average = window.windowMinutes === 10080 && averaged ? project(window.pace.averagePctPerHour) : []
	return { x0, x1, measured, estimated, projection, average, ideal: [{ at: x0, usedPercent: 0 }, { at: x1, usedPercent: 100 }] }
}

const BASIS_WORD = { exact: 'measured', estimated: 'estimated', held: 'last reading' }

/** The projections a window draws: `key` is its CSS class and tooltip key, `name` its words. */
function projectionsOf(window, g) {
	const weekly = window.windowMinutes === 10080
	const out = []
	if (g.projection.length === 2) out.push({ key: 'projection', name: weekly ? '24 h pace' : '60 min pace', line: g.projection, exhaustsAt: window.exhaustsAt })
	if (g.average.length === 2) out.push({ key: 'projection avg', name: 'window average', line: g.average, exhaustsAt: window.averageExhaustsAt })
	return out
}

/** Run-outs within this much of each other read as one. */
const SAME_RUN_OUT_MS = HOUR_MS

const winDay = (ms, timeZone) => fmt(timeZone, 'us-weekday', { weekday: 'short' }).format(new Date(ms))
const winClock = (ms, timeZone) => fmt(timeZone, 'gb-time', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms))

/** Tooltip rows of one 5 h window: when it ran, and what it cost the weekly window. */
export function fiveHourWindowRows(w, timeZone) {
	const sameDay = dayKey(w.startsAt, timeZone) === dayKey(w.endsAt, timeZone)
	const when = `5 h window ${winDay(w.startsAt, timeZone)} ${winClock(w.startsAt, timeZone)} – ${sameDay ? '' : `${winDay(w.endsAt, timeZone)} `}${winClock(w.endsAt, timeZone)}${w.open ? ' · open' : ''}`
	// The weekly share comes from local spend or interpolated weekly readings, an estimate either way.
	const approx = '~'
	const weekly =
		w.weeklyUsedPercent === null ? 'weekly use n/a' : w.weeklyUsedPercent > 0 && w.weeklyUsedPercent < 0.5 ? `<1% of weekly` : `${approx}${Math.round(w.weeklyUsedPercent)}% of weekly`
	const parts = [weekly, ...(w.peakFiveHourPercent === null ? [] : [`5 h peak ${Math.round(w.peakFiveHourPercent)}%`]), w.basis]
	const key = ['win', ...(w.basis === 'exact' ? [] : ['est']), ...(w.open ? ['open'] : [])].join(' ')
	return [
		[key, when],
		[key, parts.join(' · ')],
	]
}

/**
 * Hover and keyboard stops of a window chart: readings, now, then each projection to its end, every 30 min (5 h) or 6 h
 * (weekly) plus each run-out. A stop inside a 5 h window carries that window's rows; a window no stop falls in gets one
 * of its own at its midpoint. Times in ms; `win` is the 5 h window a stop falls in.
 */
export function windowStops(window, nowMs, timeZone, fiveHourWindows = []) {
	const g = burndownGeometry(window)
	if (g === null) return []
	const even = (at) => Math.max(0, Math.min(100, 100 - ((at - g.x0) / (g.x1 - g.x0)) * 100))
	const evenRow = (at) => ['ideal', `${Math.round(even(at))}% even pace`]
	const header = (at) => (window.windowMinutes === 300 ? clock(at, nowMs, timeZone) : `${winDay(at, timeZone)} ${winClock(at, timeZone)}`)
	const stops = []
	const past = [...g.measured.filter((p) => p.at < window.current.at), window.current]
	for (const p of past) {
		const basis = p.basis ?? 'exact'
		stops.push({ at: p.at, value: 100 - p.usedPercent, header: header(p.at), rows: [[basis === 'exact' ? 'measured' : 'estimated', `${basis === 'exact' ? '' : '~'}${pct(100 - p.usedPercent)} left · ${BASIS_WORD[basis]}`], evenRow(p.at)] })
	}
	const projections = projectionsOf(window, g)
	if (projections.length > 0) {
		const from = window.current.at
		const until = Math.max(...projections.map((p) => p.line[1].at))
		const every = window.windowMinutes === 300 ? 30 * MINUTE_MS : 6 * HOUR_MS
		const times = new Set()
		for (let at = Math.ceil((from + 1) / every) * every; at < until; at += every) times.add(at)
		for (const p of projections) times.add(p.line[1].at)
		const named = projections.length > 1
		for (const at of [...times].sort((a, b) => a - b)) {
			const rows = []
			let value = null
			for (const p of projections) {
				const [a, b] = p.line
				if (at <= b.at) {
					const used = a.usedPercent + ((b.usedPercent - a.usedPercent) * (at - a.at)) / Math.max(1, b.at - a.at)
					rows.push([p.key, `~${pct(100 - used)} left · ${p.name}`])
					// The hover dot follows the first projection until it runs out, then the next.
					if (value === null) value = 100 - used
				} else rows.push([p.key, `Out · ${p.name}`])
			}
			rows.push(evenRow(at))
			for (const p of projections) if (p.exhaustsAt !== null && p.line[1].at === at) rows.push(['critical', named ? `⚠ Out · ${p.name}` : '⚠ Out'])
			stops.push({ at, value: value ?? 0, header: header(at), rows })
		}
	}
	if (fiveHourWindows.length === 0) return stops
	// Remaining % on the drawn line at a past instant, for a window's own stop.
	const lineAt = (at) => {
		let prev = past[0]
		for (const p of past) {
			if (p.at >= at) {
				const t = p.at === prev.at ? 0 : (at - prev.at) / (p.at - prev.at)
				return 100 - (prev.usedPercent + t * (p.usedPercent - prev.usedPercent))
			}
			prev = p
		}
		return 100 - prev.usedPercent
	}
	const inside = (w, at) => w.startsAt <= at && at < w.endsAt
	for (const w of fiveHourWindows) {
		const last = Math.min(w.endsAt, nowMs)
		// A stop exactly at the end belongs to the next window, so it does not count here.
		if (!stops.some((s) => inside(w, s.at))) {
			const at = Math.round((Math.max(w.startsAt, g.x0) + last) / 2)
			stops.push({ at, value: lineAt(at), header: header(at), rows: [] })
		}
	}
	stops.sort((a, b) => a.at - b.at)
	return stops.map((s) => {
		const w = fiveHourWindows.find((f) => inside(f, s.at)) ?? (s.rows.length === 0 ? fiveHourWindows.find((f) => s.at >= f.startsAt && s.at <= f.endsAt) : undefined)
		return w === undefined ? s : { ...s, rows: [...s.rows, ...fiveHourWindowRows(w, timeZone)], win: w }
	})
}

/** End of day `day` of the budget month: the next local midnight, so 23 h and 25 h days end right. */
function dayEnd(budget, year, month, day, timeZone) {
	return day === budget.daysInMonth ? budget.monthEndsAt : localMidnight(year, month, day + 1, timeZone)
}

/** Stops of the cumulative chart: one per day of the month; days after today carry the cadence projection. */
export function cumulativeStops(budget, nowMs, timeZone) {
	const stops = []
	const capRow = budget.capUsd === null ? [] : [['cap', `Cap ${usd(budget.capUsd)}`]]
	const [y, m] = budget.month.split('-').map(Number)
	for (const [i, d] of budget.days.entries()) {
		const at = Math.min(dayEnd(budget, y, m, i + 1, timeZone), nowMs)
		stops.push({ at, value: d.cumulativeUsd, header: dayLabel(d.startsAt, timeZone), rows: [['measured', `${usd(d.cumulativeUsd)} total`], ['bar', `${cents(d.spentUsd)} that day`], ...capRow] })
	}
	for (let day = budget.days.length + 1; day <= budget.daysInMonth; day += 1) {
		const startsAt = localMidnight(y, m, day, timeZone)
		const at = dayEnd(budget, y, m, day, timeZone)
		const value = budget.spentUsd + budget.cadenceUsdPerDay * ((at - nowMs) / DAY_MS)
		stops.push({ at, value, header: dayLabel(startsAt, timeZone), rows: [['projection', `~${usd(value)} projected`], ...capRow] })
	}
	return stops
}

// ---------- SVG parts ----------

function svgOpen(kind, f, label, stops, extra = '') {
	const data = escapeHtml(JSON.stringify(stops))
	return `<svg class="chart" width="${f.width}" height="${f.height}" viewBox="0 0 ${f.width} ${f.height}" role="img" aria-label="${escapeHtml(label)}" data-kind="${kind}" data-stops="${data}"${extra}>`
}

/** Crosshair and dot for lines; bars get neither, their band marks the day. */
function hoverLayer(f, kind = 'line') {
	if (kind === 'bars') return '<g class="hover" visibility="hidden"></g>'
	return `<g class="hover" visibility="hidden"><line class="crosshair" x1="0" x2="0" y1="${f.plotTop}" y2="${f.plotBottom}"/><circle class="hover-dot" r="4" cx="0" cy="0"/></g>`
}

function gradient(id) {
	return `<defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop class="area-top" offset="0"/><stop class="area-bottom" offset="1"/></linearGradient></defs>`
}

function yGrid(f, ticks, y) {
	return ticks
		.map((t) => `<line class="grid" x1="${f.plotLeft}" x2="${f.plotRight}" y1="${f1(y(t.value))}" y2="${f1(y(t.value))}"/><text class="axis" x="${f.plotLeft - 6}" y="${f1(y(t.value) + 3.5)}" text-anchor="end">${escapeHtml(t.label)}</text>`)
		.join('')
}

function xLabels(f, ticks, x) {
	return ticks
		.map((t, i) => {
			const px = x(t.at)
			const anchor = i === 0 && px - f.plotLeft < 16 ? 'start' : px > f.plotRight - 16 ? 'end' : 'middle'
			return `<text class="axis" x="${f1(px)}" y="${f.height - 7}" text-anchor="${anchor}">${escapeHtml(t.label)}</text>`
		})
		.join('')
}

/**
 * Burndown of one window: remaining % from the window start to the reset, at `width` pixels. The weekly window adds its
 * window-average projection and the strip of 5 h windows under its baseline.
 * @param {any} window
 * @param {{ nowMs: number, timeZone: string, title: string, width?: number, id?: string, fiveHourWindows?: any[] }} options
 */
export function renderBurndownSvg(window, { nowMs, timeZone, title, width, id = 'window', fiveHourWindows = [] }) {
	const g = burndownGeometry(window)
	if (g === null) return ''
	const weekly = window.windowMinutes === 10080
	const f = frame(weekly ? 'weekly' : 'window', width)
	const x = scale([g.x0, g.x1], [f.plotLeft, f.plotRight])
	const y = scale([0, 100], [f.plotBottom, f.plotTop])
	const remaining = (p) => ({ at: p.at, value: 100 - p.usedPercent })
	const yTicks = [0, 25, 50, 75, 100].map((v) => ({ value: v, label: v === 100 ? '100%' : String(v) }))
	const ticks = timeTicks(g.x0, g.x1, f.plotRight - f.plotLeft, timeZone, weekly ? 'days' : 'hours')
	const cur = window.current
	const nowX = x(Math.min(Math.max(cur.at, g.x0), g.x1))
	const curY = y(100 - cur.usedPercent)
	const line = [...g.measured.map(remaining), ...(g.estimated.length === 2 ? [remaining(cur)] : [])]
	const projections = projectionsOf(window, g)
	const named = projections.length > 1

	// Run-out markers: one per projection that runs out, merged when they land within the hour.
	const outs = projections.filter((p) => p.exhaustsAt !== null).map((p) => ({ at: p.exhaustsAt, name: p.name === '24 h pace' ? '24 h' : p.name === 'window average' ? 'avg' : null })).sort((a, b) => a.at - b.at)
	const markers = []
	for (const o of outs) {
		const prev = markers.at(-1)
		if (prev !== undefined && o.at - prev.at <= SAME_RUN_OUT_MS) prev.merged = true
		else markers.push({ ...o, merged: false })
	}
	for (const [i, m] of markers.entries()) {
		m.x = x(m.at)
		// A second label closer than 120 px would collide: the later run-out keeps its rule and dot only.
		m.labelled = i === 0 || m.x - markers[0].x >= 120
		m.label = `⚠ ${clock(m.at, nowMs, timeZone)}${named && !m.merged && m.name !== null ? ` · ${m.name}` : ''}`
	}

	const parts = [gradient(`area-${id}`), yGrid(f, yTicks, y), xLabels(f, ticks, x)]
	const openWin = fiveHourWindows.find((w) => w.open)
	if (weekly && fiveHourWindows.length > 0) {
		if (openWin !== undefined) {
			const left = Math.max(f.plotLeft, x(openWin.startsAt))
			parts.push(`<rect class="win-col" x="${f1(left)}" y="${f.plotTop}" width="${f1(Math.max(1, Math.min(f.plotRight, x(Math.min(openWin.endsAt, g.x1))) - left))}" height="${f.plotBottom - f.plotTop}"/>`)
		}
		parts.push(`<rect class="band" visibility="hidden" x="0" y="${f.plotTop}" width="0" height="${f.plotBottom - f.plotTop}"/>`)
	}
	parts.push(
		`<path class="area" fill="url(#area-${id})" d="${path(line, x, y)} L${f1(nowX)},${f1(f.plotBottom)} L${f1(x(g.x0))},${f1(f.plotBottom)} Z"/>`,
		`<path class="ideal" d="${path(g.ideal.map(remaining), x, y)}"/>`,
		`<line class="now" x1="${f1(nowX)}" x2="${f1(nowX)}" y1="${f.plotTop}" y2="${f.plotBottom}"/>`,
	)
	if (!markers.some((m) => m.labelled && Math.abs(m.x - nowX) <= 64)) parts.push(`<text class="axis now-label" x="${f1(nowX)}" y="${f.plotTop - 5}" text-anchor="middle">now</text>`)
	parts.push(`<path class="measured" d="${path(g.measured.map(remaining), x, y)}"/>`)
	if (g.estimated.length === 2) parts.push(`<path class="estimated" d="${path(g.estimated.map(remaining), x, y)}"/>`)
	for (const p of projections) parts.push(`<path class="${p.key}" d="${path(p.line.map(remaining), x, y)}"/>`)
	// End labels name the two projections where they stop short of a run-out; omitted when the ends nearly touch.
	if (named) {
		const ends = projections.map((p) => ({ p, ex: x(p.line[1].at), ey: y(100 - p.line[1].usedPercent) }))
		if (Math.abs(ends[0].ey - ends[1].ey) >= 12)
			for (const e of ends) if (e.p.exhaustsAt === null) parts.push(`<text class="axis proj-label" x="${f1(e.ex)}" y="${f1(e.ey - 4)}" text-anchor="end">${e.p.name === '24 h pace' ? '24 h' : 'avg'}</text>`)
	}
	// Markers only on a sparse line: a week of hourly readings would turn the line into beads.
	if (g.measured.length <= MAX_MARKERS) for (const p of g.measured.slice(1)) if (p.at < cur.at) parts.push(`<circle class="dot" cx="${f1(x(p.at))}" cy="${f1(y(100 - p.usedPercent))}" r="3"/>`)
	for (const m of markers) {
		parts.push(`<line class="critical-rule" x1="${f1(m.x)}" x2="${f1(m.x)}" y1="${f.plotTop}" y2="${f.plotBottom}"/>`)
		parts.push(`<circle class="critical" cx="${f1(m.x)}" cy="${f1(y(0))}" r="4.5"/>`)
		if (m.labelled) {
			const anchor = m.x > f.plotRight - 60 ? 'end' : m.x < f.plotLeft + 40 ? 'start' : 'middle'
			parts.push(`<text class="critical-label" x="${f1(m.x)}" y="${f.plotTop - 5}" text-anchor="${anchor}">${escapeHtml(m.label)}</text>`)
		}
	}
	parts.push(`<circle class="${cur.basis === 'exact' ? 'dot current' : 'dot current hollow'}" cx="${f1(nowX)}" cy="${f1(curY)}" r="4.5"/>`)
	const curLabel = `${Math.round(100 - cur.usedPercent)}% left${cur.basis === 'exact' ? '' : ' est.'}`
	const firstRule = markers[0]?.x ?? null
	const flip = nowX > f.plotRight - 96 || (firstRule !== null && firstRule > nowX && firstRule - nowX < 96)
	const labelY = Math.min(f.plotBottom - 4, Math.max(f.plotTop + 10, curY - 9))
	parts.push(`<text class="label" x="${f1(nowX + (flip ? -9 : 9))}" y="${f1(labelY)}" text-anchor="${flip ? 'end' : 'start'}">${escapeHtml(curLabel)}</text>`)
	if (weekly) parts.push(fiveHourStrip(fiveHourWindows, f, x))
	parts.push(hoverLayer(f))
	const stops = windowStops(window, nowMs, timeZone, weekly ? fiveHourWindows : []).map((s) => {
		const stop = { x: +f1(x(s.at)), y: +f1(y(s.value)), h: s.header, r: s.rows }
		if (s.win === undefined) return stop
		const left = Math.max(f.plotLeft, x(s.win.startsAt))
		return { ...stop, band: +f1(left), bw: +f1(Math.max(1, Math.min(f.plotRight, x(Math.min(s.win.endsAt, g.x1))) - left)) }
	})
	return `${svgOpen('window', f, title, stops)}${parts.join('')}</svg>`
}

/** One mark per 5 h window under the weekly baseline: solid when a sample named it, dotted when estimated, stronger when open. */
function fiveHourStrip(windows, f, x) {
	return windows
		.map((w) => {
			const left = Math.max(f.plotLeft, x(w.startsAt))
			const right = Math.min(f.plotRight, x(w.endsAt))
			const width = Math.max(3, right - left - 1)
			const data = `data-start="${w.startsAt}" data-end="${w.endsAt}" data-basis="${w.basis}" data-open="${w.open}"`
			const cls = `win${w.basis === 'exact' ? '' : ' est'}${w.open ? ' open' : ''}`
			if (w.basis === 'exact') {
				const top = f.plotBottom + (w.open ? 6 : 7)
				return `<rect class="${cls}" x="${f1(left)}" y="${top}" width="${f1(width)}" height="${w.open ? 7 : 5}" rx="1" ${data}/>`
			}
			const mid = f.plotBottom + 9.5
			return `<line class="${cls}" x1="${f1(left + 1)}" x2="${f1(left + width - 1)}" y1="${mid}" y2="${mid}" ${data}/>`
		})
		.join('')
}

/**
 * Cumulative month spend against the cap, with the cadence projection to the month end.
 * @param {any} budget
 * @param {{ nowMs: number, timeZone: string, width?: number }} options
 */
export function renderCumulativeSvg(budget, { nowMs, timeZone, width }) {
	const f = frame('cumulative', width)
	const x0 = budget.monthStartsAt
	const x1 = budget.monthEndsAt
	const ticks = dollarTicks(Math.max(budget.capUsd ?? 0, budget.projectedMonthEndUsd, budget.spentUsd) * 1.04)
	const yMax = ticks.at(-1).value
	const x = scale([x0, x1], [f.plotLeft, f.plotRight])
	const y = scale([0, yMax], [f.plotBottom, f.plotTop])
	const monthName = fmt(timeZone, 'us-month', { month: 'short' }).format(new Date(x0 + DAY_MS / 2))
	const [yy, mm] = budget.month.split('-').map(Number)
	const xTicks = monthTicks(budget.daysInMonth, f.plotRight - f.plotLeft, monthName).map((t) => ({ at: localMidnight(yy, mm, t.day, timeZone), label: t.label }))
	const line = [{ at: x0, value: 0 }, ...budget.days.map((d, i) => ({ at: Math.min(dayEnd(budget, yy, mm, i + 1, timeZone), nowMs), value: d.cumulativeUsd }))]
	const nowX = x(Math.min(nowMs, x1))
	const parts = [gradient('area-cumulative'), yGrid(f, ticks, y), xLabels(f, xTicks, x)]
	if (budget.capUsd !== null) {
		parts.push(`<path class="ideal" d="${path([{ at: x0, value: 0 }, { at: x1, value: budget.capUsd }], x, y)}"/>`)
		parts.push(`<line class="cap" x1="${f.plotLeft}" x2="${f.plotRight}" y1="${f1(y(budget.capUsd))}" y2="${f1(y(budget.capUsd))}"/>`)
		parts.push(`<text class="label" x="${f.plotLeft + 4}" y="${f1(y(budget.capUsd) - 5)}">${escapeHtml(`Cap ${usd(budget.capUsd)}`)}</text>`)
	}
	parts.push(`<path class="area" fill="url(#area-cumulative)" d="${path(line, x, y)} L${f1(nowX)},${f1(f.plotBottom)} L${f1(x(x0))},${f1(f.plotBottom)} Z"/>`)
	parts.push(`<path class="measured" d="${path(line, x, y)}"/>`)
	parts.push(`<path class="projection" d="${path([{ at: nowMs, value: budget.spentUsd }, { at: x1, value: budget.projectedMonthEndUsd }], x, y)}"/>`)
	parts.push(`<line class="now" x1="${f1(nowX)}" x2="${f1(nowX)}" y1="${f.plotTop}" y2="${f.plotBottom}"/>`)
	parts.push(`<circle class="dot current" cx="${f1(nowX)}" cy="${f1(y(budget.spentUsd))}" r="4.5"/>`)
	if (budget.capReachedAt !== null && budget.capUsd !== null) parts.push(`<circle class="critical" cx="${f1(x(budget.capReachedAt))}" cy="${f1(y(budget.capUsd))}" r="4.5"/>`)
	parts.push(hoverLayer(f))
	const stops = cumulativeStops(budget, nowMs, timeZone).map((s) => ({ x: +f1(x(s.at)), y: +f1(y(s.value)), h: s.header, r: s.rows }))
	return `${svgOpen('cumulative', f, 'Cumulative spend this month', stops)}${parts.join('')}</svg>`
}

/**
 * Spend per day: one bar per elapsed day, with the month-to-date average.
 * @param {any} budget
 * @param {{ nowMs: number, timeZone: string, width?: number }} options
 */
export function renderDailySvg(budget, { nowMs, timeZone, width }) {
	const f = frame('daily', width)
	const maxDay = Math.max(...budget.days.map((d) => d.spentUsd), budget.averageUsdPerDay ?? 0, 1)
	const ticks = dollarTicks(maxDay)
	const y = scale([0, ticks.at(-1).value], [f.plotBottom, f.plotTop])
	const slot = (f.plotRight - f.plotLeft) / budget.daysInMonth
	const barW = Math.max(1, Math.min(MAX_BAR_WIDTH, slot - 2))
	const center = (i) => f.plotLeft + (i + 0.5) * slot
	const monthName = fmt(timeZone, 'us-month', { month: 'short' }).format(new Date(budget.monthStartsAt + DAY_MS / 2))
	const xTicks = monthTicks(budget.daysInMonth, f.plotRight - f.plotLeft, monthName)
	const parts = [yGrid(f, ticks, y)]
	parts.push(xTicks.map((t) => `<text class="axis" x="${f1(center(t.day - 1))}" y="${f.height - 7}" text-anchor="middle">${escapeHtml(t.label)}</text>`).join(''))
	parts.push(`<rect class="band" visibility="hidden" x="0" y="${f.plotTop}" width="${f1(slot)}" height="${f.plotBottom - f.plotTop}" rx="3"/>`)
	const stops = []
	budget.days.forEach((d, i) => {
		const today = i === budget.days.length - 1 && nowMs < dayEnd(budget, ...budget.month.split('-').map(Number), i + 1, timeZone)
		if (d.spentUsd > 0) {
			const h = Math.max(MIN_BAR_HEIGHT, f.plotBottom - y(d.spentUsd))
			const left = center(i) - barW / 2
			const top = f.plotBottom - h
			const r = Math.min(3, barW / 2, h)
			// Rounded data end, square baseline.
			parts.push(
				`<path class="${today ? 'bar today' : 'bar'}" d="M${f1(left)},${f1(f.plotBottom)} V${f1(top + r)} Q${f1(left)},${f1(top)} ${f1(left + r)},${f1(top)} H${f1(left + barW - r)} Q${f1(left + barW)},${f1(top)} ${f1(left + barW)},${f1(top + r)} V${f1(f.plotBottom)} Z"/>`,
			)
		}
		stops.push({ x: +f1(center(i)), y: +f1(y(d.spentUsd)), h: dayLabel(d.startsAt, timeZone), r: [['bar', `${cents(d.spentUsd)}${today ? ' so far' : ''}`]], band: +f1(f.plotLeft + i * slot) })
	})
	const avg = budget.averageUsdPerDay
	if (avg !== null) {
		const ay = f1(y(avg))
		parts.push(`<line class="avg" x1="${f.plotLeft}" x2="${f.plotRight}" y1="${ay}" y2="${ay}"/>`)
		parts.push(`<text class="avg-label" x="${f.plotRight}" y="${f1(y(avg) - 4)}" text-anchor="end">${escapeHtml(`avg ${usd(avg)}`)}</text>`)
	}
	parts.push(hoverLayer(f, 'bars'))
	return `${svgOpen('daily', f, 'Spend per day this month', stops)}${parts.join('')}</svg>`
}

// ---------- cards ----------

function legend(items) {
	return `<div class="legend">${items.map(([key, label]) => `<span class="item"><span class="key ${key}"></span>${escapeHtml(label)}</span>`).join('')}</div>`
}

function meta(label, value, sub) {
	return `<div class="meta"><div class="meta-label">${escapeHtml(label)}</div><div class="meta-value">${escapeHtml(value)}</div>${sub ? `<div class="meta-sub">${escapeHtml(sub)}</div>` : ''}</div>`
}

/** A delta pill: `tone` is good, bad or neutral; null hides it. */
function pill(delta) {
	if (delta === null) return ''
	return `<span class="pill ${delta.tone}">${escapeHtml(delta.text)}</span>`
}

/** Current pace against the sustainable pace: over is bad, under is good, within 5% neutral. */
export function paceDelta(current, sustainable, unit = 'sustainable') {
	if (current === null || current === undefined || sustainable === null || sustainable === undefined || !(sustainable > 0)) return null
	const ratio = current / sustainable - 1
	if (Math.abs(ratio) <= 0.05) return { tone: 'neutral', text: `≈ ${unit} pace` }
	return ratio > 0 ? { tone: 'bad', text: `▲ ${Math.round(ratio * 100)}% over ${unit}` } : { tone: 'good', text: `▼ ${Math.round(-ratio * 100)}% under ${unit}` }
}

function hero(label, value, delta, sub) {
	return `<div class="hero"><div class="hero-label">${escapeHtml(label)}</div><div class="hero-row"><span class="hero-value">${escapeHtml(value)}</span>${pill(delta)}</div><div class="hero-sub">${escapeHtml(sub)}</div></div>`
}

function plot(id, height, label, svg) {
	return `<div class="plot" data-chart="${id}" style="height:${height}px" tabindex="0" role="group" aria-roledescription="chart" aria-label="${escapeHtml(label)}">${svg}<div class="tooltip" role="presentation"></div></div>`
}

const BASIS_TEXT = { exact: 'Measured', estimated: 'Estimated', held: 'Last reading' }

/**
 * The card's status. The weekly window has two projections: both running out is critical, one is a warning that names
 * its pace, and on track reports the lower of the two at the reset.
 */
export function statusLine(window, nowMs, timeZone) {
	if (window.status === 'exhausted') return { tone: 'critical', text: `⚠ Out · resets ${clock(window.resetsAt, nowMs, timeZone)}` }
	const two = window.windowMinutes === 10080 && window.averageProjectedAtResetPercent !== null && window.projectedAtResetPercent !== null
	const out = (at) => `~${clock(at, nowMs, timeZone)}`
	if (two) {
		const cur = window.exhaustsAt
		const avg = window.averageExhaustsAt
		if (cur !== null && avg !== null) {
			if (Math.abs(cur - avg) <= SAME_RUN_OUT_MS) {
				const at = Math.min(cur, avg)
				return { tone: 'critical', text: `⚠ Out ${out(at)} · ${duration(window.resetsAt - at)} before reset` }
			}
			return { tone: 'critical', text: `⚠ Out ${out(cur)} (24 h) · ${out(avg)} (avg)` }
		}
		if (cur !== null) return { tone: 'warn', text: `⚠ Out ${out(cur)} (24 h) · on track (avg)` }
		if (avg !== null) return { tone: 'warn', text: `⚠ Out ${out(avg)} (avg) · on track (24 h)` }
	}
	if (window.status === 'runs_out') return { tone: 'critical', text: `⚠ Out ${out(window.exhaustsAt)} · ${duration(window.resetsAt - window.exhaustsAt)} before reset` }
	if (window.status === 'warming_up') return { tone: 'muted', text: 'Too early to project' }
	if (window.status === 'uncalibrated') return { tone: 'muted', text: 'No rate yet: showing the last reading' }
	const atReset = two ? Math.max(window.projectedAtResetPercent, window.averageProjectedAtResetPercent) : window.projectedAtResetPercent
	return { tone: 'ok', text: `On track · ~${pct(Math.max(0, 100 - atReset))} left at reset` }
}

function header(title, status) {
	return `<header><h2>${escapeHtml(title)}</h2><span class="status ${status.tone}">${escapeHtml(status.text)}</span></header>`
}

/**
 * @param {any} window
 * @param {{ nowMs: number, timeZone: string, provider: string, allowance?: any, width?: number, fiveHourWindows?: any[] }} options
 */
/** The window-average meta line: dollars per hour, and how the average compares with the sustainable pace. */
function averageSub(window) {
	const dollars = window.pace.averageUsdPerHour === null ? null : `${usd(window.pace.averageUsdPerHour)}/h`
	const delta = window.windowMinutes === 10080 ? paceDelta(window.pace.averagePctPerHour, window.pace.sustainablePctPerHour) : null
	return [dollars, delta === null ? null : delta.text.replace(/^[▲▼] /, '')].filter(Boolean).join(' · ')
}

export function renderWindowCard(window, { nowMs, timeZone, allowance, provider, width, fiveHourWindows = [] }) {
	const name = window.windowMinutes === 300 ? '5 h window' : 'Weekly window'
	const id = window.windowMinutes === 300 ? 'five' : 'weekly'
	if (window.current === null) {
		const hint = window.windowMinutes === 300 ? 'Starts with your next message.' : 'No reading yet.'
		return `<section class="card"><header><h2>${name}</h2></header><p class="empty">No active window. ${hint}</p></section>`
	}
	const cur = window.current
	const left = 100 - cur.usedPercent
	const approx = cur.basis === 'exact' ? '' : '~'
	const sampleAge = window.lastSampleAt === null ? '' : ` · reading ${duration(nowMs - window.lastSampleAt)} ago`
	const resetLabel = `${clock(window.resetsAt, nowMs, timeZone)}${window.resetKnown ? '' : ' (est.)'}`
	const metas = [
		meta('Resets', resetLabel, `in ${duration(window.resetsAt - nowMs)}`),
		meta(window.windowMinutes === 300 ? 'Pace (60 min)' : 'Pace (24 h)', rate(window.pace.currentPctPerHour, '%/h'), window.pace.currentUsdPerHour === null ? '' : `${usd(window.pace.currentUsdPerHour)}/h`),
		meta('Window average', rate(window.pace.averagePctPerHour, '%/h'), averageSub(window)),
		meta('Sustainable', rate(window.pace.sustainablePctPerHour, '%/h'), 'lands on 100% at reset'),
	]
	if (allowance) {
		const afford = allowance.byWeeklyBudget === null ? 'n/a' : `≈${allowance.byWeeklyBudget.toFixed(1)}`
		metas.push(meta('5 h windows left', `${allowance.byTime} fit · ${afford} affordable`, allowance.weeklyPercentPerFiveHour === null ? 'affordable needs a calibrated rate' : `a full 5 h window spends ≈${allowance.weeklyPercentPerFiveHour.toFixed(0)}% weekly`))
	}
	const weekly = window.windowMinutes === 10080
	const windows = weekly ? fiveHourWindows : []
	const title = `${provider === 'codex' ? 'Codex' : 'Claude'} ${name} burndown`
	const svg = renderBurndownSvg(window, { nowMs, timeZone, title, width, id, fiveHourWindows: windows })
	const summary = `${title}. ${approx}${pct(left)} left, ${BASIS_WORD[cur.basis]}. Resets ${resetLabel}. ${statusLine(window, nowMs, timeZone).text}.${windows.length > 0 ? ` ${windows.length} 5 h windows.` : ''} Arrow keys read values.`
	const legendItems = [
		['measured', 'Measured'],
		['estimated', 'Estimated'],
		['projection', weekly ? 'At 24 h pace' : 'At 60 min pace'],
		...(weekly && window.averageProjectedAtResetPercent !== null ? [['projection avg', 'At window average']] : []),
		['ideal', 'Even pace'],
		...(windows.length > 0 ? [['win', '5 h window']] : []),
		...(windows.some((w) => w.basis !== 'exact') ? [['win est', '5 h window (est.)']] : []),
	]
	const winRows = windows
		.map(
			(w) =>
				`<tr><td>${escapeHtml(clock(w.startsAt, nowMs, timeZone))}</td><td>${escapeHtml(clock(w.endsAt, nowMs, timeZone))}${w.open ? ' (open)' : ''}</td><td>${w.weeklyUsedPercent === null ? 'n/a' : `${w.basis === 'exact' ? '' : '~'}${w.weeklyUsedPercent.toFixed(1)}%`}</td><td>${w.peakFiveHourPercent === null ? 'n/a' : pct(w.peakFiveHourPercent)}</td><td>${escapeHtml(w.basis === 'exact' ? 'Exact' : 'Estimated')}</td></tr>`,
		)
		.join('')
	const winTable = windows.length === 0 ? '' : `\n<details><summary>5 h windows</summary><table><thead><tr><th>Start</th><th>End</th><th>Weekly used</th><th>5 h peak</th><th>Basis</th></tr></thead><tbody>${winRows}</tbody></table></details>`
	const rows = window.points
		.map((p) => `<tr><td>${escapeHtml(clock(p.at, nowMs, timeZone))}</td><td>${pct(100 - p.usedPercent)}</td><td>${escapeHtml(BASIS_TEXT[p.basis])}</td></tr>`)
		.join('')
	return `<section class="card">
${header(name, statusLine(window, nowMs, timeZone))}
${hero('Left', `${approx}${pct(left)} left`, paceDelta(window.pace.currentPctPerHour, window.pace.sustainablePctPerHour), `${pct(cur.usedPercent)} used · ${BASIS_TEXT[cur.basis]}${sampleAge}`)}
<div class="metas">${metas.join('')}</div>
${plot(id, (weekly ? CHART.weekly : CHART.window).height, summary, svg)}
${legend(legendItems)}
<details><summary>Readings</summary><table><thead><tr><th>Time</th><th>Left</th><th>Basis</th></tr></thead><tbody>${rows}</tbody></table></details>${winTable}
</section>`
}

/**
 * @param {any} budget
 * @param {{ nowMs: number, timeZone: string, widths?: Record<string, number>, capNotice?: string | null }} options
 */
export function renderBudgetCard(budget, { nowMs, timeZone, widths = {}, capNotice = null }) {
	let status
	if (budget.status === 'over') status = { tone: 'critical', text: `⚠ Cap reached ${clock(budget.capReachedAt, nowMs, timeZone)}` }
	else if (budget.status === 'crosses') status = { tone: 'critical', text: `⚠ Crosses cap ~${fmt(timeZone, 'us-md', { month: 'short', day: 'numeric' }).format(new Date(budget.capReachedAt))}` }
	else if (budget.status === 'under') status = { tone: 'ok', text: 'Under cap at current cadence' }
	else status = { tone: 'muted', text: 'No cap set' }
	const capped = budget.capUsd !== null
	let delta = null
	if (capped) delta = paceDelta(budget.cadenceUsdPerDay, budget.sustainableUsdPerDay)
	else if (budget.averageUsdPerDay !== null && budget.averageUsdPerDay > 0) {
		const ratio = budget.cadenceUsdPerDay / budget.averageUsdPerDay - 1
		delta = { tone: 'neutral', text: `${ratio >= 0 ? '▲' : '▼'} ${Math.round(Math.abs(ratio) * 100)}% vs month avg` }
	}
	const sub = `${budget.month} · API-equivalent USD, not a bill${capped ? ` · ${usd(Math.max(0, budget.remainingUsd))} left of ${usd(budget.capUsd)}` : ''}`
	const metas = [
		meta('Daily average', budget.averageUsdPerDay === null ? 'n/a' : `${usd(budget.averageUsdPerDay)}/day`, 'month to date'),
		meta('Cadence (7 d)', `${usd(budget.cadenceUsdPerDay)}/day`, 'drives the projection'),
		...(capped ? [meta('Sustainable', budget.sustainableUsdPerDay === null ? 'n/a' : `${usd(budget.sustainableUsdPerDay)}/day`, 'lands on the cap')] : []),
		meta('Month end', usd(budget.projectedMonthEndUsd), 'projected'),
	]
	const cumulative = renderCumulativeSvg(budget, { nowMs, timeZone, width: widths.cumulative })
	const daily = renderDailySvg(budget, { nowMs, timeZone, width: widths.daily })
	const capForm = `<form class="cap-form"><label for="cap-input">Monthly cap (USD)</label><input id="cap-input" name="cap" type="text" inputmode="decimal" autocomplete="off" value="${budget.capUsd ?? ''}" placeholder="e.g. 400"/><button type="submit">Save</button>${capped ? '<button type="button" data-action="clear-cap">Clear</button>' : ''}${capNotice === null ? '' : `<p class="error" role="alert">${escapeHtml(capNotice)}</p>`}</form>`
	const rows = budget.days.map((d) => `<tr><td>${escapeHtml(d.date)}</td><td>${usd(d.spentUsd)}</td><td>${usd(d.cumulativeUsd)}</td></tr>`).join('')
	const cumulativeLabel = `Cumulative spend this month: ${usd(budget.spentUsd)}${capped ? ` of a ${usd(budget.capUsd)} cap` : ''}, ${usd(budget.projectedMonthEndUsd)} projected at month end. Arrow keys read values.`
	return `<section class="card">
${header('Monthly cost', status)}
${hero('Spent this month', usd(budget.spentUsd), delta, sub)}
<div class="metas">${metas.join('')}</div>
<div class="budget-plots">
<div class="sub-plot"><h3>Cumulative</h3>${plot('cumulative', CHART.cumulative.height, cumulativeLabel, cumulative)}
${legend([['measured', 'Spent'], ['projection', 'At 7-day cadence'], ...(capped ? [['ideal', 'Even pace to cap']] : [])])}</div>
<div class="sub-plot"><h3>Per day</h3>${plot('daily', CHART.daily.height, 'Spend per day this month. Arrow keys read each day.', daily)}
${legend([['bar', 'Spent that day'], ['avg', 'Daily average']])}</div>
</div>
${capForm}
<details><summary>Days</summary><table><thead><tr><th>Day</th><th>Spent</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table></details>
</section>`
}

/**
 * The whole panel. `widths` holds each plot's measured pixel width (`five`, `weekly`, `cumulative`, `daily`); a missing one
 * renders at the default and the page re-renders once it has measured.
 * @param {any} response
 * @param {{ provider: string, nowMs: number, widths?: Record<string, number>, capNotice?: string | null }} options
 */
export function renderPlan(response, { provider, nowMs, widths = {}, capNotice = null }) {
	// Before the first answer the panel is only loading; "Syncing" is what the worker says while its first sync runs.
	if (response === null) return '<p class="empty">Loading…</p>'
	if (response.status === 'syncing') return '<p class="empty">Syncing local transcripts…</p>'
	const failed = response.status === 'error' ? `<p class="error">Plan refresh failed (${escapeHtml(response.errorName)}).${response.plan === null ? ' Refresh to retry.' : ' Showing the last result.'}</p>` : ''
	if (response.plan === null) return failed || '<p class="empty">Syncing local transcripts…</p>'
	const { plan, timeZone } = response
	const view = provider === 'codex' ? plan.codex : plan.claude
	const sourceErrors = [plan.errors?.codexbar, plan.errors?.cap].filter(Boolean).map((e) => `<p class="error">${escapeHtml(e)}</p>`)
	const windows =
		view === null
			? `<p class="empty">${provider === 'codex' ? 'No Codex rate_limits in the cache yet.' : 'No CodexBar history found, so there are no Claude window readings.'}</p>`
			: `<div class="windows">${renderWindowCard(view.fiveHour, { nowMs, timeZone, provider, width: widths.five })}${renderWindowCard(view.weekly, { nowMs, timeZone, allowance: view.fiveHourAllowance, provider, width: widths.weekly, fiveHourWindows: view.fiveHourWindows ?? [] })}</div>`
	return `${failed}${sourceErrors.join('')}${windows}${renderBudgetCard(plan.budget, { nowMs, timeZone, widths, capNotice })}`
}

/**
 * Runs panel loads one at a time. A plain reload asked for while one is already queued joins it; an explicit input (a cap
 * write) always runs. A failing step goes to `onError` and never jams the queue.
 * @param {(input: unknown) => Promise<void>} run
 */
export function createLoadQueue(run) {
	let chain = Promise.resolve()
	let reloadQueued = false
	const queue = {
		/** @type {(error: unknown) => void} */
		onError: (error) => console.error(error),
		/** @param {unknown} [input] */
		load(input) {
			if (input === undefined) {
				if (reloadQueued) return chain
				reloadQueued = true
			}
			chain = chain.then(async () => {
				if (input === undefined) reloadQueued = false
				try {
					await run(input)
				} catch (error) {
					try {
						queue.onError(error)
					} catch {
						// A failing error handler must not jam later loads either.
					}
				}
			})
			return chain
		},
	}
	return queue
}
