import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
	claudeWindowsSource,
	mergeClaudeSamples,
	parseStatuslineLine,
	readStatuslineDoctor,
	readStatuslineLines,
	statuslineDiagnosticsFile,
	statuslineFile,
	statuslineSamples,
	withStatuslineDoctor,
	type StatuslineLine,
} from '../src/adapters/claude-statusline.ts'
import { detectSubscriptions, NO_SUBSCRIPTION_SOURCES, readSubscriptionSources } from '../src/adapters/subscriptions.ts'
import type { WindowSample } from '../src/domain.ts'
import { parseArgs } from '../src/cli.ts'
import {
	formatInstallResult,
	installStatusline,
	recordCommandFor,
	StatuslineInstallError,
	shellQuote,
	uninstallStatusline,
	unwrapStatusLineCommand,
	wrapStatusLineCommand,
} from '../src/statusline-install.ts'
import { DIAGNOSTICS_LIMIT_BYTES, HEARTBEAT_MS, parseRecordInput, recordStatusline, runStatuslineRecord, trimStatusline } from '../src/statusline-record.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const NOW = Date.UTC(2026, 10, 28, 12, 0)
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

function withTempDir<T>(run: (root: string) => T | Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), 'agent-ledger-statusline-'))
	return Promise.resolve(run(root)).finally(() => rmSync(root, { recursive: true, force: true }))
}

/** What Claude Code hands the statusline: the private fields (cwd, transcript path, prompt id) must never reach the file. */
function statuslineDocument(rateLimits: unknown = { five_hour: { used_percentage: 23.5, resets_at: (NOW + 3 * 60 * MINUTE) / 1000 }, seven_day: { used_percentage: 41.2, resets_at: (NOW + 2 * DAY) / 1000 } }): string {
	return JSON.stringify({
		cwd: '/private/work/secret-project',
		session_id: 'sess-0001',
		transcript_path: '/private/home/.claude/projects/secret/sess-0001.jsonl',
		prompt_id: 'prompt-secret',
		model: { id: 'claude-opus-5-5', display_name: 'Opus' },
		workspace: { current_dir: '/private/work/secret-project', repo: { owner: 'someone', name: 'secret-repo' } },
		cost: { total_cost_usd: 1.5 },
		rate_limits: rateLimits,
	})
}

function buildRecordLine(stdin: string, nowMs: number): StatuslineLine | null {
	const input = parseRecordInput(stdin, nowMs)
	return input.kind === 'reading' ? input.line : null
}

function diagnostics(home: string): Record<string, unknown>[] {
	const path = statuslineDiagnosticsFile(home)
	return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map((row) => JSON.parse(row) as Record<string, unknown>) : []
}

function lineAt(at: number, five: number, seven = 40, resetBase = at): StatuslineLine {
	return {
		at,
		session: 'sess-0001',
		model: 'claude-opus-5-5',
		rate_limits: {
			five_hour: { used_percentage: five, resets_at: (resetBase + 3 * 60 * MINUTE) / 1000 },
			seven_day: { used_percentage: seven, resets_at: (resetBase + 2 * DAY) / 1000 },
		},
	}
}

function writeLines(home: string, lines: readonly StatuslineLine[]): void {
	mkdirSync(home, { recursive: true })
	writeFileSync(statuslineFile(home), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
}

// ---------- recording ----------

test('a record keeps the time, session id, model and rate_limits, and nothing else from the statusline document', () => {
	const line = buildRecordLine(statuslineDocument(), NOW)!
	assert.deepEqual(Object.keys(line).sort(), ['at', 'model', 'rate_limits', 'session'])
	assert.equal(line.session, 'sess-0001')
	assert.equal(line.model, 'claude-opus-5-5')
	assert.equal(line.rate_limits.five_hour?.used_percentage, 23.5)
	const text = JSON.stringify(line)
	for (const secret of ['secret-project', 'secret-repo', 'transcript', 'prompt', '/private', 'Opus']) assert.ok(!text.includes(secret), `${secret} never reaches the file`)
})

test('a document with no readable window records nothing', () => {
	assert.equal(buildRecordLine('{"session_id":"s"}', NOW), null)
	assert.equal(buildRecordLine('not json', NOW), null)
	assert.equal(buildRecordLine('[1]', NOW), null)
	assert.equal(buildRecordLine(statuslineDocument({ five_hour: { used_percentage: 'a lot', resets_at: 1 } }), NOW), null)
	assert.equal(buildRecordLine(statuslineDocument({ five_hour: { used_percentage: 140, resets_at: 1738425600 } }), NOW), null)
})

test('the document Claude Code 2.1.322 hands the statusline records both windows', () => {
	// Shape captured from a real interactive session: rate_limits.five_hour and seven_day, percent 0 to 100, reset in epoch seconds.
	const doc = { session_id: 'sess-0002', version: '2.1.322', model: { id: 'claude-haiku-5-5', display_name: 'Haiku 5.5' }, context_window: { used_percentage: 3 }, rate_limits: { five_hour: { used_percentage: 9, resets_at: 1795896000 }, seven_day: { used_percentage: 96, resets_at: 1796022000 } } }
	const line = buildRecordLine(JSON.stringify(doc), NOW)!
	assert.deepEqual(line.rate_limits, { five_hour: { used_percentage: 9, resets_at: 1795896000 }, seven_day: { used_percentage: 96, resets_at: 1796022000 } })
})

test('a document with no reading says why, with the shape of what it got and no value from it', () => {
	assert.deepEqual(parseRecordInput('', NOW), { kind: 'no_reading', reason: 'empty', shape: null })
	assert.deepEqual(parseRecordInput('{{', NOW), { kind: 'no_reading', reason: 'not_json', shape: null })
	assert.deepEqual(parseRecordInput('[1]', NOW), { kind: 'no_reading', reason: 'not_object', shape: null })
	const first = parseRecordInput(JSON.stringify({ session_id: 'sess-0001', cwd: '/private/work', model: { id: 'claude-opus-5-5' } }), NOW)
	assert.deepEqual(first, { kind: 'no_reading', reason: 'no_rate_limits', shape: { session_id: 'string', cwd: 'string', model: 'object' } })
	const noReset = parseRecordInput(statuslineDocument({ five_hour: { used_percentage: 40 } }), NOW)
	assert.deepEqual(noReset, { kind: 'no_reading', reason: 'unreadable_rate_limits', shape: { five_hour: { used_percentage: 'number' } } })
})

test('a statusline run that stores nothing leaves one diagnostic line, which doctor reports', async () => {
	await withTempDir(async (root) => {
		const home = join(root, 'ledger')
		assert.equal(await runStatuslineRecord({ ledgerHome: home, nowMs: NOW }, async () => statuslineDocument({ five_hour: { used_percentage: 40 } })), 0)
		assert.deepEqual(diagnostics(home), [{ at: NOW, reason: 'unreadable_rate_limits', shape: { five_hour: { used_percentage: 'number' } } }])
		assert.equal(statSync(statuslineDiagnosticsFile(home)).mode & 0o777, 0o600)
		assert.ok(!existsSync(statuslineFile(home)), 'no reading, no statusline line')
		const doctor = withStatuslineDoctor('status: ok', 'text', readStatuslineDoctor(home, NOW))
		assert.equal(doctor, `status: ok\nstatusline: no readings last_skip=${new Date(NOW).toISOString()} reason=unreadable_rate_limits (see statusline-diagnostics.jsonl in the ledger home)`)
		await runStatuslineRecord({ ledgerHome: home, nowMs: NOW + MINUTE }, async () => statuslineDocument())
		assert.equal(diagnostics(home).length, 1, 'a reading writes no diagnostic')
		assert.equal(readStatuslineLines(home).length, 1)
		assert.doesNotMatch(withStatuslineDoctor('status: ok', 'text', readStatuslineDoctor(home, NOW + MINUTE)), /last_skip/, 'a skip before the last reading is routine')
		appendFileSync(statuslineDiagnosticsFile(home), '{"at":1,"reas')
		await runStatuslineRecord({ ledgerHome: home, nowMs: NOW + 2 * MINUTE }, async () => '{}')
		const rows = readFileSync(statuslineDiagnosticsFile(home), 'utf8').trim().split('\n')
		assert.deepEqual([rows.length, rows[1], JSON.parse(rows[2]!).reason], [3, '{"at":1,"reas', 'no_rate_limits'], 'a torn last line gets a newline before the next diagnostic')
	})
})

test('the diagnostics file moves to .1 past its size limit', async () => {
	await withTempDir(async (root) => {
		const home = join(root, 'ledger')
		mkdirSync(home, { recursive: true })
		writeFileSync(statuslineDiagnosticsFile(home), 'x'.repeat(DIAGNOSTICS_LIMIT_BYTES + 1))
		await runStatuslineRecord({ ledgerHome: home, nowMs: NOW }, async () => '')
		assert.deepEqual(diagnostics(home), [{ at: NOW, reason: 'empty' }])
		assert.equal(statSync(`${statuslineDiagnosticsFile(home)}.1`).size, DIAGNOSTICS_LIMIT_BYTES + 1)
	})
})

test('one window absent still records the other', () => {
	const line = buildRecordLine(statuslineDocument({ seven_day: { used_percentage: 12, resets_at: 1738857600 } }), NOW)!
	assert.equal(line.rate_limits.five_hour, undefined)
	assert.equal(line.rate_limits.seven_day?.used_percentage, 12)
})

test('a session id or model that is not a plain identifier is dropped, not stored', () => {
	const doc = JSON.parse(statuslineDocument()) as Record<string, unknown>
	doc.session_id = '/Users/someone/private/path'
	doc.model = { id: 'has spaces and a prompt: write me a poem' }
	const line = buildRecordLine(JSON.stringify(doc), NOW)!
	assert.deepEqual([line.session, line.model], [null, null])
})

test('record appends a 0600 file in a 0700 directory, skips an unchanged reading, and records again on a change or after the heartbeat', async () => {
	await withTempDir(async (root) => {
		const home = join(root, 'ledger')
		assert.equal(await recordStatusline(statuslineDocument(), { ledgerHome: home, nowMs: NOW }), 'recorded')
		const path = statuslineFile(home)
		assert.equal(statSync(path).mode & 0o777, 0o600)
		assert.equal(statSync(home).mode & 0o777, 0o700)
		assert.equal(await recordStatusline(statuslineDocument(), { ledgerHome: home, nowMs: NOW + MINUTE }), 'unchanged')
		assert.equal(readStatuslineLines(home).length, 1)
		const changed = statuslineDocument({ five_hour: { used_percentage: 24, resets_at: (NOW + 3 * 60 * MINUTE) / 1000 } })
		assert.equal(await recordStatusline(changed, { ledgerHome: home, nowMs: NOW + MINUTE }), 'recorded')
		assert.equal(await recordStatusline(changed, { ledgerHome: home, nowMs: NOW + MINUTE + HEARTBEAT_MS }), 'recorded')
		assert.equal(readStatuslineLines(home).length, 3)
		assert.deepEqual(await recordStatusline('{}', { ledgerHome: home, nowMs: NOW }), { kind: 'no_reading', reason: 'no_rate_limits', shape: {} })
		assert.equal(readdirSync(home).filter((name) => name.endsWith('.lock')).length, 0, 'the lock is released')
	})
})

test('a torn last line gets a newline before the next record, so no reading is lost or merged', async () => {
	await withTempDir(async (root) => {
		const home = join(root, 'ledger')
		writeLines(home, [lineAt(NOW - 10 * MINUTE, 10)])
		appendFileSync(statuslineFile(home), '{"at":1,"rate_li')
		assert.equal(await recordStatusline(statuslineDocument(), { ledgerHome: home, nowMs: NOW }), 'recorded')
		assert.deepEqual(readStatuslineLines(home).map((line) => line.at), [NOW - 10 * MINUTE, NOW])
	})
})

test('many records at once keep every distinct reading and every line whole', async () => {
	await withTempDir(async (root) => {
		const home = join(root, 'ledger')
		const results = await Promise.all(
			Array.from({ length: 12 }, (_, i) =>
				recordStatusline(statuslineDocument({ five_hour: { used_percentage: 5, resets_at: (NOW + (3 * 60 + i) * MINUTE) / 1000 } }), { ledgerHome: home, nowMs: NOW + i }),
			),
		)
		assert.equal(results.filter((result) => result === 'recorded').length, 12)
		const rows = readFileSync(statuslineFile(home), 'utf8').trim().split('\n')
		assert.equal(rows.length, 12)
		assert.ok(rows.every((row) => parseStatuslineLine(row) !== null))
	})
})

test('the record command exits 0 on garbage, on empty input, on a failing stdin and on an unwritable home', async () => {
	await withTempDir(async (root) => {
		writeFileSync(join(root, 'a-file'), 'x')
		for (const input of ['', 'garbage', statuslineDocument()]) {
			// A ledger home under a regular file cannot be created.
			assert.equal(await runStatuslineRecord({ ledgerHome: join(root, 'a-file', 'home') }, async () => input), 0)
		}
		assert.equal(
			await runStatuslineRecord({ ledgerHome: join(root, 'ok') }, async () => {
				throw new Error('stdin failed')
			}),
			0,
		)
		assert.ok(!existsSync(statuslineFile(join(root, 'ok'))), 'a failed read records no reading')
		assert.deepEqual(diagnostics(join(root, 'ok')), [{ at: diagnostics(join(root, 'ok'))[0]!.at, reason: 'error', message: 'Error' }])
	})
})

test('the real command, run as a process, reads stdin, writes the file and prints nothing', async () => {
	await withTempDir((root) => {
		const home = join(root, 'ledger')
		const run = (input: string) =>
			spawnSync(process.execPath, [CLI, 'statusline', 'record'], { input, env: { ...process.env, AGENT_LEDGER_HOME: home }, encoding: 'utf8' })
		const good = run(statuslineDocument({ five_hour: { used_percentage: 9, resets_at: Math.floor(Date.now() / 1000) + 3600 } }))
		assert.deepEqual([good.status, good.stdout, good.stderr], [0, '', ''])
		assert.equal(readStatuslineLines(home).length, 1)
		const bad = run('{{{')
		assert.deepEqual([bad.status, bad.stdout, bad.stderr], [0, '', ''])
		assert.equal(readStatuslineLines(home).length, 1)
	})
})

// ---------- trimming ----------

test('trim drops lines older than 30 days and torn lines, keeps the rest, and leaves a file with nothing to drop alone', async () => {
	await withTempDir(async (root) => {
		const home = join(root, 'ledger')
		writeLines(home, [lineAt(NOW - 31 * DAY, 5), lineAt(NOW - 29 * DAY, 6), lineAt(NOW - DAY, 7)])
		appendFileSync(statuslineFile(home), 'torn')
		assert.equal(await trimStatusline({ ledgerHome: home, nowMs: NOW }), 2)
		assert.deepEqual(readStatuslineLines(home).map((line) => line.rate_limits.five_hour?.used_percentage), [6, 7])
		assert.equal(statSync(statuslineFile(home)).mode & 0o777, 0o600)
		const before = statSync(statuslineFile(home)).mtimeMs
		assert.equal(await trimStatusline({ ledgerHome: home, nowMs: NOW }), 0)
		assert.equal(statSync(statuslineFile(home)).mtimeMs, before)
		assert.equal(await trimStatusline({ ledgerHome: join(root, 'none'), nowMs: NOW }), 0)
		assert.deepEqual(readdirSync(home).sort(), ['statusline.jsonl'])
	})
})

test('a trim that removes every line leaves an empty file, which the next record appends to', async () => {
	await withTempDir(async (root) => {
		const home = join(root, 'ledger')
		writeLines(home, [lineAt(NOW - 40 * DAY, 5)])
		assert.equal(await trimStatusline({ ledgerHome: home, nowMs: NOW }), 1)
		assert.equal(readFileSync(statuslineFile(home), 'utf8'), '')
		assert.equal(await recordStatusline(statuslineDocument(), { ledgerHome: home, nowMs: NOW }), 'recorded')
		assert.equal(readStatuslineLines(home).length, 1)
	})
})

// ---------- samples ----------

test('samples are one per distinct reading, stamped with the last time it was seen, on the given account', () => {
	const lines = [[40, 10], [30, 10], [20, 10], [10, 12]].map(([ago, used]) => lineAt(NOW - ago! * MINUTE, used!, 40, NOW - 40 * MINUTE))
	const samples = statuslineSamples(lines, 'acct', NOW)
	const five = samples.filter((sample) => sample.windowMinutes === 300)
	assert.deepEqual(five.map((sample) => [sample.usedPercent, sample.at]), [
		[10, NOW - 20 * MINUTE],
		[12, NOW - 10 * MINUTE],
	])
	assert.ok(samples.every((sample) => sample.source === 'statusline' && sample.provider === 'claude' && sample.account === 'acct'))
	assert.equal(samples.filter((sample) => sample.windowMinutes === 10080).length, 1, 'the weekly reading never changed, so it is one sample')
})

test('a reading older than 30 days, or of a window that had already reset, is not a sample', () => {
	const old = lineAt(NOW - 31 * DAY, 5)
	const reset: StatuslineLine = { ...lineAt(NOW - MINUTE, 5), rate_limits: { five_hour: { used_percentage: 5, resets_at: (NOW - 10 * MINUTE) / 1000 } } }
	assert.deepEqual(statuslineSamples([old, reset], 'a', NOW), [])
})

// ---------- source order ----------

const namesOf = ({ fiveHour, weekly }: ReturnType<typeof claudeWindowsSource>) => ({ fiveHour, weekly })

test('per window the freshest reading wins whatever its source, and with none the window is estimated', () => {
	const cache = (windowMinutes: 300 | 10080, at: number): WindowSample => ({ provider: 'claude', account: 'a', windowMinutes, at, usedPercent: 3, resetsAt: NOW + DAY, source: 'claude_json' })
	const statusline = statuslineSamples([lineAt(NOW - 5 * MINUTE, 20)], 'a', NOW)
	const both = mergeClaudeSamples(statusline, [cache(300, NOW - 6 * 60 * MINUTE), cache(10080, NOW - MINUTE)])
	assert.deepEqual(namesOf(claudeWindowsSource(both, NOW)), { fiveHour: 'statusline', weekly: 'claude_json' }, 'a cached weekly reading newer than the statusline one wins that window')
	assert.deepEqual(namesOf(claudeWindowsSource(mergeClaudeSamples([], [cache(300, NOW - MINUTE)]), NOW)), { fiveHour: 'claude_json', weekly: 'estimated' })
	assert.deepEqual(namesOf(claudeWindowsSource(mergeClaudeSamples(statusline, []), NOW)), { fiveHour: 'statusline', weekly: 'statusline' })
	assert.deepEqual(namesOf(claudeWindowsSource(null, NOW)), { fiveHour: 'estimated', weekly: 'estimated' })
	assert.deepEqual(namesOf(claudeWindowsSource([], NOW)), { fiveHour: 'estimated', weekly: 'estimated' })
	assert.deepEqual(both!.map((sample) => sample.source), ['claude_json', 'statusline', 'statusline', 'claude_json'])
})

// ---------- subscriptions ----------

test('a Claude login with only statusline readings is one windows subscription, on the account of the login', async () => {
	await withTempDir((root) => {
		const home = join(root, 'ledger')
		writeLines(home, [lineAt(NOW - 5 * MINUTE, 20)])
		const claudeJson = join(root, 'claude.json')
		writeFileSync(claudeJson, JSON.stringify({ oauthAccount: { accountUuid: 'uuid-1', organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_20x' } }))
		const alone = readSubscriptionSources({ claudeJsonPath: claudeJson, ledgerHome: home, nowMs: NOW, opencodeDir: join(root, 'no-oc') })
		assert.equal(alone.sources.statuslineSamples.length, 2)
		assert.ok(alone.sources.statuslineSamples.every((sample) => sample.account === alone.sources.claudeAccount?.account), 'the readings take the login account')
		const plans = detectSubscriptions({ nowMs: NOW, sources: alone.sources, codexSamples: [], lastRequestAt: new Map(), capUsd: null })
		assert.deepEqual(plans.map((plan) => [plan.harness, plan.kind, plan.windows, plan.label]), [['claude', 'windows', [300, 10080], 'Max 20x']])
	})
})

test('naming only a Claude directory never reads the statusline file of the default ledger home, but naming the home does', async () => {
	await withTempDir((root) => {
		const home = join(root, '.agent-ledger')
		writeLines(home, [lineAt(NOW - 5 * MINUTE, 20)])
		const previous = { HOME: process.env.HOME, AGENT_LEDGER_HOME: process.env.AGENT_LEDGER_HOME, AGENT_LEDGER_CLAUDE_DIR: process.env.AGENT_LEDGER_CLAUDE_DIR }
		process.env.HOME = root
		delete process.env.AGENT_LEDGER_HOME
		delete process.env.AGENT_LEDGER_CLAUDE_DIR
		try {
			assert.deepEqual(readSubscriptionSources({ claudeDir: join(root, 'claude'), nowMs: NOW }).sources.statuslineSamples, [])
			assert.equal(readSubscriptionSources({ claudeDir: join(root, 'claude'), ledgerHome: home, nowMs: NOW }).sources.statuslineSamples.length, 2)
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key]
				else process.env[key] = value
			}
		}
		assert.deepEqual(NO_SUBSCRIPTION_SOURCES.statuslineSamples, [])
	})
})

// ---------- doctor ----------

test('doctor reports the age of the last reading, and says so when there is none', async () => {
	await withTempDir((root) => {
		const home = join(root, 'ledger')
		assert.equal(
			withStatuslineDoctor('status: ok', 'text', readStatuslineDoctor(home, NOW)),
			'status: ok\nstatusline: no readings (run `agent-ledger statusline install`, then open an interactive claude session: Orca and SDK sessions do not run the statusline)',
		)
		writeLines(home, [lineAt(NOW - 3 * MINUTE, 10), lineAt(NOW - 40 * MINUTE, 9)])
		const text = withStatuslineDoctor('status: ok', 'text', readStatuslineDoctor(home, NOW))
		assert.match(text, /statusline: last_reading=2026-11-28T11:57:00.000Z age=3m fresh lines=2/)
		const json = JSON.parse(withStatuslineDoctor('{"ok":true}', 'json', readStatuslineDoctor(home, NOW + HEARTBEAT_MS * 20))) as { statusline: { fresh: boolean; ageMs: number } }
		assert.equal(json.statusline.fresh, false)
		assert.equal(json.statusline.ageMs, 3 * MINUTE + HEARTBEAT_MS * 20)
	})
})

// ---------- install ----------

const RECORD = recordCommandFor('/opt/node', '/opt/agent-ledger/src/cli.ts')
const SETTINGS = {
	model: 'opus',
	statusLine: { type: 'command', command: 'bash "$HOME/.claude/statusline-command.sh"', padding: 2 },
	subagentStatusLine: { type: 'command', command: 'bash "$HOME/.claude/subagent-statusline.sh"' },
	permissions: { allow: ['Bash(ls:*)'] },
}

function settingsText(value: unknown, indent: string | number = 2): string {
	return `${JSON.stringify(value, null, indent)}\n`
}

test('a wrapped command unwraps to exactly the original, including a trailing comment and several lines', () => {
	for (const original of ['', 'bash "$HOME/.claude/s.sh"', 'jq -r .model # shows the model', 'a=1\nprintf "%s" "$a" | cat']) {
		const wrapped = wrapStatusLineCommand(original, RECORD)
		assert.equal(unwrapStatusLineCommand(wrapped), original)
		assert.ok(wrapped.includes(RECORD))
	}
	assert.equal(unwrapStatusLineCommand('bash x.sh'), null)
	assert.equal(shellQuote("it's"), "'it'\\''s'")
})

test('the wrapped command prints what the original prints, passes its exit status, and records in the background', async () => {
	await withTempDir(async (root) => {
		const sink = join(root, 'recorded.txt')
		const original = 'jq_free=$(cat); printf "line:%s" "$jq_free"; exit 3'
		const wrapped = wrapStatusLineCommand(original, `tee ${shellQuote(sink)}`)
		const input = '{"session_id":"s1"}'
		const run = spawnSync('sh', ['-c', wrapped], { input, encoding: 'utf8' })
		assert.equal(run.stdout, 'line:{"session_id":"s1"}')
		assert.equal(run.status, 3)
		assert.equal(run.stderr, '')
		for (let i = 0; i < 100 && !existsSync(sink); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
		for (let i = 0; i < 100 && readFileSync(sink, 'utf8') === ''; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
		assert.equal(readFileSync(sink, 'utf8').trim(), input)
	})
})

test('a record command that fails, prints or hangs never changes the statusline output or holds the prompt line', async () => {
	const started = Date.now()
	const noisy = wrapStatusLineCommand('printf "ok"', 'sh -c "echo loud; echo loud >&2; sleep 3; exit 9"')
	const run = spawnSync('sh', ['-c', noisy], { input: '{}', encoding: 'utf8' })
	assert.deepEqual([run.status, run.stdout, run.stderr], [0, 'ok', ''])
	assert.ok(Date.now() - started < 2000, 'the statusline returns without waiting for the record')
	const none = spawnSync('sh', ['-c', wrapStatusLineCommand('printf "ok"', '/no/such/binary')], { input: '{}', encoding: 'utf8' })
	assert.deepEqual([none.status, none.stdout, none.stderr], [0, 'ok', ''])
})

test('install wraps the existing statusline, keeps every other setting, and uninstall restores the file byte for byte', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		const path = join(claudeDir, 'settings.json')
		const text = settingsText(SETTINGS, '\t')
		writeFileSync(path, text, { mode: 0o640 })
		const result = installStatusline({ claudeDir, recordCommand: RECORD })
		assert.equal(result.outcome, 'installed')
		assert.equal(result.hadStatusLine, true)
		const installed = JSON.parse(readFileSync(path, 'utf8')) as typeof SETTINGS
		assert.equal(installed.statusLine.padding, 2)
		assert.equal(installed.statusLine.type, 'command')
		assert.deepEqual({ ...installed, statusLine: null }, { ...SETTINGS, statusLine: null }, 'nothing else changed')
		assert.equal(unwrapStatusLineCommand(installed.statusLine.command), SETTINGS.statusLine.command)
		assert.equal(readFileSync(`${path}.agent-ledger.bak`, 'utf8'), text, 'the backup holds the file as it was')
		assert.equal(statSync(path).mode & 0o777, 0o640, 'the file keeps its mode')
		assert.deepEqual(readdirSync(claudeDir).filter((name) => name.endsWith('.tmp')), [])

		assert.equal(installStatusline({ claudeDir, recordCommand: RECORD }).outcome, 'unchanged')
		const moved = installStatusline({ claudeDir, recordCommand: recordCommandFor('/opt/node', '/new/place/cli.ts') })
		assert.equal(moved.outcome, 'updated')
		assert.equal(unwrapStatusLineCommand((JSON.parse(readFileSync(path, 'utf8')) as typeof SETTINGS).statusLine.command), SETTINGS.statusLine.command, 'a second install never wraps the wrapper')

		assert.equal(uninstallStatusline({ claudeDir }).outcome, 'removed')
		assert.equal(readFileSync(path, 'utf8'), text)
		assert.equal(uninstallStatusline({ claudeDir }).outcome, 'not-installed')
		assert.equal(readFileSync(path, 'utf8'), text)
	})
})

test('install with no statusline records only, and uninstall removes the entry it added', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		const path = join(claudeDir, 'settings.json')
		const result = installStatusline({ claudeDir, recordCommand: RECORD })
		assert.equal(result.hadStatusLine, false)
		assert.ok(existsSync(path))
		assert.equal(result.backupPath, null)
		const sh = spawnSync('sh', ['-c', (JSON.parse(readFileSync(path, 'utf8')) as { statusLine: { command: string } }).statusLine.command], { input: '{}', encoding: 'utf8' })
		assert.deepEqual([sh.status, sh.stdout], [0, ''])
		assert.equal(uninstallStatusline({ claudeDir }).outcome, 'removed')
		assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {})
	})
})

test('a dry run changes nothing, and a settings file that is not valid JSON or not a command statusline is refused untouched', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		const path = join(claudeDir, 'settings.json')
		writeFileSync(path, settingsText(SETTINGS))
		const dry = installStatusline({ claudeDir, recordCommand: RECORD, dryRun: true })
		assert.deepEqual([dry.outcome, dry.written], ['installed', false])
		assert.equal(readFileSync(path, 'utf8'), settingsText(SETTINGS))
		const preview = formatInstallResult(dry, 'install', true, '/ledger/statusline.jsonl')
		assert.match(preview, /^dry run, nothing written\. `agent-ledger statusline install` would install /)
		assert.match(preview, /changes one setting, statusLine .*; every other setting stays as it is/)
		assert.ok(preview.includes(`prints the same line:\n  ${SETTINGS.statusLine.command}\n`), 'names the command it keeps')
		assert.ok(preview.includes(`to:\n  ${RECORD}\n`), 'names the record command')
		assert.match(preview, /appends the 5 h and weekly readings to \/ledger\/statusline\.jsonl/)
		assert.ok(preview.includes(`copied to ${realpathSync(path)}.agent-ledger.bak first`))
		assert.deepEqual(readdirSync(claudeDir), ['settings.json'])
		rmSync(path)
		const fresh = formatInstallResult(installStatusline({ claudeDir, recordCommand: RECORD, dryRun: true }), 'install', true)
		assert.match(fresh, /no statusline is set now/)
		assert.match(fresh, /does not exist yet; it is created with only that setting/)
		assert.deepEqual(readdirSync(claudeDir), [])
		writeFileSync(path, settingsText(SETTINGS))
		installStatusline({ claudeDir, recordCommand: RECORD })
		const installed = readFileSync(path, 'utf8')
		const moved = recordCommandFor('/opt/node', '/srv/agent-ledger/src/cli.ts')
		const update = formatInstallResult(installStatusline({ claudeDir, recordCommand: moved, dryRun: true }), 'install', true)
		assert.match(update, /would update the statusline wrapper/)
		assert.ok(update.includes(`prints the same line:\n  ${SETTINGS.statusLine.command}\n`), 'the kept command is the owner\'s, not the old wrapper')
		assert.ok(!update.includes('copied to'), 'the backup from the first install is kept')
		assert.equal(readFileSync(path, 'utf8'), installed)
		rmSync(path)
		rmSync(`${realpathSync(claudeDir)}/settings.json.agent-ledger.bak`)

		writeFileSync(path, '{ "statusLine": ')
		assert.throws(() => installStatusline({ claudeDir, recordCommand: RECORD }), StatuslineInstallError)
		assert.equal(readFileSync(path, 'utf8'), '{ "statusLine": ')

		const odd = settingsText({ statusLine: { type: 'static', text: 'hi' } })
		writeFileSync(path, odd)
		assert.throws(() => installStatusline({ claudeDir, recordCommand: RECORD }), /not a command statusline/)
		assert.equal(readFileSync(path, 'utf8'), odd)
	})
})

// ---------- cli ----------

test('statusline subcommands parse, and unknown options for install are refused', () => {
	assert.deepEqual(parseArgs(['statusline', 'record']), { kind: 'statusline-record' })
	assert.deepEqual(parseArgs(['statusline', 'record', '--whatever']), { kind: 'statusline-record' })
	assert.deepEqual(parseArgs(['statusline', 'install']), { kind: 'statusline-install', action: 'install', dryRun: false })
	assert.deepEqual(parseArgs(['statusline', 'uninstall', '--dry-run']), { kind: 'statusline-install', action: 'uninstall', dryRun: true })
	assert.equal(parseArgs(['statusline', 'install', '--force']).kind, 'error')
	assert.equal(parseArgs(['statusline']).kind, 'error')
})

test('install and uninstall through the real CLI, with a temporary HOME, leave the settings as they were', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		const path = join(claudeDir, 'settings.json')
		const text = settingsText(SETTINGS)
		writeFileSync(path, text)
		const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, AGENT_LEDGER_HOME: join(root, 'ledger') }
		delete env.CLAUDE_CONFIG_DIR
		delete env.AGENT_LEDGER_CLAUDE_DIR
		const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, 'statusline', ...args], { env, encoding: 'utf8' })
		const installed = cli('install')
		assert.equal(installed.status, 0, installed.stderr)
		const wrapped = (JSON.parse(readFileSync(path, 'utf8')) as typeof SETTINGS).statusLine.command
		assert.ok(wrapped.includes(recordCommandFor(process.execPath, realpathSync(CLI))), 'the wrapper runs this checkout through this node')
		const removed = cli('uninstall')
		assert.equal(removed.status, 0, removed.stderr)
		assert.equal(readFileSync(path, 'utf8'), text)
	})
})

test('a stdin that never closes does not keep the record process alive past its cap', async () => {
	await withTempDir(async (root) => {
		const child = spawn(process.execPath, [CLI, 'statusline', 'record'], { env: { ...process.env, AGENT_LEDGER_HOME: join(root, 'ledger') }, stdio: ['pipe', 'pipe', 'pipe'] })
		let output = ''
		child.stdout.on('data', (chunk: Buffer) => (output += chunk))
		child.stderr.on('data', (chunk: Buffer) => (output += chunk))
		child.stdin.write('{"rate_limits":')
		const started = Date.now()
		const killer = setTimeout(() => child.kill('SIGKILL'), 6000)
		const code = await new Promise<number | null>((resolve) => child.on('exit', resolve))
		clearTimeout(killer)
		assert.equal(code, 0)
		assert.equal(output, '')
		assert.ok(Date.now() - started < 6000, 'the 2 s stdin cap ends the process')
	})
})

// ---------- stale readings ----------

test('a session that draws its statusline again from an older reading never lowers the percentage of a reset', async () => {
	await withTempDir(async (root) => {
		const home = join(root, 'ledger')
		const reading = (used: number) => statuslineDocument({ five_hour: { used_percentage: used, resets_at: (NOW + 3 * 60 * MINUTE) / 1000 } })
		assert.equal(await recordStatusline(reading(20), { ledgerHome: home, nowMs: NOW - 10 * MINUTE }), 'recorded')
		assert.equal(await recordStatusline(reading(35), { ledgerHome: home, nowMs: NOW - 5 * MINUTE }), 'recorded')
		assert.equal(await recordStatusline(reading(20), { ledgerHome: home, nowMs: NOW - MINUTE }), 'stale')
		assert.deepEqual(readStatuslineLines(home).map((line) => line.rate_limits.five_hour?.used_percentage), [20, 35])
		assert.equal(await recordStatusline(reading(12), { ledgerHome: home, nowMs: NOW - 30_000 }), 'recorded', 'a lower value never stored before is not a redraw')
		const mixed = statuslineDocument({ five_hour: { used_percentage: 12, resets_at: (NOW + 3 * 60 * MINUTE) / 1000 }, seven_day: { used_percentage: 50, resets_at: (NOW + 2 * DAY) / 1000 } })
		assert.equal(await recordStatusline(mixed, { ledgerHome: home, nowMs: NOW - 20_000 }), 'recorded', 'a fresh weekly reading is kept')
		const next = statuslineDocument({ five_hour: { used_percentage: 3, resets_at: (NOW + 8 * 60 * MINUTE) / 1000 } })
		assert.equal(await recordStatusline(next, { ledgerHome: home, nowMs: NOW }), 'recorded', 'a new window starts low')
	})
})

test('a reading that repeats an older value after a higher one is dropped from the samples, a lower value never seen before is kept', () => {
	const base = NOW - 40 * MINUTE
	const five = (lines: StatuslineLine[]) => statuslineSamples(lines, 'a', NOW).filter((s) => s.windowMinutes === 300).map((s) => s.usedPercent)
	assert.deepEqual(five([lineAt(NOW - 10 * MINUTE, 20, 40, base), lineAt(NOW - 5 * MINUTE, 35, 40, base), lineAt(NOW - MINUTE, 20, 40, base)]), [20, 35])
	assert.deepEqual(five([lineAt(NOW - 10 * MINUTE, 35, 40, base), lineAt(NOW - 5 * MINUTE, 12, 40, base), lineAt(NOW - MINUTE, 13, 40, base)]), [35, 12, 13], 'a real drop starts the new level')
	assert.deepEqual(five([lineAt(NOW - 10 * MINUTE, 80, 40, base), lineAt(NOW - MINUTE, 2, 40, NOW + 3 * 60 * MINUTE)]), [80, 2], 'a new reset may start lower')
})

// ---------- install, edge cases ----------

test('install changes only the command text: other bytes stay, even in a file that is not formatted the way JSON.stringify would', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		const path = join(claudeDir, 'settings.json')
		const text = '{\n  "env":   {"A":"\\u0041"},\n  "statusLine": {"type":"command",   "command": "bash x.sh", "padding": 0},\n  "list": [1,2,\n    3]\n}\n'
		writeFileSync(path, text)
		installStatusline({ claudeDir, recordCommand: RECORD })
		const installed = readFileSync(path, 'utf8')
		assert.ok(installed.startsWith('{\n  "env":   {"A":"\\u0041"},\n  "statusLine": {"type":"command",   "command": "'))
		assert.ok(installed.endsWith(', "padding": 0},\n  "list": [1,2,\n    3]\n}\n'))
		uninstallStatusline({ claudeDir })
		assert.equal(readFileSync(path, 'utf8'), text)
	})
})

test('the backup keeps the file as it was before the first install, and uninstall leaves it alone', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		const path = join(claudeDir, 'settings.json')
		const text = settingsText(SETTINGS)
		writeFileSync(path, text)
		installStatusline({ claudeDir, recordCommand: RECORD })
		installStatusline({ claudeDir, recordCommand: recordCommandFor('/opt/node', '/elsewhere/cli.ts') })
		uninstallStatusline({ claudeDir })
		assert.equal(readFileSync(`${path}.agent-ledger.bak`, 'utf8'), text)
	})
})

test('a symlinked settings.json stays a symlink and the real file is the one rewritten', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		mkdirSync(join(root, 'dotfiles'))
		const real = join(root, 'dotfiles', 'settings.json')
		writeFileSync(real, settingsText(SETTINGS))
		symlinkSync(real, join(claudeDir, 'settings.json'))
		installStatusline({ claudeDir, recordCommand: RECORD })
		assert.ok(lstatSync(join(claudeDir, 'settings.json')).isSymbolicLink(), 'the link is still a link')
		assert.ok(unwrapStatusLineCommand((JSON.parse(readFileSync(real, 'utf8')) as typeof SETTINGS).statusLine.command) !== null, 'the dotfile holds the wrapper')
		assert.equal(readFileSync(join(claudeDir, 'settings.json'), 'utf8'), readFileSync(real, 'utf8'))
		uninstallStatusline({ claudeDir })
		assert.equal(readFileSync(real, 'utf8'), settingsText(SETTINGS))
	})
})

test('uninstall restores an entry without a type, with its other keys, and an original with trailing newlines', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		const path = join(claudeDir, 'settings.json')
		const entry = { statusLine: { command: 'echo hi\n\n', padding: 3 } }
		writeFileSync(path, settingsText(entry))
		installStatusline({ claudeDir, recordCommand: RECORD })
		assert.equal((JSON.parse(readFileSync(path, 'utf8')) as { statusLine: { type?: string } }).statusLine.type, undefined)
		uninstallStatusline({ claudeDir })
		assert.equal(readFileSync(path, 'utf8'), settingsText(entry))
		assert.equal(unwrapStatusLineCommand(wrapStatusLineCommand('a\n', RECORD)), 'a\n')

		const empty = { statusLine: { command: '', padding: 1 } }
		writeFileSync(path, settingsText(empty))
		installStatusline({ claudeDir, recordCommand: RECORD })
		uninstallStatusline({ claudeDir })
		assert.equal(readFileSync(path, 'utf8'), settingsText(empty), 'an entry that existed is kept')
	})
})

test('a settings file that changes while the install runs is not overwritten, and no temp file is left', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		const path = join(claudeDir, 'settings.json')
		writeFileSync(path, settingsText(SETTINGS))
		const edited = settingsText({ ...SETTINGS, model: 'changed-by-someone-else-in-the-meantime' })
		assert.throws(
			() => installStatusline({ claudeDir, recordCommand: RECORD, beforePublish: () => writeFileSync(path, edited) }),
			/changed while it was being updated/,
		)
		assert.equal(readFileSync(path, 'utf8'), edited)
		assert.deepEqual(readdirSync(claudeDir), ['settings.json'])
	})
})

test('a hand edit after an uninstall is saved again as the backup of the next install', async () => {
	await withTempDir((root) => {
		const claudeDir = join(root, '.claude')
		mkdirSync(claudeDir)
		const path = join(claudeDir, 'settings.json')
		writeFileSync(path, settingsText(SETTINGS))
		installStatusline({ claudeDir, recordCommand: RECORD })
		uninstallStatusline({ claudeDir })
		const edited = settingsText({ ...SETTINGS, model: 'v2' })
		writeFileSync(path, edited)
		installStatusline({ claudeDir, recordCommand: RECORD })
		assert.equal(readFileSync(`${path}.agent-ledger.bak`, 'utf8'), edited)
	})
})
