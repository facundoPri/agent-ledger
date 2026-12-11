import { SettingsIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { SCREENS, type ScreenId } from './route'

/** The one navigation row: five links, so each switch is a history entry. */
export function Nav({ current }: { current: ScreenId | null }) {
	return (
		<nav aria-label="Screens" className="flex min-w-0 shrink-0 gap-0.5 rounded-lg bg-muted p-0.5 max-[520px]:flex-1">
			{SCREENS.map((s) => (
				<a
					key={s.id}
					href={`#${s.id}`}
					aria-current={current === s.id ? 'page' : undefined}
					className={cn(
						'flex h-7 min-w-0 max-[900px]:h-[30px] items-center justify-center rounded-md px-3 max-[520px]:flex-1 max-[520px]:px-2.5 text-[13px] whitespace-nowrap transition-[background-color,color,box-shadow] duration-100 max-[380px]:px-1.5 max-[340px]:px-1 max-[340px]:text-xs',
						current === s.id ? 'bg-background font-medium text-foreground shadow-[0_0_0_1px_var(--border),0_1px_2px_oklch(0_0_0/0.08)]' : 'text-muted-foreground hover:text-foreground',
					)}
				>
					{s.label}
				</a>
			))}
		</nav>
	)
}

/** The way to Settings, at the end of the nav row: a gear, current while Settings is open. */
export function SettingsLink({ current }: { current: boolean }) {
	return (
		<a
			href="#settings"
			aria-label="Settings"
			title="Settings"
			aria-current={current ? 'page' : undefined}
			className={cn(
				'flex size-8 max-[900px]:size-[34px] shrink-0 items-center justify-center rounded-md transition-[background-color,color,box-shadow] duration-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
				current ? 'bg-background text-foreground shadow-[0_0_0_1px_var(--border),0_1px_2px_oklch(0_0_0/0.08)]' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
			)}
		>
			<SettingsIcon aria-hidden className="size-4" strokeWidth={1.75} />
		</a>
	)
}
