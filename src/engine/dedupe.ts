import type { Request, RequestId, Thread, ThreadId } from '../domain.ts'

export interface DedupeResult {
	readonly requests: readonly Request[]
	readonly replayCount: number
}

function compareCandidate(
	a: Request,
	b: Request,
	threadStartById: ReadonlyMap<ThreadId, number>,
): number {
	const aStart = threadStartById.get(a.thread) ?? Number.POSITIVE_INFINITY
	const bStart = threadStartById.get(b.thread) ?? Number.POSITIVE_INFINITY
	if (aStart !== bStart) return aStart - bStart
	if (a.at !== b.at) return a.at - b.at
	if (a.seq !== b.seq) return a.seq - b.seq
	if (a.thread < b.thread) return -1
	if (a.thread > b.thread) return 1
	return 0
}

export function dedupeRequests(
	threads: readonly Thread[],
	requests: readonly Request[],
): DedupeResult {
	if (requests.length === 0) {
		return { requests: [], replayCount: 0 }
	}

	const threadStartById = new Map<ThreadId, number>()
	for (const thread of threads) {
		threadStartById.set(thread.id, thread.startedAt)
	}

	const indicesById = new Map<RequestId, number[]>()
	for (let i = 0; i < requests.length; i += 1) {
		const req = requests[i]!
		const group = indicesById.get(req.id)
		if (group) {
			group.push(i)
		} else {
			indicesById.set(req.id, [i])
		}
	}

	const updated = requests.slice()
	let replayCount = 0

	for (const [requestId, indices] of indicesById.entries()) {
		if (indices.length === 1) {
			if (updated[indices[0]!]!.replayOf !== null) {
				replayCount += 1
			}
			continue
		}

		// Prefer candidates not already flagged as replays (for example Codex fork history).
		const nonReplayIndices = indices.filter((idx) => requests[idx]!.replayOf === null)
		const winnerPool = nonReplayIndices.length > 0 ? nonReplayIndices : indices

		let winnerIdx = winnerPool[0]!
		for (let i = 1; i < winnerPool.length; i += 1) {
			const candidateIdx = winnerPool[i]!
			if (compareCandidate(requests[candidateIdx]!, requests[winnerIdx]!, threadStartById) < 0) {
				winnerIdx = candidateIdx
			}
		}

		for (const idx of indices) {
			const current = requests[idx]!
			if (idx === winnerIdx) {
				if (current.replayOf !== null) {
					replayCount += 1
				}
				continue
			}

			replayCount += 1
			if (current.replayOf === null) {
				updated[idx] = { ...current, replayOf: requestId }
			}
		}
	}

	return { requests: updated, replayCount }
}
