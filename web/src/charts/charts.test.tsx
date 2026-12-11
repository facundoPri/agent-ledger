// Renders every chart from synthetic fixture data on the server. Charts take a fixed width here; without one they draw
// nothing until the frame measures a non-zero width.
import type { ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { Legend, nextWidth, niceMax, readWidth, shareText, valueAt } from './base'
import { HeatGrid, heatStep } from './heat-grid'
import { Meter } from './meter'
import { PackedLanes, foldGaps, packRows } from './packed-lanes'
import { modelPalette, NEUTRAL, TIME_KIND } from './palette'
import { SegmentedBar, segmentText } from './segmented-bar'
import { SmallMultiples } from './small-multiples'
import { StackedArea } from './stacked-area'
import { StackedColumns, type Bucket } from './stacked-columns'
import { placeLabel, TimeChart } from './time-chart'

const html = (el: ReactElement) => renderToString(el)
const count = (s: string, needle: string) => s.split(needle).length - 1
const fmt = (v: number) => `$${Math.round(v)}`

const palette = modelPalette(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'tail-model'])
const models = palette.order(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'tail-model'])
const series = models.map((m) => ({ key: m, label: m.replace(/^claude-/, ''), color: palette.color(m), ring: palette.ring(m) }))
const buckets: Bucket[] = Array.from({ length: 14 }, (_, i) => ({
	key: `2026-11-${String(i + 10).padStart(2, '0')}`,
	label: `Nov ${i + 10}`,
	tick: i % 7 === 0 ? `Nov ${i + 10}` : undefined,
	values: i === 3 ? {} : Object.fromEntries(models.map((m, k) => [m, (k + 1) * 10 + i])),
}))

describe('frame width', () => {
	test('keeps the last real width when the panel collapses to 0', () => {
		expect(nextWidth(0, 0)).toBe(0)
		expect(nextWidth(0, 412.4)).toBe(412)
		expect(nextWidth(412, 0)).toBe(412)
		expect(nextWidth(412, 300)).toBe(300)
		const el = { clientWidth: 500 }
		let width = readWidth(el)(0)
		el.clientWidth = 0
		width = readWidth(el)(width)
		expect(width).toBe(500)
	})

	test('an unmeasured chart draws nothing', () => {
		for (const el of [
			<StackedColumns buckets={buckets} series={series} fmt={fmt} label="Spend" />,
			<TimeChart x={[0, 10]} y={[0, 100]} lines={[]} xTicks={[]} yTicks={[]} label="Window" />,
			<StackedArea points={[{ x: 0, values: { a: 1 } }, { x: 1, values: { a: 2 } }]} series={[{ key: 'a', label: 'a', color: 'red' }]} xTicks={[]} fmt={fmt} xLabel={String} label="Area" />,
			<PackedLanes lanes={[{ key: 'm', label: 'Model', spans: [{ id: '1', start: 0, durMs: 10, color: 'red' }] }]} label="Timeline" />,
			<SmallMultiples buckets={buckets} series={series} fmt={fmt} label="By model" />,
		])
			expect(html(el)).not.toContain('<svg')
	})
})

describe('Meter', () => {
	test('measured fill, hatched estimate and the even-pace tick', () => {
		const out = html(<Meter used={62} measured={50} pace={40} tone="warn" label="5 h window" />)
		expect(out).toContain('aria-valuenow="62"')
		expect(out).toContain('data-part="measured"')
		expect(out).toContain('ck-hatch')
		expect(out).toContain('data-part="pace"')
	})

	test('a stale reading hatches the whole fill', () => {
		const out = html(<Meter used={30} stale label="Week" />)
		expect(out).not.toContain('data-part="measured"')
		expect(out).toContain('data-part="estimated"')
	})
})

describe('TimeChart', () => {
	test('lines by basis, the even-pace line, now, the gap bar, a callout and the strip', () => {
		const out = html(
			<TimeChart
				x={[0, 100]}
				y={[0, 100]}
				lines={[
					{ key: 'm', basis: 'measured', color: 'var(--chart-harness-claude)', area: true, points: [{ x: 0, y: 100 }, { x: 30, y: 80 }, { x: 50, y: 60 }] },
					{ key: 'e', basis: 'estimated', color: 'var(--chart-harness-claude)', points: [{ x: 50, y: 60 }, { x: 60, y: 55 }] },
					{ key: 'p', basis: 'projection', color: 'var(--chart-harness-claude)', points: [{ x: 60, y: 55 }, { x: 100, y: 20 }] },
				]}
				even={[{ x: 0, y: 100 }, { x: 100, y: 0 }]}
				now={60}
				gap={{ x: 60, from: 40, to: 55, tone: 'ok' }}
				callout={{ x: 60, y: 55, text: '~55% left, 15 pts ahead' }}
				strip={[{ from: 0, to: 40, share: 0.6, label: '5 h', parts: series.slice(0, 2).map((s) => ({ ...s, share: 0.5 })) }, { from: 40, to: 80, share: 0.3, label: '5 h', estimated: true }]}
				xTicks={[{ at: 0, label: 'Mon' }, { at: 50, label: 'Thu' }]}
				yTicks={[0, 50, 100].map((t) => ({ at: t, label: `${t}%` }))}
				label="Week window"
				width={480}
			/>,
		)
		for (const basis of ['measured', 'estimated', 'projection']) expect(out).toContain(`data-line="${basis}"`)
		for (const mark of ['even', 'now', 'gap', 'callout']) expect(out).toContain(`data-mark="${mark}"`)
		expect(out).toContain('stroke-dasharray="1 4"')
		expect(count(out, 'data-strip')).toBe(2)
		expect(html(<TimeChart x={[0, 100]} y={[0, 100]} lines={[]} xTicks={[]} yTicks={[]} strip={[{ from: -50, to: -10, share: 1, label: 'before' }, { from: 120, to: 150, share: 1, label: 'after' }]} label="w" width={300} />)).not.toContain('data-strip')
		expect(out).toContain('15 pts ahead')
	})
})

describe('StackedColumns', () => {
	test('one column per bucket, a segment per series present, rings hollow, end labels on wide', () => {
		const out = html(<StackedColumns buckets={buckets} series={series} fmt={fmt} label="Spend by model" width={720} />)
		expect(count(out, 'data-bucket=')).toBe(14)
		expect(count(out, 'data-seg=')).toBe(13 * 5)
		expect(out).toContain('stroke="var(--chart-ring)"')
		expect(count(out, 'data-seam')).toBe(13 * 3)
		expect(out).not.toContain('stroke="var(--chart-surface)"')
		expect(count(out, 'data-end-label=')).toBeGreaterThan(0)
	})

	test('degenerate props draw finite geometry', () => {
		for (const out of [
			html(<StackedColumns buckets={buckets} series={series} fmt={fmt} yTicks={[]} max={0} label="Spend" width={340} />),
			html(<StackedArea points={[{ x: 0, values: { a: 1 } }, { x: 1, values: { a: 2 } }]} series={[{ key: 'a', label: 'a', color: 'red' }]} xTicks={[]} fmt={fmt} xLabel={String} max={0} label="Area" width={300} />),
		])
			expect(out).not.toMatch(/NaN|Infinity/)
	})

	test('a model named like an Object property reads as 0, not NaN', () => {
		expect(valueAt({}, 'constructor')).toBe(0)
		const out = html(<StackedColumns buckets={[{ key: 'd', label: 'd', values: { a: 5 } }]} series={[{ key: 'constructor', label: 'c', color: 'red' }, { key: 'a', label: 'a', color: 'blue' }]} fmt={fmt} label="Spend" width={340} />)
		expect(out).not.toMatch(/NaN/)
		expect(count(out, 'data-seg=')).toBe(1)
	})

	test('a ring passed below a filled series still stacks on top', () => {
		const ring = { key: 'tail', label: 'tail', color: 'var(--chart-ring)', ring: true }
		const out = html(<StackedColumns buckets={[{ key: 'd', label: 'd', values: { tail: 5, a: 5 } }]} series={[ring, { key: 'a', label: 'a', color: 'red' }]} fmt={fmt} label="Spend" width={340} />)
		expect(out.indexOf('data-seg="a"')).toBeLessThan(out.indexOf('data-seg="tail"'))
		expect(out).not.toContain('data-seam')
	})

	test('narrow drops the end labels', () => {
		expect(html(<StackedColumns buckets={buckets} series={series} fmt={fmt} label="Spend" width={340} />)).not.toContain('data-end-label=')
	})

	test('an empty range draws the axis and no segment', () => {
		const out = html(<StackedColumns buckets={[]} series={series} fmt={fmt} label="Spend" width={340} />)
		expect(out).toContain('<svg')
		expect(out).not.toContain('data-seg=')
	})
})

describe('SmallMultiples', () => {
	test('one panel per series on one scale, dates only on the bottom row', () => {
		const out = html(<SmallMultiples buckets={buckets} series={series} totals={{ [series[0]!.key]: '$120' }} fmt={fmt} label="By model" width={800} />)
		expect(count(out, 'data-panel=')).toBe(5)
		expect(out).toContain('repeat(2, minmax(0, 1fr))')
		expect(out).toContain('$120')
		expect(count(out, '>Nov 10<')).toBe(2)
	})

	test('narrow is one column', () => {
		expect(html(<SmallMultiples buckets={buckets} series={series} fmt={fmt} label="By model" width={360} />)).toContain('repeat(1, minmax(0, 1fr))')
	})
})

describe('StackedArea', () => {
	test('one band per series and a direct label where the band is tall enough', () => {
		const points = Array.from({ length: 10 }, (_, i) => ({ x: i, values: { read: 100 + i * 20, write: 40, miss: 2 } }))
		const parts = [
			{ key: 'read', label: 'cache read', ...NEUTRAL[2]! },
			{ key: 'write', label: 'cache write', ...NEUTRAL[1]! },
			{ key: 'miss', label: 'uncached', ...NEUTRAL[0]! },
		]
		const out = html(<StackedArea points={points} series={parts} xTicks={[{ at: 0, label: '10:00' }]} fmt={(v) => `${v}`} xLabel={String} label="Context" width={600} />)
		expect(count(out, 'data-band=')).toBe(3)
		expect(count(out, 'data-seam')).toBe(2)
		expect(out).toContain('data-end-label="read"')
		expect(out).not.toContain('data-end-label="miss"')
	})
})

describe('HeatGrid', () => {
	test('a cell per row and column, shaded on a square-root scale', () => {
		const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => ({ key: d, label: d }))
		const hours = Array.from({ length: 24 }, (_, h) => ({ key: String(h), label: String(h).padStart(2, '0'), tick: h % 6 === 0 }))
		const cells = days.map((_, d) => hours.map((_, h) => (h >= 9 && h <= 18 ? d * 10 + h : 0)))
		const out = html(<HeatGrid rows={days} cols={hours} cells={cells} fmt={fmt} per="/h" label="By weekday and hour" />)
		expect(count(out, 'data-step=')).toBe(7 * 24)
		expect(out).toContain('data-step="-1"')
		expect(out).toContain('data-step="4"')
		expect(heatStep(25, 100)).toBe(2)
		expect(heatStep(0, 100)).toBe(-1)
	})
})

describe('PackedLanes', () => {
	const t0 = Date.UTC(2026, 10, 25, 9)
	const min = 60_000
	test('packs overlapping subagents so every one is drawn, and folds idle gaps', () => {
		const subs = [0, 1, 2, 3].map((i) => ({ id: `s${i}`, start: t0 + i * min, durMs: 10 * min, color: palette.color('claude-sonnet-5-5') }))
		const lanes = [
			{ key: 'model', label: 'Model', spans: [{ id: 'm1', start: t0, durMs: 5 * min, color: palette.color('claude-opus-5-5') }, { id: 'm2', start: t0 + 90 * min, durMs: 5 * min, color: palette.color('tail-model'), ring: true }] },
			{ key: 'tools', label: 'Tools', spans: [{ id: 't1', start: t0 + 2 * min, durMs: min, color: TIME_KIND.tool.color }] },
			{ key: 'subs', label: 'Subagents', spans: subs, rows: 6 },
		]
		const out = html(<PackedLanes lanes={lanes} markers={[{ at: t0 + 3 * min, tip: 'opus → sonnet' }]} label="Timeline" width={600} />)
		expect(count(out, 'data-span=')).toBe(7)
		expect(count(out, 'data-row="subs:')).toBe(4)
		expect(count(out, 'data-fold')).toBe(1)
		expect(count(out, 'data-marker="up"')).toBe(1)
	})

	test('draws each marker in its shape, and moves one beside a marker of another shape at the same moment', () => {
		const lanes = [{ key: 'model', label: 'Model', spans: [{ id: 'm1', start: t0, durMs: 10 * min, color: palette.color('claude-opus-5-5') }] }]
		const at = t0 + 5 * min
		const out = html(<PackedLanes lanes={lanes} markers={[{ at, tip: 'compaction', shape: 'diamond' }, { at, tip: 'model', shape: 'up' }, { at: t0 + 2 * min, tip: 'rebuild', shape: 'down', color: 'var(--chart-warn)' }]} label="Timeline" width={600} />)
		expect(count(out, 'data-marker="diamond"')).toBe(1)
		expect(count(out, 'data-marker="down"')).toBe(1)
		expect(out).toContain('fill="var(--chart-warn)"')
		const xs = [...out.matchAll(/data-marker="(?:diamond|up)" d="M([\d.]+),/g)].map((m) => Number(m[1]))
		// The diamond's path starts at its centre, the triangle's 3.5 px left of it: 8 px apart once side by side.
		expect(xs[1]! + 3.5 - xs[0]!).toBeCloseTo(8)
	})

	/** The centre of each marker, by shape. */
	const centres = (out: string) =>
		[...out.matchAll(/data-marker="(\w+)" d="M([\d.]+),/g)].map((m) => Number(m[2]) + (m[1] === 'up' ? 3.5 : m[1] === 'down' ? 4 : 0))

	test('three marks at one moment all stay visible, and a mark at the end stays inside the chart', () => {
		const lanes = [{ key: 'model', label: 'Model', spans: [{ id: 'm1', start: t0, durMs: 10 * min, color: palette.color('claude-opus-5-5') }] }]
		const mid = t0 + 5 * min
		const end = t0 + 10 * min
		const three = (at: number) => (['down', 'diamond', 'up'] as const).map((shape) => ({ at, tip: shape, shape }))
		for (const at of [mid, end]) {
			const xs = centres(html(<PackedLanes lanes={lanes} markers={three(at)} label="Timeline" width={600} />))
			expect(xs).toHaveLength(3)
			for (let i = 0; i < xs.length; i += 1) for (let j = i + 1; j < xs.length; j += 1) expect(Math.abs(xs[i]! - xs[j]!)).toBeGreaterThanOrEqual(8)
			expect(Math.max(...xs)).toBeLessThanOrEqual(600)
		}
	})

	test('a mark that opens something is a named button', () => {
		const lanes = [{ key: 'model', label: 'Model', spans: [{ id: 'm1', start: t0, durMs: 10 * min, color: palette.color('claude-opus-5-5') }] }]
		const out = html(<PackedLanes lanes={lanes} markers={[{ at: t0 + min, tip: 'rebuild', shape: 'down', label: 'Cache rebuild at 09:01, open the request', onOpen: () => {} }, { at: t0 + 2 * min, tip: 'model' }]} label="Timeline" width={600} />)
		expect(count(out, 'role="button"')).toBe(1)
		expect(out).toContain('aria-label="Cache rebuild at 09:01, open the request"')
	})

	test('packRows reuses a row once it frees and caps the row count', () => {
		const s = (start: number, durMs: number) => ({ start, durMs })
		expect(packRows([s(0, 10), s(10, 5), s(5, 10)], 6).map((r) => r.length)).toEqual([2, 1])
		expect(packRows([s(0, 10), s(1, 10), s(2, 10)], 2)).toHaveLength(2)
	})

	test('foldGaps squeezes a gap over the threshold to a sliver', () => {
		const axis = foldGaps([{ start: 0, durMs: 100 }, { start: 10_000, durMs: 100 }], 1_000)
		expect(axis.segs).toHaveLength(2)
		expect(axis.x(10_000)).toBeLessThan(0.6)
		expect(axis.x(10_100)).toBeCloseTo(1, 5)
	})
})

describe('SegmentedBar', () => {
	const parts = [
		{ key: 'shell', label: 'Shell commands', value: 54, ...NEUTRAL[0]! },
		{ key: 'mcp', label: 'MCP', value: 30, ...NEUTRAL[1]! },
		{ key: 'tiny', label: 'Built-in', value: 1, ...NEUTRAL[3]! },
		{ key: 'zero', label: 'Nothing', value: 0, ...NEUTRAL[4]! },
	]
	test('tall names a part when it fits, else its share, else nothing; zero parts draw nothing', () => {
		const out = html(<SegmentedBar parts={parts} height={22} label="Tools by family" width={400} />)
		expect(count(out, 'data-part=')).toBe(3)
		expect(out).toContain('Shell commands 64%')
		expect(out).not.toContain('>Built-in')
		expect(out).toContain('aria-label="Tools by family: Shell commands 64%, MCP 35%, Built-in 1%"')
	})

	test('thin carries no text', () => {
		expect(html(<SegmentedBar parts={parts} label="Tools" width={400} />)).not.toContain('<span style')
		expect(segmentText('Shell', 0.5, 200, 8)).toBeNull()
		expect(segmentText('A very long family name', 0.2, 40, 22)).toBe('20%')
	})
})

describe('pieces', () => {
	test('legend in the order given, rings hollow', () => {
		const out = html(<Legend items={series} values={{ [series[0]!.key]: '$12' }} />)
		expect(out.indexOf(series[0]!.label)).toBeLessThan(out.indexOf(series[1]!.label))
		expect(out).toContain('data-ring="true"')
		expect(out).toContain('$12')
	})

	test('niceMax and shareText', () => {
		expect(niceMax(0)).toBe(1)
		expect(niceMax(87)).toBe(100)
		expect(niceMax(1_100)).toBe(1_200)
		expect(shareText(0.004)).toBe('<1%')
		expect(shareText(0)).toBe('0%')
	})
})

describe('placeLabel', () => {
	const box = { l: 30, r: 300, t: 0, b: 120 }
	const inside = (at: { x: number; anchor: 'start' | 'end' }, tw: number) => {
		const x0 = at.anchor === 'start' ? at.x : at.x - tw
		return x0 - 5 >= box.l && x0 + tw + 5 <= box.r
	}

	test('a point at the right edge keeps its label inside, however many marks the inside spots cross', () => {
		const steps = Array.from({ length: 40 }, (_, i) => [30 + i * 7, 0, 30 + i * 7, 120] as const)
		const at = placeLabel(296, 118, 150, box, steps)
		expect(inside(at, 150)).toBe(true)
	})

	test('a point in a plot too short for any spot keeps its label inside vertically', () => {
		const flat = { l: 30, r: 300, t: 0, b: 20 }
		const at = placeLabel(160, 10, 60, flat, [])
		expect(at.y - 12 >= flat.t && at.y + 5 <= flat.b).toBe(true)
	})

	test('a label wider than every spot slides inside the plot', () => {
		const at = placeLabel(160, 60, 250, box, [])
		expect(inside(at, 250)).toBe(true)
	})
})
