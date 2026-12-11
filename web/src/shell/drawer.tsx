import { useEffect, useRef, type ReactNode } from 'react'
import { XIcon } from 'lucide-react'

/**
 * The one drawer every screen opens: a modal `<dialog>`, a right panel at 900 px and wider, a bottom sheet under it.
 * Escape and the close button leave. `footer` is where a drawer opened outside its own screen sends the reader on.
 */
export function DrillDialog({ title, onClose, footer, children }: { title: ReactNode; onClose: () => void; footer?: ReactNode; children: ReactNode }) {
	const ref = useRef<HTMLDialogElement>(null)
	const opener = useRef<Element | null | undefined>(undefined)
	useEffect(() => {
		const el = ref.current
		if (el === null) return
		// Read once: StrictMode runs this effect twice, and the second run would see the dialog itself as the opener.
		if (opener.current === undefined) opener.current = document.activeElement
		if (!el.open) {
			el.showModal()
			// The dialog takes focus, not its first button: a ring on Close at open reads as a selection.
			el.focus()
		}
		return () => {
			const back = opener.current
			if (back instanceof HTMLElement && back !== document.body && back.isConnected) back.focus()
		}
	}, [])
	return (
		<dialog
			ref={ref}
			tabIndex={-1}
			aria-label={typeof title === 'string' ? title : 'Detail'}
			className="drill fixed m-0 flex max-h-[85vh] w-full max-w-none flex-col overflow-hidden border bg-background p-0 text-foreground shadow-xl outline-none backdrop:bg-black/30 dark:backdrop:bg-black/60 [inset:auto_0_0_0] max-[899px]:rounded-t-xl min-[900px]:h-full min-[900px]:max-h-none min-[900px]:w-[440px] min-[900px]:[inset:0_0_0_auto]"
			onCancel={(e) => {
				e.preventDefault()
				onClose()
			}}
			onKeyDown={(e) => {
				if (e.key !== 'Tab') return
				// A native modal lets Tab leave through the browser's own chrome and land on the page behind: keep it in the dialog.
				const el = e.currentTarget
				const items = [...el.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')]
				const first = items[0]
				const last = items[items.length - 1]
				if (first === undefined || last === undefined) return e.preventDefault()
				const at = document.activeElement
				if (e.shiftKey && (at === first || at === el)) {
					e.preventDefault()
					last.focus()
				} else if (!e.shiftKey && at === last) {
					e.preventDefault()
					first.focus()
				}
			}}
			onClick={(e) => {
				if (e.target === e.currentTarget) onClose()
			}}
		>
			<div className="flex items-center gap-2 border-b px-4 py-2.5">
				<h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">{title}</h2>
				<button type="button" aria-label="Close" className="-mr-2 flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground" onClick={onClose}>
					<XIcon className="size-4" aria-hidden />
				</button>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs">{children}</div>
			{footer !== undefined && <div className="border-t px-4 py-2.5 text-xs">{footer}</div>}
		</dialog>
	)
}
