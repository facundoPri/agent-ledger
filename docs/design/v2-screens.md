# v2 panel: screens, navigation, filters, speed and stack

Status: approved by the owner on 2026-11-27, with the answers and the extra feedback in "Owner answers of 2026-11-27" below. Decided by a design arena (Opus against Fable, moderated by Opus) on 2026-11-27 from the owner's feedback of the same day, then a short round 3 on the material the answers added. How it ran: [v2-process.md](v2-process.md). Tickets: [v2-tickets.md](v2-tickets.md). Screenshots of the winning prototype, all on synthetic fixtures and all from one build after round 3b: [v2-shots/](v2-shots/).

Labels. **[M]** measured in the prototype or on this Mac's data. **[I]** inferred. Coverage numbers come from the data ground truth run on 2026-11-27 and from the prototype's own scan of the same data.

## Resumen

- Cinco pantallas: **Plan** (overview), **Models**, **Sessions** (con Skills adentro), **Tools** y **Repos**, más **Settings → Prices**. Waste, Cache y Tickets salen como pantallas: la caché entra al detalle de cada sesión (totales, historia de contexto y caché, cortes) y el costo por ticket queda como costo por PR en Repos. Lo que ninguna pantalla muestra sale de la CLI (ver "CLI after v2").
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

## Owner answers of 2026-11-27

| Question | Owner's answer | What it became |
|---|---|---|
| "Where the cache breaks", "cost per ticket", "what is wasted" only in the CLI? | Integrate what makes sense; delete from the CLI what no screen shows or is noise | Sessions detail gains a Cache section, "Context and cache over time", and drill-downs into one request and one tool call. Cost per ticket stays as cost per PR in Repos. "CLI after v2" lists what goes |
| Claude windows without CodexBar, by persisting the statusline's `rate_limits`? | Yes, a normal ticket | W1-h. This replaces the earlier "no hooks, no statusline tee" decision, as an owner decision of 2026-11-27 |
| Prices for Codex and GPT models? | Official current API prices with a source and date; otherwise tokens. Plus a settings section to review and adjust prices | "Prices" below, W1-g and W2-f |
| Default range This month, "Where it went" only in wide, JSON export only in the CLI | OK | Unchanged |
| Enterprise plan sample | None; keep fixtures | Unchanged (W1-e) |
| P14 (Sessions, Flow and Projects tabs) | The coordinator decides | Closed as superseded: Sessions is W2-c, Projects is Repos (W2-e). Flow needs the phases engine (P10), which has not landed; it becomes a Sessions section later if it does |

Extra feedback of the same day, which closes the design:

| Owner's words | What it became |
|---|---|
| Models: the per-model dropdown repeats the table | Removed. See Models |
| Fewer subtitles across the whole UI; it should explain itself | The text rule below |
| Plan windows: a toggle to see which models were used | "By model" in the 5 h and weekly windows. See Plan |
| Plan Usage: total, separated by model, all models stacked | A three-way view toggle. See Plan |
| The same model palette everywhere; watch color-blind separation | One palette module; numbers in Colors |

## Text

The UI explains itself through its marks, not sentences.
- A screen has a title and no subtitle. A section has a short title and no subtitle.
- Text appears only where a number could be misread: estimated (`~`, hatching), ceiling (`≤`), sample, no price, and a filter that a section ignores. It is a mark, a chip or a short label next to the number, never a sentence under a title.
- Definitions ("Active is time the model or a tool was running…") live in a tooltip on the term, not on screen.
- Footer: one line, freshness.
- A ticket's screenshots fail QA if a title has a line of explanation under it.

## Navigation

- One row: `Plan · Models · Sessions · Tools · Repos` as a segmented control, and a gear at the right end of the row that opens Settings. At 360 px the five labels take 185 px of 319 px [M], so the gear fits beside them and there is no hamburger. 900 px and wider, the gear follows the filters and `$ | Tokens`. On Settings the gear is current and no tab is (#148).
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
- **What ignores what.** Plan's Limits section is per account, right now: it follows Harness and ignores Range and Repo, and it carries a "per account, right now" mark. With a repo chosen it adds one line saying the limits are not per repo. Everything else follows every filter.
- **Others.** Sessions outside any repo (Orca bots, home folder, `/tmp`). Measured: 56.7 % of Claude sessions but 7.0 % of Claude spend (ground truth); 9.3 % of spend in the prototype's stricter resolution [M].

## Plan

**Purpose.** "Am I going to run out, and how much have I spent?" The user decides whether to slow down or switch harness today.

**First thing on screen.** Limits: one flat row per subscription of the chosen harnesses.

| Subscription kind | Row | Data | Coverage |
|---|---|---|---|
| Windows (Claude, Codex) | Meters for 5 h and Week: used %, even-pace tick, and "→ 58 % at reset" or "out by Sun 20:45" | `window_sample`, the Claude statusline, `cachedUsageUtilization` in `~/.claude.json` | Codex exact per request (99.98 %). Claude, per window, from the freshest of the statusline ("statusline, 3m ago") and Claude Code's cached usage ("Claude app, 2h ago"); the OAuth usage API (#119, off by default, not built) would sit between them and the estimate. A cached reading over 20 min old makes the row "estimated, Claude app 3d ago": the number and its projection get `~` and the whole meter is hatched. No reading at all: "estimated, no reading" and no number. The estimate's popover says to run `agent-ledger statusline install`. CodexBar is not read at runtime (#146); `agent-ledger windows import-codexbar` copies its Claude history once into the ledger home as real readings ("CodexBar import"), so the curves keep its steps (#157). A 5 h window the usage API reports as not started reads "not started" with no spend. An open window with no reading yet shows "$1.44 here since 22:01": this machine's API-equivalent spend since the window opened, not a share of the limit |
| Capped period (company seat, no windows) | Period meter against the cap, in the cap's own unit (dollars or tokens, whatever `$ \| Tokens` says), with the day-of-period tick and "resets Dec 15" in the row header; one line under it: "412M of 600M tokens · 188M left · 21M/day now · 9 days left"; at the right of the meter "→ 97 % by Dec 15" or "out by Dec 11". The detail draws the cumulative use against the cap with the even-pace line and the projection. A token cap counts every token kind, and its popover says so (#167) | `daily` + `budget.cap` (`budget.monthlyUsd` reads as a dollar cap that resets on the 1st) | No real sample on this Mac. Built and checked only on fixtures |
| Pay per token (opencode) | Spend only | opencode's own cost | 18.30 USD total, exact |
| Inactive 30 days | One line: "Not shown, no activity in 30 days: opencode" | | |

Hatching means estimated and nothing else, across the whole panel.

**Burndown.** At 900 px and wider, the burndown of the most committed subscription sits to the right of the rows without a click. Under 900 px the 5 h and weekly burndowns of each windows row show under it without a tap, stacked one above the other (owner request of 2026-11-28, #157; before, a tap opened them); a monthly detail still opens on a tap. It keeps what the owner likes: the measured line, the estimated stretch dotted, the projection at the current pace, the even-pace line, and a vertical bar for the difference with "10 pts ahead". The 5 h windows sit as small bars under the weekly chart on the same time axis. The four stat tiles and the readings tables are gone; one line remains: "burning 0.9 %/h now, 0.8 %/h would last to the reset". For a capped subscription the detail is the period's cumulative use against the cap.

**Usage.** Follows every filter, harnesses combined. Total with change against the previous period of the same length, "→ $4,512 by Nov 30 at the last 7 days' pace" when the range is this month, columns per day stacked by harness (by week over 100 days), and a weekday × hour heatmap (90 days of `hourly`). In Tokens mode, a bar of input, output, cache read and cache write. A click on a day narrows the range to that day.

**By model in the windows.** A `Total | By model` toggle above the burndown. By model, each 5 h bar under the weekly chart and each hour of the measured 5 h stretch are stacked by the models that spent in it, and the account's curve turns grey so it does not compete. Under the chart: each model's share of the window ("opus-5-5 ~39 %", "<1 %" instead of "~0 %"). The split is `allocated` by tokens, labelled "by tokens": a window's percent is measured per account, and the ledger divides it by each model's share of the window's tokens from the hourly rows (matched by UTC hour start). Round 3b showed cost and tokens disagree (opus 39 % by cost, 36 % by tokens; fable 5 against 2), and neither is what the provider counts, so shares carry no decimals. A window with no hourly rows stays grey, so it never reads as zero use. Models without a color are named one by one with a ring (Codex reads "gpt-6.2-sol ~52 %").

**Usage views.** A `Total | By model | Stacked` toggle on the daily columns. Total is the harness stack above. By model draws small multiples, one per model on the same scale, with dates only on the bottom row. Stacked draws all models in one column per day, ordered for color-blind separation (see Colors), with the legend in stack order and the other models as a ring on top.

**Where it went.** At 900 px and wider only: the top 3 models, repos and sessions, each linking to its screen. It is the door from overview to detail. In a sidebar it would only make Plan longer.

![Plan, wide](v2-shots/plan-wide-dark.png) ![Plan, wide, light](v2-shots/plan-wide-light.png)

![Windows by model, narrow](v2-shots/plan-window-by-model-narrow-light.png) ![Usage stacked by model, narrow](v2-shots/usage-stacked-narrow-dark.png)

![Usage by model, wide](v2-shots/usage-by-model-wide-light.png)

![Monthly plan detail, wide](v2-shots/plan-month-detail-wide-light.png) ![Codex only: no price, $ disabled](v2-shots/plan-codex-only-narrow-light.png)

## Models

**Purpose.** "Which model, in which role and at which effort, takes the spend?" The user decides where to lower effort or move subagents to a cheaper model.

- **First:** the total and "main 43 % · subagents 57 %".
- **One table.** A row per model: dollars, a main/subagent bar, and one cell per effort with the share of the row and its dollars. Cell shade is dollars on one scale for the whole table, so the cell that costs most stands out across models (the owner asked "qué % … y cuánto costó"; both numbers are text, the shade answers "where is the money").
- **No row dropdown** (owner, 2026-11-27: it repeated the table). Compact Main agent and Subagents sub-rows (20 px, percent only) appear without a click, and only when both parts hold at least 5 % of the model's tokens and 2 % of the table's, and their effort mix differs by 15 points or more in some effort. The rule is computed in tokens so `$ | Tokens` never changes which rows show (round 3b: in dollars it opened 4 of 5 models and flipped haiku). That is the only case where they say something the row does not (Sonnet: subagents 80 % high, main 55 % xhigh in the fixtures).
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
  - Four figures: cost, active time, requests, subagents. "Active" carries its definition in a tooltip (time the model or a tool was running; waiting on you is outside it).
  - "Where the time went": model, tools and waiting on you, labelled "estimated, ±5 %". Idle between turns is left out of the bar and stated ("Plus 1d 5h idle between turns").
  - Timeline: lanes for Model, Tools, Skills, You and Subagents, packed so every subagent is drawn, with hour ticks (and the date on the first tick of each day). Idle gaps over 3 minutes fold to a dotted line. When marks merge calls, a "sample" chip says how many: "Drawing 1,185 of 6,180 tool calls and 243 of 6,432 requests; small neighbours merged" (the prototype's top real session). In the product, `session(id)` merges per time bucket and counts every call.
  - Tools by time, models with model and effort switches, subagents one per row sorted by spend (top 10, "Show all 71"), each with type, model · effort, duration, tools and dollars. Grouping by type hid the spread: 98 % are general-purpose, one cost $21.70 and another $0.50 (round 3). Then skills.
  - **Cache.** Four figures in tokens: uncached input, cache read, cache write, output. "Hit rate 98 %" (cache read over prompt; the formula is in the tooltip). "▼ 15 cache rebuilds" (after idle plus unexplained, the same count as the ▼ marks) and one line under it: "after idle 7 · ~$7.96   after compaction 1 · ~$2.28   unexplained 8 · ~$2.69" (estimated). The link opens the first rebuild that is not a compaction. Round 3b split it: on real data 88 % of the "lost" dollars were TTL expiry, 135 of 291 after an hour or more away, which is the cost of coming back, not an avoidable loss; and compactions were counted as breaks. A compaction is now its own mark with its own figure, not a break. Codex never writes cache, so Codex sessions show no rebuilds: their prompt drops are context resets, drawn as compactions (round 3b: 251 of 257 "unexplained" breaks were Codex).
  - **Context and cache** (replaces the context chart). One column per request of the chosen thread: a neutral column for the prompt, and on top only what did not come from cache (cache write plus uncached input) in a contrasting ink. Three greys for read, write and uncached were dropped in round 3b: real sessions read 96 to 99 % from cache, so the column was one grey and the write sat at about 2:1 against it. Merged columns draw the largest single prompt they hold, never the sum (round 3b: merged sums drew 10.6M "context" in a 1M window). The x axis is the request, not the clock: cache state changes per request, and on a time axis a burst of requests, where breaks happen, collapses into one line. Where the gap since the previous request passes the cache TTL, the axis draws a break with its length ("⫽ 1h 10m"), because that gap is what explains a rebuild after idle. Labels give the request's time, with the day on the first tick and after midnight. When a harness has no time per request, the axis has no times. Marks: amber ▼ for a cache break (its cause on hover), a dotted line for a compaction, ▲ for a model change. When there are more requests than pixels, each column holds the requests in 2 px and shows the break, else the largest prompt. A tap opens the request; a drag selects a stretch.
  - Under it, "What entered the context" by source (tool results, your messages, injected hooks and reminders, skill bodies, system prompt and tools), for the whole thread or the selected stretch, labelled `estimated split`.
  - A thread picker: main, each subagent, auto-review and automation threads, as "label · N req · ▼k", sorted by dollars. There is no "all threads": each thread has its own prompt, and mixing them draws a saw that means nothing. The legend says "12 of 39 on this thread", because 204 of 663 real breaks sit in subagent threads (round 3b).
- **Drill-downs** (owner, 2026-11-27: "bajar al detalle de una llamada o una tool call"). One modal `<dialog>`: a right panel at 900 px and wider, a bottom sheet under it. The hash carries it (`#sessions/<id>/req/<idx>`, `#sessions/<id>/call/<spanId>`), so a link opens it and Back steps out one level.
  - **A request:** thread, time, model and effort; tokens by kind, share read from cache, cost; the cache break box (cause, whole or partial prefix lost, tokens re-written, ~$ lost, confidence); "New since the previous request" by source; the tool results it read first, each linking to its call; ← → walk the thread's requests, and "previous / next rebuild" jump between rebuilds. The lost prefix is labelled "dropped from cache", with "after 1h 10m idle" when it applies.
  - **A tool call:** command shape (program, subcommand and flags only), start, duration, permission wait when recorded; result tokens, failed, background, chained; "Asked for by" and "First read by", linking to those requests; how many later requests carried the result and the carry cost (estimated); thread or subagent. The shape is hidden when it only repeats the class. A merged mark opens a group drill-down: how many calls, total time, the slowest and its shape. Opens from the timeline, from "Tools by time" (rows open to their slowest calls), from a request, and from Tools.
- Sessions outside a repo read "Others · Nov 24, 21:34", so they can be told apart.
- Data: one summary row per session in the snapshot; spans, request rows and tool call details come from `session(id)` on demand (spans were 7.07 of the prototype snapshot's 8.1 MB [M]; request rows and call details for 28 top sessions add 12.2 MB more on real data [M]).
- Real data [M], the 25 largest Claude sessions after round 3b: 232 rebuilds after idle (~$294, idle median 29 min), 112 after compaction (~$38), 8 unexplained (~$6). Before the fix the same data read "663 breaks, 257 unexplained": Codex resets and compactions counted as breaks. The 3 largest Codex sessions have 98 context resets and no rebuilds.

![Sessions, wide](v2-shots/sessions-wide-light.png)

![Session detail, wide](v2-shots/session-detail-wide-dark.png) ![Session detail, narrow](v2-shots/session-detail-narrow-light.png)

![Cache section](v2-shots/cache-section-narrow-light.png) ![Context and cache, wide](v2-shots/context-cache-wide-dark.png)

![Request drill-down, narrow](v2-shots/request-drill-narrow-light.png) ![Tool call drill-down, wide](v2-shots/call-drill-wide-dark.png)

## Tools

**Purpose.** "Which commands take the agent's time, how long do they take, and how often do they fail?" The user decides what to speed up or replace.

- **First:** total time in tools and a bar by family (shell, MCP, built-in, subagents). Human waits are excluded and stated ("Not counted: 2d 16h waiting on your answers"); AskUserQuestion is human time (p50 93 s).
- A row opens to its **slowest calls** in the filter, each with its session, and each opens the tool call drill-down.
- **Table "By tool or command":** total time with a bar, calls, median, p90, % failed, context cost (what re-reading its results cost later), 14-day activity. Sort by time, calls or context cost. A row opens to examples (command shapes only), sessions, average, % in chains, background starts. Narrow: two lines per command.
- Classes come from the command shape, skipping `cd`, `export`, assignments and loops, with `browser` for ego-browser, agent-browser and playwright. MCP keeps the tool name (`mcp linear.save_issue`).
- **Chains.** 74 % of shell calls in the real data are chains (`cd … && …`), 85 to 99 % for the top commands [M], so a per-row mark would sit on half the rows. One header note instead: "74 % of shell calls are chains; their time counts toward the first command", and "% in chains" inside each row.
- Codex's shell wrapper (`exec`, 18,995 calls) shows as "codex shell (unclassified)" at the bottom next to `other` until W1-c classifies it.
- Background tools are excluded from time; their real end is unknown.
- Follows every filter through `toolDaily` with a duration histogram, so p50 and p90 exist for any range. The prototype has only an all-time row and a session sample; with other filters it shows time, calls and % failed from the sample, labelled, and hides the columns it cannot compute. A row never mixes two scopes.

![Tools, narrow](v2-shots/tools-narrow-dark.png) ![Tools, a row opened](v2-shots/tools-row-open-wide-light.png)

![A slow call opened from Tools](v2-shots/call-drill-from-tools-wide-light.png)

## Repos

**Purpose.** "How much did each repo, worktree and PR cost, and how much of the spend can be tied to a PR?"

- **First:** a three-part coverage bar: linked to a PR, in a repo without a PR (work on `main`), outside any repo. Real data: 36 % linked [M] (ground truth: 39 % of spend, 21 % of sessions).
- **Ranking** of repos with Others as the last row ("outside any repo") and "matched by folder name" when the repo came from the Orca worktree path because the worktree is gone (88 % of Orca worktree sessions point at a deleted folder, ground truth Q7).
- **Detail:** PRs in range with spend, state, sessions, active time and dates (the PR's whole spend, and the screen says so), "No PR (work on main)", and worktrees. The coverage bar and the worktrees follow the range too; when the session rows behind them hold less than the range's spend, a chip says "from sessions holding X % of it". A PR opens Sessions filtered to it.
- Narrow: accordion. Wide: list and detail.
- Data: `repo_key` and `worktree` per thread (new), PRs from `pr-link` records (13.9 % of sessions) plus branch match against `gh pr list` (19.2 %).

![Repos, wide](v2-shots/repos-wide-light.png) ![Repo detail, narrow](v2-shots/repos-detail-narrow-dark.png)

## Prices

Dollars stay "API-equivalent, not a bill". Claude prices come from the existing table (`src/prices/2026-11-25.json`). GPT prices come from OpenAI's official pricing page, Standard tier: <https://developers.openai.com/api/docs/pricing> (`platform.openai.com/docs/pricing` redirects there). The page shows no "last updated" date; accessed 2026-11-27. USD per 1M tokens, input / cached input / output; prompts over 272K input tokens are billed at the long-context rates.

| Model | Up to 272K | Over 272K |
|---|---|---|
| gpt-6.2-astra | 8.00 / 0.40 / 40.00 | 16.00 / 0.80 / 60.00 |
| gpt-6.2-sol | 2.00 / 0.10 / 10.00 | 4.00 / 0.20 / 15.00 |
| gpt-6.1-sol | 2.00 / 0.10 / 10.00 | 4.00 / 0.20 / 15.00 |
| gpt-6.1-terra | 1.00 / 0.05 / 5.00 | 2.00 / 0.10 / 7.50 |
| gpt-6-astra | 10.00 / 1.00 / 50.00 | 20.00 / 2.00 / 75.00 |
| gpt-6-sol | 2.00 / 0.20 / 10.00 | 4.00 / 0.40 / 15.00 |
| gpt-6-luna | 0.10 / 0.01 / 0.50 | 0.20 / 0.02 / 0.75 |
| gpt-5.6-sol | 4.00 / 0.40 / 20.00 (promotional until 2026-11-30) | 8.00 / 0.80 / 30.00 |
| gpt-5.6-terra | 2.00 / 0.20 / 12.00 | 4.00 / 0.40 / 18.00 |
| gpt-5.6-luna | 0.20 / 0.02 / 1.20 | 0.40 / 0.04 / 1.80 |
| gpt-5.5 | 5.00 / 0.50 / 30.00 | 10.00 / 1.00 / 45.00 |
| gpt-5.4 | 2.50 / 0.25 / 15.00 | 5.00 / 0.50 / 22.50 |
| gpt-5.4-mini | 0.75 / 0.075 / 4.50 | not listed |
| gpt-5.3-codex | 1.75 / 0.175 / 14.00 | not listed |

- `gpt-5.6-sol` is promotional until 2026-11-30 and the page does not state its price after that. W1-g records the promo end; after it the model shows its last price with an "expired promo" mark until the table is updated or the owner sets an override.
- Not on the page, so they stay in tokens: `gpt-5.3-codex-spark`, `codex-auto-review`, Gemini models, Gemma, `big-pickle`.
- Regional endpoints cost 10 % more; the ledger uses the global price.
- Effect on real data [M]: 9.5B tokens have no price today. The listed models cover about 94 % of them; Gemini (0.32B) and `codex-auto-review` (0.23B) stay unpriced.

**Settings → Prices** (W2-f), reached from the gear at the end of the nav row (#148). The footer link it had before is gone: the gear sits in the sticky header and is visible on every screen, so a second way below the fold only repeated it. One row per model seen in the data: input, cached input, cache write where it exists, output, the long-context rates, and the source with its date. Each value can be edited in place; an edited value gets a dot and "edited Nov 27", and a row resets to the table. A model with no price can get one here, and it then counts as priced everywhere with the edited mark. Overrides live in `~/.agent-ledger/prices.local.json`; changing one bumps the snapshot's price version, so every screen recomputes.

## CLI after v2

The CLI keeps what a screen uses or what agents and the process tools call. The rest goes in W3-b.

| Command | Fate | Why |
|---|---|---|
| `waste` and the default command | Removed; the default becomes `summary` | "Top waste drivers" ranks fixed rules that the owner called noise. Cache waste per session and context cost per tool are on screens |
| `cache` | Removed | The autopsy table becomes the per-session Cache section. Break detection (`src/engine/breaks.ts`) stays |
| `work`, `explain ref` | Removed | Cost per ticket reads branch and ref guesses; cost per PR in Repos uses the PR link and the branch |
| `codex` | Removed | `summary --harness codex` answers it |
| `skills --unused`, skill cost columns | Removed | A skill's cost cannot be attributed (ground truth Q5) |
| `tools --by program` | Removed | Replaced by command classes |
| `sync`, `doctor`, `windows`, `budget`, `summary`, `sessions`, `session`, `tools`, `skills`, `prs` | Kept | Each feeds a screen or is how the data gets in |
| `explain break` | Kept | The source of the cache break drill-down, and agents ask it |
| `waits`, `spec lint`, `spec clauses` | Kept | Process tools (003-tools-plan.md) |
| `statusline record` | New (W1-h) | |

## Speed

**Measured cause** (ground truth Q10). Handlers answer in 0.1 to 0.3 ms with default filters. The delay comes from a sync tick that blocks the worker's event loop for 8 to 11 s, any non-default range or workspace recomputing over 95k requests (0.4 to 2.0 s), and the range cache being cleared every 60 s.

**Target.** A screen or filter change under 100 ms p95, click to the next frame, with the snapshot loaded, measured under `orca plugin dev`, including during a sync.

**Prototype after the owner's answers [M].** Real 21.3 MB snapshot (with request rows), 1200 px: screen changes p50 15.7 ms and p95 30.3 ms (slowest 44.6 ms, Sessions), filter changes p95 22.1 ms, opening a drill-down p95 19.9 ms; first screen 148 ms. At 360 px all p95 under 19 ms.

**Prototype before them [M].** Production build, real 8.1 MB snapshot, headless Chromium on a loaded machine: screen changes p50 15 to 16 ms and p95 17 to 23 ms, filter changes p95 16 to 17 ms. The slowest single change is the first visit to Models (up to 73 ms) or Sessions (53 ms). First screen about 280 ms after load. It does not include Orca's IPC.

**Approach.**
1. Sync and view building leave the request thread (`worker_threads`). The handler reads the last immutable snapshot.
2. The snapshot is versioned by the `cache.db` identity plus the price table version, and is rebuilt only when either changes.
3. Rollups carry tokens; dollars are computed when the snapshot is built from the current price table, so no stored row carries a stale price. This answers design §7's rejection of stored rollups.
4. The panel asks for each snapshot part once per version and filters in memory. Session spans come on demand.

**Snapshot contract.** Parts, each under 800 KiB as Orca measures an answer (`answerSize` in `src/engine/snapshot.ts`: 12 bytes per number in an array, not JSON bytes; Orca refuses an answer over 1 MiB), columnar with dictionary-coded dimensions. `tools` travels with its columns packed into strings (`packTools`, `unpackTools`):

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

**Bundle [M].** Prototype: `app.js` 355,193 bytes (108 KB gzip) with the cache section, drill-downs and Plan views, `index.css` 36,524 bytes. Today: `app.js` 874,941 bytes. One file while it stays under a 600 KB budget checked in `test/panel-bundle.test.ts`; split by screen when it crosses. Orca's limit is 1 MiB per file.

## Colors

One color, one meaning.
- **Harness** owns one palette: Claude orange, Codex blue, Gemini teal, opencode olive, Pi rose.
- **Model** owns five slots, the same hex in light and dark, and the same module on every screen (Plan windows, Usage, Models, Sessions). Each family owns one slot: Opus 1, Sonnet 2, Fable 3, Haiku 4, GPT and Codex 5. The newest model of a family in the ledger holds it, so a model has one color on every screen, under every filter and in `$ | Tokens`, and Codex never takes a Claude slot (owner feedback of 2026-11-28). Older versions and models of no family draw as a hollow ring, never a grey that could read as a time kind, and are named next to the ring.
- **Stacked models and every pair.** Round 3b retuned two hues (opus `#8146fc`, fable `#c223c6`) so every pair passes, not only stack neighbors; the five hues reach 3:1 on both surfaces. Pairwise ΔE, color-blind (worst of protan and deutan) / normal vision, same in both themes [M]: 1–2 35.7/39.1, 1–3 8.6/15.5, 1–4 18.2/29.3, 1–5 15.9/18.9, 2–3 26.3/36.0, 2–4 11.0/30.1, 2–5 18.9/21.9, 3–4 12.4/15.6, 3–5 9.5/16.5, 4–5 8.1/18.2. Worst: 8.1 color-blind, 15.5 normal. Stacks use the order 3 2 5 1 4 (worst neighbor 15.9 color-blind); `stackOrder()` picks the best order for the models present. Segments keep a 2 px gap and a 1 px edge; the legend follows the stack order.
- **Status** is red and amber, only on meters.
- **Neutral ramps** (five steps) carry everything else: heatmaps, time kinds, tool families, token kinds, coverage. Every segment has a 1 px edge and a direct label ("Shell commands 54 %") when it fits, so the same grey on two screens is never read through a legend alone.
- First arena pass [M], kept for the record: models among themselves ΔE 18.0 at worst in both themes; model against harness 15.1 light and 15.2 dark. Six slots found no set that held in both themes, so the panel uses five. Not met: color-blind separation between model and harness hues (worst pair 1.5 in dark, olive against Claude orange), and a few hues fall under 3:1 against the surface. Both rely on the labels next to every mark. W0-d keeps a palette test so this cannot regress silently.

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
| The project exists to answer "where does the cache break", "what does each ticket cost" and "what is wasted most" | `docs/process/005-contexto-decisiones-y-forma-de-trabajo.md` | No screen of their own. Cache breaks and their dollars live in each session's Cache section and history; context cost per tool in Tools; cost per PR in Repos. `cache`, `work` and `waste` leave the CLI (W3-b) | Settled by the owner, 2026-11-27 |
| Stored daily rollups rejected | design §7 | Rollups in the snapshot carry tokens and are rebuilt on cache or price change; dollars computed at build time | Settled (approved with the design) |
| Statusline tee rejected; hooks not recommended (open decision 4) | design §7, project document | Replaced by an owner decision of 2026-11-27: persist the statusline's `rate_limits` (W1-h). The user adds one line to their own statusline script; the ledger never wraps or edits it | Settled by the owner |
| Codex and GPT models shown in tokens only | design (prices) | Official OpenAI API prices with source and date, plus manual overrides in Settings (W1-g, W2-f) | Settled by the owner |
| "Every view leads with an action" | design 6.2 | Dropped. No recommendation sentences | No (the owner said so) |
| Workspace filter; GitHub sync for three repos in `config.json` | design 6.2, project document decision 3 | Repo filter; the GitHub repo list comes from resolved repos, `config.json` stays as an override | Confirm |
| Default tab Top Waste Drivers; refresh and export in a "…" menu | design 6.2 | Plan is the default; no menu; export via CLI `--json` | No |
| P14 (Sessions, Flow and Projects tabs) | Linear (now GitHub Issues) | Closed as superseded by the coordinator (owner delegated it): Sessions is W2-c, Projects is Repos (W2-e). Flow waits on P10 | No |
| "Opus y Fable van en effort medium" | project document, forma de trabajo | This arena ran both at effort high, as its brief asked | Which one stands |

## Glossary additions (pending review)

- **Repo.** The git repository a session ran in, identified by the git common dir and its remote, or by the Orca `workspaces/<repo>/<worktree>` path when the worktree is gone. Replaces "workspace" in filters.
- **Others.** Sessions outside any repo.
- **Harness.** The agent program that ran a session (Claude Code, Codex, Antigravity, opencode). A GPT model run inside Claude Code belongs to the Claude harness but does not spend the Claude subscription.
- **Subscription.** A plan found on this machine for one harness and account: with windows, monthly, or pay per token.
- **Cache break.** A request that wrote cache for a prefix it should have read, with its cause (TTL expiry, compaction, model change, prefix change, unexplained) and the estimated dollars lost.
- **Drill-down.** The detail of one request or one tool call, opened from a session.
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
- Permission waits per tool call do not exist in the ledger today (no permission timestamps); W1-b adds them. Codex command shapes are only the class name until W1-c.
- "What entered the context" splits by characters / 3.6 per source, scaled to the prompt's growth: an estimate, labelled.
- The same neutral ramp carries five meanings on different screens (tool families, PR coverage, time kinds, token kinds, main against subagent). Direct labels mitigate it; a second QA pass still flagged it.
