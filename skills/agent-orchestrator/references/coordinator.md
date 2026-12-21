# Coordinator tasks

A coordinator is a background Claude task that runs at the main session's level, on the main
session's model. It manages a whole job (plan, dispatch, review, integrate, pull request) so the
main session stays quiet and free to answer the user.

## When to use one

Use `--coordinator` for a job with several tasks, where the main session would otherwise spend its
turns launching, waiting on, reviewing and integrating agents.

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

A retired model is replaced: a main session on Fable 5.2 gets a coordinator on Opus 5.6, at that
session's effort (`retired` in `policy.json`). Other model IDs outside `policy.json` still
run. When a model is not in `prices.json`, its cost shows as unknown rather than refusing the start.

## What the coordinator can do

Inside the coordinator, `start` and `dispatch` work as in a main session:

- Any tier on any agent, with no rank cap and no inherited model ceiling.
- The main parallel limit (8 tasks at once).
- Nesting depth and tier caps count from the coordinator as from a main session: the agents it
  starts are depth 1, run up to 6 at a time, and follow their own tier caps.
- Standing never passes down: only the coordinator's own process has it. Its wake condition
  (`park-until`) has neither its standing nor its ownership: a wake condition only tests. A command
  in it that changes a run (`start`, `close`, `accept`) is refused. Let the condition exit 0, and
  start the review, or act otherwise, once you are resumed.
- By default, while its attempt runs, a coordinator owns only the tasks it starts (`startedBy`,
  in its containing run or in runs it creates) and the runs below those tasks. `start --coordinator`
  prints one line naming its ownership scope. There, `close --all` closes only its own tasks, its
  `wait` and Stop hook track only its own tasks, and the launching session's `wait` and Stop hook
  still track the launcher's own tasks alongside the coordinator.
- Pass `--handover` (`start <run> <task> --coordinator --handover`) to hand the whole containing run
  and its descendants over to the coordinator while it runs: it can rework, start, accept, integrate
  and close that run's other tasks, including ones the launcher started before it (`close --all`
  skips only its own task, and `wait` leaves its own hold notice for the launcher). It still owns
  none of the launcher's other runs. See "Handing running tasks over".

The coordinator's brief gets a coordinator note in place of the delegated nesting note. It works
through `SKILL.md` (plan, dispatch, review, integrate, pull request, bigger-PR review), must close
its agents before finishing, and ends with a fixed hand-back.

## Handing running tasks over

By default, a task's parent is whoever started it (`startedBy`): starting `--coordinator` in a run
with existing tasks does not take over the launcher's tasks. The launcher's `wait <run>` and Stop
hook still track the launcher's own tasks plus the coordinator, while tasks the coordinator starts
report to the coordinator (and revert to the launcher if the coordinator ends, stops, or is taken
over).

To hand tasks you already started to a coordinator, start it in the same run with `--handover` and
name them in its brief (`$ORCH start <run> <task-id> --coordinator --handover ...`). Handover is
recorded on `run.json` (`handover`) and shown in `status` while the coordinator runs. It needs no
`--force`: a coordinator holds no owned path of the run's plan, so it never conflicts with the run's
tasks, and they never conflict with it. Pass `--unplanned` when the run has a plan. One coordinator
runs in a run at a time: `start` refuses a second one while the first runs, even with `--force`,
also when two starts wait for a place on the machine at once.

While a `--handover` coordinator runs (its attempt runs, is parked or is being resumed, and it was
not taken over), every other task of its run reports to it: the tasks you started before it or
beside it, and the tasks it starts.

- Their `ask` questions, finish notices and `tell` notes go to its inbox. A task that had already
  finished when it started, with its result unread, gets its finish notice sent to it once, then.
- Its `wait <run>` wakes for their unread results, and for their open questions to it or to you,
  every time until it answers them with `send`, however long ago they were asked.
- Its own Stop hook blocks its turn once for the same items, as yours does: an unread result, an
  open question, a decision it read and has not resolved.
- Your Stop hook and your `wait <run>` count only the coordinator: its result, its questions to you,
  and attention on it. `wait <run> <task>` still watches a task you name.
- The notes the tasks sent you before it started stay yours: your next `wait` prints them.

When it ends (it finishes, fails or is stopped), or you take it over, everything routes back to you
at once: the tasks' unread results, the questions they asked it that are still open, and their next
questions, notices and notes. The tasks it started in its run report to you then, too. When it runs
again, they report to it again.

The hand-over covers the coordinator's own run. A task in another run (one the coordinator or a
builder created) reports to whoever started it, as always: a task the coordinator started there
reports to the coordinator, and once the coordinator has ended its questions go to the user and its
`tell` notes are refused, until you take the coordinator over (`takeover`) or it runs again. The
coordinator's `wait` on such a run still wakes for the open questions its tasks there asked it.

A coordinator parks on the tasks it started by default. To wait on tasks it was handed, it parks with
a wake condition (`park-until`); their finish notices and questions still wake it at once.

## Limits

- **Main Claude session only.** Only a main session (depth 0) may start a coordinator. A delegated
  agent or another coordinator is refused.
- **Readable launcher model required.** If the run was not launched by Claude Code, or the main
  session's transcript has no readable model, `start` refuses and says why.
- **No `--area` on a coordinator.** It always runs Claude. Give `--area` to the tasks it starts when
  their work is research that Claude's safeguards flag (`references/tiers.md`, "Work Claude's
  safeguards flag"). Secure coding and security review of our own code need no area.
- **Still a task of its parent run.** It shows on the board and in `status` as `coordinator` with
  its model, its spend is priced by its model in `stats` and `cost`, its result returns through
  `wait` and `result`, and `stop` or `close` on it stops the tasks it started too. `takeover` does
  not (see "Taking a job back").
- **Advisory environment guards.** Depth and coordinator standing are read from the process
  environment, so these caps are advisory against a process that edits its own environment.
- **No long-lived background commands across a turn end.** Never leave a long-lived background
  command (a server, a browser) running across a turn end; run it as a command task
  (`start --agent command`), because a turn that ends on it reads no message. If a coordinator does
  end its turn on one, arriving messages interrupt and resume it at once rather than waiting on the
  main session.

## Taking a job back

Take the job back when the coordinator misbehaves (it loops, ignores steering, or spends too much),
or when the user wants the main session to run the job itself. `stop` and `close` would also stop
every task it started; `takeover` keeps them:

```bash
$ORCH takeover <run> <coordinator-task>      # alias: hijack
```

- Only the session that launched the run, or the user at a terminal, may run it, and only on a
  coordinator task. Anything else is refused and nothing changes.
- It ends the coordinator's own session and nothing else. The coordinator reads `stopped`, taken
  over, and is closed. No retry, park wake, message or `start` runs it again.
- Every task it started keeps running and is yours: in its own run, and in each run it created.
  Those runs are re-parented to you: `run.json` names your session as the launcher and keeps the
  coordinator in `takenOverFrom`. The runs below them stay as they are.
- From then on, their finish notices, `ask` questions, `tell` notes and decisions come to you, as
  from tasks you started. The questions they had already asked the coordinator are yours too. Your
  `wait <run>` wakes for all of them, including those in the re-parented runs: each open question
  wakes it until you answer with `send`, and an unread result ends it, as for your own tasks. It
  runs while any of them runs. A task the coordinator started in a run that one of its tasks created
  reports to that task.
- It prints a hand-over (`--json` gives the same data): the coordinator's last report or activity,
  its plans, each task it started (run, agent, tier, state, branch or folder), the questions they
  asked it, the messages left unread in its inbox (shown once, then marked read), and the next
  commands. Start the `wait` it names in the background, then review what it lists.
- On a coordinator that has already ended, it does the same, without the stop.

Without `takeover`, once a coordinator has ended, your first changing command in a run it created
(`start`, `send`, `rework`, `accept` and so on; not `wait`, `status` or `result`) re-parents that
run to you the same way, marked `auto` in `takenOverFrom`, and prints one line saying so. It never
does so while the coordinator still runs: use `takeover` then. When the coordinator runs again (you
resume it, or a retry or park wake does), it gets those runs back, with one line saying so; the
tasks you started there meanwhile keep reporting to you. A `takeover` is final.

Depth and tier limits do not change: each task keeps the depth and tier it was started with.
