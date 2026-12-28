# Waiting and monitoring (step 5)

Read this when `wait` reports attention, a failure or a retry, or shows a state you do not know, and,
as a Codex or Antigravity (`agy`) orchestrator, before your first `$ORCH` command. Messages between you and your agents are
in `references/messages.md`; the dashboard is in `references/dashboard.md`.

## Waiting from Codex

- Run every `$ORCH` command outside the sandbox: child agents need the network and write their
  state under the home directory. Request escalated permissions, such as
  `sandbox_permissions: "require_escalated"`, with a one-line justification.
- Block in `$ORCH wait <run> --timeout 9m`, with a shell timeout above that (such as
  `timeout_ms: 600000`). Call it again while it exits 3.

## Waiting from Antigravity

- **Run `$ORCH` outside the terminal sandbox.** Antigravity's terminal sandbox blocks process
  inspection (`ps`) and cross-directory git operations that `orch.mjs` needs for session ownership,
  worktrees and child relays. Run `$ORCH` commands with the terminal sandbox off (or explicit
  outside-sandbox approval) and a scoped permission allow rule for the script path — for example
  `command(node /abs/path/to/orch.mjs)` — never a blanket shell or `node` allow.
- **Keep one background `wait` per run.** Start `$ORCH wait <run> --timeout 0` with the shell tool
  (`run_command`), `IsDaemon: false` (default), and a short `WaitMsBeforeAsync` (such as `500`),
  so it moves to the background at once. Keep its task id, continue working or stop calling tools
  to wait for the completion notification, handle what it reports, and start `wait` again.
- **Other long commands** go to the background the same way: Antigravity moves a command there by
  itself once `WaitMsBeforeAsync` is over, and sends a notice when it ends. A Gemini task's brief says so too.
- **No sleep-polling.** Do not run `sleep` loops or background `&`/`nohup` shells to check on tasks,
  because they waste turns and never notify cleanly; when idle, stop calling tools so the background
  `wait`'s completion wakes the turn (or use a message-interruptible `schedule` timer if you need a
  periodic check-in).
- **Read and stop background commands through `manage_task`.** Read a background command's output
  with `manage_task` (`Action: "status"`, `TaskId: "<id>"`), and end a `wait` you no longer need
  with `manage_task` (`Action: "kill"`, `TaskId: "<id>"`).
- **Start agents with `$ORCH start`, also after a context cut.** The hook `orch-skill-session.mjs`
  reminds you of this skill at the start and once after each cut. It denies the first response that
  calls `invoke_subagent` (again after each cut); repeat the call only when that tool is really what
  you need, for instance because the user asked for it. In a delegated task it always denies.
- **Where the hooks go.** Merge `integrations/agy/hooks.example.json` into
  `~/.gemini/config/hooks.json`, which works for every folder, or into a workspace's
  `.agents/hooks.json`.
- **Scope of what is verified.** This flow is verified in headless `agy` runs with workspace hooks,
  and the global file with `SessionStart` and `Stop` on `agy` 1.6.4. Longest shell command lifetime,
  interactive (non-headless) sessions, cancelling a turn during a `Stop` hook, and waking an exited
  `agy` CLI are not verified.

## Recover

`$ORCH recover [<run>] [--all]` is a read-only summary of the runs this session launched (`--all`:
every run active in the last 24 hours). It lists tasks by phase, blocked tasks, dirty worktrees,
dead processes, branches merged by hand, and the next command for each. For an idle task that
reported and still holds background processes, it gives the report path and the `result` command
under a separate heading. The same tasks appear in `groups.reported` in JSON. The dashboard
marks a live report as still running in its review digest and shows the report in the task details.
`SKILL.md` ("Setup") says when to run it.

## Skill changes

The first `orch.mjs` command of a Claude Code, Codex or Antigravity (`agy`) session, or of a delegated task, records a
fingerprint of this skill's `SKILL.md`, `references/` and `policy.json`. When they have changed on a
later command, it prints a notice on stderr and still runs. Output on stdout and `--json` stay
untouched.

- The notice names the changed files, the commits since (at most 5, in a git checkout), and what to
  read again (`SKILL.md`, "Setup", says what to do). It repeats on every command until
  `$ORCH skill --loaded` records the current fingerprint.
- `$ORCH skill` shows the recorded and the current fingerprint and what differs, and changes
  nothing.
- A caller with no session or task identity, such as a plain terminal, gets no notice.
  `AGENT_ORCH_SKILL_NOTICE=0` turns it off.

## What wakes `wait`

- **Exit 0:** a task it watches has an unread result, and `wait` names it. An idle Claude task
  can also report while its background command still runs. `--all` waits until each watched task
  has finished or reported. A result that arrives between waits wakes the next `wait` at once.
- **Exit 3:** the timeout passed.
- **Exit 5:** a task newly needs **attention**: a decision, a question, a failure, a dead, stuck,
  silent or held task, or a transient error with no retries left.
  - A question for you wakes every `wait` until you answer it with `send`, even one asked before
    that `wait` started. `wait` shows a line of it and the command that prints it whole, with its
    options and recommendation: `$ORCH questions <run> <task-id>` (`references/messages.md`).
  - A finished task that has waited `AGENT_ORCH_REVIEW_REMIND` (default 10m) with no `accept`,
    `verdict` or `close` also wakes it, once per interval per task, and `wait` prints the commands.
  - A running task with a message unread for more than `AGENT_ORCH_UNREAD_MINUTES` (default `5`;
    `0` turns it off; excludes the latest macOS sleep window when detected) wakes `wait` once per
    message (exit 5), with a line telling you to stop the task and resume it with the message as a
    delta brief. A read-only sandbox without an active hook cannot record a receipt, so
    `status` shows unconfirmed delivery and the message does not wake `wait`.
  - Other attention that was there when `wait` started is listed, but does not wake it.
  - **Items passed up to you.** When one of your tasks is not running (it was stopped, or it
    ended), an item of a task it started is yours: it would have gone to that task. `wait` lists it
    as `<run>/<task>: <kind> — <reason> (passed on: task <run>/<task> is not running)`, with the
    run of the task that needs it, and wakes for it like any other item. Results awaiting review
    count here, since nobody below reads them. Close the task, or resume its parent to handle it.
- **Exit 6:** this agent got a new unread message during the call. Read it, then run the same
  command again.
- **Notes do not wake it.** In your own session, a note that a task sends with `tell` needs no
  answer, so `wait` keeps waiting. It holds the note and prints every held note, oldest first, with
  its next exit, whatever ends it: a result, attention, or the timeout (exit 3).
  - A note sent while no `wait` ran prints with the next `wait`'s exit. Each note prints once.
  - `wait --notes` ends at the first new note instead, with exit 6. Use it when you want each note
    as it comes.
  - A question (`ask`), a handed-back decision and a message still wake `wait` at once.
  - `dispatch --follow` does not read notes, and the Stop hook does not count them; the next
    `wait` prints them.
- `wait` also names the tasks ready to dispatch or awaiting review.

A result is unread until you run `result` on it, `close` the task, `accept` it, or `resolve` its
decision. `result` on a task that handed back a decision marks the decision seen; `close` on it
marks the decision resolved. `resolve` moves the task to awaiting review, where it can be accepted.

A task that a stop ended (`stopped`) has no unread result. It counts as finished, so `wait` returns
once nothing else it watches runs, but it never wakes `wait` by itself.

By default, while a coordinator runs without `--handover`, the launching session's `wait <run>` and
Stop hook still track the launcher's own tasks alongside the coordinator, while tasks the
coordinator started report to the coordinator (and revert to the launcher if the coordinator ends,
stops, or is taken over). Only when the coordinator was started with `--handover` do the launching
session's `wait <run>` and Stop hook track the coordinator alone while the coordinator receives the
other tasks' results, questions, and notices; everything reverts to the launching session as soon as
the coordinator ends, stops, or is taken over (`references/coordinator.md`, "Handing running tasks over").

For an idle Claude task, `wait` announces each turn that ends with an `orch-result` block once.
A `done` outcome with no open decision wakes it with exit 0. A different or invalid outcome or
an open decision wakes it with exit 5. The Stop hook still lists the report as unread after
`wait` announces it. Read it with `result` or handle it with `accept`. Both keep the task and
its background work running. A wake that ends without a new report keeps the original report
and its read and announcement receipts. A later report wakes `wait` again, even with the same text.

## How `wait` and `nap` idle

`wait` and `nap` wake immediately on PID, message, or result changes, checking attention (such as
`silent`) at least every `AGENT_ORCH_PARK_MAX` (default `30s`). Inside a Claude, Codex, or Gemini
task, `nap` tracks cumulative duration per attempt and exits 2 once it would exceed
`AGENT_ORCH_NAP_BUDGET` (default `10m`), directing you to park with `park-until` (outside tasks and
in command tasks, `nap` is uncapped; `references/messages.md`).

## Parked tasks

A task that has only a wait left can **park**: it ends its turn, its agent exits and frees its
memory, and a small watcher wakes the same session later. The watcher is a shell loop with no model.
Any Claude, Codex or Gemini task can park for a wait of more than a few minutes.

- **Record the wait.** `$ORCH park-until [--every DUR] [--for DUR] [--why TEXT] [--pid PID]... -- COMMAND [ARGS...]`
  runs inside a task's shell: it finds the task from `AGENT_ORCH_RUN` and `AGENT_ORCH_TASK`. It
  records a **wake condition** for the task's current attempt in `park-until.json` in the attempt's
  folder. A later call in the same attempt replaces it.
  - `--every` defaults to `2m` and is at least `30s`. `--for` defaults to `6h` and is at most `24h`.
  - `--pid PID` (repeatable) names the process(es) the condition depends on. It records each
    process's start time at park time so a reused PID counts as gone, and refuses (exit 2) a PID
    that is already gone unless `COMMAND` already exits 0.
  - It refuses (exit 2) outside a task, in a command task, with a bad `--every`, `--for` or `--pid`,
    and when `COMMAND` is neither a file nor a program on `PATH`.
  - It prints what the agent must do next: end its turn with `PARKED: waits for <what>` and an
    `orch-result` outcome `parked`.
- **Who parks.** Any Claude, Codex or Gemini task whose attempt ends with `PARKED:`, when either it
  recorded a wake condition in that attempt, or a task it started (with `start`, in any attempt) had
  not ended for it when the attempt ended: it still ran or was parked,
  or its finish notice was not read yet. A child that ends just before the parent's result is
  written so still wakes the parent. When a child's notice has not come 2 minutes after it ended
  (its finish watcher is gone), the parent's watcher writes it. A `PARKED:` with neither does not park: the task ends
  `completed`, and `result` prints a line `not parked: ...` that says why. Command tasks never park.
- **What the watcher does (`scripts/lib/park.mjs`).** Every `--every` it runs the condition command
  in `park-until`'s cwd with the task's environment (honoring Codex `--clean-env`/`--keep-env`),
  logging to `park-condition.log`, capping each run to `--every` (clamped 10s–10m, never past
  `--for`), and checking deadlines every `AGENT_ORCH_PARK_INTERVAL` (default 1m).
- **What wakes the task.** The watcher resumes the same session, tier, and relay options (passing
  `--sandbox workspace-write` when resuming a sandboxed online Codex task) when:
  - the command exits 0, or cannot run (missing program/cwd);
  - every `--pid` process has ended while the condition still exits non-zero (checked once more
    after exit, naming the PIDs);
  - `--for` expires, an unread message arrives, or a child task finishes.

  The resume brief states which event woke the task, includes the exit code and last 40 redacted
  lines of output when relevant, and tells the agent not to re-run the check. Wake events persist
  until delivered even if admission initially defers the resume.
- **How it shows.** `status`, `wait`, `recover` and the dashboard show the task as `parked`, with
  what it waits for (including any `--pid` PIDs).
  `wait` treats it as running. It takes no parallel slot and keeps its checkout. `stop` and `close`
  end the watcher. `status`, `start`, `wait`, `dispatch` and the dashboard restart a watcher that
  died.
- **A resume that is refused.** The watcher's resume goes through `start`'s checks, so another task
  writing in the same checkout refuses it. The watcher releases its claim and tries again at the
  next check; `status` shows `resume waits: <reason>`, and `send` says the message is stored and the
  resume blocked. After `AGENT_ORCH_RESUME_BLOCKED_AFTER` (default `10m`) of refusals the task has a
  `resume blocked` attention item: `wait` exits 5, and the dashboard and escalation list it. Give the
  task its own worktree, pass `--force` to `start`, or wait for the other writer. A `start` that
  finds the watcher mid-try waits up to 20 seconds (`AGENT_ORCH_PARK_CLAIM_WAIT`) for it to let go.

## Context cap of Claude agents

Claude Code **compacts** a session, which summarizes its context to shrink it, once the context
passes a set size. Left alone, a session with a 1M-token window compacts only near 967k tokens, and
every call sends the whole context again. When `start` launches a Claude relay, it sets
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the relay's environment from `AGENT_ORCH_CLAUDE_COMPACT_WINDOW`:

- The default is `300k` (300000 tokens).
- A value from `100k` to `1M` sets it. Forms like `300000`, `300k` and `1m` work.
- `off` leaves Claude Code's own default.
- A bad value falls back to the default without failing.
- A `CLAUDE_CODE_AUTO_COMPACT_WINDOW` already set in the caller's environment, or in `agent-env.json`,
  is kept.
- The attempt records the value used, and `result` prints it on a `compact window:` line.

Codex is unchanged.

## The `Stop` hook

The `Stop` hook `scripts/hooks/orch-stop.mjs` (set up in `integrations/claude/settings.example.json`,
`integrations/codex/hooks.example.json` for Codex 0.166 and later, and `integrations/agy/hooks.example.json`
for Antigravity) blocks ending your turn, once per set of items, while any of these
holds:

- a question, an unread result or an open decision waits on you (a closed task never does, nor
  does a task that a stop ended);
- a task runs with no live `wait`.

## Question dialogs

In Claude Code (`AskUserQuestion`) and Antigravity (`ask_question`), a question dialog asks the user
to pick an option and stops your session until the user answers it. While it is open, nothing reaches you: a
`wait` that exits stays queued, scheduled prompts do not fire, the `Stop` hook does not run, and
messages wait. If the user is away, your tasks' results sit unread for hours.

So while your tasks run, do not stop to wait for the user:

- Ask in your reply instead: the question, the options and your recommendation. If the user may be
  away, also send them a message.
- Go on with your recommended option, or with work that does not depend on the answer.
- Keep `wait` running.

The hook `scripts/hooks/orch-ask.mjs` (set up in `integrations/claude/settings.example.json` and
`integrations/agy/hooks.example.json`)
refuses the dialog, and says what is in flight, while one of your tasks runs or is parked, a result
is unread, or a question or decision waits on you. Inside an orch task it always refuses, since
nobody answers a dialog there: decide what the brief covers, and hand back the rest with `ask` or
`NEEDS DECISION:`. `AGENT_ORCH_ASK_HOOK=off` turns it off.

## Automatic retry

When a task fails with a transient provider or network error, `wait` resumes it once in the same
session (`AGENT_ORCH_MAX_RETRIES`, default 1) and prints `retried <task> …`. A deliberate stop, a
timeout and a usage limit are never retried.

## States, phases and health

- A task is **finished** when its relay process has exited. Its **state** is the relay's
  `result.json` status: `completed`, `failed`, `timeout`, `aborted`, or `<cli>_unavailable`.
  `aborted` with no result means the relay died early; read `log`.
- A task reads **`stopped`** when a stop ended its current attempt: `stop`, or `close` of a task
  that still ran, recorded the stop on the task, no later `start` cleared it, and the attempt did
  not end on its own first. A relay records `aborted` on SIGTERM, and a stopped task reads `stopped`
  instead. It raises no attention item, counts as no failure, is never awaiting review or unread,
  and its health is `ok`. Its phase is still `failed`. `start` resumes it and clears the stop.
  `references/agents.md`, "Stopping a task", says what a stop reaches.
- A task counts as running only while its recorded PID is its own relay, the one that writes that
  attempt's folder. A PID that was reused, even by another task's relay, no longer keeps a dead task
  running, and `stop` and `close` never signal it.
- Its **phase** is one of:
  - `prepared`, `running`, `needs-decision`;
  - `parked`: the task ended its turn and its watcher wakes it ("Parked tasks"); `wait` counts it as
    running;
  - `failed`: any unsuccessful end, including a usage limit;
  - `awaiting-review`: completed and not accepted yet;
  - `accepted`, `integrated`.
- Its **health** is one of:
  - `ok`;
  - `silent`: running with no events for longer than its expected quiet time (persistent Codex
    tasks are never marked `silent` while their process is alive; they show `persistent · ...` and
    keep health `ok`);
  - `dead`: its process is gone without a result;
  - `transient-error`: a provider overload or a network failure.
- A running task is **stuck** when one shell command failed its last 3 runs
  (`AGENT_ORCH_STUCK_REPEATS`) with only read-only inspection, such as `cat`, `grep` or `git diff`,
  in between. Any edit, other command or success ends it. It shows in the dashboard's attention
  lane, `status` and `watch`, and wakes `wait`; nothing acts on the agent. Read its log, then `send`
  a hint, steer it, or stop it.
- A running write task is **held** when its branch or checkout has had no new commit for longer than
  `AGENT_ORCH_HOLD_AFTER` (default `45m`, a duration; `0` turns it off). A parked task, a read-only
  task, a command task and a persistent Codex task are never flagged. `status` and `watch` mark it with how long, the
  dashboard lists it in its attention lane, and `wait` returns it once per task and attempt (exit 5,
  saying to split it, steer it, or leave it, and noting the missed `checkpoint` when the plan names
  one). A new commit clears the flag.

## What `status` shows

`status` reads each session's event stream. Tokens add up across attempts, and a `~` marks partial
counts. No cost is shown, because Codex reports none. `quiet 6m · ...` means no events for 6m;
`unread msg 6m00s · ...` (or `unread 2 msgs ...`) marks a running task with a message unread past
`AGENT_ORCH_UNREAD_MINUTES` (default `5`).

In a run with a plan, `status` also shows:

- every planned task, started or not: `waiting` (with the tasks it waits on), `ready`, or the phase
  of a started one (`running`, `needs-decision`, `awaiting-review`, `accepted`, `integrated`,
  `failed`). A `ready` task notes when its brief is not ready;
- the tasks recorded outside the plan;
- a warning for each task whose branch was merged by hand without `integrate`, with the command
  that records it (`references/integrate.md`, "A branch merged by hand"). `recover` flags the same.

`--json` adds `plannedTasks`, `unplannedTasks` and `manualMerges`.

## Usage limits

Do not weigh any agent's usage when delegating, choosing an agent or tier, or scheduling work (do
not defer tasks, move them, do them inline, or mention usage in `--why`), because team plans expand
windows on demand and usage-based routing distorts measured records. Act only when a task stops on a
usage limit (`USAGE LIMIT` in `wait` or `result`), not on what `agents` shows even at 100%. Then:

1. Ping the user once per limit, with the agent and the error's reset time if it gives one: a Slack
   DM through the `post-on-slack` skill where it is available, otherwise in your reply.
2. Resume the work on another agent if it is ready (a fresh session, a full brief, and a `--why`
   naming the limit). If all are limited, say so in the ping, and retry once one works again.

### Codex and Claude: continue on API billing

Codex may sign in with a ChatGPT plan, and Claude Code may sign in with a `claude.ai` subscription
plan (Pro, Max, Ultra, Team, or Enterprise). When that plan's allowance runs out, a delegated task
can go on billed to an API key instead, with no ping and no question. This needs the agent's
fallback key set up once (`references/agents.md`, "Codex API-billing fallback" and "Claude
API-billing fallback"). `agents` shows whether each is configured (and for Claude, reports
`not needed: Claude is on API billing` while Claude is already signed in on API billing rather than
a plan). Gemini stops and coordinator/main-session stops stay as above.

- **When it continues.** A delegated Codex or Claude task stops on a usage limit and that agent's
  fallback is ready (for Claude, only when `claude auth status` shows a plan sign-in and the key
  file is readable only by the user). While Claude is signed in on API billing, nothing changes at
  all — once Claude moves to a plan, the fallback switches on automatically with no flag or code
  change. The next `wait` or `dispatch` poll, or reading the stop with `result`, starts the next
  attempt on API billing at once. It resumes the same session when the task has one (for Claude,
  passing `--allow-account-switch` on `claude` 2.1.341+ so the API key can continue the plan
  session). Otherwise it starts a fresh attempt with the brief that the stopped attempt ran, even if
  its source file changed since. It keeps the relay's options, such as the timeout, web search,
  read-only mode and sandbox, and keeps the stopped attempt's tier without counting the stop as a
  failure. `wait` prints `continued <task> on API billing: <Agent>'s plan allowance ran out`. You
  need not ask the user. `result` does not close such a stop: the task goes on in the next attempt.
- **How it shows.** `status`, `wait` and `result` show one line:
  `<Agent> plan allowance ran out, continued on API billing (attempt N)`. The attempts list marks
  those attempts `(API billing)`. `cost` and `stats` show the part of the dollars that was billed to
  the API key; plan attempts stay API-equivalent estimates.
- **What stays on API billing.** The task's later attempts on that agent, until the agent reports
  that the plan's window resets, or for 30 minutes when it reports no reset time. A new task on the
  same agent in that time also starts on API billing, so a fan-out does not hit the limit once per
  task. After that, new tasks try the plan first. Each agent's latest limit is kept in
  `<state root>/codex-plan-limit.json` or `<state root>/claude-plan-limit.json`.
- **When it does not continue.** With `AGENT_ORCH_CODEX_API_FALLBACK=0` or
  `AGENT_ORCH_CLAUDE_API_FALLBACK=0`, without the fallback key (or when Claude's key file is group-
  or world-readable), or while Claude is already on API billing. For a coordinator. For a task whose
  relay runs untrusted: `start --untrusted`, or `--untrusted` passed to the relay after `--`. When
  the task has already spent its tier's budget, counted with the tasks it started, as `cost` counts
  it. When a fresh attempt is needed and the stopped attempt's brief cannot be read. When `start`
  refuses the continuation (for example a conflicting writer or missing worktree), the refusal is
  recorded once and the stop falls back to the ordinary usage-limit stop rather than retrying on
  every poll. The budget also holds during the API attempt, as for any attempt.
- **If API billing stops too.** An attempt on API billing that stops for the key's quota or billing
  (such as OpenAI's `insufficient_quota` or Anthropic's `Credit balance is too low` /
  `billing_error`) is a usage limit as well. `result` says `<Agent> stopped on API billing too`.
  Nothing continues it: tell the user, and resume on another agent as above.
