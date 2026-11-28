import { useId } from 'react'
import { cn } from '@/lib/utils'
import type { Unit } from './filters'

const NO_PRICE = 'Nothing in this filter has a price'

/**
 * `$ | Tokens`. With nothing priced in the filter, `$` is disabled and Tokens shows, but the saved choice stays `usd`,
 * so the panel returns to dollars once the filter has a price again.
 */
export function UnitToggle({ saved, priced, onChange }: { saved: Unit; priced: boolean; onChange: (unit: Unit) => void }) {
	const shown: Unit = priced ? saved : 'tokens'
	const reason = useId()
	const item = (unit: Unit, label: string, disabled: boolean) => (
		<button
			type="button"
			aria-pressed={shown === unit}
			disabled={disabled}
			title={disabled ? NO_PRICE : undefined}
			aria-describedby={disabled ? reason : undefined}
			onClick={() => onChange(unit)}
			className={cn(
				'h-7 rounded-md px-2.5 max-[900px]:h-[30px] text-[13px] transition-[background-color,color,box-shadow] duration-100 disabled:cursor-not-allowed disabled:opacity-45',
				shown === unit ? 'bg-background font-medium text-foreground shadow-[0_0_0_1px_var(--border),0_1px_2px_oklch(0_0_0/0.08)]' : 'text-muted-foreground enabled:hover:text-foreground',
				unit === 'usd' && 'min-w-8',
			)}
		>
			{unit === 'usd' ? (
				<>
					<span aria-hidden>$</span>
					<span className="sr-only">$ Dollars</span>
				</>
			) : (
				label
			)}
		</button>
	)
	return (
		<div role="group" aria-label="Unit" className="flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
			{item('usd', '$', !priced)}
			{item('tokens', 'Tokens', false)}
			{!priced && (
				<span id={reason} className="sr-only">
					{NO_PRICE}
				</span>
			)}
		</div>
	)
}
