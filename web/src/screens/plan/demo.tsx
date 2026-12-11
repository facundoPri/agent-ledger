// Dev-only page for Plan on synthetic data: `npm run dev:fixtures`, then /src/screens/plan/demo.html.
// Query: ?s=full|statusline|monthly|enterprise-usd|enterprise-tokens|no-readings|weekly-short|weekly-only&h=claude,codex&unit=tokens&range=30d&repo=<id>|others&theme=dark.
// Not part of the panel build (vite builds index.html only).
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../../index.css'
import { RANGE_PRESETS, isoDay, resolveRange, type RangePreset, type RepoFilter } from '@/shell/filters'
import { PlanBody } from '../plan'
import { planFixture, type Scenario } from './fixtures'
import { coreRows, matches } from './model'

const q = new URLSearchParams(location.search)
const dark = q.get('theme') === 'dark' || (q.get('theme') === null && matchMedia('(prefers-color-scheme: dark)').matches)
document.documentElement.classList.toggle('dark', dark)
document.documentElement.classList.toggle('light', !dark)
document.body.classList.add('bg-background', 'text-foreground')

const now = Date.now()
const today = isoDay(new Date(now))
const fixture = planFixture(now, (q.get('s') ?? 'full') as Scenario)
const preset = (RANGE_PRESETS.some((p) => p.id === q.get('range')) ? q.get('range') : 'this-month') as RangePreset
const range = resolveRange({ kind: 'preset', preset }, today)
const harnesses = new Set((q.get('h') ?? 'claude,codex').split(','))
const repoParam = q.get('repo')
const repo: RepoFilter = repoParam === null ? { kind: 'all' } : repoParam === 'others' ? { kind: 'others' } : { kind: 'repo', id: repoParam }
const priced = coreRows(fixture.core).some((r) => r.usd !== null && r.usd > 0 && matches(r, { range, harnesses, repo }))
const filters = { range, harnesses, repo, unit: priced && q.get('unit') !== 'tokens' ? ('usd' as const) : ('tokens' as const), priced }
const wide = innerWidth >= 900

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<div className="mx-auto w-full max-w-[1200px] min-w-0 px-3 py-3">
			<PlanBody core={fixture.core} hourly={fixture.hourly} plan={{ kind: 'ready', plan: fixture.plan, timeZone: fixture.timeZone, errorName: null }} sessions={fixture.sessions} filters={filters} today={today} now={now} wide={wide} onPickDay={(day) => console.log('pick', day)} />
		</div>
	</StrictMode>,
)
