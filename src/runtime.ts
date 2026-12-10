import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { MIN_NODE_MAJOR } from './runtime-floor.ts'

export type ProbeCheck =
	| { readonly status: 'ok' }
	| { readonly status: 'error'; readonly errorName: string }

export interface RuntimeProbe {
	readonly ok: boolean
	readonly nodeVersion: string
	readonly nodeMajor: number
	readonly nodeSupported: boolean
	readonly checks: {
		readonly sqlite: ProbeCheck
		readonly zstd: ProbeCheck
		readonly workerThreads: ProbeCheck
		readonly readOnlyWriteRefusal: ProbeCheck
	}
}

function toErrorName(error: unknown): string {
	if (error instanceof Error && error.name.length > 0) {
		return error.name
	}
	return 'Error'
}

function probeSqlite(): ProbeCheck {
	let db: DatabaseSync | undefined
	try {
		db = new DatabaseSync(':memory:')
		const row = db.prepare('SELECT 1 AS value').get() as { value?: unknown } | undefined
		if (row?.value !== 1) {
			return { status: 'error', errorName: 'UnexpectedQueryResult' }
		}
		return { status: 'ok' }
	} catch (error) {
		return { status: 'error', errorName: toErrorName(error) }
	} finally {
		db?.close()
	}
}

function probeZstd(): ProbeCheck {
	try {
		const sample = 'agent-ledger-zstd-roundtrip-probe'
		const compressed = zstdCompressSync(Buffer.from(sample, 'utf8'))
		const restored = zstdDecompressSync(compressed).toString('utf8')
		if (restored !== sample) {
			return { status: 'error', errorName: 'ZstdMismatch' }
		}
		return { status: 'ok' }
	} catch (error) {
		return { status: 'error', errorName: toErrorName(error) }
	}
}

/** A thread that loads this TypeScript module, the way the plugin's sync thread loads its own, and echoes back. */
function probeWorkerThreads(): Promise<ProbeCheck> {
	const payload = 'agent-ledger-worker-roundtrip-probe'
	const script = [
		"import { parentPort, workerData } from 'node:worker_threads';",
		'const loaded = await import(workerData.url);',
		"parentPort?.postMessage(typeof loaded.probe === 'function' ? workerData.payload : null);",
	].join('\n')

	return new Promise((resolve) => {
		let settled = false
		let worker: Worker | undefined

		const finish = (result: ProbeCheck) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			if (worker) {
				void worker.terminate()
			}
			resolve(result)
		}

		const timer = setTimeout(() => {
			finish({ status: 'error', errorName: 'TimeoutError' })
		}, 5000)

		try {
			worker = new Worker(script, { eval: true, workerData: { payload, url: import.meta.url } })
			worker.once('message', (received: unknown) => {
				if (received === payload) {
					finish({ status: 'ok' })
				} else {
					finish({ status: 'error', errorName: 'WorkerMismatch' })
				}
			})
			worker.once('error', (error: unknown) => {
				finish({ status: 'error', errorName: toErrorName(error) })
			})
			worker.once('exit', (code: number) => {
				if (!settled) {
					finish({
						status: 'error',
						errorName: code === 0 ? 'WorkerExitedWithoutMessage' : 'WorkerExitError',
					})
				}
			})
		} catch (error) {
			finish({ status: 'error', errorName: toErrorName(error) })
		}
	})
}

function probeReadOnlyWriteRefusal(): ProbeCheck {
	let dir: string | undefined
	let writer: DatabaseSync | undefined
	let reader: DatabaseSync | undefined

	try {
		dir = mkdtempSync(join(tmpdir(), 'agent-ledger-probe-'))
		const dbPath = join(dir, 'probe.db')

		writer = new DatabaseSync(dbPath)
		writer.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY)')
		writer.close()
		writer = undefined

		reader = new DatabaseSync(dbPath, { readOnly: true })
		try {
			reader.exec('INSERT INTO probe (id) VALUES (1)')
		} catch {
			return { status: 'ok' }
		}

		return { status: 'error', errorName: 'ReadOnlyWriteAllowed' }
	} catch (error) {
		return { status: 'error', errorName: toErrorName(error) }
	} finally {
		reader?.close()
		writer?.close()
		if (dir) {
			rmSync(dir, { recursive: true, force: true })
		}
	}
}

export async function probe(): Promise<RuntimeProbe> {
	const nodeVersion = process.versions.node
	const nodeMajor = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10)
	const nodeSupported = Number.isInteger(nodeMajor) && nodeMajor >= MIN_NODE_MAJOR

	const checks = {
		sqlite: probeSqlite(),
		zstd: probeZstd(),
		workerThreads: await probeWorkerThreads(),
		readOnlyWriteRefusal: probeReadOnlyWriteRefusal(),
	}

	const ok =
		nodeSupported &&
		checks.sqlite.status === 'ok' &&
		checks.zstd.status === 'ok' &&
		checks.workerThreads.status === 'ok' &&
		checks.readOnlyWriteRefusal.status === 'ok'

	return {
		ok,
		nodeVersion,
		nodeMajor,
		nodeSupported,
		checks,
	}
}
