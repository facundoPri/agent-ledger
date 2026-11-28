// Dev-only sample page for the chart kit: `npm run dev:fixtures`, then /src/charts/demo.html. Query: ?theme=dark&w=360.
// Not part of the panel build (vite builds index.html only). Every number here is synthetic.
import { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import { Legend, Swatch } from './base'
import { HeatGrid } from './heat-grid'
import { Meter } from './meter'
import { PackedLanes } from './packed-lanes'
import { HARNESSES, MODEL_HEX, NEUTRAL, TIME_KIND, harnessColor, modelPalette } from './palette'
import { SegmentedBar } from './segmented-bar'
import { SmallMultiples } from './small-multiples'
import { StackedArea } from './stacked-area'
import { StackedColumns, type Bucket } from './stacked-columns'
import { TimeChart } from './time-chart'

const HOUR = 3_600_000
const MIN = 60_000
const usd = (v: number) => (v >= 1000 ? `$${(v / 1000).toFixed(1)}K` : `$${Math.round(v)}`)
const tok = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${Math.round(v / 1e3)}K` : `${Math.round(v)}`)

const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'gpt-6.2-sol', 'gemini-4-neon']
const WEIGHT = [40, 26, 12, 9, 7, 0.6]
const palette = modelPalette(MODELS.map((model, i) => ({ model, tokens: WEIGHT[i]! * 1e6, priced: true })))
const order = palette.order(MODELS)
const short = (m: string) => m.replace(/^claude-/, '')
const modelSeries = order.map((m) => ({ key: m, label: short(m), color: palette.color(m), ring: palette.ring(m) }))

const noise = (i: number, k: number) => 0.55 + 0.45 * Math.abs(Math.sin(i * 1.7 + k * 2.3))
const days: Bucket[] = Array.from({ length: 30 }, (_, i) => {
	const d = new Date(2026, 9, 29 + i)
	const label = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
	const weekend = d.getDay() === 0 || d.getDay() === 6
	return {
		key: d.toISOString().slice(0, 10),
		label,
		tick: i % 7 === 0 ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : undefined,
		values: i === 9 ? {} : Object.fromEntries(MODELS.map((m, k) => [m, (weekend ? 0.3 : 1) * WEIGHT[k]! * 2.4 * noise(i, k)])),
		note: i === 9 ? 'No activity' : undefined,
	}
})
const harnessDays: Bucket[] = days.map((b, i) => ({ ...b, values: i === 9 ? ({} as Record<string, number>) : { claude: 90 * noise(i, 1), codex: 40 * noise(i, 2), opencode: 6 * noise(i, 3) } }))
const harnessSeries = (['claude', 'codex', 'opencode'] as const).map((h) => ({ key: h, label: h === 'claude' ? 'Claude' : h === 'codex' ? 'Codex' : 'opencode', color: harnessColor(h) }))

const weekStart = Date.UTC(2026, 10, 23, 8)
const weekEnd = weekStart + 7 * 24 * HOUR
const now = weekStart + 4.3 * 24 * HOUR
const measured = Array.from({ length: 40 }, (_, i) => {
	const x = weekStart + (i / 39) * (now - 6 * HOUR - weekStart)
	return { x, y: 100 - 46 * ((x - weekStart) / (now - weekStart)) ** 1.1 }
})
const estStart = measured.at(-1)!
const left = 52
const evenLeft = 100 * (1 - (now - weekStart) / (weekEnd - weekStart))
const strip = Array.from({ length: 12 }, (_, i) => {
	const from = weekStart + i * 9 * HOUR
	const share = 0.2 + 0.7 * noise(i, 4)
	const parts = order.slice(0, 4).map((m, k) => ({ key: m, label: short(m), color: palette.color(m), share: [0.4, 0.3, 0.2, 0.1][k]! }))
	return { from, to: from + 5 * HOUR, share: Math.min(1, share), label: `5 h window ${i + 1}`, parts: i % 3 === 0 ? undefined : parts, estimated: i === 11 }
}).filter((b) => b.to <= now)

const hours = Array.from({ length: 24 }, (_, h) => ({ key: String(h), label: String(h).padStart(2, '0'), tick: h % 6 === 0 }))
const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => ({ key: d, label: d }))
const heat = weekdays.map((_, d) => hours.map((_, h) => (h < 8 || h > 22 ? (h === 1 && d === 2 ? 4 : 0) : (d > 4 ? 6 : 30) * noise(d, h) * Math.sin(((h - 7) / 16) * Math.PI))))

const ctx = Array.from({ length: 60 }, (_, i) => ({ x: i, values: { read: 20_000 + i * 2_400 - (i > 38 ? 40_000 : 0), write: i === 39 ? 50_000 : 2_000 + 300 * noise(i, 1), miss: 800 } }))
const ctxSeries = [
	{ key: 'read', label: 'cache read', ...NEUTRAL[3]! },
	{ key: 'write', label: 'cache write', ...NEUTRAL[1]! },
	{ key: 'miss', label: 'uncached', ...NEUTRAL[0]! },
]

const t0 = Date.UTC(2026, 10, 25, 13)
const modelSpans = Array.from({ length: 28 }, (_, i) => ({ id: `m${i}`, start: t0 + i * 3 * MIN + (i > 18 ? 70 * MIN : 0), durMs: 1.4 * MIN, color: palette.color(i > 22 ? 'gemini-4-neon' : 'claude-opus-5-5'), ring: i > 22 && palette.ring('gemini-4-neon'), tip: <b>{i > 22 ? 'gemini-4-neon' : 'opus-5-5'}</b> }))
const toolSpans = Array.from({ length: 26 }, (_, i) => ({ id: `t${i}`, start: t0 + i * 3 * MIN + 1.5 * MIN + (i > 18 ? 70 * MIN : 0), durMs: (0.4 + noise(i, 2)) * MIN, color: i === 7 ? 'var(--chart-crit)' : TIME_KIND.tool.color, tip: <b>{i === 7 ? 'bun test (failed)' : 'bun test'}</b> }))
const waitSpans = [{ id: 'w1', start: t0 + 40 * MIN, durMs: 6 * MIN, color: TIME_KIND.wait.color, tip: <b>waiting on you</b> }]
const subSpans = Array.from({ length: 7 }, (_, i) => ({ id: `s${i}`, start: t0 + (5 + i * 4) * MIN, durMs: (8 + 3 * i) * MIN, color: palette.color(i % 2 ? 'claude-sonnet-5-5' : 'claude-haiku-5-5'), tip: <b>subagent {i + 1}</b> }))
const skillSpans = [{ id: 'k1', start: t0 + 10 * MIN, durMs: 14 * MIN, color: 'var(--chart-ink)', outline: true, tip: <b>tdd</b> }]

const families = [
	{ key: 'shell', label: 'Shell commands', value: 54, text: '6h 10m', ...NEUTRAL[0]! },
	{ key: 'mcp', label: 'MCP', value: 21, text: '2h 24m', ...NEUTRAL[1]! },
	{ key: 'builtin', label: 'Built-in', value: 17, text: '1h 57m', ...NEUTRAL[2]! },
	{ key: 'subagents', label: 'Subagents', value: 8, text: '55m', ...NEUTRAL[3]! },
]

function Panel({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section style={{ display: 'grid', gap: 8, minWidth: 0 }}>
			<h2 style={{ fontSize: 13, fontWeight: 600, margin: 0 }}>{title}</h2>
			{children}
		</section>
	)
}

function Demo() {
	const params = new URLSearchParams(location.search)
	const [dark, setDark] = useState(params.get('theme') === 'dark')
	const [w, setW] = useState(Number(params.get('w') ?? 0) || 1000)
	const [collapsed, setCollapsed] = useState(false)
	useEffect(() => {
		document.documentElement.classList.toggle('dark', dark)
		document.documentElement.classList.toggle('light', !dark)
	}, [dark])
	const btn = { height: 26, padding: '0 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'transparent', color: 'inherit', fontSize: 12 }
	return (
		<div style={{ padding: 16, display: 'grid', gap: 16, fontSize: 13 }}>
			<div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
				<button type="button" style={btn} onClick={() => setDark((d) => !d)}>
					{dark ? 'Light' : 'Dark'}
				</button>
				<button type="button" style={btn} onClick={() => setW((v) => (v === 360 ? 1000 : 360))}>
					{w === 360 ? 'Wide (1000)' : 'Narrow (360)'}
				</button>
				<button type="button" style={btn} onClick={() => setCollapsed((c) => !c)}>
					{collapsed ? 'Expand' : 'Collapse to 0'}
				</button>
			</div>
			<div data-frame style={{ width: collapsed ? 0 : w, maxWidth: '100%', overflow: 'hidden', display: 'grid', gap: 24, transition: 'width 200ms' }}>
				<Panel title="Palettes">
					<div className="ck-legend">
						{MODEL_HEX.map((hex, i) => (
							<span key={hex}>
								<Swatch color={`var(--chart-model-${i + 1})`} />
								slot {i + 1} {hex}
							</span>
						))}
						<span>
							<Swatch color="var(--chart-ring)" ring />
							ring = other model
						</span>
					</div>
					<Legend items={HARNESSES.map((h) => ({ key: h, label: h, color: harnessColor(h) }))} />
				</Panel>
				<Panel title="Meters">
					<Meter used={46} pace={61} label="Week" />
					<Meter used={82} measured={70} pace={55} tone="warn" label="5 h, estimated tail" />
					<Meter used={97} pace={80} tone="crit" label="Month" />
					<Meter used={38} stale pace={50} label="Stale reading" />
				</Panel>
				<Panel title="Week window">
					<TimeChart
						x={[weekStart, weekEnd]}
						y={[0, 100]}
						lines={[
							{ key: 'measured', basis: 'measured', color: harnessColor('claude'), area: true, points: measured },
							{ key: 'estimated', basis: 'estimated', color: harnessColor('claude'), points: [estStart, { x: now, y: left }] },
							{ key: 'proj', basis: 'projection', color: harnessColor('claude'), points: [{ x: now, y: left }, { x: weekEnd, y: 12 }] },
						]}
						even={[{ x: weekStart, y: 100 }, { x: weekEnd, y: 0 }]}
						now={now}
						gap={{ x: now, from: evenLeft, to: left, tone: 'ok' }}
						callout={{ x: now, y: left, text: `~${left}% left, ${Math.round(left - evenLeft)} pts ahead` }}
						strip={strip}
						xTicks={Array.from({ length: 7 }, (_, i) => ({ at: weekStart + (i + 0.5) * 24 * HOUR, label: new Date(weekStart + (i + 0.5) * 24 * HOUR).toUTCString().slice(0, 3) }))}
						yTicks={[0, 50, 100].map((t) => ({ at: t, label: `${t}%` }))}
						hover={(x) => <b>{new Date(x).toUTCString().slice(0, 22)}</b>}
						height={180}
						label="Weekly window burndown"
					/>
				</Panel>
				<Panel title="Usage by harness">
					<Legend items={harnessSeries} />
					<StackedColumns buckets={harnessDays} series={harnessSeries} fmt={usd} label="Spend per day by harness" />
				</Panel>
				<Panel title="Usage stacked by model">
					<Legend items={[...modelSeries].reverse()} />
					<StackedColumns buckets={days} series={modelSeries} fmt={usd} height={190} label="Spend per day by model" />
				</Panel>
				<Panel title="Usage by model">
					<SmallMultiples buckets={days} series={modelSeries} totals={Object.fromEntries(MODELS.map((m, i) => [m, usd(WEIGHT[i]! * 70)]))} fmt={usd} label="Spend per day, one panel per model" />
				</Panel>
				<Panel title="Context and cache">
					<Legend items={[...ctxSeries].reverse()} />
					<StackedArea points={ctx} series={ctxSeries} xTicks={[0, 20, 40].map((i) => ({ at: i, label: `#${i + 1}` }))} fmt={tok} xLabel={(x) => `Request ${x + 1}`} label="Prompt tokens per request" />
				</Panel>
				<Panel title="By weekday and hour">
					<HeatGrid rows={weekdays} cols={hours} cells={heat} fmt={usd} per="/h" label="Spend by weekday and hour" />
				</Panel>
				<Panel title="Timeline">
					<PackedLanes
						lanes={[
							{ key: 'model', label: 'Model', spans: modelSpans },
							{ key: 'tools', label: 'Tools', spans: toolSpans },
							{ key: 'skills', label: 'Skills', spans: skillSpans },
							{ key: 'you', label: 'You', spans: waitSpans },
							{ key: 'subs', label: 'Subagents', spans: subSpans, rows: 6 },
						]}
						markers={[{ at: t0 + 125 * MIN, tip: <b>opus-5-5 → gemini-4-neon</b> }]}
						label="Session timeline"
					/>
				</Panel>
				<Panel title="Tools by family">
					<SegmentedBar parts={families} height={22} label="Tool time by family" />
					<Legend items={families} />
					<SegmentedBar parts={families} label="Tool time by family, thin" />
				</Panel>
			</div>
		</div>
	)
}

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<Demo />
	</StrictMode>,
)
