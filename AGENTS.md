# agent-ledger — Agent Instructions

## Process

- **Mandatory workflow**: Load and follow `.agents/skills/poteto-mode/SKILL.md` for all project work (bundled skills live in `.agents/skills/` and are linked from `.claude/skills/`).
- **Model split**:
  - Design arenas: **Opus** + **Fable** (`effort: high` max).
  - Roadmap implementation (`docs/architecture/001-roadmap.md`): **Gemini 4 Neon**.
  - Process tools (P1 to P15 in `docs/process/003-tools-plan.md`): **Sonnet**, with **Opus** only for P10, P13, and P15.
- **Privacy**: Never commit personal session logs, raw transcripts, prompts, tokens, credentials, or user-specific private paths/data from `~/.claude`, `~/.codex`, `~/.gemini`, `~/.orca`, or `~/Library/Application Support/`. Use synthetic fixtures for tests and sanitized schemas in docs.
- **Pre-commit guard**: `.githooks/pre-commit` (installed by `npm ci` via `prepare`) and a CI step run `scripts/check-private-paths.ts`, which rejects files under `local/`, `fixtures/private/`, `.scratch/`, or `.orca/`. Never bypass it with `--no-verify`.
- **PRs**: Never merge PRs without explicit owner approval.

## Navigation

- Read `docs/architecture/001-design.md` for data sources, architecture, and metric definitions.
- Read `docs/architecture/001-roadmap.md` for PR specs, implementation rules, and real-data checks.
- Read `GLOSSARY.md` for exact domain terms.
- Read `CODING_STANDARDS.md` before reviewing diffs or changing locking, storage, or adapter boundaries.
- Read `docs/process/003-tools-plan.md` for the process tools (P1 to P15). Clause table for `agent-ledger spec lint`: `src/process/clauses.json`.

## Checks

- Run `npm ci` once in a fresh worktree before `npm run check` (`typecheck`, Node tests, and Orca plugin `validate`, `check`, and `test`).
- Review is the review-and-fix phase of poteto-mode, run by Claude subagents in the session: Opus on round 1, Sonnet after, Opus when the PR touches concurrency. No review bot is used, and `watch-pr` waits on none.
- Before opening or updating a PR that touches storage, locking, parsing, or concurrency, run a local diff review against `origin/main...HEAD` with `codex exec -m gpt-6.2-sol` against `CODING_STANDARDS.md`.
- `scripts/watch-pr/watch-pr` in poteto-mode needs `bun` on PATH.
- Local `orca plugin test` runs on system Node, while live Orca runs Electron Node 24. Rely on Node 24 CI (`npm test`) and live `orca plugin dev` checks whenever a PR touches runtime APIs or plugin boundaries.
