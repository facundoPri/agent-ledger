// Pure rendering for the Plan panel: view data in, HTML and SVG strings out. No DOM access, so Node tests import it.

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

export const MAX_MARKERS = 12

export const CHART = { width: 320, height: 168, left: 34, right: 10, top: 12, bottom: 22 }

export function escapeHtml(text) {
	return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

export function clock(ms, nowMs, timeZone) {
	const day = (t) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t))
	const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms))
	if (day(ms) === day(nowMs)) return time
	return `${new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(ms))} ${time}`
}

export function duration(ms) {
	const minutes = Math.max(0, Math.round(ms / 60_000))
	if (minutes < 60) return `${minutes}m`
	const hours = Math.floor(minutes / 60)
	if (hours < 48) return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
	return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

const pct = (v) => (v === null || v === undefined ? 'n/a' : `${Math.round(v)}%`)
const rate = (v, unit) => (v === null || v === undefined ? 'n/a' : `${v < 10 ? v.toFixed(1) : Math.round(v)}${unit}`)
const usd = (v) => (v === null || v === undefined ? 'n/a' : v < 100 ? `$${v.toFixed(2)}` : `$${Math.round(v).toLocaleString('en-US')}`)

/** The remaining-percent line the burndown plots, with the projection from now at the current pace. */
export function burndownGeometry(window) {
	if (window.current === null || window.startsAt === null || window.resetsAt === null) return null
	const x0 = window.startsAt
	const x1 = window.resetsAt
	const measured = window.points.filter((p) => p.basis === 'exact' || p === window.points[0])
	const lastMeasured = measured.at(-1)
	const estimated = window.current.basis === 'exact' ? [] : [lastMeasured, window.current].filter(Boolean)
	let projection = []
	const pace = window.pace.currentPctPerHour
	if (window.status !== 'exhausted' && pace !== null) {
		const remaining = 100 - window.current.usedPercent
		const endAt = pace > 0 ? Math.min(x1, window.current.at + (remaining / pace) * HOUR_MS) : x1
		const endUsed = Math.min(100, window.current.usedPercent + Math.max(0, pace) * ((endAt - window.current.at) / HOUR_MS))
		projection = [window.current, { at: endAt, usedPercent: endUsed }]
	}
	return { x0, x1, measured, estimated, projection, ideal: [{ at: x0, usedPercent: 0 }, { at: x1, usedPercent: 100 }] }
}

function scale(domain, range) {
	const [d0, d1] = domain
	const [r0, r1] = range
	return (v) => (d1 === d0 ? r0 : r0 + ((v - d0) / (d1 - d0)) * (r1 - r0))
}

function path(points, x, y) {
	return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.at).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ')
}

function timeTicks(x0, x1, nowMs, timeZone) {
	const span = x1 - x0
	const step = span <= 6 * HOUR_MS ? HOUR_MS : DAY_MS
	const fmt = step === HOUR_MS
		? new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' })
		: new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' })
	const ticks = []
	const first = Math.ceil(x0 / step) * step
	for (let t = first; t <= x1; t += step) ticks.push({ at: t, label: fmt.format(new Date(t)) })
	return ticks.length > 8 ? ticks.filter((_, i) => i % 2 === 0) : ticks
}

/** Burndown of one window: remaining % from the window start to the reset. */
export function renderBurndownSvg(window, { nowMs, timeZone, title }) {
	const g = burndownGeometry(window)
	if (g === null) return ''
	const { width, height, left, right, top, bottom } = CHART
	const x = scale([g.x0, g.x1], [left, width - right])
	const y = scale([0, 100], [height - bottom, top])
	const remaining = (p) => ({ at: p.at, value: 100 - p.usedPercent })
	const grid = [0, 25, 50, 75, 100]
		.map((v) => `<line class="grid" x1="${left}" x2="${width - right}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${left - 6}" y="${y(v) + 3}" text-anchor="end">${v}</text>`)
		.join('')
	const ticks = timeTicks(g.x0, g.x1, nowMs, timeZone)
		.map((t) => `<text class="axis" x="${x(t.at)}" y="${height - 6}" text-anchor="middle">${escapeHtml(t.label)}</text>`)
		.join('')
	const nowX = x(Math.min(Math.max(window.current.at, g.x0), g.x1))
	const parts = [
		grid,
		ticks,
		`<path class="ideal" d="${path(g.ideal.map(remaining), x, y)}"/>`,
		`<line class="now" x1="${nowX}" x2="${nowX}" y1="${top}" y2="${height - bottom}"/>`,
		`<path class="measured" d="${path(g.measured.map(remaining), x, y)}"/>`,
	]
	if (g.estimated.length === 2) parts.push(`<path class="estimated" d="${path(g.estimated.map(remaining), x, y)}"/>`)
	if (g.projection.length === 2) parts.push(`<path class="projection" d="${path(g.projection.map(remaining), x, y)}"/>`)
	// Markers only on a sparse line: a week of hourly readings would turn the line into beads.
	if (g.measured.length <= MAX_MARKERS) for (const p of g.measured.slice(1)) parts.push(`<circle class="dot" cx="${x(p.at)}" cy="${y(100 - p.usedPercent)}" r="3.5"/>`)
	const cur = window.current
	parts.push(`<circle class="${cur.basis === 'exact' ? 'dot' : 'dot hollow'}" cx="${nowX}" cy="${y(100 - cur.usedPercent)}" r="4"/>`)
	const curLabel = `${Math.round(100 - cur.usedPercent)}% left${cur.basis === 'exact' ? '' : ' est.'}`
	const labelRight = nowX > width - 90
	parts.push(`<text class="label" x="${nowX + (labelRight ? -8 : 8)}" y="${Math.max(top + 10, y(100 - cur.usedPercent) - 8)}" text-anchor="${labelRight ? 'end' : 'start'}">${escapeHtml(curLabel)}</text>`)
	if (window.exhaustsAt !== null) {
		const ex = x(window.exhaustsAt)
		parts.push(`<line class="critical-rule" x1="${ex}" x2="${ex}" y1="${top}" y2="${height - bottom}"/>`)
		parts.push(`<circle class="critical" cx="${ex}" cy="${y(0)}" r="4.5"/>`)
	}
	const hover = [...g.measured, ...(cur.basis === 'exact' ? [] : [cur])]
		.map((p) => `${p.at}|${(100 - p.usedPercent).toFixed(1)}|${p.basis ?? 'exact'}`)
		.join(';')
	return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(title)}" data-x0="${g.x0}" data-x1="${g.x1}" data-points="${hover}" data-kind="window">${parts.join('')}</svg>`
}

/** Cumulative month spend against the cap, with the cadence projection to the month end. */
export function renderBudgetSvg(budget, { nowMs }) {
	const { width, height, left, right, top, bottom } = CHART
	const x0 = budget.monthStartsAt
	const x1 = budget.monthEndsAt
	const projectedEnd = budget.projectedMonthEndUsd ?? budget.spentUsd
	const yMax = niceMax(Math.max(budget.capUsd ?? 0, projectedEnd, budget.spentUsd, 1) * 1.08)
	const x = scale([x0, x1], [left, width - right])
	const y = scale([0, yMax], [height - bottom, top])
	const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax)
	const parts = yTicks.map(
		(v) => `<line class="grid" x1="${left}" x2="${width - right}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${left - 6}" y="${y(v) + 3}" text-anchor="end">${escapeHtml(shortUsd(v))}</text>`,
	)
	const dayTicks = budget.days.filter((_, i) => i % 7 === 0)
	for (const d of dayTicks) parts.push(`<text class="axis" x="${x(d.startsAt)}" y="${height - 6}" text-anchor="middle">${escapeHtml(d.date.slice(8))}</text>`)
	const line = [{ at: x0, value: 0 }]
	for (const d of budget.days) line.push({ at: Math.min(d.startsAt + DAY_MS, nowMs), value: d.cumulativeUsd })
	const nowX = x(nowMs)
	if (budget.capUsd !== null) {
		parts.push(`<path class="ideal" d="${path([{ at: x0, value: 0 }, { at: x1, value: budget.capUsd }], x, y)}"/>`)
		parts.push(`<line class="cap" x1="${left}" x2="${width - right}" y1="${y(budget.capUsd)}" y2="${y(budget.capUsd)}"/>`)
		parts.push(`<text class="label" x="${left + 4}" y="${y(budget.capUsd) - 5}">${escapeHtml(`Cap ${usd(budget.capUsd)}`)}</text>`)
	}
	parts.push(`<path class="area" d="${path(line, x, y)} L${nowX.toFixed(1)},${y(0)} L${x(x0)},${y(0)} Z"/>`)
	parts.push(`<path class="measured" d="${path(line, x, y)}"/>`)
	if (budget.projectedMonthEndUsd !== null) parts.push(`<path class="projection" d="${path([{ at: nowMs, value: budget.spentUsd }, { at: x1, value: budget.projectedMonthEndUsd }], x, y)}"/>`)
	parts.push(`<line class="now" x1="${nowX}" x2="${nowX}" y1="${top}" y2="${height - bottom}"/>`)
	if (budget.capReachedAt !== null && budget.capUsd !== null) parts.push(`<circle class="critical" cx="${x(budget.capReachedAt)}" cy="${y(budget.capUsd)}" r="4.5"/>`)
	const hover = budget.days.map((d) => `${d.startsAt + DAY_MS / 2}|${d.spentUsd.toFixed(2)}|${d.cumulativeUsd.toFixed(2)}|${d.date}`).join(';')
	const cumulative = `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Cumulative spend this month" data-x0="${x0}" data-x1="${x1}" data-points="${hover}" data-kind="budget">${parts.join('')}</svg>`

	const barsHeight = 64
	const maxDay = Math.max(...budget.days.map((d) => d.spentUsd), 1)
	const by = scale([0, maxDay], [barsHeight - 4, 6])
	const slot = (width - left - right) / budget.daysInMonth
	const bars = budget.days.map((d, i) => {
		const h = Math.max(0, barsHeight - 4 - by(d.spentUsd))
		const today = i === budget.days.length - 1
		return `<rect class="${today ? 'bar today' : 'bar'}" x="${(left + i * slot + 1).toFixed(1)}" y="${by(d.spentUsd).toFixed(1)}" width="${Math.max(1, slot - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="2"><title>${escapeHtml(`${d.date}: ${usd(d.spentUsd)}`)}</title></rect>`
	})
	const avg = budget.averageUsdPerDay
	if (avg !== null) bars.push(`<line class="avg" x1="${left}" x2="${width - right}" y1="${by(Math.min(avg, maxDay))}" y2="${by(Math.min(avg, maxDay))}"/>`)
	const daily = `<svg class="chart bars" viewBox="0 0 ${width} ${barsHeight}" role="img" aria-label="Spend per day">${bars.join('')}<text class="axis" x="${left - 6}" y="12" text-anchor="end">${escapeHtml(shortUsd(maxDay))}</text></svg>`
	return { cumulative, daily }
}

function niceMax(v) {
	const p = 10 ** Math.floor(Math.log10(v))
	for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p
	return 10 * p
}

function shortUsd(v) {
	return v >= 1000 ? `$${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)}k` : `$${Math.round(v)}`
}

function legend(items) {
	return items.map(([key, label]) => `<span class="item"><span class="key ${key}"></span>${escapeHtml(label)}</span>`).join('')
}

const BASIS_TEXT = { exact: 'Measured', estimated: 'Estimated', held: 'Last reading' }

function tile(label, value, sub) {
	return `<div class="tile"><div class="tile-label">${escapeHtml(label)}</div><div class="tile-value">${escapeHtml(value)}</div>${sub ? `<div class="tile-sub">${escapeHtml(sub)}</div>` : ''}</div>`
}

function statusLine(window, nowMs, timeZone) {
	if (window.status === 'exhausted') return { tone: 'critical', text: `⚠ Out · resets ${clock(window.resetsAt, nowMs, timeZone)}` }
	if (window.status === 'runs_out') return { tone: 'critical', text: `⚠ Out ~${clock(window.exhaustsAt, nowMs, timeZone)} · ${duration(window.resetsAt - window.exhaustsAt)} before reset` }
	if (window.status === 'warming_up') return { tone: 'muted', text: 'Too early to project' }
	if (window.status === 'uncalibrated') return { tone: 'muted', text: 'No rate yet: showing the last reading' }
	return { tone: 'ok', text: `On track · ~${pct(Math.max(0, 100 - window.projectedAtResetPercent))} left at reset` }
}

export function renderWindowCard(window, { nowMs, timeZone, allowance, provider }) {
	const name = window.windowMinutes === 300 ? '5 h window' : 'Weekly window'
	if (window.current === null) {
		const hint = window.windowMinutes === 300 ? 'Starts with your next message.' : 'No reading yet.'
		return `<section class="card"><h2>${name}</h2><p class="empty">No active window. ${hint}</p></section>`
	}
	const cur = window.current
	const status = statusLine(window, nowMs, timeZone)
	const sampleAge = window.lastSampleAt === null ? '' : `reading ${duration(nowMs - window.lastSampleAt)} ago`
	const resetLabel = `${clock(window.resetsAt, nowMs, timeZone)}${window.resetKnown ? '' : ' (est.)'}`
	const tiles = [
		tile('Used', `${cur.basis === 'exact' ? '' : '~'}${pct(cur.usedPercent)}`, `${BASIS_TEXT[cur.basis]}${sampleAge ? ` · ${sampleAge}` : ''}`),
		tile('Resets', resetLabel, `in ${duration(window.resetsAt - nowMs)}`),
		tile(window.windowMinutes === 300 ? 'Pace (60 min)' : 'Pace (24 h)', rate(window.pace.currentPctPerHour, '%/h'), window.pace.currentUsdPerHour === null ? '' : `${usd(window.pace.currentUsdPerHour)}/h`),
		tile('Window average', rate(window.pace.averagePctPerHour, '%/h'), window.pace.averageUsdPerHour === null ? '' : `${usd(window.pace.averageUsdPerHour)}/h`),
		tile('Sustainable', rate(window.pace.sustainablePctPerHour, '%/h'), 'lands on 100% at reset'),
	]
	if (allowance) {
		const afford = allowance.byWeeklyBudget === null ? 'n/a' : `≈${allowance.byWeeklyBudget.toFixed(1)}`
		tiles.push(tile('5 h windows left', `${allowance.byTime} fit · ${afford} affordable`, allowance.weeklyPercentPerFiveHour === null ? 'affordable needs a calibrated rate' : `a full 5 h window spends ≈${allowance.weeklyPercentPerFiveHour.toFixed(0)}% weekly`))
	}
	const svg = renderBurndownSvg(window, { nowMs, timeZone, title: `${provider} ${name} burndown` })
	const rows = window.points
		.map((p) => `<tr><td>${escapeHtml(clock(p.at, nowMs, timeZone))}</td><td>${pct(100 - p.usedPercent)}</td><td>${escapeHtml(BASIS_TEXT[p.basis])}</td></tr>`)
		.join('')
	return `<section class="card">
<header><h2>${name}</h2><span class="badge ${status.tone}">${escapeHtml(status.text)}</span></header>
<div class="tiles">${tiles.join('')}</div>
<div class="plot">${svg}<div class="tooltip" hidden></div></div>
<div class="legend">${legend([["measured", "Measured"], ["estimated", "Estimated"], ["projection", "At current pace"], ["ideal", "Even pace"]])}</div>
<details><summary>Readings</summary><table><thead><tr><th>Time</th><th>Left</th><th>Basis</th></tr></thead><tbody>${rows}</tbody></table></details>
</section>`
}

export function renderBudgetCard(budget, { nowMs, timeZone }) {
	const capForm = `<form class="cap-form"><label>Monthly cap (USD) <input name="cap" type="number" min="1" step="1" value="${budget.capUsd ?? ''}" placeholder="e.g. 400"/></label><button type="submit">Save</button>${budget.capUsd === null ? '' : '<button type="button" data-action="clear-cap">Clear</button>'}</form>`
	let badge
	if (budget.status === 'over') badge = { tone: 'critical', text: `⚠ Cap reached ${clock(budget.capReachedAt, nowMs, timeZone)}` }
	else if (budget.status === 'crosses') badge = { tone: 'critical', text: `⚠ Crosses cap ~${new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(new Date(budget.capReachedAt))}` }
	else if (budget.status === 'under') badge = { tone: 'ok', text: 'Under cap at current cadence' }
	else badge = { tone: 'muted', text: 'No cap set' }
	const tiles = [
		tile('Spent', usd(budget.spentUsd), budget.month),
		tile('Cap', budget.capUsd === null ? 'none' : usd(budget.capUsd), budget.remainingUsd === null ? '' : `${usd(Math.max(0, budget.remainingUsd))} left`),
		tile('Daily average', budget.averageUsdPerDay === null ? 'n/a' : `${usd(budget.averageUsdPerDay)}/day`, 'month to date'),
		tile('Cadence (7 d)', budget.cadenceUsdPerDay === null ? 'n/a' : `${usd(budget.cadenceUsdPerDay)}/day`, 'drives the projection'),
		tile('Sustainable', budget.sustainableUsdPerDay === null ? 'n/a' : `${usd(budget.sustainableUsdPerDay)}/day`, 'lands on the cap'),
		tile('Month end', usd(budget.projectedMonthEndUsd), 'projected'),
	]
	const { cumulative, daily } = renderBudgetSvg(budget, { nowMs })
	const rows = budget.days.map((d) => `<tr><td>${escapeHtml(d.date)}</td><td>${usd(d.spentUsd)}</td><td>${usd(d.cumulativeUsd)}</td></tr>`).join('')
	return `<section class="card">
<header><h2>Monthly cost</h2><span class="badge ${badge.tone}">${escapeHtml(badge.text)}</span></header>
<p class="note">API-equivalent USD from local transcripts, not a bill.</p>
<div class="tiles">${tiles.join('')}</div>
<div class="plot">${cumulative}<div class="tooltip" hidden></div></div>
<div class="plot">${daily}</div>
<div class="legend">${legend([["measured", "Spent"], ["projection", "At 7-day cadence"], ["ideal", "Even pace to cap"], ["avg", "Daily average"]])}</div>
${capForm}
<details><summary>Days</summary><table><thead><tr><th>Day</th><th>Spent</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table></details>
</section>`
}

export function renderPlan(response, { provider, nowMs }) {
	if (response === null || response.status === 'syncing' || response.plan === null) return '<p class="empty">Syncing local transcripts…</p>'
	const { plan, timeZone } = response
	const view = provider === 'codex' ? plan.codex : plan.claude
	const sourceErrors = [plan.errors?.codexbar, plan.errors?.cap].filter(Boolean).map((e) => `<p class="error">${escapeHtml(e)}</p>`)
	const error = (response.status === 'error' ? `<p class="error">Plan refresh failed (${escapeHtml(response.errorName)}). Showing the last result.</p>` : '') + sourceErrors.join('')
	const windows =
		view === null
			? `<p class="empty">${provider === 'codex' ? 'No Codex rate_limits in the cache yet.' : 'No CodexBar history found, so there are no Claude window readings.'}</p>`
			: [
					renderWindowCard(view.fiveHour, { nowMs, timeZone, provider }),
					renderWindowCard(view.weekly, { nowMs, timeZone, allowance: view.fiveHourAllowance, provider }),
				].join('')
	return `${error}${windows}${renderBudgetCard(plan.budget, { nowMs, timeZone })}`
}
