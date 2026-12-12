# agent-ledger

> Exact domain terms. Architecture and metric definitions are in [docs/architecture/001-design.md](docs/architecture/001-design.md).

agent-ledger measures what local coding-agent sessions spend in tokens, API-equivalent dollars, and plan-window percentage, and says what to change to spend less.

## Facts

**Thread**:
One transcript file that forms one linear prompt-cache chain: a Claude Code main file, a subagent file, or a Codex rollout.
_Avoid_: Context, conversation, session (a session groups several threads)

**Session**:
The group of threads that share one provider `sessionId`: a main thread and the subagent threads it spawned.
_Avoid_: Run, chat

**Request**:
One deduplicated model call, with its tokens by tier, model, time, and thread.
_Avoid_: Turn, message, call, API request

**Addition**:
One thing that entered a thread's context before a request: a tool result, user text, a skill body, a skill catalog, an injected attachment, a compaction summary, or the base prompt. Stored as a length and a name, never as content.
_Avoid_: Span, context item, chunk

**Catalog**:
One distinct skill listing, stored once by content hash with each entry's skill name and length.
_Avoid_: Skill list, manifest

**Evidence**:
A ranked link from a thread, starting at one request, to a unit of work such as a ticket, a PR, or an Orca item.
_Avoid_: Link, tag, attribution (attribution is the result of applying evidence)

**Dispatch**:
agent-ledger's journaled copy of one Orca dispatch row, with its worker and coordinator threads.
_Avoid_: Job, task (an Orca task is the work a dispatch carries out)

**Window sample**:
One reading of a plan window's used percentage at a time, from Codex `rate_limits`, the Claude statusline, Claude Code's cached usage (`cachedUsageUtilization` in `~/.claude.json`), or a quota rejection. It can also carry the rate limit id, the plan type, and the credits block of the reading.
_Avoid_: Quota snapshot, usage reading

**Window burndown**:
The remaining percentage of one open plan window from its start to its reset, with the pace that projects when it reaches 100%. Between two window samples the current reading is `estimated` from local API-equivalent cost times the window rate, or `held` when no rate is calibrated yet.
_Avoid_: Quota graph, usage chart

**Weekly projections**:
The weekly window projects at two paces from now: the last 24 hours and the window average since it opened. Each can run out before the reset or not. The status names the pace when only one runs out. The 5 h window keeps one projection, at its 60-minute pace.
_Avoid_: Forecast, ETA

**5 h window list**:
The 5 h windows inside the open weekly window. A 5 h window starts with the first use after the previous one expired, not on a fixed clock. It is `exact` when a window sample names its reset, and `estimated` when it starts at the first local use after the previous window ended. Time without use has no window. A window can reset early: when the next sampled window starts before its reset, it ends at that start, or at its own last reading if that comes later.
_Avoid_: Session, block

**Cap**:
`budget.cap` in `config.json`, `{ unit: "usd" | "tokens", amount, resetDay }`: what a capped plan allows in one period. A token cap counts every token kind (input, output, cache read, cache write). `budget.monthlyUsd` reads as `{ unit: "usd", resetDay: 1 }`, and `budget.cap` wins when both are set.
_Avoid_: Budget limit, spend limit, Monthly cap

**Period**:
The span a cap counts over: from the latest reset day to the next, in the local time zone. A reset day past the month's end is the month's last day. The Plan row of a capped subscription is its Period row.
_Avoid_: Billing month

**Journal**:
The append-only NDJSON files that hold facts with no other home, such as Orca dispatch rows, bot item events, and orchestration messages that Orca may prune. Item events and messages keep ids, kinds, statuses, times, and text lengths, never text.
_Avoid_: Log, history

**Cache database**:
The deletable SQLite file of facts derived from source files. A rebuild recreates it.
_Avoid_: Index, ledger database

**Tool span**:
One tool call with a start time and an end time, taken from the `tool_use` and `tool_result` records of a Thread. It is a time fact. The derived tool call of design section 4 has no clock.
_Avoid_: Tool call (no time), Addition (an Addition is what entered the context)

**Slice**:
A stretch of a Thread's wall-clock time in one state, `model`, `tool`, or `wait_input`. Slices do not overlap. `tool` wins over `model`, and `model` wins over `wait_input`. Slices are derived on read and never stored.
_Avoid_: Turn, step, Segment (a Segment is the run of Requests between two compactions)

**Wake source**:
The class of the record that started a turn after a wait: `human`, `dispatch`, `orca_message`, `task_notification`, `scheduled`, `system`, or `unknown`.
_Avoid_: Trigger, cause

**Repo**:
The git repository a session ran in, identified by the git common dir and its remote, or by the Orca `workspaces/<repo>/<worktree>` path when the worktree is gone. A Thread stores it as `repo_key`, and `repo_resolution` says which step matched: `git`, `orca-path`, or `none`. Replaces "workspace" in filters.
_Avoid_: Workspace, project, directory (a worktree is one checkout of a repo and does not split it)

**Others**:
Sessions outside any repo, such as general orchestrators. A Thread whose `repo_resolution` is `none`. The Repos screen calls the row "No repo"; the global repo filter keeps "Others".
_Avoid_: Unknown, uncategorized

**Folder**:
The working directory of a session's first request that has one, with the home directory written as `~`. A path only. Inside a repo the Repos screen shows it from the worktree or repo root; a session with none is "unknown folder".
_Avoid_: Directory, workspace

**Harness**:
The agent program that ran a session: Claude Code, Codex, Antigravity, opencode, OMP (oh-my-pi), or pi. A GPT model run inside Claude Code belongs to the Claude harness but does not spend the Claude subscription. `Thread.provider` names the harness.
_Avoid_: Provider (in screens and filters), tool, client

**Subscription**:
A plan found on this machine for one harness and one account. It has plan windows, a capped period, or pay per token.
_Avoid_: Account (an account is who owns the plan), license

**Effort**:
The reasoning level recorded on one Request: `low`, `medium`, `high`, `xhigh`, and for Codex also `max` and `ultra`, or `unknown` when the transcript has none. The raw value is stored as the harness wrote it.
_Avoid_: Reasoning level, thinking budget (thinking time is `thinking_ms`, a separate fact)

**Role**:
What a Thread was for: main agent, subagent, workflow, auto-review, or automation.
_Avoid_: Type (`agentType` is the subagent type the harness names), kind

**Cache break**:
A Request that wrote cache for a prefix it should have read, with its cause (TTL expiry, compaction, model change, prefix change, or unexplained) and the estimated dollars lost.
_Avoid_: Cache miss (a miss is a Request that read nothing), invalidation

**Context history**:
The prompt size of each Request of one Thread, in order, with the part that did not come from cache, and the Cache breaks, compactions, and model changes marked between them. It is derived on read from Requests and stores no content.
_Avoid_: Transcript, conversation log, context chart

**Drill-down**:
The detail of one Request or one tool call, opened from a Session.
_Avoid_: Detail page, inspector

## Tokens and money

**Prompt**:
The input-side tokens of one request: uncached, cache read, and cache write tokens together.
_Avoid_: Context size, input (input alone is ambiguous across providers)

**Uncached tokens**:
Input tokens that were neither read from nor written to the prompt cache.
_Avoid_: Input tokens (Codex counts cached tokens inside input)

**Write tier**:
The prompt-cache lifetime a cache write paid for: 5 minutes or 1 hour.
_Avoid_: TTL mode, cache type

**API-equivalent cost**:
What a request would cost at list prices from a price snapshot. Plans are usually a subscription, so it is a unit for comparison, not a bill.
_Avoid_: Spend, bill, actual cost

**Price snapshot**:
A dated JSON file of explicit dollars per million tokens for each model and each tier.
_Avoid_: Rate card, multipliers

**Basis**:
How a number was obtained: exact (read from data), allocated (a measured total split by a rule), or estimated (no measurement covers it).
_Avoid_: Confidence (confidence is a separate low flag on edge cases)

**Band pricing**:
The rule that prices each prompt token by its position: tokens inside the cache read pay the read price, the next written tokens pay the write tier, and the rest pay the uncached price.
_Avoid_: Pro-rata cost, blended cost

**Ledger closure**:
The share of input-side cost that band pricing assigns to an addition. It must stay above 99%.
_Avoid_: Coverage

**Chars per token ratio**:
The measured number of characters per token for one kind of addition and one model family, refit from the user's own data.
_Avoid_: chars/4, token estimate

## Waste

**Cache break**:
A request whose cache read falls short of the previous request's prompt by more than 2,000 tokens and 5%.
_Avoid_: Cache miss (a miss is any uncached token), cache bust

**Partial break**:
A cache break where the cache still read part of the prompt.
_Avoid_: Soft miss

**Rewrite**:
The tokens a cache break wrote again although they were cached before.
_Avoid_: Re-cache, waste tokens

**Break cause**:
The first matching reason for a cache break, in order: compaction, model switch, TTL expiry, prefix mutation, unexplained.
_Avoid_: Root cause, reason code

**Cold start**:
The cache write on a thread's first request. Not a break.
_Avoid_: Warmup

**Carry cost**:
What an addition costs across every later request in its segment that re-reads it.
_Avoid_: Holding cost, residency cost

**Amplification**:
Carried tokens divided by an addition's own tokens.
_Avoid_: Multiplier, inflation

**Segment**:
The run of requests in a thread between two compactions.
_Avoid_: Window (a window is a plan window)

**Unused Skill Context Tax**:
The band cost of a catalog entry in threads where that skill was listed and not invoked.
_Avoid_: Skill overhead, dead skill cost

**Dead weight**:
A skill listed in at least 20 threads in range and invoked in none.
_Avoid_: Unused skill (any single thread can leave a skill unused)

**Counterfactual**:
A recommendation's gross saving, the premium it would cost, and the net of the two.
_Avoid_: Savings estimate

## Work and orchestration

**Ref**:
The identifier of a unit of work that spend is attributed to: `ticket:<KEY>`, `pr:<id>`, or `item:<uid>`.
_Avoid_: Work item, WorkRef

**Unattributed**:
Spend with no evidence. Always shown as its own row.
_Avoid_: Other, unknown

**Coordination thread**:
A thread that a dispatch or run names as coordinator or creator, including bot chats.
_Avoid_: Orchestrator, manager

**Worker thread**:
A thread that a dispatch names as the worker that carries out a task.
_Avoid_: Agent, executor

**Orchestration tax**:
Coordination cost divided by worker cost, per run or per bot.
_Avoid_: Overhead, coordination cost ratio

**Retry waste**:
The cost of worker threads whose dispatch was retried or failed.
_Avoid_: Failure cost

**Preamble join**:
Matching a thread to a pruned dispatch by the task and dispatch ids in the thread's first user record.
_Avoid_: Regex attribution

## Plan windows

**Plan window**:
A provider's rolling usage limit, 5 hours (300 minutes) or weekly (10080 minutes), identified by its reset time.
_Avoid_: Quota, limit, bucket

**Burn**:
The plan-window percentage that one request or thread used.
_Avoid_: Consumption, usage

**Window rate**:
Plan-window percentage per API-equivalent dollar, the median over the trailing 7 days. It fills intervals without samples.
_Avoid_: Slope, coefficient

**Burn rate**:
Plan-window percentage per hour over the trailing 60 minutes. It drives the forecast.
_Avoid_: Velocity

**Call text**:
The arguments and the result of one tool call, read from the local transcript when the reader presses "Show text" in the call drawer. It lives in one answer and in the open drawer, and is never stored. It is the one place the panel shows content, and it is cut at 20,000 characters per side.
_Avoid_: Output cache, transcript copy
