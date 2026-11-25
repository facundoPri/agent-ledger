import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseArgs, runCli } from '../src/cli.ts'
import { WORKER_CLASSES } from '../src/domain.ts'
import { lintSpec, parseClauseTable } from '../src/engine/clauses.ts'
import { loadClauseTable } from '../src/process/load.ts'

const table = loadClauseTable()

const REQUIRED_IMPLEMENTATION = [
	'poteto_mode',
	'one_pr_per_ticket',
	'no_merge',
	'babysit',
	'coderabbit',
	'coderabbit_cap',
	'claude_review_if_risky',
	'status_before_wait',
	'worker_done_draft',
	'linear_ticket',
]

const EN: Record<string, string> = {
	poteto_mode: 'Load and follow the poteto-mode skill.',
	one_pr_per_ticket: 'Open one PR per ticket.',
	no_merge: 'Do not merge it.',
	babysit: 'Babysit the PR until merge-ready.',
	coderabbit: 'CodeRabbit is the base review.',
	coderabbit_cap: 'CodeRabbit wait cap: 12 minutes per round.',
	claude_review_if_risky: 'Ask for a Claude review only when the PR is risky.',
	status_before_wait: 'Send a status line before any long wait.',
	worker_done_draft: 'Keep a worker_done draft in the scratchpad.',
	linear_ticket: 'Ticket FAC-12.',
}

const ES: Record<string, string> = {
	poteto_mode: 'Cargá y seguí poteto-mode.',
	one_pr_per_ticket: 'Un PR por ticket.',
	no_merge: 'Sin mergear.',
	babysit: 'Sos dueño del PR hasta que esté listo para merge.',
	coderabbit: 'CodeRabbit es el review base.',
	coderabbit_cap: 'Esperá a CodeRabbit con un tope de 12 minutos.',
	claude_review_if_risky: 'Review de Claude solo si el PR es riesgoso.',
	status_before_wait: 'Avisá antes de esperar.',
	worker_done_draft: 'Llevá el borrador de worker_done en el scratchpad.',
	linear_ticket: 'Ticket FAC-12.',
}

function spec(sentences: Record<string, string>, omit: readonly string[] = []): string {
	return Object.entries(sentences)
		.filter(([id]) => !omit.includes(id))
		.map(([, sentence]) => sentence)
		.join('\n')
}

test('table: required clauses of implementation, with gpt_review and small_tier not required', () => {
	const required = table.filter((clause) => clause.classes.includes('implementation')).map((clause) => clause.id)
	assert.deepEqual(required, REQUIRED_IMPLEMENTATION)
	assert.ok(table.some((clause) => clause.id === 'gpt_review' && clause.classes.length === 0))
	assert.ok(table.some((clause) => clause.id === 'small_tier' && clause.classes.length === 0))
})

for (const [label, sentences] of [['English', EN], ['Spanish', ES]] as const) {
	test(`${label} spec carries every required clause`, () => {
		const result = lintSpec(spec(sentences), table, 'implementation')
		assert.deepEqual(result.missing, [])
		assert.deepEqual(result.present, REQUIRED_IMPLEMENTATION)
	})

	// coderabbit_cap restates coderabbit, so removing only the cap sentence cannot drop coderabbit.
	for (const id of REQUIRED_IMPLEMENTATION.filter((entry) => entry !== 'coderabbit')) {
		test(`${label} spec without ${id} lacks exactly that clause`, () => {
			const result = lintSpec(spec(sentences, [id]), table, 'implementation')
			assert.deepEqual(result.missing, [id])
		})
	}

	test(`${label} spec without the CodeRabbit sentences lacks both CodeRabbit clauses`, () => {
		const result = lintSpec(spec(sentences, ['coderabbit', 'coderabbit_cap']), table, 'implementation')
		assert.deepEqual(result.missing, ['coderabbit', 'coderabbit_cap'])
	})
}

test('an empty spec lacks every required clause; arena and retro require none yet', () => {
	assert.deepEqual(lintSpec('', table, 'implementation').missing, REQUIRED_IMPLEMENTATION)
	for (const workerClass of ['arena', 'retro'] as const) {
		const result = lintSpec('', table, workerClass)
		assert.deepEqual(result.required, [])
		assert.deepEqual(result.missing, [])
	}
})

test('markdown emphasis does not break a phrase', () => {
	assert.ok(!lintSpec('Open **one PR** per ticket.', table, 'implementation').missing.includes('one_pr_per_ticket'))
	assert.ok(!lintSpec('**Un PR** por ticket.', table, 'implementation').missing.includes('one_pr_per_ticket'))
})

test('"no merge conflicts" is not a merge prohibition, but a real prohibition still matches', () => {
	const withoutProhibition = spec({ ...EN, no_merge: 'Ensure there are no merge conflicts.' })
	assert.deepEqual(lintSpec(withoutProhibition, table, 'implementation').missing, ['no_merge'])
	assert.deepEqual(lintSpec(spec({ ...ES, no_merge: 'Sin merge conflicts.' }), table, 'implementation').missing, ['no_merge'])
	for (const prohibition of ['Do not merge it.', 'Never merge this PR.', 'No mergear.', 'Sin mergear.']) {
		assert.deepEqual(lintSpec(spec({ ...EN, no_merge: prohibition }), table, 'implementation').missing, [])
	}
})

test('a soft line wrap does not break a clause, but a list item boundary does', () => {
	const wrapped = spec({
		...EN,
		coderabbit_cap: 'CodeRabbit\nwait cap: 12 minutes per round.',
		claude_review_if_risky: 'Ask for a Claude review\nonly when the PR is risky.',
		worker_done_draft: 'Keep a worker_done\ndraft in the scratchpad.',
	})
	assert.deepEqual(lintSpec(wrapped, table, 'implementation').missing, [])
	const separate = lintSpec('- CodeRabbit\n- cap 12 minutes', table, 'implementation')
	assert.ok(separate.missing.includes('coderabbit_cap'))
	assert.ok(lintSpec('## CodeRabbit\ncap: 12 minutes', table, 'implementation').missing.includes('coderabbit_cap'))
	assert.ok(lintSpec('CodeRabbit\n\ncap 12 minutes', table, 'implementation').missing.includes('coderabbit_cap'))
})

test('extra reports non-required clauses found, and lint is stateless across calls', () => {
	const text = `${spec(EN)}\nSmall tier: nivel chico.\nReview with codex exec.`
	for (let i = 0; i < 2; i += 1) {
		assert.deepEqual(lintSpec(text, table, 'implementation').extra, ['gpt_review', 'small_tier'])
	}
})

test('table validation rejects stateful flags, bad patterns, duplicates, and unknown classes', () => {
	const base = { id: 'x', patterns: [{ source: 'a', flags: 'i' }], classes: ['implementation'], why: 'w' }
	assert.equal(parseClauseTable({ clauses: [base] }).length, 1)
	assert.throws(() => parseClauseTable({ clauses: [{ ...base, patterns: [{ source: 'a', flags: 'g' }] }] }))
	assert.throws(() => parseClauseTable({ clauses: [{ ...base, patterns: [{ source: '(', flags: '' }] }] }))
	assert.throws(() => parseClauseTable({ clauses: [base, base] }))
	assert.throws(() => parseClauseTable({ clauses: [{ ...base, classes: ['nope'] }] }))
	assert.throws(() => parseClauseTable({ clauses: [{ ...base, patterns: [] }] }))
	assert.throws(() => parseClauseTable({}))
})

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'spec-lint-'))
	return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

async function capture(argv: string[]) {
	const stdout: string[] = []
	const stderr: string[] = []
	const code = await runCli(argv, { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) })
	return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
}

test('CLI: full spec exits 0 for each class; a spec missing one clause exits 1 and names it', async () => {
	await withTempDir(async (dir) => {
		const full = join(dir, 'full.md')
		const partial = join(dir, 'partial.md')
		writeFileSync(full, spec(ES))
		writeFileSync(partial, spec(ES, ['status_before_wait']))
		for (const workerClass of WORKER_CLASSES) {
			assert.equal((await capture(['spec', 'lint', full, '--class', workerClass])).code, 0)
		}
		const ok = await capture(['spec', 'lint', full, '--json'])
		assert.equal(ok.code, 0)
		assert.equal(JSON.parse(ok.stdout).present.length, 10)
		const bad = await capture(['spec', 'lint', partial, '--json'])
		assert.equal(bad.code, 1)
		assert.deepEqual(JSON.parse(bad.stdout).missing, ['status_before_wait'])
		const text = await capture(['spec', 'lint', partial])
		assert.match(text.stdout, /^missing: status_before_wait$/m)
		assert.match(text.stdout, /^present: 9\/10$/m)
	})
})

test('CLI: output never contains spec text', async () => {
	await withTempDir(async (dir) => {
		const file = join(dir, 'private.md')
		writeFileSync(file, `${spec(EN, ['linear_ticket'])}\nSENTINEL-PRIVATE FAC-1 poteto-mode`)
		for (const flags of [[], ['--json'], ['--summary']]) {
			const result = await capture(['spec', 'lint', file, ...flags])
			assert.equal(result.code, 0)
			assert.ok(!result.stdout.includes('SENTINEL-PRIVATE'))
			assert.ok(!result.stderr.includes('SENTINEL-PRIVATE'))
		}
	})
})

test('CLI: an unreadable path exits 2 without echoing content', async () => {
	await withTempDir(async (dir) => {
		const missing = await capture(['spec', 'lint', join(dir, 'missing.md')])
		assert.equal(missing.code, 2)
		assert.match(missing.stderr, /Cannot read spec file \(ENOENT\)/)
		const directory = await capture(['spec', 'lint', dir])
		assert.equal(directory.code, 2)
	})
})

test('CLI: spec clauses lists required clauses of a class, or the whole table', async () => {
	const impl = await capture(['spec', 'clauses', '--class', 'implementation', '--json'])
	assert.equal(impl.code, 0)
	assert.deepEqual(
		JSON.parse(impl.stdout).clauses.map((clause: { id: string }) => clause.id),
		REQUIRED_IMPLEMENTATION,
	)
	const arena = await capture(['spec', 'clauses', '--class', 'arena', '--json'])
	assert.deepEqual(JSON.parse(arena.stdout).clauses, [])
	const all = await capture(['spec', 'clauses', '--json'])
	assert.equal(JSON.parse(all.stdout).clauses.length, table.length)
})

test('parseArgs: spec argument errors exit 2', async () => {
	assert.equal(parseArgs(['spec']).kind, 'error')
	assert.equal(parseArgs(['spec', 'lint']).kind, 'error')
	assert.equal(parseArgs(['spec', 'lint', 'a', 'b']).kind, 'error')
	assert.equal(parseArgs(['spec', 'lint', 'a', '--class', 'nope']).kind, 'error')
	assert.equal(parseArgs(['spec', 'lint', 'a', '--class']).kind, 'error')
	assert.equal(parseArgs(['spec', 'lint', 'a', '--json', '--summary']).kind, 'error')
	assert.equal(parseArgs(['spec', 'clauses', 'a']).kind, 'error')
	const parsed = parseArgs(['spec', 'lint', 'a', '--class=retro'])
	assert.deepEqual(parsed, { kind: 'spec-lint', file: 'a', workerClass: 'retro', format: 'text' })
	assert.equal((await capture(['spec', 'lint'])).code, 2)
})
