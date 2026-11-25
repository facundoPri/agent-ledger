import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { SpecClause } from '../domain.ts'
import { parseClauseTable } from '../engine/clauses.ts'

const CLAUSES_FILE = fileURLToPath(new URL('./clauses.json', import.meta.url))

export function loadClauseTable(file: string = CLAUSES_FILE): readonly SpecClause[] {
	return parseClauseTable(JSON.parse(readFileSync(file, 'utf8')))
}
