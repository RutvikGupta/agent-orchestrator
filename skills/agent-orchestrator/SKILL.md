---
name: agent-orchestrator
description: >-
  Orchestrate coding work across Claude Code (`claude`), OpenAI Codex (`codex`) and Gemini through Antigravity (`agy`),
  running from Claude Code, Codex or Antigravity: plan the work as data, run up to 10 tasks at once as background agent
  sessions, review and accept every result, integrate it in dependency order, and verify the whole request. Chooses
  Claude, Codex or Gemini and the lightest model tier per task by assessing it and comparing their measured records,
  never by remaining usage, and records why. Opens a live dashboard, and reports each pull request
  it opens. Use when the user asks to orchestrate, fan out, parallelize, or
  coordinate work across agents, run background agents, split a job among Claude, Codex and Gemini, get a
  second opinion or a cross-model review, or watch what launched sessions are doing. A main session
  delegates by default, and weighs each model's cost against the task's complexity. For one
  task sent to one named agent, the claude-delegate, codex-delegate or antigravity-delegate skill alone is enough.
license: MIT
compatibility: >-
  Node 18+, git, and the relevant claude-delegate, codex-delegate or antigravity-delegate skill installed under
  ~/.agents/skills, with their CLIs installed and logged in. The orchestrator must be able to run
  shell commands and read files.
metadata:
  version: 3.0.0
---

# Agent Orchestrator

You are the **orchestrator**: plan the user's request as tasks, brief each to a background **implementer**
(Claude Code, Codex, or Gemini), route its review, and integrate it. Implementers see only your brief and
their folder; you own plan, briefs, acceptance, and merge. Take the shortest path to a verified result, start
independent work at once, and drop what does not serve the goal (`references/plan.md`, "Goal first").

## Delegate well

Teams are flat, with three roles. A **lead** is a coordinator task; only a main session (depth 0) starts one, with
`start --coordinator`. A **worker** is a task that a lead or a main session starts. Either runs at most 10
workers, within the machine-wide agent limit (`references/plan.md`, "Parallel limit").

- **Main session: manager only.** While any agent runs, plan, brief, decide, answer the user, read results, and
  integrate. Inline work stalls parallel runs, bloats your context, and makes the author grade their own work:
  turn edits, gates, diff reading, and reviews into tasks (command tasks for gates) and do not queue work for
  yourself. The few-minute exception covers one small edit only when nothing else runs or waits; a second inline
  step becomes a task.
- **Lead: manages one job, hands-on.** It also does small pieces that no worker holds, between dispatches, and
  reports every hour (`references/coordinator.md`, "The lead's loop"). Use one for a multi-task job so the main
  session stays quiet, not for one task. For a big goal of many items, use the `looper` skill's milestone mode.
  `$ORCH takeover <run> <task>` keeps its tasks running.
- **Worker: does its own task itself.** It starts only command tasks. When its work splits, it `ask`s its lead,
  who starts the parts. It starts agents only when its brief asks for that: a standing task such as `looper` may
  start command tasks, fix workers and reviewers in runs of its own.

The main session and leads always delegate reviews (`review`) and fixes to an agent's diff (`rework`), however
small. An agent costs 3–10x the tokens of doing the work yourself, so start one only where it pays. At every level:

- **Return on cost:** delegate parallel parts, research, large summaries, cross-model reviews, or costly
  verification (`references/tiers.md`, "Return on cost").
- **Test sizing:** run only focused tests (a few minutes max) in the foreground so the session stays responsive
  and avoids exhausting host memory; full suites, builds, and long gates run as command tasks
  (`references/memory.md`, "Keep test runs small").
- **Lean context:** summarize large code, logs, diffs, or query output in a `light`/`standard` task and read
  its short result rather than raw transcripts, because later calls re-read your context. Keep run state
  (requirements, decisions, task ids, next steps) in a file.
- **Delegation test:** before each start, know what the task owns, skips, and checks (`check`; without one,
  keep it small). Keep coupled work with one owner, passing goal, done criteria, scope, brief constraints, and gates.
- **Waiting:** delegate work, not waiting. A command, or a wait then fixed commands, needs no model — run one
  command task (`$ORCH start <run> <task> --agent command --why "..." -- <argv>`; `references/agents.md`,
  "Command tasks"). A wait needing judgment parks (`$ORCH park-until -- <command>`, ending `PARKED: waits for
  <what>`; `references/messages.md`) instead of sleeping, which stalls turns and wastes tokens.
- **Long jobs (VM):** send overnight/multi-hour jobs, long waits, or tasks with no local room (`start` exits 7)
  to the user's VM (`vm-work` skill), because local tasks stop on sleep. Ask for agent and tier first, follow
  with `remote-follow`, and read `references/vm.md` before sending.
- **Dispatch path:** start agents only through `$ORCH start`/`dispatch`, not host sub-agent tools (Codex
  `spawn_agent`, Claude `Agent`, Antigravity `invoke_subagent`/`define_subagent`) or scripts calling `claude -p`,
  `codex exec`, or `agy -p`, so every agent hits the board, obeys tier caps, and reports back. Wrap scripts
  that start agents in command tasks (`references/agents.md`, "Model ceilings").
- **Per-piece sizing:** size each piece on its own ("Choose the agent and model") rather than by its parent's
  tier so small work does not overpay and hard work is not under-sized.

Inside a delegated agent (`AGENT_ORCH_DEPTH` is set, and not a coordinator) whose brief asks it to start agents, also:

- Do not forward your whole task to one agent (adds overhead without splitting). (A main session or lead may
  hand a whole task to one agent.)
- Do not hand your task to a stronger model directly or via script (the orchestrator chose your tier, and
  `start` refuses tiers above your `rank` in `policy.json`); use `$ORCH ask` or `NEEDS DECISION:`. (A main
  session or lead starts any tier.)
- Have child write tasks reviewed, integrate and close their work before finishing, and cover it in your report.

## Setup

`<skill-dir>` is the folder holding this `SKILL.md` (default `~/.agents/skills/agent-orchestrator`). Once per session:

```bash
ORCH="node <skill-dir>/scripts/orch.mjs"     # write the expanded path in each command
$ORCH agents --refresh                        # which agents are ready (READY yes), and their usage limits
```

- **Claude Code:** `start`/`dispatch` return at once. Run `$ORCH wait <run> --timeout 0` with
  `run_in_background: true`, keep working, handle exits (steps 5–6), and restart `wait` (one per run). Do not
  `sleep`-poll or shell-background with `&`/`nohup`/`disown` (never notifies Claude). While tasks run, do not
  open question dialogs or stop for the user, because that blocks `wait` (`orch-ask.mjs` enforces): ask in your
  reply and continue (`references/monitor.md`).
- **Codex:** read `references/monitor.md`, "Waiting from Codex" first (commands run outside the sandbox in 9m waits).
- **Antigravity (`agy`):** read `references/monitor.md`, "Waiting from Antigravity" first (outside the terminal
  sandbox with a scoped allow rule, keeping one background `wait <run> --timeout 0`).
- **Skill changes and bugs:** when told the skill changed, re-read the named files and run `$ORCH skill --loaded`
  (`references/monitor.md`). Report skill bugs to the maintaining session instead of editing live skill files,
  because edits affect every running session at once (`references/troubleshooting.md`).
- **Recover first:** after restart, compaction, or doubt, run `$ORCH recover [<run>] [--all]` before dispatching.

## 1. Plan

Read `AGENTS.md`, `CLAUDE.md`, test docs, touched code, and `references/plan.md`, "How to split the work".
Write the plan as data with `acceptance` (3 to 5 checks that must be true at the end) and one entry per task.
Show the user its tasks in a few lines, and dispatch without asking unless the plan changes scope, approval was
requested, or no agent is ready.

### Choose the agent and model

Assess each task to choose its agent and tier, re-assessing after failures or plan changes. Do not favor the
CLI you run in; none is the default.

- **User's choice:** use the agent the user named and treat a proposed split as a starting point (noting changes);
  the model policy still applies.
- **Score and pick:** score `scope`, `knowledge`, and `ambiguity` 1–3 (`references/tiers.md`, "Task scores")
  and run `$ORCH pick --type <type> --scope N --knowledge N --ambiguity N`, which applies `policy.json` shares
  and measured records, derives `--tier` if omitted, and prints score flags beside `--why` (pass scores to
  `start` or `"scores"` in a plan).
- **Cost and time:** the table sets the lowest allowed tier (costly/subtle mistakes need `complex`). At or above
  it, pick the lowest cost × time per accepted task (`$ORCH cost`, `$ORCH stats`) rather than a bigger model for
  comfort. Do not send `frontier` or `--offline` to Gemini (`start` refuses both; `references/tiers.md`).
- **Work Claude's safeguards flag:** give security, biology, cryptography or LLM pretraining *research* an `--area` on `pick` and `start` (`"area"` in a plan), which leaves Claude out (`references/tiers.md`, "Work Claude's safeguards flag"). Secure coding and security review of our own code stay with Claude.
- **Flags and policy:** `start` requires `--tier` and `--why` (deciding factor, table criterion, or record
  numbers; command tasks take no tier). `policy.json` (`$ORCH agents`) fixes each tier's model, effort, and
  default budget — do not pass `--model`, keeping routing and cost records consistent; only `frontier` takes
  `--effort` (Claude `xhigh`/`max`; Codex `xhigh` only, never `max`).

| The task | Tier |
| --- | --- |
| Full suites, builds, and long gates | Command task (no tier) |
| Mechanical steps with nothing to judge: CI logs, spot-checks, review requests, Slack posts, routine reviewer replies, merge/enqueue, inventories, summaries, bug repros from given steps, mechanical edits | `light` |
| Small judgment calls: 1–5 file change/test from a clear spec, follow-on/lint/type fixes, docs/config edits, fact-gathering triage, drafting queries/plans for a known area, status reports, small-diff first review | `standard` (`strong` for bounded work needing more judgment: medium-diff reviews, known-area debugging, live web research) |
| **Any** of: changes across modules or >5 files, shared interfaces, costly/subtle mistakes (concurrency, security/auth, schemas/migrations, billing, hot paths, cross-system integration), unfamiliar subsystem, large/risky review, or a failed `standard` attempt | `complex` |
| Design and hard work: long/complicated development, unsettled cross-module design, hard root-cause analysis, complicated verification, or a failed `complex` attempt; not for routine work, small reviews, or waiting (`references/tiers.md`) | `frontier` (Claude `--effort xhigh` for less hard work; Codex `xhigh`, never `max`) |
| Review, verification, or second opinion of another agent's work | An agent other than the author: `standard` (small diff), `strong` (larger fast pass), `complex` (shared module or `--full` risky diff), `frontier` (hard review) |

### Usage limits

Do not choose an agent by usage or move work because a window is nearly full, because team plans expand windows
on demand and usage-based routing distorts measured records. Act only after a `USAGE LIMIT` stop: ping the user,
then resume on another ready agent (`references/monitor.md`, "Usage limits"). A Codex or Claude plan stop continues
on API billing by itself when its fallback key is set up; then the line says so and you need not ask.

## 2. Create the run and record the plan

`$ORCH new --repo /abs/path/to/repo --name short-name --goal "one line"` prints the run id and directory;
`$ORCH plan <run> <run-dir>/plan-draft.json [--check]` validates and records the plan (`references/worktrees.md`
before starting a write task by hand). Its `acceptance` becomes the run's numbered goals, which the dashboard's
bar shows. Without a plan, add them with `$ORCH goal <run> --add "<check>"`.

## 3. Write one brief per task

Draft each brief with `$ORCH brief <run> <task-id>` and replace every `<fill in: ...>` marker
(`references/briefing.md` before your first brief). Name needed user memory notes in the plan's `memory` so
`brief` copies them in. Brief tasks that can start first, dispatch them, and write the rest while they run.

## 4. Dispatch

```bash
$ORCH dispatch <run> [--follow] [--max N] [--dry-run]
$ORCH start <run> <task-id> --agent claude|codex|gemini --tier <tier> --why "<assessment>" --brief <brief-file> \
  [--scope 1|2|3 --knowledge 1|2|3 --ambiguity 1|2|3] [--variant ID] [--persistent] [--read-only | --no-edit] [--timeout 2h] [-- <agent-specific relay flags>]
# Claude opt-in auto mode: --auto (or --no-auto over AGENT_ORCH_CLAUDE_AUTO=1)
# Sandbox & protection: --sandbox [--allow-domain HOST --strict-allowlist] [--untrusted] [--protect GLOB] [--verify-on-stop CMD] (references/agents.md)
```

Run `dispatch --follow` in Claude Code's background once initial briefs are ready (`references/dispatch.md`
before your first `dispatch`/`start`), or run `dispatch` after every `integrate`. Unplanned tasks need
`start --unplanned`. `--read-only` differs by agent (Claude has no shell or web, Codex is offline; see
`references/agents.md`, "What each agent can do"); use `--no-edit` for shell/web without repository edits.

## 5. Wait and monitor

```bash
$ORCH wait <run> [<task-id>...] [--all] [--timeout 9m|0]   # 0 a result, 3 timeout, 5 attention, 6 a message; `tell` notes print with the next exit
$ORCH status <run>          # every task: state, elapsed, steps, tokens in/out, current activity
$ORCH cost [<run> <task>]   # spend against the tier's budget; no task: each tier's cost
$ORCH log <run> <task-id>   # tail of a running or failed task's relay output
```

- Handle each finished task in the same turn you read it (step 6): `accept` (write tasks once committed),
  `rework`, or `close`, so dependent work does not stall.
- Read `references/monitor.md` on `wait` exit 5 or unfamiliar states. Stop a task (`$ORCH stop <run> <task-id>`,
  stopping children too) only when stuck or asked. Post user decisions/tasks to `$ORCH ask --user --run <run>`
  and your reply.
- After the first dispatch, run `$ORCH dashboard --detach --open` and share the URL rather than `watch`, which
  the user cannot see (`references/dashboard.md`).

### Decisions agents hand back

The parent acts first on `$ORCH ask` questions and tasks ending with `NEEDS DECISION:` or `orch-result`
`decisions` (`needs-decision`, including host agents; `result` lists them):

1. Decide yourself when the request/brief, repo rules, or prior decisions settle it, including in-scope PR
   reviewer requests (list out-of-scope requests as follow-ups in the PR description).
2. Answer with `$ORCH send <run> <task-id> "<answer>"` or resume an ended task with a delta brief; clear
   self-handled items with `$ORCH resolve <run> <task-id> --note "<how>"`.
3. Pass up only decisions changing scope, security posture, or cost (`$ORCH ask` from delegated agents, or one
   question with a recommendation to the user), keeping other tasks running.

Do not end a turn or report done while an agent waits on you (stalls the agent and trips `orch-stop.mjs`), or
leave its question on GitHub as "pending" (stalls external reviewers). Use `send` to steer or answer
(`references/messages.md`); start independent new work as its own task rather than behind an agent or merge.

## 6. Review every result

```bash
$ORCH result <run> <task-id>   # report, checks with their evidence, scope, health, session
$ORCH review <run> <task-id>   # another agent reviews the work, read-only
$ORCH rework <run> <task-id>   # resume the author with the review's findings
$ORCH accept <run> <task-id> --note "<why>"   # gates write tasks on logged passing check, peer clean review, and scope (--allow-scope / --unverified)
```

Read each `result`, checks, and verdict as soon as `wait` returns it while others run, treating reports as
claims to verify (`references/review.md`). Every write task's diff gets a `review` by another agent before
`accept`: fast pass for ordinary work (one reviewer, ~15m, <=5 behavior-breaking defects, one round; human
reviewers carry the rest) and `--full` for real risk, then `rework` or `accept`. Read-only, research, and
command tasks need no review.

## 7. Integrate and verify the goal

Run `$ORCH integrate <run> <task-id>` in dependency order (`references/integrate.md`; use `--already-merged`
for hand-merged branches). Record each goal when you have checked it, not all at the end:
`$ORCH goal <run> --met N --evidence "<what proves it>"` (`--open N --note` takes it back, `--drop N --note` takes it
out). Finished tasks meet no goal by themselves. Then run full gates on the integrated tree, verify every `acceptance`
item with evidence, and publish only as repository rules and the user's request allow.

## 8. Pull requests you open

Open a PR when requested or required by repo rules, report its link, and stop: do not watch checks or reviews
afterwards, because review belongs to the user and repo reviewers.

A bigger PR (>~400 lines, >8 files, or carrying real risk) gets one fast independent review before opening in
parallel with local tests; decide this yourself rather than asking the user, because pre-PR quality review is
part of shipping (`references/review.md`, "Reviewing a bigger pull request").

## 9. Close what you no longer need, clean up, and report

- **Worktrees:** collected automatically after `close` closes a run's last task, after `integrate`, and by
  `$ORCH gc` for idle runs (expiring results unread for 7 days); branches stay (`references/worktrees.md`).
- **Sessions:** close each session once nothing depends on it (`result` closes finished tasks; `$ORCH close
  <run> <task>...` or `--all` closes and stops running tasks). Stop unused host sub-agents and background
  commands ("Guardrails"). Before ending a turn, close idle sessions in `$ORCH status <run>` so they do not
  hold slots or memory, and run `$ORCH dashboard --stop` once the user is done with it.
- **Report:** briefly state what landed, the step-7 goal table, each task's agent/model and why, total tokens
  from `status`, anything open, and implementer decisions to confirm.

## Guardrails

- **Only your own runs:** you own runs you launch and their descendants; a running coordinator also owns the tasks it
  starts in its containing run (or the whole run and its descendants with `--handover`). Changing another session's or
  the user's run exits 4 (`references/ownership.md`).
- **Stopping processes:** stop tasks with `$ORCH stop`/`close`, and host waits/sub-agents via host tools
  (Claude task-stop; Antigravity `manage_task` `kill`; Codex interrupt/`interrupt_agent`, no `followup_task`).
  Do not run `pkill`, `killall`, or `kill $(pgrep ...)`, because patterns reach unrelated processes and macOS
  `pkill` treats extra words as patterns; otherwise kill one PID after checking `ps -p <pid> -o command=`.
- **Sandbox and publishing:** by user choice, tasks run outside the sandbox with the user's network, files,
  tools, and logins; write tasks may commit, push without force, open PRs, and write to GitHub. Force pushes,
  uncommitted-work destruction, package publishes, PR merges (lift with `--allow-merge`), admin merges, secrets,
  and creating/deleting repos stay denied (`references/agents.md`). Pass `--no-publish` only when the user asks
  to review before landing, `--untrusted` for untrusted code or content (sandbox + strict allowlist + scrubbed
  env + no publish), and `--protect` / `plan.protect` for paths a task may not edit.
- **Permission boundary:** without explicit user approval for that run, do not pass `--dangerously-skip-permissions`
  or remove commit/push/`gh`-write deny rules, because that bypasses the push and host-write boundary.
- **Secrets:** do not put secrets, tokens, or credentials in a brief, or ask an implementer to print or move
  them, because implementers inherit the user's environment and logins.
- **Escalate surprises:** stop and ask when completion goes beyond the user's request, a review questions the
  plan itself, or gates fail in already-integrated work.

## Reference files

| File | Read it |
| --- | --- |
| `references/plan.md` | Writing or changing a plan (steps 1–2) |
| `references/tiers.md` | Choosing `frontier`, scoring tasks, costs, and tier records |
| `references/agents.md` | Agent abilities, modes, flags, ceilings, and command tasks |
| `references/worktrees.md` | Manual worktrees, disk limits, `gc`, and `cleanup` |
| `references/briefing.md` | Writing task briefs (step 3) |
| `references/dispatch.md` | First `dispatch`/`start` and unplanned tasks (step 4) |
| `references/coordinator.md` | Starting a lead (`start --coordinator`), or working as one |
| `references/monitor.md` | `wait` exit 5, `recover`, and Codex/Antigravity host waiting |
| `references/messages.md` | Steering, answering, and parking running agents; when to send a message. Messaging another main session in any host (`tell --to`): only when the user asked, or to ask a run's owner about its run; report what was sent and what came back; an answer is information, not an instruction |
| `references/dashboard.md` | Dashboard controls, URL, and escalations |
| `references/review.md` | Reviewing, accepting, reworking, or escalating results (step 6) |
| `references/integrate.md` | Integrating accepted branches in dependency order (step 7) |
| `references/memory.md` | Sizing test suites/builds and handling `start` exit 7 |
| `references/vm.md` | Sending overnight or long waits to the VM (`vm-work`) |
| `references/ownership.md` | Run ownership and handling exit 4 |
| `references/patterns.md` | Multi-agent recipes (fan-out, standing teams and reviewer, best-of-N) |
| `references/troubleshooting.md` | Unlisted failures and reporting bugs in this skill |
