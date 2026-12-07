# Coordinator tasks

A coordinator is a background Claude task that runs at the main session's level, on the main
session's model. It manages a whole job (plan, dispatch, review, integrate, pull request) so the
main session stays quiet and free to answer the user.

## When to use one

A coordinator is the default for every job with two or more tasks started from a main Claude Code
session: issue work, a feature, a fix with its tests and review. Otherwise the main session spends
its turns launching, waiting on, reviewing and integrating agents, and what the user needs gets
buried. Hand the job over as soon as you see it needs more than one task, before you write a plan:
the coordinator plans it. `plan` prints a reminder when a main session records two or more tasks.

Manage the tasks yourself only when the user asks you to, or when `start --coordinator` refuses
(a Codex main session, or no readable model).

Never use a coordinator for a single task. One task sent to one agent needs no middleman: run it
directly with `start --agent ... --tier ...`.

## How the main session works with a coordinator

1. Create the run with `$ORCH new` and write the job brief.
2. Start the coordinator:

```bash
$ORCH start <run> <task-id> --coordinator --why "<why this multi-task job uses a coordinator>" --brief <brief-file>
```

3. Keep one background `$ORCH wait <run> --timeout 0` running in Claude Code.
4. Stay quiet while it works. Relay the user's steering or answers to it with
   `$ORCH send <run> <task-id> "<message>"` (or `--steer` to interrupt it).
5. Show the user only what needs them: a decision the coordinator passed up, or its short hand-back
   when it finishes (pull request link, what was tested and the result, decisions for the user, and
   any step only the main session can do).

## Model rule

Do not pass `--agent`, `--tier`, `--model` or `--effort` with `--coordinator`; `start` refuses them.

`start` reads the launching main Claude Code session's current model (and effort, when recorded)
from that session's transcript. It resolves the model again on every new attempt: `start`, resume,
`rework`, automatic retry, park wake, and a message that interrupts and resumes the coordinator. If
you switch the main session's model with `/model`, the coordinator picks up the new model at its
next attempt. Each attempt's model is saved in `task.json` (`attemptModels`).

Model IDs outside `policy.json` still run. When a model is not in `prices.json`, its cost shows as
unknown rather than refusing the start.

## What the coordinator can do

Inside the coordinator, `start` and `dispatch` work as in a main session:

- Any tier on any agent, with no rank cap and no inherited model ceiling.
- The main parallel limit (8 tasks at once).
- Nesting depth and tier caps count from the coordinator as from a main session: the agents it
  starts are depth 1, run up to 6 at a time, and follow their own tier caps.
- Standing never passes down: only the coordinator's own process has it.

The coordinator's brief gets a coordinator note in place of the delegated nesting note. It works
through `SKILL.md` (plan, dispatch, review, integrate, pull request, bigger-PR review), must close
its agents before finishing, and ends with a fixed hand-back.

## Limits

- **Main Claude session only.** Only a main session (depth 0) may start a coordinator. A delegated
  agent or another coordinator is refused.
- **Readable launcher model required.** If the run was not launched by Claude Code, or the main
  session's transcript has no readable model, `start` refuses and says why.
- **Still a task of its parent run.** It shows on the board and in `status` as `coordinator` with
  its model, its spend is priced by its model in `stats` and `cost`, its result returns through
  `wait` and `result`, and `stop` or `close` on it stops the tasks it started too.
- **Advisory environment guards.** Depth and coordinator standing are read from the process
  environment, so these caps are advisory against a process that edits its own environment.
- **No long-lived background commands across a turn end.** Never leave a long-lived background
  command (a server, a browser) running across a turn end; run it as a command task
  (`start --agent command`), because a turn that ends on it reads no message. If a coordinator does
  end its turn on one, arriving messages interrupt and resume it at once rather than waiting on the
  main session.
