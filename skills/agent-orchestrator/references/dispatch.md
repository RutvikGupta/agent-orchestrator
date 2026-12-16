# Dispatching and starting tasks (step 4)

Read this before your first `dispatch` or `start` in a session. Per-agent modes and flags are in
`references/agents.md`; the sandbox and publishing defaults are in `SKILL.md`, "Guardrails".

## `dispatch`

```bash
$ORCH dispatch <run> [--max N] [--dry-run] [--follow [--timeout DUR]]
```

- It starts, in plan order, every planned task whose `dependsOn` tasks are all integrated (a
  read-only dependency counts once its result is collected), up to the free slots under the
  per-run parallel limit (`references/plan.md`, "Parallel limit") and the machine-wide agent limit
  (`references/memory.md`, "Agent admission"). `--max N` starts at most N.
- Each task gets the plan's agent, tier, `why`, read-only or no-edit mode and brief; each write
  task gets a prepared worktree (`references/worktrees.md`), while read-only and `noEdit` tasks run
  in the run's repository unless a `noEdit` entry sets `"worktree": true`.
- A write task's worktree starts from the run's base commit. Once the task has prerequisites, it
  starts from the head of the branch they were integrated into, which must contain every
  prerequisite's merge. When no branch does, `dispatch` refuses the task and tells you to merge
  their branches together.
- A task that already has a worktree keeps it, and is refused when that worktree lacks a
  prerequisite's work.
- It refuses a task whose brief is missing or still has a `<fill in: ...>` marker, or whose plan
  entry has no valid tier. It starts the others and exits 1.
- A ready task that shares an owned path or a resource with a running task waits. It is listed,
  not refused, and starts on a later `dispatch`.
- A ready agent task that the machine cannot take now waits too: the machine-wide agent limit is
  reached, available memory is low, macOS memory pressure is critical, or another start held the
  machine-wide lock for three seconds. It is listed as `ready, waiting <task>: <reason>`, never as
  a failure, and `dispatch` does not exit 1 for it. A later `dispatch`, or `dispatch --follow`,
  starts it when there is room. After a busy lock, the wave's other agent tasks wait for the same
  reason without being tried. Command tasks are not checked.
- It lists the tasks still blocked and what each waits on.
- `--dry-run` lists what it would start.
- Work starts as soon as its prerequisites land; there are no waves.

### `dispatch --follow`

`--follow` stays after the first start. It waits for the running planned tasks and starts each
next task as its prerequisites are integrated. It blocks, so in Claude Code run it in the
background as you run `wait` (`SKILL.md`, "Setup"). The `Stop` hook still wants a live `wait` on
the run. A Codex orchestrator, whose shell calls time out, runs `dispatch --follow --timeout 9m`
and repeats the call while it exits 3, as it does with `wait`.

- It returns when one of these happens:
  - the plan is complete: every planned task is integrated;
  - a task newly needs you: it is ready for review, or accepted and waiting to integrate, it handed
    back a decision, it failed, or it needs other attention as in `wait`
    (`references/monitor.md`, "What wakes `wait`");
  - a planned task could not be started (brief, tier or start point), which exits 1;
  - nothing runs and nothing it can start is left;
  - `--timeout DUR` passed, which exits 3 with tasks still running: run it again to keep following
    (`0` or no `--timeout` stays);
  - in a delegated agent, a finish notice about one of the run's tasks reaches its inbox.
- It prints each task that needs you with the command to run next. A failure exits 1.
- Problems that were there when it began are listed, but do not stop it while work runs.
- It does not review, accept or integrate. Handle what it names, then run it again. When you
  integrate a task while it runs, it starts that task's dependents without a restart.
- Like `wait`, it retries transient failures (`references/monitor.md`, "Automatic retry") and
  restarts the watcher of a parked task that has died.
- It stays while ready tasks wait for the machine, even when none of the run's tasks runs, and
  starts them as room appears. It prints the waiting reasons when they change.
- `--max N` caps how many planned tasks run at once, a retried task included, instead of how many
  one call starts. Other tasks still count against the parallel limit and the machine limit.
- With `--dry-run`, `--follow` does nothing extra.

## `start`

`SKILL.md` step 4 says which tasks to start by hand; Codex defaults to live search when
Firecrawl is preferred and the task is online. Claude web research needs `--no-edit` (not `--read-only`, which
has no web or shell).

- `start` runs the agent's delegate relay (`antigravity-delegate/scripts/relay.mjs` for Gemini) as a detached background process
  and returns at once.
- It looks for the relay in the folder that holds this skill, then `~/.agents/skills`,
  `~/.claude/skills` and `~/.codex/skills`. `AGENT_ORCH_SKILLS_DIR` replaces that search path.
- The task's artifacts go to `<run-dir>/tasks/<task-id>/attempt-<n>/`.
- `--timeout` bounds the task (`references/agents.md`, "Cost and limits", gives sizes).
- `--persistent` opts a Codex `complex` task into Persistent mode (`--effort persistent`, never
  flagged `silent` or `held` while alive; refused elsewhere and on older Codex CLIs; carried over
  to follow-up attempts). `dispatch` passes `"persistent": true` from the plan (`references/agents.md`, "Codex Persistent mode").
- `--read-only` means: Claude plan mode (Read, Glob, and Grep only, no shell or web); Codex shell commands in an offline read-only sandbox; Gemini runs on Antigravity with file-tool writes denied and shell commands allowed (no commits, pushes, or gh writes; reports readOnlyViolation).
- `start` also checks the machine for an agent task (below, "Machine limit"). `--wait [DUR]` waits
  for room instead of failing.
- Flags after `--` go to the relay unchanged; `relay.mjs --help` lists them. Common ones: Codex
  `--network-access` and `--web-search live`; Claude `--max-turns 60` and `--max-budget-usd 10`;
  Gemini `--deny RULE` and `--allow RULE`.
- Never brief a task to open, connect to, or raise a visible browser window: use a hidden
  (headless) browser only, and a hook refuses these in delegated tasks.

### Plan checks

In a run with a plan, the first start of a task is checked against it. `start` refuses a task that:

- waits on a `dependsOn` task that is not integrated;
- shares an owned path or a resource with a running task, by the rule `plan` uses. A write task
  that the plan does not name owns the whole repository; a read-only or `--no-edit` one owns
  nothing;
- is not in the plan.

Pass `--force` to skip the first two checks. For the third, pass `--unplanned`, which records the
task as an exception. `--force` does not imply it. A command task that the plan does not name needs
`--unplanned` too. `--force` never skips the machine limit (below).

- Later attempts of a task (a resume, a rework, a retry) skip these checks.
- A parked task or a command task reserves nothing.

### Machine limit

Besides the per-run parallel limit, `start` refuses a Claude, Codex or Gemini agent when the machine is
full. The details are in `references/memory.md`, "Agent admission".

- The limit is `AGENT_ORCH_MAX_TOTAL` live agents across all runs (default 75% of RAM in GiB, at
  least 4). Available memory must not be below `AGENT_ORCH_MIN_FREE_AGENT` (default `1.5GB`), and
  macOS memory pressure must not be critical.
- `AGENT_ORCH_MAX_TOTAL=0` turns off the count, and the memory checks too unless
  `AGENT_ORCH_MIN_FREE_AGENT` is set. Set `AGENT_ORCH_MIN_FREE_AGENT` to keep the memory checks
  with the count off.
- A refusal exits 7 and starts nothing. So does a start that cannot take the machine-wide lock
  within 30 seconds, because another start holds it. `--force` cannot bypass either. A command task
  is never checked.
- A malformed `AGENT_ORCH_MAX_TOTAL` or `AGENT_ORCH_MIN_FREE_AGENT` is a usage error: `start`,
  `dispatch` and `agents` exit 2.
- A resume or a rework is checked like a new start. The replacement of an agent that ended (a parked
  task that its watcher resumes, a retry, an interrupt) skips the count limit but never starts
  while memory is critically low.
- `start --wait [DUR]` retries every few seconds, for 10 minutes by default. It starts the task as
  soon as there is room, and exits 7 without starting it when `DUR` expires.
- `$ORCH wait <run> <task-id>` waits for an existing task to finish, which frees a place.
- `$ORCH agents` shows the running count, the limit and the available memory.

## Why never your host's own sub-agent tool

Codex's `spawn_agent` and Claude Code's Agent tool skip the model policy, `--why`, the parallel
limit, the machine-wide agent limit, and worktree isolation. A Codex `spawn_agent` with
`fork_turns: "all"` also copies your whole conversation into a session on your own model.
