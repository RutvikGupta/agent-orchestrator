# Agent Orchestrator

Agent Orchestrator runs Claude Code, Codex CLI and Gemini through Antigravity (`agy`) as background agents on one machine.
An orchestrating session, usually your own Claude Code, Codex or Antigravity (`agy`) session (the main session), plans the work, briefs and
dispatches agents (each writer in its own git worktree), then reviews and integrates their results.
Everything shows on a live local dashboard.

Full workflow: [skills/agent-orchestrator/SKILL.md](skills/agent-orchestrator/SKILL.md).

## Screenshots

![The board](docs/screenshots/board.png)

The board: sessions, their task trees, and the attention lane.

![A task's details](docs/screenshots/task-detail.png)

A task's details: final report, review receipts and event log.

![Messaging an agent](docs/screenshots/messages.png)

Messaging a running agent: its highlighted reply and a queued message.

![The attention lane](docs/screenshots/attention.png)

The attention lane: decisions, failures, results awaiting review and silent tasks.

## Features

- **Plan as data**: a JSON plan of tasks with owned paths, shared resources, dependencies and a `check` for each. A write task also names its expected `files`, a `checkpoint`, and, when it cannot be split, a `whole` reason. `brief` drafts each brief from a template.
- **Task splitting**: a multi-part job splits along stages and seams: an investigation first, one builder per seam, and command tasks for full suites, builds and long gates. Builders run only short, focused tests. Reviews use separate agents. `plan` refuses a write task at `strong`, `complex` or `frontier` with no `checkpoint`, and a lone `complex` or `frontier` write task with no `whole`. It only notes a missing `files` count, more than 5 files or 3 owned paths, and a missing `checkpoint` at a lighter tier. The agent commits at its checkpoint and says so with `tell`.
- **Held tasks**: a running write task with no new commit for 45 minutes (`AGENT_ORCH_HOLD_AFTER`, `0` turns it off) is flagged. `wait` returns it once, so you can split it, steer it or leave it.
- **Coordinator tasks**: `start --coordinator` runs a background lead at the main session's level: Gemini Neon when Gemini is ready, otherwise Claude on the main session's model, read again at each attempt. It plans, dispatches, reviews and integrates a whole job with several tasks while the main session stays free to answer you.
- **Dispatch**: `dispatch` starts every ready task, up to 10 per run and the machine's limits on live agents and free memory. Each writer gets its own worktree and branch.
- **Three agents, tiers by complexity**: Claude `light` (Haiku `xhigh`), `standard` (Sonnet `xhigh`), `strong` (Opus `high`), `complex` (Opus `xhigh`) and `frontier` (Fable); Codex `light`/`standard` (astra `low`), `strong` (`medium`) and `complex` (`high`); Gemini 4 via Antigravity `light` (Hydrogen `low`), `standard` (Hydrogen `high`), `strong` (Neon `medium`) and `complex` (Neon `xhigh`). `pick` shares tasks between agents by public benchmark and measured first-try record, with pinned coding shares at `strong` and `complex`. Each start records why. On Codex `complex`, opt-in `--persistent` (or `"persistent": true` in a plan) runs Codex Persistent mode for long, unsplittable tasks without flagging them silent or held while alive.
- **Cost and time**. Every task has a budget. `cost` and `stats` show dollars and time per accepted task. `stats` also breaks them down by task type.
- **Command tasks and parking**: a command that only runs or waits needs no model (`start --agent command`). A task that must judge after a wait ends its turn with `park-until`, and a watcher with no model wakes it.
- **Monitoring**: `wait` returns when a task finishes or needs you, `status` lists tasks, and `recover` summarizes a run after a restart.
- **Review**: `result` matches reported checks to the agent's log, `verify` reruns them, `review` starts a read-only reviewer on another model, `rework` sends the findings back, `verdict` records rounds, and `accept --note` says why. `review` is a fast pass: about 15 minutes, at most 5 defects that break behavior, and one-line notes for the human reviewer. `review --full` is the thorough review, and follows the user's review method file when one exists.
- **Bigger pull requests**: the orchestrator judges whether a pull request is big enough, never asking you: more than about 400 changed lines or 8 files, or a real risk. It then runs one fast-pass review before it reports the link, passes the notes for the human reviewer into the description, and runs the full gates before a merge.
- **Shared notes**: workers in one run can `share` short facts without waking anyone. Reviews, validations, independent tasks, untrusted tasks and commands stay out.
- **Heads-up on shared places**: before deploying to a server, pushing to a shared `main` or editing shared settings, `heads-up PLACE "WHAT"` records your change and shows what other sessions recorded there in the last 7 days, plus other places changed in the last 24 hours.
- **Decision inbox**: the dashboard's inbox holds one card for each question, to-do, handed-back decision or usage-limit stop that needs you. You answer in place. Each card notifies once, and routine completions are a digest line only. `ask --user` and `ask --todo` post cards, and `--done` and `--withdraw` close them.
- **Messaging**: `send`, `steer` and `reply` talk to a running agent. `ask` and `tell` let a delegated agent reach whoever started it.
- **Nested delegation**: agents can start their own agents through the same CLI, up to four levels deep, with fewer slots at each level and never a stronger tier than their own. A coordinator counts as depth 0 for its own starts.
- **Landing work**: `integrate` merges an accepted branch with `--no-ff`. `integrate --already-merged` records a branch that landed some other way, such as a squash-merged pull request; with `--pr N` it also works on a run started on a detached HEAD, with no base branch.
- **Dashboard**: inbox, task tree, attention lane with notifications, stuck-loop and held-task detection, and a message box.
- **Outside agents**: headless `codex exec`, `claude -p` and `agy -p` agents started by skill scripts appear on the board too.
- **Agents outlive the terminal**: on macOS, relays start through launchd, so quitting the terminal does not end them.
- **Long jobs**: an optional `vm-work` skill moves overnight or multi-hour work to a VM.
- **Safety**: tasks run outside the agents' sandboxes, with your network and logins. Permission rules deny force pushes, admin merges, secrets, and creating or deleting repositories. `--sandbox`, `--offline` and `--no-publish` confine a task, a kill guard blocks pattern kills, and steering never stops a commit or push.

## Architecture

### Components

```mermaid
flowchart TB
    U([You]) --> Orch["Main session<br/>Claude Code, Codex or Antigravity"]
    Orch -->|"shell commands"| CLI["orch.mjs CLI"]
    Orch -.->|"start --coordinator"| Coord["Coordinator<br/>Gemini Neon, or Claude on the main session's model"]
    Coord -->|"the same commands"| CLI
    CLI <-->|"plan, tasks, inbox items"| State[("Run state on disk")]
    CLI -->|"creates"| WT["Git worktrees<br/>one branch per writer"]
    subgraph Relays["One relay process per task"]
        RC["claude-delegate"]
        RX["codex-delegate"]
        RG["antigravity-delegate"]
        RM["command-relay, no model"]
    end
    CLI -->|"starts"| Relays
    RC --> Claude["Claude Code"]
    RX --> Codex["Codex CLI"]
    RG --> Antigravity["Antigravity agy, Gemini 4"]
    Claude -->|"edits in"| WT
    Codex -->|"edits in"| WT
    Antigravity -->|"edits in"| WT
    Relays -->|"events and result"| State
    subgraph Dash["Dashboard, 127.0.0.1:4777"]
        Board["Board and messages"]
        Inbox["Inbox<br/>cards and a digest"]
    end
    Board <-->|"tasks and messages"| State
    Inbox <-->|"cards and your answers"| State
    Hooks["Hooks"] -.->|"guard"| Orch
    Hooks -.->|"deliver messages"| Claude
    Hooks -.->|"deliver messages"| Codex
    Hooks -.->|"deliver messages"| Antigravity
```

You talk to one session, the main session, which runs `orch.mjs` commands. For a job with several
tasks it can start a coordinator, a background task that runs the same commands in its place.
The CLI keeps all run state in files, by default under `~/.local/state/agent-orchestrator`, makes a
git worktree for each writer and starts one relay process per task. Each relay runs one agent CLI
(Claude Code, Codex CLI, or Gemini through Antigravity’s `agy`) and writes its events and result back to
the state folder; a command task runs a plain command through `command-relay` with no model. The
dashboard reads the same files: its board shows the tasks and messages them, and its inbox holds the
cards that need you and writes your answers back. The hooks guard the main session and deliver
messages to agents.

### A task's life cycle

```mermaid
stateDiagram-v2
    state "Needs decision" as NeedsDecision
    state Running {
        [*] --> Working
        Working --> Checkpointed: first checkpoint committed
        Working --> Held: no new commit for 45 minutes
        Checkpointed --> Held: no new commit for 45 minutes
        Held --> Working: new commit
    }
    [*] --> Planned
    Planned --> Running: dispatch or start
    Running --> Parked: park-until
    Parked --> Running: watcher wakes it
    Running --> NeedsDecision: NEEDS DECISION
    NeedsDecision --> Running: answer with send
    NeedsDecision --> Finished: resolve
    Running --> Finished: relay exits
    Running --> Failed: error, timeout or limit
    Failed --> Running: start again
    Finished --> Reviewed: review round recorded
    Reviewed --> Running: changes, rework
    Reviewed --> Accepted: clean, accept
    Reviewed --> Closed: reject
    Finished --> Closed: close
    Accepted --> Integrated: integrate
    Integrated --> Closed: close
    Closed --> [*]
```

A plan entry waits until its prerequisites are integrated, then `dispatch` starts it. A write task's
brief names a first checkpoint, where the agent commits and says so with `tell`, so its parent can
check that early result; a running write task with no new commit for 45 minutes
(`AGENT_ORCH_HOLD_AFTER`) is held, and `wait` returns it once, so the parent can split it, steer it
or leave it. A finished task waits for review: `review` or `verdict` records a round, and a `changes`
round sends it back to running as a rework attempt, until `accept` marks the reviewed work,
`integrate` merges its branch and `close` retires the session, which the board keeps, dimmed. A
running task can also park while it waits or hand back a decision, and a failed one starts again with
`start`, one tier up after two counted failures.

### One request, start to finish

```mermaid
sequenceDiagram
    actor U as You
    participant O as Orchestrating session
    participant C as orch.mjs
    participant A as Author agent
    participant R as Reviewer agent
    U->>O: Request
    O->>C: plan, record tasks and acceptance items
    O->>C: brief, one per task
    O->>C: dispatch
    C->>A: start relay in a new worktree
    O->>C: wait
    A-->>C: events, final report, orch-result
    C-->>O: wait returns, task finished
    O->>C: result, check the claims against the log
    loop until a review round is clean
        O->>C: review
        C->>R: start read-only on another model
        R-->>C: VERDICT and findings
        O->>C: rework when it found defects
        C->>A: resume the author with the findings
        A-->>C: new result
    end
    O->>C: accept
    O->>C: integrate, merge with no-ff
    O->>O: verify the goal, full gates and each acceptance item
    O->>U: pull request link and report
```

The orchestrator writes the plan and the briefs, and starts agents through the CLI, which returns at
once. `wait` returns when a task finishes or needs attention, and the orchestrator treats each result
as claims to check: `result` matches the reported checks to the agent's log. A reviewer on another
model reads the work, and findings go back to the author with `rework` until a round is clean. After
`accept` and `integrate`, the orchestrator runs the full gates on the merged tree, checks every
acceptance item and opens the pull request.

### Working through a coordinator

```mermaid
sequenceDiagram
    actor U as You
    participant M as Main session
    participant K as Coordinator
    participant W as Workers
    participant I as Inbox
    U->>M: Request for a job with several tasks
    M->>K: start --coordinator, with the job brief
    Note over M: One wait runs in the background, the main session stays quiet
    K->>W: plan, dispatch, one agent per task
    W-->>K: checkpoints, results, questions
    K->>W: review, rework, integrate
    Note over K,W: Checkpoints, results and review rounds stay between them
    opt A decision beyond the brief
        K-->>M: ask or NEEDS DECISION, which wakes the wait
        M->>U: the question
        U->>M: the answer
        M->>K: send the answer
    end
    opt A question or a step for you alone
        K->>I: ask --user or --todo posts a card
        I-->>U: one notification
        U->>I: answer or Done, in place
        I-->>K: the answer reaches its inbox
    end
    K->>W: close the workers
    K-->>M: hand-back: pull request link, tests and result, decisions, steps only the main session can do
    M->>U: a short report
```

The coordinator runs at the main session's level, on Gemini Neon when Gemini is ready and otherwise on
Claude with the main session's model, read again at each attempt. `--agent` picks one yourself. It
works through the whole job: plan, dispatch, review, integrate and pull request. The
main session keeps one `wait` running and stays quiet. Only what needs you reaches you: a decision
the coordinator passes up through the main session, a card in the inbox for something only you can
answer or do, and the coordinator's short hand-back when it finishes. Use one for a job with several
tasks, never for a single task, which needs no middleman.

### How a plan is split and checked

```mermaid
flowchart TD
    RQ["Request"] --> J{"Tightly coupled, under about 5 files, or cannot be checked apart?"}
    J -->|"yes"| WH["One task, with a whole reason at complex or frontier"]
    J -->|"no"| INV["Investigate first when the area is unknown: a read-only task"]
    INV --> CTR["Settle the contract: the interface in both briefs, or a failing test committed"]
    CTR --> BLD["One build task per seam, each with files, a check and a checkpoint"]
    BLD --> VER["Command tasks for full suites, builds and long gates. Agents for reviews"]
    WH --> PL
    VER --> PL["plan validates and records"]
    PL --> RF{"Refused?"}
    RF -->|"yes"| FIX["Fix the plan: no checkpoint at strong or above, a lone complex or frontier write task with no whole, a conflict"]
    FIX --> PL
    RF -->|"no"| NT["Notes only: no files count, over 5 files or 3 owned paths, no checkpoint at a lighter tier"]
    NT --> DP["dispatch starts the builders"]
    DP --> CP["A builder commits at its checkpoint and tells its parent"]
    CP --> CK["The parent checks that first result early"]
    DP --> HD{"No new commit for 45 minutes?"}
    CK --> HD
    HD -->|"yes, held"| RS["wait returns it: split it, steer it or leave it"]
    RS --> RP["Re-split it into smaller tasks, then plan again"]
    RP --> PL
    HD -->|"no"| OK["Review, accept and integrate in dependency order"]
```

Work is split by independently checkable outcome, along stages and seams: an investigation first
when the area is unknown, one builder per seam, and a separate review agent.
Builders run only focused tests that take a few minutes at most. After commit or merge, the
orchestrator starts one command task per full suite, build or long gate and reads the result.
`plan` refuses a write task at
`strong`, `complex` or `frontier` with no `checkpoint`, a plan whose only write task is `complex` or
`frontier` with no `whole`, and conflicts between tasks that can run at once; a missing `files`
count, a task over 5 files or 3 owned paths without `whole`, and a missing `checkpoint` at a lighter
tier only print notes. A builder commits at its checkpoint and tells its parent, so a wrong turn
shows early. A held task can be split again: its parent plans smaller tasks in its place.

### The decision inbox

```mermaid
flowchart LR
    subgraph Posters["Who posts a card"]
        S["Main session<br/>ask --user --run"]
        A["Delegated agent or coordinator<br/>ask --user or --todo"]
        H["A handed-back decision that reaches you"]
        UL["A usage-limit stop"]
        PU["A question no agent will read, passed up"]
    end
    IB["Inbox<br/>one card each, oldest first"]
    S --> IB
    A --> IB
    H --> IB
    UL --> IB
    PU --> IB
    Posters -.->|"ask --withdraw or --done"| IB
    IB --> NO["One notification per card, never repeated"]
    NO --> U([You])
    U -->|"option, Done or free text, in place"| IB
    IB -->|"answer to a delegated agent"| AI["Its inbox, as send delivers it"]
    IB -->|"answer to a session item, decision or usage limit"| WK["wait on the run wakes, exit 6"]
    FT["Finished task awaiting review"] --> DG["Digest: one collapsed line per run, no notification"]
    AG["Items that belong to an agent"] --> LN["Attention lane, not the inbox"]
```

A card is posted by a session or an agent with `ask --user`, or with `--todo` for a step only you can
do, or raised by the board itself for a handed-back decision, a usage-limit stop or a question that no
agent will read. Each open card notifies you once and is answered in place: an agent gets the answer
in its inbox, and a session's `wait` on the run wakes with it. The poster can close its own card with
`ask --withdraw` or `ask --done`. Finished tasks that only await their orchestrator's review raise no
notification and show as one digest line per run, and items that belong to an agent stay in the
attention lane.

### Choosing the agent and the tier

```mermaid
flowchart TD
    A["Assess the task"] --> B{"Complexity sets the lowest tier"}
    B -->|"nothing to judge"| L["light"]
    B -->|"small clear change"| S["standard"]
    B -->|"bounded, needs more judgment"| ST["strong"]
    B -->|"several modules or costly mistakes"| C["complex"]
    B -->|"design or hard work, never routine"| F["frontier, Claude only"]
    L --> U
    S --> U
    ST --> U
    C --> U
    U{"Did the user name an agent?"}
    U -->|"yes"| UA["Use it"]
    U -->|"no"| N{"Needs --offline?"}
    N -->|"yes"| ND["Drop Gemini"]
    N -->|"no"| Q{"Coding at strong or complex?"}
    Q -->|"yes"| G["complex: Codex astra 45%, Gemini Neon xhigh 40%, Claude Opus 15%<br/>strong: Gemini Neon medium 60%, others 25% and 15% by score"]
    Q -->|"no"| SC["Score each agent: benchmark blended with its first-try record"]
    ND --> SC
    SC --> SH["Shares: best 50%, next 30%, last 20%"]
    G --> T["The agent furthest behind its share goes next"]
    SH --> T
    T --> W["start records the tier and why"]
    UA --> W
    F --> W
```

Start at the lowest tier the task's complexity allows. Compare the [public index and time per
task](skills/agent-orchestrator/references/tiers.md) until 5 tasks of that kind finish at a tier.
Then compare dollars and minutes per accepted task. Both include failed attempts and rework.
`pick --prefer cost` minimizes their product once every candidate has enough history. That product
also breaks ties on score and benchmark. Astra has no published time at `max` or `persistent`.

By default, `pick --type <type> --tier <tier>` blends each model's public benchmark with its first-try
acceptance on this kind of task, so the record takes over as it grows, and the agent furthest behind
its share goes next. For coding at `complex`, Codex astra (`high`) ranks first (45%) and Gemini Neon
(`xhigh`) second (40%), with Claude Opus (`xhigh`) taking 15%; at `strong`, Gemini Neon (`medium`)
stays first (60%) — all by the user's choice (`codingFirst` in `policy.json`). Live web research is
open to all three agents (`frontier` is Claude only, and `--offline` rules out Gemini).

When a Firecrawl MCP server is configured, all three agents try search and scrape first,
fall back to built-in web tools if unavailable or unsuccessful, and report which tool they used:
- **Claude** gets Firecrawl search/scrape plus `WebSearch` and `WebFetch` on networked write and
  `--no-edit` tasks (including `--sandbox` with all domains allowed), and none in `--read-only`
  (`plan` mode) or `--offline`; its relay blocks MCP calls outside the configured list.
- **Codex** keeps `--web-search live` across sandboxes (`--read-only` included) and loads Firecrawl
  from its own config.
- **Gemini** gets Firecrawl search/scrape when configured and allowed by `agy` settings, plus
  built-in `search_web` and host-networked shell commands in non-sandboxed modes (`--read-only`
  included), and none under `--sandbox`.
On Codex and Gemini, additional Firecrawl tools require an explicit request by name. Set `firecrawl.server` in
[`policy.json`](skills/agent-orchestrator/policy.json) to your server name or `""` to disable
this preference and the relay's Firecrawl grants. This leaves your own CLI permissions intact.

### Independent review of a bigger pull request

```mermaid
flowchart TD
    A["Author finished the pull request"] --> B{"Big enough? About 400 lines or 8 files, or a real risk"}
    B -->|"no"| C["Your own check is enough"]
    B -->|"yes"| P["Prepare: record head, base and merge base"]
    P --> R["review: one fast-pass reviewer, read-only, another agent<br/>about 15 minutes, at most 5 defects"]
    P --> T["Local tests run at the same time"]
    R --> V["Validate every defect yourself"]
    T --> V
    V --> D{"Any confirmed defect?"}
    D -->|"yes"| FX["rework: the author fixes, you check the fix"]
    FX --> Q{"Fix large, over about 50 lines, or a new risk?"}
    Q -->|"yes"| RR["One more round, on the delta only"]
    Q -->|"no"| N
    RR --> N
    D -->|"no"| N["Paste the notes for the human reviewer into the pull request description, unfixed"]
    N --> G["Full gates once on the merged result, before any merge"]
    G --> REF["Reflect in at most three lines"]
    REF --> L["Report the pull request link"]
    C --> L
```

The orchestrator judges for itself, and never asks, whether a pull request is big enough: more than
about 400 changed lines or 8 files, or a real risk such as security, a data migration, billing or
concurrency. One fast-pass reviewer reads it on another agent while the local tests run, and reports
at most 5 defects that break behavior; `review --full`, which follows the user's review method file
(`AGENT_ORCH_REVIEW_METHOD`, else `~/.agents/code-review/METHOD.md`), is for a real risk or when the
user asks. The orchestrator validates each defect and has the author fix the confirmed ones, and a
second round, on the delta only, runs only when the fix is large or touches a new risk. Everything
else goes to the human reviewer as notes in the pull request description, unfixed, and the full gates
run once on the merged result before any merge.

### Nested delegation

```mermaid
flowchart TD
    D0["Depth 0: the user's session<br/>starts up to 10 tasks at once<br/>any tier"]
    CO["A coordinator it started<br/>counts as depth 0 for its own starts<br/>up to 10 at once, any tier"]
    D0 -->|"start --coordinator"| CO
    D0 -->|"starts"| D1["Depth 1: a delegated agent<br/>starts up to 6 at once<br/>tier at or below its own"]
    CO -->|"starts"| D1
    D1 -->|"starts"| D2["Depth 2<br/>starts up to 4 at once"]
    D2 -->|"starts"| D3["Depth 3<br/>starts up to 2 at once"]
    D3 -->|"starts"| D4["Depth 4<br/>cannot start agents"]
    D1 -.->|"command task"| CT["Command task, no model<br/>ceiling: own tier, --max-tier or inherited cap, lowest wins"]
    CT -->|"environment limits"| SA["Agents its command starts<br/>claude -p, codex exec or agy -p"]
```

Each level gets fewer slots, since every level multiplies the agents: 10 for the user's session
(`AGENT_ORCH_MAX_PARALLEL`), then 6, 4 and 2, and a start at depth `AGENT_ORCH_MAX_DEPTH` (default 4)
is refused. A delegated agent may start a tier at its own rank or lower on any agent, never higher,
and `start` refuses the rest. A coordinator, which only a main session can start, counts as depth 0
for its own starts: it has 10 slots, any tier and no inherited ceiling, and the agents it starts are
depth 1. A command task has no model, but the agents its command starts get a ceiling, set in
`AGENT_ORCH_MAX_TIER` and in model and effort limits that `orch.mjs model` prints for a script; it is
a default, not a lock, and an explicit `--model` on a script's own `claude` or `codex` is not stopped.

## Commands

Run `node ~/.agents/skills/agent-orchestrator/scripts/orch.mjs <command>`; `help` prints the full
usage. `RUN` is a run id, a run directory, or `latest`.

### Set up and plan

| Command | What it does |
| --- | --- |
| `agents` | Agent CLIs, login state, model policy with each tier's results, usage limits |
| `pick` | Choose the agent for a task type and tier, and print a ready `--why` line |
| `model` | Print `--model` and `--effort` for a script's own agent, lowered to the ceiling |
| `new` | Create a run |
| `plan` | Validate and record the task plan; refuses a write task with no `checkpoint` or `whole` where one is required |
| `brief` | Draft a task's brief from its template, with its first checkpoint |
| `lesson` | Record a repository trap that later briefs include |
| `worktree` | Create a worktree and branch for a task |

### Start and watch

| Command | What it does |
| --- | --- |
| `dispatch` | Start every task whose prerequisites are integrated |
| `start` | Launch one agent, one command with no model (`--agent command`), or a coordinator (`--coordinator`), in the background |
| `wait` | Block until a task finishes, needs attention, is held with no new commit, or a message or inbox answer arrives |
| `status` | Every task's state, activity and tokens, and which tasks are held |
| `watch` | Live tree in the terminal |
| `dashboard` | Live tree and decision inbox as a local web page |
| `log` | Tail of a task's relay output |
| `runs` | List runs, newest first |
| `recover` | Read-only summary and next steps after a restart |
| `park-until` | In a task: park until a command succeeds, then be resumed |
| `nap` | Sleep that returns when a message arrives |
| `stop` | Terminate a running task and the tasks below it |
| `close` | Stop tasks and mark them closed |
| `takeover` | Take a job back from a coordinator: end its session only, keep every task it started running, and hand them to you |
| `rename` | Give a task a name that the views show in place of its id |

### Review and land

| Command | What it does |
| --- | --- |
| `result` | Final report, checks with evidence, touched files |
| `verify` | Rerun a gate in a finished task's directory |
| `review` | Start a read-only reviewer on another model: a fast pass, or the thorough review with `--full` |
| `verdict` | Record a review round: clean, changes or reject |
| `rework` | Resume the author with the latest review's findings |
| `accept` | Record a reviewed, committed task as accepted |
| `resolve` | Mark a handed-back decision as handled |
| `integrate` | Merge an accepted task's branch with `--no-ff`, or record one that landed by other means with `--already-merged [--pr N]` |

### Messages

| Command | What it does |
| --- | --- |
| `send` | Queue a message for a running agent (`--steer` delivers now) |
| `steer` | Deliver a task's queued messages now |
| `inbox` | A task's unread messages |
| `reply` | An agent's answer to the user's message |
| `ask` | Ask whoever started you and keep working; `--user` and `--todo` post a card to the user's inbox, `--withdraw` and `--done` close one |
| `questions` | Open questions and to-dos of a run's agents, in full |
| `tell` | A delegated agent's one-way note to whoever started it |

### Measure and tidy up

| Command | What it does |
| --- | --- |
| `cost` | Task spend against budget or each tier's cost and time per accepted task |
| `stats` | Task outcomes by agent, model, tier and type |
| `cleanup` | Remove a run's closed or integrated worktrees |
| `gc` | Collect worktrees of idle runs |
| `heavy` | Queue a heavy command until memory is available |
| `reclaim` | Stop orphan build daemons |
| `skill` | Show whether the skill's instructions changed since this session read them |

To test an edit to the skill's own instructions, `tools/skill-eval/run.mjs` gives agents the same small jobs with the old and the new text and compares what they do ([how](tools/skill-eval/README.md)).

## Install

Requires Node.js 18 or newer (22 for the tests and the `antigravity-delegate` relay), git, `jq`, and at least one of Claude Code, Codex CLI or Antigravity’s `agy` logged in;
`gh` for pull-request features. Built on macOS.

```bash
git clone https://github.com/RutvikGupta/agent-orchestrator.git ~/agent-orchestrator
cd ~/agent-orchestrator && ./install.sh
```

`install.sh` links `agent-orchestrator`, `claude-delegate`, `codex-delegate`, `antigravity-delegate`, `looper` and `daily-sweep` into `~/.agents/skills/` and `~/.claude/skills/`, the shared shell hooks into
`~/.claude/hooks/`, and a browser agent and a Chrome DevTools MCP definition into `~/.claude/`. It moves anything in the way to `~/.agents/backups/` and never writes to `~/.gemini/`. Because these are links, changes
to the checkout reach every session at once.

Merge the example entries into your settings, keeping existing entries:

- `integrations/claude/settings.example.json` into `~/.claude/settings.json`;
- `integrations/codex/hooks.example.json` into `~/.codex/hooks.json`;
- `integrations/agy/hooks.example.json` into `~/.gemini/config/hooks.json`, or into `<workspace>/.agents/hooks.json` for one workspace (each top-level key is a hook name).

In the interactive Codex CLI, open `/hooks` and review and trust the process-kill and
visible-browser entries after merging them. Codex skips new or changed hook definitions
until you trust their current hashes. An enabled entry marked **Modified** is skipped in
`codex exec`, including delegated runs. [Codex hook trust](https://developers.openai.com/codex/hooks#review-and-trust-hooks)

The hooks:

- block process kills by pattern (Claude Code and Codex);
- refuse recognizable visible-browser commands and proposed browser code when
  `AGENT_ORCH_TASK` marks a delegated task. Use a headless browser in your own context
  and close it in a `finally` block. Manual sessions remain free to open a browser (Claude Code checks Bash, Write and edit requests; Codex checks shell commands and patch additions; existing scripts and dynamically built commands are outside its checks);
- hand running agents their queued messages after each tool call (Claude Code and Codex) or before the next model call (`PreInvocation` in Antigravity);
- keep your session from ending its turn while a result, question or decision waits on you, or a task runs with no live `wait` (Claude Code, Codex and Antigravity);
- refuse the question dialog while your tasks run (Claude Code `AskUserQuestion` and Antigravity `ask_question`), and refuse a second resume of a session that still runs (Claude Code);
- start the dashboard when a session starts a sub-agent (Claude Code), and tell new main sessions to load the skill (Claude Code and Antigravity `SessionStart`).

Leave out any you do not want. The Claude example also sets `AGENT_ORCH_CODEX_APP_SERVER=1`, so the dashboard reads Codex sessions.

### Antigravity (`agy`) as the main session

Antigravity reads skills from `~/.agents/skills/`, so `install.sh` needs no extra link. Merge `integrations/agy/hooks.example.json` into `~/.gemini/config/hooks.json`, or into `.agents/hooks.json` in one workspace (see `integrations/agy/README.md`). Run `orch.mjs` commands outside Antigravity's terminal sandbox with a scoped allow rule (`command(node /abs/path/to/orch.mjs)`), keep one background `wait <run> --timeout 0` per run through `run_command` (short `WaitMsBeforeAsync`), read its output with `manage_task`, and re-arm when it reports. What is not verified: maximum shell command lifetime, interactive (non-headless) sessions, cancelling during a `Stop` hook, and waking an exited `agy` CLI.

### Known limits of Gemini tasks on Antigravity

Antigravity matches command rules one word at a time, so `sh -c` strings can escape shell rules (as they did under Cursor). The `antigravity-delegate` relay expands wildcards through 16 words and refuses longer commands starting with `git`, `gh auth status` or `gh pr merge` (plus `gh api` when API writes are denied), even safe ones. A `--sandbox` task runs without network access and may not be able to use `git`. For `.credentials*`, existing matches plus `.credentials` and `.credentials.json` are denied to file tools; credential files created under a new name during a run are not covered.

Check the agents and open the dashboard:

```bash
node ~/.agents/skills/agent-orchestrator/scripts/orch.mjs agents --refresh
node ~/.agents/skills/agent-orchestrator/scripts/orch.mjs dashboard --detach --open
```

## Credits

The Claude and Codex delegate skills come from the MIT-licensed
[delegate-skills](https://github.com/amElnagdy/delegate-skills) project. The Claude relay carries a
local patch (`skills/agent-orchestrator/references/claude-delegate-network.patch`) for network,
sandbox and publishing options. The Antigravity relay is maintained in this repository.
