import { ScreenTitle, type ScreenProps } from '@/shell/screen'
import { PricesSection } from './settings/prices'
import { usePrices } from './settings/use-prices'

export function SettingsScreen({ core, filters, snapshot, today }: ScreenProps) {
	const { state, save, reset } = usePrices()
	let body
	if (state.kind === 'error') body = <p className="mt-4 text-[13px] text-muted-foreground">Prices could not be read ({state.errorName}).</p>
	else if (state.kind === 'loading') body = <PricesSkeleton />
	else body = <PricesSection prices={state} core={core} filters={filters} snapshot={snapshot} today={today} save={save} reset={reset} />
	return (
		<>
			<ScreenTitle>Settings</ScreenTitle>
			{body}
		</>
	)
}

function PricesSkeleton() {
	return (
		<div aria-busy className="mt-4 flex flex-col gap-2">
			{[0, 1, 2, 3].map((i) => (
				<div key={i} className="h-7 rounded-md bg-muted" style={{ opacity: 1 - i * 0.2 }} />
			))}
		</div>
	)
}
