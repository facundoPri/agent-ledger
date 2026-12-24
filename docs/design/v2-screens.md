# v2 panel: screens, navigation, filters, speed and stack

Status: the design of the Orca panel. It covers screens, navigation, filters, text rules, colors, basis marks, speed and the visualization stack. Data sources, metric definitions and the architecture are in [001-design.md](../architecture/001-design.md). Terms are in [GLOSSARY.md](../../GLOSSARY.md).

## Summary

- Five screens: **Plan** (overview), **Models**, **Sessions** (with Skills inside), **Tools** and **Repos**, plus **Settings → Prices**. Cache breaks live in each session's detail (totals, context and cache history, rebuilds). Cost per ticket is cost per PR in Repos.
- Navigation in one row: a segmented control with the five screens. At wide widths the filters sit in the same row. At narrow widths a second row holds the filter summary and `$ | Tokens`. No "…" menu, no refresh button.
- Global filters: range (9 presets, 2 more that follow a plan's open window, and exact dates), repo (All, each repo, Others), harness (with its subscriptions) and `$ | Tokens`. Plan's windows ignore range and repo because they belong to the account, and the title says so.
- No automatic conclusions. Each screen opens with one figure and one chart. Estimated values, values with no price, and ceilings carry a mark.
- Speed: under 100 ms p95 for a screen or filter change. Sync runs off the thread that answers, and a snapshot of rollups is filtered in memory.
- Stack: own SVG and CSS, no Recharts (about 450 KB minified) and no Radix.

## Text

The UI explains itself through its marks, not sentences.
- A screen has a title and no subtitle. A section has a short title and no subtitle.
- Text appears only where a number could be misread: estimated (`~`, hatching), ceiling (`≤`), sample, no price, and a filter that a section ignores. It is a mark, a chip or a short label next to the number, never a sentence under a title.
- Definitions ("Active is time the model or a tool was running…") live in a tooltip on the term, not on screen.
- Footer: one line, freshness.

## Navigation

- One row: `Plan · Models · Sessions · Tools · Repos` as a segmented control, and a gear at the right end of the row that opens Settings. At 360 px the gear fits beside the five labels, so there is no hamburger. At 900 px and wider, the gear follows the filters and `$ | Tokens`. On Settings the gear is current and no tab is.
- 900 px and wider: range, repo and harness are three direct controls on the same row, each opening a popover, then `$ | Tokens`.
- Under 900 px: a second row holds the filter summary ("Nov 1 – 27 | All repos | ● ● ●"), which opens a bottom sheet, and `$ | Tokens`, always one tap away. The second row is filter state, not a second set of tabs.
- No refresh button and no "…" menu. Data refreshes on `ledger.changed`. Freshness is the footer: "Data as of Nov 27, 15:00. Dollars are API-equivalent, not a bill."
- JSON export is in the CLI (`--json`), which prints every view model.
- Screen and open session live in the URL hash (`#sessions/<id>`), so Back returns from a session to the list.

## Global filters

| Filter | Values | Default |
|---|---|---|
| Range | 5 h window and Weekly window (only while a plan has that window open), Today, This month, Last month, Last 2 months, Previous 2 months, 7 d, 30 d, 90 d, All time, exact from/to | This month |
| Repo | All, each repo with its spend in range, Others | All |
| Harness | Checkboxes: Claude, Codex, Gemini, opencode, OMP, … each listing its subscriptions | Every harness active in 30 days |
| Unit | `$` or Tokens | `$` |

"Previous 2 months" is the two months before this one. A window preset follows the open window of the first plan among the chosen harnesses (Claude, then Codex), from the `plan` answer: from when the window opened to when it resets, and the range chip reads "Weekly window". The 5 h preset follows the 5 h meter's rule, so a plan read only in its weekly window has none, and neither preset shows while its window is not open. Screens read the window's hours from `hourly` (whole hours, so the hour the window opened in counts whole) and sessions by their start and end. Tools and Skills keep their counts by day, so they count the whole days and carry a "whole days" mark. Limits stay per account, right now, whatever the range. The repo filter resolves a session by its git common dir and the Orca worktree path.

Rules:
- **Missing prices.** In `$` mode, anything without a price (Codex, Gemini, GPT models run inside Claude Code) never shows as $0. It shows as a "no price" line with its tokens. When nothing in the filter has a price, the screen shows tokens and the `$` segment is disabled with "Nothing in this filter has a price". The saved choice does not change, and the screen returns to `$` when the filter has a price again.
- **Default harnesses.** Those active in the last 30 days. Inactive ones are listed as "no activity in 30 days".
- **What ignores what.** Plan's Limits section is per account, right now: it follows Harness and ignores Range and Repo, and it carries a "per account, right now" mark. With a repo chosen it adds one line saying the limits are not per repo. Everything else follows every filter.
- **Others.** Sessions outside any repo (Orca bots, home folder, `/tmp`). They are many by count and a small share of spend.
- A separate subscription filter would be a second filter for the same thing, so each harness lists its subscriptions instead.

## Plan

**Purpose.** "Am I going to run out, and how much have I spent?" The user decides whether to slow down or switch harness today.

**First thing on screen.** Limits: one flat row per subscription of the chosen harnesses. Rows are flat: no bordered cards, no readings tables, no stat grids.

| Subscription kind | Row | Data | Coverage |
|---|---|---|---|
| Windows (Claude, Codex) | Meters for 5 h and Week: used %, even-pace tick, and "→ 58 % at reset" or "out by Sun 20:45" | `window_sample`, the Claude statusline, `cachedUsageUtilization` in `~/.claude.json` | Codex exact per request. Claude, per window, from the freshest of the statusline ("statusline, 3m ago") and Claude Code's cached usage ("Claude app, 2h ago"); the OAuth usage API (optional, off by default) sits between them and the estimate. A cached reading over 20 min old makes the row "estimated, Claude app 3d ago": the number and its projection get `~` and the whole meter is hatched. No reading at all: "estimated, no reading" and no number. The estimate's popover says to run `agent-ledger statusline install`. A 5 h window the usage API reports as not started reads "not started" with no spend. An open window with no reading yet shows "$1.44 here since 22:01": this machine's API-equivalent spend since the window opened, not a share of the limit. A Claude plan with a weekly cap on one model (Fable) adds a meter for it under Week, from the `limits` list of the usage API or Claude Code's cached usage: the provider's percent, the even-pace tick and "resets Sun 07:59", with no estimate or projection. A cap reading over 15 minutes old that the weekly reading does not confirm reads as a floor, "≥41%", its age in the mark's tooltip |
| Capped period (company seat, no windows) | Period meter against the cap, in the cap's own unit (dollars or tokens, whatever `$ \| Tokens` says), with the day-of-period tick and "resets Dec 15" in the row header; one line under it: "412M of 600M tokens · 188M left · 21M/day now · 9 days left"; at the right of the meter "→ 97 % by Dec 15" or "out by Dec 11". The detail is a burndown of the cap left, in percent, with the even-pace line, the 7-day pace, and "47 % left, 14 pts ahead" ("cap used up, $120 over" past the cap). With no cap it is the running total. A token cap counts every token kind, and its popover says so | `daily` + `budget.cap` (`budget.monthlyUsd` reads as a dollar cap that resets on the 1st) | Checked only on fixtures |
| Pay per token (opencode) | Spend only | opencode's own cost | Exact |
| Inactive 30 days | One line: "Not shown, no activity in 30 days: opencode" | | |

Hatching means estimated and nothing else, across the whole panel.

**Burndown.** At 900 px and wider, the burndown of the most committed subscription sits to the right of the rows without a click. Under 900 px the detail of the most committed subscription shows under its row without a tap (the 5 h and weekly burndowns stacked one above the other); the other rows open theirs on a tap, one at a time, so a second burndown never pushes Usage below the fold. It shows the measured line, the estimated stretch dotted, the projection at the current pace, the even-pace line, and a vertical bar for the difference with "10 pts ahead". The 5 h windows sit as small bars under the weekly chart on the same time axis. A plan whose readings in the last 14 days name only the weekly window (Enterprise, some Ultra plans) has no 5 h meter, chart or bars; a plan with no reading keeps both windows. One line remains in place of stat tiles: "burning 0.9 %/h now, 0.8 %/h would last to the reset". For a capped subscription the detail is the burndown of the cap left.

**Usage.** Follows every filter, harnesses combined. Total with change against the previous period of the same length, "→ $4,500 by Nov 30 at the last 7 days' pace" when the range is this month, columns per day stacked by harness (by week over 100 days), and a weekday × hour heatmap (90 days of `hourly`). In Tokens mode, a bar of input, output, cache read and cache write. A click on a day narrows the range to that day.

**By model in the windows.** A `Total | By model` toggle above the burndown. By model, each 5 h bar under the weekly chart and each hour of the measured 5 h stretch are stacked by the models that spent in it, and the account's curve turns grey so it does not compete. Under the chart: each model's share of the window ("opus-5-5 ~39 %", "<1 %" instead of "~0 %"). The split is `allocated` by tokens, labelled "by tokens": a window's percent is measured per account, and the ledger divides it by each model's share of the window's tokens from the hourly rows (matched by UTC hour start). Cost and tokens give different shares, and neither is what the provider counts, so shares carry no decimals. A window with no hourly rows stays grey, so it never reads as zero use. On a plan with no 5 h window, By model splits each local day of the week instead ("Tue 8, ~12 % of weekly"); a day with no hourly rows has no bar, since nothing says it had use. Models without a color are named one by one with a ring (Codex reads "gpt-6.2-sol ~52 %").

**Usage views.** Two toggles on the daily columns: `Per day | Cumulative` and `Total | By model`. Total stacks by harness; By model stacks all models in one column per day, ordered for color-blind separation (see Colors), with the legend in stack order and the other models as a ring on top. Cumulative draws the running total from the start of the range as stacked bands. The change against the previous period is a button: it switches to Cumulative and draws the previous period's running total dashed, day i against day i, with "Prior 11 d, Nov 20 – Nov 30: $706" under the chart. A one-day range has no Cumulative. The hours card has `Grid | By model`: the weekday × hour heatmap, or each hour of the day stacked by model. The $/1M rate is a dollar figure, so Tokens mode leaves it out.

**Where it went.** At 900 px and wider only: the top 3 models, repos and sessions, each linking to its screen. It is the door from overview to detail. In a sidebar it would only make Plan longer.

## Models

**Purpose.** "Which model, in which role and at which effort, takes the spend?" The user decides where to lower effort or move subagents to a cheaper model.

- **First:** the total and "main 43 % · subagents 57 %", with the blended rate in `$` only. Under it one bar of the total by token kind (cache read, cache write, uncached input, output) in the chosen unit, never both units. A unit change animates every segmented bar to its new split, so the change reads (cache read is most of the tokens and a small part of the dollars).
- **One table.** A row per model in the chosen unit: amount, share of the total, `$ / 1M` (in `$` only), "main 64 % · subagents 36 %" as text (left out where the sub-rows show the split), and one effort bar whose segments are proportional to each effort's share of the row (2 % takes 2 %), lightest for the lowest effort. An effort the row never used is not drawn, and a segment too small for its label carries it in the tooltip. One legend under the table names the efforts. Per-kind and per-day detail stays on Plan.
- **No row dropdown**, because it would repeat the table. Compact Main agent and Subagents sub-rows (an amount and a thin effort bar) appear without a click, and only when both parts hold at least 5 % of the model's tokens and 2 % of the table's, and their effort mix differs by 15 points or more in some effort. The rule is computed in tokens so `$ | Tokens` never changes which rows show. That is the only case where they say something the row does not (Sonnet: subagents 80 % high, main 55 % xhigh in the fixtures).
- Effort levels come from the visible models: Claude has low, medium, high and xhigh; Codex adds max and ultra. "unknown effort" is a hollow segment, drawn only when it has use.
- Models without a price are folded: "3 models have no price (1.2B tokens)". Opened, they show in tokens. In `$`, an effort of a priced model with no price is left out of its bar, and the row marks its unpriced tokens.
- Footer: effort coverage, only when some requests have none ("Effort recorded on 98 % of requests").
- Narrow: one block per model with its effort bar. Wide: the table.
- Data: `daily` by model × effort × role. Effort is recorded on nearly all requests. Role is always known.

## Sessions

**Purpose.** "Which sessions cost the most, and what were they running?" The user decides which process to change.

- **Ranking** by spend (or tokens) with an inline bar and a signature: date, active time, subagents, "mostly bun test".
- **What the top 10 ran.** For each process (a tool class, a skill, subagents) ten dots, filled when that top-10 session ran it, and the share among the rest. A tool counts for a session when it took at least 10 % of that session's tool time, and a row needs at least 2 of 10. Fewer is noise, not a pattern. These are counts, not attributed cost: a share like "curl 45 % of sessions → 79 % of spend" reads as cause, and long sessions run everything. Tapping a row filters the list.
- **Skills** is a section of this screen, not a tab: runs, sessions, and active window p50/p90 with "≤". No cost: a skill's cost cannot be attributed (the `Skill` call itself is instant and `attributionSkill` is sticky).
- **Detail** (right pane at 900 px and wider, full screen with Back under 900 px):
  - Four figures: cost, active time, requests, subagents. "Active" carries its definition in a tooltip (time the model or a tool was running; waiting on you is outside it).
  - "Where the time went": model, tools and waiting on you, labelled "estimated, ±5 %". Idle between turns is left out of the bar and stated ("Plus 1d 4h idle between turns").
  - Timeline: lanes for Model, Tools, Skills, You and Subagents, packed so every subagent is drawn, with hour ticks (and the date on the first tick of each day). Idle gaps over 3 minutes fold to a dotted line. Over the lanes, at the time of their request: amber ▼ for a cache rebuild, ◆ for a compaction and ▲ for a model switch, the marks of Context and cache. A ▼ or ◆ opens its request on a click, or Enter from the keyboard. The legend names each mark that is drawn, the dotted fold included, with a one-line tooltip. When marks merge calls, a "sample" chip says how many: "Drawing 120 of 600 tool calls and 40 of 640 requests; small neighbours merged". `session(id)` merges per time bucket and counts every call.
  - Tools by time or by tokens, then skills (runs and requests per skill, no cost, following the stretch), models with model and effort switches, subagents one per row sorted by spend (top 10, "Show all"), each with type, model · effort, duration, tools and dollars. They are not grouped by type, because most share one type and their cost differs widely. A subagent row opens its drill-down.
  - **Cache.** Four figures in tokens: uncached input, cache read, cache write, output. "Hit rate 98 %" (cache read over prompt; the formula is in the tooltip). "▼ 15 cache rebuilds" (after idle plus unexplained, the same count as the ▼ marks) and one line under it: "after idle 7 · ~$8   after compaction 1 · ~$2   unexplained 8 · ~$3" (estimated). The link opens the first rebuild that is not a compaction. Most of the "lost" dollars are TTL expiry, often after an hour or more away, which is the cost of coming back, not an avoidable loss. A compaction is its own mark with its own figure, not a break. Codex never writes cache, so Codex sessions show no rebuilds: their prompt drops are context resets, drawn as compactions.
  - **Context and cache.** One column per request of the chosen thread: a neutral column for the prompt, and on top only what did not come from cache (cache write plus uncached input) in a contrasting ink. Real sessions read nearly all of the prompt from cache, so three greys for read, write and uncached would draw one grey. Merged columns draw the largest single prompt they hold, never the sum. The x axis is the request, not the clock: cache state changes per request, and on a time axis a burst of requests, where breaks happen, collapses into one line. Where the gap since the previous request passes the cache TTL, the axis draws a break with its length ("⫽ 1h 10m"), because that gap is what explains a rebuild after idle. Labels give the request's time, with the day on the first tick and after midnight. When a harness has no time per request, the axis has no times. Marks: amber ▼ for a cache break (its cause on hover), with the part of its column not read from cache in the same amber so the mark points at its bar; ◆ and a dotted line for a compaction; ▲ for a model change. Up to two marks stack over a column. The tooltip's "Prompt change" says how much the prompt grew or shrank since the previous column. The legend names each mark drawn and the ⫽ gap when one is drawn, each with a one-line tooltip. The marks are pointer-only here: a column is reached by the tap that opens its request. When there are more requests than pixels, each column holds the requests in 2 px and shows the break, else the largest prompt. A tap opens the request; a drag selects a stretch. A stretch, picked here or on the Timeline, zooms the chart to its requests (one column per request when they fit), and "Reset zoom" beside the title returns to the whole thread. A model switch on the first request of the stretch still shows, read against the request before it.
  - Under it, "What entered the context" by source (tool results, your messages, injected hooks and reminders, skill bodies, system prompt and tools), for the whole thread or the selected stretch, labelled `estimated split`. The split is characters / 3.6 per source, scaled to the prompt's growth. In dollars each source shows what carrying it cost, labelled `estimated carry`: its tokens times the cache-read price of each later request of its context, up to the next compaction, the same estimate as a tool result's carry. The chart above stays in tokens: it draws the prompt's size, not a spend.
  - A thread picker: main, each subagent, auto-review and automation threads, as "label · N req · ▼k", sorted by dollars. There is no "all threads": each thread has its own prompt, and mixing them draws a saw that means nothing. The legend says "cache rebuild · 12 of 39 on this thread", even when this thread has none, because breaks also sit in subagent threads.
- **Drill-downs.** One modal `<dialog>`: a right panel at 900 px and wider, a bottom sheet under it. The hash carries it (`#sessions/<id>/req/<idx>`, `#sessions/<id>/call/<spanId>`, `#sessions/<id>/agent/<threadId>`), so a link opens it and Back steps out one level.
  - **A request:** its cost (or tokens) first, with model and effort beside it, and one quiet line for the time since the previous request and the share read from cache (the thread is in the title). "In and out": uncached input, cache read, cache write and output, each a bar and a value in the chosen unit. Each kind's name opens a short tooltip that says what it is and gives the other unit (without a price, tokens only). Under it, the prompt and how much it grew or shrank since the previous request, in tokens in both units: it is the context's size, not a cost. Then the cache break box (cause, whole or partial prefix lost, tokens re-written, ~$ lost only in dollars, confidence); "New since the previous request" by source; the tool results it read first, each linking to its call; ← → walk the thread's requests, and "previous / next rebuild" jump between rebuilds. The lost prefix is labelled "dropped from cache", with "after 1h 10m idle" when it applies.
  - **A tool call:** command shape (program, subcommand and flags only); first how long it took and what it cost in the chosen unit; then start, permission wait when recorded, failed, background, chained; "What it cost", estimated, in dollars or tokens per `$ | Tokens` and never both: arguments (written by the model, at its output price), result (read into the context, at the first reader's cache write or input price) and carry (re-read by later requests, at cache read price); "Asked for by" and "First read by", linking to those requests; thread or subagent. The shape is hidden when it only repeats the class. A merged mark opens a group drill-down: how many calls, total time, the slowest and its shape. Opens from the timeline, from "Tools by time" (rows open to their slowest calls), from a request, and from Tools. "Show text" displays the call's arguments and result, read from the local transcript when the user asks and never stored (GLOSSARY, "Call text").
  - **A subagent:** cost (or tokens), requests, tool calls, time; prompt in and report out, estimated from characters, or "ran in the background" when the call's result is only the launch notice; its tools by time, each opening its slowest call; its skills; what entered its context; a link to its first request.
- Sessions outside a repo read "Others · Nov 24, 21:34", so they can be told apart.
- Data: one summary row per session in the snapshot; spans, request rows and tool call details come from `session(id)` on demand, because they are most of the snapshot's weight.
- Filters on the list: model, worktree, PR, folder and text.

## Tools

**Purpose.** "Which commands take the agent's time, how long do they take, and how often do they fail?" The user decides what to speed up or replace.

- **First:** total time in tools and a bar by family (shell, MCP, built-in, subagents). Human waits are excluded and stated ("Not counted: 2d 3h waiting on your answers"); AskUserQuestion is human time.
- A row opens to its **slowest calls** in the filter, each with its session, and each opens the tool call drill-down.
- **Table "By tool or command":** total time with a bar, calls, median, p90, % failed, context cost (what re-reading its results cost later), 14-day activity. Sort by time, calls or context cost. A row opens to examples (command shapes only), sessions, average, % in chains, background starts. Narrow: two lines per command, each figure with what it counts ("1h 27m in total", "5,320 calls", "~91ms median", "<1% failed", "~$12 context cost"), and no bar; the opened row names p90 and the activity ("time per day, last 14 days").
- Classes come from the command shape, skipping `cd`, `export`, assignments and loops, with `browser` for ego-browser, agent-browser and playwright. MCP keeps the tool name (`mcp linear.save_issue`).
- **Chains.** Most shell calls are chains (`cd … && …`), so a per-row mark would sit on most rows. One header note instead: "<n> % of shell calls are chains; their time counts toward the first command", and "% in chains" inside each row.
- Codex's shell wrapper (`exec`) shows as "codex shell (unclassified)" at the bottom next to `other` until its commands are classified.
- Background tools are excluded from time; their real end is unknown.
- Follows every filter through `toolDaily` with a duration histogram, so p50 and p90 exist for any range. A row never mixes two scopes: when a column cannot be computed for a filter, it is hidden and the figures that remain are labelled as a sample.

## Repos

**Purpose.** "How much did each repo, worktree and PR cost, and how much of the spend can be tied to a PR?"

- **First:** a three-part coverage bar: linked to a PR, in a repo without a PR (work on `main`), outside any repo.
- **Ranking** of repos with Others as the last row ("outside any repo") and "matched by folder name" when the repo came from the Orca worktree path because the worktree is gone (most Orca worktree sessions point at a deleted folder).
- **Detail:** PRs in range with spend, state, sessions, active time and dates (the PR's whole spend, and the screen says so), "No PR (work on main)", worktrees, folders, and the repo's sessions in the range by spend, each opening its session. The coverage bar and the worktrees follow the range too; when the session rows behind them hold less than the range's spend, a chip says "from sessions holding X % of it". A PR opens Sessions filtered to it.
- Narrow: accordion. Wide: list and detail.
- Data: `repo_key` and `worktree` per thread, PRs from `pr-link` records plus branch match against `gh pr list`.

## Prices

Dollars stay "API-equivalent, not a bill". Claude prices come from the dated tables in `src/prices/`. GPT prices come from OpenAI's official pricing page, Standard tier: <https://developers.openai.com/api/docs/pricing> (`platform.openai.com/docs/pricing` redirects there). The page shows no "last updated" date; accessed 2026-11-27 and 2026-12-23. USD per 1M tokens, input / cached input / output; prompts over 272K input tokens are billed at the long-context rates.

| Model | Up to 272K | Over 272K |
|---|---|---|
| gpt-6.3-astra | 8.00 / 0.40 / 40.00 | 16.00 / 0.80 / 60.00 |
| gpt-6.2-astra | 8.00 / 0.40 / 40.00 | 16.00 / 0.80 / 60.00 |
| gpt-6.2-sol | 2.00 / 0.10 / 10.00 | 4.00 / 0.20 / 15.00 |
| gpt-6.1-sol | 2.00 / 0.10 / 10.00 | 4.00 / 0.20 / 15.00 |
| gpt-6.1-terra | 1.00 / 0.05 / 5.00 | 2.00 / 0.10 / 7.50 |
| gpt-6-astra | 10.00 / 1.00 / 50.00 | 20.00 / 2.00 / 75.00 |
| gpt-6-sol | 2.00 / 0.20 / 10.00 | 4.00 / 0.40 / 15.00 |
| gpt-6-luna | 0.10 / 0.01 / 0.50 | 0.20 / 0.02 / 0.75 |
| gpt-5.6-sol, table of 2026-11-27 | 4.00 / 0.40 / 20.00 (promotional until 2026-11-30) | 8.00 / 0.80 / 30.00 |
| gpt-5.6-sol, table of 2026-12-23 | 5.00 / 0.50 / 30.00 | 10.00 / 1.00 / 45.00 |
| gpt-5.6-terra | 2.00 / 0.20 / 12.00 | 4.00 / 0.40 / 18.00 |
| gpt-5.6-luna | 0.20 / 0.02 / 1.20 | 0.40 / 0.04 / 1.80 |
| gpt-5.5 | 5.00 / 0.50 / 30.00 | 10.00 / 1.00 / 45.00 |
| gpt-5.4 | 2.50 / 0.25 / 15.00 | 5.00 / 0.50 / 22.50 |
| gpt-5.4-mini | 0.75 / 0.075 / 4.50 | not listed |
| gpt-5.3-codex | 1.75 / 0.175 / 14.00 | not listed |

- A promotional price records its end date. After it the model shows that price with an "expired promo" mark until a newer table, the daily price check or an override replaces it.
- The page also lists 30-minute and 12-hour cache writes. The table has no such tiers and Codex reports no write tokens, so GPT cache writes stay without a price.
- Models released after the last table come from the daily check of LiteLLM's price list (design section 5.1). Their source reads "LiteLLM price list" with the date the price was seen, and the Prices header shows the last check.
- Not on the page, so they stay in tokens: `gpt-5.3-codex-spark`, `codex-auto-review`, Gemini models, Gemma, `big-pickle`.
- Regional endpoints cost 10 % more; the ledger uses the global price.

**Settings → Prices**, reached from the gear at the end of the nav row. The gear sits in the sticky header and is visible on every screen. One row per model seen in the data: input, cached input, cache write where it exists, output, the long-context rates, and the source with its date. Each value can be edited in place; an edited value gets a dot and "edited Nov 27", and a row resets to the table. A model with no price can get one here, and it then counts as priced everywhere with the edited mark. Overrides live in `~/.agent-ledger/prices.local.json`; changing one bumps the snapshot's price version, so every screen recomputes.

## Speed

**Causes of slow screens.** A sync tick that blocks the worker's event loop, any non-default range or workspace recomputing over every request, and a range cache that is cleared too often. The handlers themselves answer in well under a millisecond with default filters.

**Target.** A screen or filter change under 100 ms p95, click to the next frame, with the snapshot loaded, measured under `orca plugin dev`, including during a sync.

**Approach.**
1. Sync and view building leave the request thread (`worker_threads`). The handler reads the last immutable snapshot.
2. The snapshot is versioned by the `cache.db` identity plus the price table version, and is rebuilt only when either changes.
3. Rollups carry tokens; dollars are computed when the snapshot is built from the current price table, so no stored row carries a stale price. This is the exception to the "no stored rollups" rule in design section 7.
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

Row JSON of a real ledger passes Orca's answer limit, which is why the snapshot is split into parts. First paint of Plan needs `core` and `hourly`; target under 300 ms with the dev bridge.

## Visualization stack

| Need | Choice | Why |
|---|---|---|
| Line and area (burndown, cumulative, context) | Own `TimeChart` in SVG | Recharts' minimum for lines and stacked bars is about 450 KB minified, more than the rest of the app |
| Columns per day, stacked | Own SVG | Same |
| Heatmaps (weekday × hour, model × effort) | CSS grid with `color-mix` | 168 to 400 cells; full control of light, dark and narrow |
| Meters, segmented bars, ranking bars | Divs | |
| Session timeline | Own SVG lanes with folded gaps | At about 1,500 spans it needs packing, not one row per span |
| Popovers and sheet | Native `popover` attribute and `<dialog>` | Replaces Radix; focus trap and Escape checked with Playwright |
| Dates | `<input type="date">` | No calendar dependency |
| Icons | lucide, tree-shaken | |

Rejected: Recharts (size), `d3-hierarchy` and a flame graph (the lane timeline covers the session; a command table answers Tools better), `@ui-sdk/react/waterfall` (beta, a second primitives system next to the panel's, about 20 KB gzip, not needed at this span count), shadcn AI Elements `Trace` (a chat transcript pattern; the ledger stores no message text), `streamdown` and `json-render` (no chat in the panel).

**Bundle.** One `app.js` while it stays under a 600 KB budget checked in `test/panel-bundle.test.ts`; split by screen when it crosses. Orca's limit is 1 MiB per file.

## Colors

One color, one meaning.
- **Harness** owns one palette: Claude orange, Codex blue, Gemini teal, opencode olive, OMP violet, Pi rose.
- **Model** owns five slots, the same hex in light and dark, and the same module on every screen (Plan windows, Usage, Models, Sessions). Each family owns one slot: Opus 1, Sonnet 2, Fable 3, Haiku 4, GPT and Codex 5. The newest model of a family in the ledger holds it, so a model has one color on every screen, under every filter and in `$ | Tokens`, and Codex never takes a Claude slot. Older versions and models of no family draw as a hollow ring, never a grey that could read as a time kind, and are named next to the ring.
- **Stacked models and every pair.** The hues are tuned (opus `#8146fc`, fable `#c223c6`) so every pair passes, not only stack neighbors; the five hues reach 3:1 on both surfaces. Pairwise ΔE, color-blind (worst of protan and deutan) / normal vision, same in both themes, measured with the dataviz validator (`validate_palette.js`): 1–2 35.7/39.1, 1–3 8.6/15.5, 1–4 18.2/29.3, 1–5 15.9/18.9, 2–3 26.3/36.0, 2–4 11.0/30.1, 2–5 18.9/21.9, 3–4 12.4/15.6, 3–5 9.5/16.5, 4–5 8.1/18.2. Worst: 8.1 color-blind, 15.5 normal. Stacks use the order 3 2 5 1 4 (worst neighbor 15.9 color-blind); `stackOrder()` picks the best order for the models present. Segments keep a 2 px gap and a 1 px edge; the legend follows the stack order.
- **Status** is red and amber, only on meters.
- **Neutral ramps** (five steps) carry everything else: heatmaps, time kinds, tool families, token kinds, coverage. Every segment has a 1 px edge and a direct label ("Shell commands 54 %") when it fits, so the same grey on two screens is never read through a legend alone.
- Six model slots found no set that held in both themes, so the panel uses five. Known limits: color-blind separation between model and harness hues is weak (worst pair 1.5 in dark, olive against Claude orange), and on the lighter dark surface opencode and pi fall under 3:1 (but stay above 2.7). Both rely on the labels next to every mark. A palette test (`web/src/charts/palette.test.ts`) keeps these from regressing silently.

## Basis marks

Every number keeps its `basis` (design section 5), drawn the same way on every screen:

| Basis | Mark |
|---|---|
| exact | none |
| allocated | dotted underline |
| estimated | `~` before the number and its projection, diagonal hatching on meters (a stale account is hatched whole), dotted line on charts, a short label ("estimated, ±5 %") |
| ceiling | `≤` |
| floor | `≥`: an old reading of something that only rises until it resets (a model's weekly cap) |
| no price | an empty dot with a dotted border, tokens instead of dollars |
| sample | a label naming the sample ("the 100 costliest sessions in this filter") |

## Design choices that were weighed

| Choice | Why not |
|---|---|
| A filter icon at the end of the nav row | It hides the state every number depends on. Three direct controls show each filter's state in the same clicks and fit at 1200 px |
| Bordered cards for subscriptions | Flat rows are more minimal and shorter: about 160 px each at 360 px against about 200 for cards |
| Burndown only on tap in wide | Wide has room for it |
| A Skills sub-tab inside Sessions | A second tab system under the nav |
| "process → % of spend" chips | Reads as cause, and long sessions run everything |
| Heatmap shade by share of row | A $0.40 cell shouts as loud as a $2,000 one |
| One lane per subagent, eight at most | Drops most subagents of a large session |
| Subagents grouped by type · model · effort | Hides the spread that matters |
| Tokens shown while `$` stays highlighted | The control and the number disagree; `$` is disabled instead |
| Flame graph for Tools | The command table answers the question |
| Recharts with code split | About 450 KB minified for lines and bars alone |
| Code split by screen now | The whole app is small; split when the 600 KB budget is crossed |
| The global toggle jumping to Tokens when nothing has a price | A control that moves by itself; the screen switches with a line instead |
| A per-row "+ chain" mark | Almost every shell call starts a chain; one header note instead |

## Not verified

- The panel has not been timed inside Orca (`orca plugin dev`, Electron Node 24, IPC timing, `--orca-*` theme tokens). Worker threads inside a trusted Orca worker are untested. Speed was checked only in headless Chromium.
- The enterprise (monthly) plan exists only in fixtures; the detection rule is inferred.
- Keyboard: popover and dialog focus checked; the segmented control has no arrow-key navigation yet; no full accessibility audit.
- The date inputs show the browser's format, not "Nov 1".
- Permission waits per tool call do not exist in the ledger when a transcript has no permission timestamps.
- "What entered the context" splits by characters, scaled to the prompt's growth: an estimate, labelled.
- The same neutral ramp carries five meanings on different screens (tool families, PR coverage, time kinds, token kinds, main against subagent). Direct labels mitigate it.
