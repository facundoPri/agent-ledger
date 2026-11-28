// Dev-only page for the Tools screen on a synthetic `tools` part: `npm run dev:fixtures`, then
// /src/screens/tools/demo.html?range=all&unit=tokens&open=2. The dev fixtures hold one tool call, so the screen's
// fixture QA runs here. Not part of the panel build (vite builds index.html only).
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../../index.css'
import { isoDay, resolveRange, type RangePreset, type RepoFilter, type Unit } from '@/shell/filters'
import { UnitToggle } from '@/shell/unit-toggle'
import { fixtureToolsPart } from './fixture'
import { ToolsView } from './view'

const params = new URLSearchParams(location.search)
const today = isoDay(new Date())
const part = fixtureToolsPart(today)
const savedUnit: Unit = params.get('unit') === 'tokens' ? 'tokens' : 'usd'
const repo: RepoFilter = params.get('repo') === 'others' ? { kind: 'others' } : params.get('repo') ? { kind: 'repo', id: params.get('repo')! } : { kind: 'all' }
const harnesses = new Set((params.get('harness') ?? 'claude,codex').split(','))
const priced = harnesses.has('claude')
// As the shell resolves it: with nothing priced the unit is tokens.
const unit: Unit = priced ? savedUnit : 'tokens'
const filters = { range: resolveRange({ kind: 'preset', preset: (params.get('range') ?? 'this-month') as RangePreset }, today), harnesses, repo, unit, priced }

const dark = matchMedia('(prefers-color-scheme: dark)').matches
document.documentElement.classList.toggle('dark', dark)
document.documentElement.classList.toggle('light', !dark)

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<div className="mx-auto flex min-h-screen w-full max-w-[1200px] min-w-0 flex-col px-3 pb-4">
			<header className="-mx-3 flex items-center justify-end border-b px-3 py-2">
				<UnitToggle saved={savedUnit} priced={priced} onChange={(u) => (location.search = new URLSearchParams({ ...Object.fromEntries(params), unit: u }).toString())} />
			</header>
			<main className="mt-3 min-w-0 flex-1">
				<ToolsView part={part} filters={filters} today={today} />
			</main>
		</div>
	</StrictMode>,
)
