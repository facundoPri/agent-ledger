import type { RuntimeProbe } from '../runtime.ts'

export const LEDGER_SUMMARY_COMMAND = 'ledger.summary'

declare module 'orca' {
	interface PluginRequests {
		'ledger.ping': { output: RuntimeProbe }
	}

	interface PluginPanelEvents {}
}
