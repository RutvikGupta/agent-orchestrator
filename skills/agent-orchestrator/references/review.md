# Reviewing, accepting and reworking a result (step 6)

Read this before checking a finished task. Under `agent-orchestrator`, `$ORCH review` owns diff,
scope, and test-edit review, command tasks (`$ORCH start ... --agent command`) own gate reruns, and
you read `result`, checks, and verdicts rather than reading diffs or fixing code inline (which
stalls parallel runs and makes the author grade their own work). Any `references/review-and-land.md`
in a delegate skill is for that reviewer or standalone single-task delegation.

## The review loop

```bash
$ORCH result <run> <task-id>   # the report, its checks, and the evidence for them
$ORCH review <run> <task-id>   # another agent reviews the work, read-only
$ORCH rework <run> <task-id>   # the review found defects: the author fixes them
$ORCH accept <run> <task-id> --note "<why>"   # the review found none
```

- Start with `result` to inspect the report, checks, and evidence ("Check it"). Tasks that change
  nothing (read-only, research, command tasks) need no `review`: once checked, go to `accept`.
- Every write task's diff gets `review` by another agent right after `result`, before `accept`: fast
  pass by default, or `--full` for a real risk (shared interfaces, many files, or any `complex`-tier
  risk in `SKILL.md`, "Choose the agent and model" — see "Review with the other model").
- When the review finishes, read `result <run> <review-task>` (using the reviewer id returned by
  `review` or `wait`: `review-<task-id>` on round 1, `review-<task-id>-2` and on for later rounds):
  `rework` if it found defects and `accept` if clean.
- **One review round is the default.** After `rework` finishes, read its `result` and verify the fix
  and gates via a command task (`$ORCH start ... --agent command`); start a second `review` only
  when the fix is large (>~50 changed lines) or touches a new risk (further rounds require
  `--force-round`; see "Review with the other model"), otherwise go to `accept`.

## Read the result

```bash
$ORCH result <run> <task-id>   # report, orch-result, scope violations, health, tokens, files, session
```

`result` shows the agent's final message, its structured report (the `orch-result` block), its
**scope violations** (changed files outside the plan's `owns`), and its health. Treat all of it as
claims to check.

## Check it

- Summarize large logs with a `light` or `standard` task instead of reading them directly, because
  every later call re-reads your context.
- Reject scope creep: if `result` or `review` flags an unwanted scope violation, send it to
  `rework` (or `verdict changes`) for the author to drop, or keep it only for a reason you can state.
- Check each reported check against its evidence. `result` and `accept` match each check's `cmd` to
  the commands the agent ran, taken from its event log. `result` prints beside the check:
  - `ran, exit N`: the latest matching run and its exit code (`ran, exit unknown` when the log has
    no exit code for it);
  - `NOT FOUND in the log`: no matching run;
  - `not a command`: the `cmd` is a description, not a command;
  - `no events log; evidence unavailable`.

  A check reported `pass` whose evidence is not `ran, exit 0` also prints a `WARNING`.
- The latest matching run decides (covering the current attempt plus automatic retries); matching
  normalizes whitespace, leading `cd`, env/timeout wrappers, redirects, and trailing
  `grep`/`tail`/`head` pipes while requiring scope-changing flags (`-k`, `--lf`, `--check`, `--fix`,
  `--dry-run`) to match (`scripts/lib/report.mjs`).
- `verify` runs are listed separately under "Verifications", not matched against reported checks.
- When a gate needs rerunning (for example a `WARNING` or a gate the worktree could not run), start
  a command task (`$ORCH start ... --agent command`) while agents run, never inline; when nothing
  else is running or queued, `$ORCH verify <run> <task-id> -- <command>` records the exit code,
  the commit and the output's tail.
- Check that the agent ran the testing skill that applies (its brief's "Testing skills"), or said
  why none could run.
- Check the messages the user sent it (`references/messages.md`), since they can change what it did.
- For a read-only or `--no-edit` task, check `readOnlyViolation` in `result --json`. Claude, Codex
  (`--no-edit`) and Gemini report it via the git tripwire; Codex's `--read-only` and `--no-edit`
  sandboxes also block checkout writes at the OS level. The touched files are the whole `git status`,
  earlier changes too.

Record a verdict manually when needed:

```bash
$ORCH verdict <run> <task-id> clean|changes|reject --note "<why>" [--reviewer <review-task>]
```

`changes` makes the next attempt a rework, and `reject` closes the task. `--reviewer` names a
reviewer you started by hand; without it, the reviewer is `coordinator`, which does not satisfy a
write task's peer-review note on `accept`. `review` records its own reviewer's round automatically
(next section).

## Review with the other model

```bash
$ORCH review <run> <task-id> [--agent <agent>] [--tier <tier>] [--focus "<what to look at hardest>"] [--full | --standing] [--whole] [--force-round] [--force] [--no-edit] [--timeout <dur>]
```

`review` starts another agent (Codex on Claude's or Gemini's work, Claude on Codex's) as a read-only reviewer
of a finished task. Pass `--no-edit` when the reviewer must run tests, scripts, or commands with
network/temp writes (for example a Claude reviewer running a short focused test or a reviewer querying a
local service) without editing the repository. It builds the reviewer's brief itself, including the diff for a Gemini reviewer. When `wait` names the reviewer, read it
with `result <run> <review-task>` (the reviewer id `review` or `wait` returned, such as
`review-<task-id>` or `review-<task-id>-2`), and check its findings against the brief and report
before you act on them.

- **Risky paths.** The first CODEOWNERS file in `.github/`, the root or `docs/` on the default
  branch supplies owners. The last matching rule wins. Catch-all rules such as `*` and `/**`
  supply owners but do not trigger a full review. Your repository recipe can also list
  `"riskyPaths": ["checks/**", "src/**/auth.js"]`. A match on either side of a rename or any
  other changed path selects a full review at `complex`, overriding `--tier`. The brief and
  the author's `result` list the paths and owners. Use `--fast` to override this once.
- **Second check.** Full reviews validate findings by default. Use `--validate` on a fast pass
  or `--no-validate` to opt out. For structured findings, `result` or `status` starts a fresh
  `standard` session, preferring a third provider. Prose-only findings go straight to rework.
  Wait for the validation task when present, then read the author's
  `result`. Only confirmed findings go to `rework`. The same round keeps the others under
  “Not confirmed” with evidence.
- **Pending or incomplete validation.** While the validator runs, `rework` and `start` refuse
  a new attempt on the reviewed task. Only `start --force` can proceed immediately. It also bypasses
  the run's parallel task limit and same-checkout writer check. If the check fails
  or omits evidence, the warning gives a `start` command to rerun the validator with its saved
  brief and `--read-only`. Alternatively, `rework RUN TASK --allow-unvalidated` sends the original
  findings, even after closing the validator. This flag never overrides a completed check.
  `status`, `recover RUN` and commands on the reviewed task show the warning until the attempt
  changes, the task is accepted, or the task, reviewer or validator closes. Use
  `resolve RUN VALIDATOR --note "how you handled it"` to dismiss the warning without verifying findings.
- **Shared checkouts.** A write attempt warns when a command task is running in the same worktree.
  Git snapshots cannot identify which process changed a path. Antigravity still fails a read-only
  task on a detected change and reports the paths. A read-only violation blocks automatic verdict
  recording and ordinary rework. Inspect the changes before using `rework RUN TASK --allow-unvalidated`.
  This prints the warning again and uses only confirmed findings if the read-only check alone
  failed and the evidence is complete. Otherwise it sends the original findings.
- **Name.** `review-<task-id>`, then `review-<task-id>-2`, `-3` and on for later rounds. It works in
  the author's checkout, or in the run's repository once that checkout is gone.
- **Fast pass by default.** Without `--full`, `review` runs a fast pass before a human reviews:
  about 15 minutes, a 20-minute default `--timeout`, and at most 5 defects (a limit, not a target).
  A defect breaks behavior in ordinary use, or can lose data, open a security hole for someone who
  does not already control the machine, give wrong money or health results, or break the base
  branch, and the reviewer reproduced it or can show it from the code. A rare input, an odd name, a
  damaged file, or a cosmetic or focus problem goes under `## For the human reviewer`, which takes
  at most 3 short lines. Style, naming, structure, formatting and test-organisation findings, and
  mere suspicions, are left out, and the user's review method file is not included.
- **`--full`** keeps the thorough brief (no defect cap, no default timeout, full checklist, and the
  user's review method file when it exists), for a risky change or when the user asks. `--timeout`
  overrides the time limit in either mode.
- **Re-review.** After `rework`, both modes review only changes since the commit the reviewer saw.
  Use `--whole` for the original scope. If that commit is unknown or no longer an ancestor,
  the review covers the whole change. Only completed reviews with a verdict count toward the
  limit. After two such rounds, accept the work, ask the user, or
  escalate with `--full --force-round`. Any extra round requires `--force-round`. `--force`
  bypasses the parallel task limit (as on `start`) and does not imply `--force-round`.
- **Repository rules.** Both modes include `REVIEW.md` from the remote default branch when present
  (`origin`, or the sole remote). One fetch of remote HEAD has a five-second timeout and leaves
  tracking refs alone. If it fails, the brief identifies the cached or local default ref used.
- **Brief.** The author's brief, the diff since the starting or last reviewed commit (commits,
  uncommitted changes and new files), then the author's final report, which the reviewer must check
  and not trust. It also gets the repository's testing skills and lessons, and the report to
  write: only defects it reproduced or can show from the code, each with its file and line,
  severity, a failing input and a fix. It reports duplicated logic only when an existing helper
  already does the same job, and names that helper.
- **`--standing`** sends the diff to the run's one standing reviewer instead of a new one ("One
  standing reviewer: --standing", below).
- **Tier.** The diff sets it. `standard` is for at most 150 changed lines (added plus removed) in at
  most 3 files, none of them a module that other files import. A diff that touches a shared module
  is `complex` in either mode. Over the 150-line / 3-file limit with no shared module, a fast pass
  steps down one tier to `strong` (when the reviewing agent has a `strong` tier), while `--full`
  uses `complex`. Only relative imports of JavaScript and TypeScript files and the imports of Python
  files are read: a file in another language never counts as imported. `--tier` overrides the
  choice, for example `frontier` when the review itself is difficult. `review` takes no `--why`: it
  records the size and the other-model reason as the reviewer's `--why`, and adds `--tier X given`
  when you overrode the choice.
- **A delegated agent** cannot start a reviewer stronger than its own task (`SKILL.md`, "Delegate
  well"). When the diff's tier is above it, `review` refuses and says so: pass a lower `--tier`.
- **A large diff.** The brief holds about 200 KB of diff, in whole files, in git's order. Each file
  that does not fit is left out (or the first is cut short when none fits whole), and the top of
  the brief names each one with its size and how the reviewer can read it.
- **`--focus TEXT`** adds a section telling the reviewer what to look at hardest. The usual checks
  still apply.
- **Refusals.** `review` starts nothing when the task still runs, has no changes since its work
  started, or already has a reviewer running. It also refuses a read-only or `--no-edit` task, a
  command task, and a task that is itself a review.

The reviewer ends with `VERDICT: changes` (it reports at least one defect) or `VERDICT: clean` on a
line of its own, then its `orch-result` block with one defect per line under `unresolved`.

- When a reviewer that `review` started has completed with a verdict line, `status`, `wait`,
  `result`, `accept`, `verdict`, `start` or `recover` records it once as a review round of the
  author's attempt that it reviewed (the round `verdict` records, with the reviewer's name), and
  prints `orch: recorded ...` on stderr. Only commands of the run's owner record it.
- A `changes` round keeps the findings, in short, as its note. The last verdict line wins.
- Only `clean` and `changes` are recorded this way. Record `reject` yourself with `verdict`. A
  reviewer that ended with no verdict line records no round: read its result, and record yours.

### A reviewer started by hand

`review` uses its default reviewer, its own brief and its own checklist. Use `review --agent <agent>` to choose another reviewer. For a
brief of your own, write the brief with `brief --type review` (`references/briefing.md`) and start
the reviewer read-only through `start`. Ask it to end as above, with the `VERDICT:` line and the
`unresolved` list. Then pass its task to `rework --from`, or record its verdict yourself with
`verdict --reviewer`. `review` never records a hand-started reviewer's verdict.

### One standing reviewer: --standing

```bash
$ORCH review <run> <task-id> --standing [--fast] [--focus "<what to look at hardest>"]
```

One `strong` Codex session per run reviews many tasks' diffs, in fast passes only. Use it when many
workers finish small diffs at once (`references/patterns.md`, "Standing reviewer"). Each diff still
gets its own `review-<task-id>` row and verdict, for `result`, `rework` and `accept` as above.

- **Queue.** A diff sent while the reviewer is busy is queued, and up to 5 queued diffs share its
  next turn. The queue moves only when a command runs (`wait`, `status`, the next
  `review --standing`) or while a `wait` is open. `recover` shows it and starts nothing.
- **Refusals.** `--full`, Codex-written work, and risky paths without `--fast`: use a plain `review`.
  It sets the agent, tier, time limit and read-only mode itself, so it takes no `--agent`, `--tier`,
  `--timeout` or `--no-edit`.
- **Sessions.** After a failed turn, or one over 300k input tokens, the next turn starts a new
  session. A diff left without a verdict, also by a usage-limit stop, goes back to the queue once;
  then its review has failed. A usage-limit stop is not continued on API billing.
- **Stopped.** After `stop <run> standing-reviewer` the queue waits for the next `review --standing`.
  A `wait` on a queued review then holds until its timeout, and says why at the start.

## Rework

```bash
$ORCH rework <run> <task-id> [--from <review-task>] [--note "<decisions>"] [--tier <tier> [--why "<why>"]] [--force] [--allow-unvalidated]
```

`rework` resumes the task's own session, in its own working directory, with the findings of its
latest review, as a rework attempt (the attempt number goes up). It records the review's round
first. Write no delta brief.

- **What the author gets.** The reviewer's defects prose without its verdict line or any
  "For the human reviewer" notes, plus the findings of its `orch-result` block: `unresolved`, and
  any `findings`, `defects`, `issues`, `problems` or `bugs`. (`$ORCH result <run> <task-id>` on the
  author's task shows the "For the human reviewer" notes under `## For the human reviewer` so you
  can paste them into the pull request description.) It also gets the scope, gates and house rules
  of its first brief. It is told to check each finding against the code first, add a test for each
  fix, and report what it did for each finding.
- **`--from REVIEW_TASK`** names the reviewer when it is not the latest `review-<task-id>`, such as
  one started by hand. `rework` treats a hand-started reviewer as having reviewed the task's
  latest attempt. A review of an earlier attempt is refused: review again.
- **`--note TEXT`** is your decision on which findings to fix, and how. The author follows it where
  it differs from the findings. Without it, the author fixes all of them, after checking each.
- **`--tier TIER`** and **`--why TEXT`** go to `start` ("Escalate a tier"). When the tier
  changes and you give no `--why`, `rework` writes one that names the review and both tiers.
  Without `--tier`, the task keeps its tier, or escalates by itself.
- **`--force`** bypasses the run's parallel task limit and same-checkout writer check. It also
  bypasses the parallel task limit for a validator that `rework` starts. Pending validation still
  blocks rework. A failed check requires a retry or `--allow-unvalidated`, which leaves the task
  limit and writer check in place. Pass both flags if you need both overrides.
- **It refuses when the review found nothing:** `VERDICT: clean`, or no verdict line and no
  findings, and tells you to `accept` instead. On `VERDICT: clean` it makes sure the clean round is
  recorded; with no verdict line it records none.
- **It also refuses** when the task or the reviewer still runs, the reviewer ended without a result,
  the task has no review yet (start one with `review`) or no recorded session, or `--from` names a
  reviewer of another task. It refuses the tasks that `review` refuses.

A change of goal or scope, or a gate failure from a command task, are not a review's findings.
Write a short delta brief that names what to fix, record `verdict changes` so that the attempt
counts as a rework, and resume:

```bash
$ORCH start <run> <task-id> --agent <same> --brief <delta> -- --session <id>
```

Use the session id that `result` printed. The task keeps its working directory, and the attempt
number goes up. Leave out `--tier`, so that automatic escalation still applies ("Escalate a tier").

## Escalate a tier

A follow-up is any later attempt of a task: a rework, a resume, or a new attempt after a failure.
`SKILL.md`, "Choose the agent and model", says how to choose the agent and the tier.

- A follow-up of any agent may omit `--tier`: it keeps the tier of the task's last attempt. A
  Claude task recorded before tiers existed resumes at `complex`. A Codex task recorded before tiers
  existed needs `--tier`.
- It may omit `--why` when it keeps its agent and tier, or when `start` escalates it (the reason is
  then the earlier one, plus the escalation).
- **Two counted failures** at the task's tier: `start` moves the next attempt one tier up (`standard`
  to `complex`, `complex` to `frontier`), in the task's last session when it has one, and prints a
  `note:` that says so.
- **Two more failures** at that higher tier, or two at the top tier: `start` refuses. It names
  another agent and the tier to start there: the same rank, or the closest lower one. Start it with a
  fresh brief and a new `--why`.
- **Overrides.** `--tier` picks the tier itself, with no automatic move. A changed `--agent` starts
  a new count for that agent, and needs `--tier` and `--why`. `--no-escalate` keeps the tier and
  skips the refusal.
- **Returning to an agent.** When a changed `--agent` returns to an agent that ran an earlier
  attempt of the task and recorded a session id, `start` resumes that agent's latest earlier
  session automatically while its cache is likely still warm (ended at most 60 minutes ago,
  `AGENT_ORCH_RESUME_WINDOW`), unless you pass `--session` yourself. Outside that window it starts
  a fresh session.
- **What counts as a failure:** an attempt that ended `failed`, `timeout` or `aborted`, and an
  attempt whose review round is `changes` or `reject`, whether `review` or `verdict` recorded it.
  Each attempt counts once.
- **What does not count:** an attempt that was stopped (`stop`, or `close` on a running task), an
  attempt that stopped on a usage limit, and one that an automatic retry (after a transient error)
  continued.
- A failed `verify` gate or a reported check that failed does not count either. After a failed
  attempt, a failed gate or a failed reported check, `start` prints a `note:` that advises
  redoing the work one tier up, and goes on. It prints none at the top tier, when you change agent,
  or when you already chose a higher tier.
- `result` and `status` show each task's count and the tier of each attempt.
- A delegated agent's escalation is refused when it lands above its own task's tier (`SKILL.md`,
  "Delegate well").
- To start over in a fresh session (an attempt that went far off track), pass `--tier` yourself,
  no `--session`, and a corrected full brief. An automatic escalation continues the last session.
- A large session whose cache is cold (about an hour idle), or that an escalation moves to another
  model, rewrites its whole context when it resumes. Start it fresh with a short brief instead
  (`references/tiers.md`, "Where the cost goes").
- After two failures on a similar task, start the next one on another agent.

## Accept

Implementers commit on their task's branch, unless they were started with `--no-publish`. `result`
and `accept` check that the working directory has no uncommitted changes; if an agent left any
uncommitted, have the author commit them (or commit on its branch when nothing else is running or
queued). Then record acceptance, with your reason:

```bash
$ORCH accept <run> <task-id> --note "<why>" [--commit <sha>] [--allow-scope "<reason>"] [--unverified "<reason>"]   # default: HEAD of its working directory
```

`accept` enforces a strict gate on **write** tasks (read-only, `--no-edit`, research and command
tasks are unaffected; a docs-only write task is not special-cased and uses `--unverified`). Unless
`--unverified "<reason>"` is passed, `accept` refuses a write task when any of these holds:

- **Check evidence.** The `orch-result` block is missing or invalid, a check reported `pass`
  matched a failed run (`a passing check matched a failed run`), or no `pass` check has a matching
  run in the task's log that exited 0 (unlogged, prose, unknown-exit, or missing-log checks do not
  count). Send the agent back to run its checks and report them, or rerun the gate with a command
  task or `verify` and pass `--unverified "<reason>"`.
- **Peer review.** No other model-backed agent's review of the task's current attempt ended with a
  `clean` verdict (from `review`, or recorded by hand with `verdict --reviewer <review-task>`).
  Reviews of earlier attempts and coordinator-only verdicts do not count. Run `review`, fix
  findings with `rework`, or pass `--unverified "<reason>"` (for example after a small `rework`
  verified without a second review).
- **Scope violations.** `scopeViolations` lists changed files outside the plan's `owns` with no
  explanation. Send the task to `rework` to drop the extra edits, or keep them with
  `--allow-scope "<reason>"` (which explains the scope exception without marking the task
  unverified).

Each refusal names what is missing and the command or flag that fixes it. `--unverified "<reason>"`
and `--allow-scope "<reason>"` both require a nonblank reason, are recorded on the task, and are
shown by `result` and `status`. On read-only, `--no-edit` and command tasks, check-evidence
mismatches still print a `WARNING` on stderr without refusing (an editing research or coordinator
task still refuses a passing check whose logged run failed). `accept` also records the `verify` runs
since the last review round, which `result` lists apart from reported checks. When a write task
cannot be accepted yet, `integrate` refuses with exit 1 and `dispatch --follow` stops for attention
rather than waiting.

## Reviewing a bigger pull request

A bigger pull request gets one fast independent review on the combined diff before you report its
link. Decide yourself whether it warrants one rather than asking the user, because pre-PR quality
review is part of shipping the work: run it for more than ~400 changed lines or 8 files, or any
real risk listed under "The review loop" (below that, per-task reviews before `accept` suffice).
State in one line in your report which you chose and why.

The user's review method file (`AGENT_ORCH_REVIEW_METHOD`, or `~/.agents/code-review/METHOD.md`)
governs full reviews (`$ORCH review --full` names it automatically; include it in any hand-started
full review), not fast-pass reviews.

Run the review once per pull request:

1. **Prepare.** Record the head, base, and merge base so the reviewer reads the right commits.
2. **One fast-pass reviewer in parallel with local tests.** Start `$ORCH review <run> <task>`
   read-only on another agent (default fast-pass limits above); add extra single-focus reviewers
   only when `--full` is warranted or requested (`references/patterns.md`). Give facts, not
   verdicts, and do not tell a reviewer what you already decided is fine.
3. **Validate, fix, and re-review only if large/risky.** Check each defect against the brief and
   report ("Check it"); drop one only with a stated reason. `$ORCH rework <run> <task>` sends only
   defects (not "For the human reviewer" notes) to the author. Verify the failing input passes via a
   command task, and run a delta re-review only under the round-2 rule above (extra rounds require
   `--force-round`).
4. **Pass notes to the human reviewer.** Paste the "For the human reviewer" notes from `$ORCH
   result <run> <task>` into the PR description unfixed without holding the PR for them.
5. **Full gates before merge.** Before merging any branch into the base, run the repository's full
   gates once as a command task on the merged result, however small the change, because focused
   tests alone have missed breaks.
6. **Reflect (at most three lines).** State in your report what the review caught, what you dropped
   or could not check, and any recurring mistake captured with `$ORCH lesson`.

Post findings on the pull request only when the user asks, because internal review notes clutter
public PR threads. Do not watch the pull request afterwards or request reviewers unless the user
names them, because review cadence and reviewer selection belong to the user.

## Lessons

When a failure, a review or a correction from the user shows a trap that is likely to recur, record
it once it is verified. Then search for the same mistake elsewhere, and add a test that fails on it:

```bash
$ORCH lesson <run> "<the trap and how to avoid it>" --evidence "<how you verified it>"
```

`--repo DIR` names the repository instead of a run, and `--list` prints the lessons. `brief` adds
them to later briefs for that repository (`references/briefing.md`). Keep the list short and true.
