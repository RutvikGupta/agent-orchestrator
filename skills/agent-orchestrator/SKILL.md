---
name: agent-orchestrator
description: >-
  Orchestrate coding work across Claude Code (`claude`), OpenAI Codex (`codex`) and Gemini through Antigravity (`agy`),
  running from Claude Code, Codex or Antigravity: plan the work as data, run up to 8 tasks at once as background agent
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

You are the **orchestrator**: you plan the user's request as tasks, brief each to an **implementer**
session (Claude Code, Codex or Gemini) running in the background, route its review, and integrate
it. Implementers see only your brief and their folder; you own plan, briefs, acceptance and merge. **Goal first, and fast:** at every step take the shortest path to the user's verified result, start independent work at once, and drop what does not serve the goal (`references/plan.md`, "Goal first").

## Delegate well

**A main session or coordinator delegates by default:** while any agent of yours runs, you are a
manager only — plan, brief, decide, answer the user, read results and integrate. No inline edits,
gates, diff reading or reviews in that time; each becomes a task (a command task for a gate), and
never queue tasks to do yourself. The few-minute exception is judged on the sum, not per step: it
covers one small edit when nothing else runs or waits in queue; a second inline step becomes a task.
Reviewing an agent's work and fixing an agent's diff are never yours, however small: `review` puts
another agent on it, and `rework` sends the findings to the author.

**A delegated agent does its own task itself** and delegates only where it pays (3–10x token cost).
These rules hold at every level:

- **Delegate where it pays:** parallel parts, research, large reads
  to summarize, another model's review, or verifying costly work. Check break-even if unsure (`references/tiers.md`, "Return on cost").
- **Run only focused tests taking a few minutes at most in the foreground.** Full suites, builds and longer gates always use command tasks (see `references/memory.md`, "Keep test runs small").
- **Keep your context lean.** Have a `light` or `standard` task summarize large code, logs, diffs
  or query output; read its short result and evidence paths, never an agent's transcript (later
  calls re-read it). Keep run state (requirements, decisions, task ids, next steps) in a file.
- **Before each start, pass the delegation test:** know what the task owns, what context it skips,
  and how its result is checked (`check`; without one, keep the task small). Keep coupled work with
  one owner, and give goal, done criteria, scope, your brief's constraints and gates.
- **Delegate work, never waiting.** A command, or a wait then fixed commands (sync, then trigger),
  needs no model: run one command task (`$ORCH start <run> <task> --agent command --why "..." -- <argv>`;
  `references/agents.md`, "Command tasks"), never an agent. A wait that must judge parks (`$ORCH
  park-until -- <command>`, last line `PARKED: waits for <what>`; `references/messages.md`), never sleeps.
- **Work outliving this machine's wake time goes to the user's VM** (`vm-work` skill): overnight or
  multi-hour jobs, waits for a time or event, or tasks with no room here (`start` exits 7). Never
  leave them running locally. Ask for agent and tier first, follow them with `remote-follow`, and **read `references/vm.md` before sending.**
- **Start every agent through `$ORCH start` or `dispatch`,** never your host's sub-agent tool
  (Codex `spawn_agent`, Claude `Agent`, Antigravity `invoke_subagent` or `define_subagent`) or a script running `claude -p`, `codex exec` or `agy -p`:
  only then does it hit the board, use your tier and report back. Scripts starting agents run as command tasks (`references/agents.md`, "Model ceilings").
- **Size each piece on its own** ("Choose the agent and model"), never by its parent's tier; tell
  agents with independent parts or slow side work to delegate them (`start` appends how).
- **Use a coordinator** (`$ORCH start <run> <task> --coordinator`) from a main session (depth 0)
  for multi-task jobs so it stays quiet; never for one task (`references/coordinator.md`). `$ORCH takeover <run> <task>` keeps tasks running.

**Inside a delegated agent** (`AGENT_ORCH_DEPTH` is set, and not a coordinator), also:

- **Never forward your whole task to one agent:** split it, or do a tightly coupled edit yourself.
  (A main session or coordinator may hand a whole task to one agent.)
- **Never hand your task to a stronger model,** directly or via a script; use `$ORCH ask` or
  `NEEDS DECISION:`. `start` refuses tiers above your `rank` in `policy.json`. (A main session or coordinator starts any tier.)
- Have your agents' write tasks reviewed, integrate and close their work before finishing, and cover it in your report.

## Setup

`<skill-dir>` is the folder holding the `SKILL.md` you read (its parent directory, or `~/.agents/skills/agent-orchestrator` if no path was shown). Once per session:

```bash
ORCH="node <skill-dir>/scripts/orch.mjs"     # write the expanded path in each command
$ORCH agents --refresh                        # which agents are ready (READY yes), and their usage limits
```

- **Claude Code as orchestrator.** `start` and `dispatch` return at once. Run `$ORCH wait <run>
  --timeout 0` with the Bash tool's `run_in_background: true`, keep working, and when it exits,
  handle what it names (steps 5 and 6) and start it again. Keep one `wait` per run; never
  `sleep`-poll or start it with `&`, `nohup` or `disown`. While tasks run, never open a question
  dialog or stop to wait for the user: ask in your reply and go on (`references/monitor.md`).
- **Codex as orchestrator.** Before your first `$ORCH` command, read `references/monitor.md`,
  "Waiting from Codex": every command runs outside the sandbox, and you wait in 9-minute calls.
- **Antigravity (agy) as orchestrator.** Before your first `$ORCH` command, read `references/monitor.md`,
  "Waiting from Antigravity": run commands outside the terminal sandbox with a scoped allow rule, and keep one background `wait <run> --timeout 0`.
- **Skill changes and bugs.** When a command prints that the skill changed, read again what it
  names, then run `$ORCH skill --loaded` (`references/monitor.md`). Report a bug in this skill to
  the session that maintains it; do not edit the skill (`references/troubleshooting.md`).
- **Recover first.** After a restart, a context compaction, or any doubt about what runs, run
  `$ORCH recover [<run>] [--all]` and act on it before you dispatch anything.

## 1. Plan

Read the repo's `AGENTS.md`, `CLAUDE.md`, test docs, and touched code. **Before you write the plan,
read `references/plan.md`, "How to split the work".** Write it as data, with `acceptance` and one
entry per task, and show the user its tasks in a few lines. Dispatch without asking unless the plan
changes scope, the user asked to approve it, or no agent is ready.

### Choose the agent and model

Assess each task to choose its agent and tier, and again after each failure and plan change. Never
prefer an agent because it is the CLI you run in, and none is the default.

- **The user's choice wins:** use the agent the user named for a task, and treat a split they
  proposed as a starting point (say where you change it). The model policy still applies.
- **Between agents, compare records.** When the task's abilities (`references/agents.md`, "What each
  agent can do") and the user's choice leave more than one agent, compare them at the task's tier in
  `$ORCH stats` ("By agent, tier and task type"): each agent is scored for this kind of task:
  its model's public benchmark to start with, giving way to its own first-try record here as that
  grows. The best score gets 50% of the tasks, the next 30%, the last 20%, whatever the cost; `pick`
  names whose turn it is.
- **Pinned coding shares.** For implementation, debugging and code review (`codingFirst` in
  `policy.json`, user's choice): at `complex`, Codex astra takes 45%, Gemini Neon 40%, Claude Opus
  15%; at `strong`, Neon takes 60% and the others split 40% by score. Never Gemini for
  `frontier` work or `--offline` (`references/tiers.md`).
- **Score each task** on `scope` (how much it touches), `knowledge` (what must be known beyond the brief), and `ambiguity` (how settled the answer is), each 1 to 3 (3×3 anchors and tier mapping: `references/tiers.md`, "Task scores"). Pass `--scope N --knowledge N --ambiguity N` to `$ORCH pick --type <type>` (applies the rule above, derives the tier without `--tier` or notes disagreement, and prints score flags beside `--why`) and to `start` (or `"scores"` in a plan).
- **Weigh cost against complexity.** The table sets the lowest tier the task's complexity allows
  (costly or subtle mistakes need `complex`). At or above it, take the tier and agent with the lowest
  cost and time per accepted task (`$ORCH cost` and `$ORCH stats`), never a bigger model for comfort. In November
  2026, per accepted task, Opus cost 5 times Sonnet; Codex `standard`, 1/14.
- `start` requires `--tier` and `--why`: one line on the deciding factor, such as `"light: mechanical rename"`; for `complex` or `frontier` the table's criterion; between agents the
  numbers that decided it, or "Gemini's first coding tasks of this kind". A command task takes no tier.
- `policy.json` fixes each tier's model, effort and default budget (never pass `--model`); only
  `frontier` takes `--effort` (`medium` or `high`). Prices, costs and records: `references/tiers.md`.

| The task | Tier |
| --- | --- |
| Full suites, builds and long gates | Command task (no tier) |
| Mechanical steps with nothing to judge: fetch CI results or logs, spot-checks, review requests, Slack posts, routine reviewer replies, merge or enqueue; inventories, summaries, reproducing a bug from given steps, mechanical edits | `light` (Codex: astra `low`, Gemini: Hydrogen) |
| Small judgment calls: a change or test from a clear spec in 1 to 5 files, follow-on fixes, lint or type fixes, docs and config edits; fact-gathering investigations and triage; drafting queries, permission requests and plans for a known area; status reports; a first review of a small diff | `standard` (Codex: astra `low`, Gemini: Hydrogen); `strong` for bounded work that needs more judgment (reviews of medium diffs, debugging in a known area, live web research): Claude Opus `high`, Codex astra `medium`, Gemini Neon |
| **Any** of: implementation across several modules or more than about 5 files, or an interface other code depends on; costly or subtle mistakes (concurrency, security or authentication, data migrations or schemas, billing, performance-critical paths, integration between systems); a large, unfamiliar subsystem; an independent review of a large or risky diff; a failed `standard` attempt | `complex` (Codex: astra `high`, Gemini: Neon) |
| Design and difficult work: complicated or long development, an unsettled design across modules, hard investigation or root-cause analysis, verification of complicated work, a failed `complex` attempt. Never routine or mechanical work, small reviews or waiting. Read `references/tiers.md` before you choose it | Claude `frontier` (`--effort medium` for less hard work) |
| A review, verification or second opinion of another agent's work | An agent other than the author: `standard` for a small diff, `strong` for a larger fast pass, `complex` for a shared module or `--full` risky diff, `frontier` when the review itself is difficult |

### Usage limits

Never choose by usage or move work because a window is nearly used. Act only after a task stops on a
usage limit: ping the user, then resume on another ready agent. Follow `references/monitor.md`,
"Usage limits" for the complete rules.

## 2. Create the run and record the plan

`$ORCH new --repo /abs/path/to/repo --name short-name --goal "one line"` prints the run id and
directory; `$ORCH plan <run> <run-dir>/plan-draft.json [--check]` validates the plan and records it;
fix what it reports. **Before a write task you start by hand, read `references/worktrees.md`.**

## 3. Write one brief per task

**Before you write your first brief in a session, read `references/briefing.md`.** Draft each with
`$ORCH brief <run> <task-id>` and replace every `<fill in: ...>` marker. No agent has your memory of
the user: name the notes a task needs in the plan's `memory`, and `brief` copies them in. Brief the tasks that can
start first, dispatch them, and write the others while they run.

## 4. Dispatch

```bash
$ORCH dispatch <run> [--follow] [--max N] [--dry-run]
$ORCH start <run> <task-id> --agent claude|codex|gemini --tier <tier> --why "<assessment>" --brief <brief-file> \
  [--scope 1|2|3 --knowledge 1|2|3 --ambiguity 1|2|3] [--persistent] [--read-only | --no-edit] [--timeout 2h] [-- <agent-specific relay flags>]
# Claude opt-in auto mode: pass --auto (or --no-auto over AGENT_ORCH_CLAUDE_AUTO=1); see references/agents.md
```

**Before your first `dispatch` or `start` in a session, read `references/dispatch.md`.** Once the
first briefs are written, run `dispatch --follow` in Claude Code's background: it starts each task as
its prerequisites are integrated, and returns when the plan is done or a task needs you. Otherwise
run `dispatch` after every `integrate`. A task the plan omits needs `start --unplanned`. `--read-only` means: Claude plan mode (Read, Glob, and Grep only, no shell or web); Codex shell commands in an offline read-only sandbox; Gemini runs on Antigravity with file-tool writes denied and shell commands allowed (no commits, pushes, or gh writes; reports readOnlyViolation).

## 5. Wait and monitor

```bash
$ORCH wait <run> [<task-id>...] [--all] [--timeout 9m|0]   # 0 a result, 3 timeout, 5 attention, 6 a message; `tell` notes print with the next exit
$ORCH status <run>          # every task: state, elapsed, steps, tokens in/out, current activity
$ORCH cost [<run> <task>]   # spend against the tier's budget; no task: each tier's cost
$ORCH log <run> <task-id>   # tail of a running or failed task's relay output
```

- **Handle each finished task in the same turn you read it** (step 6): `accept` it (a write task
  once its work is committed), `rework` it, or `close` it. Leave none waiting.
- **When `wait` exits 5, or shows a state you do not know, read `references/monitor.md`.** Stop a
  task (`$ORCH stop <run> <task-id>`, stopping its children too) only when stuck or asked. Post
  decisions and user tasks to the inbox (`$ORCH ask --user --run <run>`) as well as in your reply.
- After the first dispatch, run `$ORCH dashboard --detach --open` and give the URL (never `watch`,
  which the user cannot see); read `references/dashboard.md` when asked about it or on escalation.

### Decisions agents hand back

**The parent acts first:** handle what your agents send before your own next step. A question from
`$ORCH ask` waits on you, and so does a task that ends with `NEEDS DECISION:` or lists `decisions` in
its `orch-result` (`needs-decision`, also for your host's own agents; `result` lists them). For each:

1. Decide it yourself when the user's request (or your brief), the repository's rules, or earlier
   decisions settle it, including a reviewer's request within the pull request's scope. An
   out-of-scope request is a follow-up, listed in the pull request description.
2. Answer with `$ORCH send <run> <task-id> "<answer>"`, or resume an ended task with it as a delta
   brief. If you handled it yourself, `$ORCH resolve <run> <task-id> --note "<how>"` clears it.
3. Pass up only a decision that changes the scope, the security posture, or the cost: at once with
   `$ORCH ask` from a delegated agent, or as one question with your recommendation to the user. Keep
   every other task going, and pass the answer down as soon as it comes.

Never end your turn or report done while an agent waits on you, or leave its question on GitHub in
a reply that says "pending". **Before you steer or message an agent, read `references/messages.md`:** `send` steers or answers; independent new work starts now as its own task, never behind an agent or a merge.

## 6. Review every result

```bash
$ORCH result <run> <task-id>   # report, checks with their evidence, scope, health, session
$ORCH review <run> <task-id>   # another agent reviews the work, read-only
$ORCH rework <run> <task-id>   # resume the author with the review's findings
$ORCH accept <run> <task-id> --note "<why>"   # refuses a passing check whose latest run failed
```

**Before you review a result, read `references/review.md`.** Read each `result`, its checks and the
verdict as soon as `wait` returns it, while the others run, treating its report as claims to check.
Every write task's diff gets a `review` by an agent other than its author before `accept`: a fast pass
for ordinary work (one reviewer, about 15 minutes, at most 5 behavior-breaking defects, one round;
human reviewers carry the rest) and `--full` for a real risk, then `rework` or `accept`. Tasks that
change nothing (read-only, research, command tasks) need no review.

## 7. Integrate and verify the goal

**Before you integrate, read `references/integrate.md`.** Run `$ORCH integrate <run> <task-id>` in
dependency order (a branch merged by hand: `--already-merged`, which `status` names). Then run the
full gates on the integrated tree, verify every `acceptance` item with evidence, and publish only as
the repository's rules and the user's request allow.

## 8. Pull requests you open

Open a pull request when the user's request or the repository's rules call for one, and report its
link. Then the task is done: never watch its checks or reviews afterwards. Its review belongs to the
user and the repository's own reviewers.

**A bigger pull request gets a fast independent review first, as part of your work.** You judge
whether it warrants one (over ~400 lines or 8 files, or a real risk); never ask the user. Run one
fast-pass reviewer in parallel with local tests (`review --full` and the user's review method only
for a real risk or when asked), fix confirmed defects, paste human-reviewer notes into the PR, and
reflect in at most three lines: **read `references/review.md`, "Reviewing a bigger pull request".**

## 9. Close what you no longer need, clean up, and report

- **Worktrees are collected for you:** after `close` closes a run's last task, after `integrate`,
  and by `$ORCH gc` for idle runs, which also expires results unread for 7 days. Branches stay.
  Before `gc` or `cleanup`, or to restore a collected folder, read `references/worktrees.md`.
- Close each session as soon as nothing depends on it. `result` closes a finished task (a resume
  opens it again); `$ORCH close <run> <task>...` (or `--all`) closes one, and stops it if it runs.
- Stop your host's own sub-agents and background commands you no longer need ("Guardrails").
- **Before you end a turn,** close every session that `$ORCH status <run>` shows with no reason to
  run. Run `$ORCH dashboard --stop` once the user is done with the dashboard.
- Report briefly: what landed, the goal table from step 7, which agent and model did each task and
  why, total tokens from `status`, anything still open, and implementer decisions to confirm.

## Guardrails

- **Only your own runs.** You own runs you launch and their descendants. A running coordinator also
  owns its containing run and its descendants. Commands that change another session's or the user's
  run refuse with exit 4. Before you act on a run you did not launch, after an exit 4, or when you find
  you changed another session's task, read `references/ownership.md`.
- **Stopping processes.** Stop a task with `$ORCH stop` or `close`, and a background `wait` or
  host sub-agent by the host's means: the task-stop tool in Claude Code; `manage_task` `kill` in
  Antigravity; in Codex, an interrupt or `interrupt_agent` (then no `followup_task`). Never run `pkill`, `killall` or `kill
  $(pgrep ...)`: a pattern reaches processes you did not start, and macOS `pkill` reads every later
  word as another pattern. Otherwise kill one PID, confirmed first with `ps -p <pid> -o command=`.
- **Sandbox and publishing.** By the user's choice, tasks run outside the sandbox, with the user's
  network, files, tools and logins, and a write task may commit, push without force, open pull
  requests, and write to GitHub. Force pushes, admin merges, secrets, and creating or deleting
  repositories stay denied (`references/agents.md`). Pass `--no-publish` only when the user asks to
  review work before it lands, and `--sandbox` for untrusted input (an outsider's branch).
- Without the user's explicit approval for that run, never pass `--dangerously-skip-permissions` or
  remove the deny rules on commits, pushes and `gh` writes.
- Never put secrets, tokens or credentials in a brief, or ask an implementer to print or move them:
  implementers inherit the user's environment and logins.
- Stop and ask when correct completion requires going beyond the user's request, when a review calls
  the plan itself into question, or when the gates fail in already-integrated work.

## Reference files

| File | Read it |
| --- | --- |
| `references/plan.md` | Before you write or change a plan (steps 1 and 2) |
| `references/tiers.md` | Before you choose Claude `frontier` or between the agents, or when cost, the models or a tier's measured results bear on a choice |
| `references/agents.md` | Before you brief or start an agent whose abilities, modes, flags or model ceiling matter, and before your first command task |
| `references/worktrees.md` | Before you start a write task by hand, when a gate fails in a worktree or a task's folder is gone, and before `gc` or `cleanup`; a worktree is refused while free disk is under `AGENT_ORCH_MIN_FREE_DISK` (15GB), after an automatic collection, so remove any worktree you make by hand as soon as you are done |
| `references/briefing.md` | Before you write your first brief in a session (step 3) |
| `references/dispatch.md` | Before your first `dispatch` or `start` in a session, and when `start` refuses a task the plan does not allow (step 4) |
| `references/coordinator.md` | Before you start a coordinator task (`start --coordinator`) to hand a multi-task job off so the main session stays quiet |
| `references/monitor.md` | When `wait` exits 5, or shows a state you do not know (step 5); after `recover`, to read its summary; in Codex or Antigravity, before your first command |
| `references/messages.md` | Before you steer or message a running agent, or answer one |
| `references/dashboard.md` | When the user asks about the dashboard, or it escalates an item |
| `references/review.md` | Before you review, accept, rework or escalate a result (step 6) |
| `references/integrate.md` | Before you integrate (step 7) |
| `references/memory.md` | Before scheduling test suites, builds or containers; when `start` exits 7 (the machine is full or short of memory: `wait`, or `start --wait`) |
| `references/vm.md` | Before you send a task or a session to the user's VM: overnight or multi-hour work, a wait that may outlast this machine being awake, or no room here (needs the `vm-work` skill) |
| `references/ownership.md` | Before you act on a run you did not launch, after an exit 4, or when you changed another session's task |
| `references/patterns.md` | When you plan a parallel build, a second opinion, an implement-review-fix loop, competing debugging hypotheses, a research fan-out, a long sequential queue, best of N on a cheap tier, or a team of reviewers for a large or risky diff |
| `references/troubleshooting.md` | When a command, task or gate fails in a way the step you are on does not cover, and when you find a bug in this skill |
