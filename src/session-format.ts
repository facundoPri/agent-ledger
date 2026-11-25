import type { SessionRow, SubagentNode, TimelineRun } from './engine/session-view.ts'
import type { SessionsView, SessionView } from './views.ts'

// P4: text forms of the sessions list and the session view. Structure only: names, times, tokens, and cost.

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g

function label(value: string): string {
	return value.replace(CONTROL_CHARS, '')
}

function usd(value: number | null): string {
	return value === null ? 'null' : `$${value.toFixed(2)}`
}

function pct(share: number | null): string {
	return share === null ? 'n/a' : `${(share * 100).toFixed(1)}%`
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.round(ms / 1000)
	if (totalSeconds < 60) return `${totalSeconds}s`
	const minutes = Math.floor(totalSeconds / 60)
	if (minutes < 60) return `${minutes}m${String(totalSeconds % 60).padStart(2, '0')}s`
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

function stamp(ms: number | null): string {
	return ms === null ? 'n/a' : new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
}

function sessionLine(row: SessionRow): string {
	return [
		row.sessionId.slice(0, 8),
		label(row.project),
		stamp(row.firstAt),
		`requests=${row.requests}`,
		`threads=${row.threads}`,
		`cost=${usd(row.cost.usd)} (${row.cost.basis})`,
		`active=${formatDuration(row.activeMs)}`,
		`wait=${formatDuration(row.waitMs)}`,
	].join(' ')
}

/** `--summary` holds counts, cost, and model families only: no ids, paths, or names. */
export function formatSessionsView(view: SessionsView, format: 'text' | 'json' | 'summary'): string {
	if (format === 'json') return JSON.stringify(view, null, 2)
	const totals = view.totals
	const lines = [
		`sessions: ${totals.sessions}`,
		`requests: ${totals.requests}`,
		`cost_usd: ${usd(totals.cost.usd)} (${totals.cost.basis}, unpriced=${totals.cost.unpricedRequests})`,
	]
	for (const family of totals.byFamily) {
		lines.push(`family ${family.family}: requests=${family.requests} cost=${usd(family.costUsd)} share=${pct(family.costShare)}`)
	}
	if (format === 'text') for (const row of view.sessions) lines.push(sessionLine(row))
	return lines.join('\n')
}

function runLine(run: TimelineRun): string {
	const indent = '  '.repeat(run.lane)
	const span = `${stamp(run.start).slice(11)}-${stamp(run.end).slice(11)}`
	if (run.kind === 'wait') return `${indent}${span} wait ${formatDuration(run.end - run.start)} <- ${run.wake.source}`
	return `${indent}${span} active ${formatDuration(run.end - run.start)} (model ${formatDuration(run.modelMs)}, tool ${formatDuration(run.toolMs)}, ${run.toolCalls} tool calls)`
}

function treeLines(nodes: readonly SubagentNode[], depth: number): string[] {
	return nodes.flatMap((node) => {
		const agent = node.agentType === null ? node.threadClass : label(node.agentType)
		const folded = node.foldedUnder === null ? '' : ` under Agent span at ${stamp(node.foldedUnder.start).slice(11)}`
		return [
			`${'  '.repeat(depth)}lane ${node.lane} ${agent}${folded} requests=${node.rolledRequests} cost=${usd(node.rolledCostUsd)} (own ${usd(node.ownCostUsd)})`,
			...treeLines(node.children, depth + 1),
		]
	})
}

export function formatSessionView(view: SessionView, format: 'text' | 'json'): string {
	if (format === 'json') return JSON.stringify(view, null, 2)
	const s = view.session
	const lines = [
		`session: ${s.sessionId}`,
		`project: ${label(s.project)}`,
		`window: ${stamp(s.firstAt)} .. ${stamp(s.lastAt)}`,
		`requests: ${s.requests} (replays=${s.replays}) cost=${usd(s.cost.usd)} (${s.cost.basis}, unpriced=${s.cost.unpricedRequests})`,
		`tokens: uncached=${s.tokens.uncached} cache_read=${s.tokens.cacheRead} write_5m=${s.tokens.cacheWrite5m} write_1h=${s.tokens.cacheWrite1h} output=${s.tokens.output} (${s.tokensBasis})`,
		`time: active=${formatDuration(s.activeMs)} wait=${formatDuration(s.waitMs)}`,
		'timeline:',
		...s.runs.map(runLine),
		'subagents:',
		...treeLines(s.subagents, 1),
	]
	if (s.topTools.length > 0) {
		lines.push('top_tools:')
		for (const tool of s.topTools) {
			const name = [tool.tool, tool.program, tool.sub]
				.filter((part): part is string => part !== null)
				.map(label)
				.join(' ')
			lines.push(`  ${formatDuration(tool.durationMs)} ${name} (lane ${tool.lane}${tool.isError ? ', error' : ''})`)
		}
	}
	if (s.skills.length > 0) lines.push(`skills: ${s.skills.map((skill) => `${label(skill.name)}x${skill.invocations}`).join(' ')}`)
	lines.push(`compactions: ${s.compactions.length}`)
	lines.push(`cache_breaks: ${s.cacheBreaks.length}`)
	if (s.errors.length > 0) lines.push(`errors: ${s.errors.map((error) => `${error.kind}=${error.count}`).join(' ')}`)
	return lines.join('\n')
}
