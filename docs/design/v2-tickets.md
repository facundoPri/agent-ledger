# v2 panel: tickets

Status: approved by the owner on 2026-11-27, with the answers in [v2-screens.md](v2-screens.md), "Owner answers of 2026-11-27". Each ticket below is one Linear sub-issue of the v2 parent and one PR. The Linear title starts with the code used here (`W0-a`, `W1-f`, …). Order and file ownership are set so PRs in the same wave never touch the same source file.

**The one shared file.** Every UI PR rebuilds `src/plugin/app/` (the committed panel build that `check:panel` compares), so two UI PRs in flight always conflict there. Screen PRs are built in parallel but merge one at a time. After rebasing on `main`, the author runs `npm run build:panel` and commits the result. That file is generated, so the conflict needs no judgment. No source file is shared.

**Models (owner's split).** UI is written by Opus, with a Sonnet visual QA pass after each screen. Logic and extractors go to Sonnet, with Opus for the worker thread (concurrency). Review per AGENTS.md.

**Real-data check.** Every ticket names its check. Paste only `--summary` output in the PR.

## Waves at a glance

| Wave | Tickets | Blocked by |
|---|---|---|
| 0 | W0-a, W0-b, W0-c, W0-d | nothing |
| 1 | W1-a, W1-b, W1-c, W1-d, W1-g | W0-b (W1-g: nothing) |
| 1 | W1-f | W0-a, W0-b |
| 1b | W1-e | W1-d (both edit `src/sync.ts`) |
| 1c | W1-h | W1-e (edits `src/sync.ts` and `src/adapters/subscriptions.ts`) |
| 2 | W2-a … W2-f | W0-c, W0-d, W1-f, plus the data rows in the table |
| 3 | W3-a | wave 2 |
| 3 | W3-b | wave 2, W1-h (both edit `src/cli.ts`) |

## Wave 0: foundations (parallel)

### W0-a. Move sync off the request thread and stop dropping caches

Why: the measured cause of slow screen changes (ground truth Q10). A sync tick blocks the worker's event loop for 8 to 11 s, and the range cache is cleared every 60 s even when nothing changed.

Files: `src/plugin/worker.ts`, `src/runtime.ts`, new `src/plugin/sync-thread.ts`, `src/plugin/worker.test.ts`, `test/runtime.test.ts`.

Acceptance:
- Sync and view building run in a `node:worker_threads` thread. The request handler reads the last immutable result and never waits on a sync.
- A tick whose `cache.db` identity did not change keeps every cached view (no `rangeViewCache.clear()`).
- The worker stops precomputing the Waste, Cache and Work views for the panel. The CLI keeps them until W3-b.
- Measured with the dev bridge on real data during a sync with changed files: `ledger.ping` p95 under 50 ms (today up to 11.6 s blocked).
- Works on Electron Node 24 under `orca plugin dev` (worker threads inside a trusted worker are unverified today, see v2-screens.md, Not verified).

Model: Opus (concurrency).

### W0-b. Schema for the v2 facts

Why: the extractors in wave 1 need columns to write into, and they must not all edit `store.ts`.

Files: `src/domain.ts`, `src/store.ts`, `test/sqlite-cache.test.ts`, `GLOSSARY.md`.

Acceptance:
- `CACHE_SCHEMA_VERSION` bumps and a rebuild fills the new columns with `NULL`.
- New nullable columns: `request.effort`, `request.thinking_ms`, `thread.repo_key`, `thread.repo_resolution` (`git | orca-path | none`), `thread.worktree`, `tool_span.cls`, `tool_span.mcp_tool`, `tool_span.chain`, `tool_span.shape`, `tool_span.permission_source`, `skill_invocation.via` (`tool | slash`), `window_sample.limit_id`, `window_sample.plan_type`, `window_sample.credits_json`, `window_sample.source` (`codex | codexbar | statusline`).
- Domain types carry the same optional fields, and `store.ts` writes whatever the adapters set. No adapter changes here.
- `Provider` gains `opencode` (and `pi` for later), so W1-e never edits `domain.ts`.
- GLOSSARY.md gains Repo, Others, Harness, Subscription, Effort, Role, Cache break, Context history, Drill-down (terms in v2-screens.md, Glossary).

Model: Sonnet.

### W0-c. Panel shell: one navigation row, global filters, old screens out

Why: the owner's "casi dos filas de tabs/botones arriba" and the three screens that go.

Files: `web/src/app.tsx`, new `web/src/shell/*` (nav, filter bar, filter sheet, money/tokens toggle, URL state, hash routes), new `web/src/screens/{plan,models,sessions,tools,repos,settings}.tsx` as stubs, delete `web/src/views/ledger.tsx`, `web/src/components/ranked-bars.tsx`, `web/src/components/ui/{chart,select,toggle,toggle-group,tooltip,dropdown-menu}.tsx` when unused, `web/src/data/*`, `package.json` (drop `recharts`, unused `radix-ui` parts), `test/panel-bundle.test.ts`, `web/src/views/ledger.test.tsx`.

Acceptance:
- One segmented control with Plan, Models, Sessions, Tools, Repos. At 360 px it fits on one line with no truncation.
- Hash routes: `#<screen>`, `#sessions/<id>`, `#sessions/<id>/req/<idx>`, `#sessions/<id>/call/<spanId>`, `#settings`. Back walks them in order.
- At 900 px and wider: range, repo and harness are three direct controls on the same row, and `$ | Tokens` sits at the end. Under 900 px: a second row with the filter summary (opens a bottom sheet built on `<dialog>`) and `$ | Tokens`.
- Range: presets This month (default), Last month, Last 2 months, Previous 2 months, 7 d, 30 d, 90 d, All time, plus exact from/to dates.
- Repo: All, each repo with its spend in range, then Others. Harness: checkboxes listing each harness's subscriptions.
- Waste, Cache and Tickets are gone from the panel. No refresh button and no "…" menu. The footer holds freshness and a Settings link.
- Text rule (v2-screens.md, "Text"): screen titles only, no subtitles; the shell exposes one `Basis` mark that requires its explanation and opens it on hover and on tap (tested with touch at 360 px), and nothing for free prose. Dotted underline means "has an explanation"; links use a chevron.
- `test/panel-bundle.test.ts` adds a 600 KB budget for `app.js` (today 875 KB) next to the 1 MiB limit.
- Each stub screen renders its title with fixtures. Screenshots at 360 and 1200 px, light and dark, with no horizontal overflow.

Depends on: nothing for the shell. Reads the snapshot from W1-f once it lands; until then it reads a fixture snapshot.

Model: Opus. Sonnet QA.

### W0-d. Chart kit and the model palette

Why: every screen uses the same marks, and Recharts costs 442 to 458 KB minified (measured twice in the arena).

Files: new `web/src/charts/*` only (meter, time chart with even-pace line and gap bar, stacked columns, small multiples, stacked area, heatmap grid, packed lanes, segmented bar, palette), new `web/src/charts/*.test.tsx`.

Acceptance:
- SVG and CSS only, no new dependency. Colors from tokens validated with the dataviz palette script in light and dark. One color means one thing (harness, model, and time kind each own a palette).
- One model palette module used by every screen: five slots, the same hex in both themes, given by tokens in the current filter, ring for the rest. Every pair passes the color-blind floor, not only stack neighbors (round 3b: opus against fable failed at 5.7 in legends and the timeline). A model gets a slot only above 1 % of the filter. Stacked charts order series so adjacent segments are the pair with the best color-blind separation, draw a 1 px surface-colored edge between segments, and label segments directly when they fit. A test runs the validator over all pairs and fails on the floors in v2-screens.md, "Colors".
- Charts render nothing until they have a non-zero width and keep the last width when the panel collapses (the round 2 bug: a width of 0 unmounted the timeline).
- Each chart has a test that renders it from fixture data.

Model: Opus.

## Wave 1: data (parallel, after W0-b unless stated)

### W1-a. Claude adapter: effort, thinking time, command classes, slash skills

Files: `src/adapters/claude.ts`, `test/claude-core.test.ts`, `test/fixtures/make.ts`. Imports the classifier from `src/engine/command-class.ts` (W1-c); whichever lands first creates it, and the other only imports it.

Acceptance:
- `request.effort` = `perTurnEffort ?? effort`, `unknown` when missing (old CLI, proxied GPT models). Real check: effort known on at least 93 % of Claude requests (prototype scan: 93.2 %, ground truth: 99.3 % of Claude-model messages; explain the gap in the PR).
- `request.thinking_ms` from `thinkingDurationMs`.
- `tool_span.cls`: Bash classified by command shape, skipping `cd`, `export`, assignments and `for/while/until`, with `browser` for ego-browser, agent-browser and playwright. `chain = 1` when the command has `&&`, `;` or `|`. `tool_span.shape` keeps program, subcommand and flags only (what the call drill-down shows). Real check: class `other` under 1 % of Bash calls (ground truth: 0.2 % with this classifier, 14.9 % today).
- Slash commands of skills write `skill_invocation` rows with `via = 'slash'`.
- A `SENTINEL-PRIVATE` fixture proves no command text beyond the class and shape is stored: no paths, no arguments, no prompt text.

Model: Sonnet.

### W1-b. Claude timeline: MCP tool name and permission waits

Files: `src/adapters/claude-timeline.ts`, `test/timeline-facts.test.ts`.

Acceptance: `tool_span.mcp_tool` keeps the tool name (`save_issue`, not only `mcp:claude_ai_Linear`); `permission_source` set when a human approved, with the wait in ms (the call drill-down shows it). Real check: MCP spans with a tool name equal MCP spans (2,376 in the ground truth).

Model: Sonnet.

### W1-c. Codex adapter: effort and plan facts

Files: `src/adapters/codex-parse.ts`, `src/adapters/codex.ts`, `test/codex-adapter.test.ts`.

Acceptance:
- `request.effort` from `turn_context.effort` (adds `max` and `ultra`). Real check: effort known on at least 99 % of Codex requests (ground truth 99.6 %).
- `window_sample.limit_id`, `plan_type`, `credits_json`, `source = 'codex'`. A sample with `primary == null && secondary == null` stores no window.
- `tool_span.cls` and `shape` for Codex shell calls with the same classifier as W1-a (shared in a pure `src/engine/command-class.ts` created here). Today 100 % of the class `exec` (18,995 calls) is Codex's shell wrapper and tops the Tools ranking [M].

Model: Sonnet.

### W1-d. Repo and worktree per session

Files: `src/engine/project.ts`, `src/adapters/git.ts`, `src/repo-roots.ts`, `src/sync.ts`, `src/github-sync.ts`, `test/workspace-and-status.test.ts`, `test/github-prs.test.ts`.

Acceptance:
- `thread.repo_key` by the chain git common dir + remote, git without remote, Orca `workspaces/<repo>/<worktree>` path, else Others. `repo_resolution` says which step matched.
- `git` results are cached by (cwd, mtime of `.git/HEAD`), so a tick with no changed repos spawns no `git` (today `syncCache` spends 1.5 to 2.1 s on it).
- The GitHub repo list comes from resolved repos with a GitHub remote, not only `config.json`; `config.json` stays as an override.
- Session to PR: `pr-link` evidence first, then the session's branch against the PR `headRefName` (today the join does not exist; ground truth Q8). Real check: PR-linked share of Claude spend reported (ground truth 39 %).
- Real check: repo-resolved share of Claude spend at least 90 % (ground truth 93.0 %, prototype 90.7 %); Others share of sessions reported.

Model: Sonnet.

### W1-e. Subscriptions found on this machine

Wave 1b: after W1-d, because both edit `src/sync.ts`.

Files: new `src/adapters/subscriptions.ts`, new `src/adapters/opencode.ts`, `src/sync.ts` (register opencode), `src/plan-cli.ts`, `test/plan-windows.test.ts`, new `test/subscriptions.test.ts`. Pi is left for later: 10 files on this Mac, last used 2026-10-27.

Acceptance:
- One `Subscription` per (harness, account, limit bucket): Claude from `~/.claude.json` `oauthAccount` (label from plan type and tier only, never the email), Codex from `rate_limits.plan_type`, Antigravity from CodexBar, opencode (pay per token, its own cost).
- `kind`: `windows` when any window sample exists in the last 14 days, `monthly` when the user set a monthly cap (the existing `budget set` and the Plan cap form) and the provider has no windows, else `payg`. The enterprise case is only tested with a fixture (no real sample exists on this Mac; the owner confirmed fixtures on 2026-11-27).
- Inactive (no activity in 30 days) is a flag, not a removal.

Model: Sonnet.

### W1-f. Snapshot endpoint and session detail

Files: new `src/engine/snapshot.ts` (pure), new `src/engine/session-detail.ts` (pure), `src/plugin/protocol.ts`, new `src/plugin/snapshot-handler.ts`, `src/plugin/sync-thread.ts` (one registration line), `test/snapshot.test.ts`, new `test/session-detail.test.ts`.

Acceptance:
- `panels.handle('snapshot', { part, version })` returns one part of the v2 snapshot: `core` (`daily`: day × harness × subscription × model × effort × role × repo, tokens by kind and requests; `subscriptions`; `coverage`), `hourly` (90 days, same grain, so Plan can color a window by model), `tools` (`toolDaily`: day × harness × repo × class, calls, ms, errors, chained calls, context cost, a 16-bucket log histogram of durations; plus the 50 slowest calls in range with session id and span id), `skills` (`skillDaily` with invocations and active-window histograms from `request.skill` runs), `repos` (`prDaily`), `sessions` (a summary row per session, with cache read, cache write and break count). Each part carries `version` (cache identity + price table version + price overrides version); the panel caches parts by version.
- Parts are columnar with dictionary-coded dimensions, and each stays under 1 MiB on real data with no paging. Round 3 measured the prototype's row-shaped snapshot at 1.96 MB with only 260 sessions, so row JSON does not fit.
- p50 and p90 from the histogram are approximate; the UI labels them as such.
- Dollars are computed when the snapshot is built, from tokens and the current price table with overrides (W1-g), so the stored rows never carry stale prices (design §7). A missing price is `null`, never 0.
- `panels.handle('session', { id })` returns, for one session:
  - spans merged per time bucket so every tool call and request is counted, with how many calls each mark holds ("drawing 1,185 marks for 6,180 tool calls"). The prototype capped spans at 1,500 and drew 19 % of tool calls with no note; round 3 caught it;
  - one row per request (main and subagents): model, effort, input, cache read, cache write, output, dollars, tokens added by source since the previous request of the thread (estimated split), compaction, and the cache break from `src/engine/breaks.ts` when there is one (cause, kind, lost tokens, waste in dollars, confidence);
  - cache totals: input, cache read, cache write, output, breaks and their dollars;
  - for each tool span: tool, shape, result tokens, chained, the request that called it, the request that first read the result, how many later requests carried it, carry cost (estimated), permission wait.
  When a session has more requests than fit in 1 MiB, the request rows are merged like spans and the answer says so. A merged row carries `n` and the largest single prompt, never only sums (round 3b);
  - one summary per thread (main, each subagent, auto-review, automation as their own threads): requests, rebuilds, dollars;
  - rebuild totals split by cause: after idle (TTL), after compaction, unexplained, with counts and dollars. A compaction is not a break. No break analysis for Codex (it never writes cache); its prompt drops are context resets, flagged as compactions.
  Each request carries its time and the gap since the previous request of its thread.
- `panels.handle('session', { id, req })` and `{ id, span }` answer one request or one tool call in full for the drill-downs, so the list answer can stay bucketed.
- Built from the deduplicated request set (`dedupeRequests` in `src/engine/dedupe.ts`). Round 3b found three identical sessions in the prototype; the prototype's generator read `cache.db` directly and skipped that step. Resumed and forked Claude transcripts copy their history, 2,735 requests and $222.76 on this Mac [M]. A test proves a forked transcript counts once.
- Codex request times: the rollout timestamp when it is distinct, else interpolated inside the turn (`task_started` to `task_complete`) and marked estimated, else none. On this Mac 85.6 % own, 8.6 % interpolated, 5.8 % none [M].
- Real check: size of each part, build time, the largest real session's `session` answer size, rebuilds by cause on the top 28 sessions, and first paint of Plan (parts `core` and `hourly`) under 300 ms with the dev bridge, printed by `--summary`.
- Registered in `src/plugin/sync-thread.ts`, which W0-a creates, so this PR never edits `worker.ts`.

Depends on: W0-a and W0-b. Works with nulls until the other wave 1 tickets land.

Model: Sonnet.

### W1-g. GPT API prices and price overrides

Why: owner answer 3. Codex and GPT models show tokens only today; 9.4B tokens in the real data have no price.

Files: new `src/prices/2026-11-27.json`, `src/prices/load.ts`, `src/engine/cost.ts`, new `test/prices.test.ts`, `test/additions-band-pricing.test.ts`.

Acceptance:
- The new table adds the OpenAI models listed in v2-screens.md, "Prices", with `source` (the official pricing URL), `accessed` (2026-11-27) and the long-context tier (input over 272K tokens is billed at the long-context rates). `gpt-5.6-sol` carries `promoUntil: 2026-11-30` and the table says its list price after that date is not published.
- Models the official page does not list (`gpt-5.3-codex-spark`, `codex-auto-review`, Gemini, Gemma, `big-pickle`) stay without a price: `null`, never 0.
- User overrides: `~/.agent-ledger/prices.local.json`, per model and per kind (input, cached input, output, cache write where it exists), read by `load.ts` on top of the table. An override records when it was set. A malformed file is ignored with a `doctor` warning, never a crash.
- The price version (W1-f) changes when the table or the overrides change.
- Real check: share of tokens with a price, before and after, by model (`--summary`). Expected: of the 9.5B tokens without a price today, about 94 % get one; Gemini (0.32B) and `codex-auto-review` (0.23B) stay in tokens [M].

Depends on: nothing (it owns `src/prices/*` and `src/engine/cost.ts`).

Model: Sonnet.

### W1-h. Claude windows from the statusline

Why: owner answer 2 (2026-11-27). Claude windows are only exact while CodexBar runs; the last reading was 6.5 h old. The statusline command already receives `rate_limits` on stdin and nothing persists it. This replaces the earlier decision of no hooks and no statusline tee.

Wave 1c: after W1-e (both edit `src/sync.ts`, and this ticket adds a source to `src/adapters/subscriptions.ts`).

Files: new `src/adapters/claude-statusline.ts`, new `src/statusline-record.ts`, `src/cli.ts` (the `statusline record` subcommand), `src/sync.ts`, `src/adapters/subscriptions.ts`, `docs/architecture/001-design.md` (§7 note and coverage row), new `test/claude-statusline.test.ts`.

Acceptance:
- `agent-ledger statusline record` reads the statusline JSON from stdin and appends one line to `~/.agent-ledger/statusline.jsonl` (mode 0600): time, session id, model, and `rate_limits` only. No cwd, no transcript path, no prompt text. It exits 0 on any error and writes nothing to stdout, so it can never break the prompt line.
- The owner runs `agent-ledger statusline install` by hand (changed on 2026-11-28 from "adds one line to their own script"). It wraps the existing `statusLine` command so each update is also recorded in the background, `statusline uninstall` restores the original exactly, and the ledger never edits the statusline script. The added shell work is about the cost of the shell itself (median 17 ms against 18 ms for the original alone, measured).
- The adapter turns new lines into `window_sample` rows with `source = 'statusline'`, deduplicated by (account, window, resets at). The file is trimmed to 30 days.
- Source order for Claude windows (changed on 2026-11-28): per window the freshest reading wins, whatever its source. On a tie: statusline, then cached usage (FAC-472), then CodexBar. With none, estimated. `PlanData.windowsSource.claude` names the source of each window. Plan shows only the active Claude account (FAC-469).
- `doctor` reports the age of the last statusline reading.
- Real check: after one hour of normal use, Claude's 5 h and weekly readings are under 15 minutes old and match CodexBar's within 1 point (`windows --summary`).

Model: Sonnet.

## Wave 2: screens (parallel, after W0-c, W0-d and W1-f)

Each screen has a checklist in v2-screens.md (its section, the text rule, the filter rules, the basis marks). Each screen PR touches only its own `web/src/screens/<name>.tsx`, its subfolder `web/src/screens/<name>/*` and its tests, plus the rebuilt `src/plugin/app/`. Acceptance for all six: the spec in v2-screens.md, screenshots at 360 and 1200 px in light and dark with real data and fixtures, no horizontal overflow, no conclusion sentences, no subtitles, every estimated number labelled, every missing price shown as "no price" with tokens.

| Ticket | Screen | What it adds | Extra data it needs | Model |
|---|---|---|---|---|
| W2-a | Plan | Limits rows, burndown, "By model" toggle in the windows, Usage with Total / By model / Stacked | W1-e for more than Claude and Codex; W1-h for fresh Claude windows | Opus, Sonnet QA |
| W2-b | Models | One table, no row dropdown | W1-a, W1-c for effort | Opus, Sonnet QA |
| W2-c | Sessions (with Skills) | Ranking, detail, Cache section, "Context and cache over time", request and tool-call drill-downs | W1-a, W1-b for classes, shapes and waits; `session(id)` | Opus, Sonnet QA |
| W2-d | Tools | Command table, "Slowest calls" linking to the call drill-down (by hash route, no import from Sessions) | W1-a, W1-b, W1-c, `toolDaily` | Opus, Sonnet QA |
| W2-e | Repos | Coverage bar, repos, PRs, worktrees | W1-d | Opus, Sonnet QA |
| W2-f | Settings → Prices | Review and edit prices by hand | W1-g; edits `src/plugin/protocol.ts` and adds `src/plugin/prices-handler.ts` (no other wave 2 ticket touches them) | Opus, Sonnet QA |

## Wave 3: after the screens

### W3-a. Measure speed inside Orca

Files: new `web/src/perf.ts`, `docs/design/v2-screens.md` (results section).

Acceptance: under `orca plugin dev` on real data, screen and filter changes measured from click to the next frame, p95 under 100 ms over 50 changes, also during a sync. IPC time for `snapshot` and `session(id)` reported.

Model: Sonnet.

### W3-b. CLI cleanup

Why: owner answer 1. What no screen shows, or what only adds noise, leaves the CLI. The list and its reasons are in v2-screens.md, "CLI after v2".

Files: `src/cli.ts`, `src/views.ts`, `src/plugin/protocol.ts`, `src/plugin/paging.ts`, `src/plugin/worker.ts`, delete `src/engine/waste.ts` and `src/engine/work.ts` when nothing imports them, `test/waste-and-range.test.ts`, `test/work-ticket-cost.test.ts`, `README.md`, `docs/architecture/001-design.md` (commands table).

Acceptance:
- Removed: `waste` (and the default command, which becomes `summary`), `cache`, `work`, `explain ref`, `codex` (use `summary --harness codex`), `skills --unused` and the skill cost columns, `tools --by program`.
- Kept: `sync`, `doctor`, `windows`, `budget`, `summary` (gains `--harness`), `sessions`, `session`, `tools` (by class and MCP tool), `skills` (counts), `prs`, `explain break` (the source of the cache break drill-down), `waits`, `spec lint`, `spec clauses`, `statusline record`.
- An engine module is deleted only when no command, view or test imports it. `src/engine/breaks.ts` stays.
- A removed command prints one line naming its replacement and exits 2, for one release.
- Real check: `--help` lists only the kept commands; `npm run check` passes; the panel's numbers do not change (same `snapshot --summary` before and after).

Depends on: wave 2 (no screen may still read a removed view) and W1-h (both edit `src/cli.ts`).

Model: Sonnet.
