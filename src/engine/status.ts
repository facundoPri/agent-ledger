import type { MetricBasis, Request } from '../domain.ts'
import { priceRequest, type PriceSnapshot } from './cost.ts'
import type { PlanView, WindowBurndown } from './plan.ts'

export const STATUS_BAR_ITEM_ID = 'burn'

export type StatusBarTone = 'neutral' | 'warning' | 'danger'

/** The plan window the status bar names: an exhausted one first, then the earliest projected run-out, then the fullest. */
export interface UrgentWindowSummary {
	readonly label: '5h' | 'wk'
	readonly usedPercent: number
	/** The reading is not the provider's own: `~` marks it. */
	readonly estimated: boolean
	readonly state: 'ok' | 'runs_out' | 'exhausted'
	readonly exhaustsAt: number | null
	readonly resetsAt: number | null
	/** Both windows in words, for the tooltip. */
	readonly detail: string
}

const RUN_OUT_DANGER_MS = 30 * 60_000

export function pickUrgentWindow(plan: PlanView | null, nowMs: number, timeZone: string): UrgentWindowSummary | null {
	if (plan === null) return null
	const open = [plan.fiveHour, plan.weekly].filter((w) => w.current !== null)
	if (open.length === 0) return null
	const rank = (w: WindowBurndown) => (w.status === 'exhausted' ? 2 : w.status === 'runs_out' ? 1 : 0)
	const pick = open.reduce((best, w) => {
		if (rank(w) !== rank(best)) return rank(w) > rank(best) ? w : best
		if (rank(w) === 2) return w.windowMinutes > best.windowMinutes ? w : best
		if (rank(w) === 1) return w.exhaustsAt! < best.exhaustsAt! ? w : best
		return w.current!.usedPercent > best.current!.usedPercent ? w : best
	})
	const detail = [plan.fiveHour, plan.weekly].map((w) => describeWindow(w, nowMs, timeZone)).join('; ')
	const left = plan.fiveHourAllowance?.byWeeklyBudget
	return {
		label: pick.windowMinutes === 300 ? '5h' : 'wk',
		usedPercent: pick.current!.usedPercent,
		estimated: pick.current!.basis !== 'exact',
		state: pick.status === 'exhausted' ? 'exhausted' : pick.status === 'runs_out' ? 'runs_out' : 'ok',
		exhaustsAt: pick.exhaustsAt,
		resetsAt: pick.resetsAt,
		detail: left === null || left === undefined ? detail : `${detail}; ≈${left.toFixed(1)} full 5h windows left`,
	}
}

function describeWindow(w: WindowBurndown, nowMs: number, timeZone: string): string {
	const name = w.windowMinutes === 300 ? '5h' : 'weekly'
	if (w.current === null) return `${name} idle`
	const basis = w.current.basis === 'exact' ? 'exact' : w.current.basis === 'estimated' ? 'est.' : 'last reading'
	const pace = w.pace.currentPctPerHour === null ? '' : ` at ${w.pace.currentPctPerHour.toFixed(1)}%/h`
	const note = w.status === 'uncalibrated' ? ', no rate yet' : ''
	const end =
		w.status === 'exhausted'
			? `out, resets ${formatClock(w.resetsAt!, nowMs, timeZone)}`
			: w.exhaustsAt !== null
				? `out ${formatClock(w.exhaustsAt, nowMs, timeZone)}${pace}`
				: `resets ${formatClock(w.resetsAt!, nowMs, timeZone)}`
	return `${name} ${Math.round(w.current.usedPercent)}% used (${basis}${note}), ${end}`
}

/** `17:40` on the same local day, `Thu 14:00` otherwise. */
export function formatClock(ms: number, nowMs: number, timeZone: string): string {
	const day = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t))
	const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms))
	if (day(ms) === day(nowMs)) return time
	return `${new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(ms))} ${time}`
}

export interface TodaySpendSummary {
	readonly dayStartMs: number
	readonly dayEndMs: number
	readonly requests: number
	readonly claudeFamilyRequests: number
	readonly pricedRequests: number
	readonly unpricedRequests: number
	readonly derivedPriceRequests: number
	readonly partialUsageRequests: number
	readonly costUsd: number | null
	readonly basis: MetricBasis
}

/** P5: open waits right now, by who they wait for. Only `owner` changes the text and the tone. */
export interface WaitingSummary {
	readonly owner: number
	readonly coordinator: number
	readonly unknown: number
}

export type StatusBarIcon = 'gauge' | 'warning'

export interface StatusBarPresentation {
	readonly text: string
	readonly tone: StatusBarTone
	readonly icon: StatusBarIcon
	readonly tooltip: string
}

export function getLocalDayBounds(nowMs: number): { readonly startMs: number; readonly endMs: number } {
	const start = new Date(nowMs)
	start.setHours(0, 0, 0, 0)
	const next = new Date(start.getTime())
	next.setDate(next.getDate() + 1)
	return { startMs: start.getTime(), endMs: next.getTime() }
}

export function computeTodaySpend(
	requests: readonly Request[],
	snapshots: readonly PriceSnapshot[],
	nowMs: number,
): TodaySpendSummary {
	const { startMs, endMs } = getLocalDayBounds(nowMs)

	let totalRequests = 0
	let claudeFamilyRequests = 0
	let pricedRequests = 0
	let unpricedRequests = 0
	let derivedPriceRequests = 0
	let partialUsageRequests = 0
	let costUsdSum = 0

	for (const request of requests) {
		if (request.replayOf !== null) continue
		if (!Number.isFinite(request.at) || request.at < startMs || request.at >= endMs) {
			continue
		}

		totalRequests += 1
		if (request.model.startsWith('claude-')) {
			claudeFamilyRequests += 1
		}
		if (request.usageTrust === 'partial') {
			partialUsageRequests += 1
		}

		const priced = priceRequest(snapshots, request)
		if (priced.kind === 'unpriced') {
			unpricedRequests += 1
		} else {
			pricedRequests += 1
			costUsdSum += priced.costUsd
			if (priced.usedDerivedPrice) {
				derivedPriceRequests += 1
			}
		}
	}

	const costUsd = pricedRequests > 0 ? costUsdSum : unpricedRequests > 0 ? null : 0
	const basis: MetricBasis =
		unpricedRequests > 0 || derivedPriceRequests > 0 || partialUsageRequests > 0
			? 'estimated'
			: 'exact'

	return {
		dayStartMs: startMs,
		dayEndMs: endMs,
		requests: totalRequests,
		claudeFamilyRequests,
		pricedRequests,
		unpricedRequests,
		derivedPriceRequests,
		partialUsageRequests,
		costUsd,
		basis,
	}
}

export function formatTodaySpendText(costUsd: number | null): string {
	if (costUsd === null) return 'unpriced today'
	if (costUsd <= 0) return '$0 today'
	if (costUsd < 10) return `$${costUsd.toFixed(2)} today`
	return `$${Math.round(costUsd)} today`
}

export function formatStatusBarPresentation(params: {
	readonly synced: boolean
	readonly today: TodaySpendSummary | null
	readonly urgentWindow?: UrgentWindowSummary | null
	readonly errorName?: string | null
	readonly waiting?: WaitingSummary | null
	readonly nowMs?: number
	readonly timeZone?: string
}): StatusBarPresentation {
	const { synced, today, urgentWindow = null, errorName = null, waiting = null } = params
	const nowMs = params.nowMs ?? Date.now()
	const timeZone = params.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone

	if (!synced || today === null) {
		if (errorName) {
			return {
				text: 'ledger error',
				tone: 'warning',
				icon: 'gauge',
				tooltip: `Agent Ledger: sync failed (${errorName})`,
			}
		}
		return {
			text: 'ledger',
			tone: 'neutral',
			icon: 'gauge',
			tooltip: 'Agent Ledger: syncing local transcripts',
		}
	}

	const spendText = formatTodaySpendText(today.costUsd)
	const baseText = urgentWindow === null ? spendText : `${formatUrgentWindow(urgentWindow, nowMs, timeZone) ?? `${urgentWindowPercent(urgentWindow)} · ${spendText}`}`
	const waitingForOwner = waiting?.owner ?? 0
	const text = waitingForOwner > 0 ? `${waitingForOwner} waiting for you · ${baseText}` : baseText

	let tone: StatusBarTone = 'neutral'
	if (urgentWindow !== null) {
		if (urgentWindow.state === 'exhausted') {
			tone = 'danger'
		} else if (urgentWindow.state === 'runs_out') {
			tone = urgentWindow.exhaustsAt !== null && urgentWindow.exhaustsAt - nowMs <= RUN_OUT_DANGER_MS ? 'danger' : 'warning'
		} else if (urgentWindow.usedPercent > 90) {
			tone = 'danger'
		} else if (urgentWindow.usedPercent > 80) {
			tone = 'warning'
		}
	} else if (errorName) {
		tone = 'warning'
	}
	if (waitingForOwner > 0 && tone === 'neutral') {
		tone = 'warning'
	}

	const requestLabel = today.requests === 1 ? '1 request' : `${today.requests} requests`
	const errorSuffix = errorName ? ` · refresh failed (${errorName})` : ''
	const waitingParts: string[] = []
	if (waiting !== null && waiting.coordinator > 0) waitingParts.push(`${waiting.coordinator} waiting for the coordinator`)
	if (waiting !== null && waiting.unknown > 0) waitingParts.push(`${waiting.unknown} waiting, cause unknown`)
	const waitingSuffix = waitingParts.length > 0 ? ` · ${waitingParts.join(', ')}` : ''
	const windowSuffix = urgentWindow === null ? '' : ` · ${urgentWindow.detail}`
	const tooltip = clampTooltip(`Agent Ledger: ${text} (${requestLabel} today, ${today.basis})${windowSuffix}${waitingSuffix}${errorSuffix}`)
	const icon: StatusBarIcon = urgentWindow !== null && urgentWindow.state !== 'ok' ? 'warning' : 'gauge'

	return { text, tone, icon, tooltip }
}

/** Orca refuses a status bar tooltip over 256 characters. */
export const STATUS_BAR_TOOLTIP_MAX = 256

function clampTooltip(text: string): string {
	return text.length <= STATUS_BAR_TOOLTIP_MAX ? text : `${text.slice(0, STATUS_BAR_TOOLTIP_MAX - 1)}…`
}

function urgentWindowPercent(w: UrgentWindowSummary): string {
	return `${w.label} ${w.estimated ? '~' : ''}${Math.round(w.usedPercent)}%`
}

/** The run-out and exhausted texts replace today's spend; an on-track window keeps it. */
function formatUrgentWindow(w: UrgentWindowSummary, nowMs: number, timeZone: string): string | null {
	if (w.state === 'exhausted') return `${w.label} out${w.resetsAt === null ? '' : ` · resets ${formatClock(w.resetsAt, nowMs, timeZone)}`}`
	if (w.state === 'runs_out' && w.exhaustsAt !== null) return `${urgentWindowPercent(w)} · out ${formatClock(w.exhaustsAt, nowMs, timeZone)}`
	return null
}
