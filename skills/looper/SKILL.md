---
name: looper
description: >-
  Run one standing background agent that keeps removing what slows agents down: each pass it finds the
  biggest time loss across recent agent runs, measures it, fixes the cause, proves the new time, and
  makes the slow path hard to fall into again. Its milestone mode works through many items to a finish line.
  Use only when the user asks for a looper, for an agent that continuously speeds up agents, tests, builds
  or tooling, or to work through a milestone or another big, long-running goal. For one known slow command,
  fix it as an ordinary task. For a daily clean-up with metrics, use the daily-sweep skill.
license: MIT
compatibility: >-
  Node 18+, git, and the agent-orchestrator skill with its Antigravity (`agy`) or Codex relay
  installed and logged in.
metadata:
  version: 0.2.0
---

# Looper

The looper is one background task that removes the biggest cause of lost agent time, again and again, until its end.
`$ORCH` is the orchestrator's command (agent-orchestrator `SKILL.md`, "Setup"). For a milestone or another big goal
with a finish line, follow `references/milestone.md` instead.

## Start it (main session)

Start a looper only when the user asked for one and `$ORCH runs` shows none running. Start a second one only for
a different area, such as another repository, and name the area in both.

```bash
$ORCH new --repo /abs/path/to/repo --name looper --goal "Remove what slows agents down: <area>"
git -C /abs/path/to/repo fetch origin
$ORCH worktree <run> looper --from origin/<default>
$ORCH start <run> looper --agent gemini --tier complex --why "standing looper for <area>" --brief <brief-file>
```

Use `--agent codex --tier complex` when `$ORCH agents` does not show Gemini as ready. The brief says:

- Read this skill (give its path) and follow "Each pass". Keep notes in `<run-dir>/notes.md` (full path).
- The area, its repositories, and how each one accepts a change: gates, who reviews, who may merge.
- The end: a time or a budget. When the user gave none, 4 hours from the start.
- You may start command tasks, fix workers and reviewers in runs of your own.

Keep `$ORCH wait <run> --timeout 0` in the background. When the looper asks to be restarted, answer `yes`;
once it ends with `FRESH SESSION`, run the same `start` command again, without `--session`. After a failure,
read `$ORCH result <run> looper`, then do the same. After a second failure in a row, do not restart it: fix the
cause first, or post one card with the failure. Stop it with `$ORCH stop <run> looper`, only when the user asks.

## Each pass (looper)

Read the notes file first, every time. Finish or drop what "Now" lists before you pick something new.

1. **Look.** Run `$ORCH slow`, then `$ORCH recover --all` for the runs of the last day. For the top
   entries, read `$ORCH status <run>` and `$ORCH log <run> <task>` of the task each entry names.
2. **Pick one thing:** the one that costs agents the most time per day, counting every agent that hits
   it. Skip what the notes rule out, and time spent waiting for a person.
3. **Measure it.** Run the slow step three times the way agents run it, and note the median. For a step longer than
   5 minutes, one run is enough when it agrees with the records within about 10%. For a wait or a repeated failure,
   count how often it happened and what it cost.
4. **Fix the cause,** not the symptom, with the smallest change. Look first for the script, cache or
   setting that already does it.
5. **Prove it.** Measure again in the same way. Tests must still run the same number of checks. If the
   time did not drop clearly, drop the change and note why.
6. **Close the slow path.** Give agents the fast way without their knowing: a faster default, a guard that refuses the
   slow command and names the fast one, a cached step, or a line in the repository's recipe (agent-orchestrator
   `references/worktrees.md`). Use `$ORCH lesson` for a trap that code cannot prevent, not a message to remember.
7. **Log one line** in the notes file, then park.

### How a fix lands

Every change goes through its repository's normal path, also a change to the orchestrator itself. Create a run of your
own for that repository (`$ORCH new --repo ...`) and reuse it for later fixes.

- Give each fix its own task and worktree on the newest code: `git fetch origin` there, then `$ORCH worktree <own-run>
  <fix> --from origin/<default>`. `start` a worker at the lightest tier that can do it, with your measurement.
- Have another agent review it (`$ORCH review <own-run> <fix>`), then `rework` or `accept`. Close finished tasks.
- Land it by that repository's merge rules. Where a person must approve, open the pull request, log its link, and go on.

### Park until the next pass

```bash
$ORCH park-until --every 5m --for 20m --why "the next pass" -- false
```

Then end your turn with `PARKED: waits for the next pass` and outcome `parked`. A watcher with no model wakes you
when `--for` has passed (`false` never succeeds), or sooner when a task of yours finishes or a message arrives.
When a result woke you, handle it, then finish the pass it belongs to.

The wait is 20 minutes. When nothing left is worth more than about 5 minutes a day, log that and double it: 40m, 80m,
then at most 2h. Go back to 20m after a pass that finds something to fix. Never park past the end.

After about 12 passes, or once your context was compacted, run `$ORCH ask "My session is long. Will you restart me
now?" --options "yes|no"` when none of your tasks runs, and park as usual. Only after a `yes`, bring the notes up to
date and end with `FRESH SESSION` as the first line and outcome `done`. With no answer, go on and ask again later.

Nothing to fix means a longer wait. Only the end stops you: at the end time, or once the budget is spent (`$ORCH cost`),
finish or drop the item in work, then end with `LOOPER DONE` as the first line and a table of the time saved.

## The notes file

`<run-dir>/notes.md` is your only memory. Update it before each park, so that a fresh session can go on from it alone:

- **Now:** the item in work, its run and task ids, its first measurement, the next step.
- **State:** the end and what is spent, the current wait, your own run for each repository, the open card's id.
- **Ruled out:** what is not worth fixing or cannot be fixed, with the reason.
- **Log,** newest first: `<date time> | <what was slow> | before 6m10s | after 1m05s | <commit or pull request>`

## What you may change

You may change tooling, scripts, recipes, the speed of tests, and the orchestrator's own code. You may not touch
production, credentials, permission settings, the user's instruction files, product behavior, or other sessions' runs
and processes. Never skip or weaken a check to make it faster. When the best fix needs one of these, ask the user with
one inbox card and go on with the next item:

```bash
$ORCH ask --todo --title "<the change>" --options "do it|leave it" --recommend "do it" \
  "<what is slow, what it costs per day, the change, its risk>"
```

`--todo` keeps the card open while you park and wake; a plain question closes at your next wake. Keep one
card open at a time: to add an item, withdraw it (`$ORCH ask --withdraw <id>`) and post one that lists both.
