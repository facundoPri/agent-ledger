import { ChevronRightIcon } from 'lucide-react'
import { Basis } from './basis'
import { formatAsOf } from './format'

/** One line: freshness, then Settings. */
export function Footer({ asOf, sample, onSettings }: { asOf: number; sample: boolean; onSettings: boolean }) {
	return (
		<footer className="mt-8 flex flex-wrap items-center gap-x-3 gap-y-1 border-t pt-3 text-xs text-muted-foreground">
			<span className="num">Data as of {formatAsOf(asOf)}. Dollars are API-equivalent, not a bill.</span>
			{sample && (
				<Basis kind="sample" explain="Filters read a built-in sample snapshot until the panel reads the ledger's snapshot.">
					sample data
				</Basis>
			)}
			{!onSettings && (
				<a href="#settings" className="-my-1.5 ml-auto inline-flex items-center gap-0.5 rounded-sm py-1.5 pl-2 text-foreground hover:underline">
					Settings
					<ChevronRightIcon aria-hidden className="size-3.5" />
				</a>
			)}
		</footer>
	)
}
