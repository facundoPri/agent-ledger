import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FetchedPr, PullRequest } from '../../src/domain.ts'
import { CacheStore } from '../../src/store.ts'
import { syncAll } from '../../src/sync.ts'
import { RolloutBuilder } from './codex.ts'

// A 30-day synthetic dataset for `npm run dev:demo`: three repos with worktrees and PRs, folders outside any repo, Claude
// and Codex sessions, subagents, tool calls, cache rebuilds and compactions. It writes transcripts and supporting files
// into the directories the bridge seeds, so the real worker computes every screen from them. The dataset is seeded by
// the local day: the same day gives the same data. Every name, path and text is made up. A plan is the same data with
// one thing changed: `payg` has no Claude login, `team` a company seat with a monthly cap, `codex-only` no Claude
// session at all, and `empty` no session, repo or login.

export const DEMO_PLANS = ['max', 'pro', 'enterprise-usd', 'payg', 'team', 'codex-only', 'empty'] as const
export type DemoPlan = (typeof DEMO_PLANS)[number]

export interface DemoDirs {
	readonly root: string
	readonly ledger: string
	readonly orca: string
	readonly claude: string
	readonly codex: string
}

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const DAYS = 30

type Rng = () => number

function seeded(key: string): Rng {
	let h = 2166136261
	for (const ch of key) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
	return () => {
		h += 0x6d2b79f5
		let t = h
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

const int = (rng: Rng, lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1))
const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!
function weighted<T extends { readonly weight: number }>(rng: Rng, items: readonly T[]): T {
	let at = rng() * items.reduce((sum, item) => sum + item.weight, 0)
	for (const item of items) if ((at -= item.weight) < 0) return item
	return items[items.length - 1]!
}
const hex = (rng: Rng, n: number) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join('')
const uuid = (rng: Rng) => `${hex(rng, 8)}-${hex(rng, 4)}-7${hex(rng, 3)}-8${hex(rng, 3)}-${hex(rng, 12)}`
const dayKey = (ms: number) => {
	const d = new Date(ms)
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const localMidnight = (ms: number, daysAgo: number) => {
	const d = new Date(ms)
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo).getTime()
}

// ---------- repos, worktrees, folders ----------

interface Tree {
	readonly name: string
	readonly branch: string
	/** Days ago of the first and the last day the worktree is in use. */
	readonly from: number
	readonly to: number
}
interface Repo {
	readonly dir: string
	readonly key: string
	readonly weight: number
	readonly trees: readonly Tree[]
}

function buildRepos(): Repo[] {
	const spec: readonly [string, number, readonly string[]][] = [
		['web', 4, ['checkout-flow', 'nav-refactor', 'flaky-tests', 'image-perf']],
		['api', 3, ['rate-limits', 'billing-v2', 'auth-tokens']],
		['infra', 1.5, ['tf-upgrade', 'autoscaling']],
	]
	return spec.map(([dir, weight, names]) => ({
		dir,
		key: `acme/${dir}`,
		weight,
		trees: names.map((name) => {
			const rng = seeded(`tree:${dir}:${name}`)
			const from = int(rng, 4, 28)
			return { name, branch: `feat/${name}`, from, to: Math.max(0, from - int(rng, 3, 9)) }
		}),
	}))
}

const FOLDERS = [
	{ dir: 'notes', weight: 1.5 },
	{ dir: 'scratch', weight: 1 },
	{ dir: 'dotfiles', weight: 0.6 },
]

// ---------- tools, models ----------

interface Call {
	readonly name: string
	readonly weight: number
	readonly ms: readonly [number, number]
	readonly chars: readonly [number, number]
	readonly input: (rng: Rng) => Record<string, unknown>
}
const BASH: readonly { readonly cmd: string; readonly weight: number; readonly ms: readonly [number, number]; readonly chars: readonly [number, number] }[] = [
	{ cmd: 'git status --short', weight: 6, ms: [150, 700], chars: [60, 900] },
	{ cmd: 'git diff --stat', weight: 4, ms: [200, 900], chars: [200, 2500] },
	{ cmd: 'git log --oneline -20', weight: 2, ms: [150, 500], chars: [600, 1800] },
	{ cmd: 'npm test', weight: 5, ms: [8_000, 80_000], chars: [1500, 52_000] },
	{ cmd: 'npm run test:unit', weight: 2, ms: [6_000, 30_000], chars: [200, 9000] },
	{ cmd: 'npm run build', weight: 2, ms: [10_000, 60_000], chars: [800, 6000] },
	{ cmd: 'gh pr view --json state', weight: 1.5, ms: [900, 2500], chars: [80, 400] },
	{ cmd: 'rg TODO src', weight: 3, ms: [100, 600], chars: [200, 6000] },
	{ cmd: 'ls -la', weight: 2, ms: [30, 150], chars: [300, 1800] },
	{ cmd: 'curl -s localhost:3000/health', weight: 1, ms: [100, 800], chars: [20, 200] },
	{ cmd: 'orca linear list-issues --json', weight: 2.5, ms: [900, 3500], chars: [60_000, 160_000] },
	{ cmd: 'echo done', weight: 2, ms: [20, 80], chars: [4, 12] },
]
/** Most real shell calls are chained: a `cd` in front, or a pipe. */
const chained = (rng: Rng, cmd: string, dir = '/demo/src') => (rng() < 0.7 ? (rng() < 0.8 ? `cd ${dir} && ${cmd}` : `${cmd} | head -50`) : cmd)
const CALLS: readonly Call[] = [
	{ name: 'Read', weight: 30, ms: [40, 400], chars: [300, 14_000], input: () => ({ file_path: '/demo/src/module.ts' }) },
	{ name: 'Edit', weight: 14, ms: [30, 200], chars: [80, 300], input: () => ({ file_path: '/demo/src/module.ts', old_string: 'a', new_string: 'b' }) },
	{ name: 'Write', weight: 4, ms: [30, 200], chars: [60, 200], input: () => ({ file_path: '/demo/src/new.ts', content: 'x' }) },
	{ name: 'Grep', weight: 12, ms: [100, 900], chars: [200, 9000], input: () => ({ pattern: 'demo' }) },
	{ name: 'Glob', weight: 5, ms: [60, 400], chars: [150, 3000], input: () => ({ pattern: 'src/**/*.ts' }) },
	{ name: 'Bash', weight: 28, ms: [0, 0], chars: [0, 0], input: () => ({}) },
	{ name: 'WebFetch', weight: 2, ms: [1500, 7000], chars: [3000, 60_000], input: () => ({ url: 'https://example.com/docs' }) },
	{ name: 'mcp__browser__click', weight: 2, ms: [300, 1800], chars: [100, 1500], input: () => ({ ref: 'e1' }) },
	{ name: 'mcp__linear__list_issues', weight: 2.5, ms: [700, 2500], chars: [80_000, 200_000], input: () => ({ team: 'DEMO' }) },
]
/** Synthetic result text of exactly `chars` characters, so the call drawer has something readable to show. */
function demoResult(chars: number, input: Record<string, unknown>): string {
	let text = typeof input.command === 'string' && input.command.endsWith('echo done') ? 'done\n' : ''
	for (let n = 1; text.length < chars; n += 1) text += `demo output line ${n}\n`
	return text.slice(0, chars)
}
const SUBAGENTS = [
	{ type: 'Explore', weight: 4, models: ['claude-haiku-5-5-20260901', 'claude-sonnet-5-5'] },
	{ type: 'general-purpose', weight: 3, models: ['claude-sonnet-5-5', 'claude-opus-5-5'] },
	{ type: 'Plan', weight: 1.5, models: ['claude-opus-5-5'] },
	{ type: 'code-reviewer', weight: 1.5, models: ['claude-opus-5-5', 'claude-fable-5-2'] },
]
const SKILLS = ['review', 'simplify', 'tdd', 'deploy-check']

const MODELS = [
	{ id: 'claude-opus-5-5', weight: 4, rate: 1 },
	{ id: 'claude-sonnet-5-5', weight: 4, rate: 0.6 },
	{ id: 'claude-fable-5-2', weight: 1, rate: 1.6 },
	{ id: 'claude-haiku-5-5-20260901', weight: 1, rate: 0.2 },
]
const EFFORTS = ['low', 'medium', 'high', 'xhigh']
const CODEX_MODELS = ['gpt-6.2-sol', 'gpt-5.5', 'gpt-5.3-codex']

// ---------- plan windows ----------

/** Fills as units arrive and empties at each reset. `resetOf` gives the close of the window a time falls in. */
class Meter {
	private used = 0
	private closes = 0
	private readonly limit: number
	private readonly resetOf: (at: number, closes: number) => number
	constructor(limit: number, resetOf: (at: number, closes: number) => number) {
		this.limit = limit
		this.resetOf = resetOf
	}
	add(at: number, units: number): { pct: number; resetsAtSec: number } {
		if (at >= this.closes) {
			this.used = 0
			this.closes = this.resetOf(at, this.closes)
		}
		this.used += units
		return { pct: Math.min(99, Math.round((this.used / this.limit) * 1000) / 10), resetsAtSec: Math.floor(this.closes / 1000) }
	}
}

const WINDOW_LIMITS: Readonly<Record<'max' | 'pro', { five: number; week: number }>> = {
	max: { five: 14, week: 190 },
	pro: { five: 9, week: 88 },
}

// ---------- the generator ----------

interface Session {
	readonly rng: Rng
	readonly cwd: string
	readonly branch: string
	readonly start: number
	readonly until: number
}

/** One request's usage, with the cache rebuilt when the prefix went cold, the model changed or the context was compacted. */
function usageOf(rng: Rng, state: { prompt: number; at: number; model: string; tier: '5m' | '1h'; cold: boolean }, at: number, model: string, out: number) {
	const idle = at - state.at
	const add = int(rng, 2000, 9000)
	const broke = state.prompt === 0 || state.cold || model !== state.model || idle > (state.tier === '1h' ? HOUR : 5 * MIN)
	const written = broke ? state.prompt + add : add
	const usage = {
		input_tokens: int(rng, 30, 300),
		cache_read_input_tokens: broke ? 0 : state.prompt,
		cache_creation_input_tokens: written,
		cache_creation: { ephemeral_5m_input_tokens: state.tier === '5m' ? written : 0, ephemeral_1h_input_tokens: state.tier === '1h' ? written : 0 },
		output_tokens: out,
	}
	state.prompt += add + out
	state.at = at
	state.model = model
	state.cold = false
	return usage
}

const unitsOf = (usage: ReturnType<typeof usageOf>, rate: number) =>
	((usage.input_tokens * 4 + usage.cache_read_input_tokens * 0.4 + usage.cache_creation_input_tokens * 5 + usage.output_tokens * 20) / 1e6) * rate

export interface DemoResult {
	/** The `~/.claude.json` that names the Claude plan, or null when the scenario has no Claude login. */
	readonly claudeJsonPath: string | null
}

/**
 * Writes the demo dataset under `dirs`, syncs it once (so the pull requests can be stored) and returns the account file.
 * `nowMs` is the end of the 30 days.
 */
export async function createDemoFixture(dirs: DemoDirs, plan: DemoPlan, nowMs: number = Date.now()): Promise<DemoResult> {
	const empty = plan === 'empty'
	const repos = empty ? [] : buildRepos()
	const home = join(dirs.root, 'home')
	// Every working directory sits under the synthetic home, so a screen that writes the home as `~` shows `~/code/acme/web`.
	// A path under `/orca/workspaces/<repo>/` names the repo and the worktree, as Orca lays them out.
	const paths = {
		main: (repo: Repo) => join(home, 'code', 'acme', repo.dir),
		tree: (repo: Repo, tree: Tree) => join(home, 'orca', 'workspaces', repo.dir, tree.name),
	}
	for (const repo of repos) {
		const main = paths.main(repo)
		mkdirSync(join(main, '.git'), { recursive: true })
		writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n')
		writeFileSync(join(main, '.git', 'config'), `[remote "origin"]\n\turl = git@github.com:${repo.key}.git\n`)
		for (const tree of repo.trees) {
			const gitDir = join(main, '.git', 'worktrees', tree.name)
			mkdirSync(gitDir, { recursive: true })
			writeFileSync(join(gitDir, 'commondir'), '../..\n')
			writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${tree.branch}\n`)
			mkdirSync(paths.tree(repo, tree), { recursive: true })
			writeFileSync(join(paths.tree(repo, tree), '.git'), `gitdir: ${gitDir}\n`)
		}
	}
	for (const folder of empty ? [] : FOLDERS) mkdirSync(join(home, folder.dir), { recursive: true })
	mkdirSync(join(dirs.orca, 'profiles', 'local-default'), { recursive: true })
	writeFileSync(
		join(dirs.orca, 'profiles', 'local-default', 'orca-data.json'),
		JSON.stringify({ repos: repos.map((repo) => ({ displayName: repo.dir, path: paths.main(repo) })) }),
	)

	const windowed = plan === 'max' || plan === 'pro'
	const limits = windowed ? WINDOW_LIMITS[plan] : null
	// Weekly windows close on Monday 09:00 local time.
	const weekClose = (at: number) => {
		const d = new Date(at)
		const ahead = ((8 - d.getDay()) % 7 || 7) % 7
		let close = new Date(d.getFullYear(), d.getMonth(), d.getDate() + ahead, 9).getTime()
		if (close <= at) close += 7 * DAY
		return close
	}
	const claudeFive = new Meter(limits?.five ?? 1, (at) => at + 5 * HOUR)
	const claudeWeek = new Meter(limits?.week ?? 1, (at) => weekClose(at))
	const codexFive = new Meter(2, (at) => at + 5 * HOUR)
	const codexWeek = new Meter(14, (at) => weekClose(at))
	const statusline: string[] = []
	let lastStatusline = 0

	let counter = 0
	const prs: FetchedPr[] = []
	const busyTrees = new Set<string>()

	interface Use { id: string; call: Call; ms: number; chars: number; input: Record<string, unknown>; subagent?: { start: number; end: number } }
	const drawUse = (rng: Rng, only?: readonly string[]): Use => {
		const call = weighted(rng, only === undefined ? CALLS : CALLS.filter((c) => only.includes(c.name)))
		const bash = call.name === 'Bash' ? weighted(rng, BASH) : null
		const [ms, chars] = bash === null ? [call.ms, call.chars] : [bash.ms, bash.chars]
		return { id: `toolu_demo_${counter++}`, call, ms: int(rng, ms[0], ms[1]), chars: int(rng, chars[0], chars[1]), input: bash === null ? call.input(rng) : { command: chained(rng, bash.cmd) } }
	}

	const claudeSession = (s: Session) => {
		const { rng } = s
		const id = `demo-${uuid(rng)}`
		const dir = join(dirs.claude, 'projects', `demo-${s.cwd.split('/').slice(-2).join('-')}`)
		mkdirSync(join(dir, id, 'subagents'), { recursive: true })
		const long = rng() < 0.2
		const turns = long ? int(rng, 14, 26) : int(rng, 3, 9)
		const state = { prompt: 18_000, at: s.start, model: '', tier: (rng() < 0.2 ? '1h' : '5m') as '5m' | '1h', cold: true }
		const effort = pick(rng, EFFORTS)
		let model = weighted(rng, MODELS)
		let at = s.start
		const lines: string[] = []
		const base = { sessionId: id, cwd: s.cwd, gitBranch: s.branch }
		const stamp = (ms: number) => new Date(ms).toISOString()
		const done = () => at >= s.until
		let truncated = false
		// Claude Code tags the requests after a Skill call with `attributionSkill`; the demo keeps it for a few steps.
		let activeSkill: string | null = null
		let skillLeft = 0
		for (let turn = 0; turn < turns && !truncated; turn += 1) {
			// The user thinks between turns; a long pause outlives the cache.
			at += rng() < 0.25 ? int(rng, 6, 50) * MIN : int(rng, 15, 240) * 1000
			if (done()) break
			lines.push(JSON.stringify({ ...base, type: 'user', timestamp: stamp(at), message: { role: 'user', content: `Demo prompt ${'x'.repeat(int(rng, 20, 600))}` } }))
			if (state.prompt > 190_000 || (long && turn === Math.floor(turns / 2))) {
				model = weighted(rng, MODELS)
				const post = 28_000
				lines.push(JSON.stringify({ ...base, type: 'system', subtype: 'compact_boundary', timestamp: stamp(at), compactMetadata: { trigger: 'auto', preTokens: state.prompt, postTokens: post } }))
				state.prompt = post
				state.cold = true
			}
			const calls = int(rng, 1, 12)
			for (let step = 0; step <= calls; step += 1) {
				at += int(rng, 1, 5) * 1000
				if (done()) {
					truncated = true
					break
				}
				const last = step === calls
				const attributed = skillLeft > 0 ? activeSkill : null
				skillLeft = Math.max(0, skillLeft - 1)
				const uses: Use[] = []
				for (let n = last ? 0 : int(rng, 1, 3); n > 0; n -= 1) uses.push(drawUse(rng))
				if (!last && rng() < 0.12) {
					const skill = pick(rng, SKILLS)
					activeSkill = skill
					skillLeft = 4
					uses.push({ id: `toolu_demo_${counter++}`, call: { name: 'Skill', weight: 0, ms: [200, 600], chars: [20, 40], input: () => ({ skill }) }, ms: int(rng, 200, 600), chars: 30, input: { skill } })
				}
				if (!last && rng() < 0.15) {
					const start = at
					const end = start + int(rng, 30, 700) * 1000
					uses.push({ id: `toolu_demo_${counter++}`, call: { name: 'Agent', weight: 0, ms: [0, 0], chars: [0, 0], input: () => ({}) }, ms: end - start, chars: int(rng, 600, 3500), input: { subagent_type: 'Explore', prompt: 'demo' }, subagent: { start, end } })
				}
				const out = last ? int(rng, 200, 1800) : int(rng, 60, 600)
				const usage = usageOf(rng, state, at, model.id, out)
				const units = unitsOf(usage, model.rate)
				if (windowed && limits !== null) {
					const five = claudeFive.add(at, units)
					const week = claudeWeek.add(at, units)
					if (at - lastStatusline >= 10 * MIN || last) {
						lastStatusline = at
						statusline.push(
							JSON.stringify({ at, session: id, model: model.id, rate_limits: { five_hour: { used_percentage: five.pct, resets_at: five.resetsAtSec }, seven_day: { used_percentage: week.pct, resets_at: week.resetsAtSec } } }),
						)
					}
				}
				const thinking = rng() < 0.4 ? [{ type: 'thinking', thinking: 'demo' }] : []
				lines.push(
					JSON.stringify({
						...base,
						type: 'assistant',
						timestamp: stamp(at),
						effort,
						...(attributed !== null ? { attributionSkill: attributed } : {}),
						...(rng() < 0.3 ? { perTurnEffort: pick(rng, EFFORTS) } : {}),
						...(thinking.length > 0 ? { thinkingDurationMs: int(rng, 800, 9000) } : {}),
						message: {
							id: `msg_demo_${counter++}`,
							type: 'message',
							role: 'assistant',
							model: model.id,
							stop_reason: last ? 'end_turn' : 'tool_use',
							content: [...thinking, ...(last ? [{ type: 'text', text: 'demo' }] : uses.map((u) => ({ type: 'tool_use', id: u.id, name: u.call.name, input: u.input })))],
							usage,
						},
					}),
				)
				if (uses.length === 0) continue
				const wait = Math.max(...uses.map((u) => u.ms))
				const sent = at
				for (const u of uses) {
					if (u.subagent === undefined) continue
					const subDir = join(dir, id, 'subagents')
					const kind = weighted(rng, SUBAGENTS)
					const subModelId = pick(rng, kind.models)
					const subModel = MODELS.find((m) => m.id === subModelId)!
					const subEffort = pick(rng, EFFORTS)
					const sub = { prompt: 0, at: u.subagent.start, model: '', tier: '5m' as const, cold: false }
					const span = u.subagent.end - u.subagent.start
					const steps = Math.max(2, Math.min(14, Math.round(span / 40_000) + int(rng, 0, 3)))
					const gap = span / (steps + 1)
					const subLines: string[] = []
					for (let n = 1; n <= steps; n += 1) {
						const t = Math.round(u.subagent.start + n * gap)
						const subUses: Use[] = []
						for (let k = n === steps ? 0 : int(rng, 1, 3); k > 0; k -= 1) subUses.push(drawUse(rng, ['Read', 'Grep', 'Bash', 'Glob']))
						const content = n === steps ? [{ type: 'text', text: 'demo' }] : subUses.map((c) => ({ type: 'tool_use', id: c.id, name: c.call.name, input: c.input }))
						subLines.push(
							JSON.stringify({ ...base, type: 'assistant', isSidechain: true, timestamp: stamp(t), effort: subEffort, message: { id: `msg_demo_${counter++}`, type: 'message', role: 'assistant', model: subModel.id, stop_reason: n === steps ? 'end_turn' : 'tool_use', content, usage: usageOf(rng, sub, t, subModel.id, int(rng, 100, 900)) } }),
						)
						for (const c of [...subUses].sort((x, y) => x.ms - y.ms)) {
							const block = { type: 'tool_result', tool_use_id: c.id, content: demoResult(c.chars, c.input) }
							subLines.push(JSON.stringify({ ...base, type: 'user', isSidechain: true, timestamp: stamp(t + Math.min(c.ms, gap * 0.8)), message: { role: 'user', content: [block] } }))
						}
					}
					writeFileSync(join(subDir, `agent-${counter}.jsonl`), `${subLines.join('\n')}\n`)
					writeFileSync(join(subDir, `agent-${counter}.meta.json`), JSON.stringify({ agentType: kind.type, toolUseId: u.id, description: 'demo' }))
				}
				at += wait
				// Each result is its own line, stamped when that call ends, so a quick Read beside a slow test run keeps its own duration.
				for (const u of [...uses].sort((a, b) => a.ms - b.ms)) {
					const block = { type: 'tool_result', tool_use_id: u.id, content: demoResult(u.chars, u.input), ...(u.call.name === 'Bash' && rng() < 0.08 ? { is_error: true } : {}) }
					lines.push(JSON.stringify({ ...base, type: 'user', timestamp: stamp(sent + u.ms), message: { role: 'user', content: [block] } }))
				}
				for (const u of uses) {
					if (u.call.name !== 'Skill') continue
					lines.push(JSON.stringify({ ...base, type: 'user', isMeta: true, sourceToolUseID: u.id, timestamp: stamp(at), message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: /demo/skills/${String(u.input.skill)}\n${'x'.repeat(int(rng, 1500, 9000))}` }] } }))
				}
			}
		}
		writeFileSync(join(dir, `${id}.jsonl`), `${lines.join('\n')}\n`)
		return at
	}

	const codexSession = (s: Session) => {
		const { rng } = s
		const id = uuid(rng)
		const b = new RolloutBuilder(id, s.start)
		const model = pick(rng, CODEX_MODELS)
		const effort = pick(rng, EFFORTS)
		const parent = rng() < 0.2 ? uuid(rng) : null
		b.meta(0, { cwd: s.cwd, git: { branch: s.branch }, originator: 'codex_cli', source: parent === null ? 'cli' : { subagent: { thread_spawn: { parent_thread_id: parent } } }, ...(parent === null ? {} : { thread_source: 'subagent', parent_thread_id: parent }) })
		let sec = 0
		let context = 12_000
		const turns = int(rng, 3, 9)
		for (let turn = 0; turn < turns; turn += 1) {
			sec += int(rng, 15, 300)
			if (s.start + sec * 1000 >= s.until) break
			b.raw('event_msg', { type: 'task_started', turn_attribution: { turn_trigger: 'composer' } }, sec)
			b.raw('turn_context', { model, cwd: s.cwd, effort }, sec)
			b.userMessage(sec, `Demo prompt ${'x'.repeat(int(rng, 20, 400))}`)
			for (let n = int(rng, 1, 4); n > 0; n -= 1) {
				const call = weighted(rng, BASH)
				const callId = `call_demo_${counter++}`
				sec += 2
				b.call(sec, callId, 'exec_command', { cmd: chained(rng, call.cmd) })
				sec += Math.max(1, Math.round(int(rng, call.ms[0], call.ms[1]) / 1000))
				b.callOutput(sec, callId, 'x'.repeat(int(rng, call.chars[0], call.chars[1])))
				sec += 2
				const fresh = int(rng, 1500, 9000)
				context += fresh
				const usage = { input: context, cached: context - fresh, output: int(rng, 100, 1500), reasoning: int(rng, 0, 800) }
				const at = s.start + sec * 1000
				const units = ((fresh * 3 + usage.cached * 0.3 + usage.output * 12) / 1e6) * 0.8
				const five = codexFive.add(at, units)
				const week = codexWeek.add(at, units)
				b.request(sec, usage, plan === 'payg' ? undefined : { fivePct: five.pct, weekPct: week.pct, resetsAtSec: five.resetsAtSec, planType: 'pro' })
			}
			if (rng() < 0.05) {
				b.raw('compacted', {}, sec)
				context = 12_000
			}
			sec += 3
			b.complete(sec)
		}
		const when = new Date(s.start)
		const day = join(dirs.codex, '.codex', 'sessions', String(when.getFullYear()), String(when.getMonth() + 1).padStart(2, '0'), String(when.getDate()).padStart(2, '0'))
		mkdirSync(day, { recursive: true })
		writeFileSync(join(day, `rollout-${when.toISOString().slice(0, 19).replaceAll(':', '-')}-${id}.jsonl`), b.text())
		return s.start + sec * 1000
	}

	for (let ago = DAYS - 1; ago >= 0; ago -= 1) {
		const midnight = localMidnight(nowMs, ago)
		const rng = seeded(`day:${dayKey(midnight)}`)
		const weekday = new Date(midnight).getDay() % 6 !== 0
		const sessions = empty ? 0 : weekday ? int(rng, 4, 7) : int(rng, 1, 2)
		// Sessions run one after another, so the plan windows fill in time order.
		let cursor = midnight + int(rng, 8, 10) * HOUR + int(rng, 0, 59) * MIN
		for (let n = 0; n < sessions; n += 1) {
			if (cursor > nowMs - 20 * MIN || cursor > midnight + 23 * HOUR) break
			const where = weighted(rng, [...repos.map((repo) => ({ weight: repo.weight, repo })), ...FOLDERS.map((folder) => ({ weight: folder.weight, folder }))])
			let cwd: string
			let branch = 'main'
			if ('repo' in where) {
				const active = where.repo.trees.filter((tree) => ago <= tree.from && ago >= tree.to)
				const tree = active.length === 0 ? null : pick(rng, active)
				cwd = tree === null ? paths.main(where.repo) : paths.tree(where.repo, tree)
				if (tree !== null) {
					branch = tree.branch
					busyTrees.add(`${where.repo.dir}/${tree.name}`)
				}
			} else {
				cwd = join(home, where.folder.dir)
			}
			const session: Session = { rng: seeded(`session:${dayKey(midnight)}:${n}`), cwd, branch, start: cursor, until: Math.min(nowMs - 2 * MIN, midnight + DAY) }
			const end = session.rng() < 0.28 || plan === 'codex-only' ? codexSession(session) : claudeSession(session)
			cursor = end + int(rng, 10, 90) * MIN
		}
	}

	// A headless bot run (#247): each turn's prompt is a meta record, and the answer comes with no tool call.
	if (!empty && plan !== 'codex-only') {
		const midnight = localMidnight(nowMs, 1)
		const rng = seeded(`bot:${dayKey(midnight)}`)
		const id = `demo-${uuid(rng)}`
		const cwd = join(home, 'scratch')
		const dir = join(dirs.claude, 'projects', 'demo-bot-scratch')
		mkdirSync(dir, { recursive: true })
		const base = { sessionId: id, cwd, gitBranch: 'main', entrypoint: 'sdk-cli' }
		const state = { prompt: 6_000, at: midnight, model: '', tier: '5m' as const, cold: true }
		const model = MODELS[0]!
		const lines: string[] = []
		let at = midnight + 3 * HOUR
		for (let turn = 0; turn < 6; turn += 1) {
			lines.push(JSON.stringify({ ...base, type: 'user', isMeta: true, timestamp: new Date(at).toISOString(), message: { role: 'user', content: `Bot prompt ${'x'.repeat(int(rng, 200, 900))}` } }))
			at += int(rng, 20, 70) * 1000
			const usage = usageOf(rng, state, at, model.id, int(rng, 300, 1500))
			lines.push(
				JSON.stringify({
					...base,
					type: 'assistant',
					timestamp: new Date(at).toISOString(),
					message: { id: `msg_demo_bot_${turn}`, type: 'message', role: 'assistant', model: model.id, stop_reason: 'end_turn', content: [{ type: 'text', text: 'demo' }], usage },
				}),
			)
			at += 20 * MIN
		}
		writeFileSync(join(dir, `${id}.jsonl`), `${lines.join('\n')}\n`)
	}

	for (const repo of repos) {
		let number = 100
		for (const tree of repo.trees) {
			if (!busyTrees.has(`${repo.dir}/${tree.name}`)) continue
			number += 1
			const rng = seeded(`pr:${repo.dir}:${tree.name}`)
			const created = localMidnight(nowMs, tree.from) + 10 * HOUR
			const finished = tree.to >= 1
			const merged = finished && rng() < 0.8
			const closedAt = finished ? localMidnight(nowMs, tree.to) + 17 * HOUR : null
			const pushes = int(rng, 2, 4)
			const pr: PullRequest = {
				repo: repo.key,
				number,
				branch: tree.branch,
				baseBranch: 'main',
				state: !finished ? 'open' : merged ? 'merged' : 'closed',
				createdAt: created,
				mergedAt: merged ? closedAt : null,
				closedAt,
				additions: int(rng, 40, 900),
				deletions: int(rng, 5, 400),
				changedFiles: int(rng, 2, 30),
				commits: Array.from({ length: pushes }, (_, i) => {
					const at = created + i * int(rng, 40, 400) * MIN
					return { sha: hex(rng, 12), authoredAt: at - 3 * MIN, committedAt: at - 2 * MIN, pushedAt: at, pushedSource: 'check_suite' as const }
				}),
				checks: [
					{ name: 'ci', headSha: 'demo', startedAt: created + MIN, completedAt: created + 9 * MIN, conclusion: 'success', isReviewBot: false, app: 'github-actions', result: null, rateLimitWaitSec: null },
					{ name: 'review', headSha: 'demo', startedAt: created + 2 * MIN, completedAt: created + 12 * MIN, conclusion: 'success', isReviewBot: true, app: 'review-bot', result: 'finished', rateLimitWaitSec: null },
				],
				reviews: [{ author: 'review-bot', isBot: true, state: 'COMMENTED', submittedAt: created + 12 * MIN, commitSha: 'demo', inlineComments: int(rng, 0, 6) }],
				comments: [{ author: 'review-bot', isBot: true, at: created + 11 * MIN, editedAt: null, kind: 'review_summary', chars: int(rng, 400, 3000), rateLimitWaitSec: null, reason: null }],
				reviewThreads: { total: 4, resolved: finished ? 4 : 2 },
				forcePushes: [],
				incompleteChecks: false,
			}
			prs.push({ pr, updatedAt: closedAt ?? nowMs, observedAt: nowMs })
		}
	}

	// A first sync builds the cache; the pull requests are stored in it, and a rebuild keeps them.
	writeFileSync(join(dirs.ledger, 'config.json'), JSON.stringify(plan === 'enterprise-usd' ? { budget: { monthlyUsd: 450 } } : plan === 'team' ? { budget: { monthlyUsd: 150 } } : {}))
	if (statusline.length > 0) writeFileSync(join(dirs.ledger, 'statusline.jsonl'), `${statusline.join('\n')}\n`)
	await syncAll({ ledgerHome: dirs.ledger, claudeDir: dirs.claude, orcaDir: dirs.orca })
	const store = new CacheStore({ ledgerHome: dirs.ledger })
	try {
		await store.withWriteLock((writer) => writer.upsertPullRequests(prs))
	} finally {
		store.close()
	}

	if (plan === 'payg' || plan === 'codex-only' || empty) return { claudeJsonPath: null }
	const claudeJsonPath = join(dirs.root, 'claude.json')
	const account = plan === 'max' ? ['claude_max', 'default_claude_max_20x'] : plan === 'pro' ? ['claude_pro', 'default_claude_pro'] : plan === 'team' ? ['claude_team', 'default_raven'] : ['claude_enterprise', 'default_claude_enterprise']
	writeFileSync(claudeJsonPath, JSON.stringify({ oauthAccount: { accountUuid: 'demo-account', organizationType: account[0], organizationRateLimitTier: account[1], ...(plan === 'team' ? { seatTier: 'premium' } : {}) } }))
	return { claudeJsonPath }
}
