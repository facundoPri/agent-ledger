# v2 panel: how the design arena ran

This record explains how [v2-screens.md](v2-screens.md) was decided: who argued what, who changed their mind and why, what each step cost and returned, and what to change next time. Run on 2026-11-27, from the owner's feedback of the same day.

All real-data work ran read-only on a copy of the ledger cache outside the repo. The real-data snapshot and the real-data screenshots stay outside the repo; the screenshots in [v2-shots/](v2-shots/) use synthetic fixtures only.

## Participants

| Role | Model | How it ran |
|---|---|---|
| Moderator | Claude Opus 5.5 | Read the inputs, wrote the brief and the data contract, decided, wrote these docs |
| Data builder | Claude Sonnet 5.5 | Built the real and fixture snapshots the prototypes read |
| Debater "opus" | Claude Opus 5.5, effort high | Rounds 1, 2 and 3 |
| Debater "fable" | Claude Fable 5.2, effort high | Rounds 1 and 2 |
| Implementer | Claude Opus 5.5, effort high | Built the winning prototype from the decisions, then the fix round |
| Visual QA | Claude Sonnet 5.5 | Read the final screenshots |

## Inputs

- The owner's feedback of 2026-11-27, which decides value questions.
- A visual research report on affectUI and Vercel's UI SDK and AI Elements.
- A data ground truth: what the transcripts can and cannot support, with coverage and the measured cause of slow screen changes.
- The project document `docs/process/005-contexto-decisiones-y-forma-de-trabajo.md` (formerly a Linear document), `001-design.md`, `GLOSSARY.md` and `CODING_STANDARDS.md`.

## Step 0: a shared data contract

Before round 1 the moderator wrote one snapshot type (`Snapshot`: daily rollups, sessions with spans, tools, skills, repos, subscriptions, coverage) and had Sonnet fill it twice:

- **Real**, from a read-only copy of `cache.db` plus a transcript scan for effort. It matched the ground truth closely: Claude 6,059 USD against about 6,000; subagents 50 % of Claude spend in both; Codex 68,544 requests against 68,563 [M].
- **Fixtures**, seeded and synthetic, with the edge cases the design must survive: a company plan with a monthly cap and no windows, Codex with no prices, a 6-hour-old Claude window reading, Others with 55 % of sessions and 7 % of spend, one huge session, 12 parallel subagents, a 4-day gap.

Both debaters built on the same data, so round 2 compared designs, not data plumbing. The contract also became the snapshot ticket (W1-f).

## Round 1: independent prototypes

Each debater copied the current web app, built all five screens and the filters, and took screenshots at 360 and 1200 px in light and dark, on real data and fixtures (80 and 104 screenshots, none with horizontal overflow).

They converged without seeing each other on most of the design:
- No Recharts. Both measured it independently: 442 and 458 KB minified for lines and stacked bars alone, more than either whole prototype.
- One snapshot filtered in memory; screen changes measured at p95 under 60 ms.
- One navigation row; in a sidebar, a second row with the filter summary, not a second set of tabs.
- Skills inside Sessions without cost; Tools as a table by command; Repos with a three-part coverage bar; no automatic conclusions.
- Both refuted the moderator's claim O1 (a filter icon at the end of the nav row): it hides the state every number depends on. Both refuted O11 (keep Recharts with code split).

They differed on: filters in wide (Opus a summary button, Fable three direct controls), Plan in wide (Opus cards with the burndown behind a tap, Fable the burndown visible), the session timeline (Opus one lane per subagent, at most eight; Fable packed lanes), "what the expensive sessions run" (Opus "process → % of spend" chips, Fable top 10 against the rest), heatmap shade (Opus by dollars, Fable by share of row), code split (Opus yes, Fable no), and Fable's on-demand `session(id)`.

## Round 2: cross-critique

Each debater got the other's report and screenshots, with a fixed slot to use the other's best argument against their own proposal.

**Who changed their mind, and why:**
- Opus moved Plan's burndown to visible in wide: the owner likes it ("Le gustan: el burndown con el pace normal y la diferencia") and wide had empty space.
- Opus dropped its "process → % of spend" chips for Fable's top 10 against the rest. Its own blacklist of plumbing commands (`rm`, `tail`, `pkill`) showed the chips measured session length, not cause. With real data the honest result is flat: no process separates the top 10.
- Opus adopted Fable's per-role rows in Models and the on-demand `session(id)` (spans are 7.07 of the 8.1 MB snapshot).
- Fable moved the heatmap shade to dollars on one scale: in its own screenshot "$0.38" was the brightest cell on the screen. This was the one swap of the round.
- Fable adopted Opus's drawn gap against pace, the projection at reset, effort coverage computed in range, and the stack without Radix.

**Defects each found in the other.** Opus showed Fable's narrow session timeline was empty (a width of 0 during a full-page screenshot unmounted the charts; a collapsed Orca panel would do the same), that a Tools row mixed range and all-time numbers, and that the same green meant three things. Fable showed Opus's timeline dropped 63 of 71 subagents on real data, that Sessions had a second tab system, and that an "even" label disagreed with its line.

**What divided them after round 2.** Fable: does "más minimalista" mean fewer things on screen (cards, detail on tap) or less frame and more data (flat rows, direct filters)? Opus: shade by dollars or by share (already settled by the swap). The moderator decided the first with the owner's words: "hay espacio sin usar y el resto está demasiado lleno; hay tablas que no sabe si aportan" and "cosas repetidas y espacio perdido" ask for less frame and less repetition, not less data. Flat rows, direct filters in wide, Skills as a section.

## Decision and build

The moderator wrote the decisions with six departures marked for round 3, on Fable's base with Opus grafts. An Opus implementer built `proto/final` from them: `app.js` 314,972 bytes against 874,941 today, Radix, tailwind-merge, clsx and class-variance-authority out of the bundle, and screen changes p95 17 to 34 ms on the real snapshot [M]. After the two fix rounds: 322,498 bytes and p95 17 to 23 ms.

## Round 3: attack on the moderator

The Opus debater attacked the moderator's departures on the running prototype and counted the promises in the decisions and the drafted tickets.

**Departures.** Three of six fell:
- Showing tokens without moving the toggle left `$` highlighted over a token number. Now `$` is disabled while nothing in the filter has a price.
- Grouping subagents by type, model and effort hid the spread that matters (98 % are general-purpose; one cost $21.70, another $0.50). Now an individual list sorted by dollars.
- A "+ chain" mark at 50 % or more: 85 to 99 % of shell calls in real data start a chain, so it sat on half the rows. Now one header note, and a chained-call count in the tools rollup. The implementer found this first, on real data.

Three held: hatching as the only estimated texture, "Where it went" trimmed to wide, one JS file under a 600 KB budget (but the CI check was missing; now in W0-c).

**Promises.** 35 counted: 19 kept, 7 broken, 2 partly, 6 not verifiable before implementation. The broken ones that changed the design or the tickets:
- The session timeline drew 1,500 spans, 19 % of the top session's tool calls, with no note. Now `session(id)` merges spans per time bucket and says how many calls each mark holds.
- The snapshot as row JSON is 1.96 MB with only 260 sessions, so "under 1 MiB, paged like today" would page the first paint. Now the snapshot comes in columnar parts, each under 1 MiB.
- The top Tools row was `exec`, Codex's shell wrapper. Now W1-c classifies Codex shell calls with the same classifier.
- Two wave 1 tickets both edited `src/sync.ts`. Now W1-e moves to wave 1b.
- Missing tickets: session to PR by branch, `skillDaily`, chain and context cost in the tools rollup. Added to W1-d and W1-f.

## Visual QA

Sonnet read the final screenshots. It found no overflow, no $0 for missing prices and nothing private in the real-data screenshots. It found color semantics and dark-mode legibility problems: the estimated state rendered as a pale solid instead of hatching, Codex's weekly value missing its `~`, model and harness colors sharing hues, near-invisible bar segments in dark, and greys meaning four things across screens. These went into one fix round with round 3's findings. The QA could not see every file (an image request limit), so a second pass ran after the fixes on contact sheets (four variants of a scene tiled in one image), and read all 38. It confirmed most fixes and found that some screenshots came from an older build (the same estimated bar hatched in one and solid in another), that the Codex-only wide scene was not filtered, that model colors changed hue between light and dark, and that a session's "Active" did not add up with its time split. A second short fix round and a full re-shoot from one build followed.

## After approval: owner answers and round 3b

The owner approved the design on 2026-11-27 and answered the open questions the same day (v2-screens.md, "Owner answers of 2026-11-27"), then added feedback that closed the design: no Models dropdown, fewer subtitles, models inside the Plan windows, three Usage views and one model palette. The moderator researched the GPT API prices from OpenAI's official page, extended the data contract (one row per request, cache totals, tool call details), had Sonnet regenerate both snapshots and the Opus implementer build the new material, then ran a short round 3 with the Fable debater on that material only.

**Round 3b.** Fable attacked the new material with real data and counted 30 promises: 11 kept, 7 kept with a defect, 3 broken, 9 not verifiable. Everything high severity only showed on real data:
- The context chart drew sums of merged requests (10.6M "context" in one column) in 8 of the 28 largest sessions.
- 251 of 257 "unexplained" cache breaks were Codex, which never writes cache; its prompt drops are context resets. Codex rows also had no time per request.
- "~$X lost" was 88 % TTL expiry, 135 of 291 after an hour or more away (the cost of coming back), and counted compactions as breaks.
- Three real sessions were the same transcript under three ids. The cause was the prototype's generator, which skipped the ledger's request deduplication (resumed transcripts copy their history: 2,735 requests, $222.76). The ledger was right; the data ground truth's $6,059 for Claude included the copies, and the deduplicated figure is $5,836.

The medium findings changed the design: the three greys could not separate read, write and uncached at 96 to 99 % hit rates; a third of the breaks sat in subagent threads the screen did not point to; the request axis hid the idle gap that explains a rebuild; the Models sub-row rule opened 4 of 5 models and changed with the `$ | Tokens` switch; opus against fable failed color-blind separation outside stacked charts. Each finding became a change in the prototype and an acceptance line in the tickets.

**Lesson.** The same as round 3: run the attack on real data first. Fixtures had one session with three tidy breaks; real data had 663 breaks, most of them not what the label said.

## Cost and value of each step

Tokens and wall time are each subagent's own counters; resumed agents report cumulative tokens.

| Step | Tokens | Wall time | Value |
|---|---|---|---|
| Data snapshots (Sonnet) | 306k | 19 min | High. Same data for both debaters; became W1-f; found the effort coverage gap (93.2 % against 99.3 %) |
| Round 1, Opus | 315k | 28 min | High. Showed Recharts unnecessary; meters with projection at reset; drawn gap against pace |
| Round 1, Fable | 362k | 38 min | High. Base of the winner: flat rows, direct filters, packed timeline, top 10 against the rest, `session(id)` |
| Round 2, both | about 500k | 6 and 14 min | Highest per token. Four position changes and one swap; each found real defects in the other |
| Implementer | 359k | 30 min | Needed: the decisions became a running prototype the owner can open |
| Round 3, Opus | 112k | 6 min | High. Three of six departures fell, 7 broken promises, 5 missing tickets, one snapshot size problem |
| Visual QA, Sonnet | 208k | 7 min | Medium. Color and dark-mode defects nobody else saw; partial coverage |
| Visual QA 2, Sonnet | 236k | 3 min | High. Contact sheets gave full coverage; caught screenshots from mixed builds before they reached the doc |
| Two fix rounds (implementer) | about 260k more | 22 min and more | Needed: turned round 3 and both QA passes into the screenshots in this PR |
| After approval: data (Sonnet), two passes | 370k and 176k | 5 and 11 min | High. Request rows, cache totals, tool call details; found that the prototype skipped the ledger's deduplication |
| After approval: implementer (Opus), two passes | 290k and 69k more | 33 and 18 min | Needed: the owner's new material, then every round 3b fix |
| Round 3b, Fable | 248k | 12 min | Highest of the second pass: 5 high-severity defects, all only visible on real data |

## What to change next time

- Start the visual QA on contact sheets (four variants of a scene in one image). The first pass hit an image limit; the second, on sheets, read all 38 scenes.
- Delete and re-shoot every screenshot from one build before any QA pass, so a fixed bug cannot survive in an old image.
- Put the snapshot size limit (1 MiB per answer) in the data contract before round 1. Both prototypes read an 8 MB file and nobody checked the product limit until round 3.
- Ask each debater for a promises list with their report, so round 3 starts from it.
- When a departure is a threshold (the chain mark), check it against real data before writing it down.
- Count UI promises against real data in round 3, not only fixtures: two of the three fallen departures only showed on real data.

## Questions the moderator settled that the owner may change

- Default range "This month".
- "Where it went" in Plan only at 900 px and wider.
- The design drops JSON export from the panel (CLI `--json` keeps it).
- Haiku and rare models share a neutral "other" color.
