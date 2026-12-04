# agent-ledger — Agent Instructions

## Process

- **Mandatory workflow**: Load and follow `.agents/skills/poteto-mode/SKILL.md` for all project work (bundled skills live in `.agents/skills/` and are linked from `.claude/skills/`).
- **Model split**:
  - Design arenas: **Opus** + **Fable** (`effort: high` max).
  - Roadmap implementation (`docs/architecture/001-roadmap.md`): **Gemini 4 Neon**.
  - Process tools (P1 to P15 in `docs/process/003-tools-plan.md`): **Sonnet**, with **Opus** only for P10, P13, and P15.
- **Privacy**: Never commit personal session logs, raw transcripts, prompts, tokens, credentials, or user-specific private paths/data from `~/.claude`, `~/.codex`, `~/.gemini`, `~/.orca`, or `~/Library/Application Support/`. Use synthetic fixtures for tests and sanitized schemas in docs.
- **Content is shown, never stored.** The one exception to "never store content" (owner decision of 2026-12-03, #204): the call drawer's "Show text" reads one tool call's arguments and result from the local transcript and returns them in that one answer (`span-text`, `src/adapters/claude-call-text.ts`). The text is never written to the cache, a snapshot part, the journal, a log, an error message, an export or the panel's storage. A test with `SENTINEL-PRIVATE` guards it. Do not widen it: no other request returns transcript text.
- **Pre-commit guard**: `.githooks/pre-commit` (installed by `npm ci` via `prepare`) and a CI step run `scripts/check-private-paths.ts`, which rejects files under `local/`, `fixtures/private/`, `.scratch/`, or `.orca/`. Never bypass it with `--no-verify`.
- **PRs**: Never merge PRs without explicit owner approval.

## Tickets

Tickets are GitHub Issues in `facundoPri/agent-ledger`. Linear is no longer used for this project (migrated 2026-11-28). Old `FAC-NNN` ids map to issue numbers in `docs/linear-migration.md`.

- **Read a ticket**: `gh issue view <n> --comments`. Find one: `gh issue list --search "<text>" --label <label>`.
- **State**: one `status:*` label per open issue (`status:backlog`, `status:todo`, `status:in-progress`, `status:in-review`). Set `status:in-progress` when you start: `gh issue edit <n> --remove-label status:backlog --add-label status:in-progress`. The `issue-status` workflow moves it to `status:in-review` when a PR says `Fixes #N` or `Part of #N`.
- **Done / canceled**: merging a PR with `Fixes #N` closes the issue as completed. Close a canceled or duplicate issue with `gh issue close <n> --reason "not planned" --comment "<why>"`.
- **PRs**: one PR per issue. In a multi-step issue, `Part of #N` on the first PRs and `Fixes #N` on the last. Never write `Fixes` for an issue that other open PRs still need.
- **Follow-ups**: `gh issue create` (templates in `.github/ISSUE_TEMPLATE/`), then attach it to its parent as a sub-issue: `gh api -X POST repos/facundoPri/agent-ledger/issues/<parent>/sub_issues -F sub_issue_id=$(gh api repos/facundoPri/agent-ledger/issues/<n> --jq .id)`. The v2 epic is the parent of the v2 work.
- **Blocking**: `gh api -X POST repos/facundoPri/agent-ledger/issues/<n>/dependencies/blocked_by -F issue_id=$(gh api repos/facundoPri/agent-ledger/issues/<blocker> --jq .id)`.
- **Priority and kind**: labels `priority:urgent|high|medium|low`, and `bug`, `Feature`, `Improvement`, `decision`. Milestones group the roadmap stages.

## Navigation

- Read `docs/architecture/001-design.md` for data sources, architecture, and metric definitions.
- Read `docs/architecture/001-roadmap.md` for PR specs, implementation rules, and real-data checks.
- Read `docs/process/005-contexto-decisiones-y-forma-de-trabajo.md` for the project context, decisions and way of working.
- Read `GLOSSARY.md` for exact domain terms.
- Read `CODING_STANDARDS.md` before reviewing diffs or changing locking, storage, or adapter boundaries.
- Read `docs/process/003-tools-plan.md` for the process tools (P1 to P15). Clause table for `agent-ledger spec lint`: `src/process/clauses.json`.

## Checks

- Run `npm ci` once in a fresh worktree before `npm run check` (`typecheck`, Node tests, and Orca plugin `validate`, `check`, and `test`).
- Review is the review-and-fix phase of poteto-mode, run by Claude subagents in the session: Opus on round 1, Sonnet after, Opus when the PR touches concurrency. No review bot is used, and `watch-pr` waits on none.
- Before opening or updating a PR that touches storage, locking, parsing, or concurrency, run a local diff review against `origin/main...HEAD` with `codex exec -m gpt-6.2-sol` against `CODING_STANDARDS.md`.
- `scripts/watch-pr/watch-pr` in poteto-mode needs `bun` on PATH.
- Local `orca plugin test` runs on system Node, while live Orca runs Electron Node 24. Rely on Node 24 CI (`npm test`) and live `orca plugin dev` checks whenever a PR touches runtime APIs or plugin boundaries.
