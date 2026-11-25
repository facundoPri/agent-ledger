import type { DatabaseSync } from 'node:sqlite'
import type { AntigravityThreadFacts, QuotaAttachment, QuotaAttachMethod, ThreadId } from './domain.ts'

// P8: the rows an Antigravity transcript adds beside the shared thread, request, and timeline tables.

export const ANTIGRAVITY_DDL = `
-- P8: Antigravity side facts. Ids and counts only.
CREATE TABLE antigravity_thread (
	thread TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
	workspace TEXT,
	orca_session_id TEXT,
	task_ids TEXT NOT NULL,
	dispatch_ids TEXT NOT NULL,
	planner_steps INTEGER NOT NULL,
	planner_steps_no_model INTEGER NOT NULL
);

CREATE TABLE quota_attachment (
	thread TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
	ord INTEGER NOT NULL,
	method TEXT NOT NULL,
	PRIMARY KEY (thread, ord)
);
`

export interface AntigravityFileFacts {
	readonly facts: AntigravityThreadFacts
	readonly quotaAttachments: readonly QuotaAttachment[]
}

export function writeAntigravityFacts(db: DatabaseSync, input: AntigravityFileFacts): void {
	const { facts } = input
	db.prepare(
		`INSERT INTO antigravity_thread (thread, workspace, orca_session_id, task_ids, dispatch_ids, planner_steps, planner_steps_no_model)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
	).run(
		facts.thread,
		facts.workspace,
		facts.orcaSessionId,
		JSON.stringify(facts.taskIds),
		JSON.stringify(facts.dispatchIds),
		facts.plannerSteps,
		facts.plannerStepsWithoutModel,
	)
	const insertAttachment = db.prepare('INSERT INTO quota_attachment (thread, ord, method) VALUES (?, ?, ?)')
	for (const attachment of input.quotaAttachments) insertAttachment.run(attachment.thread, attachment.ord, attachment.method)
}

function stringList(value: unknown): readonly string[] {
	try {
		const parsed: unknown = JSON.parse(String(value))
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
	} catch {
		return []
	}
}

export function readAntigravityFacts(db: DatabaseSync): {
	readonly facts: readonly AntigravityThreadFacts[]
	readonly quotaAttachments: readonly QuotaAttachment[]
} {
	const facts = (db.prepare('SELECT * FROM antigravity_thread ORDER BY thread ASC').all() as Record<string, unknown>[]).map(
		(row): AntigravityThreadFacts => ({
			thread: row.thread as ThreadId,
			workspace: (row.workspace as string | null) ?? null,
			orcaSessionId: (row.orca_session_id as string | null) ?? null,
			taskIds: stringList(row.task_ids),
			dispatchIds: stringList(row.dispatch_ids),
			plannerSteps: row.planner_steps as number,
			plannerStepsWithoutModel: row.planner_steps_no_model as number,
		}),
	)
	const quotaAttachments = (db.prepare('SELECT * FROM quota_attachment ORDER BY thread ASC, ord ASC').all() as Record<string, unknown>[]).map(
		(row): QuotaAttachment => ({ thread: row.thread as ThreadId, ord: row.ord as number, method: row.method as QuotaAttachMethod }),
	)
	return { facts, quotaAttachments }
}
