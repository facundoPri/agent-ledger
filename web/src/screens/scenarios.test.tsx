// Every screen on the demo dataset of each first-run scenario (`LEDGER_PLAN`), server-rendered: what a reader with no
// data, with Codex only, paying per token, on Pro, on a Team seat or on Max sees. The worker computes the snapshot from
// the synthetic transcripts of `test/fixtures/demo.ts`; no data is written by hand here.
import { renderToString } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import type { CorePart, SnapshotPart } from '../../../src/engine/snapshot.ts'
import type { PlanData } from '../../../src/plan-cli.ts'
import { startBridge } from '../../dev/bridge'
import { isoDay, parseFilters } from '@/shell/filters'
import { parseHash } from '@/shell/route'
import { Shell } from '@/shell/shell'
import { shellSnapshotFromCore } from '@/shell/snapshot'

interface Loaded {
	readonly core: CorePart
	readonly parts: Readonly<Record<string, SnapshotPart>>
	readonly plan: { readonly plan: PlanData; readonly timeZone: string }
	readonly prices: Record<string, unknown>
}

// The hooks that ask the worker are answered from the scenario's own answers, because a server render runs no effects.
const held = vi.hoisted(() => ({ current: null as null | { parts: Record<string, unknown>; plan: unknown; prices: Record<string, unknown> } }))
vi.mock('@/orca', () => ({ host: { request: async () => ({}), on: () => ({ dispose() {} }) } }))
vi.mock('@/shell/use-snapshot-part', () => ({ useSnapshotPart: (name: string) => ({ kind: 'ready', part: held.current!.parts[name] }) }))
vi.mock('@/shell/use-sessions-part', () => ({ useSessionsPart: () => ({ kind: 'ready', part: held.current!.parts.sessions }) }))
vi.mock('./plan/use-plan', () => ({ usePlan: () => ({ kind: 'ready', ...(held.current!.plan as object), errorName: null }) }))
vi.mock('./settings/use-prices', () => ({
	usePrices: () => ({ state: { kind: 'ready', ...held.current!.prices, savedAt: null }, save: async () => ({ ok: true }), reset: async () => ({ ok: true }) }),
}))

const SCENARIOS = ['empty', 'codex-only', 'payg', 'pro', 'team', 'max'] as const
const SCREENS = ['#plan', '#models', '#sessions', '#tools', '#repos', '#settings'] as const
const loaded = new Map<string, Loaded>()
const envBefore = { ...process.env }

async function load(scenario: string): Promise<Loaded> {
	process.env.LEDGER_PLAN = scenario
	const bridge = await startBridge('demo')
	const ask = async <T extends { status?: string }>(name: string, input: unknown, ready: (answer: T) => boolean): Promise<T> => {
		for (let n = 0; n < 300; n += 1) {
			const answer = (await bridge.request(name, input)) as T
			if (answer.status !== 'syncing' && ready(answer)) return answer
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		throw new Error(`${name} never answered`)
	}
	const parts: Record<string, SnapshotPart> = {}
	for (const name of ['core', 'hourly', 'tools', 'skills', 'repos', 'sessions']) {
		parts[name] = (await ask<{ status?: string; part: SnapshotPart | null }>('snapshot', { part: name, version: null }, (a) => a.part !== null)).part!
	}
	const plan = await ask<{ status?: string; plan: PlanData | null; timeZone: string }>('plan', {}, (a) => a.plan !== null)
	const prices = (await bridge.request('prices', {})) as Record<string, unknown>
	return { core: parts.core as CorePart, parts, plan: { plan: plan.plan!, timeZone: plan.timeZone }, prices }
}

beforeAll(async () => {
	for (const scenario of SCENARIOS) loaded.set(scenario, await load(scenario))
}, 600_000)
afterAll(() => {
	if (envBefore.LEDGER_PLAN === undefined) delete process.env.LEDGER_PLAN
})

const today = isoDay(new Date())
/** The screen as its reader reads it: the main area only, in plain text. */
function screen(scenario: string, hash: string): string {
	const l = loaded.get(scenario)!
	held.current = { parts: l.parts, plan: l.plan, prices: l.prices }
	const html = renderToString(<Shell route={parseHash(hash)} filters={parseFilters(null)} today={today} snapshot={shellSnapshotFromCore(l.core)} core={l.core} onFilters={() => undefined} />)
	const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'))
	return main.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')
}

describe('first-run scenarios', () => {
	for (const scenario of SCENARIOS) {
		test(`${scenario}: no screen shows NaN, undefined or an empty area`, () => {
			for (const hash of SCREENS) {
				const text = screen(scenario, hash)
				expect(text, `${scenario} ${hash}`).not.toMatch(/NaN|Infinity|undefined|\bnull\b/)
				expect(text.trim().length, `${scenario} ${hash} is blank`).toBeGreaterThan(8)
			}
		})
	}

	test('empty: every screen says there is nothing yet and what to do, not that a filter is empty', () => {
		for (const hash of ['#plan', '#models', '#sessions', '#tools', '#repos']) {
			const text = screen('empty', hash)
			expect(text, hash).toContain('No sessions yet. Run an agent, then come back.')
			expect(text, hash).not.toMatch(/in this filter|\$0/)
		}
	})

	test('codex-only: Plan has one Codex row and names no Claude hint or Claude model', () => {
		const plan = screen('codex-only', '#plan')
		expect(plan).toContain('Codex Pro')
		expect(plan).not.toMatch(/Claude|statusline|claude-usage-api/)
		expect(screen('codex-only', '#models')).not.toMatch(/opus|sonnet|fable|haiku/)
		for (const hash of ['#models', '#sessions', '#tools']) expect(screen('codex-only', hash)).toMatch(/\$\d/)
	})

	test('payg: each harness is a pay-per-token row with the month spend and no window', () => {
		const plan = screen('payg', '#plan')
		expect(plan).toMatch(/Claude pay per token This month \$\d/)
		expect(plan).toMatch(/Codex pay per token This month \$\d/)
		expect(plan).not.toMatch(/5 h \d|Week \d/)
	})

	test('pro: Claude Pro reads a 5 h and a weekly window', () => {
		expect(screen('pro', '#plan')).toMatch(/Claude Pro .*5 h .*Week /)
	})

	test('team: the Team seat is one monthly row against its cap', () => {
		const plan = screen('team', '#plan')
		expect(plan).toMatch(/Claude Team Premium resets .* Period .*\$\d+ of \$150/)
		expect(plan).not.toMatch(/Claude Team Premium[^$]*5 h/)
	})

	test('max: the full ledger still shows both harnesses and the repos', () => {
		// Rows go by how committed each window is, which moves with the clock, so only presence is checked.
		const plan = screen('max', '#plan')
		expect(plan).toContain('Claude Max 20x')
		expect(plan).toContain('Codex Pro')
		// The demo's 30 days end today, so which repo leads changes with the date.
		expect(screen('max', '#repos')).toMatch(/Spend by repo \$[\d,.]+ 1 (api|web|infra) /)
	})
})
