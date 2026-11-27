import { fileURLToPath, pathToFileURL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vitest/config'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))

/** Serves the plugin worker's requests to the browser app (see dev/bridge.ts). Dev server only. */
function ledgerBridge(): Plugin {
	return {
		name: 'agent-ledger-bridge',
		apply: 'serve',
		async configureServer(server) {
			if (process.env.VITEST !== undefined) return
			const mode = process.env.LEDGER_DATA === 'fixtures' ? 'fixtures' : 'real'
			// A runtime path keeps the worker out of the config bundle: Node loads the .ts sources as they are.
			const bridgeUrl = pathToFileURL(here('./dev/bridge.ts')).href
			const { startBridge, bridgeMiddleware } = await import(bridgeUrl)
			server.config.logger.info(`  agent-ledger data: ${mode}`)
			server.middlewares.use(bridgeMiddleware(startBridge(mode)))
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
	// One cache (and dev lock) per data mode, so the real and fixture servers can run side by side.
	cacheDir: here(`../node_modules/.vite-${process.env.LEDGER_DATA === 'fixtures' ? 'fixtures' : 'real'}`),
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
