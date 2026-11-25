# 001: agent-ledger roadmap

Status: accepted (2026-11-25, owner approved all 10 arena defaults, dev plugin loaded for Orca journal capture, and private GitHub repo for PRs). This plan implements [001-design.md](001-design.md). Read the design first. Its sections are cited below as "design 5.3". Owner decisions are recorded in [001-arena-process.md](001-arena-process.md).

## Who this plan is for

Gemini 4 Neon implements every PR below, working in `poteto-mode` (`.agents/skills/poteto-mode/SKILL.md`). Each PR is small, ends in a check that runs against real artifacts, and leaves `main` working. Open each PR only after the previous one is merged. Never merge a PR without the owner's approval (`AGENTS.md`).

## Rules for every PR

1. **Name the data shape first.** Start each PR by writing or extending the types in `src/domain.ts`, then the functions. Design section 4 is the source of truth for names. Use the names from [GLOSSARY.md](../../GLOSSARY.md) and no synonyms.
2. **Keep adapters at the edge.** Only `src/adapters/*` reads raw records. The engine (`src/engine/*`) is pure: no `node:*` imports, no SQLite, no Orca types. Engine tests run on plain arrays.
3. **Use built-in modules only.** Runtime code imports `node:*` modules and relative `.ts` files. There are no npm runtime dependencies. Dev dependencies are `typescript` and `@types/node`. Use explicit `.ts` import extensions and erasable syntax only (no `enum`, no `namespace`, no parameter properties).
4. **Put each test where it can run.** Engine and adapter tests go in `test/` and run with `node --test`. Worker and panel tests import `orca/testing`, so they go in `src/plugin/*.test.ts(x)` and run with `orca plugin test src` (design 3.1).
5. **Keep private data out of the repo.** Tests use synthetic fixtures built by `test/fixtures/make.ts`. Never copy a real transcript, file name, path, branch name, ticket key, or prompt into a fixture, snapshot, or test name. Gitignore `.orca/` and `*.png` at every level.
6. **Never store content.** Adapters keep lengths, counts, tool and skill names, and ids. They never keep message text, tool input or output text, or Orca text columns (design 3.3). Parse errors record the file, line, and error name only, never `e.message` (design 3.4). Every PR that adds an adapter adds a sentinel test: a fixture holding the string `SENTINEL-PRIVATE` in every text field, and an assertion that the string appears in no cache row, journal line, view model, log line, or error output.
7. **Test behavior.** Each test asserts what a CLI user or a view-model consumer sees: a number, a row, a basis badge. Do not assert calls to private helpers.
8. **Prove it on the real thing.** Each PR's "Real check" gives the command and the expected value with ±10% tolerance, measured on 2026-11-25. Data grows, so a value above the range can be correct. Explain any miss before you open the PR (`principle-explain-the-number`). Paste only `--summary` output into the PR description, never `--json` (design 6.1).
9. **Label every number.** Every number in a view model carries `basis: 'exact' | 'allocated' | 'estimated'`. A missing price is `null`, never 0.
10. **Use the real Orca API only.** Before you use a host method, component, prop, or manifest field, find it in `orca skills get orca-plugin-authoring --reference references/<file>.md`. Guard host methods newer than `engines.orca` with `orca.host.has`.

## Phase 0: scaffold and perishable data

### PR 1: scaffold and load proof

**Goal.** Prove that one source tree runs as the CLI and as an Orca plugin worker and panel, before any analytics exist.

**Scope.**

- `package.json` at the repo root: `"type": "module"`, `"bin": { "agent-ledger": "src/cli.ts" }`, `"engines": { "node": ">=24" }`, dev dependencies `typescript` and `@types/node`, and scripts `pretypecheck` (`orca plugin types src`), `typecheck` (`tsc -p .`), and `test` (`node --test test/`).
- `tsconfig.json`: `strict`, `noEmit`, `erasableSyntaxOnly`, `allowImportingTsExtensions`, `typeRoots: ["./src/.orca/types", "./node_modules/@types"]`, and `types` set to the Orca entries in `src/.orca/types` plus `"node"` (design 3.1).
- `src/orca-plugin.json`: `manifestVersion: 2`, `id: "agent-ledger"`, `name: "Agent Ledger"`, `version: "0.1.0"`, `description`, `pluginApi: 1`, `engines.orca: ">=1.4.248"`, `execution: "trusted-worker"`, `main: "plugin/worker.ts"`, one panel `{ "id": "ledger", "title": "Ledger", "icon": "gauge", "entry": "plugin/panel.tsx", "ui": "components" }`, one status bar item `{ "id": "burn", "text": "ledger", "icon": "gauge", "command": "ledger.summary" }`, one command `ledger.summary`, and capabilities `[{ "kind": "storage:own" }, { "kind": "agent:read" }, { "kind": "workspace:read" }]`. Leave out `publisher`.
- `src/domain.ts` with the branded ids from design section 4.
- `src/runtime.ts` exporting `probe()`: the Node version, an in-memory `node:sqlite` open and close, a `zlib.zstdDecompressSync` round trip, a `node:worker_threads` round trip, and a write through a `{ readOnly: true }` handle that must throw.
- `src/cli.ts` with `--version` and `doctor --runtime`, which prints `probe()`.
- `src/plugin/worker.ts` handles `ledger.ping` with `probe()` and registers `ledger.summary` (returns a fixed string for now). `src/plugin/panel.tsx` renders the ping result in a `KeyValue`. `src/plugin/protocol.ts` declares both. `src/plugin/panel.check.ts` has one scenario. `src/plugin/worker.test.ts` mounts the worker and calls `ledger.ping`.
- `test/lint-imports.test.ts`: no import under `src/` resolves outside `src/`, and the import graph of `src/plugin/panel.tsx` reaches no `node:*` module.
- `.gitignore` additions: `.orca/` and `*.png`.

**Real check.**

- `npm run typecheck` and `npm test` pass.
- `orca plugin validate src --json`, `orca plugin check src --json`, and `orca plugin test src --json` exit 0.
- `npm link`, then `agent-ledger --version` and `agent-ledger doctor --runtime`. The probe reports Node 24 or newer and `ok` for sqlite, zstd, worker threads, and the read-only write refusal.
- **Owner gate.** Ask the owner to approve the live load. `orca plugin dev watch src --check --shot /tmp/agent-ledger-shots --json` exits 3 with `approval_required` until they approve. After approval, `orca plugin dev request src ledger.ping --json` must report Node 24.x and `ok` for every probe from inside Orca. Read the shot PNG and confirm the panel shows the values.

### PR 2: Orca journal

**Goal.** Stop losing Orca dispatch history. Orca prunes `orchestration.db`, so every week without this PR loses data for good (design 1.4).

**Scope.**

- `Dispatch` type in `src/domain.ts` (design section 4).
- `src/adapters/orca.ts` opens each database with `new DatabaseSync(path, { readOnly: true })`. Note the capital O. The lowercase `readonly` is silently ignored and allows writes [M]. It selects only allowlisted columns by name (design 3.3), never `SELECT *`:
  - `orchestration.db`: `dispatch_contexts`, `tasks`, `runs`.
  - `agent-session-domain.db`: `agent_session_records.record_json`, keeping only `providerHandleChain[].handle.{provider, sessionId, threadId}`, to map the Orca session ids to provider session ids.
  - `bot-work.sqlite` and `bot-items.sqlite` `item_links`: `kind` and `ref` only.
- `src/store.ts` journal writer: appends one NDJSON line per dispatch, task, or run row whose allowlisted content hash changed since the last line for that id. File `~/.agent-ledger/journal/orca-YYYY-MM.ndjson`. Takes the lock file before it writes. Honors `AGENT_LEDGER_HOME`.
- `agent-ledger sync --orca` runs the snapshot. The worker runs it on activate and every 10 minutes.
- Fixture: `test/fixtures/make.ts` builds small synthetic copies of the three Orca databases with `node:sqlite`. Every text column holds `SENTINEL-PRIVATE`.

**Tests.** An unchanged fixture appends nothing on the second snapshot. Changing one dispatch status appends exactly one line. A row deleted from the fixture stays in the journal. Every key in every journal line is in the allowlist. `SENTINEL-PRIVATE` appears in no journal line. Two writers at once produce no duplicate lines.

**Capture cadence.** The journal only grows while something runs the snapshot. The plugin must stay loaded between PRs (`orca plugin dev load src`, with owner approval), or the owner must choose another schedule. That choice is an owner decision in [001-arena-process.md](001-arena-process.md).

**Real check.** `AGENT_LEDGER_HOME=/tmp/al agent-ledger sync --orca --summary` reports about 30 dispatches and about 24 joined to a provider session. A second run appends 0 lines. `grep -cE 'task_title|display_name|spec|result|body|subject|last_failure|last_error|termination_reason|start_options|reason' /tmp/al/journal/*.ndjson` prints 0 for every file. Restart Orca and confirm that the loaded plugin appends a new snapshot within 10 minutes.

## Phase 1: Claude core

### PR 3: Claude threads, requests, prices, and the first tab

**Goal.** The first real number: API-equivalent cost per model and per thread class, matching Claude Code's own `cost-state`, visible in the CLI and in Orca.

**Scope.**

- Types `Thread`, `Request`, and `WindowSample` in `src/domain.ts`.
- `src/adapters/claude.ts`: discovers main, subagent, and workflow files under `~/.claude/projects`. It skips lines by type prefix before `JSON.parse` (design 3.4) and skips `<synthetic>` records. It emits one `Thread` per file and one `Request` per `message.id` per file, keeping the last record's usage. It reads `agent-*.meta.json` for `parent.toolUseId` and `agentType`, sets `usageTrust: 'partial'` for non-`claude-*` model ids, and normalizes model ids by stripping `[1m]` and `-YYYYMMDD`.
- `src/engine/dedupe.ts`: marks replays across threads (design 3.4).
- `src/prices/2026-11-25.json` exactly as design 5.1, and `src/engine/cost.ts`.
- `src/views.ts` with the first view model, `summary`: tokens by tier, $ by model and thread class, unpriced and derived-price counts.
- CLI: `agent-ledger sync` (full scan in memory, no SQLite yet), `agent-ledger summary [--json|--summary]`, and `agent-ledger doctor` with the price check against `cost-state`.
- Plugin: the worker answers `view` with `summary`, and the panel shows it in one `Table` with basis badges. This is the second renderer of the same view model. Sync runs off the request path (design 3.5).

**Fixtures.** A generated main thread with split content blocks that share a `message.id`, a subagent thread with `meta.json`, a forked thread that repeats ids, a gpt-family request, a `<synthetic>` record, and a torn last line.

**Tests.** Split blocks count once with the last usage. Forked copies are replays and excluded from $. An unknown model prices to `null` and appears in `doctor`. The Haiku `largePrompt` card applies above 100k prompt tokens. A torn line records file, line, and error name only. The sentinel test passes.

**Real check.** `agent-ledger doctor --summary` reports about 61.3k Claude-family requests (about 66.6k for all models in Claude transcripts) and price ratios against `cost-state` with median 1.00 for Opus 5.5 and Sonnet 5.5. `summary --summary` reports about $4.2k API-equivalent for Claude-family requests since 2026-07 (design section 2). A full sync finishes in under 15 s. `orca plugin test src` and `check src` pass, and the panel's total equals the CLI's.

### PR 4: cache breaks

**Goal.** Answer owner question 2: how often cache is lost, why, and what each loss costs.

**Scope.**

- `Request.segment` from `compact_boundary` records.
- `src/engine/breaks.ts`: break detection, rewrite, waste, the cause table, the write split, the TTL counterfactual, and the idle-resume list (design 5.4). The cause order is a lookup table.
- View `cache`, CLI `agent-ledger cache`, and `explain break <requestId>`. Panel tab Cache Break Autopsy.

**Fixtures.** Threads with a hit chain, a partial TTL break after a 20-minute gap on the 5m tier, a 2-hour gap on the 1h tier, a compaction, a model switch, and a listing delta.

**Tests.** Each fixture break gets the right cause and waste. A gap 59 s past the TTL gets `confidence: low`. The counterfactual recommends nothing when net is negative.

**Real check.** `cache --summary` reports about 420 breaks. About 78% of them are partial by count and carry about 76% of waste. TTL expiry carries about 85% of waste. The write split is about 61% growth, 28% rewrite, and 11% cold start. The subagent 1h counterfactual has a negative net (design section 2).

### PR 5: additions and band pricing

**Goal.** Answer owner question 5: which tool results are re-paid, and how much.

**Scope.**

- `Addition` type. The adapter emits additions for tool results (with `callChars`, `toolUseId`, `image`, `persisted`), user text, skill bodies, injected attachments, and compaction summaries. Lengths only. The Bash program key follows design 5.5.
- `src/engine/ledger.ts`: `appended(n)`, exact, allocated, and estimated token assignment, ratio fitting, and band pricing (design 5.2 and 5.3).
- `src/engine/tools.ts`, view `tools`, CLI `agent-ledger tools [--by tool|program|mcp]`. Panel tab Context Amplification.
- `doctor` adds ledger closure and the fitted ratios.

**Tests.** A single-addition step gets exact tokens. Two additions split by chars and ratio. Band pricing puts a partial break's rewrite on the tail additions and leaves the front at the read price. The sum of addition costs equals the request's input-side cost in every fixture. A Bash command starting with a home-folder path yields a basename key, and an unclean token yields `other`.

**Real check.** `doctor --summary` reports ledger closure of 99% or more and a tool-result ratio near 2.35 chars per token for Claude models. `tools --summary` shows Bash results near 35% of context tokens with about 60x amplification (design section 2).

### PR 6: skills

**Goal.** Answer owner question 1: which skills cost the most, and which cost context without being used.

**Scope.**

- `Catalog` type. The adapter parses `skill_listing` content into entries (name and chars), stores each distinct listing once by hash, and emits one `skill_catalog` addition with `key = hash`. The parsed entry names must equal `names[]`. `doctor` counts mismatches.
- `src/engine/skills.ts`: work $, body carry $, Unused Skill Context Tax, and dead weight (design 5.6). View `skills`, CLI `agent-ledger skills [--unused]`. Panel tab Skill ROI and Dead Weight.

**Tests.** A thread that lists three skills and invokes one charges tax to the other two in proportion to their entry chars. A listing shared by two threads is stored once.

**Real check.** `doctor --summary` reports about 199 distinct catalogs and a 100% entry match against `names[]`. `skills --summary` shows the catalog near 6% of context tokens, about two thirds of that in subagent threads (design section 2).

### PR 7: SQLite cache and incremental sync

**Goal.** Make queries fast enough for the panel and the status bar.

**Scope.**

- `src/store.ts`: the `cache.db` schema for `Thread`, `Request`, `Addition`, `Catalog`, `Evidence`, `WindowSample`, and `source_file(path, provider, size, mtime, parsedAt)`, plus a `schema_version` row. A version mismatch rebuilds.
- `src/sync.ts`: whole-file reingest for files whose `(size, mtime)` changed, one `BEGIN IMMEDIATE` transaction per file, with `busy_timeout`. The journal is read as a source.
- `agent-ledger sync --rebuild` builds `cache.db.tmp` and renames it. Open handles reopen on an inode or `schema_version` change (design 3.3).
- `--no-cache` on every query command runs the in-memory path from PR 3 to PR 6.

**Tests.** A rebuild and an incremental sync after appending lines to a fixture produce identical view JSON. Truncating a file replaces its rows. A rebuild while another handle is open leaves that handle reading the new file after reopen.

**Real check.** Cold `sync --rebuild` finishes in under 30 s. A second `sync` with no changes finishes in under 1 s. In the same run, `cache --json` and `tools --json` equal `cache --json --no-cache` and `tools --json --no-cache`. Compare them with `diff` and paste only the result line.

### PR 8: Top Waste Drivers

**Goal.** One screen that says what to change first.

**Scope.** `src/engine/waste.ts` ranks the recommendation of every existing view by net $ per week. Bare `agent-ledger` prints it. `--since` and `--until` work on every command. Panel tab Top Waste Drivers, first in the tab order.

**Real check.** `agent-ledger --summary` lists idle main-thread resumes, Bash result amplification, and unused skill tax with net $ and basis, and no TTL switch (design 5.4).

## Phase 2: Orca plugin polish

### PR 9: status bar, events, and shots

**Goal.** The plugin is useful without opening the CLI.

**Scope.**

- Worker: sync on activate, on `agent.status.changed` with `state: "done"` (debounced 5 s), and every 60 s, always off the request path. Post `ledger.changed` after each sync. Add `contributes.events: [{ "on": "agent.status.changed" }]`. Page every answer to stay under 1 MiB.
- Status bar: `statusBar.update` with the most urgent window, or today's $ before PR 13 (design 6.2). `ledger.summary` returns the same line as text.
- Panel: range `Select`, workspace `Select` (paths from `workspace.list`, design 6.2), keyed atoms for UI state, and an export button that calls `files.saveAs`.
- `panel.check.ts` scenarios: empty, loading, and a populated fixture for each tab.

**Tests.** `mount` the panel with a mock host for each scenario. `mountWorker` the worker, emit `agent.status.changed`, and assert that a sync ran and `ledger.changed` was posted.

**Real check.** `orca plugin validate`, `check`, and `test` on `src` exit 0. With Orca hidden, `orca plugin shot <plugin-key> --panel ledger --theme light --width 360 --out /tmp/agent-ledger-shots/light.png` and the same with `--theme dark` report `themeApplied: true`. Read both images and confirm that tables fit and badges read. The panel's numbers equal the CLI `--json` output for the same range.

## Phase 3: attribution to work

### PR 10: cost per ticket

**Goal.** Answer owner question 3 with exact and inferred dollars kept apart.

**Scope.** The `Evidence` type. Adapters emit evidence from Orca item links, dispatch `origin_ref`, `worktreeMeta`, transcript `pr-link` records, request branches, and commit trailers. For trailers, run `git log` with `child_process.execFile` in the thread's cwd and keep only keys and timestamps. `src/engine/work.ts` holds the rank table (design 5.7). View and CLI `work [REF]`, `explain ref <ref>`. Panel tab Ticket Unit Economics.

**Tests.** A request after a mid-thread branch switch moves to the new ref. A subagent inherits its parent's ref. Conflicting exact sources show the higher rank and a conflict flag. Unattributed spend is a row.

**Real check.** `work --summary` reports the exact, inferred, and unattributed shares of spend. Spot-check one ref with `explain ref` on your screen, and do not paste its name into the PR.

### PR 11: orchestration tax

**Goal.** Answer owner question 4.

**Scope.** Roles from the journal (design 5.8). Preamble recovery for pruned dispatches: match the labelled `task_<hex12>` and `ctx_<hex12>` ids in a thread's first user record only, store only the ids, and set `join: 'preamble'`. `src/engine/orca.ts`. View and CLI `orca [--run ID]`. Panel tab Orchestration Tax.

**Real check.** `orca --summary` joins about 24 dispatches exactly and about 66 by preamble, about 42 of them absent from `orchestration.db` (design 1.4). Coordination and worker $ per run add up to the run's total.

## Phase 4: plan windows and Codex

### PR 12: Claude plan windows

**Goal.** Answer the plan-window part of owner question 6 for Claude, which carries most of the spend.

**Scope.** `WindowSample` from CodexBar history (read only `history/*.json`, never account snapshot files) and `quotaLimits` rejections. `src/engine/windows.ts`: per-account allocation, the window rate, the burn rate, the forecast, and the outside-use check (design 5.9). View and CLI `windows`. Panel tab Window Burn Forecast with `Progress` and `RelativeTime`. The status bar shows the most urgent window.

**Tests.** Allocation of a fixture interval sums to its delta. An interval with no local requests goes to the unattributed row. Overlapping accounts make the interval `estimated`. A rejection pins 100%.

**Real check.** `windows --summary` reports a Claude 5h window rate near 0.8 %/$, a weekly rate near 0.12 %/$, and the outside-use share. `doctor --summary` reports the age of the oldest CodexBar sample.

### PR 13: Codex adapter and Codex windows

**Goal.** Add the second largest source and its exact window telemetry.

**Scope.** `src/adapters/codex.ts` for `.jsonl.zst` (with `zlib.zstdDecompressSync`), plain `.jsonl`, `multica-sessions`, and Orca's `codex-runtime-home`. Requests come from `token_count` deltas. Requests below `subagent_history_start_ordinal` are stored and marked as replays (design 3.4), and events with an unchanged total count once. The model comes from the preceding `turn_context`. Additions come from tool outputs and `<skills_instructions>`. `thread_source` becomes `Thread.source`. `rate_limits` become `WindowSample` rows with `source: 'codex_rollout'`.

**Tests.** A fixture fork replays parent history, and the replay is excluded from $. Duplicate totals count once. Cached input moves out of `uncached`. Codex burn per request equals the `used_percent` delta.

**Real check.** `summary --summary` reports about 62k Codex requests, about 7.8B input tokens with about 96% cached, and gpt-family costs as `null` until the owner supplies prices (design 1.2). `windows --summary` shows Codex 5h and weekly windows with basis `exact`.

## Phase 5: optional, only on owner request

- A Gemini and Antigravity adapter. Done in `docs/process/003-tools-plan.md` as P8 (`src/adapters/antigravity.ts`).
- A statusline tee that wraps the owner's existing `statusLine` command, appends `rate_limits` to the journal, and passes stdin and stdout through unchanged.
- An HTML panel for a time chart, if a table proves insufficient.

## Order and dependencies

| PR | Depends on | Answers |
|---|---|---|
| 1 | none | load proof |
| 2 | 1 | stops data loss |
| 3 | 1 | question 6 (tokens, $), first tab |
| 4 | 3 | question 2 |
| 5 | 4 | question 5 |
| 6 | 5 | question 1 |
| 7 | 6 | speed |
| 8 | 7 | question 7 |
| 9 | 8 | question 7 in Orca |
| 10 | 2, 7 | question 3 |
| 11 | 10 | question 4 |
| 12 | 7 | question 6 (Claude windows) |
| 13 | 7 | Codex coverage and Codex windows |
