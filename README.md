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

### Panel web app

The plugin has one panel, **Agent Ledger**, with the Plan windows and every Ledger view. Its source is a React app in `web/` (shadcn/ui components, Recharts charts). `npm run build:panel` builds it into `src/plugin/app/`, and that output is committed, so Orca loads the plugin from `src/` with no build step. Rebuild and commit `src/plugin/app/` with every change under `web/`; CI fails when the committed build is out of date.

Run the same app in a browser:

```sh
npm run dev            # http://127.0.0.1:5199, this machine's real agent data
npm run dev:fixtures   # http://127.0.0.1:5198, synthetic test fixtures
npm run dev:demo       # http://127.0.0.1:5199 (the next free port), 30 synthetic days
```

`dev:demo` seeds a temporary home with 30 days ending today: three repos (`acme/web`, `acme/api`, `acme/infra`) with worktrees and PRs, sessions in folders outside any repo, Claude and Codex, subagents, many tool classes, cache rebuilds and compactions. The same day gives the same data. Pick the plan with `LEDGER_PLAN=max|pro|enterprise-usd|payg` (default `max`) and the port with `npm run dev:demo -- --port 5300`. The generator is `test/fixtures/demo.ts`.

The dev server runs the plugin worker (`src/plugin/worker.ts`) in Node and serves its `view` and `plan` requests to the page. In real mode it writes what Orca's worker writes: the ledger cache in `~/.agent-ledger`, and the monthly cap when you save one in the form. It answers only same-origin JSON requests. Outside Orca, `web/src/orca.ts` stands in for the frame API, and the theme follows the system or the menu's light and dark choice. In Orca, the panel takes its colors and fonts from the `--orca-*` theme variables.

## Workflow

- **Architecture & design**: Opus + Fable Arena (`docs/architecture/`).
- **Implementation**: Exclusively **Gemini 4 Neon** using `poteto-mode` (`.agents/skills/poteto-mode/SKILL.md`).
- **Tickets**: GitHub Issues (see "Tickets" in `AGENTS.md`). The project context and decisions are in `docs/process/005-contexto-decisiones-y-forma-de-trabajo.md`. The old Linear ids (`FAC-NNN`) map to issue numbers in `docs/linear-migration.md`.
