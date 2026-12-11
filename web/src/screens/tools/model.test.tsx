import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { durationBucket, sparseHistogram, type ToolFamily, type ToolsData } from '../../../../src/engine/snapshot.ts'
import type { IsoDay, RepoFilter } from '@/shell/filters'
import { fixtureToolsPart } from './fixture'
import { formatDuration } from './format'
import { classLabel, sortRows, toolsModel, type ToolsFilter } from './model'
import { ToolsView } from './view'

interface Cell {
	day: string
	cls: string
	family?: ToolFamily
	harness?: string
	repo?: string | null
	durations?: number[]
	calls?: number
	errors?: number
	chained?: number
	sessions?: number
	contextTokens?: number
	contextUsd?: number | null
}

interface Slow {
	day: string
	cls: string
	ms: number
	harness?: string
	repo?: string | null
	shape?: string
}

/** A `tools` part from readable cells, dictionary-coded the way the engine codes it. */
function part(cells: Cell[], slow: Slow[] = [], clsShapes: Record<string, string[]> = {}): ToolsData {
	const dims = { day: [] as string[], harness: [] as string[], repo: [] as (string | null)[], cls: [] as string[], family: [] as ToolFamily[], session: ['s1'], shape: [] as string[], clsShapes: [] as number[][] }
	const id = <T,>(list: T[], v: T) => (list.includes(v) ? list.indexOf(v) : list.push(v) - 1)
	const cls = (name: string, family: ToolFamily = 'shell') => {
		const i = id(dims.cls, name)
		dims.family[i] = family
		dims.clsShapes[i] = (clsShapes[name] ?? []).map((s) => id(dims.shape, s))
		return i
	}
	const t: ToolsData['toolDaily'] = { day: [], harness: [], repo: [], cls: [], calls: [], ms: [], timed: [], errors: [], chained: [], background: [], sessions: [], contextTokens: [], contextUsd: [], contextUnpricedTokens: [], hist: [] }
	for (const c of cells) {
		const durations = c.durations ?? []
		const hist = new Array<number>(16).fill(0)
		for (const d of durations) hist[durationBucket(d)]! += 1
		t.day.push(id(dims.day, c.day))
		t.harness.push(id(dims.harness, c.harness ?? 'claude'))
		t.repo.push(id(dims.repo, c.repo === undefined ? 'agent-ledger' : c.repo))
		t.cls.push(cls(c.cls, c.family))
		t.calls.push(c.calls ?? durations.length)
		t.ms.push(durations.reduce((a, b) => a + b, 0))
		t.timed.push(durations.length)
		t.errors.push(c.errors ?? 0)
		t.chained.push(c.chained ?? 0)
		t.background.push(0)
		t.sessions.push(c.sessions ?? 1)
		t.contextTokens.push(c.contextTokens ?? 0)
		t.contextUsd.push(c.contextUsd === undefined ? 0 : c.contextUsd)
		t.contextUnpricedTokens.push(c.contextUsd === null ? (c.contextTokens ?? 0) : 0)
		t.hist.push(sparseHistogram(hist))
	}
	const s: ToolsData['slowest'] = { day: [], harness: [], repo: [], cls: [], ms: [], session: [], span: [], shape: [] }
	slow
		.sort((a, b) => b.ms - a.ms)
		.forEach((c, i) => {
			s.day.push(id(dims.day, c.day))
			s.harness.push(id(dims.harness, c.harness ?? 'claude'))
			s.repo.push(id(dims.repo, c.repo === undefined ? 'agent-ledger' : c.repo))
			s.cls.push(cls(c.cls))
			s.ms.push(c.ms)
			s.session.push(0)
			s.span.push(`toolu_${i}`)
			s.shape.push(c.shape === undefined ? -1 : id(dims.shape, c.shape))
		})
	return { part: 'tools', version: 'test', builtAt: 0, dims, toolDaily: t, slowest: s }
}

const day = (d: string) => d as IsoDay
const filter = (from: string | null, to: string, more: { harnesses?: string[]; repo?: RepoFilter } = {}): ToolsFilter => ({
	range: { from: from === null ? null : day(from), to: day(to) },
	harnesses: new Set(more.harnesses ?? ['claude', 'codex']),
	repo: more.repo ?? { kind: 'all' },
})

describe('toolsModel', () => {
	test('follows the range, the harnesses and the repo', () => {
		const p = part([
			{ day: '2026-11-01', cls: 'git diff', durations: [1_000] },
			{ day: '2026-11-02', cls: 'git diff', durations: [2_000, 2_000] },
			{ day: '2026-11-02', cls: 'git diff', harness: 'codex', durations: [4_000] },
			{ day: '2026-11-02', cls: 'git diff', repo: null, durations: [8_000] },
		])
		expect(toolsModel(p, filter('2026-11-02', '2026-11-02')).ms).toBe(16_000)
		expect(toolsModel(p, filter(null, '2026-11-30', { harnesses: ['claude'] })).ms).toBe(13_000)
		expect(toolsModel(p, filter(null, '2026-11-30', { repo: { kind: 'others' } })).ms).toBe(8_000)
		expect(toolsModel(p, filter(null, '2026-11-30', { repo: { kind: 'repo', id: 'agent-ledger' } })).rows[0]!.calls).toBe(4)
	})

	test('waiting on the person is reported apart and never counted as tool time', () => {
		const p = part([
			{ day: '2026-11-02', cls: 'AskUserQuestion', family: 'builtin', durations: [93_000, 60_000] },
			{ day: '2026-11-02', cls: 'Read', family: 'builtin', durations: [100] },
		])
		const model = toolsModel(p, filter(null, '2026-11-30'))
		expect(model.ms).toBe(100)
		expect(model.calls).toBe(1)
		expect(model.rows.map((r) => r.cls)).toEqual(['Read'])
		expect(model.human).toMatchObject({ ms: 153_000, calls: 2 })
	})

	test('time by family, and the share of shell calls in chains', () => {
		const p = part([
			{ day: '2026-11-02', cls: 'git diff', durations: [1_000, 1_000], chained: 1 },
			{ day: '2026-11-02', cls: 'mcp:claude_ai_Linear.save_issue', family: 'mcp', durations: [500] },
			{ day: '2026-11-02', cls: 'Agent', family: 'subagent', durations: [60_000] },
		])
		const model = toolsModel(p, filter(null, '2026-11-30'))
		expect(model.families.map((f) => [f.family, f.ms])).toEqual([
			['shell', 2_000],
			['mcp', 500],
			['subagent', 60_000],
		])
		expect([model.shellChained, model.shellCalls]).toEqual([1, 2])
	})

	test('p50 and p90 come from the summed histogram, inside the bucket of the true value', () => {
		const durations = [100, 200, 300, 400, 500, 600, 700, 800, 900, 10_000]
		const p = part([
			{ day: '2026-11-01', cls: 'sed', durations: durations.slice(0, 5) },
			{ day: '2026-11-02', cls: 'sed', durations: durations.slice(5) },
		])
		const row = toolsModel(p, filter(null, '2026-11-30')).rows[0]!
		expect(durationBucket(row.p50!)).toBe(durationBucket(500))
		expect(durationBucket(row.p90!)).toBe(durationBucket(900))
	})

	test('context cost keeps unpriced tokens apart instead of pricing them at $0', () => {
		const p = part([
			{ day: '2026-11-02', cls: 'grep', durations: [10], contextTokens: 1_000, contextUsd: 0.5 },
			{ day: '2026-11-02', cls: 'grep', harness: 'codex', durations: [10], contextTokens: 4_000, contextUsd: null },
		])
		const row = toolsModel(p, filter(null, '2026-11-30')).rows[0]!
		expect(row.contextUsd).toBe(0.5)
		expect(row.contextUnpricedTokens).toBe(4_000)
		expect(row.contextTokens).toBe(5_000)
	})

	test('a row opens to its five slowest calls in the filter, with their shapes', () => {
		const slow = [1, 2, 3, 4, 5, 6].map((n) => ({ day: '2026-11-02', cls: 'bun test', ms: n * 1_000, shape: n === 6 ? 'bun run typecheck' : undefined }))
		const p = part([{ day: '2026-11-02', cls: 'bun test', durations: [1_000] }], [...slow, { day: '2026-10-01', cls: 'bun test', ms: 99_000 }], { 'bun test': ['bun test -t', 'bun run typecheck'] })
		const row = toolsModel(p, filter('2026-11-01', '2026-11-30')).rows[0]!
		expect(row.slowest.map((c) => c.ms)).toEqual([6_000, 5_000, 4_000, 3_000, 2_000])
		expect(row.slowest[0]!.shape).toBe('bun run typecheck')
		expect(row.slowest[1]!.shape).toBeNull()
		expect(row.shapes).toEqual(['bun test -t', 'bun run typecheck'])
	})

	test('the 14-day activity ends on the last day of the range and leaves days before it empty', () => {
		const p = part([
			{ day: '2026-11-20', cls: 'ls', durations: [300] },
			{ day: '2026-11-27', cls: 'ls', durations: [700] },
		])
		const row = toolsModel(p, filter('2026-11-20', '2026-11-27')).rows[0]!
		expect(row.activity).toHaveLength(14)
		expect(row.activity.slice(0, 6)).toEqual([null, null, null, null, null, null])
		expect(row.activity[6]).toBe(300)
		expect(row.activity[13]).toBe(700)
	})

	test('sessions summed over days are a ceiling unless the range is one day', () => {
		const p = part([{ day: '2026-11-02', cls: 'ls', durations: [1], sessions: 3 }])
		expect(toolsModel(p, filter('2026-11-01', '2026-11-30')).sessionsCeiling).toBe(true)
		expect(toolsModel(p, filter('2026-11-02', '2026-11-02')).sessionsCeiling).toBe(false)
	})
})

describe('rows and labels', () => {
	test('other and unclassified shell calls sort last whatever the key', () => {
		const p = part([
			{ day: '2026-11-02', cls: 'exec', durations: [90_000] },
			{ day: '2026-11-02', cls: 'other', durations: [80_000] },
			{ day: '2026-11-02', cls: 'git add', durations: [1_000] },
		])
		const rows = sortRows(toolsModel(p, filter(null, '2026-11-30')).rows, 'time', 'usd')
		expect(rows.map((r) => r.label)).toEqual(['git add', 'codex shell (unclassified)', 'other'])
	})

	test('MCP tools read as server and tool name', () => {
		expect(classLabel('mcp:claude_ai_Linear.save_issue', 'mcp')).toBe('mcp linear.save_issue')
		expect(classLabel('mcp:cua_repl', 'mcp')).toBe('mcp cua_repl')
		expect(classLabel('git diff', 'shell')).toBe('git diff')
	})

	test('durations read in two units at most', () => {
		expect([640, 9_040, 9_980, 59_000, 59_700, 61_000, 46_560_000, 176_400_000].map(formatDuration)).toEqual(['640ms', '9.0s', '10s', '59s', '1m 00s', '1m 01s', '12h 56m', '2d 1h'])
	})
})

describe('ToolsView', () => {
	const today = day('2026-11-27')
	const fixture = fixtureToolsPart(today)
	const render = (harnesses: string[], unit: 'usd' | 'tokens') =>
		renderToString(<ToolsView part={fixture} today={today} filters={{ range: { from: day('2026-11-01'), to: today }, harnesses: new Set(harnesses), repo: { kind: 'all' }, unit, priced: harnesses.includes('claude') }} />)

	test('a missing price is a "no price" mark with tokens, never $0', () => {
		const html = render(['codex'], 'usd')
		expect(html).toContain('data-basis="noPrice"')
		expect(html).not.toMatch(/\$0\.00/)
	})

	test('estimated and approximate numbers carry their mark; no subtitle under the title', () => {
		const html = render(['claude', 'codex'], 'usd')
		expect(html).toContain('data-basis="estimated"')
		expect(html).toContain('Not counted:')
		expect(html).toMatch(/<h1[^>]*><span id="tools-total">Tools<\/span><\/h1><div class="flex flex-wrap items-baseline/)
	})

	test('a priced row that rounds to $0 reads <$0.01, not "no price"', () => {
		const p = part([{ day: '2026-11-02', cls: 'ls', durations: [1], contextTokens: 10, contextUsd: 0.00001 }])
		const html = renderToString(<ToolsView part={p} today={day('2026-11-27')} filters={{ range: { from: day('2026-11-01'), to: day('2026-11-27') }, harnesses: new Set(['claude']), repo: { kind: 'all' }, unit: 'usd', priced: true }} />)
		expect(html).toContain('&lt;$0.01')
		expect(html).not.toContain('no price')
	})

	test('a priced row whose dollars round to 0 reads <$0.01', () => {
		const p = part([{ day: '2026-11-02', cls: 'ls', durations: [1], contextTokens: 10, contextUsd: 0 }])
		const html = renderToString(<ToolsView part={p} today={day('2026-11-27')} filters={{ range: { from: day('2026-11-01'), to: day('2026-11-27') }, harnesses: new Set(['claude']), repo: { kind: 'all' }, unit: 'usd', priced: true }} />)
		expect(html).toContain('&lt;$0.01')
		expect(html).not.toContain('$0.00')
	})

	test('a row with no priced context says "no price" with its tokens', () => {
		const html = render(['codex'], 'usd')
		expect(html).toMatch(/no price · (<!-- -->)?[\d.]+K tok/)
	})

	/** The visible text of each row's narrow block, tooltips left out. */
	const narrowRows = (html: string) =>
		html
			.replaceAll('<!-- -->', '')
			.split('role="listitem"')
			.slice(1)
			.map((row) => row.slice(row.indexOf('min-[900px]:hidden')).replace(/<div[^>]*role="tooltip"[\s\S]*?<\/div>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())

	test('a narrow row names every figure: total time, calls, median, failed (when any) and context cost', () => {
		const first = narrowRows(render(['claude'], 'usd'))[0]!
		expect(first).toMatch(/hidden"> \S+ [\dhms ]+ in total [\d,]+ calls? ~[\dhms. ]+ median ((&lt;)?\d+% failed )?~ ?\$[\d.,]+ context cost/)
		expect(narrowRows(render(['claude'], 'tokens'))[0]).toMatch(/[\d.]+[KM] tok context cost/)
		expect(narrowRows(render(['claude'], 'tokens'))[0]).not.toContain('$')
	})

	test('a narrow row leaves out a median it does not have and a context cost of zero, and says "1 call"', () => {
		const p = part([{ day: '2026-11-02', cls: 'ls', durations: [], calls: 1, contextTokens: 0, contextUsd: 0 }])
		const row = narrowRows(renderToString(<ToolsView part={p} today={day('2026-11-27')} filters={{ range: { from: day('2026-11-01'), to: day('2026-11-27') }, harnesses: new Set(['claude']), repo: { kind: 'all' }, unit: 'usd', priced: true }} />))[0]!
		expect(row).toMatch(/\b1 call\b(?!s)/)
		expect(row).not.toMatch(/median|context cost|failed/)
	})

	test('tokens mode shows context cost in tokens', () => {
		expect(render(['claude'], 'tokens')).toMatch(/K tok|M tok/)
	})
})
