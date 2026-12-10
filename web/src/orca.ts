import type {
	PlanRequestInput,
	PlanResponse,
	PricesRequestInput,
	PricesResponse,
	SessionRequestInput,
	SessionResponse,
	SnapshotRequestInput,
	SnapshotResponse,
	SpanTextRequestInput,
	SpanTextResponse,
	ViewRequestInput,
	ViewResponse,
	RuntimeResponse,
} from '../../src/plugin/protocol.ts'

export interface Disposable {
	dispose(): void
}

export interface Requests {
	runtime: { input: undefined; output: RuntimeResponse }
	view: { input: ViewRequestInput; output: ViewResponse }
	plan: { input: PlanRequestInput; output: PlanResponse }
	snapshot: { input: SnapshotRequestInput; output: SnapshotResponse }
	session: { input: SessionRequestInput; output: SessionResponse }
	'span-text': { input: SpanTextRequestInput; output: SpanTextResponse }
	prices: { input: PricesRequestInput; output: PricesResponse }
}

export type PanelEvent = 'ledger.changed' | 'plan.changed'

export type SaveResult = { status: 'saved' } | { status: 'cancelled' }

/** The part of Orca's frame API the panel uses. In a plain browser `browserOrca` stands in for it. */
export interface PanelHost {
	readonly inOrca: boolean
	request<K extends keyof Requests>(name: K, input: Requests[K]['input'], options?: { signal?: AbortSignal }): Promise<Requests[K]['output']>
	on(event: PanelEvent, handler: (payload: unknown) => void): Disposable
	onTheme(handler: () => void): Disposable
	storage: {
		get(key: string): Promise<unknown>
		set(key: string, value: unknown): Promise<void>
	}
	saveAs(options: { suggestedName: string; mimeType: string; data: string }): Promise<SaveResult>
}

interface OrcaFrameApi {
	plugin: {
		request(name: string, input?: unknown, options?: { signal?: AbortSignal }): Promise<unknown>
		on(event: string, handler: (payload: unknown) => void): Disposable
	}
	on(event: string, handler: (payload: unknown) => void): Disposable
	storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
	host: { has(method: string): boolean }
	files: { saveAs(options: { suggestedName: string; mimeType: string; data: string }): Promise<{ status: string }> }
}

function orcaHost(orca: OrcaFrameApi): PanelHost {
	return {
		inOrca: true,
		request: (name, input, options) => orca.plugin.request(name, input, options) as never,
		on: (event, handler) => orca.plugin.on(event, handler),
		onTheme: (handler) => orca.on('theme', handler),
		storage: orca.storage,
		async saveAs(options) {
			if (!orca.host.has('files.saveAs')) throw Object.assign(new Error('JSON export is unavailable in this Orca version.'), { code: 'unavailable' })
			const result = await orca.files.saveAs(options)
			return result.status === 'saved' ? { status: 'saved' } : { status: 'cancelled' }
		},
	}
}

const THEME_KEY = 'agent-ledger:theme'

export type BrowserTheme = 'system' | 'light' | 'dark'

export function readBrowserTheme(): BrowserTheme {
	try {
		const value = localStorage.getItem(THEME_KEY)
		return value === 'light' || value === 'dark' ? value : 'system'
	} catch {
		return 'system'
	}
}

const themeListeners = new Set<() => void>()

/** Browser only: Orca owns the class on <html> inside the panel. */
export function applyBrowserTheme(theme: BrowserTheme): void {
	try {
		if (theme === 'system') localStorage.removeItem(THEME_KEY)
		else localStorage.setItem(THEME_KEY, theme)
	} catch {
		// Storage can be blocked; the choice then lasts for this page only.
	}
	const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
	document.documentElement.classList.toggle('dark', dark)
	document.documentElement.classList.toggle('light', !dark)
	for (const listener of themeListeners) listener()
}

function browserHost(): PanelHost {
	const events = new EventSource('/__ledger/events')
	const listeners = new Map<string, Set<(payload: unknown) => void>>()
	events.onmessage = (message) => {
		const { event, payload } = JSON.parse(message.data) as { event: string; payload: unknown }
		for (const handler of listeners.get(event) ?? []) handler(payload)
	}
	matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
		if (readBrowserTheme() === 'system') applyBrowserTheme('system')
	})
	applyBrowserTheme(readBrowserTheme())
	return {
		inOrca: false,
		async request(name, input, options) {
			const response = await fetch('/__ledger/request', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name, input }),
				signal: options?.signal,
			})
			const body = (await response.json()) as { ok: true; output: never } | { ok: false; code: string; message: string }
			if (!body.ok) throw Object.assign(new Error(body.message), { code: body.code })
			return body.output
		},
		on(event, handler) {
			let set = listeners.get(event)
			if (set === undefined) listeners.set(event, (set = new Set()))
			set.add(handler)
			return { dispose: () => set.delete(handler) }
		},
		onTheme(handler) {
			themeListeners.add(handler)
			return { dispose: () => themeListeners.delete(handler) }
		},
		storage: {
			async get(key) {
				try {
					const raw = localStorage.getItem(`agent-ledger:storage:${key}`)
					return raw === null ? null : JSON.parse(raw)
				} catch {
					return null
				}
			},
			async set(key, value) {
				try {
					localStorage.setItem(`agent-ledger:storage:${key}`, JSON.stringify(value))
				} catch {
					// Best effort outside Orca.
				}
			},
		},
		async saveAs({ suggestedName, mimeType, data }) {
			const url = URL.createObjectURL(new Blob([data], { type: mimeType }))
			const link = Object.assign(document.createElement('a'), { href: url, download: suggestedName })
			link.click()
			URL.revokeObjectURL(url)
			return { status: 'saved' }
		},
	}
}

const frame = (globalThis as { orca?: OrcaFrameApi }).orca

export const host: PanelHost = frame !== undefined ? orcaHost(frame) : browserHost()
