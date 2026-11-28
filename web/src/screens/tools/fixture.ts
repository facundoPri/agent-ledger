import { DURATION_BUCKET_UPPER_MS, DURATION_BUCKETS, durationBucket, sparseHistogram, type ToolFamily, type ToolsData } from '../../../../src/engine/snapshot.ts'
import { isoDay, type IsoDay } from '@/shell/filters'

interface ClassSpec {
	readonly cls: string
	readonly family: ToolFamily
	/** Calls on a busy day across every repo. */
	readonly perDay: number
	readonly medianMs: number
	readonly failRate: number
	readonly chainRate: number
	readonly shapes: readonly string[]
	/** Codex only, so its context cost has no price. */
	readonly codex?: boolean
}

const CLASSES: readonly ClassSpec[] = [
	{ cls: 'bun test', family: 'shell', perDay: 40, medianMs: 9_000, failRate: 0.36, chainRate: 0.45, shapes: ['bun test', 'bun run typecheck', 'bun test -t'] },
	{ cls: 'git add', family: 'shell', perDay: 38, medianMs: 3_100, failRate: 0.04, chainRate: 0.9, shapes: ['git add -A', 'git add'] },
	{ cls: 'python3', family: 'shell', perDay: 100, medianMs: 800, failRate: 0.05, chainRate: 0.6, shapes: ['python3 -c', 'python3'] },
	{ cls: 'npm install', family: 'shell', perDay: 8, medianMs: 15_000, failRate: 0.07, chainRate: 0.7, shapes: ['npm install', 'npm ci'] },
	{ cls: 'gh pr', family: 'shell', perDay: 35, medianMs: 2_500, failRate: 0.07, chainRate: 0.3, shapes: ['gh pr view --json', 'gh pr checks', 'gh pr create --title --body'] },
	{ cls: 'WebFetch', family: 'builtin', perDay: 15, medianMs: 7_700, failRate: 0.004, chainRate: 0, shapes: [] },
	{ cls: 'browser', family: 'shell', perDay: 26, medianMs: 3_700, failRate: 0.1, chainRate: 0.2, shapes: ['ego-browser screenshot', 'agent-browser open', 'playwright test'] },
	{ cls: 'Edit', family: 'builtin', perDay: 75, medianMs: 1_200, failRate: 0.03, chainRate: 0, shapes: [] },
	{ cls: 'git status', family: 'shell', perDay: 90, medianMs: 740, failRate: 0.02, chainRate: 0.85, shapes: ['git status --short', 'git status'] },
	{ cls: 'git diff', family: 'shell', perDay: 110, medianMs: 640, failRate: 0.03, chainRate: 0.88, shapes: ['git diff --stat', 'git diff'] },
	{ cls: 'node', family: 'shell', perDay: 34, medianMs: 1_500, failRate: 0.08, chainRate: 0.5, shapes: ['node --test', 'node'] },
	{ cls: 'sed', family: 'shell', perDay: 150, medianMs: 385, failRate: 0.02, chainRate: 0.95, shapes: ['sed -n', 'sed -i'] },
	{ cls: 'grep', family: 'shell', perDay: 190, medianMs: 275, failRate: 0.02, chainRate: 0.9, shapes: ['grep -rn', 'grep -n'] },
	{ cls: 'mcp:claude_ai_Linear.save_issue', family: 'mcp', perDay: 12, medianMs: 5_800, failRate: 0.004, chainRate: 0, shapes: [] },
	{ cls: 'Read', family: 'builtin', perDay: 260, medianMs: 120, failRate: 0.01, chainRate: 0, shapes: [] },
	{ cls: 'Agent', family: 'subagent', perDay: 4, medianMs: 180_000, failRate: 0.02, chainRate: 0, shapes: [] },
	{ cls: 'AskUserQuestion', family: 'builtin', perDay: 1, medianMs: 93_000, failRate: 0, chainRate: 0, shapes: [] },
	{ cls: 'cargo build', family: 'shell', perDay: 5, medianMs: 21_000, failRate: 0.15, chainRate: 0.4, shapes: ['cargo build --release'] },
	{ cls: 'curl', family: 'shell', perDay: 20, medianMs: 600, failRate: 0.06, chainRate: 0.3, shapes: ['curl -s', 'curl -sS -o'] },
	{ cls: 'ls', family: 'shell', perDay: 70, medianMs: 90, failRate: 0.01, chainRate: 0.6, shapes: ['ls -la', 'ls'] },
	{ cls: 'mcp:pencil.execute', family: 'mcp', perDay: 2, medianMs: 2_400, failRate: 0.1, chainRate: 0, shapes: [] },
	{ cls: 'Write', family: 'builtin', perDay: 40, medianMs: 300, failRate: 0.01, chainRate: 0, shapes: [] },
	{ cls: 'exec', family: 'shell', perDay: 160, medianMs: 1_100, failRate: 0.04, chainRate: 0, shapes: [], codex: true },
	{ cls: 'other', family: 'shell', perDay: 6, medianMs: 2_000, failRate: 0.05, chainRate: 0.5, shapes: [] },
]
const REPOS: readonly (string | null)[] = ['agent-ledger', 'notes-app', 'website', null]
const REPO_WEIGHT = [1, 0.5, 0.25, 0.15]
const DAYS = 60

/** Synthetic `tools` part for tests and the demo page. Same numbers for the same `today`. */
export function fixtureToolsPart(today: IsoDay): ToolsData {
	let seed = 11
	const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
	const [y, m, d] = today.split('-').map(Number) as [number, number, number]
	const days: IsoDay[] = Array.from({ length: DAYS }, (_, i) => isoDay(new Date(y, m - 1, d - (DAYS - 1 - i))))
	const harnesses = ['claude', 'codex']
	const shapeDict: string[] = []
	const shapeId = (s: string) => (shapeDict.includes(s) ? shapeDict.indexOf(s) : shapeDict.push(s) - 1)
	const sessions: string[] = []
	const t: ToolsData['toolDaily'] = { day: [], harness: [], repo: [], cls: [], calls: [], ms: [], timed: [], errors: [], chained: [], background: [], sessions: [], contextTokens: [], contextUsd: [], contextUnpricedTokens: [], hist: [] }
	const slow: (ToolsData['slowest'] extends infer S ? { [K in keyof S]: S[K] extends (infer E)[] ? E : never } : never)[] = []
	days.forEach((day, di) => {
		const date = new Date(y, m - 1, d - (DAYS - 1 - di))
		const busy = date.getDay() === 0 || date.getDay() === 6 ? 0.25 : 1
		REPOS.forEach((_, ri) => {
			CLASSES.forEach((spec, ci) => {
				const harness = spec.codex ? 1 : rand() < 0.2 ? 1 : 0
				const calls = Math.round(spec.perDay * busy * REPO_WEIGHT[ri]! * (0.3 + rand()))
				if (calls === 0) return
				const hist = new Array<number>(DURATION_BUCKETS).fill(0)
				let ms = 0
				let slowest = 0
				for (let c = 0; c < calls; c += 1) {
					const one = Math.round(spec.medianMs * Math.exp((rand() - 0.5) * 2.6))
					ms += one
					hist[durationBucket(one)]! += 1
					slowest = Math.max(slowest, one)
				}
				const background = spec.cls === 'bun test' && rand() < 0.2 ? 1 : 0
				const contextTokens = Math.round(calls * (spec.family === 'builtin' ? 3_000 : 1_200) * (1 + rand()))
				t.day.push(di)
				t.harness.push(harness)
				t.repo.push(ri)
				t.cls.push(ci)
				t.calls.push(calls + background)
				t.ms.push(ms)
				t.timed.push(calls)
				t.errors.push(Math.round(calls * spec.failRate))
				t.chained.push(Math.round(calls * spec.chainRate))
				t.background.push(background)
				t.sessions.push(Math.max(1, Math.round(calls / 12)))
				t.contextTokens.push(contextTokens)
				t.contextUsd.push(harness === 1 ? null : Math.round(contextTokens * 0.000_004 * 1e4) / 1e4)
				t.contextUnpricedTokens.push(harness === 1 ? contextTokens : 0)
				t.hist.push(sparseHistogram(hist))
				const session = `fixture-${di}-${ri}-${harness}`
				if (!sessions.includes(session)) sessions.push(session)
				const shape = spec.shapes.length === 0 ? -1 : shapeId(spec.shapes[Math.floor(rand() * spec.shapes.length)]!)
				slow.push({ day: di, harness, repo: ri, cls: ci, ms: Math.min(slowest, DURATION_BUCKET_UPPER_MS.at(-1)! * 2), session: sessions.indexOf(session), span: `toolu_${di}_${ri}_${ci}`, shape })
			})
		})
	})
	slow.sort((a, b) => b.ms - a.ms)
	const slowest: ToolsData['slowest'] = { day: [], harness: [], repo: [], cls: [], ms: [], session: [], span: [], shape: [] }
	for (const s of slow) for (const k of Object.keys(slowest) as (keyof typeof slowest)[]) (slowest[k] as unknown[]).push(s[k])
	return {
		part: 'tools',
		version: `fixture|${today}`,
		builtAt: Date.now(),
		dims: {
			day: days,
			harness: harnesses,
			repo: [...REPOS],
			cls: CLASSES.map((c) => c.cls),
			family: CLASSES.map((c) => c.family),
			session: sessions,
			shape: shapeDict,
			clsShapes: CLASSES.map((c) => c.shapes.map(shapeId)),
		},
		toolDaily: t,
		slowest,
	}
}
