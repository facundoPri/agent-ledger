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
		// Sessions outside a repo run under the synthetic home, which the bridge makes the worker's HOME (`~/notes`).
		const folders = new Set<string>()
		for (const text of transcripts(first.root, first.dirs.claude).values()) {
			for (const match of text.matchAll(/"cwd":"<root>([^"]*)"/g)) if (!/^\/home\/(code|orca)\//.test(match[1]!)) folders.add(match[1]!)
		}
		assert.deepEqual([...folders].sort(), ['/home/dotfiles', '/home/notes', '/home/scratch'])
		// Every working directory, in a repo or not, sits under the synthetic home, for both harnesses.
		for (const dir of ['claude', 'codex'] as const) {
			const cwds = [...transcripts(first.root, first.dirs[dir]).values()].flatMap((text) => [...text.matchAll(/"cwd":"([^"]*)"/g)].map((match) => match[1]!))
			assert.ok(cwds.length > 0, `${dir} sessions have working directories`)
			for (const cwd of cwds) assert.ok(cwd.startsWith('<root>/home/'), `${dir} cwd ${cwd} is under the synthetic home`)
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
		team: { statusline: false, account: 'claude_team', cap: 150 },
		'codex-only': { statusline: false, account: null, cap: null },
		empty: { statusline: false, account: null, cap: null },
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

test('codex-only has no Claude transcript and empty has no transcript at all', async () => {
	for (const plan of ['codex-only', 'empty'] as const) {
		const { root, dirs } = await seed(plan)
		try {
			assert.equal(transcripts(root, dirs.claude).size, 0, `${plan}: no Claude transcript`)
			assert.equal(transcripts(root, dirs.codex).size > 0, plan === 'codex-only', `${plan}: Codex transcripts`)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	}
})

test('subagents vary, shell calls are chained, and tool results span small to very large', async () => {
	const { root, dirs } = await seed('max')
	try {
		const types = new Set<string>()
		const efforts = new Set<string>()
		const models = new Set<string>()
		let subagentToolCalls = 0
		let shell = 0
		let chained = 0
		let big = 0
		let small = 0
		let typecheck = false
		for (const [name, text] of transcripts(root, dirs.claude)) {
			if (name.endsWith('.meta.json')) types.add((JSON.parse(text) as { agentType: string }).agentType)
			if (!name.endsWith('.jsonl')) continue
			const inSubagent = name.includes('subagents')
			for (const line of text.split('\n').filter(Boolean)) {
				const rec = JSON.parse(line) as { effort?: string; message?: { model?: string; content?: unknown } }
				const content = Array.isArray(rec.message?.content) ? (rec.message.content as { type: string; name?: string; input?: { command?: string }; content?: string }[]) : []
				if (inSubagent && rec.effort !== undefined) efforts.add(rec.effort)
				if (inSubagent && rec.message?.model !== undefined) models.add(rec.message.model)
				for (const block of content) {
					if (block.type === 'tool_use' && inSubagent) subagentToolCalls += 1
					if (block.type === 'tool_use' && block.name === 'Bash') {
						const command = block.input?.command ?? ''
						shell += 1
						if (/&&|\|/.test(command)) chained += 1
						if (command.includes('npm run typecheck')) typecheck = true
					}
					if (block.type === 'tool_result') {
						if ((block.content?.length ?? 0) > 60_000) big += 1
						if ((block.content?.length ?? 0) < 20) small += 1
					}
				}
			}
		}
		assert.ok(types.size > 1, 'more than one subagent type')
		assert.ok(efforts.size > 1 && models.size > 1, 'subagents differ in effort and model')
		assert.ok(subagentToolCalls > 0, 'a subagent thread has tool calls')
		assert.ok(chained / shell > 0.4, 'a realistic share of shell calls is chained')
		assert.ok(big > 0 && small > 0, 'tool results span tiny to very large')
		assert.equal(typecheck, false, 'no typecheck command, which the classifier files under npm test')
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
