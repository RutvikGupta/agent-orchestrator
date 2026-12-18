# Messages, questions and steering

Read this before you steer or message a running agent, or answer one. How to decide what an agent
hands back is in `SKILL.md`, "Decisions agents hand back".

## Finish notices

When an orch task started a task, it gets one inbox message from `agent:<run>/<task>` when each
attempt ends: ready for review, needs a decision (with the questions), or failed (with the error's
first line), plus the `result` command. `nap` and `wait` wake on it (exit 6), and so does
the watcher of a parked task. The user's session gets none; its `wait` wakes on the result.

## Questions

- A running agent asks with `$ORCH ask "<question>" [--options "a|b|c"] [--recommend a]` and keeps
  working.
- The question reaches the parent task's inbox. In a top-level run it reaches the launching session
  as a `question` that wakes its `wait` (exit 5).
- It goes to the user only with `--user`, when the parent will not read it, or once that agent is
  gone.
- **Posting to the user's inbox (sessions and agents).** A launching session (depth 0) can post a
  question or a to-do directly to the dashboard's decision inbox with
  `$ORCH ask --user --run <run> "<question or step>" [--options "a|b|c"] [--recommend a] [--title TEXT] [--link URL] [--todo]`.
  A delegated agent can also pass `--title`, `--link` (must be `http://` or `https://`), and
  `--todo` (which always goes to the user). Passing `--title` without options or `--recommend` posts
  a to-do; otherwise it posts a question.
- **Answering, marking done, and withdrawing.**
  - Answer an agent's question with `$ORCH send <run> <task-id> "<answer>"`, or from the dashboard's
    inbox card (for user items). A question clears once its own addressee answers.
  - When the user answers a session-posted item from the dashboard inbox, `$ORCH wait <run>` wakes
    (exit 6) and prints the full answer with the item's id (and `inboxAnswers` under `--json`).
  - The poster can withdraw an open item with `$ORCH ask [--run <run>] --withdraw <id> [--note TEXT]`
    or mark a to-do done from the CLI with `$ORCH ask [--run <run>] --done <id> [--note TEXT]`.
- A session's question shown to the user, because that session is gone, clears on the user's reply.
- `wait` and the Stop hook show only a line of each question; the dashboard's inbox card shows the
  whole question. Read every item whole from the CLI with `$ORCH questions` (below).

### Reading questions in full

```bash
$ORCH questions <run> [<task-id>] [--all] [--json]
```

- It prints every open question and to-do of the run (both session-posted and task-posted), or of
  one task: its id, who posted it, when, to whom, title, link, the whole text, every option, the
  recommendation, and how to answer it. Nothing is cut short.
- A question is **open** while nobody has answered or withdrawn it and, for a task question, the
  attempt that asked it still runs. A to-do stays open until marked done or withdrawn.
- `--all` also lists answered, withdrawn, and unanswered items.
- With no open item it says so. It exits 0 either way.
- `--json` gives `{run, task, counts, questions}`. Each item has `state`: `open`, `answered`,
  `unanswered` (its attempt ended first), or `withdrawn`.

### The answer record

A task's questions and their answers live in two files in its folder, `tasks/<task-id>/` in the
run's folder. Both are only ever appended to; no line is ever rewritten.

- `questions.jsonl` holds one line per question, as `ask` wrote it.
- `answers.jsonl` holds one line per answer: `question` (the question's id), `answeredAt` (when the
  answering message was sent, ISO 8601) and `answerMessage` (that message's id in the task's
  `inbox.jsonl`).

A question with no line in `answers.jsonl` has not been answered, unless it was answered before
answers were recorded (see the end of this section). If two lines name the same question, the
first counts. `questions`, `wait`, the dashboard, `send` and the Stop hook all
join the two files by question id, through `readQuestions` in `scripts/lib/inbox.mjs`.

The answer is the first message sent to the asking task after the question, in the same attempt,
by the question's own side:

- for a question to the user, a message from the dashboard's box;
- for one to the launching session, a `send`, or the user's reply when the question was shown to
  the user because the session was gone;
- for one to the parent task, a `send` (the parent answers that way).

A notice the orchestrator writes itself (a finish notice, a child's question or note, an attention
or owner notice) never answers. `send` and the dashboard's box append the answer line as they
deliver the message.

- `ask` writes the question before its notice reaches the parent, so the parent's answer always
  comes after it. It also records any answer sent while it was writing the question.
- A question asked before answers were recorded gets its line when it is answered from now on.
- A question answered before answers were recorded has no line. Its answer is still found from the
  task's messages by the rule above, and `questions --all` shows it.

## Notes

`$ORCH tell "<text>"` sends the parent a one-way note, such as "pushed #123". It needs no answer and
never reaches the user. Agents report status with `tell`, and use `ask` only for decisions.

- When the parent is a task, the note goes into that task's inbox, marked as needing no answer.
- In a top-level run, the note goes to the launching session's `wait` on the run. It does not end
  that `wait`: `wait` holds it and prints every held note, oldest first, with its next exit of any
  kind, the timeout included. A note sent while no `wait` ran prints with the next one's exit.
  Each note prints once.
- `wait --notes` ends at the first new note instead, with exit 6.

## Steering a running agent

Steer an agent instead of stopping it, for example to pass on a constraint that another agent just
found:

```bash
$ORCH send <run> <task-id> "<message>" [--steer]    # or --file FILE
```

- A Claude agent gets the message as context after its next tool call, through the `PostToolUse`
  hook in its relay's per-run `--settings` (`profile.json`, or `~/.claude/settings.json`). A Gemini
  agent gets it as a system message before its next model call, through the `PreInvocation` hook
  that its relay passes via `--add-dir` (or workspace `.agents/hooks.json` /
  `~/.gemini/config/hooks.json`). A Codex agent gets it after its next tool call (`Bash` or
  `apply_patch`) when `orch-inbox.mjs` is registered in `~/.codex/hooks.json`, enabled with a
  matching `trusted_hash` in `~/.codex/config.toml`, and neither `--ignore-user-config` nor
  `--clean-env` (without keeping `AGENT_ORCH_RUN`, `AGENT_ORCH_TASK`, and `AGENT_ORCH_HOME` when
  set) disables it. Under `--sandbox`, per-run hook config (`profile.json` and `.agy-hooks/`) sits
  outside the writable area; without `--sandbox`, file-tool and shell deny rules are best effort
  because an unsandboxed task can always write through its shell. Without an active hook, delivery
  is not guaranteed: the agent reads it only if it runs `$ORCH inbox <run> <task-id> --ack` on its
  own (or `$ORCH inbox <run> <task-id>` for read-only Codex; any message a task fetches through its
  own `inbox` command counts as read), so `send` says so and offers `--steer` or a stop-and-resume
  with a delta brief.
- Every brief tells agents to wait with `$ORCH nap <duration>` or `wait` for a few
  minutes at most. They return as soon as a message arrives. A longer wait parks
  (`references/monitor.md`, "Parked tasks"), and every brief ends its messages section with a
  paragraph that says so:
  - Never wait in the session for more than a few minutes: no sleep, nap or polling loops.
  - To wait for CI, a DAG run, a deploy or a command task, run `$ORCH park-until` (passing `--pid
    PID`, repeatable, when parking on a process it started) and end the turn with `PARKED:`.
  - To wait for tasks it started, nothing needs recording.
- **The nap budget.** Inside a Claude, Codex or Gemini task, each `nap` adds its duration to a total for
  the attempt (`naps.json` in the attempt's folder). Once the total would pass
  `AGENT_ORCH_NAP_BUDGET` (default `10m`), `nap` refuses with exit 2 and a message that says to park
  with `park-until`. Outside a task, and in a command task, `nap` is unchanged. The decisions note
  of every brief says that naps may add up to the budget, after which the agent finishes with
  `NEEDS DECISION:`.
- Send only what the agent needs. A change of goal or scope still goes through a resume with a delta
  brief (`references/review.md`, "Rework").
- **`send` steers or answers; it never adds work.** A message to a running agent is a constraint, a
  correction or an answer about the task it already has. New work that does not depend on that task
  (review findings on other files or branches, a fix the user adds, a test run) is a new task, run
  in parallel: the running agent reads messages only between steps, so everything queued on it
  waits behind its current work while other slots sit free. This holds even when the new work is on
  the branch that agent is writing (`references/plan.md`, "New work that arrives mid-run"). When
  `send` finds earlier messages still unread, it prints a note with the count and how long each one
  has waited.

### The interrupt

`--steer` (the interrupt) is for a message the agent must act on now. It delivers the message at
once, whatever the agent is doing, and says which of these it did:

- **In a shell command:** it stops that command, so the tool call returns and the message reaches
  the agent. The agent reruns the command if it still needs it. Every shell command of the turn that
  has not returned counts, also when a later tool call is open, and each is stopped. A commit, push,
  rebase, merge or other publishing command is never stopped: the message waits for it.
- **Mid-turn, but not in a shell command** (in a model call, or in another tool such as an edit or a
  sub-agent): it stops the session and resumes it in the same session, with the unread messages as
  its next prompt.
- **Idle:** the same resume (see below).

A resume keeps the task's agent, tier, mode, worktree and brief, and every relay option of the
attempt it replaces: model and effort, timeout, sandbox, network, permission rules, and what was
passed after `--`. Only the session and the prompt change. It is recorded as a new attempt with the
reason `interrupt`; the stopped attempt shows as `interrupted`, and it is neither a counted failure
nor a rework round. The task stays `running` for `wait`, the parallel limit and the plan, also in the
moment between the two relays. The stopped attempt sends its parent no finish notice when the
resume succeeds; the resumed one reports to the same parent at the same depth. If the interrupt
helper dies without starting a replacement relay, the stopped attempt sends its finish notice
after all. If it already started a relay, the notice stays suppressed until that relay is adopted
and the adopted attempt ends. The resumed prompt says the session was
interrupted to deliver a message, and that its background commands were stopped with it, so the
agent can start again what it still needs. The messages follow as they were written: no text of a
message is ever read as part of the brief.

Before it stops anything, the interrupt checks the resume with every check `start` makes. When one
fails (the task's folder is gone, say), it says why and the session runs on. Just before it stops
the session it looks at the agent's commands once more. If a publishing command has started
meanwhile, the session runs on and the message waits. If another shell command has started, that
command is stopped instead, unless it belongs to a sub-agent while the parent is idle: then it is
background work and the parent session is resumed. A command the agent starts in the instant
between that look and the stop can still be ended with the session: nothing outside the agent can
hold it back from starting one.

Every way of resuming a task (`start`, a retry, a rework, an interrupt) first claims the attempt it
replaces, so two of them never both start the next attempt. When two senders interrupt at once, one
resumes the session and the other only adds its message, which that resume or the hook delivers.
A `start` while an interrupt resumes the task is refused. `stop` and `close` end an interrupt that is
between its two relays: the task ends stopped or closed, and is not resumed. A stop or close that
comes after a resume claimed the task always wins, for a parked task's watcher too.

If a resume ends unexpectedly after it started its relay and before it saved the task, that relay is
not left alone. The next `start`, interrupt, `stop` or `close` adopts it as the task's next attempt:
`start` then starts nothing new, and `stop` and `close` stop it.

A resume is refused, with the reason, and nothing changes, for:

- a parked task: its park watcher delivers messages;
- a command task: it has no session and no agent;
- a task whose session id is not known yet, just after it started;
- a sandboxed Codex task with the network on: the Codex relay cannot resume its session;
- a task with a publishing command running in the background, its own or a sub-agent's, which
  stopping the session would end. A sub-agent's command still counts after the task ended its turn.

`$ORCH steer <run> <task-id>` does the same for messages already queued, and so does "Send now" on
the dashboard.

### Idle

An idle agent waits on background work. A Claude agent can end its turn while a command it started in the background still runs (for
example `bash watch.sh`, started with `run_in_background`). Its process stays alive, but it reads no
message until that command ends and its next turn starts. An open sub-agent call also counts as
background work after the parent's turn ends, even without a background Bash command of the
parent's own. Such a task is **idle**:

- `status`, `wait` and the dashboard show it as running, with the activity "idle: ended its turn and
  waits on its own background command `<command>`", or "background work" for an open sub-agent
  call. Its row has `idle`.
- With a message unread, it needs attention at once: `wait` exits 5 with an `unreachable` item, and
  the dashboard's attention lane lists it. It is not left until it shows as silent after 15 minutes.
- A plain `send` stores the message and says the agent will not read it until its own wait ends,
  with the commands that deliver it now: `$ORCH steer <run> <task-id>`, or `send ... --steer`.
- A message from the dashboard's box interrupts an idle task at once, since nothing else would
  deliver it.

If the idle agent has returned an `orch-result` block in this attempt, its row also has `reported`.
For example, an agent can report that a test server is ready while the server keeps running.
`wait` announces that turn once. Use `result` to read the report and `accept` to accept the work.
Both leave the relay and its background command running. `integrate` merges the accepted commit
and keeps the live worktree. Use `close` or `stop` when the background work can end.
If the command ends on its own and wakes Claude, its brief directs it to leave the command alone
and end the turn unless its orchestrator asks otherwise. The previous report remains available.

A Codex agent is never idle: `codex exec` ends its process when its turn ends. An interrupt of a
Codex agent that is not in a shell command resumes its thread the same way.

### When the agent reads its messages

`$ORCH inbox <run> <task-id>` (without `--ack` or `--all`), run by anyone but the agent itself,
prints one line above the unread
messages that says when the agent will read them: after its next tool call (Claude, or Codex with a
trusted `PostToolUse` hook); before its next model call (Gemini with its `PreInvocation` hook); when
its current shell command ends; not until its background work ends (idle); when its watcher wakes it
(parked); or only if it runs `inbox` on its own when no hook is active. Where an interrupt would
deliver them now, a second line gives the command. The dashboard shows the same line above its
message box. In `status --json`, a task row's `inbox.delivery` holds it as `{ how, text, steer }`.

## Reaching another session

Claude Code sessions can message each other with `SendMessage`; Codex and Antigravity (`agy`)
sessions take no messages from other sessions, so ask the user to pass a request on.

A Claude session's name, the one `SendMessage` and `ListAgents` use, changes when it restarts (`/restart`), so
a name that was reachable a minute ago may not be. When a name is unreachable, find the session by its
id in `ListAgents` or `claude agents --json`: a session that is still listed with a live `pid` is
running under its new name. Never resume a session that is still running: a second process on it
writes the same transcript and leaves the first one unseen. The hook `scripts/hooks/orch-resume-guard.mjs`
refuses such a `claude --resume` or `codex resume`, and `start ... -- --session <id>` refuses it too.
Resume a session only when it truly ended, the way it was started, and tell the user.

## Messages from the user

- The user can message a running task from the box under its details panel on the dashboard.
- The agent sees those as from the user and answers each with
  `$ORCH reply <run> <task-id> "<answer>"`. The dashboard shows the answer under the message and in
  the agent's log.
- `inbox <run> <task-id> --all` lists what was sent and read, and the answers; the dashboard marks
  unread messages.
- Only a tab opened by `dashboard --open` gets the key that sending needs. `dashboard --open
  --new-tab` gives it to a browser whose tab was opened another way.
