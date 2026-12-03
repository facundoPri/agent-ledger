# v3 panel: owner feedback of 2026-12-03

Status: plan, not yet approved. Epic: #163. It builds on [v2-screens.md](v2-screens.md) and keeps its rules (text, colors, basis marks, one drill-down dialog). Where this file and v2-screens.md disagree, this file is the newer intent and v2-screens.md gets updated by the PR that ships the change.

Labels. **[M]** read in the code or measured in this session. **[I]** inferred.

## Resumen

- El dueño pidió 16 cambios en Plan, Usage, Models, Sessions, el detalle de sesión, Tools y Repos, y que el plugin sirva para otras personas.
- Cada cambio es un ticket chico con un PR. Todos salen de `main`. Ninguno se mergea sin el okay del dueño.
- La implementación va en tres olas. La ola 1 no depende de nada. Las olas 2 y 3 necesitan que la anterior esté mergeada, porque tocan los mismos archivos o usan sus datos.
- Cada PR de UI trae capturas en `docs/design/v3-shots/`, tomadas sobre datos sintéticos.
- Hay seis preguntas para el dueño al final. Ninguna frena la ola 1.

## What the owner asked, and what it becomes

| # | Owner's ask | Ticket | Wave |
|---|---|---|---|
| 1 | Plan: the title appears twice, lost space | #164 | 1 |
| 2 | Plan: a place for enterprise plans with a token or credit cap | #167 | 1 |
| 3 | Keep the `$ \| Tokens` toggle | Kept everywhere. No ticket | |
| 4 | Usage: dollars per 1M tokens, following the range | #168 | 1 |
| 5 | Models: each model's share of the total, in the list and the header | #169 | 1 |
| 6 | Models: dollars per 1M per model, cache share, contribution to the blended rate, fill the page | #170 | 2 |
| 7 | Sessions list: confusing, little information | #171 | 2 |
| 8 | Sessions list: filter by repo, PR, worktree, folder, model | #172 | 3 |
| 9 | Session: select a stretch of the timeline, and of context and cache | #173 | 2 |
| 10 | Session: tokens in and out of each tool call and each subagent, and its output | #174 (tokens). The output text is question Q1 | 2 |
| 11 | Session: "Tools by time" gains "by tokens" | #175 | 3 |
| 12 | Session: more cache detail | #176 | 3 |
| 13 | Broken and short tooltips | #165 | 1 |
| 14 | Tools page: tokens, and a row opens the shared drawer instead of navigating | #177 (drawer), #178 (tokens) | 2, 3 |
| 15 | Repos: what is in "Others"; by worktree or folder | #179 | 2 |
| 16 | Generic and distributable | Audit below, #180 to #187 | 1 to 3 |
| | Evidence on synthetic data | #166 | 1 |

Existing issues this plan links and does not duplicate: #149 to #152 (screen coherence), #74 (fixtures), #143 (snapshot paging), #147, #158, #162.

## Rules for every ticket

- One PR per ticket, branched from `main`. PRs that touch the same files are not stacked.
- UI text stays in English, the panel's language today [M].
- No new npm dependency. No content stored: lengths, counts, names and ids only.
- Every UI PR rebuilds and commits `src/plugin/app/`. Two open UI PRs therefore always conflict on the built files. The fix is mechanical: merge `main` into the branch and run `npm run build:panel`. See question Q3.
- Screenshots go in `docs/design/v3-shots/<ticket>-<state>-<width>-<theme>.png`, at 1200 px and 360 px, on synthetic data only. Each PR that adds one appends `!docs/design/v3-shots/*.png` to `.gitignore` right after the `v2-shots` line.
- A ticket's screenshots fail QA if a title has a line of explanation under it (v2 text rule).

## Shared pieces

**No screen title (#164).** The nav pill already names the screen [M]. The `h1` under it repeats it on every screen, so it goes from all of them, not only Plan. The first section starts 12 px under the header. A screen keeps an `h1` for screen readers, visually hidden. The session detail and the repo detail keep their own name as the title, because that name is not in the nav.

**One explanation mechanism (#165).** `Basis` popovers are the only tooltip. The clipped popover in the owner's screenshot comes from `white-space: nowrap` inherited from the truncated figure [I]: the popover gets `whitespace-normal`, a fixed `max-width` of 280 px, and a placement that measures after it is shown and flips above when there is no room below. `Term` and `Chip title=` in the session detail move from the native `title` to `Basis`. Every popover in the session detail is opened once in QA at 1200 px and 360 px.

**Rate per 1M tokens.** One definition, used by Usage, Models and the session:

```
rate = priced dollars ÷ (tokens of the priced rows ÷ 1,000,000)
tokens = uncached input + cache read + cache write + output
```

Rows with no price are left out of both sides and named with the "no price" mark. The popover on the figure gives the formula. Shown as `$1.84 / 1M`. It reads low when most tokens are cache reads, which is the point: it is what a token costs on average with this mix of models and this cache use.

**One drawer (#177).** `DrillDialog` moves from `screens/sessions/` to `shell/drawer.tsx` and every screen opens the same component: right panel at 900 px and wider, bottom sheet under it. A drawer opened outside Sessions keeps the user on their screen and ends with one explicit link, "Open session →".

**Demo data (#166).** `npm run dev:fixtures` gets a second dataset, `LEDGER_FIXTURE=demo`: 30 days ending today, three repos with worktrees and PRs, sessions outside any repo in several folders, Claude and Codex, subagents, tool calls with realistic result sizes, and plan scenarios chosen by `?plan=max|pro|enterprise-usd|enterprise-tokens|payg`. Names are synthetic (`acme/web`, `~/notes`). The existing test fixtures stay as they are.

## Plan

```
[Plan] Models Sessions Tools Repos            range  repo  harness  $|Tokens  ⚙
Limits  per account, right now
● Claude Max 20x                                              usage API, 1m ago
  5 h   ▓▓▓▓░░░░░░|░░░  31 %  → 58 % at reset                     resets 16:13
  Week  ▓▓▓▓▓▓▓░░░|░░░  62 %  out by Sun 20:45                    resets Mon
```

- The "Plan" `h1` goes (#164). Limits starts where the title was.
- A windows row with no reading no longer leaves an empty band: the row is one line high until a reading exists.

**Enterprise and other capped plans (#167).** A subscription with a cap and no windows gets a **Period** row. The cap is in dollars or in tokens, and the period starts on a day of the month the user sets.

```
● Acme Enterprise                                          cap from Settings
  Period  ▓▓▓▓▓▓▓▓░░░░|░░░  412M of 600M tokens · 69 %      resets Dec 15
          188M left · 21M/day now · → 97 % by Dec 15 · 9 days left
```

- Meter: consumed against the cap, with the even-pace tick (the day of the period).
- One line of figures: remaining, pace (last 7 days, per day), projection at the close ("→ 97 % by Dec 15" or "out by Dec 11"), days left.
- Detail (right of the rows at 900 px, on tap under it): cumulative consumption in the period against the cap, with the even-pace line and the projection, the same chart the monthly detail has today.
- `$ | Tokens` keeps working on Usage and everywhere else. The Period meter always reads in the cap's own unit, and says which ("tokens" or "$").
- Config: `budget.cap = { unit: "usd" | "tokens", amount, resetDay }` in `~/.agent-ledger/config.json`. `budget.monthlyUsd` keeps working and reads as `{ unit: "usd", resetDay: 1 }`. CLI: `agent-ledger budget set 600M --tokens --reset-day 15`.
- Settings gets a "Plan cap" form (unit, amount, reset day) in #183, so nobody needs the CLI.
- "Credits" are not modelled: a credit is a provider's own unit and nothing local says how it converts. See Q2.

## Usage (in Plan)

```
Usage
$4,312   ▲ 12 % vs previous 30 days     $1.84 / 1M tokens   ▼ 8 %
```

- #168 adds the rate next to the total, with its change against the previous period of the same length. It follows every filter, so one day or several days work through the range filter.
- The per-day tooltip adds that day's rate.
- In Tokens mode the big figure is tokens and the rate stays in dollars per 1M.

## Models

Wave 1 (#169), UI only:

- Every row gets "% of total" next to its amount, in `$` and in Tokens.
- The header's "main 43 % · subagents 57 %" also gives the amounts.

Wave 2 (#170) fills the page:

```
$4,312          $1.84 / 1M tokens          main $1,854 43 % · subagents $2,458 57 %

Tokens  [cache read 91 %                                  |write 5|in 1|out 3]
Dollars [cache read 38 %      |cache write 24 %   |input 3|output 35 %       ]

Model        Dollars   % total   $ / 1M   Tokens vs dollars     Cache read   Main vs subagents   effort cells…
● opus-5-5   $2,910      67 %     $3.10   tok 41 % ▮▮▮▮         88 % of tok   ▬▬▬▬▬ ▬▬▬
                                          $   67 % ▮▮▮▮▮▮▮      31 % of $
```

- Header: total, blended rate, main and subagents with amounts and shares.
- Two bars on the same scale, **Tokens** and **Dollars**, split by kind (cache read, cache write, uncached input, output). Together they show what the cache is worth: most tokens, a small part of the bill.
- Per model: dollars, share of the total, its own rate, and a paired bar "share of tokens against share of dollars". A model whose dollar share is above its token share pulls the blended rate up; the pair shows by how much without a formula.
- Per model: cache read as a share of its tokens and of its dollars.
- Needs dollars by token kind in `core.daily` (three new columns; output is the rest). Core is 156 KiB of an 800 KiB budget [M], so there is room.

## Sessions list

Today a row is a label ("Others · Nov 24, 07:00"), an amount, one bar and a line of grey text [M]. #171 makes each row say what the session was:

```
1  bannerfish · #161 plan weekly cut                              $41.20
   ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
   ● agent-ledger   Dec 2, 14:10   1h 12m active   ● opus-5-5   412 req   3 subagents   91 % cached
```

- Title: the worktree, then the PR when there is one. With no repo: the folder (after #179 adds it), else "No repo". Never "Others · date".
- The amount is one figure. Tokens without a price go on the second line as the "no price" mark, not glued to the dollars ("$0.22 ○ +2.80K tok" is what reads odd today [I]).
- Second line, fixed order, each item dropped when empty: repo, start, active time, top model with its swatch, requests, subagents, cache hit share, cache rebuilds (▼ n).
- The bar stays one bar, share of the largest row.
- "Sessions by spend" gets a sort: Spend, Newest, Active time.

#172 adds filters on the list itself:

```
[ search name, repo, worktree, PR… ]   Model ▾   Worktree ▾   PR ▾   Folder ▾      ✕ clear
```

- A search box and four pickers built from the sessions in the current range. They live in the hash (`#sessions?wt=…&model=…&pr=…&folder=…&q=…`), so Repos and Models can link to a filtered list and Back works.
- The global range, repo and harness filters keep applying.

## Session detail

**Stretch (#173).** One selection for the whole detail.

- Drag on the timeline selects a stretch. The timeline zooms to it, with a chip "14:10 – 14:32 · Reset".
- "Context and cache" already selects by drag [M]. Both now write the same stretch: selecting in one zooms the other.
- While a stretch is set, Cache, Tools by time, Models and "What entered the context" count only what falls in it, and each section title carries the chip "in the selected stretch".
- Keyboard: the timeline is focusable; arrows move a 5 % cursor, Shift+arrows extend, Escape resets.

**Tokens in and out (#174).** The call drill-down gains:

```
Tokens    in ~180 (the call's arguments)     out ~12.4K (its result)
Carried   by 31 later requests · ~$0.84
```

- "In" is new: the adapter stores the length of the arguments, never the text. "Out" is the result tokens it has today.
- A subagent call links to its thread and shows that thread's requests, tokens by kind, dollars, and the size of the report it returned.
- The Subagents table gets Tokens in and Tokens out columns.
- The output text itself is not shown. The ledger stores no content by rule. See Q1.

**Tools by time or tokens (#175).** The section title becomes "Tools" with a `Time | Tokens` toggle.

```
Tools                                                    [Time | Tokens]
orca linear   ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬   out 184K   in 2.1K   12 calls   15.3K / call
Read          ▬▬▬▬▬▬▬▬            out 96K    in 1.4K   61 calls   1.6K / call
```

- By tokens: sorted by result tokens, with calls, tokens in, tokens out and tokens per call. A row opens to its largest calls, as it opens to its slowest by time.

**Cache (#176).** The section keeps its four figures and adds:

- Dollars under each figure, and "saved ~$X against no cache" (cache reads priced as uncached input, minus what was paid), estimated.
- Hit rate over the session as a small line, so a drop is visible.
- The rebuild line becomes a short table: time, cause, tokens re-written, ~dollars, each row opening its request. Top 5, "Show all N".

## Tools page

- #177: a row still opens to its slowest calls. A call opens the shared drawer in place, on the Tools screen, with "Open session →" at the end. No navigation.
- #178: columns Tokens out, Tokens in and Tokens per call, and a sort `Time | Calls | Tokens | Context cost`. Needs raw result and argument tokens per class and day in the `tools` part. That part is at 693 KiB of 800 [M], so #178 goes after #143 pages it, or proves the size holds.

## Repos

#179.

- "Others" becomes "No repo" in this screen and its detail stops being "4 sessions". It lists **folders**: each folder the sessions ran in (`~/notes`, `~/.orca/bots/orky`, `/tmp/…`), with spend, sessions, active time and its top sessions.
- A repo's detail gets a `PRs | Worktrees | Folders` toggle over the same rows. Worktrees stops being capped at 10 behind nothing: "Show all N".
- Needs the session's folder in the `sessions` part: the working directory of its first request, with the home directory written as `~`. It is a path, not content. It never leaves the machine and fixtures use synthetic ones.
- #162 (a session with several PRs) stays its own ticket.

## Generic and distributable: audit

What is tied to the owner or to one setup today [M], and the ticket for each. The plan name is not hard-coded: "Claude Max 20x" comes from `~/.claude.json`. No owner path, repo or account is in runtime code.

| Fixed today | Where | Ticket |
|---|---|---|
| The README is for developers only; it names internal models and the owner's workflow. No install steps for the plugin or the CLI | `README.md` | #180 |
| No license; `"private": true`; `bin` is raw TypeScript | repo root, `package.json` | #181 (needs Q4) |
| First run untested: no data, Codex only, an API key (pay per token), Pro, Team. The Plan hint assumes Claude | `src/adapters/subscriptions.ts`, `plan/limits.tsx` | #182 |
| The cap is one USD number per calendar month, set only from the CLI | `src/budget-config.ts` | #167, #183 |
| macOS-only paths for Orca data, Orca's Codex home and CodexBar | `src/adapters/orca.ts:109`, `codex.ts:84`, `codexbar-import.ts:14` | #184 |
| Locales mixed by hand (`en-US`, `en-GB`, `en-CA`) | `web/src/shell/format.ts`, `filters.ts`, `tools/format.ts`, `sessions/detail.tsx`, `src/engine/status.ts` | #185 |
| USD assumed everywhere and not said on screen; the price table has a date nobody sees | `web/src/shell/format.ts`, `src/prices/*.json` | #186 |
| The only review bot recognised is CodeRabbit | `src/adapters/github.ts:25` | #187 |
| Windows other than 5 h and weekly are ignored | `src/adapters/subscriptions.ts:33` | No ticket yet: no sample of another window exists |

## Waves

| Wave | Tickets | Needs |
|---|---|---|
| 1 | #164, #165, #166, #167, #168, #169, #180 | nothing |
| 2 | #170, #171, #173, #174, #177, #179, #182, #183 | wave 1 merged |
| 3 | #172, #175, #176, #178, #184 to #187 | wave 2 merged; #178 also #143 |

Per ticket: a Sonnet worker implements and opens the PR, a second Sonnet reviews the diff against the ticket and `CODING_STANDARDS.md` and fixes what it finds, and a third takes the screenshots in a browser and checks them against this file. The gate is `npm run check` and green CI.

## Questions for the owner

- **Q1. Tool output text.** You asked to see what "Echo" returned. The ledger stores no content by rule (lengths and counts only). The drill-down could read that one result from the local transcript when you open it, show it, and store nothing. It would be the first time the panel shows message content. Yes or no? Until then the drill-down shows tokens in and out only.
- **Q2. Enterprise cap.** The plan above takes a cap in dollars or in tokens with a reset day. Is the cap of the plan you have in mind in tokens, in dollars, or in provider credits? If credits, what is one credit worth?
- **Q3. The built panel in git.** Every UI PR commits `src/plugin/app/`, so open UI PRs conflict with each other and each merge forces the next PR to merge `main` and rebuild. Keep it and merge in order, or build the panel at install and stop committing it?
- **Q4. License and publishing.** Which license, and is the target an npm package, a GitHub release, or "clone and `orca plugin install`"?
- **Q5. #162.** Split a session's spend across its PRs, or keep it whole and name the PRs? (Open since 2026-11-28.)
- **Q6. #150.** The hollow ring meaning only "no price" changes a v2 color rule and needs your OK.
