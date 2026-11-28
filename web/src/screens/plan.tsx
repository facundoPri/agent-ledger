import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { PlanPanel } from '@/views/plan'

/** Until the v2 Plan screen lands, the title and the existing plan cards: Codex's when Codex is the only harness, else Claude's. */
export function PlanScreen({ filters }: ScreenProps) {
	const harnesses = filters.harnesses
	const provider = harnesses.size === 1 && harnesses.has('codex') ? 'codex' : 'claude'
	return (
		<div className="space-y-3">
			<ScreenTitle>Plan</ScreenTitle>
			<PlanPanel provider={provider} />
		</div>
	)
}
