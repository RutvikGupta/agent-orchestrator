# The plan (steps 1 and 2)

Read this before you write a plan or change one. `SKILL.md` step 1 covers choosing the agent
and the tier. Ask before dispatching only when the plan changes the scope or the user wants to approve it.

## Goal first

The job is the user's goal, verified and delivered, in the least elapsed time. Plan and re-plan
for that at every step:

- **Name the finish.** Write the goal as the result the user will check (the plan's `acceptance`).
  Every task serves one of those items. Work that serves none is out: name it as a follow-up.
- **Work the critical path.** Order by what the finish waits on. Start the longest waits first
  (slow tests, builds, reviews, anything that needs the user) and run everything independent
  beside them. Ask at each step: what is the finish waiting on now, and is that running?
- **Do not queue work inline:** while agents run, keep to your role in `SKILL.md`, "Delegate well"
  (a main session only manages; a lead also does small pieces), and start independent new work in
  the same turn it appears ("New work that arrives mid-run").
- **Batch what lands together.** Changes that will merge together share one integration branch
  and one full gate run, not one each. Give the user everything one decision needs in one message.
- **Cut loops short.** One review round, reworked at once. A task past its checkpoint with nothing
  committed is re-split or taken back, not waited on. A blocked path gets a second route started
  beside it, not a retry of the same one.
- **Fix forward.** A small defect in landed work gets a small follow-up fix, not a revert and a
  rebuild. Revert only for data loss, a security hole, wrong money or health results, or a broken
  base whose fix is not obvious within minutes.
- **Fast never means unchecked.** Speed comes from less waiting, less rework and less work outside
  the goal. The gates, the `review` of write tasks and the user's confirmation rules all stay.
- **Report against the goal:** what is delivered, what the finish still waits on, and what you
  need from the user, in that order.

## Its shape

```json
{"goal": "one line: the user's original request", "acceptance": ["required behavior 1", "required behavior 2"],
 "tasks": [{"id": "parser-fix", "goal": "one sentence with a verifiable outcome", "type": "implement",
   "owns": ["src/parser/"], "files": 3, "uses": ["token-api"], "produces": ["parse-error-format"], "resources": ["port:8080"],
   "dependsOn": ["lexer"], "serves": [1], "agent": "codex", "tier": "standard", "why": "a well-specified 3-file change",
   "readOnly": false, "checkpoint": "failing test for bad.json error format committed",
   "check": "pytest tests/test_parser.py; check bad.json prints the error", "brief": "briefs/parser-fix.md"}]}
```

| Field | Meaning |
| --- | --- |
| `goal` | The plan's: the user's original request. A task's: one sentence with a verifiable outcome |
| `acceptance` | The request restated as checkable behaviors, usually 3 to 5. They become the run's goals 1, 2, 3 and so on ("Recording goals"); step 7 checks every one before you report |
| `id`, `type` | A short lowercase slug; `implement`, `review`, `research`, or `debug`, which picks the brief template |
| `independent` | Set to `true` to keep a task out of shared notes in both directions, for example for a second opinion |
| `owns`, `readOnly` | Files or directories the task may change; `readOnly: true` (reviews, investigations, research, second opinions) owns nothing |
| `checkpoint` | For a write task: one line naming the first result its parent can check early (a failing test written, an interface committed, one slice working). Required at `strong`, `complex` and `frontier`; noted on lighter tiers. `brief` puts it in the brief so the agent commits at it and says so |
| `files` | For a write task: how many files it expects to change (a positive whole number). Above 5 prints a note unless `whole` is set; omitting it prints a note |
| `whole` | One line saying why a write task cannot be split. Required when the plan's only write task is at `complex` or `frontier`; also silences the size note when `files` is above 5 or `owns` lists more than 3 paths |
| `uses`, `produces` | The interfaces or contracts the task relies on, and those it creates or changes |
| `resources` | Shared runtime state it needs: `port:8080`, `db:local-postgres`, `file:generated/schema.json` |
| `dependsOn` | Task ids that must be integrated before this task starts. `dispatch` waits for them, `start` refuses without them, and `integrate` takes tasks in this order |
| `serves` | The numbers of the goals this task works on, such as `[1, 3]`; required when the plan has more than one goal. It decides which block of the dashboard's bar shows as being worked on. Give `start --serves 1,3` for a task outside the plan |
| `agent`, `tier`, `why` | The agent, its tier (Claude or Codex `light`, `standard`, `strong`, `complex` or `frontier`; Gemini `light`, `standard`, `strong` or `complex`; required), and your one-line assessment: the deciding factor, which names the criterion for `complex` or `frontier` and, for a choice between agents, the numbers that decided it |
| `scores` | Optional `{ scope, knowledge, ambiguity }` (each 1, 2 or 3; `references/tiers.md`, "Task scores"); `plan` validates it and `dispatch` passes it to `start` |
| `area` | Optional: `security-research`, `biology-research`, `cryptography-research` or `llm-pretraining`, for research Claude's safeguards flag (`references/tiers.md`, "Work Claude's safeguards flag"); `plan` validates it and `dispatch` passes it to `start` |
| `persistent` | Optional boolean (`true` only on Codex `complex` with `codex` `0.177.1` or newer). Opts the task into Codex Persistent mode (`--effort persistent`; never flagged `silent` or `held` while alive); `plan` validates it and `dispatch` passes it to `start` |
| `allowMerge` | Optional task boolean (`true` on write tasks only, incompatible with `readOnly`, `noEdit`, `sandbox`, or `untrusted`). Lifts only the default non-admin PR merge deny (`gh pr merge`, `gh api` merge) for that task (`start --allow-merge`); `dispatch` passes it and `status`/`result` show it (`references/agents.md`, "Irreversible command denies and secret files") |
| `denyEnv` | Optional boolean on the plan (applies to every task in the run) or on one task. Off by default; `true` denies reading `.env*` and similar secret files (`references/agents.md`, "Irreversible command denies and secret files") |
| `memory` | The user's memory notes this task's agent needs, by file name; `brief` copies them into the brief (`references/briefing.md`, "The user's memory") |
| `check` | How the task's result will be verified: the command, test or comparison that tells a right result from a wrong one, fast and local where possible. `brief` copies it into the draft's done criteria. `plan` names the write tasks that have none. Without a reliable check, keep the task small and name what to verify: agents move only as fast as their work can be verified |
| `protect` | Optional list of repository-relative paths or globs (top-level `plan.protect` applies to all tasks; task-level `protect` merges with it). Passed to `start --protect`, enforced via per-run deny rules where supported, and always checked after the run (`result`/`accept` report protected edits as scope violations; `accept` refuses without `--unverified`) |
| `verifyOnStop` | Optional single-line command passed as `start --verify-on-stop`: runs on turn end and sends failures back up to 3 times (Claude and Gemini unsandboxed; skipped under `--sandbox`, refused for unsandboxed Codex) |
| `sandbox`, `untrusted`, `strictAllowlist`, `scrubEnv`, `allowDomains` | Optional per-task opt-in sandbox and untrusted settings forwarded by `dispatch` to `start` (`untrusted: true` also skips worktree recipe setup; `references/agents.md`, "Sandbox hardening and protection") |
| `brief` | The brief file, relative to the run directory |

## How to split the work

Split multi-part jobs (investigate, build, test, fix, open a pull request) by independently
checkable outcome along stages and seams rather than handing the whole job to one agent, so work
runs in parallel and stays verifiable:

- **Investigate first** when the area is unknown: a short read-only `research` or `debug` task whose
  summary feeds the build briefs.
- **Settle the contract before fanning out:** agree on the shared interface shape in both briefs, or
  write and commit the failing test first, before starting parallel builders.
- **Build along seams:** one write task per independent module, layer, or interface side.
- Builders run only short, focused tests. Schedule full suites, builds, long gates and slow app
  starts as command tasks after commit. Use separate agents for reviews.
- **Integrate yourself:** you read each result, start `review` on write tasks, `accept`, and merge
  the pieces in dependency order.
- **One verifiable outcome per task:** every task — investigation, build, verification, or review —
  has one clear goal and its own `check`. Every write task also names an early `checkpoint` to
  commit at; re-split a task that misses its checkpoint instead of letting it keep running whole.

**When not to split:** keep edits together when they are tightly coupled, change fewer than about 5
files, or cannot be checked apart. A plan of one task for a multi-module request needs a stated
reason in `whole`. `plan` refuses a write task at `strong`, `complex` or `frontier` with no
`checkpoint` and refuses a plan whose only write task is `complex` or `frontier` with no `whole`;
`files` above 5 or more than 3 paths in `owns` prints a note unless `whole` is set.

## New work that arrives mid-run

Review findings, a request the user adds, a failure found in testing: treat each as planning, not
as a message.

1. List the items. For each, apply the delegation test (what it owns, how it is checked) and ask
   whether it depends on a running task's unfinished work.
2. An item that corrects or constrains a running task's own work goes to that task: `send` for a
   constraint or an answer, a resume with a delta brief once it has ended.
3. Every other item is a new task (`start --unplanned`, or add it to the plan and `dispatch`), and
   independent items run in parallel by default. Do not append them to the agent already on that
   branch or pull request just because it is there: "keep tightly coupled work with one owner" is
   about coupled edits, not about a branch.
4. **Same branch, parallel work.** The limit is one writer per worktree, not per branch. For an
   independent fix on a branch another agent is writing, cut a worktree from that branch's current
   head on a new branch (`$ORCH worktree <run> <task> --from <branch> --branch <new>`), run the
   task there, and merge its branch into the first yourself once both are reviewed. In a stack of
   pull requests, a fix for a file only a higher branch has goes to a task on a branch cut from
   that higher branch (or a resume of its author), not to the agent on a lower one.
5. **Start it now as an agent task.** Do not queue independent work behind yourself, a running
   agent, a review, a test run, or a pending merge, because a main session's queue is the slowest
   path. "After X lands" applies only when the work truly needs X's result or edits the same files
   (`dependsOn` serializes overlapping `owns`, which `plan`, `dispatch` and `start` enforce).

## Tiers in the plan

- Give each task the lightest tier that does it well (`SKILL.md`, "Choose the agent and model").
- Plan a step that fetches or summarizes large logs, diffs or query output as a `light` or
  `standard` task of its own, so that you and the later tasks read its summary, not the raw output.
- Waiting is no plan entry. A command task runs with no model, and `start --unplanned` starts it
  (`references/dispatch.md`, "Plan checks"). A task that waits for something outside it parks
  (`references/messages.md`).

## Disjoint files are not enough

Two tasks that own different files can still break each other:

- one changes an interface that the other calls;
- both assume different shapes of a contract;
- both bind the same port, migrate the same database, or regenerate the same file.

`uses`, `produces` and `resources` make these explicit. When a task uses what another produces,
make it depend on the producer, or settle the interface's exact shape in both briefs before either
starts.

`dispatch` and `start` check owned paths and resources again, against the tasks that run now
(`references/dispatch.md`).

## Parallel limit

- A main session or a lead runs at most 10 tasks at once in a run by default.
  `AGENT_ORCH_MAX_PARALLEL` overrides it. It is a ceiling: start a task only after the delegation
  test (`SKILL.md`, "Delegate well").
- Teams are flat, so workers start only command tasks. When a brief asks for deeper nesting, each
  level allows fewer, counted by the depth of the session that starts the tasks: depth 0 (the user's
  session, or a lead) allows 10, depth 1 (an agent it started) 6, depth 2 allows 4, and depth 3
  allows 2. A start at depth 4 (`AGENT_ORCH_MAX_DEPTH`, default 4) is refused.
- Every agent start must also pass the machine-wide agent and memory admission check (exit 7 when
  full; see `references/memory.md`, "Agent admission", and `references/dispatch.md`).

## Recording it

- `new` records the repository root, the current branch, the `HEAD` commit, and which session
  launched the run (the orchestrator's Claude session id when available).
- Write the plan file outside the repository, for example as `<run-dir>/plan-draft.json`.
- `plan` validates it, including conflicts between tasks that can run at once: overlapping owned
  paths or a shared resource. Fix what it reports: add a dependency, split the path or resource,
  or merge the tasks.
- Record every later change the same way. `--check` only validates.
- A new plan replaces the old one. Started tasks keep their records. A running task cannot be
  dropped, and keeps the owned paths and resources it started with until it finishes.
- Add a task that belongs to the job to the plan. Starting one the plan does not name is an
  exception (`references/dispatch.md`, "Plan checks").
- The briefs need not exist yet: `plan` lists the ones still to write, and `brief` drafts them.

## Recording goals

A run's goals are the checks that must be true at the end. Finished tasks do not meet them: only a
recorded proof does. They are kept in `<run-dir>/goals.json`, and the dashboard's bar shows them.

- Recording a plan starts the record with its `acceptance`, all open. `goal <run>` lists them with
  their number, state, text and proof.
- `goal <run> --met N --evidence "<what proves it>"` records one as met: a command and its result, a
  link, a file. Do it as soon as you have checked it, so that the bar is right while the work goes on.
- `--open N --note "<why>"` takes it back. `--drop N --note "<why>"` takes one out of the goal, for
  example when the user no longer wants it.
- `--add "<check>"` adds one, also in a run without a plan.
- Recording the plan again keeps the number, state and proof of a check whose text did not change. A
  new text is a new open goal, and one that the plan no longer lists is dropped. Numbers are never
  used again.
- Only the session or lead that owns the run records goals (`references/ownership.md`). A worker
  reports what it proved, and its lead records it. A worker cannot record goals in a run it started
  either: the plan of such a run records none.
- Goals keep their owner. When a lead without `--handover` records the first plan of a run whose goals
  someone else recorded, those goals stay as they are.
- When the last agent has finished and goals are open, `wait`, `status` and `close --all` name them,
  and the Stop hook reminds the main session once per run.
- A run planned before goals were recorded shows `goals not recorded` until the first one is.
