# agent-ledger

Local-first cost, token, cache, tool, ticket and plan-window analytics for coding-agent sessions. It reads the session files your agents already write, keeps a cache of facts about them (counts, lengths, names and ids), and shows them in two places:

- **An Orca plugin** with one panel, **Agent Ledger**: Plan windows, Models, Sessions, Tools and Repos.
- **A headless CLI**, `agent-ledger`, for sync, queries and reports.

Costs are API-equivalent USD computed from the token counts in the transcripts and a dated price table. They are not your invoice.

## Requirements

- Node.js 24 or newer. The cache uses `node:sqlite` and zstd, which older versions lack.
- Orca 1.4.248 or newer, for the plugin. The CLI works without it.
- The `orca` CLI on your `PATH`, to validate and install the plugin and to run `npm run check`.
- Optional: the GitHub CLI `gh`, signed in, for pull-request data (`agent-ledger sync --github`).

## Install the plugin

The plugin root is the `src/` folder. The built panel is committed in `src/plugin/app/`, so there is no build step.

```sh
git clone https://github.com/facundoPri/agent-ledger.git
cd agent-ledger
npm ci
orca plugin validate src
orca plugin check src
```

`validate` lists what the plugin asks for: its own storage, agent status events, and read access to your projects and workspaces. It runs its own code in a worker on your machine with your user's access, so Orca asks you to approve it.

Install it from the folder:

```sh
orca plugin install "$PWD/src"
```

The first run stops with exit code 3 and prints a fingerprint. Run the same command again with `--approve <fingerprint>`. Then open the panel with `orca plugin open local.agent-ledger`, or from Orca's right sidebar.

To follow your checkout while you change it, load the folder as a development plugin instead: `orca plugin dev load "$PWD/src"`. Remove it with `orca plugin dev unload "$PWD/src"`. An installed plugin is removed with `orca plugin uninstall local.agent-ledger`.

`npm ci`, `orca plugin validate src` and `orca plugin check src` were run for this README. `install`, `open`, `dev load`, `dev unload` and `uninstall` change the state of a running Orca, so they were taken from `orca plugin <command> --help` and not run. `orca plugin install --help` lists the other sources.

### Install from a release

Instead of cloning, download `agent-ledger-<version>.tgz` from the [releases page](https://github.com/facundoPri/agent-ledger/releases), unpack it, and install the unpacked folder:

```sh
tar -xzf agent-ledger-<version>.tgz
orca plugin install "$PWD/agent-ledger-<version>/src"
```

The archive holds `src/` with the built panel, `package.json`, `LICENSE` and this README. Approve the fingerprint as above. The `orca plugin` steps from a release archive have not been run end to end yet: `npm run pack:release` builds the same archive locally, and only its contents were checked.

## Use the CLI

There is no build step. Run the TypeScript entry point with Node 24:

```sh
node src/cli.ts --version
node src/cli.ts sync --summary
node src/cli.ts sessions --summary
node src/cli.ts budget
```

In the table below, `agent-ledger` stands for `node src/cli.ts`.

| Command | What it does |
|---|---|
| `agent-ledger [--since 7d\|30d\|all\|<ISO>]` | Cost and cache summary for the range. `summary`, `cache`, `waste`, `tools`, `skills`, `work`, `codex` and `sessions` cut the same data differently. |
| `agent-ledger sync [--rebuild\|--orca]` | Reads the session files into the cache. |
| `agent-ledger sync --github [--repo owner/name]` | Fetches pull requests through `gh` for the repos your sessions ran in. |
| `agent-ledger windows [--provider claude\|codex]` | The 5 h and weekly plan windows. |
| `agent-ledger budget`, `budget set <usd>`, `budget clear` | The monthly cap and the spend against it. |
| `agent-ledger statusline install` | Wraps Claude Code's statusline so the plan windows get a reading (see below). `--dry-run` shows the change first. |
| `agent-ledger claude-usage-api enable\|disable\|status` | Opt in to reading the Claude windows from Anthropic. |
| `agent-ledger doctor` | Checks the runtime and each source. |

Add `--json` for machine-readable output or `--summary` for key-value lines. `node src/cli.ts --help` lists every command.

With no sessions on the machine the commands answer with zeros, and `windows` says `no samples` and points to `agent-ledger statusline install`.

### Plan windows for Claude

Claude's 5 h and weekly usage is not in the transcripts. The ledger gets it from one of two places:

1. **The statusline.** `agent-ledger statusline install` changes the `statusLine` setting in Claude Code's `settings.json` so each update also feeds the readings to `agent-ledger statusline record`. Your original command keeps running, and `statusline uninstall` restores it. The file is first saved as `settings.json.agent-ledger.bak`. The wrapper runs the `cli.ts` of the checkout you installed from, so install from a checkout you keep.
2. **The usage API, off by default.** `agent-ledger claude-usage-api enable` calls `https://api.anthropic.com/api/oauth/usage` with your Claude Code OAuth token, at most every 5 minutes. The token comes from the macOS Keychain or from `.credentials.json` in Claude's config folder. It is held in memory for the request and sent only to `api.anthropic.com`. The endpoint is not documented, and using the token outside Claude Code is subject to Anthropic's terms. `enable` prints the details.

Codex windows come from the Codex rollout files, with no setup.

## Where data lives

Everything the ledger writes goes under the ledger home, `~/.agent-ledger`:

| Path | Holds |
|---|---|
| `cache.db` | The SQLite cache of session facts. Safe to delete: `agent-ledger sync --rebuild` recreates it. |
| `journal/` | Orca facts that Orca may delete later (dispatches, item events, messages). |
| `config.json` | Your settings, below. |
| `statusline.jsonl`, `statusline-diagnostics.jsonl` | Plan-window readings from the statusline. |
| `claude-usage-api.jsonl`, `claude-usage-api.state.json` | Readings and backoff of the usage API, when enabled. |

What the ledger reads, and never writes:

| Source | Default location |
|---|---|
| Claude Code sessions | `~/.claude/projects/` |
| Claude plan and cached usage | `~/.claude.json` |
| Codex sessions | `~/.codex/sessions`, `~/.codex/archived_sessions`, `~/.codex/multica-sessions`, and Orca's Codex home |
| Orca data (worktrees, dispatches, mail) | `~/Library/Application Support/orca` |
| Antigravity (`agy`) transcripts and quota logs | `~/.gemini` |
| opencode sessions | `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode` |
| CodexBar history, only for `windows import-codexbar` | `~/Library/Application Support/com.steipete.codexbar/history` |

A source that is missing is skipped.

### Prices

Dollars are USD at list prices, from the dated tables in `src/prices/` (one `YYYY-MM-DD.json` per update). The panel footer and Settings show the date of the oldest table, and Settings warns when it is more than 60 days old.

To update, add a newer table file and rebuild, or set a rate by hand in Settings, which writes `prices.local.json` in the ledger home. Hand-set rates win over the table.

### Config keys

`~/.agent-ledger/config.json` is a JSON object. Every key is optional.

| Key | Meaning |
|---|---|
| `budget.monthlyUsd` | Monthly cap in USD, a positive number. Set it with `agent-ledger budget set <usd>` or the panel's form. |
| `budget.cap` | `{ "unit": "usd" or "tokens", "amount": a positive number, "resetDay": 1 to 31 }`. A cap in USD or tokens that resets on that day of the month. Wins over `budget.monthlyUsd` when both are set. Set it from the panel's Plan form. |
| `github.repos` | List of `"owner/name"` strings. When non-empty it replaces the repos found from your sessions, and `sync --github` refuses any repo outside it. Required when `GH_HOST` is not `github.com`. |
| `github.reviewBots` | List of review-bot logins (case-insensitive, `[bot]` optional). Without it the only review bot is `coderabbitai`. Every listed bot counts by authorship: its check runs, reviews and comments. The rate-limit and skip notices are read from CodeRabbit's comment text only. |
| `claudeUsageApi.enabled` | `true` after `claude-usage-api enable`. Off unless it is exactly `true`. |

### Environment overrides

| Variable | Effect |
|---|---|
| `AGENT_LEDGER_HOME` | Moves the ledger home. Set it in Claude Code's environment to move `statusline.jsonl` too. |
| `AGENT_LEDGER_CLAUDE_DIR` | Reads Claude sessions from this folder instead of `~/.claude`. It also stops the real `~/.claude.json`, Codex home, `~/.gemini` and opencode folder from being read, unless you set their own variables. |
| `AGENT_LEDGER_CLAUDE_JSON` | Path of the Claude account file instead of `~/.claude.json`. |
| `AGENT_LEDGER_CODEX_HOME` | A folder that stands in for your home directory when looking for Codex sessions: they are read from `<folder>/.codex/sessions`, `<folder>/.codex/archived_sessions` and so on. |
| `AGENT_LEDGER_ORCA_DIR` | Orca data folder. |
| `AGENT_LEDGER_GEMINI_DIR` | Gemini folder instead of `~/.gemini`. |
| `AGENT_LEDGER_OPENCODE_DIR` | opencode data folder. |
| `CLAUDE_CONFIG_DIR` | Claude Code's own variable. `statusline install` edits the `settings.json` there, and the usage API reads `.credentials.json` there (off macOS). It does not move where sessions are read: use `AGENT_LEDGER_CLAUDE_DIR` for that. |
| `GH_HOST` | Host `gh` talks to. Anything but `github.com` needs `github.repos`. |

## Privacy

Nothing leaves your machine, with two exceptions you start yourself: `sync --github` runs `gh`, which calls GitHub, and `claude-usage-api enable` calls Anthropic as described above.

The cache stores lengths, counts, names, ids, timestamps and token figures. It does not store message text, prompts, tool arguments or tool output. The email, name and account ids in `~/.claude.json` are never read into the ledger.

## License

MIT. See `LICENSE`.

## Platforms

Checked on macOS only. Two default paths are macOS paths (Orca's data folder and the CodexBar history), so on Linux and Windows point `AGENT_LEDGER_ORCA_DIR` at your Orca data folder and expect the Orca and CodexBar sources to be missing otherwise. Linux and Windows are not tested.

## Development

```sh
npm ci
npm run check    # typecheck, Node tests, panel tests, panel build check, and the Orca plugin validate, check and test
```

`npm run check` needs the `orca` CLI on your `PATH`, because `pretypecheck` generates `src/.orca/types`.

### Panel web app

The panel's source is a React app in `web/`. `npm run build:panel` builds it into `src/plugin/app/`, and that output is committed, so Orca loads the plugin from `src/` with no build step. Rebuild and commit `src/plugin/app/` with every change under `web/`; CI fails when the committed build is out of date.

Run the same app in a browser:

```sh
npm run dev            # http://127.0.0.1:5199, this machine's real agent data
npm run dev:fixtures   # http://127.0.0.1:5198, synthetic test fixtures
npm run dev:demo       # http://127.0.0.1:5199 (the next free port), 30 synthetic days
```

`dev:demo` seeds a temporary home with 30 days ending today: three repos (`acme/web`, `acme/api`, `acme/infra`) with worktrees and PRs, sessions in folders outside any repo, Claude and Codex, subagents, many tool classes, cache rebuilds and compactions. The same day gives the same data. Pick the plan with `LEDGER_PLAN=max|pro|enterprise-usd|payg|team|codex-only|empty` (default `max`) and the port with `npm run dev:demo -- --port 5300`. The generator is `test/fixtures/demo.ts`.

`LEDGER_DATA` (`real`, `fixtures` or `demo`) is required: the dev server refuses to start without it, so a bare `vite` in a worktree never reads your real ledger. In real mode it also refuses to start when this checkout's cache schema differs from the one in `~/.agent-ledger/cache.db`, because the worker would rebuild the cache under the running Orca plugin. Set `LEDGER_ALLOW_REBUILD=1` to allow that.

The dev server runs the plugin worker (`src/plugin/worker.ts`) in Node and serves its `view` and `plan` requests to the page. In real mode it writes what Orca's worker writes: the ledger cache in `~/.agent-ledger`, and the monthly cap when you save one in the form. It answers only same-origin JSON requests. Outside Orca, `web/src/orca.ts` stands in for the frame API. In Orca, the panel takes its colors and fonts from the `--orca-*` theme variables.

### Project process

How this repo is worked on (tickets, models, review) is in [docs/process/006-workflow.md](docs/process/006-workflow.md). Architecture and metric definitions are in [docs/architecture/001-design.md](docs/architecture/001-design.md), and domain terms in [GLOSSARY.md](GLOSSARY.md).
