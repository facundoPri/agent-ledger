import type { MetricBasis, Request } from '../domain.ts'
import { priceRequest, type PriceSnapshot } from './cost.ts'

export const STATUS_BAR_ITEM_ID = 'burn'

export type StatusBarTone = 'neutral' | 'warning' | 'danger'

/** Most urgent plan window reading (populated once PR 12 window attribution lands). */
export interface UrgentWindowSummary {
	readonly label: string
	readonly usedPercent: number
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

export interface StatusBarPresentation {
	readonly text: string
	readonly tone: StatusBarTone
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
}): StatusBarPresentation {
	const { synced, today, urgentWindow = null, errorName = null, waiting = null } = params

	if (!synced || today === null) {
		if (errorName) {
			return {
				text: 'ledger error',
				tone: 'warning',
				tooltip: `Agent Ledger: sync failed (${errorName})`,
			}
		}
		return {
			text: 'ledger',
			tone: 'neutral',
			tooltip: 'Agent Ledger: syncing local transcripts',
		}
	}

	const spendText = formatTodaySpendText(today.costUsd)
	const baseText =
		urgentWindow !== null
			? `${urgentWindow.label} ${Math.round(urgentWindow.usedPercent)}% · ${spendText}`
			: spendText
	const waitingForOwner = waiting?.owner ?? 0
	const text = waitingForOwner > 0 ? `${waitingForOwner} waiting for you · ${baseText}` : baseText

	let tone: StatusBarTone = 'neutral'
	if (urgentWindow !== null) {
		if (urgentWindow.usedPercent > 90) {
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
	const tooltip = `Agent Ledger: ${text} (${requestLabel} today, ${today.basis})${waitingSuffix}${errorSuffix}`

	return { text, tone, tooltip }
}
