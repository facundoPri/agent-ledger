import { cn } from '@/lib/utils'
import { SCREENS, type ScreenId } from './route'

/** The one navigation row: five links, so each switch is a history entry. */
export function Nav({ current }: { current: ScreenId | null }) {
	return (
		<nav aria-label="Screens" className="flex min-w-0 shrink-0 gap-0.5 rounded-lg bg-muted p-0.5 max-[519px]:w-full">
			{SCREENS.map((s) => (
				<a
					key={s.id}
					href={`#${s.id}`}
					aria-current={current === s.id ? 'page' : undefined}
					className={cn(
						'flex h-7 min-w-0 max-[899px]:h-[30px] items-center justify-center rounded-md px-3 max-[519px]:flex-1 max-[519px]:px-2.5 text-[13px] whitespace-nowrap transition-[background-color,color,box-shadow] duration-100 max-[379px]:px-1.5',
						current === s.id ? 'bg-background font-medium text-foreground shadow-[0_0_0_1px_var(--border),0_1px_2px_oklch(0_0_0/0.08)]' : 'text-muted-foreground hover:text-foreground',
					)}
				>
					{s.label}
				</a>
			))}
		</nav>
	)
}
