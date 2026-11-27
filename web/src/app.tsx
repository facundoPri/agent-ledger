import { DownloadIcon, MonitorIcon, MoonIcon, MoreHorizontalIcon, RefreshCwIcon, SunIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TimeRangePreset } from '../../src/domain.ts'
import type { ToolsGroupBy } from '../../src/engine/tools.ts'
import type { WorkspaceOption } from '../../src/engine/workspace.ts'
import type { ViewName } from '../../src/plugin/protocol.ts'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useLedgerView } from '@/data/use-view'
import { ALL_WORKSPACES, viewMatches, type ViewQuery } from '@/data/view-state'
import { PanelErrorBoundary } from '@/components/error-boundary'
import { applyBrowserTheme, host, readBrowserTheme, type BrowserTheme } from '@/orca'
import { CachePanel, SkillsPanel, SummaryPanel, ToolsPanel, WastePanel, WorkPanel } from '@/views/ledger'
import { PlanPanel, type PlanHandle } from '@/views/plan'
import type { PlanProvider } from '@/views/plan-mount'

type Screen = 'plan' | ViewName

const SCREENS: readonly { id: Screen; label: string; title: string }[] = [
	{ id: 'plan', label: 'Plan', title: 'Plan windows and monthly cost' },
	{ id: 'waste', label: 'Waste', title: 'Top waste drivers' },
	{ id: 'summary', label: 'Spend', title: 'Spend summary' },
	{ id: 'cache', label: 'Cache', title: 'Cache break autopsy' },
	{ id: 'tools', label: 'Tools', title: 'Context amplification' },
	{ id: 'skills', label: 'Skills', title: 'Skill ROI and dead weight' },
	{ id: 'work', label: 'Tickets', title: 'Ticket unit economics' },
]

const RANGES: readonly { value: TimeRangePreset; label: string }[] = [
	{ value: '7d', label: '7d' },
	{ value: '30d', label: '30d' },
	{ value: 'all', label: 'All' },
]

interface Prefs {
	screen: Screen
	range: TimeRangePreset
	workspaceId: string
	by: ToolsGroupBy
	unusedOnly: boolean
	provider: PlanProvider
}

const DEFAULT_PREFS: Prefs = { screen: 'plan', range: 'all', workspaceId: ALL_WORKSPACES, by: 'tool', unusedOnly: false, provider: 'claude' }
const PREFS_KEY = 'ui:prefs'

/** Keeps only valid values from storage: a bad or old value falls back to the default. */
function parsePrefs(raw: unknown): Prefs {
	const v = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
	const pick = <T,>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback)
	return {
		screen: pick(v.screen, SCREENS.map((s) => s.id), DEFAULT_PREFS.screen),
		range: pick(v.range, ['7d', '30d', 'all'] as const, DEFAULT_PREFS.range),
		workspaceId: typeof v.workspaceId === 'string' && v.workspaceId.trim() !== '' ? v.workspaceId : ALL_WORKSPACES,
		by: pick(v.by, ['tool', 'program', 'mcp'] as const, DEFAULT_PREFS.by),
		unusedOnly: v.unusedOnly === true,
		provider: pick(v.provider, ['claude', 'codex'] as const, DEFAULT_PREFS.provider),
	}
}

export function App() {
	const [prefs, setPrefs] = useState<Prefs | null>(null)
	useEffect(() => {
		let live = true
		host.storage.get(PREFS_KEY).then(
			(raw) => live && setPrefs(parsePrefs(raw)),
			() => live && setPrefs(DEFAULT_PREFS),
		)
		return () => {
			live = false
		}
	}, [])
	if (prefs === null) return null
	return <Ledger initial={prefs} />
}

function Ledger({ initial }: { initial: Prefs }) {
	const [prefs, setPrefsState] = useState(initial)
	const [workspaces, setWorkspaces] = useState<readonly WorkspaceOption[]>([])
	const [feedback, setFeedback] = useState<{ tone: 'ok' | 'danger' | 'warn'; text: string } | null>(null)
	const plan = useRef<PlanHandle>(null)

	const update = useCallback((patch: Partial<Prefs>) => {
		setFeedback(null)
		setPrefsState((prev) => ({ ...prev, ...patch }))
	}, [])
	const firstPrefs = useRef(true)
	useEffect(() => {
		if (firstPrefs.current) {
			firstPrefs.current = false
			return
		}
		void host.storage.set(PREFS_KEY, prefs as never).catch(() => undefined)
	}, [prefs])

	const screen = prefs.screen
	const query: ViewQuery = { name: screen === 'plan' ? 'waste' : screen, range: prefs.range, workspaceId: prefs.workspaceId, by: prefs.by, unusedOnly: prefs.unusedOnly }
	const view = useLedgerView(query, {
		onWorkspaces: setWorkspaces,
		onWorkspaceMissing: () => update({ workspaceId: ALL_WORKSPACES }),
		enabled: screen !== 'plan',
	})
	const meta = SCREENS.find((s) => s.id === screen)!

	const workspaceOptions = [{ value: ALL_WORKSPACES, label: 'All workspaces' }, ...workspaces.map((w) => ({ value: w.id, label: w.label }))]
	if (!workspaceOptions.some((o) => o.value === prefs.workspaceId)) workspaceOptions.push({ value: prefs.workspaceId, label: prefs.workspaceId })

	// Export only what is on screen: not a tools or skills view still showing the previous grouping.
	const canExport = screen !== 'plan' && view.state.kind === 'ready' && viewMatches(query, view.state.data)
	const refresh = () => (screen === 'plan' ? plan.current?.refresh() : view.refresh())
	const exportJson = async () => {
		if (!canExport || view.state.kind !== 'ready') return
		const variant = screen === 'tools' ? `-${prefs.by}` : screen === 'skills' && prefs.unusedOnly ? '-unused' : ''
		const suggestedName = `agent-ledger-${screen}${variant}-${prefs.range}.json`
		try {
			const result = await host.saveAs({ suggestedName, mimeType: 'application/json', data: JSON.stringify(view.state.data, null, 2) })
			setFeedback(result.status === 'saved' ? { tone: 'ok', text: `Exported ${suggestedName}` } : null)
		} catch (error) {
			const err = error as { code?: string; message?: string }
			setFeedback(err.code === 'unavailable' ? { tone: 'warn', text: err.message ?? 'Export unavailable.' } : { tone: 'danger', text: `Export failed (${err.code ?? 'action_failed'}).` })
		}
	}

	return (
		<div className="@container mx-auto w-full max-w-[1120px] min-w-0 px-3 pt-2 pb-6">
			<header className="sticky top-0 z-10 -mx-3 space-y-2 border-b bg-background/95 px-3 pt-1 pb-2 backdrop-blur">
				<div className="flex min-w-0 items-center gap-1.5">
					<div className="min-w-0 flex-1 @2xl:hidden">
						<Select value={screen} onValueChange={(v) => update({ screen: v as Screen })}>
							<SelectTrigger className="h-8 w-full min-w-0 font-medium" aria-label="View">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectGroup>
									<SelectLabel>Plan</SelectLabel>
									<SelectItem value="plan">Plan</SelectItem>
								</SelectGroup>
								<SelectGroup>
									<SelectLabel>Ledger</SelectLabel>
									{SCREENS.filter((s) => s.id !== 'plan').map((s) => (
										<SelectItem key={s.id} value={s.id}>
											{s.label}
										</SelectItem>
									))}
								</SelectGroup>
							</SelectContent>
						</Select>
					</div>
					<ToggleGroup type="single" variant="outline" size="sm" value={screen} onValueChange={(v) => v !== '' && update({ screen: v as Screen })} className="hidden min-w-0 flex-1 @2xl:flex" aria-label="View">
						{SCREENS.map((s) => (
							<ToggleGroupItem key={s.id} value={s.id} className="px-2.5 text-xs">
								{s.label}
							</ToggleGroupItem>
						))}
					</ToggleGroup>
					<Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label="Refresh" onClick={refresh}>
						<RefreshCwIcon />
					</Button>
					<MoreMenu canExport={canExport} onExport={() => void exportJson()} />
				</div>
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{screen === 'plan' ? (
						<ToggleGroup type="single" variant="outline" size="sm" value={prefs.provider} onValueChange={(v) => v !== '' && update({ provider: v as PlanProvider })} aria-label="Provider">
							<ToggleGroupItem value="claude" className="px-3 text-xs">
								Claude
							</ToggleGroupItem>
							<ToggleGroupItem value="codex" className="px-3 text-xs">
								Codex
							</ToggleGroupItem>
						</ToggleGroup>
					) : (
						<>
							<ToggleGroup type="single" variant="outline" size="sm" value={prefs.range} onValueChange={(v) => v !== '' && update({ range: v as TimeRangePreset })} aria-label="Range" className="shrink-0">
								{RANGES.map((r) => (
									<ToggleGroupItem key={r.value} value={r.value} className="px-2.5 text-xs">
										{r.label}
									</ToggleGroupItem>
								))}
							</ToggleGroup>
							<Select value={prefs.workspaceId} onValueChange={(v) => update({ workspaceId: v })}>
								<SelectTrigger size="sm" className="h-8 min-w-0 flex-1 basis-32 text-xs" aria-label="Workspace">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{workspaceOptions.map((o) => (
										<SelectItem key={o.value} value={o.value}>
											{o.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</>
					)}
				</div>
			</header>

			<PanelErrorBoundary resetKey={screen}>
			<main className="mt-3 min-w-0 space-y-4">
				<h2 className="text-sm font-semibold">{meta.title}</h2>
				{feedback !== null && <p className={feedback.tone === 'ok' ? 'text-xs text-success' : feedback.tone === 'warn' ? 'text-xs text-warning' : 'text-xs text-destructive'}>{feedback.text}</p>}
				{screen === 'plan' && <PlanPanel ref={plan} provider={prefs.provider} />}
				{screen === 'waste' && <WastePanel state={view.state} onRetry={view.refresh} onLoadMore={view.loadMore} />}
				{screen === 'summary' && <SummaryPanel state={view.state} onRetry={view.refresh} onLoadMore={view.loadMore} />}
				{screen === 'cache' && <CachePanel state={view.state} onRetry={view.refresh} onLoadMore={view.loadMore} />}
				{screen === 'tools' && <ToolsPanel state={view.state} onRetry={view.refresh} onLoadMore={view.loadMore} by={prefs.by} onByChange={(by) => update({ by })} />}
				{screen === 'skills' && <SkillsPanel state={view.state} onRetry={view.refresh} onLoadMore={view.loadMore} unusedOnly={prefs.unusedOnly} onUnusedOnlyChange={(unusedOnly) => update({ unusedOnly })} />}
				{screen === 'work' && <WorkPanel state={view.state} onRetry={view.refresh} onLoadMore={view.loadMore} />}
			</main>
			</PanelErrorBoundary>
		</div>
	)
}

function MoreMenu({ canExport, onExport }: { canExport: boolean; onExport: () => void }) {
	const [theme, setTheme] = useState<BrowserTheme>(readBrowserTheme)
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label="More">
					<MoreHorizontalIcon />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuItem disabled={!canExport} onSelect={onExport}>
					<DownloadIcon /> Export JSON
				</DropdownMenuItem>
				{!host.inOrca && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuLabel className="text-xs text-muted-foreground">Theme (browser only)</DropdownMenuLabel>
						<DropdownMenuRadioGroup
							value={theme}
							onValueChange={(v) => {
								setTheme(v as BrowserTheme)
								applyBrowserTheme(v as BrowserTheme)
							}}
						>
							<DropdownMenuRadioItem value="system">
								<MonitorIcon /> System
							</DropdownMenuRadioItem>
							<DropdownMenuRadioItem value="light">
								<SunIcon /> Light
							</DropdownMenuRadioItem>
							<DropdownMenuRadioItem value="dark">
								<MoonIcon /> Dark
							</DropdownMenuRadioItem>
						</DropdownMenuRadioGroup>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}
