# Contributing

## Setup

You need Node.js 24 or newer and the `orca` CLI on your `PATH`.

```sh
npm ci
npm run check    # typecheck, Node tests, panel tests, panel build check, and the Orca plugin validate, check and test
```

`npm ci` also points git at `.githooks/`, whose pre-commit hook runs `scripts/check-private-paths.ts` (see [Privacy](#privacy)). `npm run check` needs the `orca` CLI because `pretypecheck` generates the plugin typings in `src/.orca/types`.

To follow your checkout in a running Orca, load it as a development plugin instead of installing it: `orca plugin dev load "$PWD/src"`, and `orca plugin dev unload "$PWD/src"` to remove it. `orca plugin validate src` and `orca plugin check src` check the folder the way Orca loads it.

## Panel web app

The panel's source is a React app in `web/`. `npm run build:panel` builds it into `src/plugin/app/`, and that output is committed, so Orca loads the plugin from `src/` with no build step. Rebuild and commit `src/plugin/app/` with every change under `web/`; CI fails when the committed build is out of date.

Run the same app in a browser:

```sh
npm run dev            # http://127.0.0.1:5199, this machine's real agent data
npm run dev:fixtures   # http://127.0.0.1:5198, synthetic test fixtures
npm run dev:demo       # http://127.0.0.1:5199 (the next free port), 30 synthetic days
```

`dev:demo` seeds a temporary home with 30 days ending today: three repos (`acme/web`, `acme/api`, `acme/infra`) with worktrees and PRs, sessions in folders outside any repo, Claude and Codex, subagents, many tool classes, cache rebuilds and compactions. The same day gives the same data. Pick the plan with `LEDGER_PLAN=max|pro|enterprise-usd|payg|team|codex-only|empty` (default `max`) and the port with `npm run dev:demo -- --port 5300`. The generator is `test/fixtures/demo.ts`.

`LEDGER_DATA` (`real`, `fixtures` or `demo`) is required: the dev server refuses to start without it, so a bare `vite` never reads your real ledger. In real mode it also refuses to start when this checkout's cache schema differs from the one in `~/.agent-ledger/cache.db`, because the worker would rebuild the cache under a running Orca plugin. Set `LEDGER_ALLOW_REBUILD=1` to allow that.

The dev server runs the plugin worker (`src/plugin/main.ts`, which loads `src/plugin/worker.ts`) in Node and serves its `view` and `plan` requests to the page. In real mode it writes what Orca's worker writes: the ledger cache in `~/.agent-ledger`, and the monthly cap when you save one in the form. It answers only same-origin JSON requests. Outside Orca, `web/src/orca.ts` stands in for the frame API. In Orca, the panel takes its colors and fonts from the `--orca-*` theme variables.

## Releases

`npm run pack:release` writes `dist/agent-ledger-<version>.tgz` with what a user needs: `src/` with the built panel, `package.json`, `LICENSE` and `README.md`. It refuses a dirty tree or a stale panel build. The release workflow attaches the same archive to a GitHub release.

## Privacy

The ledger reads private data: transcripts, prompts, paths and account files. None of it may enter the repository.

- Tests use synthetic fixtures (`test/fixtures/`), with placeholder paths such as `/Users/someone`.
- Never commit session logs, transcripts, prompts, tokens or credentials, or files from `~/.claude`, `~/.codex`, `~/.gemini` or Orca's data folder.
- `scripts/check-private-paths.ts` runs as the pre-commit hook and in CI. It rejects files under `local/`, `fixtures/private/`, `.scratch/` and `.orca/`, and added lines that contain your home folder, your user name in a path, your git email, or a credential (API keys, GitHub and Slack tokens, private keys). The identity checks use whoever runs the hook, so they only work locally; CI repeats the folder, credential and link checks. Do not bypass the hook with `--no-verify`.

## Process scripts

`scripts/process/` holds diagnostics that read your local sessions, phases and waits. They write under `~/.agent-ledger/process/` and never into the repo. The reports name the repos in `AGENT_LEDGER_PROCESS_PROJECTS` (comma-separated, default `agent-ledger`) and group the rest.

## Code and docs

- Read [CODING_STANDARDS.md](CODING_STANDARDS.md) before changing locking, storage or adapter boundaries.
- [docs/architecture/001-design.md](docs/architecture/001-design.md) defines the data sources, architecture and metrics. [docs/design/v2-screens.md](docs/design/v2-screens.md) holds the panel's rules: text, colors and basis marks. [GLOSSARY.md](GLOSSARY.md) defines the domain terms.
- One PR per issue. Use the templates in `.github/`.
- [AGENTS.md](AGENTS.md) holds the instructions for coding agents working in this repo.
