# Agent Orchestrator

Agent Orchestrator runs Claude Code, Codex CLI and Gemini through Cursor’s `agent` sessions as background agents on one machine.
An orchestrating session, usually your own Claude Code or Codex session, plans the work, briefs and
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

- **Plan as data**: a JSON plan of tasks with owned paths, shared resources, dependencies and a `check` for each; `brief` drafts each brief from a template.
- **Dispatch**: `dispatch` starts every ready task, up to 8 per run and the machine's limits on live agents and free memory. Each writer gets its own worktree and branch.
- **Three agents, tiers by complexity**: Claude `light`, `standard`, `strong`, `complex` and `frontier`; Codex and Gemini 4 `light`, `standard`, `strong` and `complex`. `pick` shares tasks between agents by public benchmark and measured first-try record, with Gemini Neon first for coding. Each start records why.
- **Cost**: every task has a budget. `cost` and `stats` show cost per accepted task by agent, tier and task type.
- **Command tasks and parking**: a command that only runs or waits needs no model (`start --agent command`). A task that must judge after a wait ends its turn with `park-until`, and a watcher with no model wakes it.
- **Monitoring**: `wait` returns when a task finishes or needs you, `status` lists tasks, and `recover` summarizes a run after a restart.
- **Review**: `result` matches reported checks to the agent's log, `verify` reruns them, `review` starts a read-only reviewer on another model, `rework` sends the findings back, `verdict` records rounds, and `accept --note` says why. A bigger pull request gets an independent review first.
- **Messaging**: `send`, `steer` and `reply` talk to a running agent. `ask` and `tell` let a delegated agent reach whoever started it.
- **Nested delegation**: agents can start their own agents through the same CLI, up to four levels deep, with fewer slots at each level and never a stronger tier than their own.
- **Dashboard**: task tree, attention lane with notifications, stuck-loop detection, and a message box.
- **Outside agents**: headless `codex exec` and `claude -p` agents started by skill scripts appear on the board too.
- **Agents outlive the terminal**: on macOS, relays start through launchd, so quitting the terminal does not end them.
- **Long jobs**: an optional `vm-work` skill moves overnight or multi-hour work to a VM.
- **Safety**: tasks run outside the agents' sandboxes, with your network and logins. Permission rules deny force pushes, admin merges, secrets, and creating or deleting repositories. `--sandbox`, `--offline` and `--no-publish` confine a task, a kill guard blocks pattern kills, and steering never stops a commit or push.

## Architecture

### Components

```mermaid
flowchart TB
    U([You]) --> Orch["Orchestrating session<br/>Claude Code or Codex"]
    Orch -->|"shell commands"| CLI["orch.mjs CLI"]
    CLI <-->|"plan, tasks, inbox"| State[("Run state on disk")]
    CLI -->|"creates"| WT["Git worktrees<br/>one branch per writer"]
    subgraph Relays["One relay process per task"]
        RC["claude-delegate"]
        RX["codex-delegate"]
        RG["cursor-delegate"]
        RM["command-relay, no model"]
    end
    CLI -->|"starts"| Relays
    RC --> Claude["Claude Code"]
    RX --> Codex["Codex CLI"]
    RG --> Cursor["Cursor agent, Gemini 4"]
    Claude -->|"edits in"| WT
    Codex -->|"edits in"| WT
    Cursor -->|"edits in"| WT
    Relays -->|"events and result"| State
    Dash["Dashboard<br/>127.0.0.1:4777"] <-->|"board and messages"| State
    Hooks["Hooks"] -.->|"guard"| Orch
    Hooks -.->|"deliver messages"| Claude
    Hooks -.->|"deliver messages"| Codex
```

You talk to one orchestrating session, which runs `orch.mjs` commands. The CLI keeps all run state in
files, by default under `~/.local/state/agent-orchestrator`, makes a git worktree for each writer and
starts one relay process per task. Each relay runs one agent CLI (Claude Code, Codex CLI, or Gemini
through Cursor's `agent`) and writes its events and result back to the state folder; a command task
runs a plain command through `command-relay` with no model. The dashboard reads the same files and can
message running tasks, and the hooks guard the orchestrating session and deliver messages to agents.

### A task's life cycle

```mermaid
stateDiagram-v2
    state "Needs decision" as NeedsDecision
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

A plan entry waits until its prerequisites are integrated, then `dispatch` starts it. A finished task
waits for review: `review` or `verdict` records a round, and a `changes` round sends it back to running
as a rework attempt. `accept` marks the reviewed work, `integrate` merges its branch, and `close`
retires the session, which the board keeps, dimmed. A running task can park while it waits, or hand back
a decision; a failed one starts again with `start`, one tier up after two counted failures.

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
    U -->|"no"| N{"Needs live web or offline?"}
    N -->|"live web"| CX["Codex only"]
    N -->|"offline"| ND["Drop Gemini"]
    N -->|"neither"| Q{"Coding at strong or complex?"}
    Q -->|"yes"| G["Gemini Neon first with 60%, the others split 25% and 15% by score"]
    Q -->|"no"| SC["Score each agent: benchmark blended with its first-try record"]
    ND --> SC
    SC --> SH["Shares: best 50%, next 30%, last 20%"]
    G --> T["The agent furthest behind its share goes next"]
    SH --> T
    T --> W["start records the tier and why"]
    UA --> W
    CX --> W
    F --> W
```

The tier table sets the lowest tier a task's complexity allows; at or above that floor, the lowest cost
per accepted task decides, never a bigger model for comfort. `pick --type <type> --tier <tier>` then
chooses the agent: each agent's score blends its model's public benchmark with its own first-try
acceptance on this kind of task, so the record takes over as it grows, and the agent furthest behind
its share goes next. For coding at `strong` and `complex`, Gemini Neon ranks first by the user's choice
(`codingFirst` in `policy.json`). Live web research is Codex only, `frontier` is Claude only, and
`--offline` rules out Gemini.

### Independent review of a bigger pull request

```mermaid
flowchart TD
    A["Author finished the pull request"] --> B{"Big enough? Judge size, spread and risk"}
    B -->|"no"| C["Your own check is enough"]
    B -->|"yes"| M["Read the user's review method file, if one exists"]
    M --> P["Prepare: record head, base and merge base, collect the claims"]
    P --> R1["review: the whole diff, read-only, another agent"]
    P --> R2["2 or 3 single-focus reviewers for a large or risky diff"]
    R1 --> V["Validate every finding yourself"]
    R2 --> V
    V --> D{"Any confirmed finding?"}
    D -->|"yes"| FX["rework: the author fixes, gates run again"]
    FX --> RR["Re-review the delta only"]
    RR --> K{"Round clean, or two rounds done?"}
    K -->|"no"| V
    K -->|"yes"| REF
    D -->|"no"| REF["Reflect: what it caught, dropped and could not check"]
    REF --> L["Report the pull request link and the reflection"]
    C --> L
```

The orchestrator judges for itself whether a pull request is big enough, and never asks: more than
about 150 changed lines or 3 files, or a risk such as security or a data migration, is big enough.
Reviewers run read-only and in parallel, on agents other than the author, and follow the user's review
method file when one exists (`AGENT_ORCH_REVIEW_METHOD`, else `~/.agents/code-review/METHOD.md`). The
orchestrator validates every finding, has the author fix the confirmed ones, and re-reviews only the
delta, for at most two rounds. It ends with a short reflection in its report.

### Nested delegation

```mermaid
flowchart TD
    D0["Depth 0: the user's session<br/>starts up to 8 tasks at once<br/>any tier"]
    D0 -->|"starts"| D1["Depth 1: a delegated agent<br/>starts up to 6 at once<br/>tier at or below its own"]
    D1 -->|"starts"| D2["Depth 2<br/>starts up to 4 at once"]
    D2 -->|"starts"| D3["Depth 3<br/>starts up to 2 at once"]
    D3 -->|"starts"| D4["Depth 4<br/>cannot start agents"]
    D1 -.->|"command task"| CT["Command task, no model<br/>ceiling: own tier, --max-tier or inherited cap, lowest wins"]
    CT -->|"environment limits"| SA["Agents its command starts<br/>claude -p or codex exec"]
```

Each level gets fewer slots, since every level multiplies the agents: 8 for the user's session
(`AGENT_ORCH_MAX_PARALLEL`), then 6, 4 and 2, and agents at depth `AGENT_ORCH_MAX_DEPTH` (default 4)
cannot start agents at all. A delegated agent may start a tier at its own rank or lower on any
agent, never higher, and `start` refuses the rest. A command task has no model, but the agents its
command starts get a ceiling, set in `AGENT_ORCH_MAX_TIER` and in model and effort limits that
`orch.mjs model` prints for a script. The ceiling is a default, not a lock: an explicit `--model` on a
script's own `claude` or `codex` is not stopped.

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
| `plan` | Validate and record the task plan |
| `brief` | Draft a task's brief from its template |
| `lesson` | Record a repository trap that later briefs include |
| `worktree` | Create a worktree and branch for a task |

### Start and watch

| Command | What it does |
| --- | --- |
| `dispatch` | Start every task whose prerequisites are integrated |
| `start` | Launch one agent, or one command with no model, in the background |
| `wait` | Block until a task finishes, needs attention, or a message arrives |
| `status` | Every task's state, activity and tokens |
| `watch` | Live tree in the terminal |
| `dashboard` | Live tree as a local web page |
| `log` | Tail of a task's relay output |
| `runs` | List runs, newest first |
| `recover` | Read-only summary and next steps after a restart |
| `park-until` | In a task: park until a command succeeds, then be resumed |
| `nap` | Sleep that returns when a message arrives |
| `stop` | Terminate a running task and the tasks below it |
| `close` | Stop tasks and mark them closed |
| `rename` | Give a task a name that the views show in place of its id |

### Review and land

| Command | What it does |
| --- | --- |
| `result` | Final report, checks with evidence, touched files |
| `verify` | Rerun a gate in a finished task's directory |
| `review` | Start a read-only reviewer on another model |
| `verdict` | Record a review round: clean, changes or reject |
| `rework` | Resume the author with the latest review's findings |
| `accept` | Record a reviewed, committed task as accepted |
| `resolve` | Mark a handed-back decision as handled |
| `integrate` | Merge an accepted task's branch with `--no-ff` |

### Messages

| Command | What it does |
| --- | --- |
| `send` | Queue a message for a running agent (`--steer` delivers now) |
| `steer` | Deliver a task's queued messages now |
| `inbox` | A task's unread messages |
| `reply` | An agent's answer to the user's message |
| `ask` | A delegated agent asks whoever started it, and keeps working |
| `questions` | Open questions of a run's agents, in full |
| `tell` | A delegated agent's one-way note to whoever started it |

### Measure and tidy up

| Command | What it does |
| --- | --- |
| `cost` | What a task and its agents cost against the tier's budget; each tier's cost per accepted task |
| `stats` | Task outcomes by agent, model, tier and type |
| `cleanup` | Remove a run's closed or integrated worktrees |
| `gc` | Collect worktrees of idle runs |
| `heavy` | Queue a heavy command until memory is available |
| `reclaim` | Stop orphan build daemons |
| `skill` | Show whether the skill's instructions changed since this session read them |

## Install

Requires Node.js 18 or newer (22 for the Cursor relay and the tests), git, `jq`, and at least one of Claude Code, Codex CLI or Cursor’s `agent` logged in;
`gh` for pull-request features. Built on macOS.

```bash
git clone https://github.com/RutvikGupta/agent-orchestrator.git ~/agent-orchestrator
cd ~/agent-orchestrator && ./install.sh
```

`install.sh` links `agent-orchestrator`, `claude-delegate`, `codex-delegate` and `cursor-delegate` into `~/.agents/skills/` and `~/.claude/skills/`, the three shell hooks into
`~/.claude/hooks/`, and a browser agent and a Chrome DevTools MCP definition into `~/.claude/`. It moves anything in the way to `~/.agents/backups/`. Because these are links, changes
to the checkout reach every session at once.

It does not edit settings. Merge them yourself:

- `integrations/claude/settings.example.json` into `~/.claude/settings.json`;
- `integrations/codex/hooks.example.json` into `~/.codex/hooks.json`.

The hooks:

- block `pkill`, `killall` and `kill $(pgrep ...)` (Claude Code and Codex);
- hand running agents their queued messages after each tool call (Claude Code and Codex);
- keep your session from ending its turn while a result, question or decision waits on you, or a task runs with no live `wait` (Claude Code and Codex);
- refuse the question dialog while your tasks run, and refuse a second resume of a session that still runs (Claude Code);
- start the dashboard when a session starts a sub-agent, and tell new sessions to load the skill (Claude Code).

Leave out any you do not want. The Claude example also sets `AGENT_ORCH_CODEX_APP_SERVER=1`, so the dashboard reads Codex sessions.

Check the agents and open the dashboard:

```bash
node ~/.agents/skills/agent-orchestrator/scripts/orch.mjs agents --refresh
node ~/.agents/skills/agent-orchestrator/scripts/orch.mjs dashboard --detach --open
```

## Credits

The Claude and Codex delegate skills come from the MIT-licensed
[delegate-skills](https://github.com/amElnagdy/delegate-skills) project. The Claude relay carries a
local patch (`skills/agent-orchestrator/references/claude-delegate-network.patch`) for network,
sandbox and publishing options. The Cursor relay is maintained in this repository.
