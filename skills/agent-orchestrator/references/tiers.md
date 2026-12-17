# Tiers: cost and evidence

Read this before you choose Claude `frontier`, and when cost, the models, a tier's measured results or
the choice between the agents bear on a decision. How to choose a tier is in `SKILL.md`, "Choose the agent and model"; `../policy.json`
holds each tier's model, effort and one-line use.

## Task scores

Score each task on three 1-to-3 dimensions before picking its tier, and pass them to `pick` and
`start` (`--scope N --knowledge N --ambiguity N`, or `"scores": {"scope":2,"knowledge":1,"ambiguity":2}`
in a plan entry). Pass all three flags or none; scores stay optional everywhere.

| Score | 1 | 2 | 3 |
| --- | --- | --- | --- |
| `scope` (how much it touches) | one file or a mechanical step | a few files in one module (about 2 to 5) | several modules, more than about 5 files, or an interface other code depends on |
| `knowledge` (what must be known beyond the brief) | nothing: the brief holds it | a known area of this repo, or a documented API | a large unfamiliar subsystem, or a subtle domain (concurrency, security, migrations, billing, performance) |
| `ambiguity` (how settled the answer is) | fully specified, nothing to judge | small judgment calls | unsettled design, unknown root cause, or several plausible answers |

### Mapping scores to a tier

`pick` maps the three scores to a tier (`tierForScores` in `scripts/lib/policy.mjs`):

- All three `1` → `light`
- Highest score `2` → `standard`; `strong` when two or more scores are `2`
- Any score `3` → `complex`
- `ambiguity` `3` together with `scope` `3` or `knowledge` `3` → `frontier`

Without `--tier`, `pick` derives the tier, prints why the scores gave it, and prints the
ready-to-paste score flags beside `--why` (which includes `scores s/k/a`). With `--tier`, `pick`
keeps the given tier and prints a note when it differs from the derived tier (no refusal). Existing
tier rules stay in force: only Claude has `frontier` in `policy.json`, delegated tasks cannot start
a tier above their own `rank`, and command tasks take no tier or scores.

**First guess, not measured.** This mapping is a starting hypothesis, not a measured rule. Once
enough scored tasks have finished, check "By task scores" in `$ORCH stats` to test whether these
scores predict first-try acceptance and refine the mapping from the records.

## The models

Artificial Analysis Intelligence Index v5.0.2 and estimated minutes per index task, read from
each model's page on 2026-12-11 at the effort shown (2026-12-14 for Gemini `complex`). `policy.json` stores these as
`capability.general` and `timePerTask`.

| Agent | Tier | Model | Effort | Index | Minutes per index task |
| --- | --- | --- | --- | ---: | ---: |
| Claude | light | `claude-haiku-5-5` | xhigh | 35 | 9.8 |
| Claude | standard | `claude-sonnet-5-5` | xhigh | 50 | 14.6 |
| Claude | strong | `claude-opus-5-5` | high | 52 | 9.2 |
| Claude | complex | `claude-opus-5-5` | xhigh | 58 | 15.5 |
| Claude | frontier | `claude-fable-5-2` | high | 62 | 15.4 |
| Codex | light | `gpt-6.3-astra` | low | 43 | 0.9 |
| Codex | standard | `gpt-6.3-astra` | low | 43 | 0.9 |
| Codex | strong | `gpt-6.3-astra` | medium | 57 | 2.3 |
| Codex | complex | `gpt-6.3-astra` | high | 61 | 4.2 |
| Gemini | light | `gemini-4-hydrogen` | low | 27 | 1.3 |
| Gemini | standard | `gemini-4-hydrogen` | high | 51 | 7.8 |
| Gemini | strong | `gemini-4-neon` | medium | 55 | 7.3 |
| Gemini | complex | `gemini-4-neon` | xhigh | 62 | 20.8 |

Fable defaults to `high` and never goes above it. At `medium` it scores 56 and takes an
estimated 6.8 minutes per index task. Astra has no published time at `max` or `persistent`.

The public time is a weighted estimate. Artificial Analysis divides each benchmark's answer
and reasoning tokens per task by API output speed, then weights the results as in the index.
It did not time a run. An index task differs from the work we give an agent.

### Cost and time per accepted task

Start with the lowest tier the task's complexity allows. Compare the same kind of work in
`stats` under "By agent, tier and task type". For each tier in the selected window, add up
the dollars and the run time of **all attempts of every finished task**, including failures
and rework. Count each attempt from start to finish, leaving out gaps for parking or review.
Divide each total by the number of accepted tasks. With no acceptances, both figures are unknown.

`pick`, `stats` and the tier list in `cost` show public minutes per index task until 5 tasks
finish in that group. Then use measured cost and time per accepted task. Never mix public
and measured times. The first attempt's model and effort determine which tier gets the record.

For cost ranking, minimize **dollars per accepted task × minutes per accepted task**.
Half the cost at three times the duration gives a product 50% higher. No dollar value for a
minute is needed. The product also breaks capability ties. If either measured time is missing,
keep the dollar comparison. Time leaves the capability score and the prescribed shares unchanged.

Retired models (`retired` in `../policy.json`, currently `gpt-6.2-astra`, `gpt-6.2-sol`,
`gpt-6.1-terra` and `gpt-6-luna` → `gpt-6.3-astra`) are refused in tiers and replaced with the tier's current model
and effort on every resume, rework, retry, park wake, interrupt or inherited ceiling. To move a
task running on a retired model, run `$ORCH send <run> <task> "<message>" --steer` (keeps the
task's mode), or `$ORCH stop <run> <task>` then
`$ORCH start <run> <task> --agent codex [--read-only | --no-edit] --brief <delta> -- --session <session-id>`
(pass the task's own mode flag, because `start` defaults to write; same session and worktree).
Finished tasks keep their recorded model for `stats` and `cost`.

Gemini is Gemini 4 through Antigravity's `agy` CLI (`--agent gemini`). Its four tiers have ranks 1 to 4,
on the same scale as the other agents' tiers in `../policy.json`, and default budgets of $1, $3, $6
and $20. The tier fixes the model and the effort: Gemini takes no `--model` or `--effort`. Why Neon
takes the stronger tiers is in "Why Gemini 4 Neon for coding", below.

## Where the cost goes

Measured on one machine from 2026-11-13 to 2026-11-16, as API-equivalent cost at the rate card
effective 2026-11-09, not as the subscription bill:

- **By role.** Main (orchestrator) sessions were about 45% of the cost, and about 70% of that was
  main sessions on Fable. Opus tasks accounted for most of the rest; many of those tasks were
  investigation, triage, query drafting and permission requests: `standard` work.
- **By kind of token.** Cache writes were about half of all cost, more than cache reads. Input
  tokens outnumber output tokens about 450 to 1 (a colleague saw about 5B against 11M). So agents
  re-reading their context, not writing code, is what costs. One orchestrator session had a median
  context of 553k tokens per call.

Gemini came after this measurement, so it has no measured figures here yet. Its record builds as its
tasks finish ("Each tier's measured results", below).

Prices, as ratios of the input price:

- A cache read costs 5% for Opus and Sonnet (Fable 2.5%, Haiku 10%). A 1-hour cache write costs 2
  times, for every model. So rewriting a context costs about 40 times a warm read, on Opus and Sonnet.
- A Gemini cache read costs 5% as well. Gemini has implicit caching only, so no cache write is charged
  ("Prices", below).
- A cache belongs to one model. For `claude -p` on a subscription it lasts about an hour, and each
  read renews it. A session resumed after its cache expired, or switched to another model, rewrites
  its whole context.

What follows:

- **Resume a large session only while its cache is warm.** Otherwise start a fresh session with a
  short summary of the current state.
- **Keep large output out of long sessions.** Every token a session reads is written to the cache
  once and read on each later call. `SKILL.md` ("Delegate well") hands large logs, diffs and query
  output to a lighter task, and the session reads its short result.
- **Waiting costs nothing, until the resume.** A command task has no model and no context. A parked
  task costs nothing while it waits, but its first call after the cache expired pays the rewrite
  (`references/agents.md`, "Cost and limits").
- **The orchestrator caps the Claude agents it starts** at 300k tokens of context by default, through
  `AGENT_ORCH_CLAUDE_COMPACT_WINDOW`.

## Return on cost

Compare the cost and time of getting an accepted result, as described above.
A failed review adds the cost and time of rework.

- **The break-even.** Starting an agent (or a stronger model) pays when the value of one success is
  more than its extra cost over the gain in success rate: `(cost with − cost without) ÷ (success with
  − success without)`. For example, an orchestrated attempt at $9 against $5 done alone, succeeding
  90% against 80% of the time, pays only when a success is worth more than $4 / 0.10 = $40. Parallel
  independent parts, large reads whose summary is enough, and a second model's review usually pass;
  a split of tightly coupled work, an agent per small step, and orchestration for a quick question do
  not.
- **Splitting coupled work loses outright.** In studies Google Cloud cited in November 2026, two agents changing
  overlapping code succeeded about 30% less often than one agent doing both, and agent teams scored 39%
  to 70% lower than one agent where each step depends on the last (and up to 81% higher where the parts
  were independent). A split of coupled work costs more and fails more: keep it with one owner.
- **A cheaper tier tried more than once can beat a dearer tier tried once,** when a test can pick the
  winner (best of N on a cheap tier, in `references/patterns.md`). Without such a test, more attempts
  stop helping quickly; move up a tier instead.
- **Measure on this work,** not on public benchmarks, and read each tier's figures against the tasks
  you gave it, which you chose by difficulty.

### Budgets

Each model task has a budget: its tier's cost per accepted task on this machine (last 30 days) once
the tier has 5 finished tasks, else the tier's `budget` in `policy.json`. Gemini's default budgets are
$1 for `light`, $3 for `standard`, $6 for `strong` and $20 for `complex`. `start` writes it into the
task's brief, with the model's price, and the agent checks its spend with `$ORCH cost` at each gate
run and before it starts agents.

```bash
$ORCH cost [<run> <task>]   # inside a task, its own: spend, its agents' spend, the budget, % used
$ORCH cost                  # outside a task: each tier's tasks, first-try rate, cost and time per accepted task
```

Past the budget, the agent stops and judges before it spends more: a task harder than its tier is
handed back (`ask`, or `NEEDS DECISION:`), work going in circles changes approach, and work nearly
done for a clear reason finishes with the reason in the report. A budget is a point to reassess, not
a limit that stops the task.

## Prices

### Token prices only supply a task's dollar cost

`prices.json` holds API list prices in dollars per million tokens. Use them to calculate
API-equivalent task costs. The subscription bill can differ.

| Model | Input | Cache write | Cache read | Output |
| --- | ---: | ---: | ---: | ---: |
| `claude-haiku-5-5` (prompt up to 100k; above: 5 times) | $0.10 | $0.20 | $0.01 | $0.50 |
| `claude-sonnet-5-5` | $2 | $4 | $0.10 | $10 |
| `claude-opus-5-5` | $4 | $8 | $0.20 | $20 |
| `claude-fable-5-2` | $8 | $16 | $0.20 | $40 |
| `gpt-6.3-astra` (prompt up to 272k; above: $16, $0.80 cached, $60 output) | $8 | | $0.40 | $40 |
| `gemini-4-hydrogen` | $1.50 | | $0.075 | $7.50 |
| `gemini-4-neon` | $3 | | $0.15 | $15 |

Claude: Anthropic's rate card effective 2026-11-09 (the 1-hour cache write, which `claude -p`
sessions use). Codex: OpenAI's API prices, with no cache-write charge counted; `gpt-6.3-astra` from
the vendor pricing page, read 2026-12-11 (`prices.json` keeps retired rows for pricing finished
tasks). Gemini: Google's Gemini API pricing page
(`https://aistudio.google.com/docs/pricing`, standard paid tier), read 2026-11-23. It has implicit
caching only, so no cache-write charge is counted, and no long-context price step.

How a task's cost is found. A finished Claude attempt reports its own cost, which is used as is.
Otherwise it is estimated: a Claude attempt call by call at that call's model and long-context band,
a Codex or Gemini attempt from its token totals (Antigravity step counts while running,
then final totals if available). `status --json` and `result` give a task's `costUsd`, and `costExact` is false when
any part is an estimate. A superseded attempt that writes after it was replaced can still shift that
attempt's token and cost figures (and `stats`); the task's result and state are not affected.

## Codex Persistent mode

Persistent mode (`start --persistent`, or `"persistent": true` in a plan; Codex `complex` only)
gives Codex much more time to work on one request, from hours to more than a day, with long silent
stretches. Astra has no published time at `persistent` effort. Its separate `stats` row
keeps these runs out of the ordinary `complex` record.

- **When to use it:** one long, hard problem that cannot be split (a long development or a hard
  root cause). Never use it for work that splits into parallel tasks, and never for waiting (use a
  command task or `park-until`).
- **Overnight or long runs:** if the task may outlast this machine's wake time, run it on the VM
  (`references/vm.md`). What a persistent Codex request does when the machine sleeps or the
  connection drops is not documented.
- **Cost and bounds:** there is no separate fee. Reasoning tokens are billed as output ($40 per
  million; $60 when the request is above 272k input tokens, where input is $16 per million). On a
  ChatGPT plan it draws down the plan's allowance and can use it faster than `high`. The Responses
  API beta states a 24-hour renewable turn deadline, and no fixed cutoff is documented for Codex.
  There is no default task timeout: pass `--timeout` when you want a bound. The `complex` tier's
  budget warning still applies unchanged.

## Each tier's measured results

Each tier's results on this machine show in three places:

- `$ORCH agents` prints them after each tier's model, for example `[last 30d: 12 tasks, 83%
  accepted first try (5 of 6 reviewed), median first attempt 4m12s, 1.2M input tokens per accepted
  task]`.
- The error `start` prints when a new task has no `--tier` lists each tier with the same note. A
  `start` that names its tier prints none.
- `$ORCH stats` ("`stats`", below).

The figures in `agents` and in that error:

- **Window.** The last 30 days, over every run. A task falls in the window by when it finished.
- **Tasks.** The finished tasks: Claude, Codex and Gemini tasks whose last attempt has ended. A task still
  running or a command task is not counted. A task counts toward a tier only when its first attempt
  ran that tier's current model and effort (even when later redone one tier up). When a tier changes
  model or effort, older-model tasks no longer count toward the tier's `agents` figures, `cost`
  budget or `pick` record — so `agents` and `cost` fall back to the default budget until 5 tasks
  finish on the new model and effort, and `pick` starts fresh from the public benchmark (blending
  in each new judged task under capability, or alternating until 5 finished tasks under cost),
  while older-model tasks stay in `stats` under their own model label and price as baselines.
- **Accepted first try.** The share of the tier's reviewed tasks that were accepted on attempt 1.
  A task is reviewed once it was accepted or rejected, needed another attempt, or its first attempt
  failed. A task closed with no verdict is not in this share.
- **Median first attempt.** The median time from the start to the end of attempt 1.
- **Input tokens per accepted task.** Every input token of every attempt of the tier's finished
  tasks, accepted or not, divided by the number accepted. Failed and reworked attempts raise it. The
  same cost in dollars follows in parentheses.
- **Too few tasks.** A tier with fewer than 5 finished tasks shows `too few tasks (N finished, 5
  needed)` and no figures: do not read anything into it. Past that, a tier with no reviewed task
  shows `no reviewed task yet`, and one with no accepted task shows `no accepted task yet`.
- When the results cannot be read, `agents` and the error print none. The first read has to go
  through every finished task, so it is slower; later reads reuse what it saved.

Read each tier's figures against the tasks you gave it, which you chose by difficulty.

### `stats`

```bash
$ORCH stats [<run>] [--since DUR]   # default: the last 30 days
```

`stats` measures outcomes, never usage limits: limit hits are no reason to avoid an agent. It prints
"By agent and model" and "By task type" (the plan's type, or `read-only` or `write`), with
the columns `tasks`, `attempts`, `first accepted`, `accepted`, `integrated`, `failed`, `limit hits`,
`transient`, `first elapsed`, `review wait`, `tokens in`, `tokens out`, `tokens in per accepted`,
`cost`, `cost per accepted` (dollars) and `time`.
"By agent and model" shows each group's tier beside its model so tiers sharing a model and effort
stay separate; "By agent, tier and task type" is the table for choosing an agent ("Choosing between
the agents", below). When any scored tasks have finished, `stats` also prints a short "By task
scores" section counting finished tasks and first-try acceptance per score triple.

- It reads the runs created in the window; with a run named, only that run, whatever `--since` says.
- `tasks` counts every Claude, Codex and Gemini task of those runs that started, running ones too.
  Command tasks are not counted.
- `first accepted` is `N/M`: of the M accepted tasks, N were accepted on attempt 1. It differs from
  the share in `agents`, which divides by the reviewed tasks.
- `first elapsed` is the median first attempt, and `review wait` the median time from a result to
  its acceptance.
- `tokens in per accepted` and `cost per accepted` are all the group's input and cost over its
  accepted tasks, as defined above.
- `time` labels public index estimates separately from measured run time per accepted task.
  JSON keeps the measured `timePerAcceptedMs` even for small samples. For those tiers,
  `publicTimePerTaskMinutes` supplies the display value.

### Choosing between the agents

When the task's abilities and the user's choice leave more than one agent possible (Claude, Codex or
Gemini), compare them at the tier the task needs, for the same kind of task, in "By agent, tier and
task type":

1. Score each agent for the kind of task (its type and tier), as an expected first-try acceptance.
   The score starts from the model's public benchmark: the best-scoring candidate starts at the
   first-try rate the candidates have had together on this kind of task (75% with no record), the
   others lower in proportion. It then moves toward the agent's own first-try acceptance on this
   kind of task on this machine: at 5 judged tasks the record counts for half, at 20 for 80%. So
   history decides once there is enough of it, and the benchmark decides until then.
2. Share the work by that score: the best takes 50% of the tasks, the next 30% and the last 20%
   (62% and 38% between two). The next
   task goes to the agent furthest behind its share over the last `rotationWindow` tasks (default 20,
   in `policy.json`) of that tier and task type across the candidate agents, counting running and
   parked tasks; the ranking score still uses the full 30-day record. Limiting the rotation to recent
   tasks keeps each agent's share holding going forward instead of paying off older imbalances. `policy.json` holds each
   tier's public scores under `capability`: `coding` (Artificial Analysis Coding Agent Index) ranks
   implement, debug and review tasks when every candidate has one, and `general` (its Intelligence
   Index, at the tier's effort) ranks the rest. The default `prefer` is `"capability"`.
3. Break equal scores by the higher benchmark, then the lower cost × time per accepted task.
   Without a benchmark, compare first-try acceptance before that product. With `--prefer cost`
   or `"prefer": "cost"`, the lower product wins and higher first-try acceptance breaks a tie.
4. Under a cost preference only: while any of them has fewer than 5 finished tasks of that kind,
   alternate between them, starting the next task on the one with the fewest (`tasks`).
5. Write the deciding numbers in the task's `--why`; `pick` skips agents that are not ready (using the cached check from `agents`) and prints the choice and left-out reasons.

**Pinned coding shares (`codingFirst`).** For coding work (implementation, debugging, code review),
`codingFirst` in `policy.json` (the user's choice, 2026-12-11) pins shares by tier: at `complex`,
Codex astra ranks first with 45%, Gemini Neon second with 40%, and Claude Opus takes the remaining
15%; at `strong`, Gemini Neon stays first with 60% and the others split 40% by score (25% and 15%).
When a candidate is missing (not ready, `--offline`), each present pinned agent keeps its
weight, present unpinned agents split 100 minus all pinned weights for that tier, and everything
scales to 100%. Remove `codingFirst` to rank by score alone. (Under a cost preference only: while Gemini
has fewer than 5 finished tasks of a coding kind, its turn in the alternation comes first.) Hydrogen
(`light`, `standard`) is scored the same way as the other light tiers. Research (`--type research`)
ranks all three ready agents by `general` benchmark and record with no `codingFirst` pinning.
Gemini is not offered `frontier` work (Claude Fable) or a task that needs `--offline`. Why Neon, with its sources: "Why Gemini 4 Neon for coding", below.

Why the rule has no default agent. Since 2026-11-01 on this machine, 36 planned implementation tasks
ran on Claude and 5 on Codex, while Codex did 260 reviews, 127 read-only tasks and 45 debug tasks.
In "By agent and model", Codex's tiers were accepted on the first try 70% to 79% of the time, at 3.6M
to 14.2M input tokens per accepted task, and Claude's 49% to 57%, at 7.4M to 77.1M. That does not
compare like for like, because most of Codex's mix is reviews. Only a record of implementation on
every agent does, so the rule builds one. Gemini came after these figures and has no record yet.
Implementation is ordinary work for Codex (`references/agents.md`, "Practical notes").

## Why Gemini 4 Neon for coding

The user chose Gemini 4 only. Of its four models, Neon takes `strong` and `complex`, and Hydrogen
takes `light` and `standard`. Carbon and Argon are not used. Each fact under "Source facts" is what
the named source states, as read on its date. "Inferences" are this skill's own reading of them.

Source facts:

- **Valyu's comparison of the four Gemini 4 models**
  (`https://www.valyu.ai/blogs/gemini-4-neon-vs-carbon-vs-hydrogen-vs-argon`), with figures from
  Artificial Analysis snapshots of 2026-11-19:
  - Artificial Analysis Coding Agent Index: Neon 58.64 (first overall), Carbon 55.47, Hydrogen 52.32,
    Argon 45.50.
  - Mean cost of a coding task: Neon $6.86, Carbon $9.75, Hydrogen $4.45.
  - Output speed: Hydrogen about 165 to 170 tokens per second, Neon about 100 to 110, Carbon 56.
  - All four have a context of 1,048,576 tokens, a knowledge cutoff of March 2026 and text output
    only. Neon was released on 2026-11-18.
  - Neon's weak points: it is verbose at `xhigh`, and its first token is slow (about 40 seconds at
    `high`).
- **SmartScope's comparison**
  (`https://smartscope.blog/en/blog/gemini-4-carbon-claude-fable-5-2-gpt-2026/`, 2026-11-19).
  Artificial Analysis Intelligence Index: Neon 61, Opus 5.5 59, GPT-6.2 Sol 57.
- **Artificial Analysis comparisons and model pages**, read 2026-12-14 (Intelligence Index v5.0.2,
  `https://artificialanalysis.ai/models/comparisons/gemini-4-hydrogen-vs-gemini-4-neon` and the two
  model pages; Coding Agent Index v2.1,
  `https://artificialanalysis.ai/agents/coding-agents/comparisons/antigravity-cli-vs-codex`):
  - Neon `xhigh`: intelligence index 62, 20.8 minutes per index task, 142k output tokens and $6.44
    per index task; coding index 59 (with the Antigravity CLI), $6.86 and 30.5 minutes per coding
    task. First answer token takes about 56 seconds (against about 25 at `high`). Artificial
    Analysis calls it very verbose.
  - Neon `high`: intelligence index 60, 11.6 minutes, 90.2k output tokens, $3.74 per index task.
  - Neon `medium`: intelligence index 55, 6.4 minutes, $1.90 per index task.
  - Hydrogen `xhigh`: intelligence index 54, 13.2 minutes, $3.16 per index task; coding index 52.
  - List prices are unchanged (`prices.json` is current); `xhigh` has no separate price and uses
    more output tokens.

Inferences:

- Neon leads the coding index among the four models and scores above Opus 5.5 and GPT-6.2 Sol on
  the intelligence index in that comparison. At `strong` and `complex`, compare its current
  index and time with Opus and Astra in the table above.
- Carbon scores lower than Neon on coding, costs more per coding task ($9.75 against $6.86) and runs
  slower. Argon is the oldest model and the weakest at coding.
  Neither earns a tier.
- Hydrogen costs less per coding task ($4.45) and runs faster than Neon, at a lower coding score
  (52.32 against 58.64). That fits `light` and `standard`, where a cheap, fast model can do the work.
- `complex` takes Neon at `xhigh`, while `strong` keeps Neon at `medium`: `complex` is the tier for
  costly or subtle mistakes, where two index points (62 against 60) outweigh the extra time (20.8
  against 11.6 minutes) and output tokens ($6.44 against $3.74). A first token of about 56 seconds
  matters little to a background task that runs for minutes.
- Hydrogen `xhigh` takes no tier: Neon `medium` scores higher (55 against 54 on the intelligence
  index, and higher on coding), runs faster (6.4 against 13.2 minutes per index task) and costs less
  ($1.90 against $3.16).

These comparisons cover public tasks. Use `$ORCH stats` and `$ORCH cost` for measured
first-try acceptance, dollars and run time on the work you give each tier.

## Why `frontier`

- Fable 5.2 beats Opus 5.5 and Codex astra on agentic coding (FrontierSWE v2: 69.9% against 62.3%
  and 65.5%).
- It keeps going until a long job is done.
- At `high` it matches Opus's best at about half the cost per task.
- Reserve it for design and difficult work, including complicated
  or long development, hard investigation, verification of complicated work. Routine or mechanical
  work, small reviews and waiting never go to it.
