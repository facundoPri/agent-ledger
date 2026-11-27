import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const APP_DIR = fileURLToPath(new URL('../src/plugin/app/', import.meta.url))
// Orca refuses a plugin file over 1 MiB.
const MAX_FILE_BYTES = 1024 * 1024

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]))
}

test('every built panel file fits under Orca’s 1 MiB per-file limit', () => {
	const files = filesUnder(APP_DIR)
	assert.ok(files.some((f) => f.endsWith('index.html')), 'the panel entry is built')
	for (const file of files) assert.ok(statSync(file).size < MAX_FILE_BYTES, `${file} is ${statSync(file).size} bytes`)
})

test('the built panel loads only relative files: no network URLs, no crossorigin attribute', () => {
	const html = readFileSync(join(APP_DIR, 'index.html'), 'utf8')
	assert.doesNotMatch(html, /crossorigin/)
	for (const [, src] of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.match(src!, /^\.\//, `${src} is relative`)
	const css = readFileSync(join(APP_DIR, 'assets/index.css'), 'utf8')
	assert.doesNotMatch(css, /url\(["']?https?:/)
	assert.doesNotMatch(css, /@import\s+["']?https?:/)
})
