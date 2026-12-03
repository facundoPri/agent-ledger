import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CacheStore } from '../src/store.ts'
import { createDemoFixture, DEMO_PLANS, type DemoDirs } from './fixtures/demo.ts'

const NOW = Date.parse('2026-12-03T15:00:00Z')

async function seed(plan: (typeof DEMO_PLANS)[number]) {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-demo-test-'))
	const dirs: DemoDirs = { root, ledger: join(root, 'ledger'), orca: join(root, 'orca'), claude: join(root, 'claude'), codex: join(root, 'codex') }
	for (const dir of [dirs.ledger, dirs.orca, dirs.claude, dirs.codex]) mkdirSync(dir, { recursive: true })
	const before = process.env.AGENT_LEDGER_CODEX_HOME
	process.env.AGENT_LEDGER_CODEX_HOME = dirs.codex
	try {
		await createDemoFixture(dirs, plan, NOW)
	} finally {
		if (before === undefined) delete process.env.AGENT_LEDGER_CODEX_HOME
		else process.env.AGENT_LEDGER_CODEX_HOME = before
	}
	return { root, dirs }
}

/** Every transcript under `dir`, keyed by its path below `root`, with the temporary root taken out of the text. */
function transcripts(root: string, dir: string): Map<string, string> {
	const files = new Map<string, string>()
	for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
		if (!name.endsWith('.jsonl') && !name.endsWith('.json')) continue
		files.set(name, readFileSync(join(dir, name), 'utf8').replaceAll(root, '<root>'))
	}
	return files
}

test('the demo dataset is the same for the same day, covers both harnesses and three repos, and stores pull requests', async () => {
	const first = await seed('max')
	const second = await seed('max')
	try {
		for (const dir of ['claude', 'codex'] as const) {
			const a = transcripts(first.root, first.dirs[dir])
			assert.ok(a.size > 20, `${dir} holds transcripts`)
			assert.deepEqual(a, transcripts(second.root, second.dirs[dir]))
		}
		const store = new CacheStore({ ledgerHome: first.dirs.ledger })
		try {
			const keys = new Set(store.loadThreadAndRequestHints().threads.map((thread) => thread.repoKey))
			for (const repo of ['acme/web', 'acme/api', 'acme/infra']) assert.ok(keys.has(repo), `${repo} has sessions`)
			assert.ok(store.loadPullRequests().length >= 6)
		} finally {
			store.close()
		}
	} finally {
		rmSync(first.root, { recursive: true, force: true })
		rmSync(second.root, { recursive: true, force: true })
	}
})

test('each plan scenario writes only what that plan reads', async () => {
	const expected: Record<(typeof DEMO_PLANS)[number], { statusline: boolean; account: string | null; cap: number | null }> = {
		max: { statusline: true, account: 'claude_max', cap: null },
		pro: { statusline: true, account: 'claude_pro', cap: null },
		'enterprise-usd': { statusline: false, account: 'claude_enterprise', cap: 450 },
		payg: { statusline: false, account: null, cap: null },
	}
	for (const plan of DEMO_PLANS) {
		const { root, dirs } = await seed(plan)
		try {
			const names = readdirSync(dirs.ledger)
			assert.equal(names.includes('statusline.jsonl'), expected[plan].statusline, plan)
			const config = JSON.parse(readFileSync(join(dirs.ledger, 'config.json'), 'utf8')) as { budget?: { monthlyUsd?: number } }
			assert.equal(config.budget?.monthlyUsd ?? null, expected[plan].cap, plan)
			const account = readdirSync(root).includes('claude.json') ? (JSON.parse(readFileSync(join(root, 'claude.json'), 'utf8')) as { oauthAccount: { organizationType: string } }).oauthAccount.organizationType : null
			assert.equal(account, expected[plan].account, plan)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	}
})
