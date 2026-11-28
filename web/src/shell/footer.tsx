import { formatAsOf } from './format'

/** One line: freshness. Settings is the gear in the nav row. */
export function Footer({ asOf }: { asOf: number }) {
	return (
		<footer className="mt-8 flex flex-wrap items-center gap-x-3 gap-y-1 border-t pt-3 text-xs text-muted-foreground">
			<span className="num">Data as of {formatAsOf(asOf)}. Dollars are API-equivalent, not a bill.</span>
		</footer>
	)
}
