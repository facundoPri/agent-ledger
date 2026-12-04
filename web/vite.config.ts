import { fileURLToPath, pathToFileURL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vitest/config'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))

const DATA_MODES = ['real', 'fixtures', 'demo']

/** The mode the dev server runs in, or null when LEDGER_DATA is unset or unknown: reading the real ledger is never the default. */
const dataMode = () => DATA_MODES.find((mode) => mode === process.env.LEDGER_DATA) ?? null

/** Serves the plugin worker's requests to the browser app (see dev/bridge.ts). Dev server only. */
function ledgerBridge(): Plugin {
	return {
		name: 'agent-ledger-bridge',
		apply: 'serve',
		async configureServer(server) {
			if (process.env.VITEST !== undefined) return
			const mode = dataMode()
			if (mode === null) {
				const given = process.env.LEDGER_DATA === undefined ? 'is not set' : `is "${process.env.LEDGER_DATA}"`
				throw new Error(`LEDGER_DATA ${given}. Set it to one of ${DATA_MODES.join(', ')} (npm run dev, dev:fixtures and dev:demo set it).`)
			}
			// A runtime path keeps the worker out of the config bundle: Node loads the .ts sources as they are.
			const bridgeUrl = pathToFileURL(here('./dev/bridge.ts')).href
			const { startBridge, bridgeMiddleware } = await import(bridgeUrl)
			server.config.logger.info(`  agent-ledger data: ${mode}`)
			// Awaited so a refused start (see startBridge) stops the dev server instead of failing each request.
			const bridge = startBridge(mode)
			await bridge
			server.middlewares.use(bridgeMiddleware(bridge))
		},
	}
}

/** The isolated Orca frame serves files from a custom origin: drop `crossorigin` so module scripts load without CORS. */
function noCrossorigin(): Plugin {
	return {
		name: 'agent-ledger-no-crossorigin',
		apply: 'build',
		transformIndexHtml: (html) => html.replaceAll(' crossorigin', ''),
	}
}

export default defineConfig({
	root: here('.'),
	// One cache (and dev lock) per data mode, and per plan in demo mode, so servers of different data can run side by side.
	cacheDir: here(`../node_modules/.vite-${dataMode() ?? 'real'}${dataMode() === 'demo' ? `-${process.env.LEDGER_PLAN ?? 'max'}` : ''}`),
	base: './',
	plugins: [react(), tailwindcss(), ledgerBridge(), noCrossorigin()],
	resolve: { alias: { '@': here('./src') } },
	build: {
		outDir: here('../src/plugin/app'),
		emptyOutDir: true,
		target: 'es2022',
		modulePreload: false,
		chunkSizeWarningLimit: 900,
		rollupOptions: { output: { entryFileNames: 'assets/app.js', chunkFileNames: 'assets/[name].js', assetFileNames: 'assets/[name][extname]' } },
	},
	server: { port: 5199, host: '127.0.0.1' },
	test: { include: ['src/**/*.test.{ts,tsx}'], environment: 'node', testTimeout: 60_000, hookTimeout: 60_000 },
})
