import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, extname, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_ROOT = resolve(REPO_ROOT, 'src')
const ENGINE_ROOT = resolve(SRC_ROOT, 'engine')
const PANEL_ENTRY = resolve(SRC_ROOT, 'plugin/panel.tsx')

interface ParsedImport {
	readonly specifier: string
	readonly typeOnly: boolean
}

function listSourceFiles(dir: string): string[] {
	const files: string[] = []
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.')) continue
		const fullPath = resolve(dir, entry.name)
		if (entry.isDirectory()) {
			files.push(...listSourceFiles(fullPath))
			continue
		}
		const ext = extname(entry.name)
		if (ext === '.ts' || ext === '.tsx') {
			files.push(fullPath)
		}
	}
	return files
}

function stripComments(source: string): string {
	let out = ''
	let i = 0
	const len = source.length

	while (i < len) {
		const ch = source[i]
		const next = source[i + 1]

		if (ch === "'" || ch === '"' || ch === '`') {
			const quote = ch
			out += ch
			i += 1
			while (i < len) {
				const c = source[i]
				out += c
				i += 1
				if (c === '\\' && i < len) {
					out += source[i]
					i += 1
				} else if (c === quote) {
					break
				}
			}
			continue
		}

		if (ch === '/' && next === '/') {
			i += 2
			while (i < len && source[i] !== '\n') i += 1
			continue
		}

		if (ch === '/' && next === '*') {
			i += 2
			while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1
			i += 2
			out += ' '
			continue
		}

		out += ch
		i += 1
	}

	return out
}

function isNamedClauseAllTypeOnly(clause: string): boolean {
	const trimmed = clause.trim()
	if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
	const inner = trimmed.slice(1, -1).trim()
	if (inner.length === 0) return false
	const parts = inner
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
	return parts.length > 0 && parts.every((part) => /^type\s+/.test(part))
}

function extractImports(source: string): ParsedImport[] {
	const cleaned = stripComments(source)
	const found: ParsedImport[] = []

	const importFromPattern =
		/(?:^|[;\n])[ \t]*import\b(?:\s+(type)\b)?\s*(\*\s+as\s+[\w$]+|\{[^;{}]*\}|[\w$]+(?:\s*,\s*(?:\*\s+as\s+[\w$]+|\{[^;{}]*\}))?)\s*\bfrom\b\s*(['"])([^'"]+)\3/g
	for (const match of cleaned.matchAll(importFromPattern)) {
		const isTypeKeyword = Boolean(match[1])
		const clause = match[2] ?? ''
		const specifier = match[4] ?? ''
		const typeOnly = isTypeKeyword || isNamedClauseAllTypeOnly(clause)
		found.push({ specifier, typeOnly })
	}

	const exportFromPattern =
		/(?:^|[;\n])[ \t]*export\b(?:\s+(type)\b)?\s*(\*(?:\s+as\s+[\w$]+)?|\{[^;{}]*\})\s*\bfrom\b\s*(['"])([^'"]+)\3/g
	for (const match of cleaned.matchAll(exportFromPattern)) {
		const isTypeKeyword = Boolean(match[1])
		const clause = match[2] ?? ''
		const specifier = match[4] ?? ''
		const typeOnly = isTypeKeyword || isNamedClauseAllTypeOnly(clause)
		found.push({ specifier, typeOnly })
	}

	const sideEffectPattern = /(?:^|[;\n])[ \t]*import\b\s*(['"])([^'"]+)\1/g
	for (const match of cleaned.matchAll(sideEffectPattern)) {
		found.push({ specifier: match[2] ?? '', typeOnly: false })
	}

	const callPattern = /\b(?:import|require)\s*\(\s*(['"])([^'"]+)\1(?:\s*,|\s*\))/g
	for (const match of cleaned.matchAll(callPattern)) {
		found.push({ specifier: match[2] ?? '', typeOnly: false })
	}

	return found
}

function isInsideSrc(targetPath: string): boolean {
	const rel = relative(SRC_ROOT, targetPath)
	return rel !== '' && !rel.startsWith('..') && !rel.startsWith('/')
}

function isNodeSpecifier(specifier: string): boolean {
	return specifier.startsWith('node:') || isBuiltin(specifier)
}

function isOrcaSpecifier(specifier: string): boolean {
	return specifier === 'orca' || specifier.startsWith('orca/')
}

const ENGINE_DISALLOWED_SRC_PREFIXES = ['adapters/', 'plugin/'] as const
const ENGINE_DISALLOWED_SRC_FILES = new Set(['store.ts', 'sync.ts', 'cli.ts'])

function isDisallowedEngineTarget(targetPath: string, srcRoot: string): boolean {
	const relFromSrc = relative(srcRoot, targetPath).replaceAll('\\', '/')
	if (ENGINE_DISALLOWED_SRC_FILES.has(relFromSrc)) return true
	return ENGINE_DISALLOWED_SRC_PREFIXES.some((prefix) => relFromSrc.startsWith(prefix))
}

function findEngineImportViolations(
	entryFiles: readonly string[],
	readSource: (filePath: string) => string | null,
	repoRoot: string = REPO_ROOT,
	srcRoot: string = SRC_ROOT,
): string[] {
	const visited = new Set<string>()
	const queue = [...entryFiles]
	const violations: string[] = []

	while (queue.length > 0) {
		const current = queue.shift()!
		if (visited.has(current)) continue
		visited.add(current)

		const source = readSource(current)
		const relCurrent = relative(repoRoot, current).replaceAll('\\', '/')
		if (source === null) {
			violations.push(`${relCurrent} could not be resolved`)
			continue
		}

		for (const imp of extractImports(source)) {
			if (isNodeSpecifier(imp.specifier)) {
				violations.push(`${relCurrent} reaches Node built-in: ${imp.specifier}`)
				continue
			}

			if (isOrcaSpecifier(imp.specifier)) {
				violations.push(`${relCurrent} reaches Orca module: ${imp.specifier}`)
				continue
			}

			if (imp.specifier.startsWith('.') || imp.specifier.startsWith('/')) {
				const target = resolve(dirname(current), imp.specifier)
				const relTarget = relative(srcRoot, target).replaceAll('\\', '/')
				if (relTarget === '' || relTarget.startsWith('..') || relTarget.startsWith('/')) {
					violations.push(`${relCurrent} reaches outside src/: ${imp.specifier}`)
					continue
				}
				if (isDisallowedEngineTarget(target, srcRoot)) {
					violations.push(`${relCurrent} reaches impure layer: ${imp.specifier}`)
					continue
				}
				const ext = extname(target)
				if (ext === '.ts' || ext === '.tsx') {
					queue.push(target)
					continue
				}
				if (ext === '.json') {
					if (readSource(target) === null) {
						violations.push(`${relCurrent} reaches missing asset: ${imp.specifier}`)
					}
					continue
				}
				violations.push(`${relCurrent} uses non-.ts relative import: ${imp.specifier}`)
				continue
			}

			violations.push(`${relCurrent} reaches disallowed bare package: ${imp.specifier}`)
		}
	}

	return violations
}

test('extractImports distinguishes runtime imports, type-only imports, and comments', () => {
	const sample = [
		"// import { readFileSync } from 'node:fs'",
		"import type { Foo } from '../runtime.ts'",
		"import { type Bar, type Baz } from './types.ts'",
		'export type Alias = string',
		"import { readFileSync } from 'node:fs'",
		'import { join }',
		"from 'node:path'",
		'export { probe }',
		"from './runtime.ts'",
		'export type { RuntimeProbe }',
		"from './runtime-types.ts'",
		"import { probe } from './runtime.ts'",
		"const mod = await import('node:os')",
	].join('\n')

	const parsed = extractImports(sample)
	assert.deepEqual(parsed, [
		{ specifier: '../runtime.ts', typeOnly: true },
		{ specifier: './types.ts', typeOnly: true },
		{ specifier: 'node:fs', typeOnly: false },
		{ specifier: 'node:path', typeOnly: false },
		{ specifier: './runtime.ts', typeOnly: false },
		{ specifier: './runtime.ts', typeOnly: false },
		{ specifier: './runtime-types.ts', typeOnly: true },
		{ specifier: 'node:os', typeOnly: false },
	])
})

test('no import under src/ leaves src/ or uses third-party npm packages', () => {
	const files = listSourceFiles(SRC_ROOT)
	assert.ok(files.length > 0, 'expected source files under src/')

	const violations: string[] = []

	for (const file of files) {
		const relFile = relative(REPO_ROOT, file)
		const source = readFileSync(file, 'utf8')
		for (const imp of extractImports(source)) {
			if (imp.specifier.startsWith('.') || imp.specifier.startsWith('/')) {
				const target = resolve(dirname(file), imp.specifier)
				if (!isInsideSrc(target)) {
					violations.push(`${relFile} imports outside src/: ${imp.specifier}`)
				}
				continue
			}

			if (!isNodeSpecifier(imp.specifier) && !isOrcaSpecifier(imp.specifier)) {
				violations.push(`${relFile} imports disallowed bare package: ${imp.specifier}`)
			}
		}
	}

	assert.deepEqual(violations, [])
})

test('runtime import graph of src/plugin/panel.tsx never reaches node:* modules', () => {
	const visited = new Set<string>()
	const queue = [PANEL_ENTRY]
	const violations: string[] = []

	while (queue.length > 0) {
		const current = queue.shift()!
		if (visited.has(current)) continue
		visited.add(current)

		const relCurrent = relative(REPO_ROOT, current)
		const source = readFileSync(current, 'utf8')
		for (const imp of extractImports(source)) {
			if (imp.typeOnly) continue

			if (isNodeSpecifier(imp.specifier)) {
				violations.push(`${relCurrent} reaches Node built-in: ${imp.specifier}`)
				continue
			}

			if (imp.specifier.startsWith('.') || imp.specifier.startsWith('/')) {
				const target = resolve(dirname(current), imp.specifier)
				if (!isInsideSrc(target)) {
					violations.push(`${relCurrent} reaches outside src/: ${imp.specifier}`)
					continue
				}
				queue.push(target)
			}
		}
	}

	assert.ok(visited.has(PANEL_ENTRY), 'expected panel entry to be traversed')
	assert.deepEqual(violations, [])
})

test('findEngineImportViolations rejects node:*, orca, dynamic import options, unresolved imports, and impure layers', () => {
	const fakeRoot = resolve(REPO_ROOT, '__fake_engine_test__')
	const fakeSrc = resolve(fakeRoot, 'src')
	const costFile = resolve(fakeSrc, 'engine/cost.ts')
	const domainFile = resolve(fakeSrc, 'domain.ts')
	const pricesFile = resolve(fakeSrc, 'prices/2026-11-25.json')
	const helperFile = resolve(fakeSrc, 'engine/helper.ts')
	const badFile = resolve(fakeSrc, 'engine/bad.ts')

	const files = new Map<string, string>([
		[
			costFile,
			[
				"import type { Request } from '../domain.ts'",
				"import prices from '../prices/2026-11-25.json' with { type: 'json' }",
				"import { helper } from './helper.ts'",
			].join('\n'),
		],
		[domainFile, 'export interface Request { id: string }'],
		[pricesFile, '{}'],
		[helperFile, "const fsMod = await import('node:fs', {})"],
		[
			badFile,
			[
				"import type { PluginContext } from 'orca'",
				"import { readOrcaSnapshot } from '../adapters/orca.ts'",
				"import { appendOrcaJournal } from '../store.ts'",
				"import { missing } from './missing.ts'",
			].join('\n'),
		],
	])

	const violations = findEngineImportViolations(
		[costFile, badFile],
		(filePath) => files.get(filePath) ?? null,
		fakeRoot,
		fakeSrc,
	)

	assert.deepEqual(violations, [
		'src/engine/bad.ts reaches Orca module: orca',
		'src/engine/bad.ts reaches impure layer: ../adapters/orca.ts',
		'src/engine/bad.ts reaches impure layer: ../store.ts',
		'src/engine/helper.ts reaches Node built-in: node:fs',
		'src/engine/missing.ts could not be resolved',
	])
})

test('import graph of src/engine/ stays pure (no node:*, no orca, no adapters/store/sync/plugin/cli)', () => {
	if (!existsSync(ENGINE_ROOT)) return
	const engineFiles = listSourceFiles(ENGINE_ROOT)
	const violations = findEngineImportViolations(engineFiles, (filePath) =>
		existsSync(filePath) ? readFileSync(filePath, 'utf8') : null,
	)

	assert.deepEqual(violations, [])
})
