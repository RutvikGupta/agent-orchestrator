# The dashboard

Read this when the user asks about the dashboard, or when it shows or escalates something you must
act on. `SKILL.md` step 5 says when to open it.

## The server

- `$ORCH dashboard --detach --open` starts a web server on `127.0.0.1:4777`, or reuses the running
  one, and opens it unless a tab already shows it. It waits up to a minute for a new server's first
  board. A server still building it then is reported as "still building its first board" and
  opened anyway; the tab shows the board once it is built. The address is used only when the
  server's own process listens on it, since the page gets the send key. When no such address is
  found yet, the command says the dashboard is starting and opens nothing.
- **The send key.** A tab can message running tasks only with the send key, which reaches the
  browser in the fragment of the address that `--open` opens and then serves every tab of that
  browser. Each tab tells the server whether it holds the key (never the key itself), so `--open`
  also opens a tab when tabs show the board but none holds the key: one opened by its address, or
  one opened before a server that something else started. `--open --new-tab` opens one in any case.
- It exits by itself once no task is running and no tab has shown it for 30 minutes.
  `$ORCH dashboard --stop` stops it sooner.
- `$ORCH watch` shows the same tree in a terminal, for a user who asks for it.
- The board is built in a separate worker process. While a build runs past
  `AGENT_ORCH_BUILD_TIMEOUT` (default `2m`), the page shows the last board marked stale, and the
  build keeps going: a new worker would start with cold caches and be slower still. Only a build
  past `AGENT_ORCH_BUILD_KILL_TIMEOUT` (default `5m`, never less than the stale limit) is taken for
  hung, stopped and started again. Until the first board is built, each build gets
  `AGENT_ORCH_FIRST_BUILD_TIMEOUT` instead (default `5m`, never less than the other limits): a first
  build reads everything with cold caches, often on a machine that is still busy after a restart.
- Those limits, and the rest between builds (twice the last build's time, at most a minute), count
  only the time the machine was awake. A laptop that sleeps with a build in flight shows a current
  board within seconds of waking: the build is not taken for hung, and no rest follows the sleep.
  The page gives up a board read that gets no answer in 20 seconds, says "disconnected", and reads
  again.
- Every five minutes it stops orphaned build daemons (`reclaim`; `AGENT_ORCH_RECLAIM=off` turns it
  off). Five minutes after it starts, and five minutes after each pass ends, it collects unused
  worktrees (`gc --auto`; `AGENT_ORCH_AUTO_GC=off` turns it off). The two never run at the same
  time. `references/worktrees.md` ("Automatic collection") says what it collects. Their lines go to
  the dashboard's output, which for `--detach` is `dashboard.log` under the state root.

## What it shows

- One section per launching session, holding all of its runs, and each child session: agent, model,
  why that agent was chosen, state, steps, tokens, session id, and current activity.
- Any parked task shows as `parked`, with what it waits for (`references/monitor.md`, "Parked tasks").
- A command task that prints `orch-remote:` markers (`references/agents.md`, "Command tasks")
  shows the remote model followed by ` (<where>)`, remote steps, tokens, elapsed time and
  `<where> · <activity>` in its row. Its details list the remote agent as running on `<where>`, and
  mirrored remote events (`orch-remote-event:` / `remote-follow --events`) appear in its event log
  as thinking, text and tool calls marked with `<where>`. `/api/state` includes its `remote` object
  and counts its tokens and cost once in section totals.
- Clicking a session shows its final report and its live event log. The log opens at the newest
  events and follows new output while the reader is at the bottom.
- A main session's details list up to 500 of your latest prompts, newest last.
- For a task, the panel also shows its receipts: its brief, one line per attempt (clicking one shows
  that attempt's log), each check's saved evidence, and your `verify` runs, `verdict` rounds and
  acceptance.
- The header shows the free disk space on the volume that holds
  the state root, for example "disk 42 GB free". It turns amber, with "· low", below twice
  `AGENT_ORCH_MIN_FREE_DISK` (default `15GB`), and red, with "· below minimum", below the minimum,
  when no worktree can be created. Its tooltip gives the volume's size and the commands that free
  space. `/api/health` carries the same reading as `disk`: `freeBytes`, `totalBytes`, `minBytes`,
  `low`, `critical`, `summary` and `title`.
- A main session's state comes from `claude agents --json` when Claude Code reports that session
  (`stateSource` on the row), and from its transcript otherwise. It shows `ended` when its process
  is gone and the session has no live process. Codex's app server is read only with
  `AGENT_ORCH_CODEX_APP_SERVER=1`, because a standalone server cannot see threads another Codex process runs.

## Messages to a task

The box under a task's details sends it a message (`references/messages.md`).

- **The waiting list.** Above the box, "Waiting for the agent (N)" lists every message the agent has
  not read yet, oldest first. Each row shows who sent it, when, how long it has waited, and its text.
  A message just sent from the page shows at once as "sending…", until the board lists it. A long
  list scrolls inside its own area, so the box stays in view. The list shows only while a message
  waits.
- **The delivery line.** Under the heading, one line says when the agent will read the messages, for
  example "It reads them after its next tool call." It is the line `$ORCH inbox` prints. A message
  that has waited 30 seconds adds a hint about interrupting.
- **The row marker.** A row with unread messages shows `✉ N waiting` after its name, and its tooltip
  lists them with their senders. Every row that takes messages shows it: a nested run's task, a
  renamed task, and a command task's row.
- **Idle tasks.** A task that ended its turn and waits on its own background command shows
  `running · idle`, and its activity says what it waits on. It reads nothing until that command ends.
  So a message from the box interrupts it at once, even with the Interrupt option off: its session
  is stopped and resumed with the message. While that resume runs, the row shows
  `running · resuming`.
- **Send now and the Interrupt option.** "Send now" in the waiting list, and a send with the
  Interrupt option on, deliver at once. What they do depends on what the agent is doing:
  - In a shell command: the command is stopped, so the agent reads the messages. A commit, push or
    other publishing command is never stopped; the messages wait for it.
  - Not in a shell command: the session is stopped and resumed in the same session, with the unread
    messages as its next prompt. This is a new attempt, with the reason `interrupt`, and every relay
    option of the attempt it replaces. The resume is checked first: one that cannot start stops
    nothing.
  - A parked task, a command task, a task whose session id is not known yet, and one
    with a publishing command still running are not interrupted. The messages wait for its next
    step (`references/messages.md`, "The interrupt").
- **The status line.** The line under the box says which of these happened: "Stopped `npm test` …
  so it reads it now", "Interrupted: the agent … so its session is resuming with the message", or
  "Not interrupted: …" with the reason. When another interrupt is already resuming the session, it
  says so.

## The inbox

The **Inbox** sits at the top of the board, above every digest, lane and run table. It holds one card
for each open item that needs the user:

- questions posted with `$ORCH ask --user`, and task questions passed up to the user by the
  addressee rules;
- handed-back decisions (`needs-decision`) that reach the user;
- usage-limit stops;
- user questions and to-dos posted by a session or task with `$ORCH ask --user --run <run>` or
  `--todo` (`references/messages.md`, "Questions").

Open cards sort oldest first so a decision never sits below routine updates. Each card shows who
asks (run, task or session, agent), the whole question without truncation, an optional title and
link, each option as a button with the recommendation marked, a **Done** button on to-dos, its age,
one context link to jump to the asking task's row (or main session row), and a free-text reply box.
Items belonging to an agent stay in the attention lane, not in the inbox.

- **Answering in place.** Clicking an option, clicking **Done**, or submitting the reply box posts
  to `POST /api/inbox/answer` (using the same send key, `Origin`, loopback `Host` and JSON checks as
  `/api/send`). An answer to a delegated agent reaches its inbox exactly as `send` delivers it; an
  answer to a session item, handed-back decision, or session-owned usage limit writes a message that
  wakes `wait` on the run (exit 6) in full with the item's id. The card then moves into the
  collapsed **Answered** list with its answer and time.
- **One notification and a digest.** Each open inbox card notifies the user once through the
  existing escalation path (`escalations.json`, browser notification, macOS notification, and
  `notify.json`) and is never repeated for the same item. Routine completions (finished tasks
  awaiting their orchestrator's review) raise no user notification and appear below the inbox as one
  collapsed digest line per run (`N finished since you looked`) that expands to task links.
- **API shape (`/api/state`).** Each section keeps all existing fields and adds:
  - `inbox`: open user cards, oldest first, each `{id, itemId, kind, source, runId, runGoal, task,
    taskName, agent, attempt, targetKey, title, question, options, recommend, link, sinceMs, time,
    passed, agentGone, state}` (`kind` is `"question"`, `"todo"`, `"needs-decision"` or
    `"usage-limit"`; `source` is `"session"` or `"task"`).
  - `inboxAnswered`: answered cards, newest first, adding `answeredAt`, `answer` and `answeredVia`.
  - `digest`: per-run routine completions, each `{runId, runGoal, count, latestMs, tasks}` where
    each task has `{key, id, name, agent, outcome, finishedMs}`.
  - The header's `N need attention` badge counts open inbox cards.

## The attention lane

It lists what needs someone: questions from running agents, decisions, failures, results awaiting
review, and silent, stuck or unreachable tasks (`references/monitor.md`).

- An item for the agent that must act (the orch task that started the task, or the session that
  launched a top-level run) shows muted, "for <agent>", and never counts in the header's "N need
  attention".
- **An agent that is not running passes its items up.** When that orch task is not running (it
  was stopped, it ended, or its record is gone), the item goes to whom that task itself reports:
  the task that started it, or the session that launched the top run, and so on up the chain to
  the first agent that runs, however long the chain. Records that loop back give the item to the
  user. Its reason ends with whom it passed, such as "(passed on: task
  <run>/<task> is not running)", and `/api/state` lists them in the item's `passed`. The session
  sees such items in its `wait` (`references/monitor.md`, "What wakes `wait`").
- The user's items are usage limits, `ask --user`, and items whose chain ends at a run started from
  a terminal or at an agent that no longer takes them.
- An agent no longer takes its items when its run is gone, or when it is a session with no live
  `wait` on its run (parked ones count): at once when its recorded process has ended, otherwise
  after `AGENT_ORCH_AGENT_GRACE` (default 15m, at least twice `AGENT_ORCH_PARK_MAX`).
- Whether that session's process still lives changes only what its items say, never who gets them.
  While it is alive, also as a resumed session in a new process, it is not called gone: its items
  say that it is not reading its results, and `/api/state` gives them no `gone`. When the board
  cannot tell, they say only what is known: how long the session has had no wait, and that its
  recorded process ended, if it did. Each item's `agentState` holds what is said.
- A task that a stop ended reads `stopped` and has no item: it did not fail.
- A decision handed back in a top-level run goes to its session first.
- An `unreachable` item is a running task that ended its turn and waits on its own background
  command while a message waits unread. Nothing reaches it until that command ends, so it does not
  wait to show as silent. The item names the `steer` command that delivers the message now, and so
  does "Send now". It comes after stuck and before awaiting review (`references/messages.md`, "Idle").
- A review left waiting longer than `AGENT_ORCH_REVIEW_STALE` (default 24h) leaves the lane;
  `recover` still lists it.

## Escalation

A user's item that stays unhandled for `AGENT_ORCH_ESCALATE_AFTER` (default 10m), or a decision or
question that stays unhandled for `AGENT_ORCH_DECISION_ESCALATE_AFTER` (default 2m, or the first
when that is shorter), goes to the user once. The check runs every tenth of the shorter delay, from
1 to 10 seconds. It reaches the user while the dashboard runs, even with no tab open, through:

- a macOS notification (`AGENT_ORCH_NOTIFY=off` turns it off);
- a browser notification;
- the command in `notify.json` under the state root (`~/.local/state/agent-orchestrator`, or
  `AGENT_ORCH_HOME`), if that file exists: `{"command": ["/absolute/program", "arg"]}`, which gets the
  item as JSON on stdin.

An item for an orch task goes to that task instead, once, as an inbox message with what to do. One
for a session sends nothing, since its `wait` wakes on it. An item passed up goes to the agent it
reached, the same way. Once that agent is gone, or cannot take the message, the item goes to the
user and says why:

- "orchestrator session 425c2bc2 is gone (its process has ended); review-me has waited 25m for
  review".
- "orchestrator session 425c2bc2 is not reading its results: its process is alive (pid 4242) but
  has had no wait on this run for 3h; it may be stopped in a question dialog or a long turn;
  review-me has waited 25m for review". Look at that session rather than for a dead one
  (`references/troubleshooting.md`).
- "orchestrator session 425c2bc2 has had no wait on its run for 3h; review-me has waited 25m for
  review", when the board cannot tell whether its process lives.
- "task <run>/<task> is gone (it is not running); kid has waited 25m for review", for an orch task.

So review results as `wait` returns them, and handle attention as soon as `wait` exits 5.

## Agents it finds on its own

- **Agents a task's shell starts.** A task whose shell starts headless agents (a script that runs
  `claude -p` or `codex exec`, such as a review script) shows those agents, whatever the script or model.
  Headless `agy -p` processes started outside the orchestrator are not listed.
  A finished agent stays listed while its task shows. Which agents are seen with no dashboard
  running is in `references/agents.md`, "Agents started outside the orchestrator".
  - **A command task** has no model, so the agents its command runs are its work, and they get no
    rows. Once the board finds one, the task's row shows it:
    - The model, session and event log are those of the lead agent: the one of the latest
      attempt, a running one first, then the most recently active. When its agents ran more than
      one model, the model reads `+N` for the others.
    - The steps and tokens include the agents', and the section's totals count them once.
    - The activity is the lead agent's while it and the task both run, and the command's latest
      output line otherwise.
    - The details list each agent: its kind, model, state and session.
    - The log of an earlier attempt is the command's own output.
    - The agents' own Agent-tool sub-agents, and any run they launch, nest under the task's row.
  - **Any other task** gets one row per agent, nested under the task. The row shows the agent's own
    kind, model, state, steps, tokens and activity, and its details show its events, read from its
    transcript. Its tokens count in the section's totals, not in the task's own cell. After a
    resume, the row says which attempt started it. The agent's own Agent-tool sub-agents, and any
    run it launches, nest under its row. The task's details list its agents in one line, each
    linking to its row.
- **Native sub-agents.** It lists, as `native`, the sub-agents that the launching session or its
  tasks started with their host's own tool. It sums Codex's automatic approval reviews into one row
  per parent, as `status` and `watch` do. Other Claude Code sessions whose sub-agents ran recently
  get a section too: a personal `SubagentStart` hook starts the dashboard and opens it unless a tab
  shows it. `references/agents.md` ("Native sub-agents") says how they are found.
- **External agents.** It lists, as `external`, the headless Codex and Claude Opus agents
  (`codex exec`, `claude -p`) that a script under `~/.agents/`, `~/.claude/` or a skills folder
  started from a session, outside the orchestrator, such as a review script's `codex exec review`.
  Each goes under the session that ran the script, named after the script (`codex-review`), and
  stays listed after it exits. Its own sub-agents get no rows, and a Codex agent's sub-threads
  count in its tokens. One started from a task's shell is not an external row: the first bullet
  covers it. Such an agent takes no messages and skips the model policy, so start agents through
  `$ORCH start` when they can take a brief. A script that must run its own `codex exec` or
  `claude -p` is seen with no dashboard running when it runs as a command task.
  `references/agents.md` ("Agents started outside the orchestrator") says how they are found.

## Model ceiling warnings

A command task that has a ceiling (`references/agents.md`, "Model ceilings") shows a warning in its
activity column, after its current activity, for each agent that goes past it:

- `⚠ <agent> (<cli> <model>) exceeds the <tier> ceiling`: `policy.json` lists the model for that
  CLI, and it is stronger than the ceiling.
- `⚠ <agent> (<cli> <model>) unrecognized model`: `policy.json` does not list the model for that
  CLI, so it cannot be compared with the ceiling.

The warning covers every agent that the command ran, in any attempt, and the Agent-tool
sub-agents of its Claude agents, at any depth. An agent whose model is not known yet gets none. A
Codex agent's sub-threads and a Claude Workflow's agents have no rows, so they are not checked. A
task with no ceiling gets no warning, and neither does an agent task.

The warning only informs: nothing is stopped. It stays while the agent is listed. To clear it, find
where the script or sub-agent names that model, and change it.

## Idle runs

A run or session leaves the dashboard once nothing in it has run for `AGENT_ORCH_BOARD_IDLE`
(default 2h); `status` and `result` still read it. Rows quiet for `AGENT_ORCH_ROW_IDLE` (default 30m)
fold behind "show N older".

A row with sub-agents opens by itself only when it is a running agent, or a main session, with a
running row somewhere under it. A finished agent's sub-agents stay closed under its row, on every
page load too, even while one of them still runs: the row then reads "+N hidden · M running".
Click the row or its arrow to open it.
