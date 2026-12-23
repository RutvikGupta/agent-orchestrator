---
name: daily-sweep
description: >-
  Run a daily clean-up of a repository with metrics: a lead starts one light worker per check (build and test
  time, flaky tests, old pull requests, stale branches and worktrees, leftover processes, duplicated and dead
  code), compares with yesterday, fixes small safe things, and asks the user about the rest in one inbox card.
  Use only when the user asks for a daily sweep, a recurring clean-up, or daily health metrics. For non-stop
  work on what slows agents down, use the looper skill.
license: MIT
compatibility: Node 18+, git, an authenticated `gh`, and the agent-orchestrator skill with an agent CLI logged in.
metadata:
  version: 0.1.0
---

# Daily sweep

Once a day, a **lead** (a coordinator task) measures a repository's health, fixes what is small and safe, and lists
the rest for the user. `$ORCH` is the orchestrator's command (agent-orchestrator `SKILL.md`, "Setup").

## Start it (main session)

Start a sweep only when the user asked for one, with one run per repository:

```bash
$ORCH new --repo /abs/path/to/repo --name daily-sweep --goal "Daily clean-up of <repo>"
$ORCH start <run> sweep --coordinator --why "daily sweep: many small checks" --brief <brief-file>
```

The brief names this skill's path, the full path of the run folder, the hour to sweep, the build and test commands,
and how the repository accepts a change. Only one repository's brief includes the machine checks. Keep
`$ORCH wait <run> --timeout 0` in the background. When the lead asks to be restarted, answer `yes`. Once it ends with
`FRESH SESSION` or fails, run the same `start` again; after a second failure in a row, post one card with it instead.

## Each day (lead)

1. **Read** `metrics.tsv`, `items.md` and any answer to yesterday's card. If today has a row, only park.
2. **Measure** in a new run for the day (`$ORCH new`): one `--no-edit` worker per check, at most 10 at a time, `light` to
   count, `standard` to judge. Each returns its number and at most 5 findings. A build or test suite is a command task.
3. **Compare** with yesterday and with the last 7 rows. Look first at what got worse.
4. **Fix forward** what is small and safe ("Fix or ask"). Write today's row and update `items.md`.
5. **Ask** about the rest in one card. Once its tasks are done, close the day's run (`close <day-run> --all`), and park.

## Checks to start with

| Metric | How to measure it |
| --- | --- |
| `build_s`, `test_s` | Time the build, then the full tests, in a new worktree of the newest code ("Fix or ask") |
| `tests_bad` | Tests that failed. Run each again 3 times: one that also passes is flaky |
| `prs_open`, `pr_oldest_d` | `gh pr list --limit 1000 --json number,createdAt,isDraft,reviewDecision,mergeable,statusCheckRollup`: age of each, and what it waits on (author, reviewer, checks) |
| `stale` | Branches and worktrees with no commit for 14 days: merged or not, and whose they are |
| `procs`, `disk_free_gb` | Machine: processes that outlived their task, free disk, the largest generated folders |
| `dup_new` | Code added in the last day that repeats an existing helper. Name the helper |
| `dead` | Unused files, exports and dependencies, from the repository's own tool where it has one |
| `slow_min` | Minutes lost to the top entries of `$ORCH slow --limit 5` |
| `items_open` | Items of earlier sweeps in `items.md` that are still open, with their age |

## The two files in the run folder
- **`metrics.tsv`:** a header line, then one row per day, newest last: the date, then one column per metric, with `-`
  for a check that did not run. Never guess a number. A new run starts from a copy of the old run's files.
- **`items.md`:** one line per open item: first seen, metric, what, where, proposed action, state (fixing,
  asked, declined). Below, one line per metric with the date it last led to an action: a fix that landed or an
  item the user accepted. Ask again about a declined item only when it got clearly worse.

**Add a metric** when a problem came up that no check showed: one number, measured the same way daily. Write how in
`items.md`, and add its column at the end. **Drop a metric** that has led to no action in 14 days: write `-` from then on
and note the date in `items.md`. `items_open` stays.

## Fix or ask

**Fix** when the change is small and testable, and product behavior stays the same. Each fix is a normal change: its
own task and worktree, tests, another agent's review, and the repository's merge rules. Make every worktree from the
newest code: `git fetch origin`, then `$ORCH worktree <day-run> <task> --from origin/<default>`.

**Delete only what you can prove is safe:**
- A branch: no worktree uses it, and after a fetch `git merge-base --is-ancestor <branch> origin/<default>` succeeds
  or its pull request was merged with the branch's current commit as its head.
- A worktree: clean, merged by the same test, and used by no task or session. Never pass `--force`.
- A file: git ignores it and a known command creates it again. A `.env` file or a local database is not generated.

Without proof, list it; "old" is not proof. Stop processes only with `$ORCH reclaim`. Never skip or weaken a test.

**Ask** about the rest in one card, at most 5 items, each written so that a yes is enough. The others stay in `items.md`.

```bash
$ORCH ask --todo --title "Daily sweep: 3 items" --options "do all|do 1|do 2|do 3|do none" --recommend "do all" \
  "1. <item and action>  2. <item and action>  3. <item and action>"
```

One click answers the card, or the user types "1 and 3" in its reply box. `--todo` keeps it open while you park. First
withdraw yesterday's unanswered card (`$ORCH ask --withdraw <id>`) and carry its items over. Then park until tomorrow:

```bash
$ORCH park-until --every 10m --for 24h --why "the next daily sweep" -- sh -c '[ "$(date +%Y%m%d%H)" -ge <YYYYMMDDHH> ]'
```

`<YYYYMMDDHH>` is the next day at the sweep hour. End your turn with `PARKED: waits for the next daily sweep` and
outcome `parked`. If the user's answer wakes you, act on it, then park again for the same hour. From your 7th sweep
on, first run `$ORCH ask "My session is long. Will you restart me now?" --options "yes|no"`, then park. Only after a
`yes`, end with `FRESH SESSION` as the first line and outcome `done`. With no answer, go on, and ask again next time.
