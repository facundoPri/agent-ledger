# v2 panel: screens, navigation, filters, speed and stack

Status: proposed, pending the owner's review. Decided by a design arena (Opus against Fable, moderated by Opus) on 2026-11-27 from the owner's feedback of the same day. How it ran: [v2-process.md](v2-process.md). Tickets: [v2-tickets.md](v2-tickets.md). Screenshots of the winning prototype, all on synthetic fixtures: [v2-shots/](v2-shots/).

Labels. **[M]** measured in the prototype or on this Mac's data. **[I]** inferred. Coverage numbers come from the data ground truth run on 2026-11-27 and from the prototype's own scan of the same data.

## Resumen

- Cinco pantallas: **Plan** (overview), **Models**, **Sessions** (con Skills adentro), **Tools** y **Repos**. Waste, Cache y Tickets salen del panel; la CLI los sigue respondiendo.
- Navegación en una fila: un control segmentado con las cinco. En ancho los filtros van en la misma fila; en angosto, una segunda fila con el resumen de filtros y `$ | Tokens`. Sin menú "…", sin refresh.
- Filtros globales: rango (8 presets y fechas exactas), repo (All, cada repo, Others), harness (con sus suscripciones) y `$ | Tokens`. Las ventanas de Plan ignoran rango y repo porque son de la cuenta, y lo dicen en el título.
- Sin conclusiones automáticas. Cada pantalla abre con una cifra y un gráfico. Lo estimado, lo que no tiene precio y los techos llevan su marca.
- Velocidad: objetivo < 100 ms p95 por cambio de pantalla o filtro. El prototipo mide 17 a 23 ms p95 con datos reales [M]. El enfoque: sync fuera del hilo que responde y un snapshot de rollups que el panel filtra en memoria.
- Stack: SVG y CSS propios, sin Recharts (cuesta 442 a 458 KB minificado [M]) y sin Radix. El prototipo pesa 322 KB en un archivo contra 875 KB de hoy [M].

## What the owner asked, and what it became

| Owner's words (feedback of 2026-11-27) | Decision |
|---|---|
| "casi dos filas de tabs/botones arriba, cosas repetidas y espacio perdido" | One segmented control. Filters are state, not a second set of tabs. |
| "Cambiar de pantalla tarda demasiado" | Snapshot plus in-memory filtering, sync off the request thread. Target under 100 ms p95. |
| "Rango de tiempo seleccionable de verdad … rangos exactos" | Eight presets, including "Previous 2 months" (the two months before this one), plus exact dates. |
| "Repositorio en vez de workspace … All, cada repo, y Others" | Repo filter resolved by git common dir and the Orca worktree path. Others is a row everywhere. |
| "Detectar todas las suscripciones … con un filtro" | One harness filter. Each harness lists its subscriptions. A separate subscription filter would be a second filter for the same thing. |
| "cuánto gastó de la ventana de 5h y de la semanal" | Plan opens on one row per subscription with the 5 h and weekly meters. |
| "planes … sin ventanas pero con costo mensual" | A Month meter against the cap, same row shape. |
| "Más minimalista … hay tablas que no sabe si aportan" | Flat rows, no bordered cards, no readings tables, no stat grids. |
| "Usage / Cost con selector de rango … plata ↔ tokens … heatmap" | Usage follows the global range and unit, with a weekday × hour heatmap. |
| "Las conclusiones automáticas … no suman" | None. Only numbers, computed states ("out by Sun 20:45") and basis notes. |
| "Bash gastó un montón no dice nada: mostrar qué comando" | Tools groups by command shape (`bun test`, `git diff`, `browser`). |
| "ver si las sesiones más caras son las que corren cierto proceso" | Sessions: "What the top 10 ran", top 10 against the rest. |

## Navigation

- One row: `Plan · Models · Sessions · Tools · Repos` as a segmented control. At 360 px the five labels take 185 px of 319 px [M], so no hamburger.
- 900 px and wider: range, repo and harness are three direct controls on the same row, each opening a popover, then `$ | Tokens`.
- Under 900 px: a second row holds the filter summary ("Nov 1 – 27 | All repos | ● ● ●"), which opens a bottom sheet, and `$ | Tokens`, always one tap away. The second row is filter state, not a second set of tabs.
- No refresh button and no "…" menu. Data refreshes on `ledger.changed`. Freshness is the footer: "Data as of Nov 27, 15:00. Dollars are API-equivalent, not a bill."
- JSON export moves to the CLI (`--json`), which already prints every view model.
- Screen and open session live in the URL hash (`#sessions/<id>`), so Back returns from a session to the list.

![Plan, narrow](v2-shots/plan-narrow-light.png) ![Filters, narrow](v2-shots/filters-open-narrow-light.png)

![Filters, wide](v2-shots/filters-open-wide-dark.png)

## Global filters

| Filter | Values | Default |
|---|---|---|
| Range | This month, Last month, Last 2 months, Previous 2 months, 7 d, 30 d, 90 d, All time, exact from/to | This month |
| Repo | All, each repo with its spend in range, Others | All |
| Harness | Checkboxes: Claude, Codex, Gemini, opencode, … each listing its subscriptions | Every harness active in 30 days |
| Unit | `$` or Tokens | `$` |

Rules:
- **Missing prices.** In `$` mode, anything without a price (Codex, Gemini, GPT models run inside Claude Code) never shows as $0. It shows as a "no price" line with its tokens. When nothing in the filter has a price, the screen shows tokens and the `$` segment is disabled with "Nothing in this filter has a price". The saved choice does not change, and the screen returns to `$` when the filter has a price again.
- **Default harnesses.** Those active in the last 30 days. Inactive ones are listed as "no activity in 30 days".
- **What ignores what.** Plan's Limits section is per account, right now: it follows Harness and ignores Range and Repo, and its title says "per account, right now". With a repo chosen it adds one line saying the limits are not per repo. Everything else follows every filter.
- **Others.** Sessions outside any repo (Orca bots, home folder, `/tmp`). Measured: 56.7 % of Claude sessions but 7.0 % of Claude spend (ground truth); 9.3 % of spend in the prototype's stricter resolution [M].

## Plan

**Purpose.** "Am I going to run out, and how much have I spent?" The user decides whether to slow down or switch harness today.

**First thing on screen.** Limits: one flat row per subscription of the chosen harnesses.

| Subscription kind | Row | Data | Coverage |
|---|---|---|---|
| Windows (Claude, Codex, Antigravity) | Meters for 5 h and Week: used %, even-pace tick, and "→ 58 % at reset" or "out by Sun 20:45" | `window_sample`, CodexBar history | Codex exact per request (99.98 %). Claude and Antigravity only through CodexBar: today the last reading was 6.5 h old, so the row says "≈ estimated, read 6h ago", the number and its projection get `~`, and the meter is hatched (the whole meter when the account reading is stale) |
| Monthly (company seat, no windows) | Month meter against the cap with a day-of-month tick, "$1,061 of $1,500 cap", "→ 78 % by Nov 30" | `daily` + `budget.monthlyUsd` | No real sample on this Mac. Built and checked only on fixtures |
| Pay per token (opencode) | Spend only | opencode's own cost | 18.30 USD total, exact |
| Inactive 30 days | One line: "Not shown, no activity in 30 days: opencode" | | |

Hatching means estimated and nothing else, across the whole panel.

**Burndown.** At 900 px and wider, the burndown of the most committed subscription sits to the right of the rows without a click. Under 900 px a tap opens it under its row. It keeps what the owner likes: the measured line, the estimated stretch dotted, the projection at the current pace, the even-pace line, and a vertical bar for the difference with "10 pts ahead". The 5 h windows sit as small bars under the weekly chart on the same time axis. The four stat tiles and the readings tables are gone; one line remains: "burning 0.9 %/h now, 0.8 %/h would last to the reset". For a monthly subscription the detail is the month's cumulative spend against the cap.

**Usage.** Follows every filter, harnesses combined. Total with change against the previous period of the same length, "→ $4,512 by Nov 30 at the last 7 days' pace" when the range is this month, columns per day stacked by harness (by week over 100 days), and a weekday × hour heatmap (90 days of `hourly`). In Tokens mode, a bar of input, output, cache read and cache write. A click on a day narrows the range to that day.

**Where it went.** At 900 px and wider only: the top 3 models, repos and sessions, each linking to its screen. It is the door from overview to detail. In a sidebar it would only make Plan longer.

![Plan, wide](v2-shots/plan-wide-dark.png) ![Plan, wide, light](v2-shots/plan-wide-light.png)

![Monthly plan detail, wide](v2-shots/plan-month-detail-wide-light.png) ![Codex only: no price, $ disabled](v2-shots/plan-codex-only-narrow-light.png)

## Models

**Purpose.** "Which model, in which role and at which effort, takes the spend?" The user decides where to lower effort or move subagents to a cheaper model.

- **First:** the total and "main 43 % · subagents 57 %".
- **One table.** A row per model: dollars, a main/subagent bar, and one cell per effort with the share of the row and its dollars. Cell shade is dollars on one scale for the whole table, so the cell that costs most stands out across models (the owner asked "qué % … y cuánto costó"; both numbers are text, the shade answers "where is the money"). Each model opens into Main agent and Subagents rows, because subagents use effort differently (Opus: main mostly medium, subagents mostly medium and high [M]).
- Effort columns come from the visible models: Claude has low, medium, high and xhigh; Codex adds max and ultra.
- Models without a price are folded: "3 models have no price (3.21B tokens)". Opened, they split by tokens.
- Footer: effort coverage in the range ("Effort is recorded on 97.9 % of the requests in this range. The rest sit under unknown").
- Narrow: one block per model with its effort strip. Wide: the table.
- Data: `daily` by model × effort × role. Coverage: effort on 99.3 % of Claude-model messages and 99.6 % of Codex turns (ground truth); the prototype's join got 93.2 % for Claude [M], see Not verified. Role is 100 %.

![Models, wide](v2-shots/models-wide-light.png) ![Models, narrow](v2-shots/models-narrow-dark.png)

## Sessions

**Purpose.** "Which sessions cost the most, and what were they running?" The user decides which process to change.

- **Ranking** by spend (or tokens) with an inline bar and a signature: date, active time, subagents, "mostly bun test".
- **What the top 10 ran.** For each process (a tool class, a skill, subagents) ten dots, filled when that top-10 session ran it, and the share among the rest. A tool counts for a session when it took at least 10 % of that session's tool time, and a row needs at least 2 of 10. These are counts, not attributed cost; Opus's first version ("curl 45 % of sessions → 79 % of spend") read as cause and both debaters dropped it. Tapping a row filters the list. On real data the result is flat: no process separates the top 10 [M]. That is an honest answer to the owner's question.
- **Skills** is a section of this screen, not a tab: runs, sessions, and active window p50/p90 with "≤". No cost: a skill's cost cannot be attributed (the `Skill` call lasts 28 ms and `attributionSkill` is sticky, ground truth Q5).
- **Detail** (right pane at 900 px and wider, full screen with Back under 900 px):
  - Four figures: cost, active time, requests, subagents. "Active" is defined in one line under the time split: time the model or a tool was running, with waiting on you outside it, and either the overhead between steps or the overlap of parallel calls stated.
  - "Where the time went": model, tools and waiting on you, labelled "estimated, ±5 %". Idle between turns is left out of the bar and stated ("Plus 1d 5h idle between turns").
  - Timeline: lanes for Model, Tools, Skills, You and Subagents, packed so every subagent is drawn, with hour ticks (and the date on the first tick of each day). Idle gaps over 3 minutes fold to a dotted line. When marks merge calls, a "sample" chip says how many: "Drawing 1,185 of 6,180 tool calls and 243 of 6,432 requests; small neighbours merged" (the prototype's top real session). In the product, `session(id)` merges per time bucket and counts every call.
  - Tools by time, models with model and effort switches, subagents one per row sorted by spend (top 10, "Show all 71"), each with type, model · effort, duration, tools and dollars. Grouping by type hid the spread: 98 % are general-purpose, one cost $21.70 and another $0.50 (round 3). Then skills, and context: prompt size per request with compactions and what was re-read, labelled "allocation estimated".
- Sessions outside a repo read "Others · Nov 24, 21:34", so they can be told apart.
- Data: one summary row per session in the snapshot; spans and context come from `session(id)` on demand (they are 7.07 of the prototype snapshot's 8.1 MB [M]).

![Sessions, wide](v2-shots/sessions-wide-light.png)

![Session detail, wide](v2-shots/session-detail-wide-dark.png) ![Session detail, narrow](v2-shots/session-detail-narrow-light.png)

## Tools

**Purpose.** "Which commands take the agent's time, how long do they take, and how often do they fail?" The user decides what to speed up or replace.

- **First:** total time in tools and a bar by family (shell, MCP, built-in, subagents). Human waits are excluded and stated ("Not counted: 2d 16h waiting on your answers"); AskUserQuestion is human time (p50 93 s).
- **Table "By tool or command":** total time with a bar, calls, median, p90, % failed, context cost (what re-reading its results cost later), 14-day activity. Sort by time, calls or context cost. A row opens to examples (command shapes only), sessions, average, % in chains, background starts. Narrow: two lines per command.
- Classes come from the command shape, skipping `cd`, `export`, assignments and loops, with `browser` for ego-browser, agent-browser and playwright. MCP keeps the tool name (`mcp linear.save_issue`).
- **Chains.** 74 % of shell calls in the real data are chains (`cd … && …`), 85 to 99 % for the top commands [M], so a per-row mark would sit on half the rows. One header note instead: "74 % of shell calls are chains; their time counts toward the first command", and "% in chains" inside each row.
- Codex's shell wrapper (`exec`, 18,995 calls) shows as "codex shell (unclassified)" at the bottom next to `other` until W1-c classifies it.
- Background tools are excluded from time; their real end is unknown.
- Follows every filter through `toolDaily` with a duration histogram, so p50 and p90 exist for any range. The prototype has only an all-time row and a session sample; with other filters it shows time, calls and % failed from the sample, labelled, and hides the columns it cannot compute. A row never mixes two scopes.

![Tools, narrow](v2-shots/tools-narrow-dark.png) ![Tools, a row opened](v2-shots/tools-row-open-wide-light.png)

## Repos

**Purpose.** "How much did each repo, worktree and PR cost, and how much of the spend can be tied to a PR?"

- **First:** a three-part coverage bar: linked to a PR, in a repo without a PR (work on `main`), outside any repo. Real data: 36 % linked [M] (ground truth: 39 % of spend, 21 % of sessions).
- **Ranking** of repos with Others as the last row ("outside any repo") and "matched by folder name" when the repo came from the Orca worktree path because the worktree is gone (88 % of Orca worktree sessions point at a deleted folder, ground truth Q7).
- **Detail:** PRs in range with spend, state, sessions, active time and dates (the PR's whole spend, and the screen says so), "No PR (work on main)", and worktrees. The coverage bar and the worktrees follow the range too; when the session rows behind them hold less than the range's spend, a chip says "from sessions holding X % of it". A PR opens Sessions filtered to it.
- Narrow: accordion. Wide: list and detail.
- Data: `repo_key` and `worktree` per thread (new), PRs from `pr-link` records (13.9 % of sessions) plus branch match against `gh pr list` (19.2 %).

![Repos, wide](v2-shots/repos-wide-light.png) ![Repo detail, narrow](v2-shots/repos-detail-narrow-dark.png)

## Speed

**Measured cause** (ground truth Q10). Handlers answer in 0.1 to 0.3 ms with default filters. The delay comes from a sync tick that blocks the worker's event loop for 8 to 11 s, any non-default range or workspace recomputing over 95k requests (0.4 to 2.0 s), and the range cache being cleared every 60 s.

**Target.** A screen or filter change under 100 ms p95, click to the next frame, with the snapshot loaded, measured under `orca plugin dev`, including during a sync.

**Prototype [M].** Production build, real 8.1 MB snapshot, headless Chromium on a loaded machine: screen changes p50 15 to 16 ms and p95 17 to 23 ms, filter changes p95 16 to 17 ms. The slowest single change is the first visit to Models (up to 73 ms) or Sessions (53 ms). First screen about 280 ms after load. It does not include Orca's IPC.

**Approach.**
1. Sync and view building leave the request thread (`worker_threads`). The handler reads the last immutable snapshot.
2. The snapshot is versioned by the `cache.db` identity plus the price table version, and is rebuilt only when either changes.
3. Rollups carry tokens; dollars are computed when the snapshot is built from the current price table, so no stored row carries a stale price. This answers design §7's rejection of stored rollups.
4. The panel asks for each snapshot part once per version and filters in memory. Session spans come on demand.

**Snapshot contract.** Parts, each under 1 MiB, columnar with dictionary-coded dimensions:

| Part | Content | Used by |
|---|---|---|
| `core` | `daily` (day × harness × subscription × model × effort × role × repo: tokens by kind, requests, dollars or `null`), `subscriptions`, `coverage` | every screen |
| `hourly` | the same grain by hour, 90 days | Plan heatmap |
| `sessions` | one summary row per session | Sessions, Repos |
| `tools` | `toolDaily` (day × harness × repo × class: calls, ms, errors, chained calls, context cost, 16-bucket log histogram for p50/p90) | Tools |
| `skills` | `skillDaily` (invocations, active-window histogram) | Sessions |
| `repos` | `prDaily` | Repos |
| `session(id)` | spans merged per time bucket, context per request | session detail |

Real sizes in the prototype's row JSON: `daily` 1,047 rows and 264 KB, `hourly` 2,255 rows and 594 KB, and the whole snapshot without spans 1.96 MB with only 260 sessions [M]. That is why the parts exist. First paint of Plan needs `core` and `hourly`; target under 300 ms with the dev bridge.

## Visualization stack

| Need | Choice | Why |
|---|---|---|
| Line and area (burndown, cumulative, context) | Own `TimeChart` in SVG | Recharts' minimum for lines and stacked bars is 442 to 458 KB minified [M], more than the whole prototype |
| Columns per day, stacked | Own SVG | Same |
| Heatmaps (weekday × hour, model × effort) | CSS grid with `color-mix` | 168 to 400 cells; full control of light, dark and narrow |
| Meters, segmented bars, ranking bars | Divs | |
| Session timeline | Own SVG lanes with folded gaps | The owner's "waterfall" ask at 1,500 spans needs packing, not one row per span |
| Popovers and sheet | Native `popover` attribute and `<dialog>` | Replaces Radix; focus trap and Escape checked with Playwright [M] |
| Dates | `<input type="date">` | No calendar dependency |
| Icons | lucide, tree-shaken | |

Rejected: Recharts (size), `d3-hierarchy` and a flame graph (the lane timeline covers the session; a command table answers Tools better), `@ui-sdk/react/waterfall` (beta 0.1, a second primitives system next to the panel's, +20 KB gzip, not needed at this span count), shadcn AI Elements `Trace` (a chat transcript pattern; the ledger stores no message text), `streamdown` and `json-render` (no chat in the panel), affectUI Pro (paid, inspiration only).

**Bundle [M].** Prototype: `app.js` 322,498 bytes (98 KB gzip), `index.css` 33,946 bytes. Today: `app.js` 874,941 bytes. One file while it stays under a 600 KB budget checked in `test/panel-bundle.test.ts`; split by screen when it crosses. Orca's limit is 1 MiB per file.

## Colors

One color, one meaning.
- **Harness** owns one palette: Claude orange, Codex blue, Gemini teal, opencode olive, Pi rose.
- **Model** owns five slots, the same hex in light and dark, given to the five models with the most tokens in the current filter (Opus, Sonnet and Fable keep theirs when they are in the top five). Other models draw as a hollow ring, never a grey that could read as a time kind, and the screen says "ring = other model".
- **Status** is red and amber, only on meters.
- **Neutral ramps** (five steps) carry everything else: heatmaps, time kinds, tool families, token kinds, coverage. Every segment has a 1 px edge and a direct label ("Shell commands 54 %") when it fits, so the same grey on two screens is never read through a legend alone.
- Validator [M]: models among themselves ΔE 18.0 at worst in both themes; model against harness 15.1 light and 15.2 dark. Six slots found no set that held in both themes, so the panel uses five. Not met: color-blind separation between model and harness hues (worst pair 1.5 in dark, olive against Claude orange), and a few hues fall under 3:1 against the surface. Both rely on the labels next to every mark. W0-d keeps a palette test so this cannot regress silently.

## Basis marks

Every number keeps its `basis` (design rule 6), drawn the same way on every screen:

| Basis | Mark |
|---|---|
| exact | none |
| allocated | dotted underline (unchanged from v1) |
| estimated | `~` before the number and its projection, diagonal hatching on meters (a stale account is hatched whole), dotted line on charts, a short label ("estimated, ±5 %") |
| ceiling | `≤` |
| no price | an empty dot with a dotted border, tokens instead of dollars |
| sample | a label naming the sample ("the 121 costliest sessions in this filter") |

## Conflicts with earlier decisions

| Earlier decision | Where | What this design does | Needs the owner |
|---|---|---|---|
| The project exists to answer "where does the cache break", "what does each ticket cost" and "what is wasted most" | Linear, "Contexto, decisiones y forma de trabajo" | Those screens leave the panel (owner's call). The CLI keeps `cache`, `work` and `waste`. Cache read share stays visible in Usage (Tokens) and as context cost in Tools; cost per PR in Repos is the nearest to cost per ticket | Confirm the purpose list changes |
| Stored daily rollups rejected | design §7 | Rollups in the snapshot carry tokens and are rebuilt on cache or price change; dollars computed at build time | Confirm |
| Statusline tee rejected; hooks not recommended (open decision 4) | design §7, Linear | Not used. Stale CodexBar readings show as estimated with their age. Persisting the statusline's `rate_limits` is an optional ticket (W3-b) | Yes, if Claude windows without CodexBar matter |
| "Every view leads with an action" | design 6.2 | Dropped. No recommendation sentences | No (the owner said so) |
| Workspace filter; GitHub sync for three repos in `config.json` | design 6.2, Linear decision 3 | Repo filter; the GitHub repo list comes from resolved repos, `config.json` stays as an override | Confirm |
| Default tab Top Waste Drivers; refresh and export in a "…" menu | design 6.2 | Plan is the default; no menu; export via CLI `--json` | No |
| P14 (Sessions, Flow and Projects tabs) | Linear | Sessions and Repos cover it; Flow is the session timeline | Close or merge P14 |
| "Opus y Fable van en effort medium" | Linear, forma de trabajo | This arena ran both at effort high, as its brief asked | Which one stands |

## Glossary additions (pending review)

- **Repo.** The git repository a session ran in, identified by the git common dir and its remote, or by the Orca `workspaces/<repo>/<worktree>` path when the worktree is gone. Replaces "workspace" in filters.
- **Others.** Sessions outside any repo.
- **Harness.** The agent program that ran a session (Claude Code, Codex, Antigravity, opencode). A GPT model run inside Claude Code belongs to the Claude harness but does not spend the Claude subscription.
- **Subscription.** A plan found on this machine for one harness and account: with windows, monthly, or pay per token.
- **Effort.** The reasoning level recorded per request (low, medium, high, xhigh; Codex also max and ultra), or unknown.
- **Role.** Main agent, subagent, workflow, auto-review or automation.

## Alternatives the arena dropped

| Alternative | Who | Why it lost |
|---|---|---|
| A filter icon at the end of the nav row (the moderator's O1) | Moderator | Both debaters: it hides the state every number depends on |
| Filter summary button in wide too | Opus | Fable: three direct controls show each filter's state; same clicks (Opus corrected "one click less") and they fit at 1200 px |
| Bordered cards for subscriptions | Opus | The owner's "más minimalista"; cards cost about 200 px each at 360 px against about 160 for rows (Fable's estimate from screenshots) |
| Burndown only on tap in wide | Opus r1 | The owner likes the burndown, and wide has room. Opus changed in round 2 |
| A Skills sub-tab inside Sessions | Opus | "no tabs arriba + otro sistema de tabs" |
| "process → % of spend" chips | Opus r1 | Reads as cause, and long sessions run everything. Opus changed in round 2 |
| Heatmap shade by share of row | Fable r1 | $0.38 shouted as loud as $2,156. Fable changed in round 2 |
| One lane per subagent, eight at most | Opus | Dropped 15 of 24 subagents in the fixture and 63 in real data |
| Subagents grouped by type · model · effort | Moderator | Hid the spread that matters: 98 % are general-purpose (round 3) |
| Tokens shown while `$` stays highlighted | Moderator | The control and the number disagreed (round 3); `$` is now disabled instead |
| Flame graph for Tools | Moderator's O8 alternative | No one built it; the command table answered the owner's question |
| Recharts with code split | Moderator's O11 | Measured 442 to 458 KB minified for lines and bars alone |
| Code split by screen now | Opus | The whole app is 322 KB; split when a 600 KB budget is crossed |
| The global toggle jumping to Tokens when nothing has a price | Fable | A control that moves by itself; the screen switches with a line instead |
| A per-row "+ chain" mark at ≥ 50 % | Moderator | 85 to 99 % of shell calls start a chain [M]; one header note |

## Not verified

- Nothing ran inside Orca: no `orca plugin dev`, no Electron Node 24, no IPC timing, no `--orca-*` theme tokens. Worker threads inside a trusted Orca worker are untested.
- The enterprise (monthly) plan exists only in fixtures; the detection rule is inferred.
- Claude effort coverage: the prototype's join found 93.2 % against the ground truth's 99.3 %. The gap is unexplained (likely the old CLI and proxied GPT messages); W1-a must explain it.
- Speed is headless Chromium on a loaded machine, two to three runs.
- Keyboard: popover and dialog focus checked; the segmented control has no arrow-key navigation yet; no full accessibility audit.
- Tools with a range or repo filter: the prototype uses a session sample; the real answer needs `toolDaily`.
- The snapshot as row JSON measured 1.96 MB with 260 sessions (round 3), over Orca's 1 MiB per answer. The columnar parts in W1-f are designed, not built.
- The date inputs show the browser's format (dd/mm/yyyy here), not "Nov 1". In Models at 360 px the model's own total row has no label.
- The same neutral ramp carries five meanings on different screens (tool families, PR coverage, time kinds, token kinds, main against subagent). Direct labels mitigate it; a second QA pass still flagged it.
