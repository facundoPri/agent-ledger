import assert from 'node:assert/strict'
import { test } from 'node:test'
import { joinSessionPages, neededSessionPages, pageSessions } from '../src/engine/sessions-pages.ts'
import { answerSize, PART_BUDGET_BYTES, type SessionsPart } from '../src/engine/snapshot.ts'

const T0 = Date.UTC(2026, 11, 1)

/** A synthetic sessions part: `perMonth[m]` sessions ending in the month m back from December 2026, many folders and PRs. */
function syntheticPart(perMonth: readonly number[]): SessionsPart {
	const dims: { -readonly [K in keyof SessionsPart['dims']]: SessionsPart['dims'][K] } = { harness: ['claude', 'codex'], repo: [null], worktree: [null], folder: [null], model: ['m-a', 'm-b', 'm-c'], cls: [null, 'shell', 'edit'], pr: [null], skill: ['s-1', 's-2'], repoResolution: [null, 'git'] }
	const names = ['id', 'harness', 'repo', 'worktree', 'folder', 'start', 'end', 'threads', 'subagents', 'rebuilds', 'compactions', 'toolCalls', 'topModel', 'topClass', 'prs', 'repoResolution', 'activeMs', 'classes', 'skills', 'unpricedTokens', 'requests', 'uncached', 'cacheRead', 'cacheWrite', 'output', 'usd', 'unpriced']
	const cols: Record<string, unknown[]> = Object.fromEntries(names.map((n) => [n, []]))
	const push = (n: string, v: unknown) => cols[n]!.push(v)
	const idx = (list: (string | null)[], v: string | null) => (list.includes(v) ? list.indexOf(v) : list.push(v) - 1)
	let seq = 0
	perMonth.forEach((count, back) => {
		for (let i = 0; i < count; i += 1) {
			seq += 1
			const end = Date.UTC(2026, 11 - back, 1 + (i % 28))
			const repo = `owner/repo-${seq % 40}`
			push('id', `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`)
			push('harness', seq % 2)
			push('repo', idx(dims.repo, repo))
			push('worktree', idx(dims.worktree, `wt-${seq % 90}`))
			push('folder', idx(dims.folder, `~/projects/synthetic-folder-${seq % 500}`))
			push('start', end - (seq % 5) * 3_600_000)
			push('end', end)
			push('threads', 1 + (seq % 3))
			push('subagents', seq % 3)
			push('rebuilds', seq % 4)
			push('compactions', seq % 2)
			push('toolCalls', seq * 3)
			push('topModel', seq % 3)
			push('topClass', 1 + (seq % 2))
			push('prs', seq % 4 === 0 ? [idx(dims.pr, `${repo}#${seq % 300}`), idx(dims.pr, `${repo}#${(seq % 300) + 1}`)] : [])
			push('repoResolution', seq % 2)
			push('activeMs', seq * 1000)
			push('classes', [1, 2])
			push('skills', seq % 3 === 0 ? [0, 1] : [])
			push('unpricedTokens', seq % 7)
			for (const t of ['requests', 'uncached', 'cacheRead', 'cacheWrite', 'output', 'unpriced']) push(t, seq * 11)
			push('usd', seq % 5 === 0 ? null : seq / 7)
		}
	})
	return { part: 'sessions', version: 'v1', builtAt: T0, dims, sessions: cols as unknown as SessionsPart['sessions'] }
}

/** Every row with its dimension values resolved, keyed by session id, so tables and indexes may differ. */
function resolved(part: SessionsPart): Map<string, string> {
	const out = new Map<string, string>()
	const s = part.sessions as unknown as Record<string, unknown[]>
	const dimOf: Record<string, keyof SessionsPart['dims']> = { harness: 'harness', repo: 'repo', worktree: 'worktree', folder: 'folder', topModel: 'model', topClass: 'cls', repoResolution: 'repoResolution' }
	const listOf: Record<string, keyof SessionsPart['dims']> = { classes: 'cls', skills: 'skill', prs: 'pr' }
	for (let i = 0; i < s.id!.length; i += 1) {
		const row = Object.fromEntries(
			Object.keys(s).map((c) => {
				const v = s[c]![i]
				if (dimOf[c] !== undefined) return [c, (part.dims[dimOf[c]!] as unknown[])[v as number]]
				if (listOf[c] !== undefined) return [c, (v as number[]).map((x) => (part.dims[listOf[c]!] as unknown[])[x])]
				return [c, v]
			}),
		)
		out.set(s.id![i] as string, JSON.stringify(row))
	}
	return out
}

test('pages of a ledger too big for one answer each fit the budget, and join back to the same rows', (t) => {
	const part = syntheticPart([1500, 1500, 1500, 1500, 1500, 1500])
	// Over the budget by bytes, and past Orca's limit of 10,000 arrays and objects too.
	const unpaged = answerSize(part, Number.POSITIVE_INFINITY)
	assert.ok(unpaged > PART_BUDGET_BYTES, `unpaged is ${unpaged} bytes, over the budget`)
	assert.equal(answerSize(part), Number.POSITIVE_INFINITY)
	const pages = pageSessions(part)
	assert.ok(pages.length >= 6)
	for (const page of pages) assert.ok(answerSize(page) < PART_BUDGET_BYTES, `a page is ${answerSize(page)} bytes`)
	assert.deepEqual(
		pages.map((p) => p.page!.index),
		pages.map((_, i) => i),
	)
	assert.equal(pages.reduce((n, p) => n + p.sessions.id.length, 0), 9000)
	assert.deepEqual(resolved(joinSessionPages(pages)), resolved(part))
	t.diagnostic(`unpaged ${unpaged} B; ${pages.length} pages, largest ${Math.max(...pages.map((p) => answerSize(p)))} B`)
	// Tables hold only what a page uses; even with every folder in every month, the pages add little to the total.
	const total = pages.reduce((n, p) => n + answerSize(p), 0)
	assert.ok(total < unpaged * 1.1, `${total} bytes in pages, ${unpaged} unpaged`)
	assert.ok(pages.every((p) => p.dims.pr[0] === null))
})

test('one month too big for a page splits further instead of failing', () => {
	const part = syntheticPart([5000])
	const pages = pageSessions(part)
	assert.ok(pages.length > 1, 'a single month split')
	for (const page of pages) assert.ok(answerSize(page) < PART_BUDGET_BYTES)
	assert.deepEqual(resolved(joinSessionPages(pages)), resolved(part))
})

test('a part that fits is one page, and an empty part is one empty page', () => {
	assert.equal(pageSessions(syntheticPart([20])).length, 1)
	const empty = pageSessions(syntheticPart([]))
	assert.equal(empty.length, 1)
	assert.equal(empty[0]!.sessions.id.length, 0)
	assert.deepEqual(empty[0]!.page!.pages, [{ count: 0, startMin: 0, endMax: 0 }])
})

test('pages run newest first, and a range needs only the pages that may overlap it', () => {
	const pages = pageSessions(syntheticPart([300, 300, 300, 300]))
	const bounds = pages[0]!.page!.pages
	assert.equal(bounds.length, 4)
	for (let i = 1; i < bounds.length; i += 1) assert.ok(bounds[i]!.endMax < bounds[i - 1]!.endMax)
	assert.deepEqual(neededSessionPages(bounds, { fromMs: null, toMs: Number.POSITIVE_INFINITY }), [0, 1, 2, 3])
	assert.deepEqual(neededSessionPages(bounds, { fromMs: bounds[0]!.startMin, toMs: Number.POSITIVE_INFINITY }), [0])
	assert.deepEqual(neededSessionPages(bounds, { fromMs: null, toMs: bounds[3]!.startMin - 1 }), [])
})

/** A part with one session per given end time (start an hour before), for boundary cases. */
function partEnding(ends: readonly number[]): SessionsPart {
	const base = syntheticPart([ends.length])
	const cols = base.sessions as unknown as Record<string, unknown[]>
	cols.end = [...ends]
	cols.start = ends.map((e) => e - 3_600_000)
	return base
}

test('a session on a month boundary lands in exactly one page, whatever the time zone of the reader', () => {
	const boundary = Date.UTC(2026, 10, 1)
	const ends = [boundary - 1, boundary, boundary + 1, boundary, Date.UTC(2026, 10, 30, 23, 59, 59, 999), Date.UTC(2026, 11, 1, 0, 0, 0, 0)]
	const part = partEnding(ends)
	const pages = pageSessions(part)
	assert.equal(pages.length, 3, 'October, November and December (UTC)')
	const all = pages.flatMap((p) => p.sessions.id)
	assert.equal(new Set(all).size, ends.length)
	assert.deepEqual(resolved(joinSessionPages(pages)), resolved(part))
	for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
		const previous = process.env.TZ
		process.env.TZ = tz
		try {
			assert.deepEqual(
				pageSessions(part).map((p) => p.sessions.id),
				pages.map((p) => p.sessions.id),
			)
		} finally {
			if (previous === undefined) delete process.env.TZ
			else process.env.TZ = previous
		}
	}
})

test('a single session over the budget stays on a page of its own and does not recurse', () => {
	const part = syntheticPart([4])
	const pages = pageSessions(part, 0)
	assert.equal(pages.length, 4)
	assert.ok(pages.every((p) => p.sessions.id.length === 1))
	assert.deepEqual(resolved(joinSessionPages(pages)), resolved(part))
})

test('a range needs a page for a session that started before it and ended inside it, and the reverse', () => {
	const part = partEnding([Date.UTC(2026, 10, 1, 1), Date.UTC(2026, 9, 15)])
	const bounds = pageSessions(part)[0]!.page!.pages
	assert.equal(bounds.length, 2)
	// Started 31 October 00:00 UTC, ended 1 November 01:00: in the November page.
	assert.deepEqual(neededSessionPages(bounds, { fromMs: Date.UTC(2026, 10, 1, 0, 30), toMs: Date.UTC(2026, 10, 2) }), [0], 'ended inside, started before')
	assert.deepEqual(neededSessionPages(bounds, { fromMs: Date.UTC(2026, 9, 14, 23, 30), toMs: Date.UTC(2026, 9, 15, 0, 10) }), [1], 'started inside, ended after the range')
	assert.deepEqual(neededSessionPages(bounds, { fromMs: Date.UTC(2026, 11, 5), toMs: Date.UTC(2026, 11, 6) }), [])
})
