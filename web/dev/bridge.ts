// Runs the plugin worker in Node for `npm run dev`, so the browser app talks to the same handlers Orca calls.
// Mode `real` reads this machine's agent data and writes what Orca's worker writes: the ledger cache and, from the cap
// form, the monthly cap in ~/.agent-ledger. Mode `fixtures` points every source at a temporary directory seeded with
// the synthetic test fixtures. Mode `demo` seeds the same directories with a 30-day synthetic dataset instead, and
// `LEDGER_PLAN` (max, pro, enterprise-usd, payg, team, codex-only or empty) picks the plan the demo account is on.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'

export type BridgeMode = 'real' | 'fixtures' | 'demo'

type Handler = (input: unknown) => unknown
type Listener = (event: string, payload: unknown) => void

interface Bridge {
	request(name: string, input: unknown): Promise<unknown>
	subscribe(listener: Listener): () => void
}

async function seedFixtures(mode: 'fixtures' | 'demo'): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-web-'))
	const dirs = {
		AGENT_LEDGER_HOME: join(root, 'ledger'),
		AGENT_LEDGER_ORCA_DIR: join(root, 'orca'),
		AGENT_LEDGER_CLAUDE_DIR: join(root, 'claude'),
		AGENT_LEDGER_CODEX_HOME: join(root, 'codex'),
		AGENT_LEDGER_GEMINI_DIR: join(root, 'gemini'),
	}
	for (const [key, dir] of Object.entries(dirs)) {
		mkdirSync(dir, { recursive: true })
		process.env[key] = dir
	}
	if (mode === 'demo') {
		const demo = await import(new URL('../../test/fixtures/demo.ts', import.meta.url).href)
		const plan = process.env.LEDGER_PLAN ?? 'max'
		if (!demo.DEMO_PLANS.includes(plan)) throw new Error(`LEDGER_PLAN must be one of ${demo.DEMO_PLANS.join(', ')}, not ${plan}`)
		const { claudeJsonPath } = await demo.createDemoFixture({ root, ledger: dirs.AGENT_LEDGER_HOME, orca: dirs.AGENT_LEDGER_ORCA_DIR, claude: dirs.AGENT_LEDGER_CLAUDE_DIR, codex: dirs.AGENT_LEDGER_CODEX_HOME }, plan)
		// An account file or opencode directory named in the shell would point the demo at real data.
		delete process.env.AGENT_LEDGER_OPENCODE_DIR
		// The sessions outside a repo run under `<root>/home`, so the worker's home (os.homedir() reads HOME) is that
		// folder and they read `~/notes`. Every other home fallback (Claude, Orca, opencode, Gemini, CodexBar, the Claude
		// account file) is either overridden above or finds nothing there; the two env paths that would leave it are cleared.
		process.env.HOME = join(root, 'home')
		delete process.env.CLAUDE_CONFIG_DIR
		delete process.env.XDG_DATA_HOME
		if (claudeJsonPath !== null) process.env.AGENT_LEDGER_CLAUDE_JSON = claudeJsonPath
		else delete process.env.AGENT_LEDGER_CLAUDE_JSON
		return
	}
	const fixtures = await import(new URL('../../test/fixtures/make.ts', import.meta.url).href)
	fixtures.createClaudeFixture(dirs.AGENT_LEDGER_CLAUDE_DIR)
	fixtures.createCacheBreakFixture(dirs.AGENT_LEDGER_CLAUDE_DIR)
	fixtures.createOrcaFixture(dirs.AGENT_LEDGER_ORCA_DIR)
}

/**
 * Real mode runs this checkout's worker on the owner's ledger. A worker whose CACHE_SCHEMA_VERSION differs from the
 * cache on disk would rebuild that cache under the running Orca plugin, so it is refused unless LEDGER_ALLOW_REBUILD=1.
 */
export async function assertRealCacheSchema(env: NodeJS.ProcessEnv = process.env): Promise<void> {
	if (env.LEDGER_ALLOW_REBUILD === '1') return
	const store = await import(new URL('../../src/store.ts', import.meta.url).href)
	const dbPath: string = store.resolveCacheDbPath(undefined, env)
	if (!existsSync(dbPath)) return
	let found: unknown = null
	let unreadable = 'unreadable'
	// A closed WAL cache has no -wal or -shm file, and a read-only connection would create both: read it immutable then.
	const idle = !existsSync(`${dbPath}-wal`) && !existsSync(`${dbPath}-shm`)
	let db: DatabaseSync | undefined
	try {
		db = new DatabaseSync(idle ? `${pathToFileURL(dbPath).href}?immutable=1` : dbPath, { readOnly: true })
		found = (db.prepare('SELECT version FROM schema_version WHERE id = 1').get() as { version?: unknown } | undefined)?.version ?? null
	} catch (error) {
		// A locked cache or one mid-rebuild has no readable version, and the worker would rebuild it too.
		unreadable = `unreadable (${error instanceof Error ? error.message : String(error)})`
	} finally {
		db?.close()
	}
	if (found !== store.CACHE_SCHEMA_VERSION) {
		throw new Error(
			`Refusing to start in real mode: the ledger cache at ${dbPath} is schema ${found ?? unreadable} and this checkout's worker expects ${store.CACHE_SCHEMA_VERSION}, so it would rebuild the cache. Set LEDGER_ALLOW_REBUILD=1 to allow it.`,
		)
	}
}

export async function startBridge(mode: BridgeMode): Promise<Bridge> {
	if (mode === 'real') await assertRealCacheSchema()
	else await seedFixtures(mode)
	const handlers = new Map<string, Handler>()
	const listeners = new Set<Listener>()
	const disposable = { dispose() {} }
	const store = new Map<string, unknown>()
	const fakeOrca = {
		panels: {
			handle(name: string, handler: Handler) {
				handlers.set(name, handler)
				return { dispose: () => handlers.delete(name) }
			},
			post(event: string, payload: unknown) {
				for (const listener of listeners) listener(event, payload)
			},
		},
		commands: { register: () => disposable },
		events: { on: () => disposable },
		host: {
			has: () => false,
			call: async (method: string) => {
				throw Object.assign(new Error(`${method} is not available in the dev bridge`), { code: 'not_permitted' })
			},
		},
		storage: {
			get: async (key: string) => store.get(key) ?? null,
			set: async (key: string, value: unknown) => void store.set(key, value),
			delete: async (key: string) => void store.delete(key),
			keys: async () => [...store.keys()],
			onDidChange: () => disposable,
		},
		log: (message: string) => console.log(`[worker] ${message}`),
	}
	const worker = await import(new URL('../../src/plugin/worker.ts', import.meta.url).href)
	worker.default(fakeOrca)
	return {
		async request(name, input) {
			const handler = handlers.get(name)
			if (handler === undefined) throw Object.assign(new Error(`no handler ${name}`), { code: 'unknown_method' })
			return await handler(input)
		},
		subscribe(listener) {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
	}
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let body = ''
		req.setEncoding('utf8')
		req.on('data', (chunk: string) => (body += chunk))
		req.on('end', () => resolve(body))
		req.on('error', reject)
	})
}

/** Connect-style middleware: `POST /__ledger/request` and `GET /__ledger/events` (server-sent events). */
export function bridgeMiddleware(bridge: Promise<Bridge>) {
	// A bridge that failed to start answers each request with its error instead of crashing the dev server.
	bridge.catch((error: unknown) => console.error('[bridge] failed to start', error))
	return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
		if (req.url === '/__ledger/events') {
			const site = req.headers['sec-fetch-site']
			if (site !== undefined && site !== 'same-origin') {
				res.writeHead(403, { 'content-type': 'text/plain' })
				res.end('forbidden')
				return
			}
			let ready: Bridge
			try {
				ready = await bridge
			} catch {
				res.writeHead(503, { 'content-type': 'text/plain' })
				res.end('bridge failed to start')
				return
			}
			res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
			res.write(': connected\n\n')
			const unsubscribe = ready.subscribe((event, payload) => {
				res.write(`data: ${JSON.stringify({ event, payload })}\n\n`)
			})
			req.on('close', unsubscribe)
			return
		}
		if (req.url === '/__ledger/request' && req.method === 'POST') {
			// Only this page may call: a JSON content type forces a CORS preflight that Vite refuses for other origins,
			// and the fetch metadata check refuses simple cross-site POSTs outright.
			const site = req.headers['sec-fetch-site']
			const origin = req.headers.origin
			const sameOrigin = origin === undefined || origin === `http://${req.headers.host}`
			if (req.headers['content-type'] !== 'application/json' || (site !== undefined && site !== 'same-origin') || !sameOrigin) {
				res.writeHead(403, { 'content-type': 'text/plain' })
				res.end('forbidden')
				return
			}
			try {
				const { name, input } = JSON.parse(await readBody(req)) as { name: string; input?: unknown }
				const output = await (await bridge).request(name, input)
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ ok: true, output }))
			} catch (error) {
				const err = error as { code?: string; message?: string }
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ ok: false, code: err.code ?? 'Error', message: err.message ?? String(error) }))
			}
			return
		}
		next()
	}
}
