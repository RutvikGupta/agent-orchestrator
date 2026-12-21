# Tiers: cost and evidence

Read this before you choose `frontier`, and when cost, the models, a tier's measured results or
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
tier rules stay in force: Claude and Codex have `frontier` in `policy.json` (Gemini has none), delegated tasks cannot start
a tier above their own `rank`, and command tasks take no tier or scores.

**First guess, not measured.** This mapping is a starting hypothesis, not a measured rule. Once
enough scored tasks have finished, check "By task scores" in `$ORCH stats` to test whether these
scores predict first-try acceptance and refine the mapping from the records.

## The models

`../policy.json` (and `$ORCH agents`) holds each agent and tier's exact model, effort, default
budget, benchmark scores (`capability`), and public `timePerTask`. Non-obvious caveats:

- Claude `frontier` runs Opus 5.6 at `max` by default (`--effort xhigh` is its other choice). Codex
  `frontier` runs Astra at `xhigh` (`--effort xhigh` only, never `max`).
- No tier runs Claude Fable 5.2: the user dropped it for now (2026-12-22). `policy.json` lists it under
  `retired`, mapped to Opus 5.6. A task that ran on Fable goes on at its own tier's model and effort
  (`frontier`: Opus 5.6 at `max`), also when it recorded the old `fable-high` variant. A coordinator
  started from a main session on Fable runs Opus 5.6 at that session's effort. An inherited
  `ANTHROPIC_MODEL` that names Fable becomes Opus 5.6, or the ceiling's model when that is lower. A
  main session on Fable can still start every tier, and old Fable tasks keep their model and cost.
- Opus 5.6 and Sonnet 5.6 have no published `timePerTask` yet (omitted in `policy.json`, displayed
  as `-` until 5 tasks finish). Astra has no published time at `persistent` effort.
- Gemini takes no `--model` or `--effort` override; the tier selects the model and effort in
  `../policy.json`.
- Public `timePerTask` is an output-speed weighted estimate from Artificial Analysis, not a timed run;
  index tasks differ from real work.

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

Retired models (`retired` in `../policy.json`) are refused in tiers and replaced with the tier's
current model and effort on every resume, rework, retry, park wake, interrupt or inherited ceiling.
To move a task running on a retired model, run `$ORCH send <run> <task> "<message>" --steer` (keeps
the task's mode), or `$ORCH stop <run> <task>` then
`$ORCH start <run> <task> --agent codex [--read-only | --no-edit] --brief <delta> -- --session <session-id>`
(pass the task's own mode flag, because `start` defaults to write; same session and worktree).
Finished tasks keep their recorded model for `stats` and `cost`.

## Where the cost goes

Context re-reads dominate spend: input tokens outnumber output tokens roughly 450 to 1, and on
Claude (Opus/Sonnet) a 1-hour cache write costs 2× input while a cache read costs 5% — so rewriting
an expired or model-switched context costs about 40× a warm read. `claude -p` caches last about an
hour (renewed on each read), while Codex and Gemini use implicit caching with no separate
cache-write charge.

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
the tier has 5 finished tasks, else the tier's `budget` in `../policy.json`. `start` writes it into
the task's brief with the model's price, and the agent checks spend with `$ORCH cost` at each gate
run and before starting agents.

```bash
$ORCH cost [<run> <task>]   # inside a task, its own: spend, its agents' spend, the budget, % used
$ORCH cost                  # outside a task: each tier's tasks, first-try rate, cost and time per accepted task
```

Past the budget, the agent stops and judges before spending more: hand back work harder than its
tier (`ask` or `NEEDS DECISION:`), change approach when going in circles, or finish if nearly done
for a clear reason (and state it). A budget is a point to reassess, not a hard cutoff.

## Prices

### Token prices only supply a task's dollar cost

`../prices.json` (and `$ORCH cost`) holds API list prices per million tokens used to calculate
API-equivalent task costs (subscription bills can differ). Non-obvious pricing caveats:

- Long-context price steps apply above 272k prompt tokens on `gpt-6.3-astra` (and above 100k on
  historical `claude-haiku-5-5` tasks, 5×); `claude-opus-5-6`, `claude-sonnet-5-6`, and Gemini have
  no long-context step.
- Claude bills 1-hour cache writes (`claude -p`); Codex and Gemini use implicit caching with no
  separate cache-write charge. `prices.json` retains retired 5.5 models for pricing historical tasks
  and mid-session Claude reroutes (Claude Code may reroute a flagged request to Opus 5.5, Opus 5, or
  Sonnet 5.5; tasks whose events name an older model still finish, show, and price normally).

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
  root cause). Do not use it for work that splits into parallel tasks (parallel tasks finish faster
  at lower cost) or for waiting (use a command task or `park-until`).
- **Overnight or long runs:** if the task may outlast this machine's wake time, run it on the VM
  (`references/vm.md`). What a persistent Codex request does when the machine sleeps or the
  connection drops is not documented.
- **Cost and bounds:** there is no separate fee. Reasoning tokens bill as output (`../prices.json`),
  and on a ChatGPT plan it draws down the plan's allowance faster than `high`. The Responses API
  beta states a 24-hour renewable turn deadline, and no fixed cutoff is documented for Codex. There
  is no default task timeout: pass `--timeout` when you want a bound. The `complex` tier's budget
  warning still applies unchanged.

## Each tier's measured results

`$ORCH agents`, `start`'s missing-tier message, and `$ORCH stats [<run>] [--since DUR]` (default:
last 30 days) report per-tier outcomes on this machine. Non-obvious caveats:

- **Minimum sample size (5 finished tasks on the tier's current model and effort):**
  - `agents` and `start`'s missing-tier error hide measured figures (`too few tasks (N finished, 5 needed)`) until 5 tasks finish.
  - `cost` hides measured first-try, per-accepted, and median figures (`-`) and keeps the tier's default `budget` from `../policy.json` until 5 tasks finish.
  - `pick`, `stats`, and `cost` display public `timePerTask` until 5 tasks finish (`stats --json` still retains measured `timePerAcceptedMs`).
  - `stats` still displays measured counts, acceptance, tokens, and dollar cost for smaller samples (and keeps older-model tasks under their own labels as baselines), and `pick` under default capability ranking blends in judged tasks from the first one (`--prefer cost` alternates while any candidate has fewer than 5 finished tasks).
- **Reviewed vs. accepted denominator:** `agents` divides first-try acceptance by **reviewed** tasks
  (accepted, rejected, reworked, or failed attempt 1; excludes unreviewed closes), whereas `stats`'s
  `first accepted` (`N/M`) divides by **accepted** tasks.
- **First attempt owns the record:** a task's first attempt model and effort determine which tier
  gets its record (even if later escalated). Command tasks are excluded.
- **Public vs. measured time:** never mix public `timePerTask` estimates with measured run time per
  accepted task. `stats` measures outcomes, not usage limits; read each tier's figures against the
  difficulty of the tasks assigned to it.

### `stats`

Run `$ORCH stats [<run>] [--since DUR]` to inspect "By agent and model", "By task type", "By agent,
tier and task type" (used to compare agents), and "By task scores" (once scored tasks finish).
Passing `<run>` scopes the report to that run regardless of `--since`.

### Choosing between the agents

When the task's abilities and the user's choice leave more than one agent possible (Claude, Codex or
Gemini), compare them at the tier the task needs, for the same kind of task, in "By agent, tier and
task type":

1. Score each agent for the kind of task (its type and tier), as an expected first-try acceptance.
   The score starts from the model's public benchmark (`capability.coding` for implement/debug/review
   when all candidates have it, else `capability.general` in `../policy.json`) and moves toward the
   agent's own first-try record on this machine (50% record at 5 judged tasks, 80% at 20).
2. Share the work by rank (50%/30%/20% across three agents, 62%/38% across two), picking the agent
   furthest behind its share over the last `rotationWindow` tasks (default 20, counting running and
   parked tasks) so shares hold going forward.
3. Break equal scores by higher benchmark, then lower cost × time per accepted task. Under
   `--prefer cost` (or `"prefer": "cost"`), lower cost × time wins, and agents alternate while any
   candidate has fewer than 5 finished tasks of that kind.
4. Write the deciding numbers in `--why`; `$ORCH pick` skips unready agents and prints the choice
   and omitted reasons.

**Pinned shares (`tierFirst`, `codingFirst`).** By the user's choice (2026-12-22: drop Fable for now,
run `frontier` mostly on Astra and Opus, and use Astra and Neon more), `tierFirst` in
`../policy.json` sets these shares for every task type (`codingFirst` is not set in `policy.json`, but
the mechanism remains available):

- `light`: Claude 40%, Codex 40%, Gemini 20%.
- `standard`: Claude 40%, Codex 30%, Gemini 30%.
- `strong`: Claude 35%, Gemini Neon 35%, Codex 25%, Gemini Helium at `xhigh` (`helium-xhigh`) 5%.
- `complex`: Claude 35%, Gemini 35%, Codex 30%, for coding and non-coding alike.
- `frontier`: Claude Opus 5.6 (`max`) 50%, Codex Astra (`xhigh`) 50%.

The pinned shares of a tier must total below 100%, so `tierFirst` leaves out each tier's last candidate,
which gets the rest. Candidates with equal shares take turns: on a tie, the one whose last task at that
tier (of any type) is oldest goes next.

When a candidate is unavailable (not ready, `--offline`, or a model its CLI does not list), the
remaining weights scale to 100%: without Gemini at `strong`, Claude gets 58% and Codex 42%; without
Codex at `frontier`, Opus 5.6 gets all of it. Remove `tierFirst` to rank by score
alone. Gemini is excluded from `frontier` (no `frontier` tier in `policy.json`; failed Gemini
`complex` tasks escalate to Claude `frontier` first, then Codex `frontier`) and `--offline`. There
is no default agent because past task mixes vary heavily across agents; building per-type records
compares like with like (`references/agents.md`, "Practical notes").

### Tier variants

A tier may list `variants` in `../policy.json`: a second model for the same work,
with its own `model`, `effort`, `use`, `capability` and `timePerTask`, and the tier's rank and
budget. `pick` ranks each variant as a candidate of its own, named `<agent>/<id>`, with its own
record, share and turns; when it picks one, its `pick:` line and flags line carry `--variant <id>`.
`start --tier <tier> --variant <id>` runs it and records it on the task. Every later attempt that
keeps the agent and tier keeps it (resume, rework, retry, park wake, interrupt); another tier or
agent drops it. A plan entry takes `"variant": "<id>"`, and a `tierFirst` or `codingFirst` entry pins
a variant the same way. A variant takes no `--effort` and cannot run in Persistent mode. Ceilings
treat it as its tier. Under `AGENT_ORCH_MAX_EFFORT` below a variant's effort, `pick` leaves the
variant out and `start --variant` refuses it, because a lowered effort would not count toward its
record. Readiness checks every model id: a model the agent's CLI does not list leaves out only the
tiers and variants that run it, and `start` refuses to launch it on every path (dispatch, resume,
rework, retry, park wake, review). A later attempt whose recorded variant `policy.json` no longer lists
runs the tier's own model. Gemini `strong` has the only variant, `helium-xhigh` (Gemini Helium at
`xhigh`); a Claude or Codex tier can list one the same way. Because
Opus 5.6, Sonnet 5.6, Gemini Helium, and Astra `xhigh` have no published Coding Agent Index v2.1
score yet, `pick` compares Artificial Analysis Intelligence Index v5.1 `general` scores across all
tiers on one scale.

## Why Gemini 4 Neon for coding

By user choice, Gemini 4 Neon remains the main Gemini model and Gemini Helium is the fast model
(`../policy.json` holds exact models, efforts, scores, budgets, and `timePerTask`): Neon takes
`strong` (`medium`) and `complex` (`xhigh`, where higher coding/intelligence scores outweigh slower
first-token latency and extra verbosity on costly work), while Helium takes `light` (`low`),
`standard` (`high`), and `strong`'s `helium-xhigh` variant (`xhigh`). Carbon and Argon are unused
because Neon scores higher and runs faster or cheaper. On 2026-12-22, the user moved Claude to Opus
5.6 and Sonnet 5.6, then gave Neon the same share as Claude at `strong` and `complex` (35% each, with
Helium `xhigh` at 5% of `strong`); Opus 5.6 does not lead everywhere (Neon leads AutomationBench 71 to
63). Check `$ORCH stats` and `$ORCH cost` for measured first-try acceptance, dollars, and run time on
your actual work.

## Why `frontier`

- Both Claude (`claude-opus-5-6` at `max`, with `--effort xhigh` for less hard work) and Codex
  (`gpt-6.3-astra` at `xhigh`, never `max`) run at `frontier`, and take turns (50% each). The user chose
  this on 2026-12-22: "we can drop fable altogether for now, mostly use astra and opus on frontier".
  Opus 5.6 scores higher than Fable 5.2 on each benchmark below, at half its input and output price.
  Failed Gemini `complex` tasks escalate to Claude `frontier` first, then Codex `frontier`.
- Anthropic's launch table (best effort unless noted) is the documented rationale for listing Claude
  5.6 first (these figures are not stored as `coding` scores): Intelligence Index v5.1 — Opus 5.6
  65, Fable 5.2 62 (58 at `high`), Astra 61 (59 at `xhigh`), Sonnet 5.6 59, Neon 59, Helium 55;
  FrontierCode 2.0 — Opus 5.6 57.6 (`xhigh`), Sonnet 5.6 52.1 (`xhigh`), Fable 50.2 (`xhigh`), Neon
  46.2 (`high`), Astra 44.1, Helium 37.0; Terminal-Bench 4.1 — Opus 5.6 73.0, Sonnet 5.6 67.9, Fable
  68.0, Neon 65.2, Astra 67.3. Opus 5.6 does not lead everywhere (Neon leads AutomationBench 71 to
  63).
- Reserve `frontier` for design and difficult work (complicated or long development, hard
  investigation, complex verification), and avoid routing routine work, small reviews, or waiting to
  it because lighter tiers handle those at a fraction of the cost.

## Work Claude's safeguards flag

Claude's safeguards flag requests in four research areas. Claude Code then re-runs the request on an
older Claude model, and the session stays on that model. The work is legitimate, but Claude does not
serve it at full strength, so give it to Codex or Gemini from the start.

| `--area` | What it covers | Opus 5.6 drops to | Sonnet 5.6 drops to |
| --- | --- | --- | --- |
| `security-research` | Malware analysis, red teaming, reverse engineering, penetration testing | Opus 4.8 | Sonnet 5 |
| `biology-research` | Advanced virology, toxicology, molecular design | Opus 5 | Sonnet 5.5 |
| `cryptography-research` | Research in cryptography, number theory, complexity theory, quantum algorithms | Opus 5.5 | Sonnet 5.5 |
| `llm-pretraining` | Pretraining research (data, architectures, optimizers), kernels for certain nonstandard chips | Opus 5.5 | Sonnet 5 |

**These stay with Claude, so set no area for them:** ordinary secure coding, including finding and
fixing flaws in our own code; security review of a diff; everyday biology, medicine and health;
applied math; routine cryptography engineering (TLS, hashing, tokens); everyday AI and ML work,
including fine-tuning.

- **Set it:** pass `--area <area>` to `$ORCH pick` and `$ORCH start`, or put `"area": "<area>"` in the
  plan entry. `pick` leaves out Claude and shares the work among the other agents. At `frontier` that
  leaves Codex.
- **It stays with the task:** every later attempt keeps the area. Escalation, usage-limit advice,
  `review` and its validation leave Claude out too. When no other agent is ready, they say so, and
  you choose. `rework` continues on the task's own agent.
- **You can still choose Claude:** `start --agent claude --area <area>` warns which older model the
  session can drop to, then starts.
- **When a finished Claude task was flagged:** `status` and `result` say so in one line, with the model
  that continued it. Redo the work on another agent with `--area` if the older model's result is not
  good enough. The line stays while later attempts resume that session.
- **When Claude declined the request:** the line says so. Do not send the work to another agent: ask
  the user. Escalation, failure and usage-limit advice for that task then name no other agent.
