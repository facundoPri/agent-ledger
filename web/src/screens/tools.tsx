import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import { ToolsView } from './tools/view'

export function ToolsScreen({ filters, today }: ScreenProps) {
	const state = useSnapshotPart('tools')
	if (state.kind === 'ready') return <ToolsView part={state.part} filters={filters} today={today} />
	return (
		<div className="flex flex-col gap-3">
			<ScreenTitle>Time in tools</ScreenTitle>
			<p className="text-[13px] text-muted-foreground" role={state.kind === 'error' ? 'alert' : 'status'}>
				{state.kind === 'error' ? `Tool data did not load (${state.errorName}).` : 'Loading tool calls…'}
			</p>
		</div>
	)
}
