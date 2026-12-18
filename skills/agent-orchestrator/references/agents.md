# Agents: how each implementer behaves

Read this before you brief or start an agent whose abilities, modes, flags or model ceiling matter,
and before your first command task. Facts come from each delegate skill's relay
(`~/.agents/skills/<agent>-delegate/`; Gemini's relay is `antigravity-delegate`, which runs
Antigravity's `agy` CLI). Its `SKILL.md` and `references/dispatch-and-poll.md` remain
the authority on flags; check `relay.mjs --help` for the installed version. Which agent and tier to
use is decided in `SKILL.md` ("Choose the agent and model"); the models live in `../policy.json`.

## What each agent can do

These are hard limits of the relays on this machine:

- **Run commands without editing** (reproduce a bug, confirm a finding with a short focused test, take
  screenshots, read `git log`): `--no-edit` on any agent (keeps shell, network, and writes outside
  any git checkout; denies repository edits and publish commands — see `--no-edit` below). For
  offline read-only commands on Codex, `--read-only` also works.
- **Live web research** is open to Claude, Codex and Gemini (`pick --type research --tier <tier>`).
  What each agent has by mode:
  - **Claude:** Firecrawl `firecrawl_search` / `firecrawl_scrape` (when an HTTP/SSE server is
    configured in `~/.claude.json`) plus built-in `WebSearch` and `WebFetch` in networked write and
    `--no-edit` modes (including `start --sandbox` without `--offline`, which passes
    `--allow-domain *`); **no web tools or MCP** in `--read-only`, `--offline`, or domain-restricted
    runs without `--allow-domain *` (`--read-only` is `plan` mode with no shell either, while
    `--offline` and domain-restricted write/`--no-edit` modes keep the shell).
    `--dangerously-skip-permissions` omits Firecrawl MCP.
  - **Codex:** `-- --web-search live` works under **every** sandbox (`--read-only` included) and
    is re-passed on resume. With Firecrawl preferred, `start` defaults to live search unless
    `--offline` applies. An explicit search mode wins. Otherwise, when no mode is passed,
    Codex uses its configured mode (usually `cached`).
    `--offline` adds a brief instruction to stay offline and keeps shell networking off, but does not
    disable `-c web_search=live` or suppress Codex's user config (pass `-- --ignore-user-config` to
    drop user MCP servers). Shell networking (`curl`, `gh`) works in write, `--no-edit`, and
    `--sandbox`, and is enforced offline in `--read-only` and `--offline`.
  - **Gemini (`agy`):** Firecrawl `firecrawl_search` / `firecrawl_scrape` when `firecrawl.server` is
    configured and allowed by the user's `~/.gemini/antigravity-cli/settings.json` / `--deny` rules,
    plus built-in `search_web`, `read_url_content` where available (permission `read_url`), and
    host-networked shell commands in write,
    `--no-edit`, and `--read-only` (without `--sandbox`) — even when `firecrawl.server` is empty;
    under `--sandbox`, denies `mcp(*)` and `unsandboxed(*)`, strips `mcp(...)` and saved
    `read_url`/`command` allows, and blocks terminal network (explicit `--allow 'WebFetch(...)'`
    or `--allow 'execute_url(*)'` flags and Project/Shared rules still apply; `--offline` is
    refused). `execute_url(*)` is denied by default.
  If a report mentions a Firecrawl failure, tell the user once that credits may be exhausted and include the reported error.
  For search, scraping or reading pages, try configured Firecrawl MCP search or scrape first. If missing or unsuccessful, use built-in web tools. Report the tool used. Other Firecrawl tools require an explicit request by name.
- **Review a diff on its own:** Codex can run `git diff`; any agent can with `--no-edit` (including
  `review --no-edit`). A read-only Claude or Gemini reviewer gets the diff in its brief.
- **Network access** (GitHub, package installs, APIs): write and `--no-edit` tasks have it by
  default. Codex `--read-only` keeps the shell offline (hosted `-- --web-search live` and configured
  MCP servers can still run). Use `--no-edit` for shell network access. Invoke no web tools with
  `--offline`. Gemini's `--sandbox` blocks MCP and terminal network access.

## Modes and flags

| | Claude Code (`claude`) | Codex (`codex`) | Gemini (Antigravity `agy`) |
| --- | --- | --- | --- |
| Model and effort | `--tier` picks them (`SKILL.md`, "Choose the agent and model") | `--tier` picks them (`SKILL.md`, "Choose the agent and model") | `--tier` picks them, with no `--model` or `--effort` override |
| Loads project instructions | `CLAUDE.md` (not `AGENTS.md`) | `AGENTS.md` (not `CLAUDE.md`) | Not checked |
| Write mode (default) | `acceptEdits`; file tools can read and write home and the agent's `$TMPDIR`; Read, Glob, Grep, Edit, Write, shell and web tools; no shell sandbox, shell pre-approved; publishes as `SKILL.md` ("Guardrails") allows, and nested `claude` is denied; `--no-publish` denies `git commit`, `git push` and `gh` writes | `danger-full-access`: no sandbox, full network; nothing denied beyond the brief | Antigravity terminal sandbox off. Credential and shell rules apply (below). `--no-publish` also denies commits, pushes and GitHub writes |
| `--read-only` | `plan` mode with Read, Glob, and Grep across home and the agent's `$TMPDIR` (no shell, web tools, or MCP), including with `--offline` or `--sandbox`; reports `readOnlyViolation` | `read-only` sandbox, enforced by Codex; shell commands such as `git diff` and tests still run (shell offline; `-- --web-search live` still works) | Antigravity with file-tool writes denied and shell commands allowed (Firecrawl/built-in web active unless `--sandbox`). Commits, pushes and GitHub writes are denied. The relay reports checkout changes as `readOnlyViolation` |
| `--no-edit` (not supported on Windows yet) | Shell and network as in write mode, with writes allowed under the attempt output folder, `$TMPDIR`, and paths outside a git checkout; `Edit`, `Write`, `NotebookEdit` denied on the repository checkout; `git commit`, `git push`, `gh pr create`, and `gh pr merge` denied (`gh pr edit`, `gh pr comment`, and `gh` reads stay allowed unless `--no-publish` is also passed); shell commands can still write files, so a git tripwire reports `readOnlyViolation` | Codex permission profile (`default_permissions="noedit"`) with network on, writes allowed outside the checkout, and the repository checkout + `.git` read-only (enforced by Codex for tools and shell, blocking file edits and `git commit`); Codex has no CLI deny rules for `git push` or `gh` writes, so those rely on the brief note, and a git tripwire reports `readOnlyViolation` | Shell and network as in write mode. File tools cannot write to the checkout. Rules deny commits, pushes, `gh pr create` and `gh pr merge`. PR comments and edits stay allowed unless held by `--no-publish` or `--sandbox` |
| Session id (for `-- --session`; a follow-up's tier: `references/review.md`, "Escalate a tier") | `sessionId` | `threadId` | `sessionId`. Use `-- --session ID` for an Antigravity conversation. Start a fresh task for sessions from the previous relay |
| Messages from the orchestrator | Context after its next tool call, through the user's `PostToolUse` hook | `$ORCH inbox <run> <task> --ack` at each gate | Context before its next model call when the workspace registers `orch-inbox.mjs PreInvocation` (`integrations/agy/hooks.example.json`), otherwise `$ORCH inbox <run> <task> --ack` at each gate |
| Token usage | Per message while running; exact totals at the end (also an estimated cost, which the views do not show) | Totals per completed turn; no cost | Step counts when available. Final totals replace them. Cost is estimated from the counts |
| Useful relay flags | `--max-turns N`, `--max-budget-usd N`, `--autocompact 400k` (network flags are set by `start`) | `--network-access`, `--web-search live`, `--ignore-user-config` | `--deny RULE` and `--allow RULE`, such as `Shell(git push *)` and `Read(/abs/path/**)` |
| `--confine` | File tools stay in the working directory; shell access is unchanged | Unchanged | Refused |
| Credential file tools | Read, Edit and Write deny `~/.ssh`, `~/.aws`, `~/.config/gcloud`, `~/.docker/config.json`, `~/.netrc`, `~/.git-credentials`, `~/.claude/.credentials*`, `~/.codex/auth.json`, `~/.config/gh`, `~/.config/graphite`, `~/.config/github-copilot`, `~/.boto`, `~/.kube`, `~/.fly`, `~/.gnupg`, `~/.npmrc`, `~/.claude.json`, and the resolved orchestrator dashboard token; configured Claude/Codex paths are also denied. An unsandboxed shell can still read these files | Unchanged | File tools cannot read or write the same credential paths as for Claude. These rules do not restrict shell access |
| `--sandbox` | Write-task file tools stay in the working directory. Shell sandbox: writes only in the working directory and tool caches; network to every host; GitHub over HTTPS | `workspace-write` sandbox with network access | Antigravity terminal sandbox on. Network off by default. Publishing denied |
| Unavailable in the child | MCP servers other than the configured web server, skill invocation (it reads a skill's `SKILL.md` instead, as briefs ask for testing skills), slash commands, subagents | Unconfigured MCP servers and, with `--read-only`, shell networking | Not checked |
| Login | `claude auth status` / `claude auth login` | `codex login status` / `codex login` | `agy login --status` and `agy models` (for policy models; discard output) / `agy login` or set ADC quota project (`gcloud auth application-default set-quota-project <project>`) |

## Practical notes

- See [Briefing Codex (Astra)](briefing.md#briefing-codex-astra) for prompt and board guidance.
- **Implementation is ordinary work for Codex.** Its write mode has the network and the user's tools
  (`danger-full-access`), so it runs focused tests and pushes as a Claude task does. Like every implementer, it
  reports the pull request it opens and is done (`SKILL.md`, step 8). Which agent implements a task is chosen by the agents' records
  (`SKILL.md`, "Choose the agent and model").
- **Gemini through Antigravity.** Start with `--agent gemini`. The `antigravity-delegate` relay
  combines the tier's model and effort into one name for `agy`, such as `gemini-4-neon-high`.
  It writes events in Claude's format and saves the conversation id in `result.json`.
  The relay translates the rules for each run. Shell rules deny force pushes, admin merges,
  GitHub secret commands, repository creation and deletion, and GitHub token reads.
  A shell command can still write to a folder that file tools cannot change. For `--read-only`
  and `--no-edit`, a git check after the run catches checkout changes. A denied action can
  leave the process exit code at zero. Check the result and the work itself.
  Antigravity supports lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `Stop`) in
  workspace `.agents/hooks.json`; see `integrations/agy/hooks.example.json`. Without the
  `PreInvocation` hook, read messages with `inbox`. Never open a visible browser.
  `agy usage` gives no quota summary for this account type, so the board shows unknown.
  Readiness also runs `agy models` so a signed-in account whose model list fails or omits a policy model shows `no-models` (`gcloud auth application-default set-quota-project <project>` for ADC, or `agy login`).
- **Who reviews.** `review` starts another agent as the read-only reviewer: Codex for Claude's work,
  Claude for Codex's, and Codex for Gemini's. `review --agent <agent>` picks a different one. A
  Gemini reviewer gets the diff in its brief, as a Claude reviewer does.
- **Sandboxing a task:** outside the sandbox, a task reaches SSH, the keychain and tool state as the
  user does. `--sandbox` confines a task again; `--offline` confines it and blocks the network.
  On Gemini, `--sandbox` confines terminal commands and `--offline` is refused, so a task that needs
  `--offline` does not go to Gemini.
  In Claude's sandbox the relay's own sandbox settings replace any in the user's or the project's
  Claude settings, and its proxy refuses SSH, so `start` rewrites GitHub SSH remotes to HTTPS
  (environment `GIT_CONFIG_*`) for sandboxed Claude tasks.
- **Local relay patch:** `--no-sandbox`, `--allow-domain`, `--allow-go-tls`, `--deny`, `--allow-write`,
  and `--allow-publish` are a local addition to the upstream `claude-delegate` relay, saved as
  `claude-delegate-network.patch` beside this file. `npx skills update` would remove it.
  `$ORCH agents` and `start` report when it is missing.
- **Tool directories (`--sandbox` only):** a sandboxed Claude write task may also write `~/.cache`,
  `~/Library/Caches`, and `~/.local/share/uv`, so that uv, pre-commit, and similar gates can run.
- **Same-CLI delegation** is fine when you want parallel hands rather than a different
  perspective, for example Claude orchestrating three Claude implementers.

## Codex Persistent mode

- **Opt-in flag:** pass `--persistent` to `start` (or `"persistent": true` on a plan entry for
  `plan` and `dispatch`). It is never a default.
- **Where it is accepted:** only on the tier marked `"persistent"` in `../policy.json` (Codex
  `complex`), and only when the installed `codex` CLI meets its `minCli` (`0.177.1` or newer).
  `start` and `plan` refuse `--persistent` on every other agent, tier, command task, coordinator,
  or older Codex CLI.
- **What it passes to Codex:** `start` passes `--effort persistent` to `codex-delegate`'s relay,
  which passes `-c model_reasoning_effort=persistent` to `codex exec`. Later attempts of the same
  task (resume, `rework`, automatic retry, park wake) stay persistent automatically.
- **How it shows:** `status`, `result`, `cost` and the dashboard mark the task `persistent` (its
  model label ends in `persistent`, and its running `NOW` line reads `persistent · ...`, e.g.
  `persistent · quiet 3h12m · <activity>`). While its process is alive, a persistent attempt is
  never ended for silence, never marked `silent` or `held`, keeps health `ok`, and does not wake
  `wait` with exit 5. An explicit `--timeout` still applies, and a dead process with no result
  still flags `dead`. When to use it and what it costs: `references/tiers.md`, "Codex Persistent mode".

## Claude auto mode (--auto)

Opt-in trial for delegated Claude write (and `--no-edit` / `--coordinator`) tasks; the default stays `acceptEdits`. Pass `--auto` on `start`, set `"auto": true` on a plan task (validated by `plan --check`, passed by `dispatch`), or export `AGENT_ORCH_CLAUDE_AUTO=1` for a shell session (`--no-auto` overrides the variable). Refused for Codex, Gemini, command tasks, `--read-only`, and `--dangerously-skip-permissions`.

| Setting | Default write mode | `--auto` |
| --- | --- | --- |
| Permission mode | `--permission-mode acceptEdits` | `--permission-mode auto --permission-prompts none` |
| Shell pre-approval | Bare `Bash` in `--allowedTools` | Not pre-approved; `autoMode.classifyAllShell: true` and `permissions.denyInsteadOfPrompting: true` |
| Working directories (`--add-dir`) | `$HOME` and `$TMPDIR` | `$TMPDIR` only (plus `outDir` under `--no-edit`); no `$HOME` |
| Sandbox auto-allow | Enabled under `--sandbox` | `sandbox.autoAllowBashIfSandboxed: false` under `--sandbox` |
| Deny rules & orchestrator CLI | Existing `permissions.deny` rules | Same `permissions.deny` rules; per-run `autoMode.allow` adds `orch.mjs` subcommands only (including `"$defaults"` only when effective user settings keep them) |
| Refusal reporting | None | Recorded from `permission_denied` / `permission_denials`; shown in `result`, marked in `status`, tallied per tier in `stats` |

After a permission denial, a successful relay exit counts as `completed` only if the final `orch-result` block says `"outcome": "done"`. Otherwise the attempt fails. `status` and `result` show refusals in either case. A `blocking_limit` error still fails the relay.

## Stopping a task

`stop <run> <task>` ends a task on purpose, for example to free memory.

- **What it stops.** It stops the named task first and waits for its relay to exit, so that the
  agent cannot start more sub-agents or react to theirs ending. Then it stops the tasks below it:
  every running task of each run that the task created (a nested run), then every running task of
  the runs those tasks created, and so on down, one level at a time, however deep. A run records
  the task that created it, and `status` lists it under "nested runs". Each run is visited once, so
  records that loop back end the walk.
- **Tasks that were starting.** A task whose `start` was still under way when the walk read its run
  may be missed by that read. So `stop` reads the runs below again, up to five more times, until a
  read finds nothing running, and stops what it finds.
- **How each is stopped.** Each task is stopped as `stop` stops the named one: it is marked stopped
  (`stoppedAt`, `stoppedBy`), its relay's process group gets SIGTERM, a parked task's park
  ends, and what a command task left running in its process group is ended. A relay that exits just
  as it is signalled counts as stopped. When a resume saves a new attempt while the task is being
  stopped, the stop is recorded on that attempt, and its relay is stopped too.
- **Output.** After the line about the named task, one line lists what else was stopped, by run and
  task: `also stopped 3 tasks below it: <run>/a, <run>/b, <run>/c`. When the last read still found
  tasks running, another line says so: run `stop` again. When the named task is not running, `stop`
  still stops the tasks below it; with nothing to stop, it fails as before.
- **Errors.** A task that cannot be stopped does not keep the others from being stopped. Each such
  task is named on stderr after the rest (`orch: could not stop <run>/<task>: <error>`), and `stop`
  exits 1.
- **Ownership.** Owning the named task's run is enough: the runs below it exist only through it.
- **`close`.** Closing a task that still runs stops it, then stops the tasks below it the same way.
  It closes only the tasks you named; the ones below are stopped, not closed. Closing a task that
  has already finished stops nothing below it.
- **What does not reach below.** An interrupt's resume (`send --steer`, `steer`), a park and a retry
  stop only the task's own relay. Its sub-agents keep running.
- **How a stopped task reads.** A task whose current attempt a stop ended reads `stopped`, not
  `aborted` (the state the relay records on SIGTERM), in `status`, `result`, `wait` and the
  dashboard. It did not fail: it raises no attention item, counts as no failure, and is not a
  result waiting to be read (`references/monitor.md`, "States, phases and health"). `start` resumes
  it as before and clears the stop.

## Agents outlive the terminal

On macOS, quitting the terminal application ends every process started under it, even a detached
one: macOS groups the processes an application starts with that application. A process that
launchd (the macOS service manager) starts is not in that group. So on macOS, `orch.mjs` starts
every process it leaves running through launchd: each task's relay, the finish and park watchers,
an interrupt's resume helper, and `dashboard --detach`.

- **How.** For each start, `orch.mjs` loads a one-off launchd job with `launchctl bootstrap
  gui/<uid>`, or `user/<uid>` when there is no desktop login, as over SSH. The job runs a small
  helper, `scripts/detach-helper.mjs`. The helper starts a shell, detached, which writes its own PID
  as the job's answer and only then becomes the process. macOS takes every `DYLD_*` variable from
  that shell, so the shell hands them back to the process through `/usr/bin/env`. Then `orch.mjs`
  removes the job with
  `launchctl bootout` and checks that it is gone. The process keeps running, with launchd as its
  parent. A start takes a few hundred milliseconds longer.
- **Exactly one start.** The answer is a file that only one side can create. When no answer comes
  in time, `orch.mjs` creates it itself and starts the process directly. A shell that comes later
  finds the answer taken, or the job's folder gone, and runs nothing. When `orch.mjs` itself finds
  the job's folder gone, it cannot know what the job did. Then `start` fails with `task <id>: it is
  not known whether ... started`, and starts nothing: check `status` before you start the task again.
- **The environment stays private.** Each job has a folder in `launchd/` under the state root, a
  folder only you can read. The job file names only Node, the helper and a spec file. The spec holds
  the command, its folder, its environment and its output files. The helper deletes the spec as soon
  as it has read it, and `orch.mjs` removes the job's folder once the start is over.
- **Left-overs.** Before every command, `orch.mjs` looks in `launchd/` for what a start that died
  left behind. It deletes any spec older than a minute, and a job's folder after five minutes. A
  folder stays while the command that made it still runs, or while the process named in its answer
  does. A job that `launchctl bootout` could not
  remove keeps a file holding only its label, and `orch.mjs` tries to remove the job again, at
  most once a minute. This clean-up takes at most five seconds, and never runs while a start holds
  the machine-wide admission lock.
- **What stays the same.** The process leads its own process group, runs in the same folder with
  the same environment, and writes to the same files. So `stop`, `close`, `status` and the finish
  notice work as before. What it starts is outside the terminal too: it carries
  `AGENT_ORCH_OUTSIDE=1`, and a start from there goes directly.
- **Fallback.** When `launchctl` is missing, the job cannot be loaded, or no answer comes in time,
  the process starts directly, as before, and the start does not fail. Quitting the terminal then
  ends it. Each task records how its current attempt started (`launch` in its record: `launchd`, or
  `direct` with the reason). On macOS, `result` shows a direct start in one line: `launch: direct,
  not through launchd (<reason>)`. `$ORCH agents` says whether agents start outside the terminal on
  this machine.
- **A start that cannot start.** When the process cannot start at all, for example because its
  folder is missing or its program is not an executable file, the start fails the same way through
  launchd or directly:
  `start` exits 1 with `task <id> did not start: <why>`, and records nothing.
- **Folders macOS guards.** macOS asks once for each application before a process reads Desktop,
  Documents, Downloads, iCloud Drive, other cloud storage or another volume. A process under the
  terminal uses the terminal's answer. One that launchd started has none: its first read there
  waits for a prompt that names `node`, and nothing answers it while you are away. So a task whose
  folder or repository is in such a folder starts directly, as before, and quitting the terminal
  ends it. A task that works elsewhere and only reads such a folder still meets the prompt, once
  for each folder: answer Allow, or allow `node` under Privacy & Security, Files and Folders.
- **Settings.** `AGENT_ORCH_LAUNCHD=off` turns this off: every start is direct, and nothing calls
  `launchctl`. `AGENT_ORCH_LAUNCHD=on` starts through launchd in a guarded folder too, once you
  have allowed `node` there. `AGENT_ORCH_LAUNCHD_WAIT` (default `10s`, at most `30s`) is how long a
  start waits for the answer.
- **What still ends with the terminal.** The session that you run in the terminal, and that
  launched the agents, still ends when you quit it. Its agents keep running. Resume that session,
  then run `$ORCH recover`: it lists the agents the session launched, so you can follow them again.
- **Other systems.** On Linux every start is direct, as before.

## Command tasks

`start <run> <task> --agent command --why "<reason>" [--max-tier TIER] [--done "<marker>"]
[--timeout DUR] [--cd DIR] -- <command> [args...]` runs a command as a task, with no model and no
brief. Work that only runs a command and waits belongs here, not in an agent's session.
`scripts/command-relay.mjs` runs it in place of a delegate relay.

- **How it runs.** The words after `--` run as an argument vector, with no shell. Put variables in
  with `-- env VAR=value <command> ...`, and shell syntax with `-- sh -c '...'`. It runs detached, in
  `--cd`, in its own process group, with the environment a relay's agent gets (`AGENT_ORCH_RUN`,
  `AGENT_ORCH_TASK`, `AGENT_ORCH_DEPTH`, and `agent-env.json`). So an agent it starts, such as a
  review script's `claude -p` or `codex exec`, is linked to the task, and the board shows it in the
  task's own row (`references/dashboard.md`, "Agents it finds on its own").
- **Wait, then act.** A wait followed by fixed commands is one command task, never an agent of any
  tier: an agent spends tokens on every check while it waits. The script waits, then runs the
  commands; give it a `--timeout`:

  ```bash
  $ORCH start <run> trigger-e2e --agent command --timeout 20m \
    --why "waits for the sync, then triggers the run; nothing to judge" \
    -- sh -c 'until sh tmp/synced.sh <namespace> <commit>; do sleep 30; done; <trigger command>'
  ```

  When the step after the wait needs judgment (read the result, then decide), the agent that must
  judge parks with `park-until -- <check>` and acts when its watcher wakes it ("Cost and limits").
- **When it succeeds.** It exits 0 and, with `--done`, a line of its output contains the marker.
  Otherwise it fails. `--timeout` stops it after DUR, with the status `timeout`.
- **What it records.** `relay.log` holds its full stdout and stderr together. `events.jsonl` holds
  a `command.started` event, then the output in events of at most 200 lines or 64 KB, which the
  dashboard's event log shows. A line over 4 KB is cut there and marked truncated. `result.json`
  holds `status`, `exitCode`, `error`, the last 40 lines of output as `finalMessage`, and
  `leftover`. The activity column shows the latest output line, `steps` counts output lines, and
  the model column shows `-`, until the board finds an agent that the command runs or the command
  prints a remote marker.
- **Remote agent markers.** A command that follows an agent on another machine can print lines of
  the form `orch-remote: <JSON>` on stdout. Fields: `where` (required, 1–12 letters, digits or
  dashes, such as `VM`), `agent` (`claude`, `codex` or `gemini`), `model`, `effort`, `tier`,
  `state` (`running`, `completed`, `failed`, `stopped` or `timeout`), `steps`, `tokensIn`,
  `tokensOut`, `cachedIn`, `elapsedMs`, `activity` (one line), `run` and `task`. Unknown fields
  are ignored. A malformed line stays ordinary output and never fails the task. The relay saves
  the newest marker atomically as `remote.json` in the attempt folder and keeps marker lines out
  of output steps, events and `finalMessage`. The row (`status`, `wait`, `result`, `cost` and the
  dashboard) shows the remote model label followed by ` (<where>)`, remote steps, tokens, elapsed
  time, priced cost (counted once in totals) and `<where> · <activity>`. JSON views add a `remote`
  object. The task keeps `agent: "command"` and its own exit-based state, and is not counted in
  local `stats` or `pick`. `$ORCH remote-follow --where <label> [--task <id>] [--every 30s] --
  <status cmd...> [--events <events cmd...>] --then <final cmd...>` polls a remote `status --json`
  command and prints these markers (`references/vm.md`). With `--events`, each poll also runs an
  events command (replacing `{offset}` with 0-based copied lines or `{line}` with 1-based line
  number, or appending the offset; on an orchestrator host, `$ORCH log RUN TASK --events-after
  {offset}`) and prints `orch-remote-event:` lines, capped at 500 lines or 1 MB per poll. The relay
  writes each mirrored event once into the local attempt's `events.jsonl` in relay format (never
  counted twice in steps, tokens or cost), holding back any truncated last line until complete and
  persisting the offset across restarts, so `log` and the dashboard's event log show the remote
  agent's thinking, text and tool calls marked with `<where>`.
- **Its agents are recorded.** The relay records each headless Claude (`claude -p` or `--print`)
  and Codex (`codex exec`) agent that its command starts, with the task as its parent. It does so
  with or without a dashboard running, and a dashboard opened later shows them. It finds an agent
  two ways:
  - It checks the command's process group about every half second. It sees any agent that stays in
    the group that long, whatever folder it works in.
  - It also reads the agent session files that changed while the command ran, while it runs and
    once more when it exits. This finds a short agent, or one that left the group, when its session
    ran in `--cd`, in a folder below it, or in the folder of an agent that the relay saw.
- **What the relay does not record.**
  - Interactive Claude or Codex sessions, and any other CLI.
  - An agent that left the command's group and ran outside `--cd` and the folders below it. When
    `--cd` is the home folder or `/`, only an agent seen running in the group counts.
  - An agent that is still running outside the command's group: the relay never takes it for its
    own, even in the same folder.
  - A match by folder and time is a guess. A headless agent that someone else ran in the same
    folder while the command ran, and that has exited, may be listed under the task.
  - When recording fails, the task still ends with its result, and `relay.log` gets a line that
    starts `command-relay:`.
- **Its process group.** The command leads its own process group, recorded in the attempt's
  `command-group.json`. When the command exits, the relay ends whatever is left in that group:
  SIGTERM, then SIGKILL after 5 seconds, checking each process's PID and start time just before it
  signals it. `leftover` counts those processes.
- **Its lifecycle** is an agent task's: `status`, `wait`, `result`, `log`, `close`, the finish
  notice to the parent, and the ownership guard work the same way. `stop` sends SIGTERM to the
  relay, which ends the command's process group and records `aborted`; the task reads `stopped`
  ("Stopping a task"). When the relay has gone
  without ending the group (it was killed), `stop` and `close` end the recorded group themselves,
  even after the command that led it has exited.
- **No session.** `start` again runs the command again, as a new attempt: the same command, with
  its `--done` and `--timeout`, unless a new command follows `--`.
- **Read-only for review.** Its work is never committed, so `accept` takes it as a read-only task,
  and it does not hold its folder as a writer. It is not sandboxed, though. It refuses `--brief`,
  `--tier`, `--model`, `--effort`, `--sandbox`, `--confine`, `--offline` and `--no-publish`.
- **Never silent.** A script often prints nothing while the agent it started works, so a command
  task is never flagged silent. Give one that may hang a `--timeout`.
- **Model ceiling.** `--max-tier <tier>` caps the agents the command starts ("Model ceilings").

## Model ceilings

A ceiling limits the model and effort of the agents that a command task's command starts. Only a
command task has one.

- **Set it** with `--max-tier <tier>`, a Claude tier (`light`, `standard`, `strong`,
  `complex` or `frontier`). `start` refuses any other name, and refuses `--max-tier` on an agent task. For Codex,
  the cap is the strongest Codex tier whose `rank` in `policy.json` is at or below that tier's.
- **Default.** A command that a delegated task starts is capped at that task's own tier, rounded
  down to a Claude tier by `rank`. One that a main session starts has no cap, so the ceiling sets
  none of the variables below.
- **The lowest cap wins.** The ceiling is the lowest of `--max-tier`, the default, and the one that
  the command inherited in `AGENT_ORCH_MAX_TIER` from a parent command. `--max-tier` can lower the
  others, never raise them. A new attempt keeps the earlier attempt's ceiling unless `--max-tier`
  names another.
- **What the command gets.** The ceiling reads the environment as the command will see it,
  including `agent-env.json` (`references/memory.md`), and sets or lowers these:
  - `AGENT_ORCH_MAX_TIER`, `AGENT_ORCH_MAX_MODEL_CLAUDE`, `AGENT_ORCH_MAX_MODEL_CODEX` and
    `AGENT_ORCH_MAX_MODEL_GEMINI`: the ceiling, and the strongest model it allows each agent.
  - `AGENT_ORCH_MAX_EFFORT`: the highest effort. It is the ceiling tier's own effort, lowered to
    the effort of the delegated task that started the command and to an inherited
    `AGENT_ORCH_MAX_EFFORT`. Efforts rise `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; a
    level not in that list is replaced by the cap.
  - `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `..._SONNET_MODEL`, `..._OPUS_MODEL` and `..._FABLE_MODEL`,
    one for each tier in `policy.json`: what the aliases `haiku`, `sonnet`, `opus` and `fable` run
    in the command's Claude agents and their Agent-tool sub-agents. Each runs its tier's model, or
    the ceiling's model when its tier is above the ceiling. A pin by the user to a model in
    `policy.json` at or below the ceiling is kept.
  - `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`,
    `CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_EFFORT` are never set. When the user's own
    value is above the ceiling, it is lowered: a model that `policy.json` lists to the ceiling's
    Claude model, an effort to `AGENT_ORCH_MAX_EFFORT`.
- **`$ORCH start` inside the command** obeys the ceiling too: it refuses a tier stronger than the
  ceiling, and caps its effort at `AGENT_ORCH_MAX_EFFORT`.
- **For a script's own agent,** `$ORCH model --agent <agent> [--tier TIER]` prints the words to
  add to the agent's command line. Check the installed command's help for supported agents. A script passes them as separate arguments:

  ```
  --model MODEL --effort LEVEL                      (claude)
  --model MODEL -c model_reasoning_effort="LEVEL"   (codex)
  ```

  - With no effort to print, it prints `--model MODEL` alone.
  - `--agent` is required; an unknown agent exits 2. An unknown tier is
    refused, also with exit 2, and the tiers are listed.
  - Without `--tier` it uses the ceiling's tier for that agent, or `standard` when there is no
    ceiling.
  - It lowers the tier only when `AGENT_ORCH_MAX_TIER` is in the environment, as it is under a
    command task with a ceiling: a tier above the ceiling becomes the ceiling's tier for that agent.
    A tier at or below it, or any tier when the variable is not set, prints as asked.
  - It caps the effort at `AGENT_ORCH_MAX_EFFORT` whenever that is set, with or without a tier
    ceiling.
- **Codex has no environment variable** that selects its model or effort, so a script that runs
  `codex exec` must pass what `$ORCH model` prints.
- **These are defaults, not a lock.** The alias variables cap a sub-agent that picks an alias. A
  sub-agent that names a full model id above the ceiling is not stopped, nor is an explicit
  `--model` or `--effort` flag on the command's own `claude` or `codex`, nor a script that changes
  its environment. The board warns about a model above the ceiling
  (`references/dashboard.md`, "Model ceiling warnings").

## Native sub-agents

`orch.mjs` also finds sub-agents that a session started with its host's own tool, so that the
views show everything a session launched:

- **Claude Code** writes each Agent-tool sub-agent to
  `~/.claude/projects/<project>/<session>/subagents/agent-<id>.jsonl`, with a `.meta.json` beside it
  (description, and whether it finished). Its token counts are approximate. The agents that a Claude
  Code Workflow starts are kept one folder down, under `subagents/workflows/`, which is not read:
  they get no rows, and the model-ceiling warning does not check them.
- **Codex** writes each sub-agent as its own session log under `~/.codex/sessions/`; its
  `session_meta` names the parent thread, with `thread_source: "subagent"` for `spawn_agent` and
  `"guardian_review"` for the automatic approval reviews that Codex runs on its own. A sub-agent is
  `idle`, not finished, between turns, because its parent can message it again.

## Agents started outside the orchestrator

Headless `claude -p` and `codex exec` processes that no relay and no `orch.mjs` command started,
such as a review script that a session runs, are recorded in `external.jsonl` under the state root,
so that one stays listed after it exits. Two things record them:

- **The dashboard server** scans for them every 2 seconds while it runs
  (`scripts/lib/external.mjs`).
- **A command task's relay** records the agents of its own command ("Command tasks", above). Any
  other agent that starts and ends while no dashboard runs is not seen, including one that a Claude
  or Codex task's shell starts.
- **Who started it** comes from the variables the process inherited: `AGENT_ORCH_RUN` and
  `AGENT_ORCH_TASK` (a task's shell), `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`/`CODEX_SESSION_ID`
  or `ANTIGRAVITY_CONVERSATION_ID` (a session's shell; the nearest Claude Code, Codex or Antigravity
  process above it decides among them).
- **Its transcript** is Claude Code's `~/.claude/sessions/<pid>.json` session id, or the Codex
  rollout under `CODEX_HOME` that the process holds open. Interactive sessions are skipped.
- **What the board shows** of them is in `references/dashboard.md`, "Agents it finds on its own".

## Cost and limits

- **`$ORCH agents`** lists each CLI, its version, its login state, whether its delegate relay is
  installed, and the model policy. Beside each tier it shows that tier's results on this machine
  over the last 30 days; `references/tiers.md` says what the figures mean.
- **Usage limits.** The Claude and Codex subscriptions meter use in a 5-hour window and a weekly
  window. `$ORCH agents` shows the share of each window that is used, and the dashboard header shows
  the same. The reading is for information only, even a window at 100% or a limit status (`SKILL.md`,
  "Usage limits"). Gemini quota is unknown. A task that a limit stops resumes on
  another ready agent, any of the other two.
  - Claude reports its limits in every headless session's stream (`rate_limit_event`). `orch.mjs`
    caches the newest reading it sees, and `agents --refresh` takes a fresh one with a minimal turn.
  - Codex writes its limits into its session logs (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`),
    so the reading reflects the most recent Codex session on this machine, interactive or
    delegated. A window whose reset time has passed is shown as reset.
- Every task is a full agent session on the user's subscription or API key. Give every write task
  a `--timeout` (`1h` to `2h` for implementation, `20m` for a review).
- **Every task has a cost and a budget.** `start` writes the model's price and the task's budget into
  its brief; `$ORCH cost` shows what a task and the tasks it started have spent against it, and, with
  no task, what each tier costs here per accepted task (`references/tiers.md`, "Return on cost").
- **Waiting needs no model.** A task that waits for something outside it parks (`SKILL.md`, "Delegate
  well"): `$ORCH park-until [--every 2m] [--for 6h] [--why TEXT] -- <command>`. A watcher with no
  model checks the command, and resumes the same session when it exits 0, when `--for` passes, when a
  message arrives, or when one of the task's child tasks finishes (`references/messages.md`). A task
  never sleeps, naps or polls in its session for more than a few minutes: `nap` refuses once its
  naps in one attempt pass 10 minutes.
- Claude's `--max-budget-usd` and `--max-turns` cap a runaway session. Codex has no budget flag, and
  Gemini's CLI budget flag is not checked; use `--timeout`, and the tier that the task's complexity calls for.
  Gemini can report tokens while a task runs. The orchestrator prices those step counts until
  final totals arrive. Without final totals, the count stays approximate. Without any counts,
  usage and cost are unknown (`references/tiers.md`, "Prices").
- A resumed Codex thread re-reads its whole history on every turn, so long rework loops on Codex
  grow its input tokens quickly.
