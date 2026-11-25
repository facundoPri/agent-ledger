# 002: research on observing and optimizing coding agents

Status: research, 2026-11-25. Input to the plan for the process features (session viewer, phases and waits, project comparison, `process report --json`, worker standardization check). It compares outside tools and practices against [001-design.md](../architecture/001-design.md) (sections 1, 3, 6, 7), which is the baseline: local-only, Node 24 built-ins, transcripts as the source, facts in a cache, numbers computed at query time.

Evidence labels. **[S]** read in a fetched source. **[Q]** seen only in a search-result snippet, not opened. **[M]** from memory, unverified. **unconfirmed** means no source could back it. Vendor pages are marked as vendor claims.

## Resumen

Esto es lo que dice la investigación, en castellano simple.
1. Copiar la idea, no la herramienta: ninguna herramienta externa mide el proceso completo del dueño (fases, esperas de CI, esperas de su propia aprobación). Hay que construirlo sobre los datos que agent-ledger ya lee.
2. Copiar de TraceLab (Universidad de Washington) el método de espera humana: hueco entre el evento anterior y cada mensaje del usuario. En sus datos el humano ocupa cerca del 90% del tiempo de reloj de una sesión.
3. Copiar de claude-code-log y Langfuse el visor: ramas plegables por subagente, línea de tiempo con zoom y color por tipo de espera.
4. Integrar, con cuidado y opcional: los hooks de Claude Code (Notification, Stop, SessionStart, PreCompact) y `notify` de Codex. Sirven para avisar al dueño cuando un worker espera su aprobación, y para guardar la hora exacta.
5. Integrar como experimento: la telemetría OpenTelemetry de Claude Code. Trae `active_time` (usuario contra CLI), duración de cada petición y de cada herramienta, y el tiempo bloqueado esperando permiso. Hace falta un receptor local pequeño.
6. Copiar de la minería de procesos: casos (ticket o PR), actividades (fases), variantes y conformidad contra un camino de referencia. Es la base del chequeo de estandarización.
7. Copiar de la taxonomía MAST las señales de fallo que se pueden detectar: pasos repetidos, no saber cuándo terminar, terminar antes de tiempo, verificar poco.
8. Cambio de proceso sin código: configurar CodeRabbit para que revise menos (pausa tras 1 o 2 commits, un solo push, borradores) y usar su CLI antes del push.
9. Copiar de Revenium y Vantage: atribución por ticket, presupuestos, alertas y recomendaciones ordenadas por ahorro. Ignorar sus servidores y sus precios.
10. Ignorar: Langfuse, Phoenix, Datadog, SigNoz, Helicone, claude-trace y ccusage como dependencia. Piden servidores, sacan datos de la Mac o duplican lo que ya existe.

## Verdict table

| Name | What it is | Verdict | Reason | Link |
|---|---|---|---|---|
| ccusage | npm CLI, daily/weekly/monthly/session/blocks reports over 20 agents | **copy the idea** | Reads the same files agent-ledger reads; adds no process view. Copy the `session --json` shape and `blocks` | https://github.com/ryoppippi/ccusage |
| agentsview | Local session viewer plus analytics, SQLite, MIT | **copy the idea** | Closest existing tool: "Tool sequences" view for errors, retries, recovery. No timeline or subagent view in its README | https://github.com/kenn-io/agentsview |
| claude-code-log | Python CLI: transcripts to HTML, TUI, zoomable timeline | **copy the idea** | Foldable subagent branches and a zoomable timeline are the viewer patterns to reuse | https://github.com/daaain/claude-code-log |
| claude-code-transcripts | Simon Willison's static HTML transcript tool | **copy the idea** | Static, shareable pages are a good export; ignore `--gist` for privacy | https://simonwillison.net/2025/Dec/25/claude-code-transcripts/ |
| claude-trace | Intercepts API fetch calls, logs full bodies | **ignore** | Stores prompts and raw API data; design 7 already rejects body parsing | https://github.com/badlogic/lemmy/tree/main/apps/claude-trace |
| CodeBurn, tokscale, token-tracker | Local token and cost dashboards for Claude and Codex | **ignore** | Overlap with the existing cost engine; not opened beyond search snippets | https://github.com/AgentSeal/CodeBurn |
| Claude Code OpenTelemetry | Metrics, events, beta traces exported by Claude Code | **integrate** | Only source of `active_time` user vs cli, `tool.blocked_on_user` spans, and API durations. Needs a local receiver (spike first) | https://code.claude.com/docs/en/monitoring-usage |
| Claude Code hooks | 34 hook events run as local commands | **integrate** | Stamp a clock on Notification, Stop, SessionStart, PreCompact; notify the owner. Not the same as the Orca hooks rejected in design 3.5 | https://code.claude.com/docs/en/hooks |
| `/usage`, `/insights`, `/context` | Built-in session cost, attribution, recommendation rows | **copy the idea** | Recommendation rows with a usage share of at least 10% are the format for `process report` | https://code.claude.com/docs/en/costs |
| Agent SDK usage fields | `usage`, `total_cost_usd`, `modelUsage` on result messages | **ignore** | agent-ledger reads transcripts, not SDK streams; confirms the dedupe-by-message-id rule | https://code.claude.com/docs/en/agent-sdk/cost-tracking.md |
| Claude Code Analytics API, org analytics | Admin dashboards for API and Team or Enterprise orgs | **ignore** | Solo subscription use; org and admin keys only | https://code.claude.com/docs/en/costs |
| Codex `[otel]`, `notify`, hooks | Codex log events, turn-complete notify, lifecycle hooks | **integrate** | `notify` and the PermissionRequest hook cover "worker waits for me" on the Codex side | https://learn.chatgpt.com/docs/config-file/config-advanced |
| `codex exec --json` | JSONL event stream for non-interactive runs | **ignore** | Only for runs started with `exec`; rollouts already hold the data | https://developers.openai.com/codex/noninteractive |
| Langfuse | OSS tracing platform (Postgres, ClickHouse, Redis, S3) | **ignore** | Heavy server; Stop-hook ingest sends turns off the process boundary. Copy sessions, traces, observations, timeline and graph tabs | https://langfuse.com/resources/engineering/coding-agent-tracing.md |
| Arize Phoenix | OSS tracing; Claude Code and Codex plugins via hooks | **ignore** | Server plus plugin; captures prompts by default | https://arize.com/docs/phoenix/integrations/coding-agents/claude-code |
| Helicone | LLM gateway and observability | **ignore** | Proxy model; acquired by Mintlify 2026-03, maintenance mode | https://helicone.ai/blog/joining-mintlify |
| Braintrust | Hosted tracing and evals; `trace-claude-code` plugin | **ignore** | Hosted SaaS; transcripts leave the Mac | https://www.braintrust.dev/docs/integrations/developer-tools/claude-code |
| LangSmith, W&B Weave | Hosted LLM observability | **ignore** | No source found for Claude Code or Codex ingest (unconfirmed) | none |
| OpenLLMetry (Traceloop) | OTel SDK for LLM apps | **ignore** | Instruments app code, not coding-agent CLIs | https://www.braintrust.dev/docs/integrations/sdk-integrations/traceloop.md |
| SigNoz, Grafana dashboards | Self-hosted OTel backends with Claude Code dashboards | **ignore** | Server to run. Copy the panel list only | https://signoz.io/docs/claude-code-monitoring/ |
| Datadog LLM Observability | Hosted; OTel GenAI ingest; MCP server with skills | **ignore** | Paid cloud; no dedicated Claude Code OTel guide found (unconfirmed) | https://docs.datadoghq.com/llm_observability/instrumentation/auto_instrumentation |
| Revenium | AI spend metering, attribution, budgets, outcomes | **copy the idea** | Attribution by ticket and trace, budgets, ranked insights | https://docs.revenium.io/llms-full.txt |
| Vantage | Cloud and AI cost reports with normalized AI tags | **copy the idea** | Normalized tags, budgets, anomaly alerts | https://docs.vantage.sh/managed_ai_tags |
| CloudZero | Cost per feature and unit cost platform | **ignore** | Vendor claims only; unit cost already covered by Ticket Unit Economics | https://www.cloudzero.com/ai-cost-management/ |
| Pay-i | AI FinOps vendor | **ignore** | Nothing found (unconfirmed) | none |
| DORA 2025 AI report | Research: AI amplifies the delivery system | **copy the idea** | Frame: throughput up, instability up; measure both | https://dora.dev/dora-report-2025/ |
| Flow efficiency, SPACE | Active time over lead time; five-dimension productivity frame | **copy the idea** | Direct formula for the phases-and-waits view; SPACE warns against activity-only metrics | https://cacm.acm.org/practice/the-space-of-developer-productivity |
| PR cycle-time stages | Coding, pickup, review, deploy (LinearB, Swarmia) | **copy the idea** | Stage split for the PR phase | https://help.swarmia.com/metrics-and-definitions/pull-request-cycle-time |
| CodeRabbit config and CLI | Review bot settings and `coderabbit review --agent` | **integrate** | Process change with no new code; documented rate limits | https://docs.coderabbit.ai/pr-reviews/when-reviews-run.md |
| MAST taxonomy | 14 multi-agent failure modes, 1,642 annotated traces | **copy the idea** | Source for detectable failure signals | https://arxiv.org/html/2503.13657v3 |
| Process mining for agents (COMPASS, SAP ABM) | Event logs, variants, conformance for agent traces | **copy the idea** | Model for the standardization check | https://ceur-ws.org/Vol-4274/paper-39.pdf |
| Anthropic harness guidance | Initializer, progress file, session start and end routine | **copy the idea** | Defines the golden path to check conformance against | https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents |

## 1. Usage and cost tools for Claude Code and Codex transcripts

**ccusage** [S]. MIT, by ryoppippi. Reads local usage files of 20 agents (Claude Code and Codex first, also Gemini CLI and Antigravity). Reports: daily, weekly, monthly, session, `blocks` (Claude 5-hour windows), `statusline` (Claude hook, beta). `--json` on reports; `--no-cost` drops cost fields. The `session --json` output has `agent`, `period` (session id), token counts, `totalCost`, `modelsUsed`, `modelBreakdowns`, `metadata.lastActivity`. The Claude-only form adds `projectPath`, `firstActivity`, `lastActivity` and per-request `entries`. The fetched pages did not say how subagents are counted or give blocks detail. A separate MCP package (`@ccusage/mcp`) is named in a search snippet only [Q].
- Gives the owner: nothing agent-ledger lacks on cost. No phases, waits, or subagent trees.
- Cost: an npm dependency or a second tool. Reads only; data stays local.
- Verdict: **copy the idea**. Copy the `first/lastActivity` and per-entry session shape for the session viewer JSON.

**agentsview** (kenn-io, MIT) [S]. Local-first. Web UI at 127.0.0.1:8080 with live updates, full-text search, activity heatmaps, tool usage, project breakdowns, a "Tool sequences" view for errors, retries and recovery, per-session and per-model cost with cache-aware pricing, HTML and Gist export, CLI with `--json`, MCP setup so agents can search past sessions. Reads 50+ agents into SQLite. Optional Postgres and ClickHouse sync. The README does not mention a timeline or subagent view.
- Gives the owner: a ready session browser today. It would not give phases, waits, or CI.
- Cost: a second local app and database; its cost pricing comes from LiteLLM and OpenRouter rates, which design 5.1 and 7 show are less exact than the measured price table.
- Verdict: **copy the idea** (tool-sequence retry view, agent-readable MCP search). Worth a one-day look as a UI reference, not a dependency.

**Other local analyzers** [Q]. CodeBurn (terminal dashboard with Claude and Codex switch), tokscale (many agents, reads `~/.claude/projects` and `~/.codex/sessions`), token-tracker (Claude and Codex only; notes Codex `last_token_usage` is the per-turn delta and `total_token_usage` is cumulative), tokdash, agent-lens, claude-session-dashboard. Many forks exist. Not opened, so features and maintenance are unconfirmed.
- Verdict: **ignore**. They repeat the cost view.

**What to take**
- `session-json-shape`: per session `{sessionId, project, firstActivity, lastActivity, entries[]}` as the base of the viewer's JSON. Source: ccusage.
- `tool-sequence-view`: sequences of tool calls with error, retry, recovery marks. Source: agentsview.
- `agent-readable-search`: an MCP or CLI query so a worker can ask "what did the last session on this ticket decide". Source: agentsview. Check against the privacy rule before any of it leaves the CLI.

## 2. Claude Code and Codex built-in telemetry

### 2.1 Claude Code OpenTelemetry [S: monitoring-usage page]

Enable with `CLAUDE_CODE_ENABLE_TELEMETRY=1`. Exporters: `OTEL_METRICS_EXPORTER` (`otlp`, `prometheus`, `console`, `none`), `OTEL_LOGS_EXPORTER` (`otlp`, `console`, `none`), `OTEL_TRACES_EXPORTER` (beta, needs `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA`). Protocols `grpc`, `http/json`, `http/protobuf`. No file exporter is listed.

Metrics: `claude_code.session.count` (`start_type` fresh, resume, continue, agents_view), `claude_code.cost.usage`, `claude_code.token.usage` (type input, output, cacheRead, cacheCreation; attribution attributes `agent.name`, `skill.name`, `plugin.name`, `mcp_server.name`, `mcp_tool.name`), `claude_code.active_time.total` (seconds; `type` is `user` for keyboard time or `cli` for tool execution and responses), `claude_code.lines_of_code.count`, `claude_code.pull_request.count`, `claude_code.commit.count`, `claude_code.code_edit_tool.decision`.

Events (logs), all with `event.timestamp` and `event.sequence`: `user_prompt`, `assistant_response`, `api_request` (`duration_ms`, token fields including `cache_creation_5m_tokens` and `cache_creation_1h_tokens`, `cost_usd`, `query_source`, `effort`), `api_error` (`attempt`, `status_code`), `tool_result` (`duration_ms`, `success`, `tool_result_size_bytes`), `tool_decision` (`decision`, `source` such as config, hook, user_temporary, user_reject), `compaction` (`trigger`, `duration_ms`, `pre_tokens`, `post_tokens`, `precompute_reuse`), `subagent_completed` (`agent_type`, `is_async`, `total_tool_uses`, `duration_ms`, `model`, `final_model`, `model_swapped`; its `total_tokens` covers only the final request, so use the token counters with `query_source` subagent for rollups), `skill_activated`, `mcp_server_connection`. Event-only attributes include `prompt.id`, `agent_id`, `parent_agent_id`, `workflow.run_id`.

Traces (beta): `claude_code.interaction` (one per prompt, `interaction.duration_ms`) with children `llm_request` (`ttft_ms`, `stop_reason`), `tool` (with `tool.blocked_on_user` and `tool.execution` children) and subagent spans. `tool.blocked_on_user` has `duration_ms` and `decision` (accept, reject, cancelled). That span is the direct measure of "worker waited for my permission".

Privacy: all content flags default off (`OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT`, `OTEL_LOG_RAW_API_BODIES`). `OTEL_RESOURCE_INCLUDE_HOST` and `OTEL_METRICS_INCLUDE_SESSION_ID` are cardinality controls.
- Gives the owner: waiting-for-permission time, active vs idle split, API latency, compaction duration, which agent type ran. The transcript has none of the first and may lack the others (design 1.1 lists `compact_boundary` pre and post tokens but no duration).
- Cost: a local OTLP receiver. Node 24 has `node:http` and could accept `http/json` into a journal with no dependency. That is a process to keep running, which design 3.5 so far avoids (the worker only syncs files). Hook-free, but any session started without the env vars is missing.
- Verdict: **integrate** as an opt-in spike. Prove first that a plain `node:http` receiver stays up under the Orca worker and that sessions started by Orca inherit the env vars.

### 2.2 Claude Code hooks [S: hooks page, first 200k characters]

34 events: SessionStart, Setup, UserPromptSubmit, UserPromptExpansion, PreSkillShellCommand, PreToolUse, PermissionRequest, PermissionDenied, PostToolUse, PostToolUseFailure, PostToolBatch, Notification, MessageDisplay, SubagentStart, SubagentStop, TaskCreated, TaskCompleted, Stop, StopFailure, TeammateIdle, InstructionsLoaded, ConfigChange, CwdChanged, DirectoryAdded, FileChanged, WorktreeCreate, WorktreeRemove, PreCompact, PostCompact, PreModelSwitch, PostModelSwitch, Elicitation, ElicitationResult, SessionEnd. Common input: `session_id`, `prompt_id`, `transcript_path`, `cwd`, `permission_mode`, `effort`, `hook_event_name`, `agent_id`, `agent_type`. No timestamp field is documented, so a hook script must stamp its own clock. `PostToolUse` has optional `duration_ms` that excludes permission prompts. A `Notification` hook with type `permission_prompt` fires only after the prompt has waited about six seconds. `SessionStart` has `source` (startup, resume, clear, compact, fork) and, for resume or fork, `seconds_since_last_response`. `PreModelSwitch` and `PostModelSwitch` carry `from_model` and `to_model`. `Stop` and `SubagentStop` carry `last_assistant_message`. The Notification `idle_prompt` type, and fields for Stop, PreCompact, SessionEnd, were not confirmed (the page was read only partly).

Design 3.5 and 7 reject "hooks" as a source, but that entry is about Orca plugin hooks (`agent.tool.before`, `agent.tool.after`), which see only Orca terminals. Claude Code's own settings hooks were not evaluated there. The owner also runs a custom `statusLine`, and hooks do not wrap it.
- Gives the owner: an exact wall-clock mark at the moment a worker asked for permission or stopped, plus a trigger to push a desktop notification. That fixes "waiting for my approval without being notified" as a process change, and the same mark becomes a fact for the waits view.
- Cost: a script runs on every matched event and must never fail or block. Writing a timestamp line to `~/.agent-ledger/journal/` would add a second write path next to the sync worker. Keep it to a few events.
- Verdict: **integrate** (minimal: Notification, Stop, SessionStart, PreCompact, SubagentStop).

### 2.3 `/usage`, `/insights`, `/context`, statusline [S: costs page, statusline page]

`/usage` Session block: `Estimated cost`, `Total duration (API)`, `Total duration (wall)`, per-model usage, and since v2.1.251 a `Prompt cache (main)` line: requests, share of input from cache, misses, "expected rebuilds" (compaction or tool-result clearing), warm or cold with TTL. Plan users also get an attribution breakdown (skills, subagents, plugins, MCP servers) and recommendation rows with a share of at least 10% of recent usage, for example "Trim CLAUDE.md". `/insights` writes an HTML report to `~/.claude/usage-data/report.html` for up to 200 sessions and costs tokens. The statusline command receives JSON on stdin with `session_id`, `transcript_path`, `rate_limits.five_hour.used_percentage`, `rate_limits.seven_day.*`, a `prompt_cache` object, and cost and duration fields (field list partly confirmed by grep of the fetched page).
- Gives the owner: nothing persistent. All figures are session-scoped or 24h and 7d windows on one machine.
- Verdict: **copy the idea**: (a) separate "expected rebuild" (compaction) from "miss" in cache accounting if the Cache Break Autopsy does not already; (b) recommendation rows with a share threshold.

### 2.4 Agent SDK, admin and analytics APIs [S]

SDK result messages carry `total_cost_usd` and `modelUsage` (both include subagents) and `usage` (excludes subagents). Parallel tool calls share one message id, so count each id once. Per-step `output_tokens` is a placeholder; read output from the result. `total_cost_usd` is a client-side estimate. This matches the dedupe rule in design 1.1 and the `cost-state` oracle. Org analytics, the Console dashboard and the Claude Code Analytics API need an admin key or Team or Enterprise plan.
- Verdict: **ignore** for ingest. Keep as a cross-check that the dedupe rule is the documented one.

### 2.5 Codex CLI [S: config-advanced, hooks, subagents pages; Q for `exec --json`]

`[otel]` is off by default. Keys: `environment`, `exporter` (`none`, `otlp-http`, `otlp-grpc`), `log_user_prompt` (false by default), `log_agent_responses`, `log_guardian_assessments`, `headers_helper`. Events: `codex.conversation_starts`, `codex.api_request` (duration), `codex.sse_event` (token counts on `response.completed`), `codex.user_prompt`, `codex.tool_decision`, `codex.tool_result` (duration, success). Exact attribute key names were not listed (unconfirmed). `notify = [...]` runs a program on `agent-turn-complete` only, with `type`, `thread-id`, `turn-id`, `cwd`, `last-assistant-message`; it must be in `~/.codex/config.toml`. Lifecycle hooks: SessionStart, SessionEnd, PreToolUse, PermissionRequest, PostToolUse, PreCompact, PostCompact, UserPromptSubmit, SubagentStart, SubagentStop, Stop, Interrupt, PreModelRequest, PostModelRequest, with `turn_id` and a `trigger` on compaction; no timestamp is documented. `codex exec --json` emits `thread.started`, `turn.started`, `turn.completed` (with usage), `turn.failed`, `item.*`, `error` [Q, official docs named in a search summary; item field names differ across SDKs].
- Gives the owner: the `PermissionRequest` hook marks "Codex is blocked on a permission". `notify` marks "Codex finished its turn and waits for the next prompt". A blocked turn has not completed, so `notify` alone cannot see a permission wait. Rollout files already hold timestamps and token counts (design 1.2).
- Verdict: **integrate** the PermissionRequest hook for permission waits and `notify` for turn-end waits; **ignore** `exec --json` and Codex OTel.

**What to take**
- `wait-stamp-hooks`: a tiny local script per agent that appends `{event, session_id, turn_id, ts}` for Notification, PermissionRequest, Stop, SessionStart(source), PreCompact. Feeds the waits view and the notification fix.
- `owner-wait-notify`: desktop notification when `permission_prompt` or `PermissionRequest` has waited more than N minutes. Process change; no agent-ledger code needed.
- `otel-spike`: opt-in local OTLP receiver for `active_time`, `tool.blocked_on_user`, `compaction.duration_ms`, `subagent_completed`.
- `rebuild-vs-miss`: label compaction rebuilds as expected in the cache report.
- `share-threshold-rows`: recommendation rows only above a usage share (Claude uses 10%).

## 3. LLM observability platforms

Common pattern [S]: Claude Code and Codex reach these tools through a Stop hook that runs after each response, or through a plugin, or through native OTel. The unit is session, then trace per turn, then observations (model calls, tool calls). None of them is built around ticket, PR, CI or approval waits.

**Langfuse** [S]. Self-hosting needs web and worker containers, PostgreSQL, ClickHouse, Redis or Valkey, and S3-compatible storage; Docker Compose is the minimum, for local test use only. Claude Code integration: Stop hook, shared session id, per-project env vars in `.claude/settings.json`; Codex via a plugin (Node 22+, Codex 0.128+). Shows spend by developer, project or model, tool-usage analysis, trace timeline with retries, full-text search. The hooks do not capture assembled context (CLAUDE.md, loaded skills). Hook tracing can be disabled locally, so it is telemetry, not enforcement. UI: Tree, Timeline and Graph tabs; the agent graph is inferred from observation timing and nesting [Q]; spans show latency and cost aggregated from children, colored by share of trace latency [Q]. Langfuse went to ClickHouse on 2026-01-16 [Q].
- Verdict: **ignore** (five services for one user). **Copy the idea**: timeline plus tree plus graph over one session, with child cost rolled up to the parent bar.

**Arize Phoenix** [S]. A plugin hooks Claude Code lifecycle events and streams OpenInference spans to Phoenix (default `http://localhost:6006`). One trace per turn, grouped by `session_id`. Prompt and response text are captured by default; `ARIZE_LOG_PROMPTS=false` redacts. The Agent SDK path lacks SessionStart, SessionEnd, Notification and PermissionRequest hooks. Self-host details were not on the page (unconfirmed).
- Verdict: **ignore**. A local server, and default prompt capture conflicts with the privacy rule.

**Helicone** [Q]. Acquired by Mintlify on 2026-03-03; stays live in maintenance mode per its own post. Gateway model.
- Verdict: **ignore**.

**Braintrust** [Q]. Plugin `trace-claude-code` records session, turn, model call, tool and subagent spans; also accepts Claude Code OTel at its OTLP endpoint. Hosted.
- Verdict: **ignore** (data leaves the Mac).

**LangSmith, W&B Weave**: no source on Claude Code or Codex ingest was found (unconfirmed). Verdict: **ignore**.

**OpenLLMetry / Traceloop** [Q]. OTel SDK for apps that call LLM APIs. Not for coding-agent CLIs. Verdict: **ignore**.

**SigNoz and Grafana** [Q]. SigNoz has a Claude Code dashboard template (token use, cost, success rate, engagement; recommended on v0.135.0 or newer). Community stacks `claude-code-otel` (local Grafana at port 3000) and `claude-otel` (Grafana Cloud) exist. Not opened, so currency with the telemetry schema is unconfirmed. Verdict: **ignore**; the panel lists are free reading.

**Datadog LLM Observability** [Q]. Ingests OTel GenAI semantic conventions (1.37+), traces Claude Agent SDK, and ships an MCP server with an `llmobs` toolset and six skills for session classification and failure diagnosis. No Claude Code OTel guide found (unconfirmed). Verdict: **ignore** (paid cloud). **Copy the idea**: "classify sessions" and "diagnose failures" as skills that call `process report --json`.

Anthropic's own research-system article says its team monitors decision patterns and interaction structure without reading conversation contents, to protect privacy [S]. That is the same stance as design 6.1 (`--summary` has no names or ids).

**What to take**
- `session-tabs`: Tree, Timeline, Graph as three views of one session; rolled-up child cost on every parent row. Source: Langfuse.
- `trace-latency-color`: color a bar by its share of the session's wall time. Source: Langfuse changelog.
- `diagnose-skill`: a skill that reads `process report --json` and classifies the session. Source: Datadog skills (idea only).

## 4. AI FinOps products

**Revenium** [S, vendor docs]. Metering of tokens, model, provider, timing and cost. Attribution dimensions: organization, product, customer, agent, department, ticket; trace ids group calls into one workflow. "Outcomes" tie a job to a business result. Budgets and alerts with guardrails. "AI Insights" detectors for anomalies and cost savings, ranked by potential monthly savings. AI coding assistant tracking for Claude Code, Cursor, Codex, Copilot and Gemini CLI, with per-developer PR metrics when GitHub or GitLab is connected. A 2026 InfoQ piece says it moves from observability to financial attribution [Q].
- Gives the owner: nothing new beyond Ticket Unit Economics (design 6.2), except the budget and ranked-savings framing.
- Cost: hosted SaaS; usage data leaves the Mac.
- Verdict: **copy the idea**.

**Vantage** [Q, vendor]. Normalized `vntg:ai:` tags (from August 2026, no backfill), cost reports grouped by tag, budgets, cost alerts, anomaly alerts when token spend deviates from history. Anthropic data comes through an Admin API key. Codex cost gets provider tags, not managed tags.
- Verdict: **copy the idea** (normalized dimensions: project, role, model, phase; budgets; anomaly).

**CloudZero** [Q, vendor]. AnyCost ingests Anthropic Usage and Cost Admin API data into cost per feature, model or workspace. All claims are vendor marketing; no independent evidence. **ignore**.

**Pay-i**: nothing found (unconfirmed). **ignore**.

**What to take**
- `per-ticket-budget`: a budget and an alert on a ticket whose cost or compaction count passes a threshold. Source: Revenium, Vantage.
- `ranked-savings`: order recommendations by $ per week, already in design 6.2 (Top Waste Drivers); extend it to process items (waits, retries).
- `anomaly-flag`: flag a session or ticket whose cost per phase leaves its own history. Source: Vantage. Basis label `estimated`.
- `normalized-dimensions`: one fixed dimension set (project, worker, model, phase, ticket) used in every view and in JSON.

## 5. Session viewers and replay tools

**claude-code-log** (MIT, Python 3.11+, SQLite cache) [S]. HTML per session and a project index, search and filter, Markdown output with a compact mode for feeding an LLM, TUI to browse and resume, zoomable timeline that groups messages by time, sub-agents and rewind forks as foldable branches (minimal theme), per-message and per-session token counts, date filters, `serve` for full-text search. Experimental single-session support for Codex CLI and Antigravity CLI.
- Verdict: **copy the idea**. Best pattern source: foldable subagent branches and a zoomable timeline.

**claude-code-transcripts** (Simon Willison) [S]. Picks a local session, writes `index.html` plus `page_N.html`; `--gist` publishes through GitHub Gist; a `web` command fetches cloud sessions through a reverse-engineered private API that reads an OAuth token from the Keychain. Captures thinking traces.
- Verdict: **copy the idea** (static export). **Ignore** `--gist` and the OAuth path.

**claude-trace** [S]. Injects a fetch interceptor; logs system prompts, tool definitions, outputs, thinking and raw API data to `.claude-trace/` with an HTML viewer; `--extract-token` pulls an OAuth token. A separate `claude-trace-viewer` adds sub-agent detection and timeline [Q].
- Verdict: **ignore**. It captures bodies, which design 7 rejects.

**agentsview**: see section 1.

**claude-code-history-viewer, claude-log-viewer, weavr** [Q]. Seen only in search results. `claude-code-viewer` (the exact name asked for) was not found (unconfirmed).

**Parallel-agent shells** [Q]. Vibe Kanban (BloopAI, one git worktree per task, status view and review UI), Conductor (macOS, Melty Labs, parallel Claude and Codex in worktrees, review and merge flow). No evidence in the results of a timeline view in either. Crystal not found. Verdict: **ignore**; the owner already has Orca for dispatch.

**Claude Code's own `/workflows` view** [S]. A phase list with agent counts, drill-down to agent prompt, recent tool calls and result, filter by status, per-agent token use, a `Large workflow` warning above 25 agents or 1.5M projected tokens, and retry markers `(retry 1)` for stalled agents (stall windows are configurable). A good minimal vocabulary for phases and stalls.

**UI patterns that work (synthesis)**
- Foldable branch per subagent, with its own cost and tool-call count in the fold header (claude-code-log; Claude `subagent_completed` fields).
- One horizontal timeline with swimlanes: main thread, each subagent, human, external (CI, review bot). Not found as a ready pattern in any coding-agent viewer; Langfuse timeline and Jaeger-style waterfalls are the nearest [Q, M].
- Wait-state coloring: agent active, tool running, blocked on permission, human idle, external wait. TraceLab's split of session wall-clock into human thinking, LLM generation and tool execution is the closest published decomposition [S, see section 7].
- Token burn overlay: running context size under the timeline with compaction marks (design 1.1 `compact_boundary` with `preTokens` and `postTokens`).
- Static export: one HTML file per session, no network (Willison).

The design says the plugin panel is a `components` panel with `Table`, `Progress` and `Badge` and rules out an HTML chart panel in v1 (design 3.5, 7). A timeline is a chart. That decision needs a revisit for the viewer, or the viewer ships first as CLI plus a static HTML export.

**What to take**
- `session-view-json`: the CLI `session <id> --json` view model: turns, tool calls with start and end, skills, subagent tree, waits, tokens, cost.
- `fold-by-subagent`: subagent as a collapsible branch with rollup. Source: claude-code-log.
- `swimlane-timeline`: main, each subagent, human, external lanes; wait-state colors.
- `context-overlay`: context size line with compaction and cache-break marks.
- `static-html-export`: one offline file, no fonts or scripts from a CDN. Source: Willison.

## 6. Anthropic and OpenAI guidance

**Prompt caching** [S: Claude Code prompt-caching page, API prompt-caching page].
- Prices relative to base input: 5-minute write 1.25x, 1-hour write 2x, read 0.1x for most models; read 0.05x for Opus 5.5 and Sonnet 5.5; 0.025x for Fable 5.2, Mythos 5.2, Fable 5.1 and Mythos 5.1. This supports design 7 ("fixed cache multipliers" rejected).
- Up to 4 explicit breakpoints, 20-block lookback. Cache hits do not count against rate limits.
- Invalidates the whole cache: tool-definition changes, model switch, and on most models an effort change (not on Fable 5.1 and later, Opus 5.5, Sonnet 5.5, Haiku 5.5 with an API key or subscription). Fast mode has its own cache. Removing old images reprocesses from the earliest changed message. A Claude Code upgrade changes the prefix.
- Keeps the cache: file edits, CLAUDE.md edits mid-session, permission mode change, output style, skills and commands (unless they set a `model`), `/recap`, `/rewind`, spawning a subagent.
- TTL: main conversation gets one hour only on a subscription within included usage; five minutes otherwise. Subagents, workflows, teammates, forks, compaction and titles get five minutes by default even on a subscription. Controls: `promptCacheTtl` / `CLAUDE_CODE_PROMPT_CACHE_TTL`, `subagentPromptCacheTtl` / `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` (both v2.1.242+), `ENABLE_PROMPT_CACHING_1H`, `FORCE_PROMPT_CACHING_5M`.
- Scope: effectively per machine and directory, because the system prompt embeds paths and the first message states the cwd. Sessions in different directories (for example separate worktrees) do not share cache. A fork inherits the parent's prefix; a plain subagent starts its own cache.
- Compaction after a long idle reprocesses the whole history uncached, which is why `/compact` is most expensive when resuming an old session. `idleCompaction` exists (v2.1.290+).
- Idle token use: scheduled tasks, cross-session messages, goal check-ins (max three idle per goal), and prompt suggestions all send context while the session looks idle.

For this owner: a worker that waits on CI or on the owner for more than five minutes (subagent) or one hour (main, subscription) pays an uncached re-read on the next turn. Wait length times context size is the cost of a wait. That is computable from transcripts now (design 5.4 has the TTL counterfactual and idle-resume list).

**Multi-agent and subagents** [S].
- Anthropic's research system: agents use about 4x the tokens of chat, multi-agent about 15x. Token use explains 80% of performance variance on BrowseComp; tool-call count and model choice bring the total to 95%. Opus 4 lead with Sonnet 4 subagents beat single-agent Opus 4 by 90.2% on the internal research eval, concentrated on breadth-first work. It says multi-agent fits poorly where agents must share context or have many dependencies, and names most coding tasks. Start evals with about 20 queries; judge end state for stateful workflows.
- Claude Code costs page: agent teams use about 7x tokens of a standard session when teammates run in plan mode; use Sonnet for teammates; keep teams small. Delegate verbose output (tests, logs, docs) to subagents so only a summary returns; subagent requests still draw on usage. Route simple subagents to `haiku`. Subagent `model` resolution order: per-invocation, definition, `CLAUDE_CODE_SUBAGENT_MODEL`, parent. Extended thinking cannot be turned off on Opus 5.5, Sonnet 5.5, Haiku 5.5 or Fable models; lower effort instead.
- Context engineering article: context rot (recall falls as the window fills); compaction keeps decisions and drops redundant tool output; structured notes outside the window; subagents return 1,000 to 2,000 token summaries; just-in-time retrieval.
- Long-running harness article: an initializer session writes `init.sh`, a progress file, a JSON feature list (agents may change only the status field) and a first commit. Each later session starts by checking the working directory, reading progress notes, git log and the feature list, runs init and a basic end-to-end test, then ends with a commit and progress update. Failure modes named: declaring done early, doing everything at once, undocumented progress, wasted time learning to run the app. Browser end-to-end tests improved bug detection.
- Codex subagents [S]: spawn only on direct request or when AGENTS.md or a skill asks. Subagents inherit the parent's model and reasoning effort unless a custom agent sets its own. Concurrency cap: `max_concurrent_threads_per_session` (`agents.max_threads` is a legacy alias). "Subagent workflows consume more tokens" than single-agent runs. The page names `gpt-6.2-sol` for everyday agents and `gpt-6-luna` for fast narrow work. A 2026 article quotes an OpenAI developer experience engineer that more than two parallel sub-agents is likely wasted [Q, one person's view].

Implication for the owner's split: the arena phase (several agents debating) sits in the case Anthropic says fits worst, shared context with heavy dependencies, and carries the 7x to 15x multiplier. The implementation phase with Gemini is outside the Anthropic and OpenAI guidance. Whether the split pays is a measurement question: cost and cycle time per ticket by structure.

**What to take**
- `wait-cost-estimate`: for each wait, tokens re-read after the wait and $ at the cache read vs uncached rate, using the TTL bucket of that request (main vs other). Flag waits that crossed a TTL.
- `worktree-cache-note`: report that parallel worktrees do not share cache, and that same-directory sequential sessions share only when the git snapshot matches. Process note, no code.
- `ttl-bucket-field`: store the TTL bucket each request used (`ephemeral_5m` vs `ephemeral_1h` already in the transcript usage, design 1.1) in the session view.
- `multiplier-by-structure`: cost per ticket for single worker, worker plus subagents, arena. Compare with the 4x and 15x chat multipliers as a reference only, not a target.
- `model-routing-table`: per role, model, share of tokens, and share of cost; flag a strong model doing bulk reads (the guidance: small model for bulk reads, strong for planning).
- `harness-start-end-check`: see section 8.

## 7. Process metrics applied to coding agents

**DORA 2025 State of AI-assisted Software Development** [S: dora.dev overview; Q: secondary summaries]. AI is an amplifier of the existing delivery system. About 5,000 respondents; roughly 90% use AI at work [Q]. Secondary summaries say throughput now rises with AI while instability still rises [Q]. A seven-capability AI Capabilities Model exists; its capability names were not retrievable from the fetched page (unconfirmed). From memory, unverified: DORA's four keys (lead time for changes, deployment frequency, change failure rate, time to restore) and a later split of failed-deployment recovery and rework rate.
- Use: report throughput and instability together. For a solo owner: PRs merged per week, and reverts, hotfix PRs, or CI reruns per PR as the instability side.
- Verdict: **copy the idea**.

**Flow efficiency** [Q]. Active work time divided by lead time (lead time is active plus waiting). Sources disagree on good values (above 40% from one source; 1 to 5% typical and 15 to 25% good from another). Use as a trend, not a target.

**SPACE** [Q]. Satisfaction and well-being, Performance, Activity, Communication and collaboration, Efficiency and flow (Forsgren and Storey, 2021). Use at least three dimensions; activity counts alone mislead. For the owner: activity (tokens, sessions), efficiency and flow (wait share), performance (merged PRs, rework). Satisfaction cannot be measured from transcripts; note it, do not guess it.

**PR cycle stages** [Q for Swarmia, S for definitions on its help pages' snippets]. Swarmia splits PR cycle time into time in progress (first commit or PR open to review request; draft counts as in progress by default), time in review (review request to approval), and time to merge (approval to merge). Other sources split coding, pickup, review, deploy. Issue cycle time counts only time in the in-progress status and does not pause on weekends. LinearB figures are secondary only: a third-party post says LinearB's 2026 report (8.1M PRs, 4,800+ organizations) shows agentic AI PRs wait 5.3x longer for pickup than unassisted PRs on the same teams, AI PRs are accepted at 32.7% against 84.4% for manual PRs, and reviewers finish AI PRs about 2x faster once they start. The LinearB PDFs could not be read, so these numbers are **unconfirmed** against the primary report. A 2026 vendor analysis (Larridin) claims the coding share of cycle time fell from 50-65% to 25-40% as review rose [Q, vendor estimate].

**Human wait in agent sessions** [S: TraceLab, Univ. of Washington]. Dataset: 665,453 agent steps from Claude and Codex in a public trace pool (session count not stated). Human input wait is the gap, within one session, between the previous event of any type and each user message; positive gaps only. Median about 86 s (Claude 120 s, Codex 59 s), p90 about 15 min, p99 about 11.2 h, longest about 31 days. 79.6% of Claude waits end within 5 minutes and 96.4% within 1 hour, but the long tail holds most of the idle time. Human idle is about 90% (Claude) and 94% (Codex) of session wall-clock; a companion page gives 92.3% human, 3.3% LLM generation, 4.8% tool execution, falling to 64.3% human when each idle gap is capped at one hour [Q]. A second TraceLab note says approval waits appear only as the residual between tool start and result in Codex logs, an upper bound, because approval events are not retained [Q]. A Langfuse user thread says human decision time is recoverable as the gap between an approval-pending trace and the next trace in the session [Q].
- Use: the exact method for the waits view, including the cap sensitivity (report both uncapped and one-hour-capped).
- Verdict: **copy the idea**.

**External waits (CI and review bots)**. GitHub check runs carry `started_at`, `completed_at`, `status` (queued, in_progress, completed) and `conclusion`; list with `GET /repos/{owner}/{repo}/commits/{ref}/check-runs` [S]. Review submission and comment times come from the pull request API (from memory, unverified). CodeRabbit docs do not state a typical review duration [S], so its latency has to be measured from check or comment times. CodeRabbit rate limits per developer on rolling windows [S]: Essentials 5 PR reviews per hour, falling to 1 per hour at 60 or more reviews in 7 days; Team 8 and 70; Advanced 10 and 80; Enterprise adaptive 12 and 90. Pushes count, not commits; web edits, branch updates, force pushes and `@coderabbitai review` each cost one; rate-limited pushes cost nothing. A review is superseded if you push while it runs (about five minutes). Which plan the owner has is unknown. Orca's `bot-items.sqlite` `item_links(kind: pr)` already ties a dispatch to a PR (design 1.4), so PR events can be joined to dispatches.

**CodeRabbit levers** [S]. Config under `reviews.auto_review`: `enabled`, `drafts` (default false), `labels`, `base_branches`, `auto_incremental_review` (default true; false reviews only the first open), `auto_pause_after_reviewed_commits` (default 5; 0 never pauses; rate-limit guidance suggests 1 or 2). Commands: `@coderabbitai review`, `full review`, `resume`, `ignore`, `pause`, `rate limit`. A PR description containing `@coderabbitai ignore` skips review. CLI: `coderabbit review` with `--committed`, `--uncommitted`, `--base`, `--deep`, and `--agent` which emits NDJSON for agents; `coderabbit review findings` replays stored results; auth by browser or an Agentic API key. CLI and IDE reviews have their own limits, not documented with numbers.

**What to take**
- `wait-taxonomy`: five classes per interval: agent generating, tool running, blocked on permission, human idle, external (CI, review bot, merge). Report uncapped and capped at 1 h.
- `flow-efficiency-per-case`: active time over lead time per ticket and per PR, plus the share of each wait class. Label as trend, not target.
- `pr-stage-split`: in progress, in review, to merge, from PR events joined by dispatch.
- `ci-wait-adapter`: optional adapter that reads check-run `started_at` and `completed_at` for a PR head through the local `gh` CLI. It uses the network, so it must be opt-in and its output stays derived facts only.
- `coderabbit-latency`: time from push to first CodeRabbit comment or check completion, from PR events.
- `coderabbit-settings`: set `auto_pause_after_reviewed_commits` to 1 or 2, push once per batch, open as draft, run `coderabbit review --agent` before the first push. Process change.
- `throughput-and-instability`: merged PRs per week next to rework (follow-up fix PRs, CI reruns, reverted commits). Source: DORA.

## 8. Process mining and agent trace analysis

**Process mining applied to agents** [Q]. COMPASS applies process mining to LLM agent behavior in five phases, including extracting event logs from agent output and then running conformance checking or feeding results back into prompt design. SAP Signavio's agent behavior mining converts OpenTelemetry traces from an agent runtime into a log whose data model extends XES with GenAI event types such as `call_llm` and `execute_tool`; standard tools then run discovery, conformance checking and variant analysis (CEUR-WS Vol-4274 paper 39; the PDF could not be read, so details are from a search summary). A RAG-style method checks traces against a model-free baseline of frequent traces and activities (arXiv 2505.22041). PMAx computes process-mining metrics with deterministic code, not with the LLM (arXiv 2408.07720, 2603.15351). Maturity of all of these is unchecked.

Mapping to agent-ledger terms: case id = ticket or PR (design 5.7 already links them); activity = a phase or a canonical step (plan, arena round, implement, browser QA, handoff, review, CI wait, approval wait, merge, retro); timestamp from transcripts, Orca dispatches and PR events; resource = worker and model. Variants are distinct activity sequences per case. Conformance compares a case's sequence to a reference path.

**MAST failure taxonomy** [S] (Cemri et al., arXiv 2503.13657, NeurIPS 2025). 14 failure modes in three groups over 1,642 annotated traces from seven open-source multi-agent frameworks. Reported prevalence per mode: step repetition 15.7%, reasoning-action mismatch 13.2%, unaware of termination conditions 12.4%, disobey task specification 11.8%, incorrect verification 9.1%, no or incomplete verification 8.2%, task derailment 7.4%, fail to ask for clarification 6.8%, premature termination 6.2%, loss of conversation history 2.8%, conversation reset 2.2%, ignored other agent's input 1.9%, disobey role specification 1.5%, information withholding 0.85%. The authors argue failures often come from system design, not only model limits. Annotation agreement 0.88 (humans), 0.77 (LLM judge) [Q].

Detectable from transcripts without reading content (names are agent-ledger labels, not MAST terms):
- repeated step: same tool and normalized input three or more times in a row, or an Orca `retry_of_dispatch_id` chain;
- no verification: a ticket reaches PR or merge with no test or typecheck command in its sessions;
- premature termination: a session ends (Stop) and the next dispatch redoes the same files;
- unaware of termination: sessions that run past a turn or token threshold with no commit;
- history loss: compactions per session and the post-compaction token ratio (`postTokens` / `preTokens`);
- conversation reset: `/clear` or a new session id on the same worktree and ticket.

**Standardization and golden paths** [S: Anthropic harness article]. The reference session routine is: confirm working directory; read progress notes, git log, feature list; run init and a basic end-to-end test; work; commit; update progress. A worker conforms when its first N tool calls match that start, and its last calls include a commit and a handoff write.

**What to take**
- `process-event-log`: derived table `(case, activity, start, end, actor, model, source)`; cheap to compute from facts, never stored (design 3.3 rule).
- `variant-table`: distinct phase sequences per project with counts, median duration, median cost. Source: process mining.
- `golden-path-spec`: a small JSON or TS file in the repo listing expected start steps, end steps, and required phases per worker role. Source: Anthropic harness.
- `conformance-score`: share of sessions that match the spec, with the first deviating step named. Source: COMPASS, SAP ABM.
- `failure-signals`: the six detectors above, each with a basis label `exact` or `estimated`. Source: MAST.
- `degradation-signals`: session age, number of compactions, context size at last request, cache breaks, retries; one row per session. Source: context rot article, `/usage` cache line.

## Ideas ranked for agent-ledger

| # | Idea | Source | Feeds |
|---|---|---|---|
| 1 | Wait taxonomy from event gaps: generating, tool, blocked on permission, human idle, external; report uncapped and 1 h capped | TraceLab https://tracelab.cs.washington.edu/exp/human_in_the_loop/human_input_wait ; Claude OTel `tool.blocked_on_user` https://code.claude.com/docs/en/monitoring-usage | phases and waits; session viewer |
| 2 | Session view model: subagents as foldable branches with rollup cost, swimlane timeline, wait colors, context overlay with compaction marks | https://github.com/daaain/claude-code-log ; https://langfuse.com/docs/observability/features/agent-graphs.md | session viewer |
| 3 | Process event log per case (ticket or PR) with phases from Orca dispatches, skill use and PR events; variant table and flow efficiency | https://ceur-ws.org/Vol-4274/paper-39.pdf ; https://concepts.dsebastien.net/concept/flow-efficiency/ | phases and waits; project comparison |
| 4 | Owner-wait notification via Claude `Notification` and Codex `notify` or `PermissionRequest`, plus a wall-clock stamp | https://code.claude.com/docs/en/hooks ; https://learn.chatgpt.com/docs/config-file/config-advanced | process change; phases and waits |
| 5 | Cost of a wait: context tokens re-read after a gap, priced by the TTL bucket of the request (main one hour on subscription, subagent five minutes) | https://code.claude.com/docs/en/prompt-caching.md ; https://platform.claude.com/docs/en/build-with-claude/prompt-caching | phases and waits; process report JSON |
| 6 | CI and review-bot waits from GitHub check-run times and PR review times, opt-in through local `gh` | https://docs.github.com/en/rest/checks/runs | phases and waits |
| 7 | CodeRabbit settings: pause after 1 or 2 commits, one push per batch, draft PRs, `coderabbit review --agent` before pushing | https://docs.coderabbit.ai/pr-reviews/when-reviews-run.md ; https://docs.coderabbit.ai/cli.md | process change with no tool |
| 8 | `process report --json`: ranked recommendation rows with usage share, $ per week, basis label; same shape the panel renders | https://code.claude.com/docs/en/costs ; https://docs.revenium.io/llms-full.txt | process report JSON |
| 9 | Golden-path spec and conformance score per worker role, naming the first deviating step | https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents | standardization check |
| 10 | Failure-signal detectors from MAST: repeated step, no verification, premature termination, unaware of termination, history loss | https://arxiv.org/html/2503.13657v3 | standardization check; process report JSON |
| 11 | Degradation row per session: age, compactions, post/pre token ratio, cache breaks, retries; separate expected rebuilds from misses | https://code.claude.com/docs/en/costs ; https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents | session viewer; process report JSON |
| 12 | Cost and cycle time per ticket by structure (single worker, subagents, arena) next to the published 4x and 15x chat multipliers | https://www.anthropic.com/engineering/multi-agent-research-system | project comparison |
| 13 | Model-routing table per role: model, token share, cost share; flag a strong model on bulk reads | https://code.claude.com/docs/en/sub-agents.md | project comparison; process report JSON |
| 14 | Throughput next to instability per project (merged PRs per week; follow-up fixes, CI reruns, reverts); use at least three SPACE dimensions | https://dora.dev/dora-report-2025/ ; https://cacm.acm.org/practice/the-space-of-developer-productivity | project comparison |
| 15 | Opt-in local OTLP receiver spike for `active_time` (user vs cli), `compaction.duration_ms`, `subagent_completed` | https://code.claude.com/docs/en/monitoring-usage | phases and waits; session viewer |

## Open risks and gaps for the planner

- Transcripts hold enough timestamps to separate tool time from wait. `scripts/process/collect-claude.ts` confirms it: it builds a timeline of model, tool, and wait slices from `tool_use` to `tool_result` gaps. Design 1.1 says every record has a timestamp and 0.5% are out of order. What stays unconfirmed is separating permission-prompt wait from tool run time inside one tool slice. The gap between a `tool_use` record and its `tool_result` record includes any permission wait, so it is an upper bound on tool time [I, from the TraceLab note that Codex logs behave the same way].
- Hooks and OTel add write paths that design 3.3 does not have (the journal holds only Orca rows). Any new journal source needs the allowlist rule and a lock, as in 3.3.
- The viewer needs a chart. Design 3.5 and 7 rejected an HTML chart panel for v1. The decision should be reopened explicitly, or the viewer starts as CLI plus static HTML export.
- Gemini and Antigravity data is no longer thin. `scripts/process/collect-gemini.ts` reads Antigravity transcripts and logs and gets requests, tokens, tool calls, and quota stops with reset times for 22 sessions in the window. What is still missing is a price for Gemini models in `src/prices`, so Gemini cost is reported as tokens and plan-window percentage. ccusage and claude-code-log list Antigravity and Gemini CLI as sources; their parsers are a reference, not confirmed to carry timing.
- Model names in the Codex subagent docs differ between pages (unverified which is current).
- The owner's CodeRabbit plan, and so the real rate limit, is unknown.

## Sources

All accessed 2026-11-25. "Opened" means fetched and read; "search" means a search result or snippet relied on without opening the page.

Opened
- Monitor usage (Claude Code OpenTelemetry), https://code.claude.com/docs/en/monitoring-usage (two reads, first 200k characters)
- Hooks reference, https://code.claude.com/docs/en/hooks (characters 0 to 200k of 301k)
- Manage costs effectively, https://code.claude.com/docs/en/costs
- How Claude Code uses prompt caching, https://code.claude.com/docs/en/prompt-caching.md
- Subagents, https://code.claude.com/docs/en/sub-agents.md (first 100k characters)
- Track cost and usage (Agent SDK), https://code.claude.com/docs/en/agent-sdk/cost-tracking.md
- Customize your status line, https://code.claude.com/docs/en/statusline.md (field names checked by grep only)
- Dynamic workflows, https://code.claude.com/docs/en/workflows.md
- Prompt caching (API), https://platform.claude.com/docs/en/build-with-claude/prompt-caching (first 100k characters)
- How we built our multi-agent research system, https://www.anthropic.com/engineering/multi-agent-research-system
- Effective context engineering for AI agents, https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Effective harnesses for long-running agents, https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
- Codex advanced configuration (OTel, notify, hooks), https://learn.chatgpt.com/docs/config-file/config-advanced (via redirect from developers.openai.com/codex/config-advanced)
- Codex hooks, https://learn.chatgpt.com/docs/hooks.md
- Codex subagents, https://learn.chatgpt.com/docs/agent-configuration/subagents.md (via redirect from developers.openai.com/codex/subagents.md)
- ccusage README, https://github.com/ryoppippi/ccusage
- ccusage session reports, https://ccusage.com/guide/session-reports
- agentsview, https://github.com/kenn-io/agentsview
- claude-code-log, https://github.com/daaain/claude-code-log
- claude-code-transcripts (Simon Willison), https://simonwillison.net/2025/Dec/25/claude-code-transcripts/
- claude-trace, https://github.com/badlogic/lemmy/tree/main/apps/claude-trace
- Tracing coding agents with Langfuse, https://langfuse.com/resources/engineering/coding-agent-tracing.md
- Langfuse self-hosting, https://langfuse.com/self-hosting
- Arize Phoenix Claude Code integration, https://arize.com/docs/phoenix/integrations/coding-agents/claude-code
- Revenium documentation, https://docs.revenium.io/llms-full.txt (first 100k of about 1.07M characters)
- CodeRabbit when reviews run, https://docs.coderabbit.ai/pr-reviews/when-reviews-run.md
- CodeRabbit rate limits, https://docs.coderabbit.ai/management/rate-limits.md
- CodeRabbit CLI, https://docs.coderabbit.ai/cli.md
- TraceLab human input wait, https://tracelab.cs.washington.edu/exp/human_in_the_loop/human_input_wait
- Why Do Multi-Agent LLM Systems Fail? (MAST), https://arxiv.org/html/2503.13657v3 (first 100k characters)
- DORA 2025 report overview, https://dora.dev/dora-report-2025/ (overview only; findings and capability names not on the page)
- LinearB 2026 benchmarks summary (third-party post), https://baeseokjae.github.io/posts/linearb-2026-engineering-benchmarks/
- GitHub REST check runs, https://docs.github.com/en/rest/checks/runs

Opened but unreadable or redirect only
- LinearB 2026 Software Engineering Benchmarks Report PDF, https://assets.linearb.io/image/upload/v1765300694/resources/LinearB_2026_Software_Engineering_Benchmarks_Report.pdf (binary, no text)
- CEUR-WS Vol-4274 paper 39 PDF, https://ceur-ws.org/Vol-4274/paper-39.pdf (binary, no text)
- Codex non-interactive mode, https://developers.openai.com/codex/noninteractive.md (redirected; not read after redirect)

Search only (snippets relied on, pages not opened)
- ccusage variants and ports, https://www.npmjs.com/package/ccusage ; https://pypi.org/project/ccusage/
- agent usage dashboards: https://github.com/AgentSeal/CodeBurn ; https://github.com/junhoyeo/tokscale ; https://github.com/JedIV/token-tracker
- Claude Code viewers: https://pypi.org/project/claude-trace-viewer/ ; https://github.com/jhlee0409/claude-code-history-viewer
- Parallel agent shells: https://www.conductor.build/workflows ; https://www.ycombinator.com/launches/Nwy-vibe-kanban-10x-your-claude-code-usage
- Codex exec JSON events: https://github.com/openai/codex/pull/4525 ; https://docs.rs/crate/apiari-codex-sdk/0.1.3/source/src/types.rs
- Langfuse timeline and agent graphs: https://langfuse.com/changelog/2024-06-12-timeline-view.md ; https://langfuse.com/docs/observability/features/agent-graphs.md ; https://langfuse.com/changelog/2026-08-28-responsive-timeline.md
- Langfuse Claude Code integration: https://langfuse.com/integrations/developer-tools/claude-code.md
- Helicone: https://helicone.ai/blog/joining-mintlify ; https://www.mintlify.com/blog/mintlify-acquires-helicone ; https://hackernoon.com/two-acquisitions-deep-two-still-standing-whats-really-happening-to-open-source-llm-observability
- Braintrust: https://www.braintrust.dev/docs/integrations/developer-tools/claude-code ; https://www.braintrust.dev/docs/integrations/sdk-integrations/traceloop.md
- SigNoz and Grafana: https://signoz.io/docs/claude-code-monitoring/ ; https://signoz.io/docs/dashboards/dashboard-templates/claude-code-dashboard/ ; https://github.com/ColeMurray/claude-code-otel ; https://github.com/li0nel/claude-otel
- Datadog: https://docs.datadoghq.com/llm_observability/instrumentation/auto_instrumentation ; https://docs.datadoghq.com/llm_observability/mcp_server/ (via search listing)
- Revenium coverage: https://thenewstack.io/revenium-ai-cost-observability/ ; https://infoq.com/news/2026/03/revenium-ai-tooling-costs
- Vantage: https://docs.vantage.sh/managed_ai_tags ; https://www.vantage.sh/blog/anthropic-support
- CloudZero: https://www.cloudzero.com/ai-cost-management/ ; https://www.cloudzero.com/blog/cloudzero-anthropic/
- DORA 2025 coverage: https://blog.google/technology/developers/dora-report-2025/ ; https://www.techtarget.com/searchsoftwarequality/news/366631712/Google-DORA-Software-delivery-caught-up-to-AI-coding-tools ; https://www.scrum.org/node/102780
- PR cycle time: https://help.swarmia.com/metrics-and-definitions/pull-request-cycle-time ; https://help.swarmia.com/metrics-and-definitions/issue-cycle-time ; https://larridin.com/developer-productivity-hub/pr-cycle-time-ai-era-bottleneck
- Flow efficiency: https://concepts.dsebastien.net/concept/flow-efficiency/ ; https://clickup.com/blog/flow-efficiency/
- SPACE: https://cacm.acm.org/practice/the-space-of-developer-productivity ; https://queue.acm.org/detail.cfm?id=3454124
- Process mining for agents: https://arxiv.org/html/2505.22041v1 ; https://arxiv.org/pdf/2408.07720 ; https://arxiv.org/html/2603.15351
- Human wait and agent workloads: https://tracelab.cs.washington.edu/exp/session/session_timing_distribution/ ; https://arxiv.org/pdf/2606.30560 ; https://arxiv.org/pdf/2608.15127
- MAST project: https://sky.cs.berkeley.edu/project/mast/ ; https://arxiv.org/abs/2503.13657v3
- Codex subagent commentary: https://mixed-news.com/en/codex-developer-parallel-agents-limit-nous-1393-agents/

Claims from memory, unverified
- DORA four keys and the later rework-rate addition; PR review timestamps available through the GitHub pull request API; Jaeger-style waterfall as a UI pattern.
