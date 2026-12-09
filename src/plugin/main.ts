import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { runtimeGaps, unsupportedRuntimeMessage } from '../runtime-floor.ts'
import { LEDGER_SUMMARY_COMMAND, STATUS_BAR_ITEM_ID, type RuntimeResponse } from './protocol.ts'

// The manifest's entry. It imports nothing that needs node:sqlite or zstd (`protocol.ts` only for types and constants),
// so on an Orca whose Node lacks them it still activates and says why, instead of failing at link time with a blank panel.

let ledger: { deactivate(): Promise<void> } | null = null
let disposables: Disposable[] = []

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
	await deactivate()
	const missing = runtimeGaps()
	const answer: RuntimeResponse = missing.length === 0 ? { status: 'supported' } : { status: 'unsupported_runtime', nodeVersion: process.versions.node, missing }
	disposables = [orca.panels.handle('runtime', () => answer)]
	if (answer.status === 'supported') {
		const worker = await import('./worker.ts')
		worker.default(orca)
		ledger = worker
		return
	}
	const message = unsupportedRuntimeMessage(answer.nodeVersion, answer.missing)
	orca.log(`unsupported runtime: Node ${answer.nodeVersion}, missing ${answer.missing.join(', ')}`)
	disposables.push(orca.commands.register(LEDGER_SUMMARY_COMMAND, () => message))
	if (!orca.host.has('statusBar.update')) return
	try {
		await orca.host.call('statusBar.update', { id: STATUS_BAR_ITEM_ID, text: 'ledger: update Orca', icon: 'gauge', tone: 'warning', tooltip: message })
	} catch (error) {
		orca.log(`statusBar.update failed (${error instanceof Error ? error.name : 'Error'})`)
	}
}

export async function deactivate(): Promise<void> {
	for (const disposable of disposables) disposable.dispose()
	disposables = []
	const running = ledger
	ledger = null
	await running?.deactivate()
}
