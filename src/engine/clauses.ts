import { WORKER_CLASSES, type SpecClause, type SpecLintResult, type WorkerClass } from '../domain.ts'

const ALLOWED_FLAGS = /^[imsu]*$/
const BLOCK_START = /^\s*(?:[-*+>]\s|\d+[.)]\s|#)/
const HEADING = /^\s*#{1,6}(?:\s|$)/

export function isWorkerClass(value: string): value is WorkerClass {
	return (WORKER_CLASSES as readonly string[]).includes(value)
}

function fail(message: string): never {
	throw new Error(`Invalid clause table: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validates the parsed `clauses.json` and returns its clauses. Throws on a malformed table. */
export function parseClauseTable(raw: unknown): readonly SpecClause[] {
	if (!isRecord(raw) || !Array.isArray(raw.clauses)) fail('expected { clauses: [...] }')
	const seen = new Set<string>()
	return raw.clauses.map((entry: unknown, index): SpecClause => {
		if (!isRecord(entry)) fail(`clause ${index} is not an object`)
		const { id, patterns, classes, why } = entry
		if (typeof id !== 'string' || id.length === 0) fail(`clause ${index} has no id`)
		if (seen.has(id)) fail(`duplicate clause id ${id}`)
		seen.add(id)
		if (typeof why !== 'string' || why.length === 0) fail(`clause ${id} has no why`)
		if (!Array.isArray(patterns) || patterns.length === 0) fail(`clause ${id} has no patterns`)
		if (!Array.isArray(classes)) fail(`clause ${id} has no classes`)
		const parsedClasses = classes.map((value: unknown) => {
			if (typeof value !== 'string' || !isWorkerClass(value)) fail(`clause ${id} has unknown class`)
			return value
		})
		const parsedPatterns = patterns.map((pattern: unknown) => {
			if (!isRecord(pattern) || typeof pattern.source !== 'string' || typeof pattern.flags !== 'string') {
				fail(`clause ${id} has a malformed pattern`)
			}
			// No g or y flag: a stateful regex would make the second test() depend on the first.
			if (!ALLOWED_FLAGS.test(pattern.flags)) fail(`clause ${id} has unsupported flags`)
			try {
				new RegExp(pattern.source, pattern.flags)
			} catch {
				fail(`clause ${id} has an invalid pattern`)
			}
			return { source: pattern.source, flags: pattern.flags }
		})
		return { id, patterns: parsedPatterns, classes: parsedClasses, why }
	})
}

export function requiredClauses(table: readonly SpecClause[], workerClass: WorkerClass): readonly SpecClause[] {
	return table.filter((clause) => clause.classes.includes(workerClass))
}

/** Joins soft-wrapped lines. A blank line, a list item, a quote, a heading, or the line after a heading stays a boundary. */
function unwrap(text: string): string {
	const lines = text.split(/\r?\n/)
	let out = ''
	for (const [i, line] of lines.entries()) {
		if (i > 0) {
			const previous = lines[i - 1]!
			const joins = previous.trim() !== '' && line.trim() !== '' && !HEADING.test(previous) && !BLOCK_START.test(line)
			out += joins ? ' ' : '\n'
		}
		out += line
	}
	return out
}

function carries(text: string, clause: SpecClause): boolean {
	return clause.patterns.some((pattern) => new RegExp(pattern.source, pattern.flags).test(text))
}

/** Reports which clauses a spec carries. The result holds clause ids only, never spec text. */
export function lintSpec(text: string, table: readonly SpecClause[], workerClass: WorkerClass): SpecLintResult {
	// A soft line wrap must not break a phrase, but a blank line, list item, quote, or heading still does.
	// Markdown emphasis ("Un **PR** por ticket") is dropped after that, so list markers are still visible.
	const plain = unwrap(text).replaceAll('*', '')
	const required: string[] = []
	const present: string[] = []
	const missing: string[] = []
	const extra: string[] = []
	for (const clause of table) {
		const isRequired = clause.classes.includes(workerClass)
		const found = carries(plain, clause)
		if (isRequired) {
			required.push(clause.id)
			;(found ? present : missing).push(clause.id)
		} else if (found) {
			extra.push(clause.id)
		}
	}
	return { workerClass, required, present, missing, extra }
}
