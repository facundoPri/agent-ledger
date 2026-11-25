# 003: tools plan for process visibility

Status: proposed (2026-11-25), waits for owner approval.

Evidence base: the process diagnosis in [001-diagnosis.md](001-diagnosis.md). Its window is 17.8 hours (2026-11-24 21:00 to 2026-11-25 14:47 local), with 175 sessions, 9,926 requests, and 531 USD API-equivalent on Claude models. In that window provider quota stops were the top bottleneck (Gemini parked agent-ledger work for 292 minutes in three stops, and the GPT 5-hour window reached 100% three times). Finished PRs that wait to be merged came next, at 52% of PR-minutes as an upper bound and about 500 daytime PR-minutes on the owner. Outside tools and ideas: [002-research.md](002-research.md), cited below by idea name such as `wait-taxonomy`. Baseline architecture: [001-design.md](../architecture/001-design.md) ("design 3.5") and [001-roadmap.md](../architecture/001-roadmap.md) ("roadmap rule 6"). Names marked (new) do not exist yet. Every other path and symbol exists in the repo today.

## Resumen

1. Este plan agrega 15 PRs chicos. Convierten los scripts de `scripts/process/` en comandos de agent-ledger, para ver dónde se van el tiempo y los tokens del proceso con workers.
2. Orden: P1 revisa el spec de un worker antes de despacharlo (un spec de implementación trae 4 de 9 cláusulas). P2 guarda en el journal los eventos de items y los mensajes de Orca, que se pierden si Orca los borra. P3 guarda tiempos de herramientas y causas de despertar de los hilos de Claude.
3. Después de P1 a P3 todavía no hay visor. Hay un chequeo de specs que funciona, datos perecederos a salvo, y los hechos de la línea de tiempo en la caché.
4. P4 y P5 dan el visor de sesión y "qué está esperando por vos ahora". P6 exporta una sesión a un HTML de un solo archivo.
5. P7 a P9 suman Codex, Antigravity y GitHub (opcional). P10 a P12 dan fases, esperas, avisos al dueño y comparación por proyecto.
6. P13 junta todo en `agent-ledger process report --json`. P14 lo muestra en Orca. P15 mide cuánto se parece cada worker al camino de referencia.
7. Quedan seis decisiones abiertas, listadas al final. La de quién implementa ya está decidida. Las más importantes son si el visor puede mostrar texto de mensajes (se recomienda que no) y si `spec lint` bloquea o solo avisa.
8. Nada de esto se implementa hasta que lo apruebes.

## What the owner asked for and where it lands

| Ask | PRs | What the owner gets | Finding it answers |
|---|---|---|---|
| (a) Session viewer | P3, P4, P6, P14 | `agent-ledger session <id>` shows turns, tools, skills, subagents, waits, tokens, and cost. A static HTML file draws it. | 175 sessions in the window (Claude 52, Codex 101, Gemini 22; 151 of them made a request) and 9,926 requests that no tool lets him open one by one (001, "Scope and method"). |
| (b) Phases and waits, including waits on the owner without notice | P2, P5, P10, P11 | `agent-ledger flow`, `agent-ledger waits --now`, and a waits history with notify delay. | The audit flags 38 of 96 owner-wait episodes on the three projects as having no Needs you notice. That is an upper bound from an audit that is unreliable until PRs link to items. Quota stops of 60, 124, and 108 minutes (Gemini). The GPT 5-hour window filled three times (001, "Owner notification" and "Stalls and quota stops"). |
| (c) Comparison by project | P9, P12 | `agent-ledger projects` compares lead time, waits, review rounds, requests, and cost per project and per case. | One project takes 71 minutes of lead time per 100 changed lines and another 38 (3 PRs on the second). CodeRabbit is 32% of implementation lead time on one project and 5% on another (001, "Project comparison"). |
| (d) A command for agents | P13 | `agent-ledger process report --json` returns ranked findings with evidence and basis. | Agents cannot query the diagnosis today. They can only read [001-diagnosis.md](001-diagnosis.md), which is a snapshot of one day. |
| (e) Standardization check for workers | P1, P15 | `agent-ledger spec lint` before dispatch. `agent-ledger workers` after the run. | A Claude implementation spec carries 4 of the 9 required clauses (3.3 on average over all worker classes), and `status_before_wait` appears in 1 of 29 specs. Request count varies with a coefficient of variation of 0.69 for Claude workers and 0.36 for Gemini workers. |

## New terms

Add these to [GLOSSARY.md](../../GLOSSARY.md) in the PR that first uses each one. Existing terms stay as they are. A Request is not a turn. A Thread is not a session.

**Tool span**:
One tool call with a start time and an end time, taken from the `tool_use` and `tool_result` records of a Thread. It is a time fact. The derived tool call of design section 4 has no clock.
_Avoid_: Tool call (no time), Addition (an Addition is what entered the context)

**Slice**:
A stretch of a Thread's wall-clock time in one state, `model`, `tool`, or `wait_input`. Slices do not overlap. `tool` wins over `model`, and `model` wins over `wait_input`.
_Avoid_: Turn, step, Segment (a Segment is the run of Requests between two compactions)

**Wait**:
A `wait_input` Slice, with the Wake source that ended it and a Wait owner.
_Avoid_: Idle, gap, Plan window

**Wake source**:
The class of the record that ended a Wait: `human`, `dispatch`, `orca_message`, `task_notification`, `scheduled`, `system`, or `unknown`.
_Avoid_: Trigger, cause

**Wait owner**:
Who or what a Wait was waiting on: `owner`, `coordinator`, `worker`, `ci`, `coderabbit`, `gpt_review`, `quota`, `scheduled`, `background_work`, `idle_done`, or `unknown`. A rule table assigns it, first match wins.
_Avoid_: Blocker, reason

**Phase**:
The stage of the process that a Slice or Request belongs to, such as `planning`, `arena`, `implementation`, `browser_qa`, `handoff`, `review_gpt`, `coderabbit`, `ci`, `owner_wait`, `retro_reflect`, `idle`, or `other`. A rule table assigns it.
_Avoid_: Step, stage, Segment

**Case**:
The joined record of one Ref: its item events, dispatches, sessions, and PR facts.
_Avoid_: Ticket (a ticket is one kind of Ref), job

**Flow efficiency**:
Active time divided by lead time for a Case. Active time is the `model` and `tool` Slice time in the Case's sessions. Lead time runs from the item's creation to the PR's merge.
_Avoid_: Utilization, productivity

**Stall**:
A Wait of 15 minutes or more that no Orca message, item move, or provider limit explains.
_Avoid_: Hang, freeze

**Notify delay**:
The time from a worker's `ask` message to the first signal the owner could see, which is the item entering Needs you. It is null for a silent wait.
_Avoid_: Latency, response time (that is the owner's, not the system's)

**Spec clause**:
One statement a worker spec must contain, with a name, the phrasings that match it in English and Spanish, and the worker classes that require it.
_Avoid_: Feature, requirement, rule

**Conformance**:
The share of a worker class's required items that a worker met, and the first item it missed. The items are Spec clauses for a spec and golden-path steps for a session.
_Avoid_: Compliance, score

## Design decisions that change

**An HTML view ships as an export first (changes design 3.5 and 7).** Design 3.5 and 7 ruled out an HTML chart panel in v1. A timeline is a chart, so the viewer ships first as CLI text, `--json`, and a static self-contained HTML file (P6). The Orca panel stays on `Table`, `KeyValue`, `Badge`, and `Progress` (P14), and an Orca HTML panel is a later optional PR. The cost is that the owner opens a file outside Orca to see the drawing. The gain is that no chart library enters the plugin and the same view model feeds three renderers.

**Antigravity moves into the plan (changes design 1.3).** Design 1.3 deferred Gemini because the transcripts were too thin. The Gemini workers now implement whole PRs, and their transcripts hold per-step timestamps, model, and tokens. P8 adds an `antigravity` adapter and lifts `collect-gemini.ts`. The cost is a third provider path that has no cwd or branch in its transcript, so project and branch come from the Orca join and are `estimated` when the join misses.

**The journal gains two record families (changes design 3.3).** The journal holds only Orca dispatch, task, run, and item-link rows today. P2 adds bot item events and orchestration messages. Neither has another durable home, and Orca prunes `orchestration.db`. Both families are allowlisted to ids, kinds, statuses, timestamps, and lengths. Item titles, questions, replies, and message bodies never enter a journal line. The cost is a larger journal and a stricter allowlist test per family.

**A GitHub adapter uses the network (changes the local-only baseline).** P9 calls `gh` through `node:child_process` `execFile`. It runs only under `sync --github`, only for repos listed in `config.json`, and it stores PR numbers, branch names, times, counts, and comment kinds and lengths. It stores no titles, bodies, or comment text. The cost is a cache that a rebuild cannot refill offline, so `sync --rebuild` keeps the PR tables and `doctor` reports their age.

**The session viewer shows structure only by default (changes nothing, decides a limit).** The viewer shows names, lengths, times, tokens, and cost. Showing message text would need a live read of the local transcript at render time, never cached and never in `--json`. That is an owner decision (open decision 2). The recommendation is no, because a timeline answers where time went, and an exported HTML file gets copied.

## PRs

Size means expected diff. S is under 200 changed lines, M is 200 to 500, and L is 500 to 800. A PR that would pass 800 lines splits at the point named in its Scope. Every PR follows the roadmap's "Rules for every PR". Each PR that lifts a script keeps the script until P13, because the `scripts/process/report-*.ts` files read the collector output. P13 deletes all of them once the product numbers match. Until then each Real check compares against the script.

### P1: spec lint

**Goal.** Tell the owner before a dispatch which required clauses a worker spec lacks. It answers why workers behave differently (the 4-of-9 finding) at the lowest cost, and it needs no new facts.

**Scope.**

- `src/process/clauses.json` (new): the clause table. Each entry has `id`, `patterns` (source and flags, English and Spanish), `classes` (which of `implementation`, `arena`, and `retro` require it), and `why` (one sentence). A JSON file lets the orchestrator bot read it without running TypeScript, as `src/prices/2026-11-25.json` does for prices.
- `src/engine/clauses.ts` (new, pure): `lintSpec(text, table, workerClass)` returns the present and missing clause ids. It lifts the `SPEC_FEATURES` table from `scripts/process/collect-claude.ts`, which has 16 features. The clauses required of an `implementation` worker are `poteto_mode`, `one_pr_per_ticket`, `no_merge`, `babysit`, `status_before_wait`, `worker_done_draft`, and `linear_ticket`. The owner adjusted the plan's original nine on 2026-11-25 (shipped in #14): `gpt_review` is historical and required by no class (so, since the later 2026-11-25 change that removed CodeRabbit, are `coderabbit`, `coderabbit_cap`, and `claude_review_if_risky`, which leaves seven required clauses), the last two of the ten were added from the `implementation-loop` skill, and `small_tier` is informational only. They restate the orchestrator bot's `implementation-loop` skill, which lives in the bot's home folder and not in this repo. The `arena` and `retro` lists start empty and the owner fills them (open decision 5). Since 2026-11-25 GPT no longer reviews, so the `gpt_review` clause stays in the table for history and is not required.
- `src/domain.ts`: `WorkerClass`, `SpecClause`, and `SpecLintResult` (new).
- `src/cli.ts`: `agent-ledger spec lint <file> [--class implementation|arena|retro] [--json]` and `agent-ledger spec clauses [--class C] --json`. The default class is `implementation`. Exit 0 when every required clause is present, 1 when one is missing, and 2 when the file cannot be read. The command prints clause ids only, never spec text.
- `AGENTS.md`: the "Model split" section records the decided implementer split (open decision 1).

**Tests.** A full spec exits 0 for each class. A spec that lacks one clause exits 1 and names exactly that id. English and Spanish phrasings both match. An empty file lacks every required clause. A spec that holds `SENTINEL-PRIVATE` produces no output that contains it. An unreadable path exits 2.

**Real check.** The orchestrator has no dispatch template today. It writes each spec by hand, which is why specs differ. Write one spec for a real ticket that carries all ten clauses and save it outside the repo. `agent-ledger spec lint <file> --class implementation --json` reports 10 of 10 present and exits 0. The same file with its status-before-wait paragraph removed exits 1 and names `status_before_wait`. Lint the specs of the last 10 implementation workers (exported to temporary files) and compare the median with the diagnosis, which measured 4 of 9 over the original nine clauses (including `gpt_review`). The current table has ten, so the baseline for it is a median of 4 of 10, measured on 2026-11-25 over the last 10 implementation specs (the original nine gave 4.5 of 9 on the same specs).

**Model.** Sonnet. The work is a table and a pure function. **Depends on.** None. **Size.** S.

### P2: journal item events and messages

**Goal.** Stop losing the record of who told the owner what. It answers "did anyone tell me this worker was blocked" for every period before the first prune, and it is perishable data, so it goes early.

**Scope.**

- `src/domain.ts`: `ItemEventJournalPayload` and `MessageJournalPayload` (new), added to the `OrcaJournalPayload` union beside `DispatchJournalPayload`. Item event fields are `id`, `itemUid`, `at`, `kind`, `from`, `to`, `actor`, `chars`, `answers`, `cause`, and `ref`. Message fields are `id`, `type`, `at`, `deliveredAt`, `from`, `to`, `fromKind`, `toKind`, `taskId`, `dispatchId`, `threadId`, `chars`, and `outcome`.
- `src/adapters/orca.ts`: `ITEM_EVENT_ALLOWLIST` and `MESSAGE_ALLOWLIST` (new) beside `DISPATCH_ALLOWLIST`. The message query selects `length(m.body)` and never the body. This lifts `mapItemEvents`, `readMessages`, and `endpointKind` from `scripts/process/collect-orca.ts`. The script reads items through `orca` CLI calls. The adapter must read SQLite only. `bot-items.sqlite` holds the same 544 events the CLI returns, so the adapter reads them there with `length()` over the text columns. Confirm the table and column names with a read-only schema query first.
- `src/store.ts`: `hashJournalPayload`, `appendOrcaJournal`, and `readOrcaJournal` accept both families. `projectItemEvents` and `projectMessages` (new) sit beside `projectDispatches`.
- `src/sync.ts`: `syncOrca` reports a count per family. `agent-ledger doctor` reports the oldest item event, the oldest message, and the last prune time from `orchestration_maintenance`.

**Tests.** An unchanged fixture appends nothing on a second snapshot. A new event appends exactly one line. A row deleted from the fixture stays in the journal. Every key in every journal line of each family is in its allowlist. `SENTINEL-PRIVATE` in item titles, question text, reply text, and message bodies appears in no journal line, no view, and no error output. The `chars` value equals the fixture's text length. Two writers at once append no duplicates.

**Real check.** `AGENT_LEDGER_HOME=/tmp/al agent-ledger sync --orca --summary` reports about 544 item events and about 337 messages (counted on 2026-11-25 for events since 2026-11-11). A second run appends 0 lines. The `grep -cE` check of roadmap PR 2, extended with `body|question|reply`, prints 0 for every journal file.

**Model.** Sonnet. The allowlist pattern exists in this adapter. **Depends on.** None. **Size.** M.

### P3: timeline facts for Claude threads

**Goal.** Keep what transcripts hold and agent-ledger drops, so a timeline needs no transcript re-read. It answers where a session's wall-clock time went.

**Scope.**

- `src/domain.ts`: `ToolSpan`, `Wake`, `WakeSource`, `CompactionEvent`, and `ErrorEvent` (new facts). `Slice` and `SliceState` (new) are derived types. Slices are not stored, because a change to the precedence rule would make stored slices stale (design 3.3 rule).
- `src/adapters/claude.ts`: `parseClaudeFile` emits the new facts in its single pass. It pairs `tool_use` and `tool_result` by id, keeps `program` from `extractBashProgramKey` and a new `sub` word for `gh`, `git`, `npm`, and `orca`, and keeps `background`, `resultChars`, `isError`, and the subagent type and model of an `Agent` call. It classifies the user record that starts each turn into a Wake source. This lifts `buildToolCall`, `classifyPrompt`, `parseApiError`, and the span pairing in `scanTranscript` from `scripts/process/collect-claude.ts`, replacing the script's second pass.
- `src/engine/slices.ts` (new, pure): `buildSlices(requests, spans, wakes)` applies the precedence `tool`, then `model`, then `wait_input`.
- `src/store.ts`: tables `tool_span`, `wake`, `compaction_event`, and `error_event`. `CACHE_SCHEMA_VERSION` goes from 1 to 2, which triggers a rebuild.
- `agent-ledger doctor`: the share of Wakes whose source is `unknown`, spans with no end, and out-of-order timestamps.

**Tests.** Spans pair by id, and a torn pair gets `end: null`. Parallel tool calls produce one `tool` Slice that ends at the last end. Each Wake source classifies from a synthetic first user record. The precedence holds when a tool overlaps a model call. `SENTINEL-PRIVATE` in tool input, tool result, and prompt text appears in no cache row and no view (roadmap rule 6). A rebuild and an incremental sync give identical slices.

**Real check.** Over the window, tool, model, and wait minutes from `buildSlices` match `node scripts/process/collect-claude.ts --summary` within 10%. `doctor --summary` reports an unknown Wake share under 1% (the script measured 2 of 1,213 waits, 0.2%). The Claude tool span count for sessions active since 2026-11-11 is about 36,300. Cold `sync --rebuild` stays under 30 s.

**Model.** Sonnet. The rules exist in the script, and the check compares totals. **Depends on.** None. It conflicts with P2 in `src/store.ts` and `src/domain.ts` (see "Order and dependencies"). **Size.** L.

### P4: sessions list and session view

**Goal.** Let the owner enter a session and read its timeline (ask a), and let an agent ask for the same as JSON. It uses the `session-view-json`, `fold-by-subagent`, and `ttl-bucket-field` ideas.

**Scope.**

- `src/engine/session-view.ts` (new, pure): `buildSessionView(facts)` returns the Slices, the top Tool spans by duration, skills, a subagent tree with rolled-up cost (each subagent folds under the `Agent` tool span that started it), compactions, cache breaks from `src/engine/breaks.ts`, Waits with their Wake source, tokens by tier, the write tier of each Request, and cost with `basis`. It lifts `computeSessionBreakdown` and the view assembly of `scripts/process/report-sessions.ts`.
- `src/engine/project.ts` (new): `projectOf(cwd, roots)`. The script gets roots from `orca repo list`, which the product must not call. The first task is to find the repo roots in `profiles/local-default/orca-data.json` (read-only). If they are not there, fall back to the path segment under the Orca workspaces folder.
- `src/views.ts`: `buildSessionsView` and `buildSessionView` (new), with `SessionsView` and `SessionView` types.
- `src/cli.ts`: `agent-ledger sessions [--project P] [--since] [--until] [--json|--summary]` and `agent-ledger session <id-prefix> [--json]`. The text form prints one line per run of Slices, indented by lane. An ambiguous prefix exits 2 and prints the match count only.
- If the diff passes 800 lines, split at the CLI: the view models first, then the commands.

**Tests.** A parent's rolled-up cost equals its own cost plus its children's. A session with two subagents folds them under the right `Agent` spans. Prefix resolution handles zero, one, and many matches. `--summary` holds no ids, paths, or names. The session cost equals `summary --json` filtered to the same threads.

**Real check.** `agent-ledger sessions --since 2026-11-24T21:00-03:00 --until 2026-11-25T14:47-03:00 --summary` reports 52 Claude sessions, about 7,890 Claude requests, and about 531 USD API-equivalent, 78% of it on Opus 5.5. For one session, the numbers match `node scripts/process/report-sessions.ts --session <prefix>` within 1%.

**Model.** Sonnet. **Depends on.** P3. **Size.** M.

### P5: waiting on you, now

**Goal.** Say which sessions wait for the owner right now and since when. This is the live answer to "it waited for me and nobody told me".

**Scope.**

- `src/engine/waiting.ts` (new, pure): `waitingNow(facts, at)` returns rows with session, provider, project, minutes waiting, the linked item's status, and whether an unanswered `ask` message to the coordinator exists. A session waits when its last Slice is `wait_input` and open, it has waited at least 2 minutes, and its last record is less than 24 hours old. An older session with no owner evidence is `idle_done` and not listed. An older session with owner evidence stays in the list, marked stale, until the owner answers. A row counts as waiting for the owner only with owner evidence, which is the owner-facing signal that P11 uses: a linked item in Needs you, or a question the session put to the owner directly. An unanswered `ask` reaches only the coordinator, so that row is listed as waiting for the coordinator. Every other open wait is listed under "waiting, cause unknown", because a session can also wait on CI or on a worker. It uses P2 and P3 facts only, so it does not need the P10 rule tables. P10 later replaces "cause unknown" with the Wait owner.
- `src/views.ts`: `buildWaitingView` (new).
- `src/cli.ts`: `agent-ledger waits --now [--at <ISO>] [--json|--summary]`. `--at` evaluates a past time. The command runs an incremental sync first. P11 adds the history mode of `waits`.
- Status bar: `src/plugin/worker.ts` calls `statusBar.update` with the count once roadmap PR 9 has merged. Before that, the count ships in P14. Check `orca skills get orca-plugin-authoring` for the tone values.

**Tests.** One session waits 20 minutes with its item in Needs you and is listed. A finished worker is `idle_done` and is not listed. A session whose only signal is an unanswered `ask` to the coordinator is listed as waiting for the coordinator with `ask: true`, not as waiting for the owner, and a `reply` on the same `threadId` removes it. `--at` before a Wake lists the session and after it does not. `--summary` holds no ids.

**Real check.** `agent-ledger waits --at 2026-11-25T06:30:00Z --summary` (inside the longest Needs you period of the window, which ran 392 minutes from 06:19Z) lists at least one session with its item in Needs you. Live, leave one test worker blocked and confirm that `waits --now` lists it with an age within 1 minute of the wall clock.

**Model.** Sonnet. **Depends on.** P2, P3. The status bar part needs roadmap PR 9. **Size.** S.

### P6: static HTML export of a session

**Goal.** Draw the session view as one offline file the owner can open and zoom. It uses the `swimlane-timeline`, `context-overlay`, `fold-by-subagent`, and `static-html-export` ideas.

**Scope.**

- `src/render/session-html.ts` (new, pure): `renderSessionHtml(view)` returns one string. Inline CSS and inline SVG, no script, no font, and no link that leaves the file. `<details>` folds each subagent lane.
- Lanes are the main thread, each subagent, and external waits. Wait colors follow the Wait owner (`wait-taxonomy`). A context-size line shows prompt tokens per Request with marks for compactions and cache breaks.
- `src/cli.ts`: `agent-ledger session <id> --html <file>` writes the file with `node:fs`. The file holds names, lengths, times, tokens, and cost only.

**Tests.** The output holds no `src=` or `href=` that points outside the file. Every Slice of the fixture appears as one SVG rect with the right start and width. A fixture with `SENTINEL-PRIVATE` in every text field produces no file that contains it. Folding hides a subagent's spans in the text but keeps its rolled-up cost visible.

**Real check.** Export the longest session of the window. The file is under 2 MB and opens with the network off. Read a screenshot of it with the `orca-cli` browser commands and confirm that lanes, colors, and marks are legible. The span count in the file equals `session <id> --json`.

**Model.** Sonnet. **Depends on.** P4. **Size.** M.

### P7: Codex adapter

**Goal.** Add the second largest source with the same timeline facts, and the limit hits that explain the quota waits. This is roadmap PR 13 moved up and extended.

**Scope.**

- Everything roadmap PR 13 lists for `src/adapters/codex.ts`: `.jsonl.zst` through `zlib.zstdDecompressSync`, plain `.jsonl`, `multica-sessions`, `codex-runtime-home`, Requests from `token_count` deltas, replays below `subagent_history_start_ordinal`, and `rate_limits` as `WindowSample` rows.
- New on top: `ToolSpan` from `parseCall` and `parseCallOutput`, `Wake` from `parseUserText`, a `browser` flag on spans that drive a browser, and `ErrorEvent` rows of kind `quota_rejected` from `CodexLimitHit`. A `codex exec` run carries no Orca id, so a join (new, in `src/engine/join.ts`) links it to the session whose shell call was running when it started. This lifts `parseLine`, `foldSession`, and the join from `scripts/process/collect-codex.ts` and `join.ts` (`linkCodexLauncher`).
- `src/store.ts`: new tables and a schema version bump. `docs/architecture/001-roadmap.md`: replace PR 13 with a pointer to this PR.
- If the diff passes 800 lines, split at the join.

**Tests.** The tests of roadmap PR 13. Plus a limit hit creates an `ErrorEvent`, a `codex exec` run joins its launcher, and a browser-driving call sets `browser`. The sentinel test passes for rollout text, tool output, and shell commands.

**Real check.** Over the window, `sessions --summary` shows 101 Codex sessions, 77 of them with requests. 26 of 57 `codex exec` runs hit the limit, and 24 of them did so before their first request (±10%). Over all time, roadmap PR 13's real check still holds (about 62k requests, about 96% cached).

**Model.** Sonnet. The roadmap already specifies the hard parts. **Depends on.** P3. **Size.** L.

### P8: Antigravity adapter

**Goal.** Cover the Gemini workers that implement whole PRs, including the quota stops that parked them for 60, 124, and 108 minutes.

**Scope.**

- `src/adapters/antigravity.ts` (new): reads `brain/<conversation>/.system_generated/logs/transcript.jsonl` and `log/*.log` quota lines. It emits Threads, Requests (model and tokens per planner step), `ToolSpan` (a tool step lasts until the next step, so the span is the gap, `estimated`), `Wake`, and `ErrorEvent` of kind `quota_rejected`. It lifts `parseStep`, `buildTimeline`, `readQuotaEvents`, and `attachMethod` handling from `scripts/process/collect-gemini.ts`.
- Project and branch have no cwd in the transcript, so the Orca join supplies them and marks the basis `estimated`. `src/domain.ts` already has `'gemini'` in `Provider`.
- `src/store.ts`: new tables and a schema version bump. `doctor` reports the share of steps with no model (design 1.3 found 24 of 114).

**Tests.** A step with usage and a model that has no entry in `src/prices` keeps its tokens and a `null` cost, and the view prints the cost as unavailable and not as zero. A fixture price entry proves that a priced model gets a cost. This PR adds no Gemini price. A step without a model keeps `null`. A quota log line attaches to the nearest session by id and then by time, with the attach method recorded. A tool step's span ends at the next step. The sentinel test covers transcript text, thinking text, tool arguments, and titles.

**Real check.** `sessions --summary` over the window shows 22 Gemini sessions. The three quota stops appear as `quota_rejected` with durations of 60, 124, and 108 minutes ±10%.

**Model.** Sonnet. **Depends on.** P3. **Size.** L.

### P9: GitHub PR facts

**Goal.** Bring CI and review-bot waits into the data. It answers how long CodeRabbit and CI take after a push, and how many review rounds a PR needs. It uses the `ci-wait-adapter`, `coderabbit-latency`, and `pr-stage-split` ideas.

**Scope.**

- `src/adapters/github.ts` (new): runs `gh api graphql` through `execFile`. It lifts `buildPrFact`, `classifyComment`, and `parseRateLimitWaitSec` from `scripts/process/collect-github.ts`. It stores a `PullRequest` fact (new in `src/domain.ts`) with number, repo name, branch, state, times, additions, deletions, commits, checks (name, times, conclusion, whether it is a review bot), reviews (state, time, inline comment count), and comments (kind, length, time). It stores no title, body, or comment text.
- `agent-ledger sync --github [--repo owner/name]`. The command refuses to run unless `~/.agent-ledger/config.json` lists the repo under `github.repos`. Without `--github`, no sync touches the network.
- `src/engine/prs.ts` (new, pure): `pushesOf`, `codeRabbitWaitMin`, `reviewRounds`, and `readyToMergeMin`, lifted from the script.
- `src/store.ts`: table `pull_request` and a schema version bump. `sync --rebuild` keeps the table, and `doctor` reports its age.
- `waits --now` (P5) gains ready PRs: a PR whose checks passed and whose last bot review finished on the final head, with no linked item in Needs you. A ready PR with no linked item in Needs you is the case the audit cannot classify, so the join below matters.
- The join of PRs to items must record each PR↔item link and report PRs that have no item (9 of 53 in the window).

**Tests.** A fixture with CodeRabbit result times gives the right wait per push. A force push changes the pushed time source. Rate-limit notices are counted. `SENTINEL-PRIVATE` in titles, bodies, and comments appears in no row. Without `--github`, a stub `gh` on `PATH` is never called. A repo missing from `config.json` is refused.

**Real check.** For each listed repo, `agent-ledger prs --summary` (new, a thin view) reports a CodeRabbit median of 4.6 minutes (p90 9.4) and 1 to 2 review rounds per PR over the window. One project reports no CI check runs.

**Model.** Sonnet. **Depends on.** None. Merge after P7 and P8 for `src/store.ts` (see "Order and dependencies"). **Size.** M.

### P10: phases and waits engine

**Goal.** Say where each Case got stuck and why. It answers ask (b) for every provider: the Phase of each Slice, the Wait owner of each Wait, and flow efficiency. It uses the `wait-taxonomy`, `flow-efficiency-per-case`, `process-event-log`, and `variant-table` ideas.

**Scope.**

- `src/engine/phases.ts` (new, pure): `PHASE_RULES`, `classifyPhase`, `IDLE_CAP_MS`. It lifts `scripts/process/phases.ts`.
- `src/engine/waits.ts` (new, pure): `WAIT_RULES`, `attributeWait`, `isPollingCall`, and `isOvernight`. The overnight offset constant becomes a parameter that the CLI fills from the system time zone. Waits report uncapped and capped at 1 hour (`wait-taxonomy`).
- `src/engine/cases.ts` (new, pure): the join from session to dispatch to item to PR, lifted from `scripts/process/join.ts` (`linkSessionDispatches`, `linkDispatchItems`, `linkItemPrs`, `linkBranchPrs`). When roadmap PR 10 has merged, the join takes its refs from `Evidence` instead.
- `src/views.ts`: `buildFlowView` (new). `src/cli.ts`: `agent-ledger flow [--by phase|project|model|owner] [--since] [--until] [--json|--summary]`. Each number carries a `basis`. Concurrent sessions are counted once in a wall-clock total.
- The hard part is the precedence between overlapping causes. A rule table is ordered, and each rule has an id that appears in `--json` so a wrong call can be traced. The PR states the order and the reason for each adjacent pair.
- If the diff passes 800 lines, split at the join: P10a holds `cases.ts`, P10b the two rule tables and the view.
- On 2026-11-25 the owner moved GPT out of reviews and browser QA (browser work runs on Sonnet). Later that day the owner dropped CodeRabbit: review is the Claude review-and-fix phase of poteto-mode in the session (Opus on round 1, Sonnet after, Opus for concurrency), and `watch-pr` waits for no bot. The `coderabbit` Wait owner and phase stay for history. The phase rules keep the `review_gpt` phase and the `gpt_review` Wait owner for history, but do not expect them in new data.

**Tests.** One synthetic fixture per Wait owner. A wait that matches two rules gets the first rule's owner and records its id. A background subagent running during a wait makes the owner `background_work`. A finished worker that waits for a new dispatch is `idle_done`. The idle cap changes totals and nothing else. Concurrent sessions do not double count in the wall-clock total.

**Real check.** `agent-ledger flow --by owner --summary` over the window matches `node scripts/process/report-flow.ts --summary` within 5%. It reports 57 Needs you periods ±10%. The overnight waits of about 6 hours are classified `owner` and flagged overnight. With overnight and over-cap waits dropped, the split over the three projects and the orchestrator chats is about 810 minutes for `owner`, 490 for `quota`, 450 for `coordinator`, 130 for `coderabbit`, and under 10 for `ci`.

**Model.** Opus. The rule precedence and the join decide whether the numbers can be trusted, and a wrong order silently moves hours between owners. **Depends on.** P2, P3, P7, P8, P9. Work can start after P3 against fixtures. **Size.** L.

### P11: owner notification audit and stalls

**Goal.** Show which waits on the owner went unannounced and how long the owner learned of a block after it happened. It answers ask (b) on notice.

**Scope.**

- `src/engine/notify.ts` (new, pure): for each worker Wait with owner `owner` it computes three times and one delay.
  - `blockedAt` is the time of the worker's first unanswered `ask` message in the Wait. With no `ask`, it is the start of the Wait, or the ready time for a ready PR.
  - The owner-facing signals are the item's move into Needs you and a question the session put to the owner directly. P5 uses the same two. A message that reaches only the coordinator is not one, because the owner does not see it.
  - `notifiedAt` is the time of the first owner-facing signal at or after `blockedAt`, whichever kind it is. When the item was already in Needs you at `blockedAt`, which happens when a question arrives during an open Needs you period, `notifiedAt` is `blockedAt`.
  - `answeredAt` is the owner's reply.
  - Notify delay is `notifiedAt - blockedAt`. It is never negative.
  - A silent wait has no owner-facing signal. A PR that is ready to merge (all checks passed and the last bot review done on the final head) with no owner-facing signal, which means no item in Needs you and no direct question to the owner, is a silent wait too. This needs P9 facts. A PR with no linked item cannot be classified and is reported apart.
  - A Stall is a Wait of 15 minutes or more with no explanation (`STALL_AFTER_MS`, new constant).
- View `waits` history: `agent-ledger waits [--since] [--until] [--json|--summary]` lists blocked at, notified at, answered at, notify delay, silent waits, Stalls nobody saw, and quota stops with their reset time. It uses the `wait-cost-estimate` idea to price tokens re-read after a Wait, crossing a TTL when the gap exceeds the Request's write tier.
- `src/views.ts`: `buildWaitsView` (new). `src/cli.ts`: the history mode of the `waits` command from P5.

**Tests.** A fixture with `ask` at t0, item move at t0, and reply at t1 gives delay 0 and an answer time. A fixture with no message and an owner wait of 40 minutes is silent and a Stall. An owner Wait whose only message is an `ask` to the coordinator, with no item move, is silent too, because the `ask` is not an owner-facing signal. A PR with a failed check on the final head is not ready and is not an owner wait. A fixture with an `ask` that follows the move into Needs you gives delay 0. A fixture with a direct question to the owner and no item move is not silent. A fixture with an item move at t1 and a direct question at t2 gives `notifiedAt` t1. A ready PR whose worker asked the owner directly to merge it, with no item in Needs you, is not silent. A quota stop lists its reset time and is not a Stall. A Wait that crosses the TTL gets a re-read cost and a basis of `estimated`.

**Real check.** `agent-ledger waits --summary` over the window reports about 96 owner-wait episodes on the three projects (±10%), at most 38 flagged as silent, and about 16 Stalls (±10%). The flagged count should drop once P2 and P9 link PRs to items, because the audit cannot tell which notice covers which PR until then. Quota stops show the three Gemini stops and the GPT window filling three times.

**Model.** Sonnet. **Depends on.** P10. **Size.** M.

### P12: project comparison

**Goal.** Compare the three projects and the Cases inside them, so the owner sees which one loses time to waits or review. It uses the `throughput-and-instability`, `model-routing-table`, and `multiplier-by-structure` ideas.

**Scope.**

- `src/engine/projects.ts` (new, pure): per project and per Case, lead time, active time, waits by owner, review rounds, request count, cost with `basis`, and each of those per 100 changed lines. It also reports merged PRs per week next to follow-up fixes and CI reruns, and cost by structure (single worker, worker with subagents, arena).
- `src/views.ts`: `buildProjectsView` (new). `src/cli.ts`: `agent-ledger projects [--project P] [--by case] [--json|--summary]`.
- Projects under a usage share of 10% (`share-threshold-rows`) fold into one "other projects" row, so small projects do not drown the table and the rows still add up to the summary total. `--all` lists every project.
- When roadmap PR 10 has merged, this view reuses its `work` refs. A follow-up task in this PR lists the two join paths that must converge.

**Tests.** A project with no PRs reports lead time `null`. Per-100-line figures use `additions + deletions`. Cases with an unknown project land in `other`. Cost sums per project equal the `summary` total over the same range.

**Real check.** `agent-ledger projects --summary` over the window lists the three projects. Their request counts plus `other` sum to 9,926 (all providers) within 10%. Median lead time of a merged implementation PR is about 71 minutes on account-entry-manager, 44 on agent-ledger, and 151 on link-log. Median Claude cost per PR is about 5 dollars on account-entry-manager and 19 on link-log, and agent-ledger shows `null` because Gemini has no price.

**Model.** Sonnet. **Depends on.** P10, P9. **Size.** M.

### P13: process report

**Goal.** One command an agent can run to draw conclusions on its own (ask d). It composes the views into ranked findings with evidence, basis, and an estimated saving. It uses `ranked-savings` and `share-threshold-rows`.

**Scope.**

- `src/engine/findings.ts` (new, pure): `rankFindings(views)` returns `Finding` rows with `id`, `title`, `evidence` (view name and row ids), `basis`, `usageShare`, `savingMinutesPerWeek`, `savingUsdPerWeek` (null when only time is saved), and `action`. Rank by minutes per week first, then dollars. A finding below 10% share is dropped.
- `src/domain.ts`: `ProcessReport` and `Finding` types. The JSON shape is documented in `docs/process/report-json.md` (new), with a test that serializes a fixture and compares its keys to the document.
- `src/cli.ts`: `agent-ledger process report [--since] [--until] [--json|--summary]`. `--summary` prints aggregates only, with no ids, paths, or names, and is the only form meant for pasting into a PR.
- `src/engine/waste.ts` (roadmap PR 8, merged on 2026-11-25): process findings with a dollar saving join its ranking as rows of kind `process`. Findings with time only appear in a second block after the ranked rows.
- Delete `scripts/process/` in this PR once the Real check passes, and in the same PR replace the commands in the "How to rerun" section of 001 with the `agent-ledger` commands that print the same tables. No file under `src/` imports from it.

**Tests.** The JSON of a fixture matches the documented shape. Findings sort by saving. A finding with no evidence is rejected. `--summary` holds no ids. The report over a fixture equals the concatenation of the underlying views' numbers.

**Real check.** `agent-ledger process report --summary` over the window lists these three findings first, in this order. First, provider quota stops (292 minutes on Gemini in three stops, three fills of the GPT 5-hour window, and 26 of 57 `codex exec` runs at the limit). Second, finished PRs that wait to be merged (52% of PR-minutes as an upper bound, split by cause as 798 on agent-ledger, about 860 overnight, about 280 before the worker reported done, and about 500 daytime PR-minutes on the owner, each ±10%). Third, per-item overhead on account-entry-manager (119 minutes per finished item at the median against 48 on link-log). Each headline number that `scripts/process/report-sessions.ts` and `report-flow.ts` print matches their output within 10%, compared one last time before the same PR deletes them and the collectors. The numbers that came from one-off queries (001 lists them under "What this diagnosis cannot see", and the four-way split of the owner part is one) have no script to compare against. For those, this PR adds the query to the report with a fixture test, and the check is the value 001 states, within 10%.

**Model.** Opus. The estimated saving per finding is the hard part. It must say what the number assumes and refuse to rank a finding whose saving it cannot support. **Depends on.** P10, P11, P12. **Size.** M.

### P14: Orca panel tabs

**Goal.** Show the same view models in the Orca panel: Sessions, Flow, and Projects.

**Scope.**

- `src/plugin/panel.tsx`: three tabs that call `plugin.request('view', { name, range })` for `sessions`, `flow`, and `projects`. Render with `Table`, `KeyValue`, `Badge` (basis), and `Progress` (flow efficiency). The session detail is a `KeyValue` and a `Table` of Slices. No chart. Check `orca skills get orca-plugin-authoring` for any host method, prop, or component beyond those the roadmap already names.
- `src/plugin/worker.ts` and `src/plugin/protocol.ts`: answer the three views, paged under 1 MiB. The waiting count (P5) shows in the status bar if roadmap PR 9 has merged.
- `src/plugin/panel.check.ts`: empty, loading, and populated scenarios per tab.

**Tests.** `mount` the panel with a mock host for each scenario. The worker returns the same JSON as the CLI for the same range.

**Real check.** `orca plugin validate`, `check`, and `test` on `src` exit 0. The panel's totals equal `agent-ledger sessions --json`, `flow --json`, and `projects --json` for the same range. Read a light and a dark `orca plugin shot` PNG.

**Model.** Sonnet. **Depends on.** P4, P10, P12. Roadmap PR 9 for the panel scaffold. **Size.** M.

### P15: worker conformance and failure signals

**Goal.** Check each worker session after the run against its class's golden path, and detect the signs of a worker that lost its way. It answers ask (e) after the fact. It uses `golden-path-spec`, `conformance-score`, `failure-signals`, and `degradation-signals`.

**Scope.**

- `src/process/golden/<class>.json` (new): per worker class, the ordered start steps, end steps, and required Phases. A step names a tool, a Bash `program` and `sub`, or a skill. `src/engine/conformance.ts` (new, pure): `checkPath(session, path)` returns the Conformance share and the first deviating step.
- Detectors in `src/engine/failure-signals.ts` (new, pure), each with a `basis`. A repeated step is the same tool, program, and sub three or more times in a row with equal `resultChars` (transcripts hold no tool input, so this is `estimated`). No verification is a PR created before any Bash call whose program and sub are in a verification list. Unaware of termination is a session past a size threshold with no commit. History loss is the compaction count and the `postTokens` over `preTokens` ratio.
- Spec side: the adapter stores which P1 clauses a session's dispatch spec matched, as ids only (lifted from `specOf` in `collect-claude.ts`). `workers` shows the clause share next to the path share.
- `src/cli.ts`: `agent-ledger workers [--class C] [--since] [--json|--summary]`. `process report` (P13) gains a finding source from this view.

**Tests.** A session that follows its path scores 100%. A session that skips verification names that step as first deviation. Each detector fires on its own fixture and on no other. A repeated step with differing `resultChars` does not fire. Sessions with no class use the `CLASS_RULES` fallback and are labeled `estimated`.

**Real check.** `agent-ledger workers --summary` over the window reports a median clause coverage of about 4 of 9 for implementation workers and about 3.3 on average over all classes (±10%), and a median clause share for `implementation` workers of about 44% on account-entry-manager and on link-log (the link-log mean is 56%). The Claude worker request count varies with a coefficient of variation of 0.69, and Gemini 0.36, within 10%.

**Model.** Opus. Matching a session to an ordered path that tolerates harmless reordering is the hard part. A strict match flags every worker, and a loose match flags none. **Depends on.** P1, P3, P13. **Size.** M.

### Optional, on owner request

- Claude Code `Notification` and `Stop` hooks and Codex `notify` that stamp a Wait and raise a desktop notification (`wait-stamp-hooks`, `owner-wait-notify`). They add a write path that needs the journal allowlist and lock rule.
- An opt-in local OTLP receiver spike for `active_time`, `tool.blocked_on_user`, and `compaction.duration_ms` (`otel-spike`).
- An Orca HTML panel for the timeline, if the static export proves insufficient.
- Per-ticket budgets and alerts (`per-ticket-budget`).

## Order and dependencies

| PR | Depends on | Answers | Model | Size |
|---|---|---|---|---|
| P1 | none | (e) before dispatch | Sonnet | S |
| P2 | none | (b) notice data | Sonnet | M |
| P3 | none | (a) timeline facts | Sonnet | L |
| P4 | P3 | (a) | Sonnet | M |
| P5 | P2, P3 | (b) live | Sonnet | S |
| P6 | P4 | (a) | Sonnet | M |
| P7 | P3 | (a), (b) for Codex | Sonnet | L |
| P8 | P3 | (a), (b) for Gemini | Sonnet | L |
| P9 | none | (b) CI and review waits, (c) | Sonnet | M |
| P10 | P2, P3, P7, P8, P9 | (b) | Opus | L |
| P11 | P10 | (b) notice | Sonnet | M |
| P12 | P9, P10 | (c) | Sonnet | M |
| P13 | P10, P11, P12 | (d) | Opus | M |
| P14 | P4, P10, P12 | (a), (b), (c) in Orca | Sonnet | M |
| P15 | P1, P3, P13 | (e) after the run | Opus | M |

Merge in numeric order unless a pair below says otherwise. These files collect conflicts, and each PR owner rebases after the previous merge.

- `src/cli.ts` and `src/views.ts`. Every PR adds a command or a view. The conflict is only in the registration lines (`CliCommand`, `parseArgs`, `runCli`) and the end of the file. Parallel work is safe if each PR puts its logic in its own new file and rebases the registration last.
- `src/domain.ts`. P2, P3, P7, P8, P9, P10, P11, P12, P13, and P15 append types. Put each PR's types in one block with a comment that names the PR, so a rebase is a block move.
- `src/store.ts`. P2 (journal), P3, P7, P8, and P9 (tables and `CACHE_SCHEMA_VERSION`). Merge P2, then P3, then P7, P8, and P9. Each of the last four bumps the version by one, so the merge order sets the numbers.

Parallel worktrees that touch different files:

- P1 runs alone in new files plus `AGENTS.md` and the registration in `src/cli.ts`. It can run next to P2 or P3.
- P2 and P3 both edit `src/store.ts` and `src/domain.ts`. Run P3's adapter work in parallel, and merge its `src/store.ts` change after P2.
- P4 and P5 run in parallel after P3. P4 owns `src/engine/session-view.ts` and `project.ts`. P5 owns `src/engine/waiting.ts` and the status bar in `src/plugin/worker.ts`.
- P7, P8, and P9 run in parallel. Each owns its adapter file. They share `src/store.ts`, `src/sync.ts`, and `src/domain.ts`.
- P11 and P12 run in parallel after P10. P11 owns `src/engine/notify.ts`, P12 owns `src/engine/projects.ts`.
- P13, P14, and P15 run in parallel. P14 touches only `src/plugin/*`. P15 merges after P13, because it adds a finding source to the report.

## How this fits the existing roadmap

PR 8 (Top Waste Drivers, `src/engine/waste.ts`) merged on 2026-11-25, while this plan was written. Nothing before P13 edits it. P13 adds process findings to its ranking as a new row kind. Roadmap PR 9 to PR 12 stay as they are. PR 9 (status bar and events) matters here, because P5 and P14 use its worker loop and status bar. PR 10 (cost per ticket) and P10 here both join sessions to PRs and items. P10 keeps the join in `src/engine/cases.ts`, and when PR 10 merges, `cases.ts` takes its refs from `Evidence` so there is one join. Roadmap PR 13 (Codex adapter) becomes P7 here, and P7 edits the roadmap to say so. Roadmap Phase 5 lists a Gemini and Antigravity adapter, and P8 takes that item. Roadmap PR 12 (plan windows) reads CodexBar history for Claude only. The diagnosis shows that the Gemini and GPT weekly windows run out first, so PR 12 should read all three history files. `scripts/process/collect-windows.ts` is the prototype.

Process findings join the Top Waste Drivers ranking only when they carry a dollar saving. Time-only findings, such as a 4-hour Needs you wait, appear in `process report` and in a second block under the ranked rows.

## Open decisions for the owner

1. Who implements. Decided, no owner action left. The owner's standing instruction (recorded in the orchestrator's memory on 2026-11-25) is that new agent-ledger process tools are implemented by Sonnet, with Opus only for the complex parts. Gemini 4 Neon stays the implementer of the original roadmap. This plan assigns Opus to P10, P13, and P15. The one remaining action is that P1 records the split in the "Model split" section of AGENTS.md. Architecture and design arenas stay Opus and Fable.
2. Message text in the local HTML export. Recommended default is no. The file shows structure only.
3. GitHub adapter. Recommended default is on for the three repos through `github.repos` in `config.json`, and off for any other repo.
4. Hooks. Recommended default is not now. The transcripts and the P2 journal already give the `ask` time, and a hook adds a write path.
5. Where the golden-path and clause tables live. Recommended default is `src/process/clauses.json` and `src/process/golden/*.json` in this repo, with `agent-ledger spec clauses --json` as the way the orchestrator bot reads them. The alternative is a copy inside the orchestrator's skill, which drifts.
6. Whether `spec lint` blocks a dispatch or warns. agent-ledger only sets an exit code. The orchestrator's skill decides what to do with it. Recommended default is warn for two weeks, with the bot recording the result, then block for the `implementation` class on missing required clauses once P15 shows the conformance share.
7. Thresholds. Recommended defaults are a Stall at 15 minutes, an idle cap of 3 hours, an overnight wait of 3 hours or more, and the system time zone for overnight classification.

## What this plan leaves out

- No hosted observability platform. Langfuse, Phoenix, Datadog, and similar tools need servers or send transcripts off the Mac (002, verdict table).
- No OpenTelemetry collector by default. The spike is optional and local.
- No prompt, message, or tool body capture. Facts hold names, lengths, ids, and times.
- No change to Orca, and no change to the orchestrator's skills from inside agent-ledger. The process changes for them are listed in the diagnosis (`docs/process/001-diagnosis.md`), including the CodeRabbit settings of 002 (`coderabbit-settings`).
