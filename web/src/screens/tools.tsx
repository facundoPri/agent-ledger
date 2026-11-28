import { useMemo } from 'react'
import { unpackTools } from '../../../src/engine/snapshot.ts'
import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { useSnapshotPart } from '@/shell/use-snapshot-part'
import { ToolsView } from './tools/view'

export function ToolsScreen({ filters, today }: ScreenProps) {
	const state = useSnapshotPart('tools')
	const packed = state.kind === 'ready' ? state.part : null
	const data = useMemo(() => (packed === null ? null : unpackTools(packed)), [packed])
	if (data !== null) return <ToolsView part={data} filters={filters} today={today} />
	return (
		<div className="flex flex-col gap-3">
			<ScreenTitle>Time in tools</ScreenTitle>
			<p className="text-[13px] text-muted-foreground" role={state.kind === 'error' ? 'alert' : 'status'}>
				{state.kind === 'error' ? `Tool data did not load (${state.errorName}).` : 'Loading tool calls…'}
			</p>
		</div>
	)
}
