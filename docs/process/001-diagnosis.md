# 001: process diagnosis

Status: measured on 2026-11-25. Window: 2026-11-24 21:00 to 2026-11-25 14:47 local time (UTC-3), 17.8 hours, the first day of the Orky workflow. Every table comes from the scripts in `scripts/process/` (see "How to rerun"). A few headline numbers come from one-off queries over the same collected files, and "What this diagnosis cannot see" lists them. The research is in [002-research.md](002-research.md) and the tool proposal in [003-tools-plan.md](003-tools-plan.md).

Labels. **[M]** measured from local data. **[I]** inferred from measured data by a rule this document states. **[G]** a guess. Dollars are API-equivalent at list prices for Claude models only. The owner pays for plans, so dollars compare waste and are not a bill. GPT and Gemini have no price in `src/prices`, so their cost appears as tokens and as plan-window percentage.

Two warnings before the numbers. This is one day of data, and that day included a night shift and a first-day backlog. A second model reviewed the first draft of this synthesis against the raw data and overturned two of its headline claims. The corrected versions are below, and the section "What this diagnosis cannot see" lists what is still uncertain.

## Resumen

1. En 17,8 horas trabajaron 151 sesiones (52 de Claude, 77 de GPT vía Codex, 22 de Gemini) con 9.926 pedidos a modelos. Otras 24 de GPT fueron rechazadas por cuota antes de empezar. En Claude eso equivale a USD 531 a precio de lista.
2. La plata de Claude se va en implementación (54%) y arena (30%). Opus se lleva el 78%, y casi dos tercios de todo es el hilo principal de Opus con contextos de 164 mil tokens. Los chats de Orky solos cuestan unos USD 74 (14%).
3. Lo que más frenó fueron las cuotas, no CodeRabbit ni CI. Gemini Neon dejó a agent-ledger parado 292 minutos en tres cortes, y la ventana de 5 horas de GPT se llenó tres veces. Además, en un día se gastó el 76% del semanal de Gemini, el 47% del de GPT y el 26% del de Claude.
4. Desde que se abre un PR, un agente trabaja solo el 18% del tiempo. La mitad del resto figura como "listo, esperando merge o respuesta", pero ese número engaña: un tercio es de agent-ledger (ahí mergea Orky), y de lo demás el 60% cayó de madrugada.
5. De día respondés rápido: mediana de 3 minutos. La espera diurna real a vos en tus dos repos fue de unos 500 minutos-PR sobre 5.071.
6. La sospecha de "me esperaban y nadie me avisó" casi no se confirma. La auditoría marca 38 de 96 esperas sin aviso, pero al revisar las 11 peores, 9 sí tenían aviso o no eran tuyas. El problema real es otro: 9 de 53 PRs no están enlazados a su ítem, y un solo ítem junta 10 PRs.
7. CodeRabbit no es el cuello de botella: responde en 4,6 minutos de mediana y suma entre 7% y 11% de la vida de los PRs. Solo pesa en agent-ledger (32%), donde todo lo demás es rápido.
8. account-entry-manager sí tarda más en lo simple: un ítem terminado lleva 119 minutos de mediana contra 48 en link-log, y cada PR de 75 líneas se lleva 25 minutos de agente. Por línea cambiada es cerca del doble, con una muestra chica.
9. Los specs de los workers no están estandarizados: uno de implementación trae 4 de las 9 reglas que el propio proceso exige, y 1 de 29 pide avisar antes de una espera larga. Las reglas ya existen en la skill. Falta que se cumplan.
10. Qué cambiar primero: specs desde una plantilla con chequeo automático; un presupuesto semanal por modelo con respaldo cuando se corta una cuota; implementación en Sonnet y Opus solo para planear; enlazar cada PR a su ítem; que Orky no deje vencer su caché de 1 hora; y decidir si los PRs de retro se mergean solos.

## What the owner asked and the short answers

| Question | Short answer | Section |
|---|---|---|
| Where do tokens, cost, and time go per phase? | Implementation 54% and arena 30% of Claude dollars. GPT review and browser QA cost no Claude dollars but used about 2.7 GPT 5-hour windows. | Phases |
| Where is the dead time? | Provider quota stops, idle gaps nobody owns, and finished work that waits overnight. CI is negligible. | Waits |
| Did sessions wait for the owner without telling him? | Mostly no. The audit flags 38 of 96 episodes, but 9 of the 11 worst had a notice or were not his to answer. The real gap is PRs that are not linked to their item. | Owner notification |
| Is account-entry-manager slow on simple things? | Yes per finished item (119 minutes against 48 on link-log) and about 2 times slower per changed line. The agents do not code slowly there. Every small ticket pays the full review process. | Project comparison |
| Does CodeRabbit add a lot of waiting? | No, except on agent-ledger. | CodeRabbit and CI |
| How standardized are workers? | Implementation specs carry 4 of 9 required clauses. Claude workers vary 0.7 in coefficient of variation on requests. Gemini workers are uniform. | Standardization |
| Is the cache used well? Is the subagent split good? | Cache reads are 98% of prompt tokens. Breaks waste 6% of spend, mostly in the orchestrator chats. The split is reasonable in shape, but Opus does implementation in the main thread. | Cache, Subagents |

## Top 10 bottlenecks

Ranked by wall-clock minutes or dollars lost in the 17.8-hour window. "Saving" estimates what the named change would recover in a window like this one. Each saving names its assumption. "PR-minutes" add up the lead time of every PR, so parallel PRs count the same clock time more than once.

| # | Bottleneck | Evidence | Cost in the window | Change | Estimated saving |
|---|---|---|---|---|---|
| 1 | Gemini quota stops the whole agent-ledger line | Three `ResourceExhausted` stops parked workers 60, 124, and 108 minutes [M]. Work resumed 3 minutes after each reset [M]. After the first two stops the worker re-sent about 240k tokens with no cache [M]. The Gemini chat that coordinates agent-ledger was parked by the same quota, so nothing else moved either [M]. The Gemini weekly window went from 0% to 76% [M]. | 292 minutes, 27% of the window for that line | A fallback model per role when a quota error names a reset more than 15 minutes away. This changes the rule "the original roadmap is implemented by Neon only", so the owner decides. | Up to 290 minutes [I]. Zero if the fallback model's own window is full: the Claude 5-hour window reached 100% once this day. |
| 2 | GPT 5-hour window drained in bursts | The window reached 100% three times: 30 minutes, 2 hours 17 minutes, and 13 minutes after opening [M]. 26 of 57 `codex exec` runs hit the limit, 24 of them before their first request [M]. GPT was unavailable for about 530 minutes of the window by rejection times, or about 400 by plan-window samples [M]. Review used about 138% of a 5-hour window and browser QA about 135% [M]. | About 400 to 530 minutes with no GPT, plus 278 quota PR-minutes on account-entry-manager | The owner already acted on 2026-11-25: CodeRabbit is the base review, Claude reviews only risky PRs, browser work moves to Sonnet, GPT returns only on his word. If GPT returns: at most 3 runs at once, one review per PR on the final diff, and no retry before the reset time the error names. | Not a saving. The load moved to Claude, whose weekly window already grew 26 points in the day [M]. |
| 3 | Finished PRs wait to be merged | The owner part (ready to merge, plus Needs-you time on the linked item) is 2,645 of 5,071 PR-minutes, 52% [M]. Read it in four parts. 798 are agent-ledger, where Orky merges, and 631 of those are agent-ledger#4, a retro PR open and ready for more than 10 hours [M]. About 860 of the rest fall between 01:00 and 09:00 local [M]. About 280 came before the worker had reported done [M]. Three PRs merged together count the same 80 minutes three times [M]. Daytime waits on the owner in his two repos are about 500 PR-minutes [I]. Daytime answers are fast: median 3 minutes, p90 18 to 45 [M]. | About 500 daytime PR-minutes, about 860 overnight, 798 on agent-ledger | Give agent-ledger#4 an owner. Decide whether retro and environment PRs merge without the owner on the other two repos. That changes the rule "the owner merges his own PRs". | Up to 517 PR-minutes from retro PRs on the two repos, most of them overnight [I] |
| 4 | Small tickets pay the full process on account-entry-manager | A finished item takes 119 minutes at the median, against 48 on link-log [M]. Median implementation PR: 75 changed lines, 71 minutes lead, 25 minutes of agent activity, 5 dollars [M]. On totals it takes 71 minutes of lead per 100 lines against 38 on link-log, with only 3 link-log PRs to compare [M]. account-entry-manager#18 changed 20 lines, took 5 review rounds, 11 sessions, and 62 active minutes [M]. PRs #2 to #9 opened within 34 minutes and were watched one after another, so each PR's lead includes its siblings [I]. | 617 active agent minutes on 22 implementation PRs | A size tier in the spec. Under about 100 changed lines: one review round, no browser pass unless the UI changed. One worker session per chain of stacked PRs instead of a babysit per PR. | About 300 agent minutes and 60 dollars per window [G] |
| 5 | Idle gaps nobody owns | 412 PR-minutes inside account-entry-manager implementation PRs with nothing pending and no linked session active [M]. 16 stalls (376 minutes) where a worker waited 15 minutes or more with its dispatch still "working" and sent no message [M]. Workers waited on the coordinator a median of 1 to 5 minutes but a p90 of 24 on account-entry-manager [M]. | About 790 minutes | Enforce the existing rule: a status line before any long wait. 1 of 29 specs carries it. A live "waiting now" list (plan P5). | About 300 minutes [G] |
| 6 | Opus main threads carry large contexts | Opus main threads are 64% of Claude dollars (341 of 531) [M]. Median prompt is 164k tokens [M]. Cache reads are 46% of spend [M]. Implementation main threads on Opus cost 190 dollars [M]. Cost per request is 1.2 to 1.5 times higher in the last third of a session than in the first, in step with prompt size [M]. | 341 dollars | Implementation main threads on Sonnet, Opus for planning and for hard debugging. The owner already chose this split for the new agent-ledger tools. | About 95 dollars per window at the same tokens and turns [I]. Zero if Sonnet needs more rounds. |
| 7 | Orchestrator chats let their cache expire | The Orky chats cost about 74 dollars, 14% of Claude spend [M]. One-hour cache writes are 104 dollars, 20% of spend [M]. Cache breaks waste 34 dollars, and 31.5 of that is TTL expiry [M]. 11 of the 24 expiry breaks are in bot chats, and 13 of them follow a gap of 1 to 2 hours, just past the one-hour lifetime [M]. The chat with the most breaks paid 9.73 dollars for 5 of them [M]. | 31.5 dollars of rewrite, inside 74 dollars of coordination | When Orky parks a chat for more than an hour, wake it at 55 minutes with a one-line check. A cache read of 164k tokens costs about 3 cents. A rewrite costs about 1.70 dollars per break. | About 20 dollars per window [I] |
| 8 | Arena spend | Arena is 161 dollars, 30% of Claude spend, 117 of it on account-entry-manager against 134 for its implementation [M]. Arena sessions put 67% of their cost in subagents [M]. Fable subagents in arenas cost 50 dollars and Opus subagents 38 [M]. | 161 dollars | Keep the rule the skill already has: Fable once or twice per ticket and only on the stated trigger. Trying both round-1 debaters on Sonnet would change the owner's choice of Opus plus Sonnet. | At most 39 dollars if every Fable thread ran on Opus and every Opus subagent on Sonnet [I]. Zero if the cheaper debater misses what the stronger one found. |
| 9 | CodeRabbit rounds, where everything else is fast | Push to result: median 4.6 minutes, p90 9.4, and no rate-limit notice [M]. CodeRabbit is 379 of 5,071 PR-minutes (7%) after overlaps are removed, or 553 (11%) as a raw sum over pushes [M]. On agent-ledger it is 140 of 443 implementation PR-minutes (32%), with 2 rounds at the median [M]. 9 of 28 merged account-entry-manager PRs had no CodeRabbit result on the final head: 5 "review paused", 1 "no files to review", 3 merged before it finished [M]. | 379 to 553 PR-minutes | Enforce what the skill already says: a review counts only on the head commit, one push per round, and a local review before the first push on agent-ledger. New: a 12-minute wait cap, and `@coderabbitai review` when the last push was paused. This matters more now that CodeRabbit is the base review. | About 70 minutes on agent-ledger (one round less on 8 PRs) [I] |
| 10 | Specs and links differ from one dispatch to the next | A Claude implementation spec carries 4 of the 9 clauses the process skill requires [M, regex]. `status_before_wait` appears in 1 of 29 specs, `coderabbit_cap` in 10%, `one_pr_per_ticket` in 28%, `poteto_mode` in 31% [M]. Coefficient of variation on requests: 0.69 for Claude workers, 0.36 for Gemini workers, whose specs are long and uniform [M]. 9 of 53 PRs have no linked item, and item #18 holds 10 PRs and 12 dispatches [M]. | Not a time number. It is the cause behind 5 and 9, and it made the notification audit unreliable. | One spec template per worker class, filled by Orky and checked by `spec lint` before dispatch (plan P1). One item per PR, or a link from every PR to its item. | Indirect |

## The two suspicions

**account-entry-manager takes long on simple things. True, with a smaller gap than it feels.** A finished item takes 119 minutes at the median against 48 on link-log [M]. Its implementation PRs are small (75 changed lines at the median) and each still gets 25 minutes of agent activity, the most of the three projects [M]. Per changed line the gap is about 2 times on totals (71 minutes of lead per 100 lines against 38), and link-log has only 3 merged implementation PRs in the window, so the ratio is soft [M]. A single PR is not slower there: 71 minutes of lead against 151 on link-log [M]. The cost sits in what surrounds the code. Each PR gets review rounds and message round trips whatever its size, PRs are opened in chains and watched one by one, and 412 PR-minutes have no visible owner [M, I]. The arena is not part of this cost. It runs on separate design tickets, and it is bottleneck 8.

**CodeRabbit adds a lot of waiting. False, with one exception.** It answers a push in 4.6 minutes at the median and never rate limited in this data [M]. It accounts for 7% to 11% of PR-minutes, depending on whether overlapping waits count once or per push [M]. The exception is agent-ledger, where a Gemini worker finishes a PR in 18 active minutes and CodeRabbit then takes 15 more over 2 rounds [M]. Quota stops cost that line of work twice as much as CodeRabbit did.

## Recommendations

The recommendations come in three groups, because most of the rules the data points to already exist.

### Enforce rules that already exist

The orchestrator's `implementation-loop` and `grilling-arena` skills already say these. The specs and the behavior do not follow them.

1. A status line before any long wait (CI, tests, CodeRabbit). 1 of 29 specs asks for it, and 16 stalls went unseen.
2. One push per review round, and a review counts only when its commit is the head. 9 of 28 merged account-entry-manager PRs had no CodeRabbit result on the final head.
3. A local review before the first push on agent-ledger. CodeRabbit is 32% of implementation lead time there.
4. One PR per ticket (28% of specs say it) and the `poteto-mode` pointer (31%).
5. Fable once or twice per arena ticket, on the stated trigger.

The fix for all five is the same. Generate every worker spec from one template per worker class (implementation, arena, retro, conflict fix), so the clauses cannot be forgotten, and lint the spec before dispatch (plan P1). Start the lint as a warning and make it a gate after a week.

### New rules, for the owner to decide

Each of these changes a rule the owner has set, so it is a proposal and not a correction.

1. A fallback model per role when a quota error names a reset more than 15 minutes away. Today the original roadmap of agent-ledger is implemented by Neon only.
2. A weekly budget per provider, written in the skill: what each model is for and what share of its weekly window one day may use. See "Plan windows".
3. Implementation main threads on Sonnet for all three projects, with Opus for planning and for hard debugging. Measure the next 10 PRs with `scripts/process/run.ts` before making it a rule.
4. A size tier in the spec. Under about 100 changed lines: one review round and no browser pass unless the UI changed.
5. Retro and environment PRs merge without the owner once the bot review passes on the final head. Today the owner merges his own PRs, except on agent-ledger.
6. A 12-minute cap on waiting for CodeRabbit (its p90 is 9.4), and an explicit `@coderabbitai review` when the last push was paused.
7. Orky wakes a parked chat at 55 minutes when the wait would cross the one-hour cache lifetime.

### Data hygiene

1. Link every PR to its item, and use one item per PR for long lines of work. Without that link neither the owner nor a tool can tell which notice covers which PR.
2. Give agent-ledger#4 an owner. It is ready, open for more than 10 hours, and no one is assigned to merge it.
3. The Email digest bot has had item #5 in Needs you for more than 17 hours. Answer it, or let the bot close stale questions.
4. `poteto-mode` and its principle skills are read in 13 sessions but carry no attributed cost, because they load as files and not through the Skill tool [M]. Only 9% of Claude dollars are attributed to any skill, so skill cost cannot rank the process skills yet.
5. The machine peaked at 24 active sessions in 5 minutes with a load average above 100 [M]. Tool times in this report are inflated by that load. A cap on parallel sessions is a guess until someone measures tool latency against load [G].

## Plan windows

Source: CodexBar history samples, one per 30 to 60 minutes, read by `scripts/process/collect-windows.ts`. Percentages are the provider's own numbers [M]. Minutes are sample-and-hold estimates, rounded to the nearest 30.

| Provider | Weekly window at start | At end | Used in 17.8 h | Left | More days like this one | 5-hour windows that reached 100% | Minutes at 95% or more |
|---|---|---|---|---|---|---|---|
| Gemini (Antigravity) | 0% | 76% | 76 points | 24 points | about 0.3 | 3 of 3 | about 200 |
| GPT (Codex) | 0% | 47% | 47 points | 53 points | about 1.1 | 3 of 3 | about 400 |
| Claude | 3% | 29% | 26 points | 71 points | about 2.7 | 1 of 5 | about 50 |

The 5-hour stops are the visible symptom. The weekly windows are the limit that binds: at this day's pace the Gemini weekly window ends a third of the way into the next day like this one, the GPT one in about a day, and the Claude one in under three [I]. The pace is a straight line drawn from one day that had a night shift and a first-day backlog, so read it as an upper bound [I]. Two things push the other way. GPT use was held down by its own 5-hour stops, and the owner moved reviews and browser work from GPT to Claude during the window, so Claude use rises from here [I]. In the 7 days before the window the Claude weekly window grew about 6 points per calendar day, so this workflow multiplied Claude use by about 4 [M].

A second Claude account appears in the samples at the end of the window with its weekly window at 1% [M]. If work can move to it, the Claude ceiling is higher than this table assumes. The owner knows which account the bots use.

Consequence: the model split has to be a budget and not only a preference. Spend the Gemini weekly window on implementation, not on its coordinator chat (about 16% of Gemini requests). Spend GPT, when it returns, on one final review per PR. On Claude, move routine implementation to Sonnet, and keep Opus and Fable for planning and arenas.

## Scope and method

The diagnosis reads Claude Code transcripts, Codex rollouts, Antigravity (Gemini) transcripts, Orca items, dispatches and messages, GitHub PR timelines, and CodexBar window history. The window is 2026-11-24 21:00 to 2026-11-25 14:47 local time (UTC-3), which is 00:00 to 17:47 UTC and 17.8 hours. All times below are local unless a column says UTC. Minutes are rounded to whole numbers from 10 up and kept at one decimal below 10, and dollars are rounded to whole dollars from 10 up [M].

The flow report counts 175 sessions with at least one timeline slice in the window (52 Claude, 101 Codex, 22 Gemini). The session report counts 151 sessions with at least one request (52 Claude, 77 Codex, 22 Gemini), and 3 of them started before the window and are clipped to it. The 24 Codex sessions that only the flow report counts are runs that quota rejected before their first request [M]. The 151 sessions made 9,926 requests, which cost $531 at Claude list prices. 53 PRs were created in the window.

**Slices.** The collectors cut each session's main thread into slices that do not overlap. A model slice runs while a model answers. A tool slice runs while a tool call is open, and it wins over a model slice. A wait slice is time the session waited for input with no model or tool running, and it loses to both. Subagent time sits inside the parent's tool or wait slice. Gemini does not record tool durations, so a tool span is the gap to the next step.

**Waits and owners.** A wait is a `wait_input` slice, a polling call of 20 seconds or more, or an `AskUserQuestion` call. Each wait gets the owner from the first matching rule below. An episode joins the waits of one session and one owner that are separated by 2 minutes of activity or less. The collectors match a wake to the nearest Orca event within 3 minutes to find its cause. Each slice and request gets a phase from the first matching phase rule.

The phase rules, in order. The first match wins.

| Order | Rule ids | Phase | Matches when |
|---|---|---|---|
| 1 to 6 | `wait.idle_done`, `wait.owner`, `wait.ci`, `wait.coderabbit`, `wait.gpt_review`, `wait.orchestration` | idle, owner_wait, ci, coderabbit, review_gpt, handoff | The wait owner decides. A worker or coordinator wait is handoff. |
| 7 and 8 | `skill.retro`, `worktree.retro` | retro_reflect | The skill is `retro` or `reflect`, or the worktree name has a `retro` segment. |
| 9 to 12 | `codex.review`, `codex.browser_qa`, `launch.review`, `launch.browser_qa` | review_gpt, browser_qa | The Codex run kind, or the kind of the `codex exec` run that a shell call launched, is review or browser QA. |
| 13 and 14 | `call.browser`, `skill.verify` | browser_qa | The call is a browser tool, `ego-browser`, `playwright`, `agent-browser`, or `orca browser`, or the skill name starts with `verify`. |
| 15 and 16 | `call.orchestration`, `bot.worker_turn` | handoff | The call is `orca orchestration` or `manage_task`, or a bot chat turn started with a worker message. |
| 17 | `worktree.arena` | arena | The worktree matches `grill-*-arena`, `arena-*`, or `*-arena`. |
| 18 and 19 | `skill.planning`, `bot.default` | planning | The skill is `to-spec`, `to-tickets`, `grill-with-docs`, `grilling`, or `domain-modeling`, or the slice is any other bot chat slice. |
| 20 and 21 | `project.default`, `fallback` | implementation, other | Any other slice in a repo project is implementation. Everything else is other. |

The wait rules, in order. The first match wins.

| Order | Rule ids | Owner | Matches when |
|---|---|---|---|
| 1 and 2 | `idle.open_at_end`, `idle.redispatch` | idle_done | A worker wait runs past the window end with its dispatches done, or a new dispatch woke the worker. |
| 3 | `quota.pending` | quota | A quota rejection at or before the start had a reset still ahead. |
| 4 to 7 | `owner.ask_user`, `agent.prompt`, `owner.human_wake`, `owner.reply_wake` | owner, coordinator | The call is `AskUserQuestion`, or a human prompt or owner reply woke the session. A prompt from another agent to a Codex run is coordinator. |
| 8 to 14 | `gpt.launched_run`, `ci.*`, `coderabbit.*`, `owner.poll_needs_you` | gpt_review, ci, coderabbit, owner | The session waited on a `codex exec` run it launched, on a `gh` status call, or on a polling wait while that check or a Needs-you item was pending. |
| 15 and 16 | `scheduled.poll`, `background.task` | scheduled, background_work | Any other polling wait is scheduled. A task notification or a background call is background_work. |
| 17 to 21 | `worker.message_wake`, `idle.over_cap`, `worker.active`, `owner.item_needs_you`, `coordinator.message_wake` | worker, idle_done, owner, coordinator | A bot chat woken by a worker message or with a dispatch working is worker. A wait over 3 hours with nothing pending is idle_done. A linked item in Needs you is owner. A coordinator or Orca message to a non-bot session is coordinator. |
| 22 and 23 | `scheduled.timer`, `fallback` | scheduled, unknown | A scheduled timer woke the session. Everything else is unknown. |

**Idle cap and overnight flag.** No process cause in this data explains a wait longer than 3 hours. The longest wait that a background task ended is 114 minutes, and the longest that an orchestration message ended is 123. The rule table therefore marks longer waits with no owner item and no worker pending as `idle_done`. A wait or blocked stretch longer than 3 hours that overlaps local 01:00 to 09:00 gets the overnight flag. The "process" columns in the wait table drop flagged and over-cap episodes.

The linkage coverage table shows how much of the data joins. Unlinked PRs fall to the external parts of the lead time or to idle.

*Linkage coverage. Basis: exact counts.*

| What | Linked | Total | Unlinked |
|---|---|---|---|
| Worker sessions to dispatch | 40 | 40 | 0% |
| Dispatches (window) to session | 67 | 67 | 0% |
| `codex exec` runs to launcher | 55 | 57 | 4% |
| Project sessions (3 repos) to PR | 132 | 150 | 12% |
| Project sessions (3 repos) to item | 137 | 150 | 9% |
| PRs created in window to session | 49 | 53 | 8% |

The four PRs with no linked session are link-log#43, link-log#45, link-log#50, and link-log#51.

**Privacy.** The scripts keep names, ids, lengths, and times. They never keep message text, prompts, thinking, tool arguments, or titles. Their output goes to `~/.agent-ledger/process/` outside the repo and is not committed. This document carries aggregates and session id prefixes only.

## Phases

Implementation is 54% and arena is 30% of Claude dollars. Handoff, which is mostly the Orky chat waiting on workers, holds 1,856 wait minutes. GPT review and browser QA cost no Claude dollars, but they burned 138% and 135% of a Codex 5-hour window [M]. The first table splits each phase by project, and the second splits it by model family.

*Phase by project. Basis: minutes exact (clipped timeline slices); phase allocated by the rule table; tokens exact per request; USD is API-equivalent list price for Claude only. Active = model + tool excluding polling and AskUserQuestion; wait = wait_input + polling + AskUserQuestion. Codex % = 5h / weekly window share attributed by the collector, allocated to phases by request share. The uncached, cache write, and output columns are left out. Rows for the ci phase, for bot:hack-scout, for the `other` project, and rows with no requests and under 5 wait minutes are left out.*

| Phase | Project | Sessions | Active min | Wait min | Requests | Cache read M | USD | Codex 5h / weekly % |
|---|---|---|---|---|---|---|---|---|
| planning | bot:orky | 14 | 109 | 232 | 651 | 108.0 | 40 | - |
| arena | account-entry-manager | 24 | 96 | 196 | 1,716 | 254.1 | 117 | 15 / 3 |
| arena | agent-ledger | 10 | 54 | 12 | 414 | 50.3 | 30 | - |
| arena | link-log | 1 | 9 | 0 | 284 | 34.5 | 14 | - |
| implementation | account-entry-manager | 18 | 383 | 298 | 2,050 | 380.7 | 134 | 1 / 0 |
| implementation | agent-ledger | 10 | 343 | 468 | 1,168 | 269.2 | 30 | - |
| implementation | link-log | 12 | 277 | 239 | 1,891 | 335.3 | 123 | 1 / 0 |
| browser_qa | account-entry-manager | 13 | 54 | 22 | 330 | 25.2 | 3 | 55 / 7 |
| browser_qa | link-log | 16 | 24 | 8 | 141 | 8.5 | 0 | 80 / 15 |
| handoff | account-entry-manager | 22 | 1 | 307 | 15 | 2.9 | 1 | 0 / 0 |
| handoff | agent-ledger | 9 | 1 | 66 | 1 | 0.3 | 0 | - |
| handoff | bot:orky | 4 | 37 | 1,856 | 370 | 88.4 | 28 | - |
| handoff | link-log | 13 | 1 | 80 | 13 | 2.8 | 1 | - |
| review_gpt | account-entry-manager | 36 | 88 | 13 | 510 | 46.3 | 0 | 96 / 15 |
| review_gpt | link-log | 11 | 28 | 7 | 128 | 10.4 | 0 | 42 / 6 |
| coderabbit | account-entry-manager | 8 | 0 | 53 | 0 | 0.0 | 0 | - |
| coderabbit | link-log | 4 | 0 | 80 | 0 | 0.0 | 0 | - |
| owner_wait | account-entry-manager | 5 | 0 | 360 | 0 | 0.0 | 0 | - |
| owner_wait | bot:email-digest | 1 | 0 | 1,018 | 0 | 0.0 | 0 | - |
| owner_wait | bot:orky | 6 | 0 | 876 | 0 | 0.0 | 0 | - |
| retro_reflect | agent-ledger | 6 | 27 | 0 | 91 | 8.7 | 0 | 10 / 1 |
| retro_reflect | link-log | 1 | 6 | 10 | 57 | 5.2 | 2 | - |
| idle | account-entry-manager | 10 | 0 | 91 | 0 | 0.0 | 0 | - |
| idle | agent-ledger | 2 | 0 | 67 | 0 | 0.0 | 0 | - |
| idle | link-log | 6 | 0 | 601 | 0 | 0.0 | 0 | - |

*Phase by model family. Basis: requests exact (main and subagent threads), phase allocated from the main-thread slice at request time; model min = main-thread model slices only (subagent time is inside its parent's tool or wait slice). Rows under 60 requests are left out, except retro_reflect. The output column is left out.*

| Phase | Family | Sessions | Requests | Model min | Input M (uncached + write) | Cache read M | USD |
|---|---|---|---|---|---|---|---|
| planning | opus | 11 | 539 | 37 | 2.63 | 83.0 | 42 |
| planning | gemini | 2 | 156 | 42 | 2.33 | 30.3 | 0 |
| arena | fable | 7 | 344 | 0 | 1.67 | 51.5 | 50 |
| arena | opus | 8 | 1,287 | 102 | 4.65 | 193.0 | 89 |
| arena | sonnet | 8 | 689 | 0 | 2.43 | 89.4 | 22 |
| implementation | fable | 2 | 98 | 29 | 0.49 | 14.7 | 15 |
| implementation | opus | 19 | 3,699 | 303 | 9.15 | 695.0 | 249 |
| implementation | sonnet | 10 | 565 | 7 | 2.76 | 69.4 | 22 |
| implementation | gemini | 9 | 683 | 188 | 6.66 | 201.9 | 0 |
| browser_qa | opus | 2 | 48 | 0 | 0.11 | 5.3 | 2 |
| browser_qa | gpt | 24 | 379 | 62 | 1.73 | 23.4 | 0 |
| handoff | opus | 18 | 407 | 29 | 0.96 | 94.9 | 30 |
| review_gpt | gpt | 37 | 628 | 98 | 3.10 | 54.5 | 0 |
| retro_reflect | opus | 1 | 57 | 5 | 0.09 | 5.2 | 2 |
| retro_reflect | gpt | 4 | 43 | 7 | 0.17 | 3.1 | 0 |
| retro_reflect | gemini | 2 | 48 | 13 | 0.89 | 5.5 | 0 |

The third table sums the USD column of the phase-by-project table over all its rows, including the rows left out above. The rows add to $529 because each row is rounded, against $531 recorded. The agent-ledger arena and implementation rows include this diagnosis session and its subagents.

*Claude dollars by phase. Basis: derived from the phase-by-project table (sum of rounded rows).*

| Phase | USD | Share of total |
|---|---|---|
| implementation | 287 | 54.3% |
| arena | 161 | 30.4% |
| planning | 45 | 8.5% |
| handoff | 31 | 5.9% |
| browser_qa and retro_reflect | 5 | 0.9% |
| all other phases | 0 | 0% |
| Total | 529 | 100% |

## Models

Opus takes 78% of Claude dollars, Fable 12%, and Sonnet 9.3%. The Opus main thread alone is $341, or 64% of the total, and its median prompt is 164k tokens [M]. Cache reads are 46% of the dollars and 1-hour cache writes are 20% (table 1d). GPT and Gemini have no price in `src/prices`, so their rows show $0 and mean "not priced".

*1a. Model totals. Basis: exact for requests, USD, and median columns; tokens by tier exact for threads wholly in range and allocated for 3 of 242 model-thread cells clipped by the range. USD is Claude list price. The uncached column is left out (13.2k tokens for Opus, under 3k for the others). Four small GPT and Gemini rows (gpt-6-astra, codex-auto-review, gemini-4-neon-medium, gemini-4-neon-low; 124 requests, $0) are left out but counted in TOTAL.*

| Model | Requests | Cache read | Write 5m | Write 1h | Output | USD | Share USD | Subagent share of USD | Median prompt tok | Median USD per request |
|---|---|---|---|---|---|---|---|---|---|---|
| claude-opus-5-5 | 6,047 | 1.08B | 5.8M | 11.8M | 3.8M | $416 | 78% | 18% | 163.7k | $0.0588 |
| claude-fable-5-2 | 442 | 66.1M | 1.9M | 262.7k | 731.8k | $66 | 12% | 87% | 149.8k | $0.1065 |
| claude-sonnet-5-5 | 1,342 | 166.6M | 4.9M | 1.2M | 1.6M | $49 | 9.3% | 87% | 118.7k | $0.0286 |
| claude-haiku-5-5 | 59 | 4.0M | 478.8k | 0 | 77.8k | $0.25 | 0.0% | 100% | 76.0k | $0.0023 |
| gpt-6.2-sol | 985 | 78.7M | 0 | 0 | 382.9k | n/a | n/a | n/a | 82.1k | - |
| gemini-4-neon-high | 927 | 239.5M | 0 | 0 | 1.6M | n/a | n/a | n/a | 273.6k | - |
| TOTAL | 9,926 | 1.64B | 13.1M | 13.3M | 8.2M | $531 | 100% | 33% | 145.8k | $0.0544 |

*1b. Model by project: USD (requests). Basis: exact. Projects not among the three named are grouped: bots = Orca bot homes, other = everything else. The GPT and Gemini rows (2,036 requests, $0, not priced) are left out.*

| Model | account-entry-manager | agent-ledger | link-log | bots | other | Total |
|---|---|---|---|---|---|---|
| claude-opus-5-5 | $180 (2,677) | $21 (240) | $133 (2,055) | $81 (1,075) | - | $416 (6,047) |
| claude-fable-5-2 | $38 (284) | $21 (93) | - | $6.92 (65) | - | $66 (442) |
| claude-sonnet-5-5 | $20 (620) | $19 (479) | $7.35 (200) | $3.65 (43) | - | $49 (1,342) |
| claude-haiku-5-5 | $0.07 (25) | $0.18 (34) | - | - | - | $0.25 (59) |

*1c. Model family by thread kind. Basis: exact. Threads counted once per session and thread; tokens are prompt (uncached + read + writes) and output.*

| Family | Thread kind | Threads | Requests | Prompt tok | Output tok | USD | Share USD |
|---|---|---|---|---|---|---|---|
| fable | main | 1 | 33 | 5.7M | 78.1k | $8.42 | 1.6% |
| fable | subagent | 9 | 409 | 62.6M | 653.7k | $57 | 11% |
| opus | main | 38 | 4,913 | 970.4M | 2.7M | $341 | 64% |
| opus | subagent | 39 | 1,134 | 125.8M | 1.1M | $75 | 14% |
| sonnet | main | 15 | 102 | 11.2M | 78.7k | $6.49 | 1.2% |
| sonnet | subagent | 32 | 1,240 | 161.5M | 1.5M | $43 | 8.1% |
| haiku | subagent | 8 | 59 | 4.5M | 77.8k | $0.25 | 0.0% |
| gpt | main | 77 | 1,095 | 87.1M | 398.2k | n/a | n/a |
| gemini | main | 22 | 941 | 252.5M | 1.6M | n/a | n/a |

*1d. Where the Claude dollars go: tokens by tier times list price. Basis: estimated (tier tokens allocated for clipped threads; no large-prompt band; sums to within 0.1% of recorded USD).*

| Model | Uncached input | Cache read | Cache write 5m | Cache write 1h | Output | Total |
|---|---|---|---|---|---|---|
| claude-opus-5-5 | $0.05 (0.0%) | $216 (52%) | $29 (6.9%) | $95 (23%) | $77 (18%) | $416 |
| claude-sonnet-5-5 | $0.01 (0.0%) | $17 (34%) | $12 (25%) | $4.70 (9.5%) | $16 (32%) | $49 |
| claude-fable-5-2 | $0.01 (0.0%) | $13 (20%) | $19 (29%) | $4.20 (6.4%) | $29 (45%) | $66 |
| claude-haiku-5-5 | $0.00 (0.0%) | $0.04 (29%) | $0.06 (43%) | $0.00 (0%) | $0.04 (28%) | $0.14 |
| ALL CLAUDE | $0.07 (0.0%) | $246 (46%) | $60 (11%) | $104 (20%) | $122 (23%) | $531 |

*1e. GPT sessions (`codex exec` and CLI) by what the session did. Basis: exact tokens and active minutes (model + tool slices); not priced.*

| Kind | Sessions | Requests | Prompt tok | Output tok | Cache-read share | Active min | Models |
|---|---|---|---|---|---|---|---|
| review | 41 | 671 | 61.0M | 244.6k | 95% | 109 | gpt-6-astra, gpt-6.2-sol |
| browser_qa | 24 | 379 | 25.1M | 148.3k | 93% | 69 | gpt-6-astra, gpt-6.2-sol |
| other | 12 | 45 | 1.0M | 5.4k | 71% | 2 | codex-auto-review, gpt-6.2-sol |

## Skills

Only 9% of Claude dollars are attributed to any skill. Of 9,926 requests, 9,117 carry no skill, and they cost $485 of the $531. The attributed requests (809) belong mostly to `writing-for-agents`, `react-doctor`, and `code-review` [M].

*2a. Top skills by attributed USD (of 35 seen). Basis: invocations and requests exact; USD is the request cost attributed by the collector's rule (a request carries one skill); active minutes estimated as main-thread model and tool time between the skill's first and last attributed request. Three rows under $2 (research, orca-chat-visuals, verify-linklog) and 14 of the 16 $0 rows are left out. The agent-ledger and other-project columns are left out (empty).*

| Skill | Sessions | Invocations | Requests | USD | Share USD | Active min | USD account-entry-manager | USD link-log | USD bots |
|---|---|---|---|---|---|---|---|---|---|
| writing-for-agents | 6 | 6 | 178 | $10 | 1.9% | 26 | $4.08 | $6.14 | - |
| react-doctor | 4 | 6 | 154 | $9.37 | 1.8% | 97 | - | $9.37 | - |
| code-review | 3 | 4 | 137 | $7.94 | 1.5% | 46 | - | $7.94 | - |
| ponytail | 2 | 2 | 119 | $7.28 | 1.4% | 18 | $7.28 | - | - |
| pr | 4 | 4 | 115 | $6.57 | 1.2% | 16 | $6.44 | $0.13 | - |
| aem | 4 | 4 | 57 | $2.81 | 0.5% | 8 | $2.81 | - | - |
| poteto-mode | 13 | 13 | 0 | $0 | 0% | 0 | - | - | - |
| principle-laziness-protocol | 12 | 12 | 0 | $0 | 0% | 0 | - | - | - |

`poteto-mode` and the `principle-*` skills show $0 and 0 requests. The agents load them as files, not through the Skill tool, so the table counts the sessions that loaded them but attributes no request to them [M]. Their real cost sits in the unattributed $485. Do not rank process skills by this table.

Skills that sit in a session's catalog but are never invoked cannot be named, because the collectors keep only the count of skills in the first listing. 44 Claude sessions recorded one, and the median catalog size is 91 skills.

## Waits

The Orky chat spends most of its waiting on workers (1,780 minutes over 58 episodes) and on the owner (876 minutes over 56 episodes) [M]. Quota stops cost agent-ledger 290 minutes and Orky 202 minutes. CI waits are 9 minutes in total and CodeRabbit waits are 133. Owner waits that belong to a PR also show up in the PR lead time, where the owner part is 52%.

*Wait owners by project. Basis: exact durations (clipped to the window), owner allocated by the wait rule table; an episode joins waits of one session and owner split by 2 min of activity or less. "Process" columns drop episodes flagged overnight (over 3 h overlapping 01:00 to 09:00 local) or over the 3 h cap. Excludes time after a session's last record. Rows for bot:hack-scout and rows under 10 total minutes are left out, except the CI rows and the bot:email-digest row, whose single 1,018 minute wait the recommendations cite.*

| Owner | Project | Episodes | Total min | Median | p90 | Max | Process eps | Process min | P. median | P. p90 | P. max |
|---|---|---|---|---|---|---|---|---|---|---|---|
| owner | account-entry-manager | 6 | 360 | 28 | 148 | 228 | 5 | 133 | 20 | 56 | 69 |
| owner | bot:email-digest | 1 | 1,018 | 1,018 | 1,018 | 1,018 | 0 | 0 | - | - | - |
| owner | bot:orky | 56 | 876 | 3.7 | 46 | 204 | 55 | 672 | 3.7 | 35 | 72 |
| coordinator | account-entry-manager | 47 | 307 | 0.8 | 24 | 38 | 47 | 307 | 0.8 | 24 | 38 |
| coordinator | agent-ledger | 11 | 66 | 4.8 | 10 | 19 | 11 | 66 | 4.8 | 10 | 19 |
| coordinator | link-log | 18 | 80 | 1.5 | 14 | 20 | 18 | 80 | 1.5 | 14 | 20 |
| worker | bot:orky | 58 | 1,780 | 7.3 | 61 | 440 | 56 | 996 | 7.0 | 52 | 109 |
| ci | bot:orky | 1 | 1 | 1.3 | 1.3 | 1 | 1 | 1 | 1.3 | 1.3 | 1 |
| ci | link-log | 11 | 8 | 0.8 | 1.1 | 2 | 11 | 8 | 0.8 | 1.1 | 2 |
| coderabbit | account-entry-manager | 17 | 53 | 2.6 | 5.2 | 11 | 17 | 53 | 2.6 | 5.2 | 11 |
| coderabbit | link-log | 10 | 80 | 7.9 | 11 | 14 | 10 | 80 | 7.9 | 11 | 14 |
| gpt_review | account-entry-manager | 6 | 23 | 3.0 | 7.5 | 10 | 6 | 23 | 3.0 | 7.5 | 10 |
| quota | agent-ledger | 3 | 290 | 107 | 120 | 123 | 3 | 290 | 107 | 120 | 123 |
| quota | bot:orky | 3 | 202 | 59 | 96 | 106 | 3 | 202 | 59 | 96 | 106 |
| scheduled | account-entry-manager | 34 | 221 | 5.3 | 12 | 29 | 34 | 221 | 5.3 | 12 | 29 |
| scheduled | agent-ledger | 28 | 174 | 6.5 | 9.3 | 13 | 28 | 174 | 6.5 | 9.3 | 13 |
| scheduled | link-log | 14 | 80 | 1.9 | 16 | 16 | 14 | 80 | 1.9 | 16 | 16 |
| background_work | account-entry-manager | 21 | 271 | 4.0 | 25 | 113 | 21 | 271 | 4.0 | 25 | 113 |
| background_work | link-log | 17 | 176 | 7.2 | 28 | 45 | 17 | 176 | 7.2 | 28 | 45 |
| idle_done | account-entry-manager | 12 | 91 | 5.4 | 8.5 | 37 | 12 | 91 | 5.4 | 8.5 | 37 |
| idle_done | link-log | 11 | 601 | 13 | 72 | 381 | 10 | 219 | 12 | 64 | 72 |
| unknown | bot:orky | 7 | 100 | 7.2 | 34 | 54 | 7 | 100 | 7.2 | 34 | 54 |

### Timeline of waits

The 25 longest waits mix three kinds. Overnight and over-cap owner waits (1,018, 228, and 204 minutes) point to an owner who was asleep [I]. Worker waits on the Orky chat (440 and 344 minutes) point to a coordinator parked between dispatches [I]. Quota waits (123, 107, and 60 minutes) show a provider that refused work [M]. The text timeline after the table puts the day's main events in time order.

*25 longest waits (idle_done excluded). Basis: exact durations, owner allocated. Minutes are clipped to the window; start is the true start. Start times are local, on 11-25 unless the cell says 11-24.*

| Project | Worktree | Session | Owner | Start local | Min | Flags | Pending | Rule | Items | PRs |
|---|---|---|---|---|---|---|---|---|---|---|
| bot:email-digest | - | 94c39ca5 | owner | 11-24 20:56 | 1,018 | overnight over-cap | none | owner.human_wake, owner.reply_wake, owner.item_needs_you | - | - |
| bot:orky | - | 40111207 | worker | 04:50 | 440 | overnight | ownerItem+workers | worker.active | - | - |
| bot:orky | - | 0ecbb489 | worker | 02:52 | 344 | overnight | workers | worker.message_wake, worker.active | - | - |
| account-entry-manager | g8-impl | 03d2bbc7 | owner | 04:10 | 228 | overnight | ownerItem | owner.poll_needs_you, owner.item_needs_you | #19 | account-entry-manager#14, #15, #16, #17, #18 |
| bot:orky | - | 85089bb9 | owner | 04:36 | 204 | overnight over-cap | ownerItem | owner.item_needs_you | - | - |
| agent-ledger | pr6-skills | 072282a3 | quota | 07:04 | 123 | - | quota | quota.pending | #18 | agent-ledger#8 |
| bot:hack-scout | - | 9b9ca1f5 | unknown | 11-24 21:33 | 123 | - | none | fallback | - | - |
| account-entry-manager | grill-fac-208-arena | d361a2e6 | background_work | 11:06 | 113 | - | none | background.task | #24 | account-entry-manager#27 |
| bot:orky | - | 85089bb9 | worker | 02:44 | 109 | - | workers | worker.message_wake | - | - |
| bot:orky | - | 85089bb9 | worker | 08:00 | 109 | - | ownerItem | worker.message_wake | - | - |
| agent-ledger | pr8-top-waste | 74837357 | quota | 12:20 | 107 | - | quota | quota.pending | #18 | agent-ledger#10 |
| bot:orky | - | 40111207 | quota | 12:21 | 106 | - | workers+quota | quota.pending | - | - |
| bot:orky | - | 0ecbb489 | worker | 11:38 | 73 | - | ownerItem+workers | worker.message_wake | - | - |
| bot:orky | - | 85089bb9 | owner | 10:26 | 72 | - | ownerItem | owner.item_needs_you | - | - |
| bot:orky | - | 0ecbb489 | owner | 08:37 | 72 | - | ownerItem | owner.item_needs_you, owner.reply_wake | - | - |
| account-entry-manager | - | 886e4be9 | owner | 00:13 | 69 | - | ownerItem | owner.item_needs_you | #14 | account-entry-manager#5, #6, #8, #9, #12 |
| bot:orky | - | 85089bb9 | owner | 11:39 | 68 | - | ownerItem | owner.reply_wake | - | - |
| bot:orky | - | 0ecbb489 | worker | 01:22 | 64 | - | ownerItem+workers | worker.message_wake | - | - |
| bot:orky | - | 0ecbb489 | worker | 10:26 | 60 | - | workers | worker.message_wake | - | - |
| agent-ledger | pr3-claude-core | aa0f05f4 | quota | 03:08 | 60 | - | quota | quota.pending | #18 | agent-ledger#5 |
| bot:orky | - | 85089bb9 | owner | 00:22 | 59 | - | ownerItem | owner.item_needs_you, owner.reply_wake | - | - |
| bot:orky | - | 40111207 | quota | 03:08 | 59 | - | ownerItem+workers+quota | quota.pending | - | - |
| bot:orky | - | 0ecbb489 | worker | 13:22 | 58 | - | workers | worker.message_wake, worker.active | - | - |
| bot:orky | - | c26d15a2 | owner | 13:47 | 57 | - | ownerItem+workers | owner.reply_wake | - | - |
| bot:orky | - | 85089bb9 | unknown | 12:58 | 54 | - | none | fallback | - | - |

The text timeline lists one line per event in the form `HH:MM  what happened  minutes  evidence`. Times are local on 11-25 unless the line says 11-24. It is built from the tables in this document and in the synthesis.

```text
11-24
20:56  Email digest chat 94c39ca5 waits for the owner (item #5)       1018  longest waits table; item #5
21:56  link-log#39 ready, no linked notice, owner answers 22:21     25   worst episodes table
11-25
00:03  Claude quota stop, resets 01:50, 4 rejections                    1   quota stops table
01:30  link-log fac-163 session 5123d07d stalls on a background task   45   longest stalls table (largest stall)
02:02  agent-ledger#2 ready, no linked notice, owner answers 02:49            47   worst episodes table
03:07  Gemini stop 1, resets 04:04, resumes 04:07 (pr3-claude-core)    60   quota stops table
03:24  link-log#45 retro PR ready, no linked notice, owner answers 09:50     386  worst episodes table
03:26  GPT 5-hour window full (fill 1), resets 07:56, 5 rejections   270  quota stops table
03:00 to 10:00  overnight block, the owner is away                      420  worst episodes and wait tables
04:16  agent-ledger#4 ready, no linked notice, still open at 14:47           631  worst episodes table
04:50  Orky chat 40111207 waits on workers                             440  longest waits table (overnight)
07:03  Gemini stop 2, resets 09:04, resumes 09:07 (pr6-skills)        124  quota stops table
08:19  account-entry-manager#21 ready, no linked notice, owner answers 09:49 91   worst episodes table
10:13  GPT 5-hour window full (fill 2), resets 12:57                   164  quota stops table
12:20  Gemini stop 3, resets 14:04, resumes 14:07 (pr8-top-waste)     108  quota stops table
12:24  agent-ledger#10 ready, no linked notice, owner answers 14:15           111  worst episodes table
13:11  GPT 5-hour window full (fill 3), reset 17:58, 12 never resume   -    quota stops table
14:32  account-entry-manager#25 and #26, link-log#49 ready, open       16   worst episodes table (15 to 21 min at 14:47)
```

## Owner notification

The audit flags 38 of 96 owner-wait episodes as silent, meaning no Needs-you notice on a linked item before the answer [M]. By day, 17 of 41 episodes on account-entry-manager (41%) and 10 of 14 on agent-ledger (71%) were silent, against 9 of 36 on link-log (25%) [M]. The review checked the 11 worst episodes by hand. 9 of them had a notice on another item or were not the owner's to answer, so the 38 is an upper bound. Once a notice exists, the answer is fast. The median is 2.5 to 3.3 minutes in all three projects, and the p90 is 18 to 45 minutes [M].

*Owner notification audit. Basis: exact timestamps; blockedAt inferred (earliest of the worker's still-pending ask, the session wait start, or PR ready time), notifiedAt = first moment at or after blockedAt minus 2 min that a linked item was in Needs you. Episodes merge across sources when they share an item or PR and overlap (item_needs_you 57, session_human_prompt 5, pr_ready 49). Silent = no Needs-you on a linked item before the answer. Blocked min clipped to the window. The bot:hack-scout row (2 episodes, both silent) is left out.*

| Project | When | Episodes | Silent | Silent % | Notify med | Notify p90 | Answer med | Answer p90 | Unanswered | Blocked min |
|---|---|---|---|---|---|---|---|---|---|---|
| account-entry-manager | day | 41 | 17 | 41% | 0.0 | 17 | 3.3 | 41 | 2 | 619 |
| account-entry-manager | overnight | 1 | 0 | 0% | 0.0 | 0.0 | 352 | 352 | 0 | 351 |
| agent-ledger | day | 14 | 10 | 71% | 0.0 | 0.4 | 2.5 | 45 | 1 | 226 |
| agent-ledger | overnight | 1 | 1 | 100% | - | - | - | - | 1 | 631 |
| link-log | day | 36 | 9 | 25% | 0.0 | 0.0 | 3.1 | 18 | 3 | 363 |
| link-log | overnight | 3 | 1 | 33% | 0.0 | 0.0 | 389 | 392 | 0 | 1,167 |
| other | overnight | 1 | 0 | 0% | 16 | 16 | - | - | 1 | 1,068 |

*15 worst silent or late-notified owner episodes. Basis: as above. Times are local; the date is 11-25 unless the cell says 11-24.*

| Project | Sources | Items | PRs | Blocked local | Notify delay min | Answered local | Blocked min | Silent | Overnight |
|---|---|---|---|---|---|---|---|---|---|
| agent-ledger | pr_ready | #18 | agent-ledger#4 | 04:16 | - | open | 631 | yes | yes |
| link-log | pr_ready | - | link-log#45 | 03:24 | - | 09:50 | 386 | yes | yes |
| agent-ledger | pr_ready | #18 | agent-ledger#10 | 12:24 | - | 14:15 | 111 | yes | no |
| account-entry-manager | pr_ready | - | account-entry-manager#21 | 08:19 | - | 09:49 | 91 | yes | no |
| agent-ledger | pr_ready | #18 | agent-ledger#2 | 02:02 | - | 02:49 | 47 | yes | no |
| account-entry-manager | item_needs_you+pr_ready | #19 | account-entry-manager#14, #15 | 01:41 | 47 | 02:34 | 53 | no | no |
| account-entry-manager | item_needs_you+pr_ready | #23 | account-entry-manager#22, #23, #24 | 10:18 | 43 | 11:39 | 81 | no | no |
| link-log | pr_ready | - | link-log#39 | 11-24 21:56 | - | 11-24 22:21 | 25 | yes | no |
| account-entry-manager | item_needs_you+pr_ready | #26 | account-entry-manager#29 | 14:21 | 23 | 14:44 | 24 | no | no |
| link-log | pr_ready | - | link-log#50 | 14:26 | - | open | 21 | yes | no |
| account-entry-manager | pr_ready | #23 | account-entry-manager#25 | 14:32 | - | open | 16 | yes | no |
| other (session 94c39ca5) | item_needs_you+session_human_prompt | #4 #5 #6 #7 | - | 11-24 20:56 | 16 | open | 1,068 | no | yes |
| link-log | pr_ready | #28 | link-log#49 | 14:32 | - | open | 15 | yes | no |
| account-entry-manager | pr_ready | #23 | account-entry-manager#26 | 14:32 | - | open | 15 | yes | no |
| account-entry-manager | pr_ready | #19 | account-entry-manager#17 | 03:45 | - | 03:57 | 13 | yes | no |

What "silent" can and cannot mean. The audit sees only Orca. A silent episode had no linked item in Needs you before the answer. The owner may still have learned about the PR from a GitHub email or a chat reply, and the data cannot show either, so the silent share may be overstated [I]. The notice and the question carry the same timestamp, so the notify delay is near zero by construction once a notice exists. The audit therefore measures whether a notice exists. It does not measure how late the notice was.

## Stalls and quota stops

Stalls are waits of 15 minutes or more where the worker's dispatch was still "working" and the worker sent no ask, status, escalation, or `worker_done` from 5 minutes before the wait to its end. There are 16 stalls with 376 minutes, split among the coordinator (8, 191 minutes), background work (4, 117), and scheduled timers (4, 68) [M]. One of the 16 is the session that wrote this diagnosis, which waited 19 minutes on subagents without a status line. Quota stops are separate and larger. Gemini parked workers for 60, 124, and 108 minutes, and each resumed about 3 minutes after the reset [M].

*Longest 6 of the 16 stalls. Local times; the date is 11-25 unless the cell says 11-24. Pending is "none" in every row.*

| Project | Worktree | Session | Owner | Start local | Min | Items | PRs |
|---|---|---|---|---|---|---|---|
| link-log | fac-163-sleeping-pinned-tabs | 5123d07d | background_work | 01:30 | 45 | #9, #21 | link-log#34, #44 |
| account-entry-manager | grill-fac-209-arena | cae7e3cf | coordinator | 13:11 | 34 | #25 | account-entry-manager#31 |
| account-entry-manager | grill-fac-208-arena | d361a2e6 | coordinator | 10:28 | 33 | #24 | account-entry-manager#27 |
| link-log | fac-163-sleeping-pinned-tabs | 5123d07d | background_work | 11-24 23:35 | 29 | #9, #21 | link-log#34, #44 |
| link-log | fac-163-sleeping-pinned-tabs | 5123d07d | background_work | 11-24 22:27 | 27 | #9, #21 | link-log#34, #44 |
| account-entry-manager | grill-fac-208-arena | d361a2e6 | coordinator | 10:01 | 26 | #24 | account-entry-manager#27 |

The coordinator reacts fast when it is awake. A worker message reaches a coordinator turn in 0.0 minutes at the median and at the p90. The stalls come from workers that sent nothing, not from slow replies.

The basis is exact times with an estimated pickup (message time to the end of the coordinator's next wait, 0 when it was mid-turn). 59 `worker_done` messages, 17 asks, and 27 escalations all have a median and a p90 of 0.0 minutes. The worst cases are 0.1 minutes for `worker_done`, 0.0 for an ask, and 0.9 for an escalation [M].

There are seven quota stops. Claude stopped once and parked sessions for about 1 minute, and one session never resumed in the window. Gemini stopped three times and Codex three times. The last Codex stop had not ended when the window closed.

*Quota stops. Basis: reset time exact from the provider; resume = the session's next model call (Claude, Gemini) or the next Codex exec run with requests, account-wide (Codex); beyond reset = latest resume minus reset; parked = union over sessions of the span from rejection to resume. Sessions that never resumed in the window park nothing here. Times are local on 11-25.*

| Provider | Projects | First hit | Resets | Rejections | Sessions | Resumed | Never resumed | Latest resume | Beyond reset min | Parked min |
|---|---|---|---|---|---|---|---|---|---|---|
| claude | bot:orky, account-entry-manager | 00:03 | 01:50 | 4 | 3 | 2 | 1 | 00:04 | -106 | 1 |
| gemini | bot:orky, agent-ledger | 03:07 | 04:04 | 2 | 2 | 2 | 0 | 04:07 | 3.2 | 60 |
| codex | link-log, account-entry-manager | 03:26 | 07:56 | 5 | 4 | 4 | 0 | 07:57 | 1.4 | 270 |
| gemini | agent-ledger | 07:03 | 09:04 | 1 | 1 | 1 | 0 | 09:07 | 2.9 | 124 |
| codex | account-entry-manager, link-log, agent-ledger | 10:13 | 12:57 | 13 | 13 | 13 | 0 | 12:58 | 0.5 | 164 |
| gemini | bot:orky, agent-ledger | 12:20 | 14:04 | 5 | 2 | 2 | 0 | 14:07 | 3.0 | 108 |
| codex | account-entry-manager, other | 13:11 | 17:58 | 13 | 12 | 0 | 12 | - | - | 0 |

## Pull requests

The owner part is 2,645 of 5,071 PR-minutes (52%) across the 53 PRs created in the window. PR-minutes are lead minutes summed over PRs, so parallel PRs count the same clock time more than once. 798 of the owner PR-minutes sit on agent-ledger, 631 of them on agent-ledger#4, a retro PR that was still open and ready at the end [M]. Agent activity is 891 PR-minutes (18%), CodeRabbit is 379 (7%), and idle plus fix-idle gaps are 820 (16%) [M]. The 8 retro PRs hold 1,195 of the owner PR-minutes, 678 of them on agent-ledger. The two slowest PRs are retro PRs that waited on the owner (agent-ledger#4 and link-log#45). account-entry-manager#18 is the small-change case, with 20 lines, 5 rounds, and 396 minutes of lead.

*PR lead time by project and kind (created in window; open PRs run to 11-25 17:47Z). Cells: median / sum minutes. Basis: exact intervals, partitioned by precedence agent_active > gpt_run > ci > coderabbit > owner > quota > fix_idle > idle (each minute counted once); agent_active = model and tool slices of linked non-Codex sessions; gpt_run = linked Codex runs; owner = ready to merge plus linked item Needs-you; fix_idle = CodeRabbit result to next push with no agent active. "Raw CR" = push to CodeRabbit result summed over rounds before the partition. Flow eff. = agent_active / lead. The last row is the sum of each column's cells.*

| Project | Kind | PRs | Merged | Lead med | Lead p90 | Lead sum | agent_active | gpt_run | ci | coderabbit | owner | quota | fix_idle | idle | Raw CR med | Flow eff. |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| account-entry-manager | impl | 22 | 19 | 72 | 249 | 2,220 | 25 / 617 | 0 / 19 | 0 / 0 | 2 / 120 | 16 / 777 | 0 / 167 | 0 / 107 | 14 / 412 | 4 | 28% |
| account-entry-manager | arena_docs | 7 | 7 | 35 | 106 | 356 | 3 / 33 | 0 / 11 | 0 / 0 | 3 / 18 | 3 / 64 | 0 / 111 | 0 / 8 | 10 / 110 | 4 | 9% |
| account-entry-manager | retro | 2 | 2 | 48 | 78 | 97 | 9 / 17 | 0 / 0 | 0 / 0 | 2 / 3 | 38 / 76 | 0 / 0 | 0 / 0 | 0 / 1 | 7 | 18% |
| agent-ledger | impl | 9 | 8 | 43 | 75 | 443 | 18 / 139 | 0 / 0 | 0 / 0 | 15 / 140 | 2 / 120 | 0 / 3 | 1 / 33 | 0 / 9 | 22 | 31% |
| agent-ledger | retro | 2 | 1 | 377 | 639 | 755 | 3 / 7 | 0 / 0 | 0 / 0 | 5 / 9 | 339 / 678 | 0 / 0 | 30 / 60 | 0 / 0 | 7 | 1% |
| link-log | impl | 5 | 3 | 40 | 305 | 609 | 10 / 69 | 0 / 0 | 1 / 5 | 9 / 56 | 9 / 457 | 0 / 0 | 0 / 22 | 0 / 0 | 16 | 11% |
| link-log | arena_docs | 2 | 1 | 26 | 28 | 53 | 2 / 5 | 0 / 0 | 1 / 2 | 5 / 9 | 16 / 32 | 0 / 0 | 0 / 0 | 2 / 4 | 8 | 9% |
| link-log | retro | 4 | 4 | 51 | 321 | 538 | 0 / 4 | 0 / 7 | 2 / 8 | 7 / 24 | 28 / 441 | 0 / 0 | 9 / 53 | 0 / 1 | 9 | 1% |
| all (sum of cells) | | 53 | 45 | | | 5,071 | 891 | 37 | 15 | 379 | 2,645 | 281 | 283 | 537 | | |

The cell sums add to 5,068 against 5,071 because of rounding.

*10 slowest PRs. Minutes; basis as above.*

| PR | Kind | State | Lead | Active | GPT | CI | CR | Owner | Quota | Fix idle | Idle | Raw CR | Rounds | Lines | Sessions |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| agent-ledger#4 | retro | open | 705 | 5 | 0 | 0 | 8 | 631 | 0 | 60 | 0 | 10 | 1 | 576 | 5 |
| link-log#45 | retro | merged | 429 | 0 | 0 | 1 | 7 | 386 | 0 | 34 | 1 | 8 | 1 | 45 | 0 |
| link-log#46 | impl | merged | 408 | 10 | 0 | 1 | 12 | 381 | 0 | 4 | 0 | 16 | 2 | 420 | 17 |
| account-entry-manager#18 | impl | merged | 396 | 62 | 8 | 0 | 14 | 249 | 0 | 0 | 63 | 19 | 5 | 20 | 11 |
| account-entry-manager#25 | impl | open | 266 | 63 | 4 | 0 | 20 | 51 | 96 | 27 | 5 | 24 | 3 | 1,019 | 22 |
| account-entry-manager#26 | impl | open | 263 | 60 | 4 | 0 | 0 | 51 | 72 | 0 | 77 | 0 | - | 310 | 21 |
| account-entry-manager#27 | arena_docs | merged | 192 | 12 | 11 | 0 | 3 | 7 | 111 | 5 | 42 | 4 | 1 | 1,061 | 22 |
| link-log#41 | impl | merged | 151 | 34 | 0 | 4 | 29 | 67 | 0 | 18 | 0 | 34 | 6 | 1,033 | 1 |
| agent-ledger#10 | impl | merged | 145 | 19 | 0 | 0 | 17 | 108 | 0 | 1 | 0 | 24 | 2 | 3,579 | 1 |
| account-entry-manager#17 | impl | merged | 120 | 50 | 0 | 0 | 2 | 18 | 0 | 20 | 29 | 9 | 1 | 235 | 8 |

Item lead time covers the Orky items. The 6 items with a lead of 400 minutes or more are listed here, out of 24 Orky items. Item #5 belongs to the Email digest bot and has sat in Needs you for 1,056 minutes, which is more than 17 hours.

*Item lead time (Orca items touched in window). Minutes clipped to the window; lead = created (or window start) to last move to done (or window end). USD and tokens: Claude sessions linked through dispatches, split evenly when a session serves several items (allocated); Codex runs inherit their launcher's items (tokens only).*

| Item | Project | Done | Lead | Planned | In progress | Waiting | Needs you | Dispatches | PRs | Requests | Tokens M | USD |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| #9 | link-log | yes | 734 | 0 | 241 | 0 | 492 | 4 | 0 | 576 | 102.3 | 33 |
| #10 | account-entry-manager | no | 1,028 | 0 | 140 | 725 | 163 | 3 | 6 | 513 | 82.8 | 30 |
| #16 | account-entry-manager | no | 941 | 941 | 0 | 0 | 0 | 0 | 0 | 0 | 0.0 | 0 |
| #18 | agent-ledger | no | 919 | 2 | 582 | 296 | 39 | 12 | 10 | 1,135 | 267.8 | 30 |
| #19 | account-entry-manager | yes | 504 | 0 | 63 | 83 | 358 | 1 | 5 | 483 | 86.1 | 25 |
| #23 | account-entry-manager | no | 294 | 0 | 219 | 38 | 37 | 1 | 5 | 701 | 114.9 | 28 |

## Project comparison

A finished item takes 119 minutes at the median on account-entry-manager against 48 on link-log [M]. A single implementation PR is not slower there, with 71 minutes of lead against 151 on link-log [M]. Per changed line the median of per-PR ratios is 65 minutes of lead and 21.5 minutes of agent activity per 100 lines on account-entry-manager, against 15 and 3.3 on link-log [M]. link-log has only 3 merged implementation PRs, so these ratios are soft. agent-ledger shows the smallest ratios (1 minute per 100 lines), because its PRs are large (3,929 lines at the median) and Gemini workers finish them in 18 active minutes [M]. link-log spends most of its PR lead time on the owner (67 of 151 minutes).

*Project comparison, merged PRs created in window (medians per PR) and done items. Basis: lead and parts exact and partitioned as in the PR table; requests and USD allocated (a session linked to n PRs gives 1/n to each); per-100-lines columns are medians of per-PR ratios (lines = additions + deletions). The gpt column (all zero) is left out.*

| Project | Unit | n | Lines | Lead min | Active | CI | CR | Owner | Idle + fix idle | Rounds | Requests | USD | Lead per 100 lines | Active per 100 lines | USD per 100 lines |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| account-entry-manager | impl | 19 | 75 | 71 | 25 | 0 | 2 | 13 | 14 | 0.0 | 95 | 5.0 | 65 | 21.5 | 3.83 |
| account-entry-manager | arena_docs | 7 | 304 | 35 | 3 | 0 | 3 | 3 | 10 | 0.0 | 287 | 19.5 | 8 | 1.1 | 5.12 |
| account-entry-manager | retro | 2 | 13 | 48 | 9 | 0 | 2 | 38 | 0 | 1.0 | 83 | 5.2 | 357 | 63.0 | 42.67 |
| account-entry-manager | items done | 8 | - | 119 | - | - | - | 7 | - | - | 365 | 23.7 | - | - | - |
| agent-ledger | impl | 8 | 3,929 | 44 | 18 | 0 | 16 | 2 | 4 | 2.0 | 81 | 0.0 | 1 | 0.4 | 0.00 |
| agent-ledger | retro | 1 | 44 | 50 | 2 | 0 | 1 | 47 | 0 | 0.0 | 18 | 0.0 | 114 | 4.7 | 0.00 |
| link-log | impl | 3 | 420 | 151 | 10 | 1 | 12 | 67 | 4 | 2.0 | 350 | 19.3 | 15 | 3.3 | 3.38 |
| link-log | arena_docs | 1 | 292 | 24 | 5 | 1 | 3 | 11 | 4 | 1.0 | 45 | 2.4 | 8 | 1.7 | 0.83 |
| link-log | retro | 4 | 50 | 51 | 0 | 2 | 7 | 28 | 9 | 2.0 | 5 | 0.0 | 131 | 0.0 | 0.00 |
| link-log | items done | 7 | - | 48 | - | - | - | 18 | - | - | 310 | 14.2 | - | - | - |

## CodeRabbit and CI

CodeRabbit answers a push in 4.6 minutes at the median and 9.4 at the p90, with no rate-limit notice [M]. About two of every three pushes get a result of their own. The others are superseded by the next push or paused [M]. It is 379 of 5,071 PR-minutes (7%) after overlaps are removed, or 553 (11%) as a raw sum over pushes [M]. The share is large only on agent-ledger implementation PRs, where it is 140 of 443 minutes (32%) over 2 rounds at the median. CI is not a bottleneck. A CI run takes about 12 seconds at the median, and CI waits total 9 minutes [M].

The collector found about 15 skip or pause notices, a count that is not clipped to the window end. 9 of 28 merged account-entry-manager PRs had no CodeRabbit result on the final head. 5 of them were "review paused", 1 was "no files to review", and 3 merged before the review finished [M]. account-entry-manager has no CI, so "checks green" on that repo means only that CodeRabbit finished [M].

*CodeRabbit share of PR lead time by project and kind. Basis: derived from the PR lead time table (CR sum / lead sum). "Raw CR median" is the push to result time summed over rounds, per PR.*

| Project | Kind | Lead sum min | CR sum min | CR share | Raw CR median min |
|---|---|---|---|---|---|
| account-entry-manager | impl | 2,220 | 120 | 5.4% | 4 |
| account-entry-manager | arena_docs | 356 | 18 | 5.1% | 4 |
| account-entry-manager | retro | 97 | 3 | 3.1% | 7 |
| agent-ledger | impl | 443 | 140 | 32% | 22 |
| agent-ledger | retro | 755 | 9 | 1.2% | 7 |
| link-log | impl | 609 | 56 | 9.2% | 16 |
| link-log | arena_docs | 53 | 9 | 17% | 8 |
| link-log | retro | 538 | 24 | 4.5% | 9 |

The PR table shows CI as 15 minutes of lead time in all (5 on link-log implementation, 2 on link-log arena docs, 8 on link-log retro), and none on the other projects. The wait owner table has no agent-ledger CI or CodeRabbit row, so the 140 CodeRabbit minutes on agent-ledger implementation PRs come from the PR timeline and not from session waits. The same PRs also show 33 fix-idle minutes.

## Standardization

Worker specs vary a lot and carry few of the required clauses. Median conformance of implementation workers is 44% (4 of 9 clauses) in account-entry-manager and link-log, 33% in agent-ledger, and 28% in the bots [M, regex]. Only 1 of 29 specs asks for a status line before a wait (`status_before_wait`, 3.4%). Coefficient of variation on requests is 0.70 for Claude workers and 0.37 for Gemini workers, whose specs are long and uniform. To print the 40-row per-worker table (3a), run `node scripts/process/report-sessions.ts --summary`.

*3b. Dispersion by project. Cells are median / p90 / coefficient of variation (stdev / mean, population). Basis: exact over the rows of 3a; small groups make p90 and CV unstable.*

| Project | n | Spec chars | Active min | Requests | USD (priced only) | Messages sent | Subagent threads |
|---|---|---|---|---|---|---|---|
| account-entry-manager | 12 | 1,898 / 2,445 / 0.32 | 37 / 127 / 0.90 | 288 / 415 / 0.42 | $19 / $30 / 0.43 | 2 / 4 / 1.23 | 3 / 7 / 0.59 |
| agent-ledger | 13 | 6,581 / 7,432 / 0.39 | 34 / 41 / 0.38 | 77 / 308 / 1.10 | $30 / $30 / 0.00 | 1 / 3 / 0.79 | 0 / 6 / 2.40 |
| link-log | 13 | 1,850 / 2,314 / 0.32 | 16 / 71 / 0.96 | 57 / 461 / 1.00 | $2.41 / $30 / 1.13 | 1 / 3 / 0.53 | 0 / 4 / 1.45 |
| bots | 2 | 1,760 / 2,309 / 0.39 | 19 / 20 / 0.03 | 111 / 168 / 0.64 | $9.04 / $13 / 0.60 | 1 / 1 / 0.00 | 1 / 2 / 1.00 |

*3d. Feature matrix: share of worker specs carrying each feature, by project. Basis: estimated (regex on the spec text; absence may mean the regex missed a paraphrase). Denominators are workers with spec text: account-entry-manager 12, agent-ledger 2, link-log 13, bots 2, ALL 29. Required features first (marked with an asterisk). The empty "other" column is left out.*

| Feature | account-entry-manager | agent-ledger | link-log | bots | ALL |
|---|---|---|---|---|---|
| poteto_mode * | 25% | 100% | 23% | 50% | 31% |
| one_pr_per_ticket * | 42% | 0% | 23% | 0% | 28% |
| no_merge * | 33% | 0% | 77% | 0% | 48% |
| babysit * | 25% | 50% | 62% | 50% | 45% |
| coderabbit * | 42% | 50% | 85% | 50% | 62% |
| coderabbit_cap * | 0% | 0% | 23% | 0% | 10% |
| gpt_review * | 33% | 0% | 15% | 0% | 21% |
| status_before_wait * | 0% | 0% | 7.7% | 0% | 3.4% |
| linear_ticket * | 100% | 0% | 85% | 100% | 86% |
| model_named | 67% | 100% | 15% | 50% | 45% |
| subagent_rules | 8.3% | 100% | 23% | 0% | 21% |

*3e. Conformance to the 9 required features, implementation workers with spec text, by project. Basis: estimated (same regex caveat).*

| Project | n | Min | Median | Mean | Max | Under 50% |
|---|---|---|---|---|---|---|
| account-entry-manager | 6 | 11% | 44% | 43% | 67% | 4 |
| agent-ledger | 1 | 33% | 33% | 33% | 33% | 1 |
| link-log | 5 | 11% | 44% | 56% | 100% | 3 |
| bots | 2 | 22% | 28% | 28% | 33% | 2 |

*3f. Outliers: workers beyond their project's p90 on requests, USD, or active minutes (projects with at least 5 workers), or conformance under 50%. Basis: exact thresholds over small groups; with n near 5 to 12 the p90 sits just under the maximum, so the largest worker per metric is always flagged. Only the six workers with a requests or USD flag are listed. 10 more workers are flagged for active minutes or for conformance under 50%.*

| Session | Project | Worktree | Class | Requests | USD | Active min | Flags |
|---|---|---|---|---|---|---|---|
| 5123d07d | link-log | fac-163-sleeping-pinned-tabs | implementation | 550 | $39 | 77 | requests, usd, activeMin, conformance<50% |
| 890817f8 | link-log | fac-46-bulk-delete | implementation | 505 | $34 | 78 | requests, usd, activeMin, conformance<50% |
| d361a2e6 | account-entry-manager | grill-fac-208-arena | arena | 528 | $35 | 41 | requests, usd |
| cae7e3cf | account-entry-manager | grill-fac-209-arena | arena | 416 | $30 | 33 | requests, usd |
| 23c25fd0 | agent-ledger | arena-architecture | arena | 361 | $30 | 27 | requests, usd |
| e50903cd | agent-ledger | process-diagnosis | implementation | 485 | $30 | 33 | requests, conformance<50% |

## Degradation

Cost per request and prompt size rise with session length, but the data shows association and not cause. A longer session is also a different kind of task. Claude sessions of 100 to 199 main requests cost 1.54 times more per request in the last third than in the first, and prompts grow 2.32 times [M]. Six of 33 Claude sessions compacted. 32% of their dollars ($183 in all) and 37% of their requests came after the first compaction [M]. None of the 12 Gemini or 21 Codex sessions in the table compacted. Compaction happens in long sessions, so "after" also means "late in a big session".

*4b. By provider and session length (main-thread requests), sessions with at least 20. Basis: exact pooled medians; ratios are medians of per-session last-third / first-third values.*

| Provider | Main requests | Sessions | Median USD per request | Median prompt tok | Tool-error rate | USD per request, last / first | Prompt, last / first | Error-rate delta (last minus first) |
|---|---|---|---|---|---|---|---|---|
| claude | 20-49 | 9 | $0.0386 | 100.0k | 1.7% | 1.09x | 1.62x | 0.0 pts |
| claude | 50-99 | 9 | $0.0526 | 129.3k | 2.5% | 1.26x | 2.06x | 0.0 pts |
| claude | 100-199 | 6 | $0.0637 | 202.1k | 2.4% | 1.54x | 2.32x | -2.8 pts |
| claude | 200-399 | 7 | $0.0657 | 225.4k | 1.6% | 1.46x | 1.91x | -0.8 pts |
| claude | 400+ | 2 | $0.0589 | 205.4k | 1.4% | 1.36x | 1.46x | 1.0 pts |
| gemini | 50-99 | 8 | - | 319.1k | 0.1% | - | 1.69x | 0.0 pts |
| codex | 20-49 | 21 | - | 89.8k | 0.8% | - | 1.83x | 0.0 pts |

The tool-error rate does not rise. It falls or stays flat in every Claude bucket except 400+, which has 2 sessions.

The strongest-signal list scores 16 sessions with at least 100 main requests. The top five are one Orky chat and four implementation workers, and four of the five reached about 390k prompt tokens. The Orky chat 85089bb9 tops the list with 5 cache breaks and $9.73 of waste.

*4c. Five strongest degradation signals among 16 sessions with at least 100 main-thread requests. Basis: estimated; score = sum of percentile ranks (0 to 1 each) over USD per request last/first; USD per Mtok prompt last/first; tool-error rate last minus first; gap between requests last/first; compactions; cache-break waste USD; quota_rejected + api_error. Missing signals score 0. The gap and error columns are left out (gaps are 0.1 to 0.2 minutes and no top-5 session has a quota or API error).*

| Session | Score | Project | Worktree | Class | Main req | Compact | Max prompt | Breaks / waste | Tool-error rate, first to last third | Median USD per request, first to last | USD per Mtok prompt, first to last | Median prompt, first to last |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 85089bb9 | 4.59 | bots | - | orchestrator | 435 | 1 | 391.3k | 5 / $9.73 | 0% to 2.5% | $0.041 to $0.054 | $0.31 to $0.46 | 132.7k to 176.3k |
| 5123d07d | 4.38 | link-log | fac-163-sleeping-pinned-tabs | implementation | 510 | 1 | 392.0k | 2 / $2.69 | 2.4% to 1.9% | $0.052 to $0.073 | $0.32 to $0.28 | 171.7k to 272.7k |
| 2c784388 | 4.37 | account-entry-manager | g2-impl | implementation | 384 | 1 | 390.4k | 1 / $0.36 | 1.5% to 3.0% | $0.062 to $0.070 | $0.35 to $0.31 | 197.2k to 244.4k |
| 94b40c93 | 4.32 | account-entry-manager | installments-followups | implementation | 258 | 1 | 391.4k | 1 / $0.24 | 3.2% to 2.3% | $0.045 to $0.077 | $0.39 to $0.29 | 133.7k to 319.7k |
| 80057fa3 | 4.27 | link-log | fac-266-extension-version | implementation | 188 | 0 | 323.1k | 1 / $1.71 | 3.1% to 3.4% | $0.045 to $0.078 | $0.44 to $0.38 | 115.3k to 281.9k |

*4d. Retries. A failed Bash call counts as repeated when a call with the same `program sub` key starts on the same thread within 2 minutes of its end. Basis: estimated; the key is the program and up to two subcommand words, so a different `cat` after a failed `cat` counts. The right-hand columns keep only keys with a subcommand (gh, git, orca, codex, npm, bun, pnpm). Top repeated keys among those are `gh api` (4), `orca linear search`, `git show`, `bun run`, `git log`, and `git fetch` (1 each). The `other` project has no Bash calls and is left out.*

| Project | Bash calls | Failed | Failed then repeated | Repeat calls | Keyed calls | Keyed failed | Keyed failed then repeated | Keyed repeat calls |
|---|---|---|---|---|---|---|---|---|
| account-entry-manager | 3,297 | 83 | 44 (53%) | 107 | 696 | 16 | 6 (38%) | 8 |
| agent-ledger | 777 | 22 | 13 (59%) | 30 | 39 | 2 | 0 (0%) | 0 |
| link-log | 2,014 | 53 | 23 (43%) | 44 | 477 | 9 | 1 (11%) | 1 |
| bots | 847 | 35 | 23 (66%) | 42 | 134 | 4 | 0 (0%) | 0 |

## Cache

The cache works. Cache reads are 98% of Claude prompt tokens (7,890 requests), 94% for Codex, and 96% for Gemini [M]. The cost is in writes. Cache writes are 23% to 43% of the dollars in each project and thread kind, and the highest shares are agent-ledger main (43%) and bots main (42%) [M]. Cache breaks waste $34 in all, about 6% of Claude spend, and `ttl_expiry` is $32 of that across 24 breaks. 11 of the 24 expiry breaks are in bot chats.

*5a. Claude prompt cache by project and thread kind. Basis: requests, prompt tokens, read share exact; write tokens exact for threads wholly in range, allocated otherwise; cache-write USD estimated (tokens times list price of the write tier, no large-prompt band).*

| Project | Kind | Requests | Prompt tok | Cache-read share | Write tok | Write USD | Total USD | Write USD / total |
|---|---|---|---|---|---|---|---|---|
| account-entry-manager | main | 2,142 | 440.5M | 99% | 4.1M | $33 | $146 | 23% |
| account-entry-manager | subagent | 1,464 | 187.6M | 96% | 6.7M | $32 | $92 | 35% |
| agent-ledger | main | 105 | 18.6M | 97% | 553.9k | $6.53 | $15 | 43% |
| agent-ledger | subagent | 741 | 98.9M | 97% | 3.4M | $14 | $45 | 30% |
| link-log | main | 1,773 | 336.2M | 99% | 4.0M | $31 | $116 | 26% |
| link-log | subagent | 482 | 50.0M | 95% | 2.3M | $10 | $25 | 41% |
| bots | main | 1,028 | 192.1M | 98% | 4.6M | $33 | $80 | 42% |
| bots | subagent | 155 | 17.8M | 96% | 634.2k | $4.29 | $12 | 35% |

*5c. Cache breaks by cause. Basis: exact counts; waste USD as computed by the collector (estimated: the extra write cost versus a read).*

| Cause | Main | Main waste | Subagent | Subagent waste | account-entry-manager | agent-ledger | link-log | bots |
|---|---|---|---|---|---|---|---|---|
| compaction | 6 | $1.70 | 0 | $0.00 | 3 | 0 | 2 | 1 |
| model_switch | 2 | $0.86 | 0 | $0.00 | 0 | 0 | 0 | 2 |
| prefix_mutation | 1 | $0.11 | 0 | $0.00 | 0 | 0 | 0 | 1 |
| ttl_expiry | 17 | $27 | 7 | $4.49 | 10 | 0 | 3 | 11 |

The `ttl_expiry` finding is the gap. 13 of the 24 breaks and $22 of the $32 waste come after a gap of 1 to 2 hours. A gap of 1 to 2 hours outlasts both the 5-minute and the 1-hour cache lifetime. The session sat idle, then a prompt arrived, and the whole prefix was written again [I].

*5d. ttl_expiry gaps (24 breaks, $32 waste). Basis: exact counts.*

| Gap | Breaks | Waste |
|---|---|---|
| 5-10 min | 4 | $2.62 |
| 10-30 min | 3 | $1.88 |
| 30-60 min | 0 | $0.00 |
| 1-2 h | 13 | $22 |
| 2-6 h | 2 | $2.84 |
| >6 h | 2 | $2.18 |

In all 17 main-thread breaks the main thread was waiting, not working. A system wake, a dispatch, an Orca message, or a task notification ended each wait. The largest group is 4 breaks after a system wake that followed an unclassified `Bash` call, with a median gap of 2.3 hours and $7.60 of waste [I].

*5e. What the main thread was doing during each ttl_expiry gap (the 5 main-thread labels of largest waste; 17 main breaks and $27 in all). Basis: estimated; the non-model slice with the largest overlap of the gap. A wait is named by the wake source that ended it plus the tool call that started it.*

| Thread kind | Main thread activity | Breaks | Waste | Median gap |
|---|---|---|---|---|
| main | wait ended by system, after Bash:other | 4 | $7.60 | 2.3h |
| main | wait ended by dispatch, after Bash:orca | 2 | $4.70 | 67.7m |
| main | wait ended by system | 3 | $4.38 | 71.3m |
| main | wait ended by system, after Bash:gh | 1 | $2.44 | 71.9m |
| main | wait ended by orca_message | 1 | $1.92 | 114.2m |

Subagent cold start. 88 subagent threads started in range with 3.3M first-request prompt tokens. Priced as a cache write that is $13.76, or 7.9% of their $175. That is an upper bound. 14% of those first-request tokens were already cache reads (shared prefix), and the first requests actually cost $12.58 (7.2%), output included [I].

## Subagents and model split

All 88 subagent threads are `general-purpose` and cost $175 in total. The median thread makes 27 requests and costs $1.24, and 8% make 3 requests or fewer [M]. Opus and Fable threads are 75% of subagent dollars. The parent asked for opus on 33 threads, sonnet on 32, fable on 9, haiku on 8, and named no model on 6. The orchestrator class (Orky chats) costs $74 in all, $71 in main threads and $3.36 in subagents (table 6f), which is 14% of Claude spend.

*6b. By the model the thread actually ran on. Basis: exact thread counts, USD, requests; compression estimated (result tokens = result chars / 4; context tokens = the thread's max prompt tokens). 88 threads matched to their parent Agent call (latest same-type call at or before the thread start; estimated). The p90 and first-prompt columns are left out.*

| Model | Threads | Req median | USD median | USD total | At most 3 req | Under 10 req | Result chars median | Context tok per result tok | USD per 1k result chars |
|---|---|---|---|---|---|---|---|---|---|
| claude-opus-5-5 | 39 | 25.0 | $1.62 | $75 | 2.6% | 23% | 1,098 | 572 | $2.11 |
| claude-fable-5-2 | 9 | 43.0 | $5.81 | $57 | 0% | 0% | 1,108 | 774 | $5.78 |
| claude-sonnet-5-5 | 32 | 29.5 | $0.91 | $43 | 0% | 9.4% | 1,098 | 566 | $1.22 |
| claude-haiku-5-5 | 8 | 2.5 | $0.01 | $0.25 | 75% | 75% | 349 | 413 | $0.05 |

Short threads are rare. No agent type meets the oversized-model rule (a subagent type on Opus or Fable with more than 80% of its threads under 10 requests). The 9 strong-model short threads cost $5.20 as recorded and $2.60 at Sonnet prices [I]. Compression is poor. A subagent reads about 584 context tokens for each token it returns, at $2.05 per 1k result characters.

Parallelism. 20 sessions used subagents. The peak number of concurrent subagents per session has a median of 2.0, a p90 of 3.0, and a maximum of 6. While any subagent ran, the time-weighted median was 2 running, and 62% of subagent time had 2 or more running.

*6e. Main versus subagent USD by project (Claude only). Basis: exact. Subagent = every non-main thread.*

| Project | Main USD | Subagent USD | Subagent share |
|---|---|---|---|
| account-entry-manager | $146 | $92 | 39% |
| agent-ledger | $15 | $45 | 75% |
| link-log | $116 | $25 | 18% |
| bots | $80 | $12 | 13% |

*6f. Main versus subagent USD by session class (Claude only). Basis: exact; class from the worktree pattern lookup, orchestrator = bot chat. The plain, research, and retro classes (4 sessions, $6 of main USD, no subagent USD) are left out.*

| Class | Sessions | With no subagent | Median subagent threads | Main USD | Subagent USD | Subagent share |
|---|---|---|---|---|---|---|
| arena | 8 | 0 | 3.5 | $54 | $112 | 67% |
| conflict | 4 | 4 | 0.0 | $16 | $0 | 0% |
| implementation | 14 | 3 | 2.5 | $209 | $60 | 22% |
| orchestrator | 22 | 21 | 0.0 | $71 | $3.36 | 4.5% |

The what-if reprices every subagent thread of a family at the next cheaper model, with the same tokens and the same cache behavior. The result is an upper bound on saving. A weaker model may need more turns or fail the task, and the cache prefix differs per model [I].

*6g. What-if: every subagent thread of a family repriced at the next cheaper model (fable to opus, opus to sonnet). Basis: estimated upper bound on saving.*

| From | To | Threads | Recorded USD | Repriced USD | Saving |
|---|---|---|---|---|---|
| fable | opus-5-5 | 9 | $57 | $35 | $23 |
| opus | sonnet-5-5 | 39 | $75 | $37 | $37 |

The report's observations are these. 75% of subagent USD is spent on Opus or Fable threads. No agent type meets the oversized-model rule, and all strong-model short threads still cost $5.20 ($2.60 at Sonnet prices). 8.0% of subagent threads make 3 requests or fewer. Only one Claude worker with at least 100 requests ran everything in the main thread, d92fe5a9 (link-log, pr-33-conflicts), with 194 requests and $11.

## Concurrency

The window had a median of 3 active sessions per 5-minute bucket and a p90 of 9. The maximum is 24, reached at 13:00 when 26 Codex sessions for account-entry-manager overlapped [M]. The load average passed 100 while agents ran, which inflates tool durations. The five busiest half-hours follow.

Basis for the counts. Sessions of all providers in a model or tool slice per 5-minute bucket, exact on slices, with a long blocking tool such as a sleep counted as active, which over-states load. Of 214 buckets, 187 are non-empty. Counting main-thread slices, the median is 3.0, the p90 is 9.0, and the maximum is 24. Among non-empty buckets the median is 4.0 and the p90 is 9.4. Counting subagent requests too changes only the non-empty p90, to 10.0.

*7b. Five busiest half-hours by mean active sessions (local time, 11-25). Basis: exact; distinct sessions per project and per provider in the half-hour (each group of columns sums to the distinct count). The empty "other" project column is left out.*

| Half-hour start | Mean active | Peak 5-min | Distinct sessions | account-entry-manager | agent-ledger | link-log | bots | claude | gemini | codex |
|---|---|---|---|---|---|---|---|---|---|---|
| 13:00 | 11.0 | 24 | 31 | 30 | 0 | 0 | 1 | 5 | 0 | 26 |
| 14:00 | 9.3 | 12 | 16 | 4 | 3 | 5 | 4 | 13 | 3 | 0 |
| 02:30 | 9.0 | 17 | 22 | 4 | 6 | 8 | 4 | 6 | 5 | 11 |
| 03:00 | 8.5 | 20 | 28 | 1 | 6 | 14 | 7 | 8 | 4 | 16 |
| 10:00 | 8.2 | 14 | 25 | 15 | 2 | 5 | 3 | 5 | 3 | 17 |

## What this diagnosis cannot see

- The data covers one day, the first day of the Orky workflow. A different day can look different, and the p90 and CV values rest on small groups.
- Dollars exist for Claude only. GPT and Gemini have no price in `src/prices`, so their cost appears as tokens and plan-window percentage. Dollars are API-equivalent list price and are not a bill.
- PR lead time starts at PR creation. Work before the PR (the ticket, the arena, the first commits on a branch) is outside it.
- A session linked to several PRs counts as active for each of them, so per-PR active minutes can overlap. PR-minutes add up lead time, so parallel PRs, and PRs merged together, count the same clock time more than once. Requests and dollars are split evenly across a session's PRs.
- Tool time is inflated by machine load, because the load average passed 100 while agents ran. Gemini tool spans are approximated from the gaps between steps, because Antigravity records no tool duration.
- A wake cause is matched to the nearest Orca event within 3 minutes. A wake with no event nearby falls to a fallback rule and an `unknown` owner.
- Spec clauses come from regexes on the spec text. A paraphrase counts as missing, so the feature shares may under-count. Gemini workers have no spec text, so their features are blank.
- The PR to item link is incomplete. 9 of 53 PRs have no linked item, and item #18 holds 10 PRs, so a notice cannot always be tied to its PR. This is why the notification audit over-counts silent waits.
- Skills that agents load as files (`poteto-mode`, the `principle-*` skills) get no cost attribution.
- Silent owner waits may be overstated. The audit sees Orca Needs-you only, not GitHub emails or chat replies. Who clicked merge is always the owner's GitHub account, so a merge by the bot on his behalf looks the same as one by him.
- Time after a session's last record is not counted.
- Some numbers in the top 10 come from one-off queries over the collected files during the review, and no report prints them yet. They are the four-way split of the owner part of PR lead time, the 9 of 53 PRs with no linked item, the 190 dollars of Opus implementation main threads and the 95 dollar saving, the arena subagent split by model, the raw CodeRabbit sum of 553 minutes, and the 400 to 530 minutes with no GPT. Plan P13 moves them into the report.
- The session that produced this diagnosis (`e50903cd`, about 30 dollars when the data was collected) is inside the agent-ledger numbers.
- `ToolCall.program` is the first program of a shell pipeline, so only 17 of 57 `codex exec` launches show as `codex`. The join still links 55 of 57 runs to their launcher. `sleepSec` adds `sleep` and `timeout` values together. A Codex quota rejection carries no reset time, so GPT reset times come from CodexBar samples.

## How to rerun

Run `npm ci` once in a fresh worktree. Then run the whole pipeline with one command.

```sh
npm ci
node scripts/process/run.ts --since 2026-11-24T21:00:00-03:00 --until 2026-11-25T14:47:00-03:00
```

`run.ts` runs the five collectors (`collect-claude.ts`, `collect-codex.ts`, `collect-gemini.ts`, `collect-orca.ts`, `collect-github.ts`) with `--since 14d`, so that sessions resumed inside the window keep their history. Pass `--collect-since <value>` to change that look-back. Collection starts at the earlier of the report start and the look-back, so a `--since` older than the look-back widens the collection and takes longer. Then it prints the flow report and the session report. `--since` and `--until` apply to both. (The plan-window summary from `collect-windows.ts`, which read CodexBar, was removed on 2026-12-09.) `--since` accepts an ISO date, `7d`, `36h`, `2w`, or `all`. Without `--until`, `run.ts` ends both reports at the time its collection finished. With `--no-collect`, or when a report runs alone, each report ends at the time its data was collected. Add `--no-collect` to reprint the reports from the collected data.

Each collector and each report also runs alone. Add `--summary` to print its tables. The last command in the next block prints one session's cost by model, so use the 8-character prefix of the session id.

```sh
node scripts/process/collect-claude.ts --since 14d --summary
node scripts/process/report-flow.ts --summary --since 2026-11-24T21:00:00-03:00
node scripts/process/report-sessions.ts --summary
node scripts/process/report-sessions.ts --session <id-prefix>
```

A later rerun for the same window prints numbers close to the ones above, which were collected at the window end, and not always the same ones. The collected data keeps changing after the window (PRs get new pushes, live sessions finish their last request), and the review of this PR fixed several edge cases in the scripts. A rerun 90 minutes after the window end, with the reviewed scripts, gave 5,063 PR-minutes with 2,630 for the owner part (5,071 and 2,645 here), 35 silent of 93 owner-wait episodes (38 of 96 here), and 9,922 requests (9,926 here). Dollars, the wait-owner table, quota stops, stalls, and item medians did not move. No finding changes with these differences.

The scripts write JSON files to `~/.agent-ledger/process/`. Set `AGENT_LEDGER_PROCESS_HOME` to use another folder. The files hold local paths, ids, and times, so do not commit them and do not copy them into the repo. `npm test` runs the rule-table tests in `test/process-phases.test.ts`.
