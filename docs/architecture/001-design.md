# 001: agent-ledger design

Status: current design. Data sources, architecture, domain model and metric definitions. Terms are defined in [GLOSSARY.md](../../GLOSSARY.md). The panel's screens, filters and colors are in [v2-screens.md](../design/v2-screens.md).

agent-ledger answers one question for the person who runs it: where do my agent sessions spend tokens, dollars, and plan-window percentage, and what should I change to spend less? It reads the transcripts that Claude Code, Codex, and Orca already write, stores derived facts in a local cache, and shows the answers in a headless CLI and in one Orca plugin panel.

Dollar figures are API-equivalent at list prices. Most users pay for subscription plans, so dollars are a common unit for comparing waste, not a bill.

Every number carries a basis: **exact** (read from data), **allocated** (a measured total split by a rule), or **estimated** (no measurement covers it). Where this document says "measured", it means the rule was checked against real transcripts when it was designed. It does not quote anyone's totals.

## 1. Data sources

Every source below is read-only. The tables hold schemas, not data.

### 1.1 Claude Code (`~/.claude`)

| Item | Finding |
|---|---|
| Location | `projects/<slug>/<sessionId>.jsonl` and `projects/<slug>/<sessionId>/subagents/agent-<agentId>.jsonl`, plus `subagents/workflows/wf_*/agent-*.jsonl` |
| Volume | Several GB on a heavy user's machine. Subagent files hold most assistant records |
| Growth | Append-only. Metadata records repeat at the tail. A few timestamps are out of order. `cleanupPeriodDays` is effectively unlimited, so history can go back months |
| Usage | `message.usage.{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cache_creation.ephemeral_5m_input_tokens, cache_creation.ephemeral_1h_input_tokens, output_tokens_details.thinking_tokens, server_tool_use.*}` on `type: "assistant"` records |
| Duplication | Each content block is its own record sharing `message.id`. The last record per `message.id` holds the final usage. Naive sums inflate output and cache reads about 2x. A few ids repeat across files because of forks and resumes |
| Attribution | `attributionSkill`, `attributionAgent`, `attributionMcpServer`, `attributionMcpTool`, `attributionPlugin` on assistant records. `cwd` and `gitBranch` on every record |
| Subagents | `agent-<id>.meta.json.toolUseId` equals the parent `Agent` tool_use id. Subagent records carry the parent's `sessionId` |
| Skill catalog | `attachment.type: "skill_listing"` with `{content, skillCount, isInitial, names[]}`. Content is capped near 30k chars. Most listings sit in subagent files, and a machine has few distinct listing contents compared with the number of listings |
| Skill use | `Skill` tool_use `input.skill`, skill bodies as `user.isMeta` records with `sourceToolUseID`, and `invoked_skills` attachments after compaction |
| Other injected context | `deferred_tools_delta`, `mcp_instructions_delta`, `agent_listing_delta`, `instructions`, `environment` attachments, each with exact `rendered[].content` length |
| Tool results | `user.message.content[].tool_result` (string or blocks, some with images). Some results are only a `<persisted-output>` preview of a file under `<sessionId>/tool-results/` |
| Compaction | `system.subtype: "compact_boundary"` with `compactMetadata{trigger, preTokens, postTokens}` |
| Own cost | `cost-state` records with cumulative `totalCostUSD` and per-model usage. Used as the oracle for the price table |
| Plan limits | No stored usage percentage. Only `assistant.quotaLimits` on rejections and API errors (429). The statusline command receives `rate_limits` on stdin; `agent-ledger statusline record` persists it to `statusline.jsonl` (see "Statusline" at the end) |
| Private | `api-request-blob` records (full request bodies), `history.jsonl`, message text. agent-ledger never parses these |

Not useful: `stats-cache.json` (stale), `metrics/`, `cost-tracker.log`.

### 1.2 Codex (`~/.codex` and Orca's Codex home)

| Item | Finding |
|---|---|
| Location | `sessions/YYYY/MM/DD/rollout-*.jsonl.zst`, `archived_sessions/*.jsonl.zst`, `multica-sessions/**/*.jsonl`, and `~/Library/Application Support/orca/codex-runtime-home/home/sessions/**` |
| Volume | Large; zstd-compressed about 4-5x |
| Usage | `event_msg` `token_count` with `payload.info.last_token_usage.{input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens}` per request. `input_tokens` includes cached tokens. Reasoning is a subset of output |
| Duplication | A few percent of `token_count` events repeat the previous total. Forked and subagent rollouts replay the parent history below `session_meta.payload.subagent_history_start_ordinal`. Skipping the replay removes about a quarter of the input tokens |
| Model | Not on `token_count`. Taken from the preceding `turn_context.payload.model` |
| Plan windows | `rate_limits.{plan_type, primary, secondary}.{used_percent, window_minutes, resets_at}` on almost every `token_count` event. Windows are 300 and 10080 minutes. This is exact per-request window telemetry |
| Skills | `<skills_instructions>` developer message, `<skill>` user messages, `world_state.state.host_skills` |
| Correlation | `session_meta.payload.{cwd, git.branch, thread_source, parent_thread_id}`. `thread_source` separates user, subagent, guardian_review, automation |
| Gaps | No prices, and `cache_write_input_tokens` is always 0. Codex's own `threads.tokens_used` overcounts |

### 1.3 Gemini and Antigravity (`~/.gemini`)

The transcripts are small, only some usage records name a model, and there is no cwd or branch. `src/adapters/antigravity.ts` turns each `brain/<conversation>/.system_generated/logs/transcript.jsonl` into one thread with requests, estimated tool spans, wakes, and `quota_rejected` events from `log/*.log`. The workspace comes from `conversation_summaries.db` when present, and project and branch come from the Orca join. `AGENT_LEDGER_GEMINI_DIR` or `geminiDir` overrides `~/.gemini`. A sync that sets an explicit Claude directory skips `~/.gemini` unless a Gemini directory is also set.

### 1.4 Orca (`~/Library/Application Support/orca`, `~/.orca`)

| Store | What agent-ledger uses |
|---|---|
| `orchestration.db` (SQLite) | `tasks` (ids, status, timestamps), `dispatch_contexts` (`assignee_orca_session_id`, `creator_orca_session_id`, `retry_of_dispatch_id`, `failure_count`, `origin_ref`, `status`, `depth`, timestamps), `runs` (`coordinator_orca_session_id`), `messages.type`. Text columns such as `task_title`, `display_name`, `spec`, `result`, `last_failure`, `last_error`, `termination_reason`, `start_options`, and message bodies are never read |
| `agent-session-domain.db` | `agent_session_records.record_json.providerHandleChain[].handle.{provider, sessionId, threadId}` maps an Orca session id to the Claude transcript file name (`sessionId`) or Codex thread (`threadId`) |
| `bot-items.sqlite`, `bot-work.sqlite` | Items, `item_events` (journaled as ids, kinds, statuses, times, and text lengths only), `item_links(kind: dispatch, pr, file, automation)`, and the bot to chat to task to dispatch map |
| `profiles/local-default/orca-data.json` | `worktreeMeta.*.{linkedLinearIssue, linkedPR}` |
| `~/.orca/bots/<id>/bot.json` | Bot identity (`agent`) |

The join from a dispatch to its transcript through `providerHandleChain` is exact. For dispatches Orca already pruned, many main threads carry exactly one dispatch id in their first user record, which gives a weaker join.

**Orca prunes `orchestration.db`.** Transcripts mention many more task and dispatch ids than the database still holds. History that Orca has already pruned survives only as preamble text in transcripts. agent-ledger copies dispatch rows into its own journal from the first release.

Orca holds no token or cost data. Its usage caches (`orca-claude-usage.json`, `orca-codex-usage.json`) can go stale.

### 1.5 Plan windows

| Source | Shape | Coverage |
|---|---|---|
| Claude statusline `~/.agent-ledger/statusline.jsonl` | One line per reading: `{at, session, model, rate_limits.{five_hour,seven_day}.{used_percentage, resets_at}}`. Percent is 0 to 100 and `resets_at` is epoch seconds, as Claude Code sends them (since Claude Code 2.1.80, claude.ai subscribers only) | Exact 5 h and weekly readings with exact resets, while a Claude Code session is open and answering. Written when the reading changes or every 2 minutes; trimmed to 30 days |
| Codex rollouts | `rate_limits` per request | Exact |
| Claude desktop `plan-usage-history.json` | `samples[{t, u:{fh, sd}}]` | Few samples, low value |
| `assistant.quotaLimits` | Rejection events | Used as 100% anchors |

`codex-account-snapshots.json` contains an email address. agent-ledger does not read it.

### 1.6 Skill catalogs on disk

A machine holds thousands of `SKILL.md` files, but a Claude session loads only a few thousand tokens of catalog. The transcript's `skill_listing` is the ground truth for what a session paid for. Disk scans overstate it by an order of magnitude, so agent-ledger does not scan skill folders.

### 1.7 Git and tickets

Branches use lowercase ticket keys (`abc-123-...`), so an uppercase-only regex misses most of them and a case-insensitive one finds them. Some sessions switch branch mid-session. `gh` gives PR metadata when it is authenticated.

## 2. Findings that shaped the design

These findings were checked against real transcripts. They decide the metric definitions in section 5.

| Finding | Consequence |
|---|---|
| Consecutive requests in one Claude transcript form a prefix chain: `cache_read(n) = prompt(n-1) - 2` within 64 tokens in almost every pair | Cache breaks and the tokens they rewrite are exact from usage alone |
| Partial breaks dominate. Most breaks lose only part of the prefix, and they carry most of the waste. Full rebuilds are a minority | A "cache_read == 0" rule misses most waste |
| TTL expiry is the main cause of break waste. Compaction and model switch are small | Cause classification needs gap and TTL tier, not request bodies |
| `api-request.shapeHash` does not predict breaks | agent-ledger skips `api-request*` records entirely |
| Tool results are dense: about 2.3 chars per token at p50 for Claude models. gpt-family models inside Claude Code run about 4.0 | `chars / 4` undercounts Claude tool results by about 40%. Token counts come from usage deltas |
| The delta identity closes the books: allocating every `prompt(n) - prompt(n-1) - output(n-1)` delta to what entered the context reproduces over 99% of context tokens | Every input token can be given an owner, and the owners add up to the bill |
| Bash results drive context cost: they are the largest share of context tokens and are re-read many times. The skill catalog is a smaller share, mostly in subagents | Context amplification is the biggest lever |
| Per-tier prices reproduce Claude Code's own `cost-state` within 1%. Fixed multipliers overstate the total by about half | Prices are explicit per tier, per model |
| Moving subagents to the 1h TTL can lose money: the write premium can exceed the gross saving | Every recommendation shows gross, premium, and net |
| Claude window burn tracks API-equivalent dollars: one slope on dollars beats a per-family regression on a time-ordered holdout | Claude window attribution allocates measured deltas by dollars |
| Whole-file reparse is cheap: a 100+ MB file parses in about 100 ms, and a multi-GB corpus in seconds on one Node thread | No byte-offset resume |
| Byte-offset resume would carry state: almost every mid-file poll boundary splits a request, an open tool_use, or a pending addition | Whole-file reparse also removes a class of bugs |

## 3. Architecture

### 3.1 Shape

One TypeScript package. The CLI and the worker have no build step and no runtime npm dependencies. The panel is the one exception: a React app in `web/` that Vite bundles into `src/plugin/app/`, committed so the plugin still loads from `src/` with no build. The `src/` folder is the Orca plugin root. The CLI and the plugin worker import the same modules by relative `.ts` path.

```text
agent-ledger/
	package.json            bin: src/cli.ts; devDependencies: typescript, @types/node
	tsconfig.json           erasableSyntaxOnly, allowImportingTsExtensions, noEmit
	test/                   engine and adapter tests (node:test) and synthetic fixtures, outside the plugin root
	src/                    Orca plugin root: everything Orca loads and ships
		.orca/types/          generated by `orca plugin types src`, gitignored
		orca-plugin.json
		prices/2026-11-25.json
		domain.ts             branded ids and fact types
		adapters/claude.ts    JSONL -> Thread, Request, Addition, Catalog
		adapters/codex.ts     .jsonl.zst -> Thread, Request, Addition, WindowSample
		adapters/orca.ts      Orca SQLite -> Dispatch journal rows, Evidence
		store.ts              node:sqlite cache, source-file table, journal reader and writer
		sync.ts               file discovery and whole-file reingest
		engine/               pure functions: cost, dedupe, ledger, breaks, tools, skills, work (ref normalizers), orca, windows
		views.ts              engine results -> view models shared by CLI and panel
		cli.ts                argv -> views -> text or --json
		plugin/protocol.ts    PluginRequests and PluginPanelEvents declarations
		plugin/main.ts        the manifest entry: checks the runtime, then loads worker.ts or reports what is missing
		plugin/worker.ts      activate(orca): sync loop, panels.handle, statusBar.update
		plugin/app/           the one HTML panel, built from web/ by `npm run build:panel` and committed
		plugin/*.test.ts      worker tests that import `orca/testing`, run by `orca plugin test src`
```

Plugin tests live next to the plugin. `orca plugin test src` fails when `src/` holds no test file, and a test under `test/` cannot import `orca` under plain `node --test`. Engine and adapter tests stay in `test/` and import nothing from Orca.

The CLI runs from a checkout. `npm link` installs `agent-ledger` as a link whose real path is outside `node_modules`. A normal `npm install` of the package does not work, because Node refuses to strip types from files under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).

`tsconfig.json` sets `typeRoots` to `./src/.orca/types` and `./node_modules/@types`, and lists the Orca type entries plus `node`. Extending the generated `src/.orca/types/tsconfig.json` alone drops the Node types. A `pretypecheck` script runs `orca plugin types src`, because the generated folder is gitignored.

Why `src/` is the plugin root. A plugin may hold at most 2,000 files, and `node_modules/` and test fixtures count toward the limit even when gitignored. Only dot-folders are skipped. A panel or worker import that leaves the plugin root fails `orca plugin check` with "outside the plugin". Keeping `package.json`, `node_modules/`, and `test/` outside `src/` avoids both limits with no bundler.

Two lint tests guard rules that `orca plugin check` does not enforce. No import under `src/` may leave `src/`. The runtime import graph of the panel app (`web/src/main.tsx`) must not reach any `node:*` module, because the panel runs in a browser frame.

The panel is a React app in `web/` that Vite bundles into `src/plugin/app/` (one HTML page, one script, one stylesheet). Orca shows HTML panels in an isolated frame with no network, so everything is bundled, and the frame cannot import bare packages such as `react`. The build output is committed so the plugin still loads from `src/` without a build step; `npm run check:panel` (also in CI) rebuilds it and fails on any difference. `npm run dev` serves the same app in a browser with the worker running in Node behind it.

### 3.2 Runtime

Orca runs plugins on Electron with Node 24. That Node has `node:sqlite`, `zlib.zstdDecompressSync`, and type stripping. agent-ledger targets Node 24 or newer and uses only built-in modules. Native modules such as `better-sqlite3` are ruled out, because they would need separate builds for Electron and system Node.

`orca plugin test` runs on system Node, so a change that touches runtime APIs or the plugin boundary also needs a check in the live Orca app with `orca plugin dev watch`. Loading the worker there needs the user to approve the plugin's access.

### 3.3 Storage

Two files with two lifecycles:

- `~/.agent-ledger/cache.db` is a SQLite database in WAL mode that holds facts derived from source files. It can be deleted at any time. `agent-ledger sync --rebuild` deletes it and rebuilds it. A schema change bumps a version number and triggers a rebuild, so there are no migrations.
- `~/.agent-ledger/journal/orca-YYYY-MM.ndjson` is append-only and never deleted. It holds only facts with no other home: Orca dispatch, task, and run rows, bot item events, and orchestration messages that Orca may prune. A rebuild reads the journal as one more source, so it stays deterministic.

The journal writes an allowlist of columns, never a denylist: ids, `status`, `failure_count`, `retry_of_dispatch_id`, `creator_dispatch_id`, `follow_up_of_dispatch_id`, `origin_ref`, the three Orca session ids, `depth`, and timestamps. Item events and messages add kinds, statuses, endpoint kinds, and text lengths, never text. The full per-family key lists are `JOURNAL_PAYLOAD_KEYS` in `src/domain.ts`. A test fails if any other key reaches a journal line. A writer takes an exclusive lock file (`open` with `wx`) before it appends, and readers dedupe lines by `(id, hash)`.

A rebuild writes `cache.db.tmp` and renames it over `cache.db`. A process that holds the old file reopens it when the inode or `schema_version` changes. `AGENT_LEDGER_HOME` overrides `~/.agent-ledger` for tests and real checks.

The cache stores facts only. Costs, breaks, taxes, and attributions are computed at query time, so a price fix or a threshold change needs no reingest. Message text is never stored. The one place the panel shows content is a tool call's text (GLOSSARY, "Call text"), which is read from the local transcript when the user asks and is never written to the cache, the journal, logs, or errors.

### 3.4 Sync

For each source file whose `(size, mtime)` changed, `sync` parses the whole file and replaces that file's rows in one transaction. The step is idempotent. Lines whose type is `api-request`, `api-request-blob`, `last-prompt`, or another skipped type are rejected by a prefix check on the first 200 bytes and never parsed. That rule keeps request bodies out of memory and makes the parse fast.

Cross-file dedupe is an engine function. The cache keeps every copy of a request. `dedupe()` marks every copy except the one in the earliest-started thread as a replay. Cost sums exclude replays. Thread continuity keeps them, because a forked thread really does re-read the copied history. Codex requests below `subagent_history_start_ordinal` are stored and marked as replays in the same way.

A line that fails `JSON.parse` is recorded as `{file, line, errorName}` only. V8's error message quotes the input text, so agent-ledger never writes `e.message` to `orca.log`, `doctor` output, or stderr. A torn last line in a live file is normal and is retried on the next sync.

The model id `<synthetic>` marks Claude Code's local error stubs. The adapter skips those records.

A full cold sync of a multi-GB Claude corpus takes seconds on one thread. Codex adds zstd input that is decompressed in memory per file.

### 3.5 Plugin and CLI

The CLI is the reference for every number. The plugin renders the same view models.

The plugin is one `trusted-worker` plugin:

- `main: plugin/main.ts`. The entry imports neither `node:sqlite` nor zstd. On a Node that lacks one, it answers the panel's `runtime` request with `unsupported_runtime` and sets the status bar, and the panel shows a full-screen message. Otherwise it loads `plugin/worker.ts`. The worker owns sync and queries. It answers `orca.panels.handle('view', ...)` with view models of 1 MiB or less.
- One HTML panel (the `web/` app, see 6.2).
- One `statusBarItems` entry, updated with `statusBar.update`. A plugin with `main` and a status bar item keeps its worker running while enabled, so the worker can sync on a timer. No host method opens a plugin panel from the worker, so pressing the item runs `ledger.summary`, which returns a one-line text summary.
- Sync never runs on a request's path. A cold sync takes 10-30 s and `plugin.request` times out after 30 s by default. The worker runs sync in a `node:worker_threads` thread, or yields between files, and answers requests from the last completed sync.
- `contributes.events: [{ "on": "agent.status.changed" }]`. When an agent reaches `done`, the worker syncs and posts `ledger.changed` to open panels.
- Capabilities: `storage:own`, `agent:read`, `workspace:read`. The worker reads files with `node:fs` under the user's account, which the `trusted-worker` profile grants.

Not used: hooks (`agent.tool.before` and `agent.tool.after` only see Orca terminals and duplicate the transcript) and `agent.listSessions` as a data source (no tiers, no subagents).


## 4. Domain model

Seven types. Facts come from adapters. Everything else is derived.

```ts
type Brand<T, B extends string> = T & { readonly __brand: B }
type ThreadId = Brand<string, 'ThreadId'>    // one transcript file
type RequestId = Brand<string, 'RequestId'>  // claude message.id, codex response_id or `${thread}:${ordinal}`
type ModelId = Brand<string, 'ModelId'>      // exact id after stripping `[1m]` and `-YYYYMMDD`
type Provider = 'claude' | 'codex' | 'gemini'

/** FACT. One linear prompt-cache chain: a Claude main file, a subagent file, or a Codex rollout. */
interface Thread {
	id: ThreadId
	provider: Provider
	sessionId: string                 // group key: subagents share their parent's sessionId
	parent: { thread: ThreadId; toolUseId: string } | null
	agentType: string | null
	source: string                    // codex thread_source, or 'main' | 'subagent' | 'workflow'
	startedAt: number
	file: string
}

/** FACT. One deduplicated model call. */
interface Request {
	id: RequestId
	thread: ThreadId
	seq: number                       // order inside the thread
	segment: number                   // increments at each compaction
	at: number
	model: ModelId
	tokens: {
		uncached: number                // input not read from or written to cache
		cacheRead: number
		cacheWrite5m: number
		cacheWrite1h: number
		output: number
		reasoning: number               // part of output
	}
	usageTrust: 'exact' | 'partial'   // partial: the delta identity fails (gpt-family inside Claude Code)
	skill: string | null              // attributionSkill
	branch: string | null
	cwd: string | null
	replayOf: RequestId | null        // set by dedupe(), not by the adapter
	window: WindowSample | null       // codex rate_limits on this request
}

/** FACT. Something that entered the thread's context before request `seq`. Lengths and names only, never content. */
interface Addition {
	thread: ThreadId
	seq: number                       // first request whose prompt contains it
	kind: 'base' | 'user' | 'tool_result' | 'skill_body' | 'skill_catalog' | 'injected' | 'compaction_summary'
	name: string | null               // tool name, skill name, or attachment type
	key: string | null                // Bash program, MCP server, or Catalog hash for skill_catalog
	toolUseId: string | null
	chars: number
	callChars: number                 // length of the tool_use input that produced a tool_result
	image: boolean
	persisted: boolean                // only a <persisted-output> preview entered the context
}

/** FACT. One distinct skill listing, shared by every thread that loaded it. */
interface Catalog {
	hash: string
	entries: readonly { name: string; chars: number }[]
}

/** FACT. A ranked link from a thread to a unit of work. */
interface Evidence {
	thread: ThreadId
	fromSeq: number
	ref: `ticket:${string}` | `pr:${string}` | `item:${string}`
	source: EvidenceSource
}
type EvidenceSource = 'orca_item_link' | 'dispatch_origin' | 'worktree_meta' | 'pr_link' | 'branch' | 'commit_trailer'

/** FACT, journaled. A copy of an Orca dispatch row that Orca may prune. */
interface Dispatch {
	id: string                        // ctx_<hex12>
	task: string                      // task_<hex12>
	run: string | null
	status: string
	failures: number
	retryOf: string | null
	originRef: string | null          // bot-item:<uid>
	worker: ThreadId | null
	coordinator: ThreadId | null
	join: 'exact' | 'preamble'
	firstSeen: number
	lastSeen: number
}

/** FACT. One plan-window reading. */
interface WindowSample {
	provider: Provider
	account: string                   // opaque hash of the login, never an email
	windowMinutes: 300 | 10080
	at: number
	usedPercent: number
	resetsAt: number
	source: 'codex_rollout' | 'statusline' | 'claude_json' | 'quota_rejected'
}
```

Why each type exists:

- `Thread` is the unit the prompt cache acts on. A main transcript and its subagents share a session but have separate caches, so cache metrics need the thread, and `sessionId` groups threads.
- `Request` is what providers bill.
- `Addition` is the only way to say what input money bought. Without it, skills and tools reduce to counts.
- `Catalog` stores each distinct skill listing once instead of one row per entry per thread.
- `Evidence` is many-to-many and ranked, so it cannot be a column.
- `Dispatch` and `WindowSample` are external facts that disappear if agent-ledger does not keep them.

Derived, never stored:

- **Cache break.** A fold over consecutive requests in a thread.
- **Skill use.** `Request.skill` plus `skill_body` and `skill_catalog` additions.
- **Tool call.** A `tool_result` addition with `callChars`.
- **Plan window.** A group of samples that share `resetsAt`.
- **Ticket.** A `ref` string.
- **Cost.** `price(snapshot, model, at) x tokens`.
- **Role** (coordinator, worker, bot chat). A property of a thread's dispatch rows.

Boundaries are strict. Only adapters know raw record paths such as `message.content[].tool_result` or `subagent_history_start_ordinal`. They parse, validate, and emit the types above. The engine is pure functions from `(facts, prices, calibration)` to results and never sees a provider record, a SQLite row, or an Orca type. `EVIDENCE_RANK` and the break-cause order are lookup tables, not conditional chains.

## 5. Metrics

Notation for request n in a thread: `P(n) = uncached + cacheRead + cacheWrite5m + cacheWrite1h` is the prompt, `R(n)` is cacheRead, `W(n)` is the cache write, `O(n)` is output. Every metric result carries `basis: 'exact' | 'allocated' | 'estimated'` per number and the price snapshot id.

### 5.1 Prices

`src/prices/<asOf>.json`:

```json
{
	"asOf": "2026-11-25",
	"source": "Anthropic list prices",
	"models": {
		"claude-opus-5-5": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite5m": 5, "cacheWrite1h": 8 },
		"claude-sonnet-5-5": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite5m": 2.5, "cacheWrite1h": 4 },
		"claude-fable-5-2": { "input": 8, "output": 40, "cacheRead": 0.2, "cacheWrite5m": 10, "cacheWrite1h": 16 },
		"claude-haiku-5-5": { "input": 0.1, "output": 0.5, "cacheRead": 0.01, "cacheWrite5m": 0.125, "cacheWrite1h": 0.2, "derived": ["cacheRead", "cacheWrite5m", "cacheWrite1h"],
			"largePrompt": { "above": 100000, "input": 0.5, "output": 2.5, "cacheRead": 0.05, "cacheWrite5m": 0.625, "cacheWrite1h": 1 } },
		"claude-fable-5-1": { "input": 10, "output": 50, "cacheRead": 0.25, "cacheWrite5m": 12.5, "cacheWrite1h": 20, "derived": ["cacheWrite5m", "cacheWrite1h"] },
		"claude-sonnet-5": { "input": 2, "output": 10, "cacheRead": 0.2, "cacheWrite5m": 2.5, "cacheWrite1h": 4, "derived": ["cacheRead", "cacheWrite5m", "cacheWrite1h"] },
		"claude-opus-4-8": { "input": 5, "output": 25, "cacheRead": 0.5, "cacheWrite5m": 6.25, "cacheWrite1h": 10, "derived": ["cacheRead", "cacheWrite5m", "cacheWrite1h"] }
	}
}
```

Values are $ per million tokens. Input, output, and cache-read prices come from Anthropic's published list prices. Fields listed in `derived` apply the general rule: writes cost 1.25x (5m) and 2x (1h) input, and reads cost 0.1x input on models without a stated read price. `doctor` marks costs that use a derived field. A model that is not in the table stays unpriced until a price is added. A snapshot may list only some models: a model missing from the dated snapshot takes the newest earlier one that lists it, then the oldest later one.

`src/prices/refresh.ts` adds snapshots between releases. Once a day the sync thread reads LiteLLM's public price list, keeps the entries of the `anthropic` and `openai` providers, and compares each with the newest known card. New models and changed prices go into `<ledgerHome>/prices.auto.json` as a snapshot dated that day, so the rules above price a new model's earlier usage and leave the dollars before a price change alone. An answer that fails, does not parse, or disagrees with more than half of the known prices is dropped, and the file stays as it was. On a shared date the bundled table wins.

`cost(r)` uses the newest snapshot with `asOf <= r.at`, the exact model id, and the `largePrompt` card when `P(r)` exceeds `above`. An unknown model or a `null` tier makes the cost `null`, never zero, and `doctor` counts it. The gpt-family models that appear inside Claude Code and Codex are priced from the OpenAI list in `src/prices/` when it has them (see v2-screens.md, "Prices"), and are unpriced otherwise. Codex requests set `uncached = input_tokens - cached_input_tokens` and write tokens to 0.

`doctor` checks the table against Claude Code's own `cost-state.modelUsage[*].costUSD`. A model whose median ratio drifts outside 0.99-1.01 fails the check.

### 5.2 Chars to tokens

There is no tokenizer. For request n, `appended(n) = P(n) - P(n-1) - O(n-1)` is the measured token count of everything that entered the context since request n-1. Prior output re-enters at about 1:1.

- When one addition entered, its tokens equal `appended(n)`. Basis `exact`.
- When several entered, `appended(n)` is split across them in proportion to `chars / ratio(kind, family)`. Basis `allocated`.
- At a thread's first request and right after compaction, each addition gets `chars / ratio`, and the remainder of the prompt is the `base` addition. Basis `estimated`.
- `ratio(kind, family)` is refit on every sync from single-addition steps of 2,000 chars or more. Typical fits are about 2.4 chars per token for tool results, 2.3 for user text, 2.6 for attachments, and 3.2 for skill bodies.
- Requests with `usageTrust: 'partial'` are excluded from fits and get `estimated` additions.

### 5.3 Band pricing (conservation)

At request n, sort the thread's live additions by `seq` and lay them along the prompt. A token at prompt offset x pays:

- the cache-read price if `x < R(n)`,
- the request's write tier price if `R(n) <= x < R(n) + W(n)`,
- the uncached input price otherwise.

An addition's cost at request n is its overlap with each band times the band's price. The costs of all additions sum exactly to the request's input-side cost. `ledger` closure, the share of input-side cost with an owner, is a `doctor` check that must stay above 99%.

Band pricing matters on partial breaks. The cache keeps the front of the prompt (system prompt, tools, skill catalog) and rewrites the tail. A flat pro-rata split would charge part of the partial-break waste to the cached front.

### 5.4 Prompt cache

- **Break.** Request n breaks when `L(n) = P(n-1) - R(n)` exceeds both 2,000 tokens and 5% of `P(n-1)`. The count barely changes between a 1% and a 50% threshold. A thread's first request is a cold start, not a break.
- **Rewrite.** `rewrite(n) = min(L(n), W(n) + uncached(n))`.
- **Waste.** `waste$(n) = rewrite(n) x (writePrice(tier(n)) - readPrice)`. Basis `exact` given prices.
- **Cause.** The first match in this table wins:

| Order | Cause | Test |
|---|---|---|
| 1 | `compaction` | a `compact_boundary` between n-1 and n |
| 2 | `model_switch` | `model(n) != model(n-1)` |
| 3 | `ttl_expiry` | gap greater than the TTL of n-1's write tier (5 min or 1 h) |
| 4 | `prefix_mutation` | a `deferred_tools_delta`, `mcp_instructions_delta`, `agent_listing_delta`, or `skill_listing` addition between n-1 and n |
| 5 | `unexplained` | none of the above |

Transcript timestamps are response times, and the TTL runs from the request start. A gap within 60 s of the TTL gets `confidence: low`.

- **Write split.** Every cache-write token is exactly one of cold start, growth, or rewrite.
- **TTL counterfactual.** For each thread class (main, subagent), `gross = sum of ttl_expiry rewrites whose gap falls between 5 min and 1 h, times (w5 - read)`, and `premium = (5m writes that were not rewrites) x (w1 - w5)`. The view recommends a TTL change only when `gross - premium > 0`. Claude Code reads `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`, `ENABLE_PROMPT_CACHING_1H`, and `FORCE_PROMPT_CACHING_5M` (found in Claude Code's binary; behavior untested). agent-ledger reports and never changes settings.
- **Idle resume.** A common target is main threads resumed after more than an hour idle. The view recommends compacting or starting a new thread before resuming a large idle one.

### 5.5 Tools and scripts

- **Frequency.** Calls per tool, per MCP server and tool, and per Bash program. The Bash key is computed in the adapter and is never the full command:
	1. Drop a leading `cd ... &&` and environment assignments.
	2. Skip one wrapper level: `npx X`, `bunx X`, `python3 -m X`, `node X`, `bash X`, `timeout N X`, and `pnpm run X` become `X` (`pnpm X` for the last).
	3. Take the basename of a path.
	4. Keep the result only if it matches `[A-Za-z0-9._-]{1,32}`. Otherwise the key is `other`.
	5. Set `piped: true` when the command contains a pipe.
- **Call cost.** `O(n-1) x callChars / chars of all non-thinking output blocks`. Basis `allocated`.
- **Result tokens.** From section 5.2.
- **Carry cost.** The band cost of the `tool_result` addition over every request from its `seq` to the end of its segment.
- **Amplification.** `carried tokens / own tokens`. Large Bash results are re-read many times, so they are the usual top case.
- **Persisted outputs.** Only the preview entered the context, so only the preview is counted. The full file size is shown separately.

### 5.6 Skills

- **Work under a skill.** The cost of requests whose `skill = s`. Basis `exact` for Claude. This is spend done while a skill was active, not overhead, and it is never added to the tax.
- **Body carry.** The band cost of `skill_body` additions for s, including `invoked_skills` re-injections after compaction.
- **Unused Skill Context Tax.** For each thread where catalog c lists s and s is not invoked in that thread: `bandCost(catalog addition) x chars(entry s) / chars(all entries of c)`. Summed over threads in range, split main against subagent. Entry chars are exact and vary by more than an order of magnitude between p10 and p90, so a count-based split would rank skills wrongly.
- **Dead weight.** Skills listed in at least 20 threads in range and invoked in none.
- **Name match.** `doctor` reports how many invoked names appear in their own thread's listing.
- **Codex.** The catalog is the `<skills_instructions>` message, so the tax works the same way. Skill use is a `<skill>` message, basis `estimated`.

### 5.7 Cost per ticket

Each request resolves to the highest-ranked `Evidence` whose `fromSeq <= seq` in its thread. A subagent thread inherits its parent's evidence at the spawning request. The rank table:

| Rank | Source | Basis |
|---|---|---|
| 1 | `orca_item_link` (item links a dispatch whose worker is this thread) | exact |
| 2 | `dispatch_origin` (`origin_ref: bot-item:<uid>`) | exact |
| 3 | `worktree_meta` (`linkedLinearIssue`, `linkedPR` for the thread's cwd) | exact |
| 4 | `pr_link` (`pr-link` record in the transcript) | exact |
| 5 | `branch` (`/\b([a-z]{2,6})-(\d+)\b/i` on `Request.branch`, upper-cased) | inferred |
| 6 | `commit_trailer` (a commit in the thread's cwd and time range names the key) | inferred, weak |

The Repos screen links sessions to PRs from this evidence (`pr_link` first, else the branch). The per-ref cost view (`work`, `explain ref`) and its unattributed row left the CLI with #95.

### 5.8 Orca orchestration

- **Role.** A thread is a worker when a dispatch names it as `worker`, and coordination when a dispatch or run names it as `coordinator` or creator. Bot chats are coordination. All other threads are plain.
- **Overhead ratio.** `coordination$ / worker$` per run and per bot.
- **Retry waste.** The cost of worker threads whose dispatch is another dispatch's `retryOf`, or that ended `failed`.
- **Idle-break waste.** TTL-break waste inside coordination threads. Coordinators wait on workers, so their caches expire.
- **Join basis.** `exact` for dispatches joined through `providerHandleChain`. `preamble` for pruned history, recovered by matching the labelled `task_<hex12>` and `ctx_<hex12>` ids in the first user record of a thread. Later user records also mention dispatch ids, but those are coordinator traffic and do not identify the thread's own dispatch. agent-ledger stores the ids, never the message text.

### 5.9 Plan windows

- **Codex.** `burn(r) = usedPercent(r) - usedPercent(previous request with the same resetsAt)`. Basis `exact` to the reported precision.
- **Claude.** Work per Claude login (the window samples carry its account). For each pair of consecutive samples in one window, `delta% = usedPercent(b) - usedPercent(a)`. Allocate `delta%` across the Claude-family requests between `a.at` and `b.at`, in proportion to their API-equivalent cost. When an interval has no local requests, `delta%` goes to an "other devices or unattributed" row. Intervals where more than one account has samples are `estimated`, because local requests do not say which account they used. Otherwise the basis is `allocated`.
- **Outside-use check.** Local spend cannot show use from claude.ai or another device inside an interval that also has local requests. `doctor` reports the share of intervals where `delta%` exceeds 1.5 times `windowRate x local $`, as a measure of that hidden use.
- **Window rate.** `windowRate = median(delta% / $)` over the trailing 7 days of intervals with local spend. It fills gaps without samples. It is fit per window (5 h and weekly) on the user's own data, so the dollar size of a window differs by plan.
- **Rejections.** A `quotaLimits` rejection pins the window at 100%.
- **Forecast.** Time to 100% at the burn rate (window percentage per hour over the trailing 60 minutes), compared with `resetsAt`.

## 6. Experience

### 6.1 CLI

`agent-ledger <command> [--since 7d|30d|all|<ISO>] [--until <ISO>] [--json]`

| Command | Output |
|---|---|
| `agent-ledger`, `summary [--harness claude\|codex]` | Spend and tokens by model and thread class |
| `sync [--rebuild]` | Reingest changed files, append the Orca journal, print counts |
| `doctor` | Coverage and trust: unpriced and derived prices, price check against `cost-state`, ledger closure, ratio fits, name match, unlinked subagents, journal age, age of the last statusline reading and of Claude Code's cached usage, parse errors (file and line only) |
| `statusline install \| uninstall [--dry-run]` | Wrap or restore the user's `statusLine` command in `~/.claude/settings.json` so each reading is recorded. `statusline record` is what the wrapped command runs |
| `tools [--by tool\|mcp]` | Calls, own tokens, carried tokens, amplification, $ |
| `skills` | Catalogs, listed and invoked skills, invocations (counts only) |
| `orca [--run ID]` | Orchestration tax per run and per bot |
| `windows [--provider claude\|codex]` | Burndown of the 5 h and weekly windows: used %, basis, current and average pace, sustainable pace, exhaustion time and used % at reset at each pace, the 5 h windows inside the weekly window, 5 h windows left before the weekly reset, window rate, outside-use share |
| `budget`, `budget set <usd>`, `budget set <amount> [--tokens] [--reset-day <1-31>]`, `budget clear` | Consumption of the open period against the cap (`budget.cap`, or `budget.monthlyUsd` as a dollar cap that resets on the 1st) in `config.json`: daily figures, average and 7-day cadence, projection at the reset, when consumption reaches the cap. Amounts take K, M or B (`600M --tokens --reset-day 15`) |
| `explain break <requestId>` | The evidence behind one cache break |

`waste`, `cache`, `work`, `explain ref`, `codex`, `skills --unused` and `tools --by program` left the CLI with the screens that used them (#95). Each prints its replacement and exits 2.

`--json` prints the view model the panel renders. Every number in JSON carries its `basis`. View models contain local paths, branch names, refs, and program names, so they stay on the user's machine. `--summary` prints aggregate numbers only, with no names, paths, or ids, and is the only output meant for pasting into PRs or issues.

### 6.2 Orca panel

One HTML panel, `id: "ledger"`, title "Agent Ledger", `icon: "gauge"`, entry `plugin/app/index.html`, built from the React app in `web/`. Its screens (Plan, Models, Sessions, Tools, Repos, Settings), filters, colors and basis marks are in [v2-screens.md](../design/v2-screens.md). The panel reads the snapshot parts and the `plan` request; the older `view` request answers only the summary, tools and skills views now (#95). The table keeps the views that remain in some form. `files.saveAs` exports a view's JSON.

The ledger views, as the CLI and the `view` request answer them:

| View | Question | Data |
|---|---|---|
| Context Amplification | Which tool results am I paying for again and again? | Per tool and Bash program: calls, own tokens p50 and p90, amplification, carry $. Top 20 single results by carry $ |
| Skill ROI and Dead Weight | Which skills earn their context? | Per skill: listed threads (main, subagent), invocations, work $, body carry $, tax $ |
| Orchestration Tax | What does coordination cost compared with the work? | Per run and per bot: coordination $, worker $, ratio, retry $, idle-break $ |
| Window Burn Forecast | Will I hit the 5h or weekly limit, and who is burning it? | Per provider and window: used %, reset time, burn rate, time to 100%, top threads by share, basis |

The status bar item shows the most urgent window and today's API-equivalent spend, for example `5h 62% · $38 today`, with `tone: warning` above 80% and `danger` above 90%. Pressing it runs `ledger.summary`.

The panel defaults to all repos. `workspace.readContext` gives the focused workspace's id but no path, so the worker resolves paths with `workspace.list` and matches threads by `cwd` prefix.

## 7. Alternatives rejected

| Alternative | Why it was rejected |
|---|---|
| Monorepo with `core`, `cli`, and `orca-plugin` packages | A panel import outside the plugin root fails `orca plugin check`. Fixing that needs a bundle step, a committed generated file, and a rebuild before `dev watch` sees a core change. `src/` as the plugin root needs none of these |
| Repo root as the plugin root | `node_modules/` and `test/` fixtures count toward the 2,000-file limit and break `orca plugin inspect` |
| Byte-offset resume | Needs parser state across runs at almost every boundary, cannot work on zstd, and saves very little per tick |
| Re-parsing per query, no cache | The full corpus takes seconds, and the status bar and panel query every minute |
| Stored cache events, skill observations, ticket costs, or daily rollups | They go stale when prices, thresholds, or ratios change. All are cheap pure functions over facts. The panel's snapshot rollups (v2-screens.md, "Speed") carry tokens and are rebuilt when the cache or the price table changes |
| Analytics in SQL views | Band pricing needs running order over a thread and versioned prices. It is short, testable TypeScript |
| `better-sqlite3`, DuckDB, a tokenizer package, or the `count_tokens` API | Native modules break across Electron and system Node. No local tokenizer matches Claude's. The API sends content off the machine. The usage delta already measures tokens |
| Parsing `api-request` and `api-request-blob` | Bodies are private. `shapeHash` and the base-keep-tail chain explain only a small share of waste |
| Fixed cache multipliers | Wrong on the models that carry the spend. They overstate the total by about half |
| Equal-share skill tax | Entry sizes vary more than tenfold between p10 and p90, so equal shares point at the wrong skills |
| Per-family regression or a p25 envelope for Claude windows | Both score worse on a time-ordered holdout than one dollar rate, and the envelope attributes only part of the burn |
| Hooks and `agent.listSessions` as sources | Hooks see only Orca terminals and duplicate transcripts. `listSessions` has no tiers, requests, or subagents |
| One panel per view | One activity-bar icon per view clutters the sidebar. One HTML panel with a view switcher draws charts and does not overflow |
| Scanning `SKILL.md` folders for the skill tax | Overstates the loaded catalog by about 10x. The transcript listing is what was paid for |

Wrapping the statusline was rejected at first, then adopted: see Statusline below.

## Statusline

Claude's plan percentages are not in the transcripts, but the statusline receives `rate_limits` on every update. Without it, Claude windows were exact only while a third-party tool such as CodexBar ran. Hooks are still not used.

- **Record.** `agent-ledger statusline record` reads the statusline JSON on stdin and appends one line to `<ledger home>/statusline.jsonl` (mode 0600): time, session id, model id and `rate_limits`. It never copies the cwd, the transcript path or any prompt text. It prints nothing, exits 0 on every error, and gives up on stdin after 2 s and on its lock after 1 s. A reading equal to the newest one is skipped unless that one is 2 minutes old, so the file holds a reading per change plus a heartbeat. A reading that repeats an older value of its reset after a higher one was stored is skipped too: a session that redraws its statusline from an older cached `rate_limits` would otherwise pass for the freshest reading. A lower value never stored before is kept, since a plan change can lower it. The reader applies the same rule. `sync` trims it to 30 days under the same lock.
- **Install.** The user runs `agent-ledger statusline install` by hand. It changes only `statusLine.command` in `<claude dir>/settings.json`: the new command hands the same stdin to `record` in the background (all output discarded) and to the original command, whose output and exit status are unchanged. The original text is kept between two marker lines inside the new command, so `agent-ledger statusline uninstall` restores it exactly and nothing else is stored. Every other byte of `settings.json` is kept when the old command appears once. A copy of the file as it was before the first install is saved beside it as `settings.json.agent-ledger.bak` and is never overwritten. The ledger never edits the statusline script itself and does not touch `subagentStatusLine`. Run `install` again after moving the checkout or changing the Node install: it rewrites only the record command.
- **Account.** The statusline JSON names no account. Readings belong to the Claude login in use: the hash of `accountUuid` in `~/.claude.json`. Plan shows only that login.
- **Source order.** Claude's windows come from these layers, most trusted first: the statusline, `cachedUsageUtilization` in `~/.claude.json` (`claude_json`), the OAuth usage API (optional and off by default), and the estimate from local spend. Per window the freshest reading wins, whatever its layer. At the same instant the statusline wins. With no reading the window is estimated. A usage API answer whose `five_hour` is null or has no `resets_at` is a reading that the 5 h window has not started: it is stored and read as the idle shape (0%, reset 5 h after the reading), so local use before it opens no window. `PlanData.windowsSource.claude` names the source of each window, and `windows` prints it as `source_5h` and `source_weekly`.
- **Limits.** Readings exist only while a Claude Code session is open and answering, for claude.ai Pro, Max and Ultra (Team and Enterprise are unverified). Use outside Claude Code shows up at the next response of a session. Samples are kept per distinct (window, reset, percent) and stamped with the last time that reading was seen.
