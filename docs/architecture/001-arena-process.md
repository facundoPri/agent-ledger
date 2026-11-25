# 001: how the architecture arena ran

This record explains how [001-design.md](001-design.md) and [001-roadmap.md](001-roadmap.md) were decided, who argued what, which measurements changed minds, and what the owner still needs to confirm. Run on 2026-11-24 and 2026-11-25.

All scripts ran read-only against this Mac's data from `/tmp/agent-ledger-arena/`, and printed aggregate numbers only. None of them, and none of their outputs, are in this repo.

## Participants

| Role | Model | Calls | How it ran |
|---|---|---|---|
| Moderator | Claude Opus 5.5 | whole run | Ran Phase 0, wrote the brief, synthesized, applied the audit |
| Debater "opus" | Claude Opus 5.5, effort high | Round 1, Round 2 | Claude Code subagent |
| Debater "fable" | Claude Fable 5.2, effort high | Round 1, Round 2 (2 calls, the owner's limit) | Claude Code subagent |
| Debater "neon" | Gemini 4 Neon (`gemini-4-neon-high`) | Round 1, Round 2 | `agy --print` in headless mode |
| Auditor | Claude Opus 5.5, effort high | Round 3 | Claude Code subagent |
| Surveyors | Claude Sonnet 5.5 | Phase 0, 3 in parallel | Claude Code subagents for `~/.claude`, `~/.codex` and `~/.gemini`, and Orca with quotas, skills, and git |

Neon joined at the owner's request before Round 1, as an equal debater, because Neon implements the roadmap. Two notes on running it:

- `--mode auto` is not available on this account, so Neon ran in the default mode.
- Headless mode denied Neon's file-write tool on the first Round 1 attempt. The rerun passed `--settings '{"permissions":{"allow":["write_file(*)"]}}'`, the only rule form that worked, and the prompt confined writes to `/tmp/agent-ledger-arena/`. Neon wrote only there.

## Phase 0: ground truth

Three surveyors mapped every source in design section 1. The moderator read the Orca plugin authoring guide (Orca 1.4.273) and its references, and built a throwaway `trusted-worker` plugin in `/tmp`. Its test confirmed `node:fs`, `node:sqlite`, and `child_process` inside `orca plugin test`.

The brief stated eleven claims for the debaters to attack (C1 to C11). The claims covered the runtime, the index, the canonical fact, the skill tax, cache-break causes, amplification, orchestration joins, ticket evidence, plan windows, the plugin shape, and adapter order.

## Round 1: independent proposals

All three converged on the core without seeing each other:

- One TypeScript codebase on Node 24 or newer, with no runtime npm dependencies and `node:sqlite`.
- A deduplicated request as the billed fact, plus a second fact for what entered the context. Derived views are not stored.
- One `trusted-worker` plugin with one components panel with tabs, a status bar item, and no HTML panel in v1.
- Codex as the second adapter. Gemini deferred.

Each debater ran its riskiest check, and all three refuted the same part of the brief.

| Experiment | opus | fable | neon |
|---|---|---|---|
| Does `api-request.shapeHash` predict cache breaks? | No: changed in 432 hit pairs and 23 breaks | No: 428 changes, 2 breaks | No: 435 changes on normal turns, unchanged on 274 of 352 partial breaks |
| Chars per token for Claude tool results | p50 2.34 | p50 2.33, R² 0.984 on 35k steps | p50 2.35, and about 4.0 for gpt-family models |
| Cache breaks | 407 breaks, 28.4% of cache writes are rewrites, TTL 87% of rewrite tokens | 420 breaks, 327 partial with 76.5% of waste, TTL 86.7% | 352 partial and 93 full, TTL 84.6% of partial writes |
| Unique contribution | Exact prefix chain: `cache_read(n) = prompt(n-1) - 2` in 98.1% of pairs. TTL counterfactual | Delta identity closes the books at 99.44%. Bash is 35.6% of context tokens. `usageTrust` for gpt-family requests | Partial TTL breaks keep a warm 24k static prefix. 1h-vs-5m split by thread class |

Where they split:

| Question | opus | fable | neon |
|---|---|---|---|
| Repo shape | One package, root is the plugin | One package, root is the plugin | Monorepo plus an esbuild bundle |
| Incremental ingest | Byte-offset resume | Reparse a changed file whole | Byte-offset resume |
| Second fact | `Addition` plus `Link` | `Span` plus `Context` and `Evidence` | `ContextItemFact` plus two link facts |
| Amplification cost | One write plus reads per later turn | Pro-rata share of every request's input cost | One write plus reads per later turn |
| Claude windows | Per-family regression with an R² gate | Allocate measured deltas (fable measured R² 0.56) | p25 lower-envelope slope |
| 1h TTL for subagents | Does not pay | Prevents $117 of breaks | Not addressed |
| Prices | Guessed $5, $3, $1 | Explicit per-tier from the claude-api skill | Fixed 1.25x, 2x, 0.1x multipliers |

## Round 2: cross-critique

Each debater read the other two proposals and had to argue against its own using the strongest point the others made. Every debater changed its mind on something, and each change came with a new measurement.

| Dispute | Decided by | Who moved |
|---|---|---|
| Repo shape | Imports outside the plugin root fail `orca plugin check`, and `node_modules/` and fixtures count toward the 2,000-file limit, so a subfolder is the plugin root [opus, fable] | neon dropped the monorepo and bundle. opus and fable dropped "root is the plugin" |
| Incremental ingest | 98.8% of mid-file boundaries split state, and a whole-file reparse costs about 0.1 s per tick at p99 [fable]. 14.6% split a `message.id` [opus]. The largest file reparses in 114-212 ms [fable, neon] | opus and neon moved to whole-file reparse |
| Amplification | Pro rata puts 8-15% of partial-break waste on the still-cached front [opus, fable]. Position-based band pricing conserves cost and fixes it | fable dropped pro rata. opus dropped its additive formula. neon adopted band pricing |
| Names | `Context` clashes with Orca `ctx_` dispatch contexts and context windows, and `Span` means a timed trace elsewhere [fable] | opus and neon had adopted `Context` and `Span`. fable proposed `Thread` and `Addition` |
| Claude windows | With real per-tier prices, one dollar rate scores R² 0.88 on holdout. Per family scores 0.59, and the p25 envelope attributes 71% of burn [fable] | fable withdrew "regression too weak". opus and neon moved to allocation |
| 1h TTL | Gross $115, premium $299, net -$183 [opus, fable, neon all reproduced it] | fable deleted the 1h advice and made gross, premium, and net mandatory for every recommendation |
| Prices | Per-tier prices match `cost-state` on 160 of 160 Opus 5.5 and 89 of 89 Sonnet 5.5 rows. Fixed multipliers match 1% and 0% and overstate the corpus by 49.9% [fable, neon] | neon and opus adopted explicit per-tier prices |
| Skill tax | Entry sizes are 16, 201, and 708 chars at p10, p50, and p90, so equal shares misrank [opus] | neon dropped the equal split |
| Perishable data | A deletable cache plus a separate append-only journal | opus moved to the journal |
| Statusline tee | The owner already runs custom `statusLine` and `subagentStatusLine` commands | fable and neon deferred it. opus kept it opt-in |

Round 2 also verified the runtime. Orca runs Electron 43.8.10 with Node 24.22.1, which has `zlib.zstdDecompressSync`, `node:sqlite`, and type stripping [opus]. Claude Code 2.1.322 contains `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` [opus, fable].

## Synthesis

The moderator kept every point where Round 2 converged. Where the debaters still differed, the moderator chose:

| Decision | Choice | Source |
|---|---|---|
| Plugin root | `src/` | opus. fable's `app/` is equivalent, and `src/` has one less folder |
| Names | `Thread` and `Addition`, plus a `Catalog` fact for the 199 distinct listings | fable's final Round 2 |
| Statusline tee | Optional, Phase 5 | fable and neon |
| Claude windows | Per-interval allocation, a 7-day window rate for gaps, an unattributed row | fable, with neon's unattributed row |
| First PRs | Scaffold and load proof, then the Orca journal, then Claude with a one-table tab | opus's order, fable's early panel |

## Round 3: audit

An Opus auditor attacked the synthesis and the roadmap, ran its own checks, and approved with amendments. All findings were applied.

| Severity | Finding | Fix applied |
|---|---|---|
| Blocker | `orca plugin test src` fails with no test file under `src/`, and a test in `test/` cannot import `orca` | Plugin tests live in `src/plugin/*.test.ts(x)` |
| Blocker | The journal used a denylist, but the real schema has more text columns: `task_title`, `display_name`, `last_failure`, `last_error`, `termination_reason`, `start_options` | Column allowlist, a test that rejects any other key, and a sentinel-string test |
| Should fix | Extending the generated tsconfig drops the Node types. A `.ts` bin cannot run from `node_modules` | Explicit `typeRoots` and `types`. Install with `npm link` |
| Should fix | No API opens a panel from the status bar. `workspace.readContext` has no path | `ledger.summary` command. `workspace.list` for paths |
| Should fix | A `null` Haiku 5.5 read price would leave 96% of Haiku requests unpriced. Several older models had no price | Derived prices marked `derived`, plus more models. `<synthetic>` records skipped |
| Should fix | Preamble recovery yields about 66 joins, not about 100 | Ranges corrected |
| Should fix | The first-token Bash key is weak and can leak a home path | Wrapper skipping, basename, character allowlist, `piped` flag |
| Should fix | `JSON.parse` errors quote input text. Raw `--json` holds paths and branches | Errors log file, line, and error name only. `--summary` is the only pasteable output |
| Should fix | A cold sync would block worker requests. A rebuild unlinked an open database | Sync off the request path. Rebuild by temp file and rename |
| Should fix | Two CodexBar Claude accounts overlap | Per-account allocation and an outside-use check |
| Should fix | The panel landed late. The journal only runs while the plugin is loaded | The first tab moved to PR 3. Capture cadence is an owner decision |
| Nit | Drifting check ranges, missing manifest fields | ±10% dated ranges, full manifest in PR 1 |

The auditor also confirmed several points: `DatabaseSync(path, { readOnly: true })` refuses writes (the lowercase `readonly` is silently ignored), a manifest in `src/` with `main: "plugin/worker.ts"` passes `validate`, `check`, and `inspect`, and the event payload, `Table` props, `Badge` tones, and status-bar worker lifetime match the Orca reference.

## Decisions confirmed by the owner before PR 1 (2026-11-25)

Owner approved all 10 defaults below (including live plugin approval when PR 1 asks and keeping the dev plugin loaded with `orca plugin dev load src` from PR 2 on), plus creating a private GitHub repository (`facundoPri/agent-ledger`) for PR-based implementation by Gemini 4 Neon.

1. **Live plugin approval.** PR 1's final check loads a `trusted-worker` plugin with `storage:own`, `agent:read`, and `workspace:read`. The worker reads `~/.claude`, `~/.codex`, and Orca's databases with your user account. Default: you approve it when PR 1 asks.
2. **Journal capture schedule.** Orca prunes dispatch history, and the journal only grows while something runs the snapshot. Default: keep the dev plugin loaded with `orca plugin dev load src` from PR 2 on. The alternative is a launchd job that runs `agent-ledger sync --orca` every 10 minutes.
3. **Dollar framing.** You pay for plans, and the tool shows API-equivalent list-price dollars as a common unit for comparison. Default: label every dollar figure "API-equivalent" and put plan-window percentages beside it.
4. **Prices for gpt-family models.** gpt-5.6 and gpt-6 models appear in Codex and inside Claude Code, with no local price source. Default: show their cost as `null` and their tokens in full. Supply a price file if you want dollars for them.
5. **Derived Claude prices.** Haiku 5.5 cache prices and four older models use the 1.25x, 2x, and 0.1x rule because the source lists no explicit price. Default: use the derived prices, marked as derived in `doctor`.
6. **Statusline tee.** It would give exact per-turn Claude window percentages, but it has to wrap your existing statusline commands. Default: not built. CodexBar hourly samples cover 99% of the measured window change.
7. **Ticket key pattern.** Branches use lowercase keys. Default: match `[a-z]{2,6}-\d+` case-insensitively and upper-case the result. You can restrict it to an allowlist of prefixes if false matches show up.
8. **Codex sources.** Default: include `~/.codex/sessions`, `archived_sessions`, `multica-sessions`, and Orca's own `codex-runtime-home`.
9. **Data folder.** Default: `~/.agent-ledger/` for `cache.db` and the journal.
10. **Recommendations never act.** Default: agent-ledger reports, and never changes Claude Code, Codex, or Orca settings. The TTL counterfactual names the setting and leaves it to you.
