# agent-ledger — Agent Instructions

## Process

- **Mandatory workflow**: Load and follow `.agents/skills/poteto-mode/SKILL.md` for all project work (bundled skills live in `.agents/skills/` and are linked from `.claude/skills/`).
- **Model split**:
  - Architecture & design arenas: **Opus** + **Fable** (`effort: high` max).
  - Product implementation: **Gemini 4 Neon** only.
- **Privacy**: Never commit personal session logs, raw transcripts, prompts, tokens, credentials, or user-specific private paths/data from `~/.claude`, `~/.codex`, `~/.gemini`, `~/.orca`, or `~/Library/Application Support/`. Use synthetic fixtures for tests and sanitized schemas in docs.
- **PRs**: Never merge PRs without explicit owner approval.

## Navigation

- Read `docs/architecture/001-design.md` for data sources, architecture, and metric definitions.
- Read `docs/architecture/001-roadmap.md` for PR specs, implementation rules, and real-data checks.
- Read `GLOSSARY.md` for exact domain terms.
- Read `CODING_STANDARDS.md` before reviewing diffs or changing locking, storage, or adapter boundaries.

## Checks

- Run `npm ci` once in a fresh worktree before `npm run check` (`typecheck`, Node tests, and Orca plugin `validate`, `check`, and `test`).
- Before opening or updating a PR that touches storage, locking, parsing, or concurrency, run a local diff review against `origin/main...HEAD` with `codex exec -m gpt-6.2-sol` against `CODING_STANDARDS.md`.
- Local `orca plugin test` runs on system Node, while live Orca runs Electron Node 24. Rely on Node 24 CI (`npm test`) and live `orca plugin dev` checks whenever a PR touches runtime APIs or plugin boundaries.
