import { formatAsOf } from './format'
import { formatDay } from '@/screens/settings/prices-model'

/** One line, wrapping at phone width: freshness, and in dollars what they are. Settings is the gear in the nav row. */
export function Footer({ asOf, pricesAsOf, dollars }: { asOf: number; pricesAsOf: string | null; dollars: boolean }) {
	return (
		<footer className="mt-8 flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t pt-3 text-xs text-muted-foreground">
			<span className="num">Data as of {formatAsOf(asOf)}.</span>
			{dollars && <span>Dollars are API-equivalent in USD at list prices{pricesAsOf === null ? '' : ` of ${formatDay(pricesAsOf)}`}, not a bill.</span>}
		</footer>
	)
}
