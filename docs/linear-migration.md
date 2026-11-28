# Migración de Linear a GitHub Issues

El 2026-11-28 el seguimiento de agent-ledger pasó de Linear (proyecto "Agent Ledger", equipo FAC) a GitHub Issues de este repo. Linear sigue en uso para los demás proyectos.

Cómo se mapeó cada cosa:

| Linear | GitHub |
| -- | -- |
| Issue `FAC-NNN` | Issue `#N`. El cuerpo termina con la línea `Migrado de Linear FAC-NNN` |
| Done | Cerrado como completed |
| Canceled / Duplicate | Cerrado como not planned |
| Backlog, Todo, In Progress, In Review | Labels `status:backlog`, `status:todo`, `status:in-progress`, `status:in-review` |
| Prioridad | Labels `priority:urgent`, `priority:high`, `priority:medium`, `priority:low` |
| Labels (Feature, Improvement, Bug) | Labels `Feature`, `Improvement`, `bug` |
| Hito | Milestone con el mismo nombre |
| Padre / hijo (épico FAC-421) | Sub-issues de GitHub |
| blocks / blocked by | Dependencias de GitHub ("blocked by") y la línea "Bloqueado por #N" en el cuerpo |
| related | Línea "Relacionado: #N" en el cuerpo |
| Comentarios | Un comentario "Historial de Linear" por issue, con autor, fecha y texto (las imágenes subidas a Linear no se copiaron) |
| Documento del proyecto | [docs/process/005-contexto-decisiones-y-forma-de-trabajo.md](process/005-contexto-decisiones-y-forma-de-trabajo.md) |

El flujo de trabajo actual está en la sección "Tickets" de `AGENTS.md`.

## Mapa FAC → #

| Linear | GitHub | Título | Estado en Linear | Estado en GitHub | Hito | Padre |
| -- | -- | -- | -- | -- | -- | -- |
| FAC-340 | #56 | agent-ledger: follow-ups del lote del 25/11 (P1 a P9 y roadmap PR 10) | Backlog | abierto | 2. Visibilidad de proceso: base P1–P9 (hecho) |  |
| FAC-353 | #57 | agent-ledger: burndown del plan de Claude y del presupuesto mensual (ítem 41, roadmap PR 12) | Done | cerrado (completed) | 3. Plan de Claude y presupuesto |  |
| FAC-356 | #58 | agent-ledger: restos del roadmap PR 12 (asignación por request, multi-cuenta, doctor CodexBar) | Backlog | abierto | 3. Plan de Claude y presupuesto |  |
| FAC-362 | #59 | agent-ledger: costo de orquestación por corrida (roadmap PR 11) | Backlog | abierto | 4. Costo de orquestación |  |
| FAC-363 | #60 | agent-ledger: motor de fases y esperas (P10) | Backlog | abierto | 5. Fases y esperas |  |
| FAC-364 | #61 | agent-ledger: auditoría de avisos al dueño y stalls (P11) | Backlog | abierto | 5. Fases y esperas |  |
| FAC-365 | #62 | agent-ledger: comparación entre proyectos (P12) | Backlog | abierto | 5. Fases y esperas |  |
| FAC-366 | #63 | agent-ledger: export HTML offline de una sesión (P6) | Backlog | abierto | 7. Vistas en Orca y export |  |
| FAC-367 | #64 | agent-ledger: reporte de proceso para agentes (P13) | Backlog | abierto | 6. Reporte y control de workers |  |
| FAC-368 | #65 | agent-ledger: pestañas Sessions, Flow y Projects en el panel de Orca (P14) | Canceled | cerrado (not planned) | 7. Vistas en Orca y export |  |
| FAC-369 | #66 | agent-ledger: conformidad de workers y señales de falla (P15) | Backlog | abierto | 6. Reporte y control de workers |  |
| FAC-370 | #67 | agent-ledger: retro y reflect de la tanda del burndown (#28 y #29) | Backlog | abierto | 3. Plan de Claude y presupuesto |  |
| FAC-371 | #68 | agent-ledger (opcional): hooks que marcan esperas y avisan en el escritorio | Backlog | abierto | 8. Opcionales |  |
| FAC-372 | #69 | agent-ledger (opcional): spike de receptor OTLP local | Backlog | abierto | 8. Opcionales |  |
| FAC-373 | #70 | agent-ledger (opcional): presupuesto y alertas por ticket | Backlog | abierto | 8. Opcionales |  |
| FAC-374 | #71 | agent-ledger v2 W1-h: Claude windows from the statusline | Done | cerrado (completed) | 8. Opcionales | #76 |
| FAC-413 | #72 | agent-ledger: un solo tab (Ledger + Plan) como web app compilada a panel HTML | Done | cerrado (completed) |  |  |
| FAC-418 | #73 | agent-ledger: Plan weekly chart labels collide at narrow widths | Backlog | abierto |  |  |
| FAC-419 | #74 | agent-ledger: richer synthetic fixtures for the panel web app | Backlog | abierto |  |  |
| FAC-420 | #75 | agent-ledger: type the panel's Orca frame API from Orca's generated types | Backlog | abierto |  |  |
| FAC-421 | #76 | agent-ledger v2: rediseño del panel según feedback del 27/11 (épico) | Backlog | abierto |  |  |
| FAC-431 | #77 | agent-ledger v2 W0-a: Move sync off the request thread and stop dropping caches | Done | cerrado (completed) |  | #76 |
| FAC-432 | #78 | agent-ledger v2 W0-b: Schema for the v2 facts | Done | cerrado (completed) |  | #76 |
| FAC-433 | #79 | agent-ledger v2 W0-c: Panel shell: one navigation row, global filters, old screens out | Done | cerrado (completed) |  | #76 |
| FAC-434 | #80 | agent-ledger v2 W0-d: Chart kit and the model palette | Done | cerrado (completed) |  | #76 |
| FAC-435 | #81 | agent-ledger v2 W1-g: GPT API prices and price overrides | Done | cerrado (completed) |  | #76 |
| FAC-436 | #82 | agent-ledger v2 W1-a: Claude adapter: effort, thinking time, command classes, slash skills | Done | cerrado (completed) |  | #76 |
| FAC-437 | #83 | agent-ledger v2 W1-b: Claude timeline: MCP tool name and permission waits | Done | cerrado (completed) |  | #76 |
| FAC-438 | #84 | agent-ledger v2 W1-c: Codex adapter: effort and plan facts | Done | cerrado (completed) |  | #76 |
| FAC-439 | #85 | agent-ledger v2 W1-d: Repo and worktree per session | Done | cerrado (completed) |  | #76 |
| FAC-440 | #86 | agent-ledger v2 W1-f: Snapshot endpoint and session detail | Done | cerrado (completed) |  | #76 |
| FAC-441 | #87 | agent-ledger v2 W1-e: Subscriptions found on this machine | Done | cerrado (completed) |  | #76 |
| FAC-442 | #88 | agent-ledger v2 W2-a: Plan screen | Done | cerrado (completed) |  | #76 |
| FAC-443 | #89 | agent-ledger v2 W2-b: Models screen | Done | cerrado (completed) |  | #76 |
| FAC-444 | #90 | agent-ledger v2 W2-c: Sessions screen with cache history and drill-downs | In Review | abierto |  | #76 |
| FAC-445 | #91 | agent-ledger v2 W2-d: Tools screen | Done | cerrado (completed) |  | #76 |
| FAC-446 | #92 | agent-ledger v2 W2-e: Repos screen | In Review | abierto |  | #76 |
| FAC-447 | #93 | agent-ledger v2 W2-f: Settings: review and edit prices | Done | cerrado (completed) |  | #76 |
| FAC-448 | #94 | agent-ledger v2 W3-a: Measure speed inside Orca | Backlog | abierto |  | #76 |
| FAC-449 | #95 | agent-ledger v2 W3-b: CLI cleanup | Backlog | abierto |  | #76 |
| FAC-450 | #96 | Plugin worker tests depend on the wall clock (fail right before and after local midnight) | Canceled | cerrado (not planned) |  | #76 |
| FAC-451 | #97 | agent-ledger: two worker tests fail near midnight (clock-dependent) | Backlog | abierto |  | #76 |
| FAC-452 | #98 | prs --summary reports zero PRs after a cache schema bump until the first rebuild | Backlog | abierto |  | #76 |
| FAC-453 | #99 | agent-ledger: hermetic test setup (no reads of the real ~/.agent-ledger) | Backlog | abierto |  | #76 |
| FAC-454 | #100 | agent-ledger: Claude models seen in data have no price (claude-haiku-4-5, claude-opus-4-6) | Backlog | abierto |  | #76 |
| FAC-455 | #101 | agent-ledger: plan status-bar test fails when run in the last 15 minutes before local midnight | Backlog | abierto |  | #76 |
| FAC-456 | #102 | agent-ledger: changed adapter facts do not backfill transcripts the cache already indexed | In Review | abierto |  | #76 |
| FAC-457 | #103 | agent-ledger: a crashed sync thread can leave the cache lock held under Orca's live PID | Backlog | abierto |  | #76 |
| FAC-458 | #104 | agent-ledger: fall back to an in-process sync when the sync thread cannot load in Electron | Backlog | abierto |  | #76 |
| FAC-459 | #105 | agent-ledger: tool_span.sub stores positional arguments for Codex and Claude shell calls | Backlog | abierto |  | #76 |
| FAC-460 | #106 | agent-ledger: plan engine mixes Codex rate limits (codex and codex_bengalfox) in one window series | Backlog | abierto |  | #76 |
| FAC-461 | #107 | agent-ledger: Codex exec spans that ran no shell command have no command class (61 % of exec spans) | Backlog | abierto |  | #76 |
| FAC-462 | #108 | Repo and worktree for Codex and Antigravity sessions | Backlog | abierto |  | #76 |
| FAC-463 | #109 | plugin worker test for the CodexBar burndown fails depending on the clock | Backlog | abierto |  | #76 |
| FAC-464 | #110 | agent-ledger: an older checkout rebuilds a newer cache down, and Plan waits or fails in Orca | Done | cerrado (completed) |  | #76 |
| FAC-465 | #111 | agent-ledger: an abort cannot stop a sync waiting on a lock, or a journal sync | Backlog | abierto |  | #76 |
| FAC-466 | #112 | Command classifier: resolve variable programs so 'other' stays under 1 % | Done | cerrado (completed) |  | #76 |
| FAC-467 | #113 | agent-ledger: Codex guarda la rama cruda en request.branch (Claude guarda el hash) | Done | cerrado (completed) |  | #76 |
| FAC-468 | #114 | agent-ledger v2: let loadClaudeData read opencode rows | Done | cerrado (completed) |  | #76 |
| FAC-469 | #115 | agent-ledger v2: decide how a second Claude account in CodexBar shows | Done | cerrado (completed) |  | #76 |
| FAC-470 | #116 | agent-ledger v2: opencode messages billed to a ChatGPT plan | Backlog | abierto |  | #76 |
| FAC-471 | #117 | agent-ledger v2: opencode session_v2 tables | Backlog | abierto |  | #76 |
| FAC-472 | #118 | agent-ledger v2 W1-i: Claude windows from Claude Code's cached usage | Done | cerrado (completed) |  | #76 |
| FAC-473 | #119 | agent-ledger: ventanas de Claude desde la API de uso (opcional, apagado por defecto) | Backlog | abierto |  | #76 |
| FAC-474 | #120 | Codex sessions get no repo (repo_key unset by codex-sync) | Backlog | abierto |  | #76 |
| FAC-475 | #121 | Snapshot tools part grows past 1 MiB within weeks | Backlog | abierto |  | #76 |
| FAC-476 | #122 | agent-ledger v2: optional OAuth usage query for Claude windows (off by default) | Canceled | cerrado (not planned) |  | #76 |
| FAC-511 | #123 | agent-ledger v2: statusline record entry point and wrapper edge cases | Backlog | abierto |  | #76 |
| FAC-513 | #124 | Snapshot: read plan sources once per tick, and say when the parts are from a failed build | Backlog | abierto |  | #76 |
| FAC-514 | #125 | agent-ledger v2: the subscriptions view ignores the claude_json windows reading | Backlog | abierto |  | #76 |
| FAC-515 | #126 | agent-ledger v2: check cachedUsageUtilization windows with resets_at null | Backlog | abierto |  | #76 |
| FAC-518 | #127 | Prices: a hand edit to prices.local.json re-prices the snapshot but not Plan spend | Backlog | abierto |  | #76 |
| FAC-519 | #128 | Prices: long-context rates for models the table has no long-context price for | Backlog | abierto |  | #76 |
| FAC-520 | #129 | Prices: show the edited mark on hand-priced dollars outside Settings | Backlog | abierto |  | #76 |
| FAC-524 | #130 | Mark dollars priced with estimated (derived) rates with ~ | Backlog | abierto |  | #76 |
| FAC-525 | #131 | Plan: Antigravity subscriptions have no window reading in PlanData | Backlog | abierto |  | #76 |
| FAC-526 | #132 | Chart kit: Plan polish findings in TimeChart, Basis, strips, SmallMultiples and the model palette | Backlog | abierto |  | #76 |
| FAC-528 | #133 | Plan: hourly rows and the heatmap use the browser time zone, not the ledger's | Backlog | abierto |  | #76 |
| FAC-529 | #134 | Repos: unpriced-only coverage part and a keyboard tooltip on 'whole PR' | Backlog | abierto |  | #76 |
| FAC-530 | #135 | session(id): page or split the answer when a session grows | Backlog | abierto |  | #76 |
| FAC-532 | #137 | Snapshot: carry unpriced tokens per row, not only unpriced requests | Backlog | abierto |  | #76 |
| FAC-533 | #138 | Sessions: reach the context chart by keyboard | Backlog | abierto |  | #76 |
| FAC-534 | #139 | Tools: slowest calls and command shapes exact for every filter | Backlog | abierto |  | #76 |
| FAC-535 | #140 | command-class: skip break/continue, and classify Codex's exec wrapper | Backlog | abierto |  | #76 |
| FAC-536 | #143 | Snapshot: page the growing parts (tools, hourly) by month so they stay under Orca's answer limit | Backlog | abierto |  | #76 |
