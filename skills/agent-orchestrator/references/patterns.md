# Patterns

Read this when you plan one of these shapes of work. Each one starts more than one agent, so each
must pass the break-even in `references/tiers.md` ("Return on cost") before you use it; the
conditions below say when it usually does.

- **Parallel build:** one write task per independent area, each in its own worktree, then a
  cross-agent read-only review of the combined diff before the final merge. `review` covers one
  task's diff, so brief this review by hand (`brief --type review`).
- **Second opinion:** the same read-only brief to each reviewing agent in the main checkout.
  Set `"independent": true` on each task so the agents cannot see each other's notes. Compare their
  findings, check each claimed defect against the brief and report, and keep only those that survive.
- **Implement, then review, then fix:** one agent implements; `$ORCH review` has another agent
  review it read-only; `$ORCH rework` resumes the implementer with the findings you kept
  (`references/review.md`).
- **Competing hypotheses (debugging):** when a bug has several plausible causes, start one
  investigator per candidate cause (`brief --type debug`). Give each an experiment that tells its
  cause apart from the others, and have each report `confirmed`, `falsified`, or `inconclusive`
  with its evidence. Then fix the confirmed cause in one write task.
- **Many similar failures (split by kind, not by component):** when a check reports many failures,
  group them by what differs (the step, the field, the first difference) before you assign anything.
  One bug tends to leave the same mark on every case it touches, so each kind is one work item with
  one owner, however many cases it has. Fixing one kind can reveal others it masked: group again
  after each fix.
- **Research fan-out:** split broad research into independent areas, one task per area, all at
  once (`brief --type research`, choosing among Claude, Codex and Gemini via `pick --type research --tier <tier>`).
  Start Claude web research with `--no-edit` (`--read-only` has no web or shell), Codex with
  `--read-only -- --web-search live` (or `--no-edit`), and Gemini with `--read-only` (without
  `--sandbox`) or `--no-edit`.
  Merge their answers yourself, and check the claims that matter against their sources.
- **Long sequential queue:** one task at a time, each one landed before the next is dispatched. See
  `~/.agents/skills/codex-delegate/references/multi-task-queues.md`.
- **Best of N, on a cheap tier:** the same write brief to 2 or 3 agents of a cheap tier, each in its
  own worktree, and a test that picks the winner. Use it in place of moving the task up a tier, and
  only when all of these hold:
  - A command can tell a right result from a wrong one, such as a failing test that must pass or an
    eval with a threshold, and every attempt runs it. Without one, choosing among attempts costs a
    review each and gains little: use one attempt one tier up instead.
  - The N attempts together cost less than one attempt at the tier above, checked against live
    per-tier costs in `$ORCH cost` (for illustration, three cheap Codex `standard` attempts can beat
    one Claude `complex` attempt, whereas three attempts priced near `complex` save nothing).
  - The task is hard enough that one attempt often fails: its tier's first-try acceptance for this
    kind of task is under about 60%. A task one attempt usually gets right needs one attempt.

  Set `"independent": true` on each attempt to keep their notes separate.
  Start N at most 3. As `wait` returns each result, run the test on it, accept the
  first that passes, and stop the others at once (`$ORCH stop`): attempts still running after a winner
  are pure cost. When none passes, do not start another round of N: move the task up one tier.
- **Team of reviewers, when `--full` is warranted:** 2 or 3 read-only reviewers in parallel, each
  with one focus (for example correctness, security, data handling), in place of one generalist.
  Reviewers that each look for one kind of mistake find more than the same number sharing one
  checklist. Use it only when `--full` is warranted — a diff touching security or authentication,
  data migrations or schemas, billing, or concurrency, or when the user asks; any other diff gets
  one fast-pass reviewer (`$ORCH review`). Run each at the cheapest tier that reviews its focus
  well, checking live per-tier costs with `$ORCH cost` so the team stays cheaper than one
  higher-tier generalist review. `review` starts one reviewer per task, so start the team by hand
  (`references/review.md`, "A reviewer started by hand"): one `brief --type review` per focus, the
  focus first in each brief. Merge their findings, check each against the brief and report, drop
  duplicates, and record one verdict (`verdict --reviewer` with the reviewer whose findings decided it).

## Standing teams

Use this for a job with several leads that runs for hours, not for a job one lead can finish.
Besides the feature leads, start two:

- **CI/CD lead:** keeps builds and tests green and fast.
- **System lead:** finds what breaks across the teams, cleans up, and fixes it.

These two own shared breakage: a feature lead that meets some uses `ask` to reach the main session, which
passes it to them, and carries on. They do not watch individual pull requests. Give each lead its own files and
its own run, because a run has one lead at a time.

Two skills keep this going, once the user asks for them:

- `looper` keeps finding and removing what slows agents down.
- `daily-sweep` runs a daily clean-up and compares its metrics with the day before.

## Standing reviewer

`$ORCH review <run> <task> --standing` sends a diff to the run's one standing reviewer (Codex Astra).
Every review reuses its session, so it already knows the code. A new one starts when none exists.

- Use it when many workers finish at once, up to about 25. For a few tasks, or a risky diff that needs
  `--full`, use an ordinary `review`.
- It is told to skip pedantic points and report only defects that break behavior.
- It cannot review Codex's work, because a reviewer must differ from the author. Use an ordinary
  `review` there.
