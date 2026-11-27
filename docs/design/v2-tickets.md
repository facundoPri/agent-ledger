# v2 panel: drafted tickets

Status: drafted, not created. Nothing goes to Linear until the owner approves [v2-screens.md](v2-screens.md). Each ticket is one PR. Order and file ownership are set so PRs in the same wave never touch the same source file.

**The one shared file.** Every UI PR rebuilds `src/plugin/app/` (the committed panel build that `check:panel` compares), so two UI PRs in flight always conflict there. Screen PRs are built in parallel but merge one at a time. After rebasing on `main`, the author runs `npm run build:panel` and commits the result. That file is generated, so the conflict needs no judgment. No source file is shared.

**Models (owner's split).** UI is written by Opus, with a Sonnet visual QA pass after each screen. Logic and extractors go to Sonnet, with Opus for the worker thread (concurrency). Review per AGENTS.md.

**Real-data check.** Every ticket names its check. Paste only `--summary` output in the PR.

## Wave 0: foundations (parallel)

### W0-a. Move sync off the request thread and stop dropping caches

Why: the measured cause of slow screen changes (ground truth Q10). A sync tick blocks the worker's event loop for 8 to 11 s, and the range cache is cleared every 60 s even when nothing changed.

Files: `src/plugin/worker.ts`, `src/runtime.ts`, new `src/plugin/sync-thread.ts`, `src/plugin/worker.test.ts`, `test/runtime.test.ts`.

Acceptance:
- Sync and view building run in a `node:worker_threads` thread. The request handler reads the last immutable result and never waits on a sync.
- A tick whose `cache.db` identity did not change keeps every cached view (no `rangeViewCache.clear()`).
- The worker stops precomputing the Waste, Cache and Work views for the panel. The CLI keeps them.
- Measured with the dev bridge on real data during a sync with changed files: `ledger.ping` p95 under 50 ms (today up to 11.6 s blocked).
- Works on Electron Node 24 under `orca plugin dev` (worker threads inside a trusted worker are unverified today, see v2-screens.md, Not verified).

Model: Opus (concurrency).

### W0-b. Schema for the v2 facts

Why: the extractors in wave 1 need columns to write into, and they must not all edit `store.ts`.

Files: `src/domain.ts`, `src/store.ts`, `test/sqlite-cache.test.ts`, `GLOSSARY.md`.

Acceptance:
- `CACHE_SCHEMA_VERSION` bumps and a rebuild fills the new columns with `NULL`.
- New nullable columns: `request.effort`, `request.thinking_ms`, `thread.repo_key`, `thread.repo_resolution` (`git | orca-path | none`), `thread.worktree`, `tool_span.cls`, `tool_span.mcp_tool`, `tool_span.chain`, `tool_span.permission_source`, `skill_invocation.via` (`tool | slash`), `window_sample.limit_id`, `window_sample.plan_type`, `window_sample.credits_json`.
- Domain types carry the same optional fields, and `store.ts` writes whatever the adapters set. No adapter changes here.
- `Provider` gains `opencode` (and `pi` for later), so W1-e never edits `domain.ts`.
- GLOSSARY.md gains Repo, Others, Harness, Subscription, Effort, Role (terms in v2-screens.md, Glossary).

Model: Sonnet.

### W0-c. Panel shell: one navigation row, global filters, old screens out

Why: the owner's "casi dos filas de tabs/botones arriba" and the three screens that go.

Files: `web/src/app.tsx`, new `web/src/shell/*` (nav, filter bar, filter sheet, money/tokens toggle, URL state), new `web/src/screens/{plan,models,sessions,tools,repos}.tsx` as stubs, delete `web/src/views/ledger.tsx`, `web/src/components/ranked-bars.tsx`, `web/src/components/ui/{chart,select,toggle,toggle-group,tooltip,dropdown-menu}.tsx` when unused, `web/src/data/*`, `package.json` (drop `recharts`, unused `radix-ui` parts), `test/panel-bundle.test.ts`, `web/src/views/ledger.test.tsx`.

Acceptance:
- One segmented control with Plan, Models, Sessions, Tools, Repos. At 360 px it fits on one line with no truncation. Screen and session live in the URL hash.
- At 900 px and wider: range, repo and harness are three direct controls on the same row, and `$ | Tokens` sits at the end. Under 900 px: a second row with the filter summary (opens a bottom sheet built on `<dialog>`) and `$ | Tokens`.
- Range: presets This month (default), Last month, Last 2 months, Previous 2 months, 7 d, 30 d, 90 d, All time, plus exact from/to dates.
- Repo: All, each repo with its spend in range, then Others. Harness: checkboxes listing each harness's subscriptions.
- Waste, Cache and Tickets are gone from the panel. No refresh button and no "…" menu. Freshness is a footer line.
- `test/panel-bundle.test.ts` adds a 600 KB budget for `app.js` (today 875 KB) next to the 1 MiB limit.
- Each stub screen renders its title with fixtures. Screenshots at 360 and 1200 px, light and dark, with no horizontal overflow.

Depends on: nothing for the shell. Reads the snapshot from W1-f once it lands; until then it reads a fixture snapshot.

Model: Opus. Sonnet QA.

### W0-d. Chart kit

Why: every screen uses the same five marks, and Recharts costs 442 to 458 KB minified (measured twice in the arena).

Files: new `web/src/charts/*` only (meter, time chart with even-pace line and gap bar, stacked columns, heatmap grid, packed lanes, segmented bar), new `web/src/charts/*.test.tsx`.

Acceptance:
- SVG and CSS only, no new dependency. Colors from tokens validated with the dataviz palette script in light and dark. One color means one thing (harness, model, and time kind each own a palette).
- Charts render nothing until they have a non-zero width and keep the last width when the panel collapses (the round 2 bug: a width of 0 unmounted the timeline).
- Each chart has a test that renders it from fixture data.

Model: Opus.

## Wave 1: data extractors (parallel, after W0-b)

### W1-a. Claude adapter: effort, thinking time, command classes, slash skills

Files: `src/adapters/claude.ts`, `test/claude-core.test.ts`, `test/fixtures/make.ts`. Imports the classifier from `src/engine/command-class.ts` (W1-c); whichever lands first creates it, and the other only imports it.

Acceptance:
- `request.effort` = `perTurnEffort ?? effort`, `unknown` when missing (old CLI, proxied GPT models). Real check: effort known on at least 93 % of Claude requests (prototype scan: 93.2 %, ground truth: 99.3 % of Claude-model messages; explain the gap in the PR).
- `request.thinking_ms` from `thinkingDurationMs`.
- `tool_span.cls`: Bash classified by command shape, skipping `cd`, `export`, assignments and `for/while/until`, with `browser` for ego-browser, agent-browser and playwright. `chain = 1` when the command has `&&`, `;` or `|`. Real check: class `other` under 1 % of Bash calls (ground truth: 0.2 % with this classifier, 14.9 % today).
- Slash commands of skills write `skill_invocation` rows with `via = 'slash'`.
- A `SENTINEL-PRIVATE` fixture proves no command text beyond the class is stored.

Model: Sonnet.

### W1-b. Claude timeline: MCP tool name and permission waits

Files: `src/adapters/claude-timeline.ts`, `test/timeline-facts.test.ts`.

Acceptance: `tool_span.mcp_tool` keeps the tool name (`save_issue`, not only `mcp:claude_ai_Linear`); `permission_source` set when a human approved. Real check: MCP spans with a tool name equal MCP spans (2,376 in the ground truth).

Model: Sonnet.

### W1-c. Codex adapter: effort and plan facts

Files: `src/adapters/codex-parse.ts`, `src/adapters/codex.ts`, `test/codex-adapter.test.ts`.

Acceptance:
- `request.effort` from `turn_context.effort` (adds `max` and `ultra`). Real check: effort known on at least 99 % of Codex requests (ground truth 99.6 %).
- `window_sample.limit_id`, `plan_type`, `credits_json`. A sample with `primary == null && secondary == null` stores no window.
- `tool_span.cls` for Codex shell calls with the same classifier as W1-a (shared in a pure `src/engine/command-class.ts` created here). Today 100 % of the class `exec` (18,995 calls) is Codex's shell wrapper and tops the Tools ranking [M].

Model: Sonnet.

### W1-d. Repo and worktree per session

Files: `src/engine/project.ts`, `src/adapters/git.ts`, `src/repo-roots.ts`, `src/sync.ts`, `src/github-sync.ts`, `test/workspace-and-status.test.ts`, `test/github-prs.test.ts`.

Acceptance:
- `thread.repo_key` by the chain git common dir + remote, git without remote, Orca `workspaces/<repo>/<worktree>` path, else Others. `repo_resolution` says which step matched.
- `git` results are cached by (cwd, mtime of `.git/HEAD`), so a tick with no changed repos spawns no `git` (today `syncCache` spends 1.5 to 2.1 s on it).
- The GitHub repo list comes from resolved repos with a GitHub remote, not only `config.json`; `config.json` stays as an override.
- Session to PR: `pr-link` evidence first, then the session's branch against the PR `headRefName` (today the join does not exist; ground truth Q8). Real check: PR-linked share of Claude spend reported (ground truth 39 %).
- Registers W1-e's opencode adapter in `src/sync.ts` if W1-e lands first; otherwise W1-e does it (see W1-e).
- Real check: repo-resolved share of Claude spend at least 90 % (ground truth 93.0 %, prototype 90.7 %); Others share of sessions reported.

Model: Sonnet.

### W1-e. Subscriptions found on this machine

Wave 1b: after W1-d, because both edit `src/sync.ts`.

Files: new `src/adapters/subscriptions.ts`, new `src/adapters/opencode.ts`, `src/sync.ts` (register opencode), `src/plan-cli.ts`, `test/plan-windows.test.ts`, new `test/subscriptions.test.ts`. Pi is left for later: 10 files on this Mac, last used 2026-10-27.

Acceptance:
- One `Subscription` per (harness, account, limit bucket): Claude from `~/.claude.json` `oauthAccount` (label from plan type and tier only, never the email), Codex from `rate_limits.plan_type`, Antigravity from CodexBar, opencode (pay per token, its own cost).
- `kind`: `windows` when any window sample exists in the last 14 days, `monthly` when the user set a monthly cap (the existing `budget set` and the Plan cap form) and the provider has no windows, else `payg`. The enterprise case is only tested with a fixture (no real sample exists on this Mac).
- Inactive (no activity in 30 days) is a flag, not a removal.

Model: Sonnet.

### W1-f. Snapshot endpoint

Files: new `src/engine/snapshot.ts` (pure), `src/plugin/protocol.ts`, new `src/plugin/snapshot-handler.ts`, `src/plugin/sync-thread.ts` (one registration line), `test/snapshot.test.ts`.

Acceptance:
- `panels.handle('snapshot', { part, version })` returns one part of the v2 snapshot: `core` (`daily`: day × harness × subscription × model × effort × role × repo, tokens by kind and requests; `subscriptions`; `coverage`), `hourly` (90 days), `tools` (`toolDaily`: day × harness × repo × class, calls, ms, errors, chained calls, context cost, a 16-bucket log histogram of durations), `skills` (`skillDaily` with invocations and active-window histograms from `request.skill` runs), `repos` (`prDaily`), `sessions` (a summary row per session). Each part carries `version` (cache identity + price table version); the panel caches parts by version.
- Parts are columnar with dictionary-coded dimensions, and each stays under 1 MiB on real data with no paging. Round 3 measured the prototype's row-shaped snapshot at 1.96 MB with only 260 sessions, so row JSON does not fit.
- p50 and p90 from the histogram are approximate; the UI labels them as such.
- Dollars are computed when the snapshot is built, from tokens and the current price table, so the stored rows never carry stale prices (design §7). A missing price is `null`, never 0.
- `panels.handle('session', { id })` returns spans and context for one session on demand. Spans are merged per time bucket server side so every tool call and request is counted, and the answer says how many calls each mark holds ("drawing 1,185 marks for 6,180 tool calls"). The prototype capped spans at 1,500 and drew 19 % of tool calls with no note; round 3 caught it.
- Real check: size of each part, build time, and first paint of Plan (parts `core` and `hourly`) under 300 ms with the dev bridge, printed by `--summary`.
- Registered in `src/plugin/sync-thread.ts`, which W0-a creates, so this PR never edits `worker.ts`.

Depends on: W0-a and W0-b. Works with nulls until the other wave 1 tickets land.

Model: Sonnet.

## Wave 2: screens (parallel, after W0-c, W0-d and W1-f)

Each screen has a checklist in v2-screens.md (its section, the filter rules, the basis marks). Each screen PR touches only its own `web/src/screens/<name>.tsx`, its subfolder `web/src/screens/<name>/*` and its tests, plus the rebuilt `src/plugin/app/`. Acceptance for all five: the spec in v2-screens.md, screenshots at 360 and 1200 px in light and dark with real data and fixtures, no horizontal overflow, no conclusion sentences, every estimated number labelled, every missing price shown as "no price" with tokens.

| Ticket | Screen | Extra data it needs | Model |
|---|---|---|---|
| W2-a | Plan | W1-e for more than Claude and Codex | Opus, Sonnet QA |
| W2-b | Models | W1-a, W1-c for effort | Opus, Sonnet QA |
| W2-c | Sessions (with Skills) | W1-a for classes, `session(id)` | Opus, Sonnet QA |
| W2-d | Tools | W1-a, W1-b, W1-c, `toolDaily` | Opus, Sonnet QA |
| W2-e | Repos | W1-d | Opus, Sonnet QA |

## Wave 3: after the screens

### W3-a. Measure speed inside Orca

Files: new `web/src/perf.ts`, `docs/design/v2-screens.md` (results section).

Acceptance: under `orca plugin dev` on real data, screen and filter changes measured from click to the next frame, p95 under 100 ms over 50 changes, also during a sync. IPC time for `snapshot` and `session(id)` reported.

Model: Sonnet.

### W3-b. Optional: Claude windows without CodexBar

Needs an owner decision first (conflicts with open decision 4 on hooks and design §7, "Statusline tee"). Persist the `rate_limits` the statusline already receives to a private `.jsonl` and read it as a window source. Not drafted further.
