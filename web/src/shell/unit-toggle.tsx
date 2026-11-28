import { cn } from '@/lib/utils'
import type { Unit } from './filters'

const NO_PRICE = 'Nothing in this filter has a price'

/**
 * `$ | Tokens`. With nothing priced in the filter, `$` is disabled and Tokens shows, but the saved choice stays `usd`,
 * so the panel returns to dollars once the filter has a price again.
 */
export function UnitToggle({ saved, priced, onChange }: { saved: Unit; priced: boolean; onChange: (unit: Unit) => void }) {
	const shown: Unit = priced ? saved : 'tokens'
	const item = (unit: Unit, label: string, disabled: boolean) => (
		<button
			type="button"
			role="radio"
			aria-checked={shown === unit}
			aria-label={unit === 'usd' ? 'Dollars' : 'Tokens'}
			disabled={disabled}
			title={disabled ? NO_PRICE : undefined}
			onClick={() => onChange(unit)}
			className={cn(
				'h-7 rounded-md px-2.5 text-[13px] transition-[background-color,color,box-shadow] duration-100 disabled:cursor-not-allowed disabled:opacity-45',
				shown === unit ? 'bg-background font-medium text-foreground shadow-[0_0_0_1px_var(--border),0_1px_2px_oklch(0_0_0/0.08)]' : 'text-muted-foreground enabled:hover:text-foreground',
				unit === 'usd' && 'min-w-8',
			)}
		>
			{label}
		</button>
	)
	return (
		<div role="radiogroup" aria-label="Unit" className="flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
			{item('usd', '$', !priced)}
			{item('tokens', 'Tokens', false)}
			{!priced && <span className="sr-only">{NO_PRICE}</span>}
		</div>
	)
}
