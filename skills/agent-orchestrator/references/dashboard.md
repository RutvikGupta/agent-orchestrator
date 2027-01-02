# The dashboard

Read this when the user asks about the dashboard, or when it shows or escalates something you must
act on. After the first dispatch, run `$ORCH dashboard --detach --open` and share the URL.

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
- Board builds run in a separate worker process on awake-only timers (`AGENT_ORCH_BUILD_TIMEOUT`
  default `2m`, `AGENT_ORCH_BUILD_KILL_TIMEOUT` and `AGENT_ORCH_FIRST_BUILD_TIMEOUT` default `5m`;
  see `scripts/lib/dashboard-server.mjs` and `scripts/lib/awake-clock.mjs`), so machine sleep does
  not trigger false hang kills.
- Background maintenance runs every 5 minutes (never concurrently) and logs to `dashboard.log`:
  `reclaim` stops orphaned build daemons (`AGENT_ORCH_RECLAIM=off` disables) and `gc --auto`
  collects unused worktrees (`AGENT_ORCH_AUTO_GC=off` disables; `references/worktrees.md`,
  "Automatic collection").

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
  An Antigravity session's row is read from
  `~/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/logs/transcript.jsonl`
  (`AGENT_ORCH_AGY_HOME` replaces `~/.gemini/antigravity-cli`). Antigravity keeps no list of live
  sessions, so the row shows `ended` once the recorded process is gone, unless another process
  resumed it by id (`agy --conversation <id>`). One resumed from Antigravity's own menu shows its
  state again after its first `$ORCH` command on the run. While a question dialog (`ask_question`) is
  open in it or in one of its sub-agents, that row shows `needs-decision`, "waiting for input".

## Messages to a task

The message box under a task's details delivers to its inbox (`references/messages.md`), showing
unread messages and delivery timing.

- **Idle tasks (`running · idle`):** a task waiting on its own background command reads nothing
  until that command finishes, so sending a message interrupts it immediately (even with Interrupt
  off) and resumes the session with the message.
- **Interrupt / "Send now":** stops a non-publishing shell command so the agent reads the inbox, or
  otherwise stops and resumes the session as an `interrupt` attempt keeping its relay flags (checked
  before stopping). Publishing commands (`git commit`/`push`), parked tasks, command tasks, and
  tasks without a session id yet are not interrupted; their messages wait (`references/messages.md`,
  "The interrupt").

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
link, optional attached image thumbnails (`--image FILE`, repeatable up to 6 PNG, JPEG, WebP or GIF
files of at most 10 MB each, checked by content and copied into `<run>/inbox-images/` when posted),
each option as a button with the recommendation marked, **Approve** and **Reject** on questions
posted with no `--options`, a **Done** button on to-dos, its age, one context link to jump to the
asking task's row (or main session row), and a free-text reply box. Clicking a thumbnail opens the
image full size in a keyboard- and screen-reader-accessible preview overlay (`Escape` closes,
`ArrowLeft`/`ArrowRight` steps between images, focus returns to the thumbnail). Answered cards keep
their images, and items without images show as before.
Items belonging to an agent stay in the attention lane, not in the inbox.

- **Serving inbox images.** `GET /api/inbox/image?run=<run>&id=<item-id>&index=<n>` serves only
  images recorded on an open or answered inbox item, looked up by item id and index (never by a
  path from the request), checking realpath, refusing symlinks and content mismatches, with the
  matched `Content-Type`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src
  'none'`, and the same host and loopback checks as the other endpoints.
- **Answering in place.** Clicking an option, **Approve**, **Reject**, **Done**, or submitting the
  reply box posts to `POST /api/inbox/answer` (using the same send key, `Origin`, loopback `Host`
  and JSON checks as `/api/send`). **Approve** sends `Approve` and **Reject** sends `Reject`
  through that same path. An answer to a delegated agent reaches its inbox exactly as `send` delivers it; an
  answer to a session item, handed-back decision, or session-owned usage limit writes a message that
  wakes `wait` on the run (exit 6) in full with the item's id. The card then moves into the
  collapsed **Answered** list with its answer and time.
- **One notification and a digest.** Each open inbox card notifies the user once through the
  existing escalation path (`escalations.json`, browser notification, macOS notification, and
  `notify.json`) and is never repeated for the same item. Routine completions (finished tasks
  awaiting their orchestrator's review) raise no user notification and appear below the inbox as one
  collapsed digest line per run (`N finished since you looked`) that expands to task links.
- **API shape (`/api/state`).** See `scripts/lib/dashboard-state.mjs` for exact JSON fields
  (`inbox`, `inboxAnswered`, `digest`, `remote`, and header attention badge counts).

## Progress

It comes from the records at each build (`runWork` in `scripts/lib/dashboard-state.mjs`). Only the
goals are recorded by hand (`references/plan.md`, "Recording goals").

- **Two runs at once** in one session show one bar each. Each bar then has its run's title above it,
  with the repository where the runs differ in it, because two runs with as many goals look alike.
- **The bar** in a run's header has one block per goal, in order. Beside it:
  `2 of 4 goals met`, with the number of dropped ones. No percentage stands there, because finished
  tasks do not prove a goal; hover gives an estimate (below). A block is:
  - **solid green** only when the goal is recorded as met;
  - **striped** only while an agent works on a task that serves it, or on one that such a task started
    and is parked for, as far as its tasks are, and at most 90% full. The stripes move to the right, except when the system asks for reduced motion;
  - **solid blue, with the word "check"** where it fits, when its agents are done and the goal waits for
    its proof;
  - **an empty outline** when it is not reached yet, also between two of its tasks, while its task is
    parked and nothing it started works, and after its only task failed.
- Hover or focus on a block shows the goal's text, how far it is in percent, its proof, and how far all
  goals of the bar are together. Only a met goal is 100%; any other is an estimate from its tasks, at
  most 90%, and an empty block can have one too, between two of its tasks. A dropped goal has no block; the
  bar's label for screen readers gives the reason.
- **The line under it** says what is worked on (the goal, or the task when nothing says which goal it
  serves), how many agent tasks are done, the time left for the agents' work while some run, and what
  the main session does. When no agent works and goals are open, it starts in bold with those goals
  and who has to act.
- **Without goals** there is no bar, only the line. A run that has none itself shows those of the runs
  that its leads started inside it, never those of a run that a worker started. `status`, `wait`,
  `close --all` and the Stop hook name the same goals. A run planned before goals were recorded shows
  `goals not recorded`.
- **Which tasks count** as agent tasks: the plan's and those started outside it, also in runs started
  inside the run. A review task is not counted: while it runs, the task it reviews counts as in review. A
  lead (a coordinator task) counts only in a run that has nothing else.
- **How far a task is** is an estimate from the time its agents worked against the usual time. It grows
  ever slower and is never full before the task is done. A write task keeps the last part for review and
  landing, and a later attempt goes on from there. Time that nobody works moves nothing.
- **The time left** is for the agents' work, not for the goal. A task that runs keeps at least 0.65 of
  its usual time, as past tasks did. Once the task that decides it has worked twice its usual time, the
  line says "taking longer than usual".
- **Usual times** (`scripts/lib/usual-times.mjs`) are the medians per kind (write, read-only, review,
  command) and tier of the last 30 days, from `task.json` and `result.json`. With fewer than 5 finished
  tasks, the kind's median over all tiers stands in, and with none a fixed time. The dashboard reads them
  in the background when it starts, and then every hour. Its first board waits for them, at most 3
  seconds; after that it uses the fixed times until they are read.
- **A running row** has a small bar under its elapsed time: about how far that task is.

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

- **Agents a task's shell starts.** Headless `claude -p`, `codex exec` and `agy -p` agents started by a
  task's shell stay listed while the task shows (`references/agents.md`, "Agents started outside the
  orchestrator"). A **command task** merges
  its lead agent's model, tokens, and event log into the task's own row; **other tasks** nest one
  row per child agent under the task (see `scripts/lib/dashboard-state.mjs` for row nesting).
- **Native sub-agents.** Lists host sub-agents (`native`) under their parent, folding Codex
  `guardian_review` entries into one row per parent (`references/agents.md`, "Native sub-agents"). A
  Claude Code, Codex or Antigravity session that launched no run still gets a section of its own
  while its sub-agents are active within `AGENT_ORCH_BOARD_IDLE`.
- **External agents.** Lists headless `codex exec`, `claude -p` and `agy -p` scripts started directly from a
  session under `~/.agents/`, `~/.claude/`, or a skills folder as `external` rows under that
  session (`references/agents.md`, "Agents started outside the orchestrator"). Because external
  agents take no messages and skip the model policy, start agents through `$ORCH start` when they
  can take a brief, or wrap required scripts in a command task so they are recorded even without a
  dashboard running.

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
fold behind "show N older", as do the goals of a session's earlier runs, except while an agent works in
one or it waits for the user. Sub-agent tree auto-expansion rules live in `scripts/dashboard/app.js`.
