# agent-ledger — Agent Instructions

## Process

- **Mandatory workflow**: Load and follow `.agents/skills/poteto-mode/SKILL.md` for all project work (bundled skills live in `.agents/skills/` and are linked from `.claude/skills/`).
- **Model split**:
  - Architecture & design arenas: **Opus** + **Fable** (`effort: high` max).
  - Product implementation: **Gemini 4 Neon** only.
- **Privacy**: Never commit personal session logs, raw transcripts, prompts, tokens, credentials, or user-specific private paths/data from `~/.claude`, `~/.codex`, `~/.gemini`, `~/.orca`, or `~/Library/Application Support/`. Use synthetic fixtures for tests and sanitized schemas in docs.
- **PRs**: Never merge PRs without explicit owner approval.
