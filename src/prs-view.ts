import type { PrItemLink, PullRequest, TimeRange } from './domain.ts'
import { joinPrsToItems, summarizeRepo, type Dist, type PrItemLinkInput, type RepoSummary } from './engine/prs.ts'
import type { CliOutputFormat } from './cli.ts'

export interface PrsView {
	readonly view: 'prs'
	readonly generatedAt: number
	readonly range: TimeRange
	readonly cache: {
		readonly pullRequests: number
		readonly oldestFetchedAt: number | null
		readonly newestFetchedAt: number | null
	}
	readonly repos: readonly RepoSummary[]
	/** All selected repos pooled, or `null` when one repo is selected. */
	readonly all: RepoSummary | null
	readonly itemLinks: {
		readonly basis: 'exact'
		readonly links: readonly PrItemLink[]
		readonly linkedPrs: number
		readonly unlinked: readonly { readonly repo: string; readonly number: number; readonly branch: string; readonly state: string }[]
	}
}

export interface BuildPrsViewInput {
	readonly prs: readonly PullRequest[]
	readonly itemLinks: readonly PrItemLinkInput[]
	readonly repos: readonly string[]
	readonly range: TimeRange
	readonly stats: { readonly count: number; readonly oldestFetchedAt: number | null; readonly newestFetchedAt: number | null }
	readonly nowMs: number
	/** Logins from `readReviewBots`. Unset means the default. */
	readonly reviewBots?: readonly string[]
}

function inRange(pr: PullRequest, range: TimeRange): boolean {
	if (range.sinceMs !== null && pr.createdAt < range.sinceMs) return false
	if (range.untilMs !== null && pr.createdAt > range.untilMs) return false
	return true
}

/** PRs count in a window by their creation time. A repo filter keeps only the named repos. */
export function buildPrsView(input: BuildPrsViewInput): PrsView {
	const selected = input.prs.filter((pr) => inRange(pr, input.range) && (input.repos.length === 0 || input.repos.includes(pr.repo)))
	const repoNames = [...new Set(selected.map((pr) => pr.repo))].sort()
	const join = joinPrsToItems(selected, input.itemLinks)
	return {
		view: 'prs',
		generatedAt: input.nowMs,
		range: input.range,
		cache: {
			pullRequests: input.stats.count,
			oldestFetchedAt: input.stats.oldestFetchedAt,
			newestFetchedAt: input.stats.newestFetchedAt,
		},
		repos: repoNames.map((repo) =>
			summarizeRepo(
				repo,
				selected.filter((pr) => pr.repo === repo),
				input.reviewBots,
			),
		),
		all: repoNames.length > 1 ? summarizeRepo('all', selected, input.reviewBots) : null,
		itemLinks: {
			basis: 'exact',
			links: join.links,
			linkedPrs: selected.length - join.unlinked.length,
			unlinked: join.unlinked.map((pr) => ({ repo: pr.repo, number: pr.number, branch: pr.branch, state: pr.state })),
		},
	}
}

function num(value: number | null, digits = 1): string {
	return value === null ? '-' : value.toFixed(digits)
}

function medianP90(d: Dist): string {
	return `${num(d.median)} / ${num(d.p90)}`
}

const SUMMARY_ROWS: readonly { readonly label: string; readonly value: (summary: RepoSummary) => string }[] = [
	{ label: 'PRs total / merged / open', value: (s) => `${s.prs.total} / ${s.prs.merged} / ${s.prs.open}` },
	{ label: 'created->merged h (med / p90)', value: (s) => medianP90(s.createdToMergedHours) },
	{ label: 'PRs with incomplete checks', value: (s) => String(s.incompleteChecks) },
	{ label: 'CI runs', value: (s) => String(s.ci.runs) },
	{ label: 'CI min per run (med / p90)', value: (s) => medianP90(s.ci.minutes) },
	{ label: 'CI failed runs', value: (s) => String(s.ci.failed) },
	{ label: 'PRs with no CodeRabbit at all', value: (s) => String(s.codeRabbit.prsWithout) },
	{ label: 'CodeRabbit reviews', value: (s) => String(s.codeRabbit.reviews) },
	{ label: 'pushes (CodeRabbit result)', value: (s) => `${s.codeRabbit.latencyMin.n} of ${s.codeRabbit.pushes}` },
	{ label: 'push->result min (med / p90)', value: (s) => medianP90(s.codeRabbit.latencyMin) },
	{ label: 'rate-limit notices / wait min', value: (s) => `${s.codeRabbit.rateLimitNotices} / ${num(s.codeRabbit.rateLimitWaitMin)}` },
	{ label: 'skip or pause notices', value: (s) => String(s.codeRabbit.skipNotices) },
	{ label: 'PRs, no result on final head', value: (s) => String(s.codeRabbit.noResultOnFinalHead) },
	{ label: 'review rounds (med / max)', value: (s) => `${num(s.codeRabbit.rounds.median)} / ${num(s.codeRabbit.rounds.max, 0)}` },
	{ label: 'ready->merge min (med / p90)', value: (s) => medianP90(s.readyToMergeMin) },
]

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g

function formatTable(summaries: readonly RepoSummary[]): string[] {
	const labelWidth = Math.max(...SUMMARY_ROWS.map((row) => row.label.length))
	const columns = summaries.map((summary) => ({
		header: summary.repo.replace(CONTROL_CHARS, ''),
		cells: SUMMARY_ROWS.map((row) => row.value(summary)),
	}))
	const widths = columns.map((column) => Math.max(column.header.length, ...column.cells.map((cell) => cell.length)))
	const line = (label: string, cells: readonly string[]) =>
		`${label.padEnd(labelWidth)}  ${cells.map((cell, index) => cell.padStart(widths[index]!)).join('  ')}`
	return [line('', columns.map((column) => column.header)), ...SUMMARY_ROWS.map((row, index) => line(row.label, columns.map((column) => column.cells[index]!)))]
}

export function formatPrsView(view: PrsView, format: CliOutputFormat): string {
	if (format === 'json') return JSON.stringify(view, null, 2)
	const total = view.itemLinks.linkedPrs + view.itemLinks.unlinked.length
	const lines = [
		`range: ${view.range.label} (PRs counted by creation time)`,
		`cached_pull_requests: ${view.cache.pullRequests}`,
		`oldest_fetch: ${view.cache.oldestFetchedAt === null ? 'never' : new Date(view.cache.oldestFetchedAt).toISOString()}`,
		`newest_fetch: ${view.cache.newestFetchedAt === null ? 'never' : new Date(view.cache.newestFetchedAt).toISOString()}`,
	]
	if (view.repos.length === 0) {
		lines.push('prs: none (run agent-ledger sync --github after listing the repo under github.repos in config.json)')
		return lines.join('\n')
	}
	lines.push(...formatTable(view.all === null ? view.repos : [...view.repos, view.all]))
	lines.push(`prs_with_no_item: ${view.itemLinks.unlinked.length} of ${total}`)
	if (format === 'text') {
		for (const pr of view.itemLinks.unlinked) {
			lines.push(`  ${pr.repo}#${pr.number} ${pr.state} ${pr.branch.replace(CONTROL_CHARS, '')}`)
		}
	}
	return lines.join('\n')
}
