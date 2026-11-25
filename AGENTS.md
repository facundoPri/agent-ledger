# agent-ledger — Agent Instructions

## Process

- **Mandatory workflow**: Load and follow `.agents/skills/poteto-mode/SKILL.md` for all project work (bundled skills live in `.agents/skills/` and are linked from `.claude/skills/`).
- **Model split**:
  - Design arenas: **Opus** + **Fable** (`effort: high` max).
  - Roadmap implementation (`docs/architecture/001-roadmap.md`): **Gemini 4 Neon**.
  - Process tools (P1 to P15 in `docs/process/003-tools-plan.md`): **Sonnet**, with **Opus** only for P10, P13, and P15.
- **Privacy**: Never commit personal session logs, raw transcripts, prompts, tokens, credentials, or user-specific private paths/data from `~/.claude`, `~/.codex`, `~/.gemini`, `~/.orca`, or `~/Library/Application Support/`. Use synthetic fixtures for tests and sanitized schemas in docs.
- **PRs**: Never merge PRs without explicit owner approval.

## Navigation

- Read `docs/architecture/001-design.md` for data sources, architecture, and metric definitions.
- Read `docs/architecture/001-roadmap.md` for PR specs, implementation rules, and real-data checks.
- Read `GLOSSARY.md` for exact domain terms.
- Read `docs/process/003-tools-plan.md` for the process tools (P1 to P15). Clause table for `agent-ledger spec lint`: `src/process/clauses.json`.

## Checks

- Run `npm ci` once in a fresh worktree before `npm run check` (`typecheck`, Node tests, and Orca plugin `validate`, `check`, and `test`).
- `scripts/watch-pr/watch-pr` in poteto-mode needs `bun` on PATH.
- Local `orca plugin test` runs on system Node, while live Orca runs Electron Node 24. Rely on Node 24 CI (`npm test`) and live `orca plugin dev` checks whenever a PR touches runtime APIs or plugin boundaries.
