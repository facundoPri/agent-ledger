# agent-ledger

Local-first AI FinOps & session analytics tool (inspired by Revenium.ai) for deep cost, token, context, prompt-cache, skill, tool, ticket, orchestration, and plan-window visibility across coding agent sessions.

- **Headless CLI** for ingestion, analysis, querying, and reports.
- **Orca Plugin** for interactive optimization dashboards right inside Orca.

## Development

Requires Node.js 24 or newer. Running `npm run typecheck`, `npm run check`, or Orca plugin commands also requires the Orca CLI (`orca`) on your `PATH` so `pretypecheck` can generate `src/.orca/types`.

```sh
npm ci
npm test
npm run check
```

## Workflow

- **Architecture & design**: Opus + Fable Arena (`docs/architecture/`).
- **Implementation**: Exclusively **Gemini 4 Neon** using `poteto-mode` (`.agents/skills/poteto-mode/SKILL.md`).
