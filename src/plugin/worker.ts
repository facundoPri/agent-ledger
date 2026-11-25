import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { probe } from '../runtime.ts'
import { LEDGER_SUMMARY_COMMAND } from './protocol.ts'

const SUMMARY_PLACEHOLDER = 'Agent Ledger: ready (no data synced yet)'

let disposables: Disposable[] = []

export default function activate(orca: OrcaWorkerApi): void {
	disposables = [
		orca.panels.handle('ledger.ping', () => probe()),
		orca.commands.register(LEDGER_SUMMARY_COMMAND, () => SUMMARY_PLACEHOLDER),
	]
}

export function deactivate(): void {
	for (const disposable of disposables) {
		disposable.dispose()
	}
	disposables = []
}
