# Changelog

## Unreleased

- New recipe "Ideas" in `references/patterns.md` for open questions such as a design or a name: three agents think alone, each in its own way, then one must argue against the best ideas.
- Workers of one run know about each other. Each brief lists the other workers, what they own and the notes they shared, and `share "<fact>" [--files a,b]` tells them one short fact, such as an interface that changed. A note reaches running workers with their next tool call and never wakes, interrupts or alerts anyone. Reviews, validations, untrusted tasks, commands and tasks marked `independent` (a new plan field, and `start --independent`) take no part. The dashboard folds a run's notes under its tasks, and `stats` counts them.

- Hook fast-paths: `block-pattern-kill.sh`, `block-visible-browser.sh`, `block-destructive.sh`, and the new `orch-inbox.sh` skip `jq`/`node` in pure bash when an ordinary tool call cannot match or has no unread messages (~2–3 ms per hook), and `claude-delegate` turns user `enabledPlugins` off in worker profiles.

- `SKILL.md` is a tenth shorter: nine rules went that agents follow just as often without them, or do not follow even with them (`tools/skill-eval`). How to handle a decision an agent hands back is now in `references/messages.md`.
- `tools/skill-eval/run.mjs` tests an edit to `SKILL.md` before it ships: `compare` gives agents the same jobs with the old and the new text, and `rules` shows which rules make no difference.
- Codex workers can `ask`, read their `inbox` and `start` command tasks again when the user's Codex config has `shell_environment_policy.inherit = "core"`: the relay passes the `AGENT_ORCH_*` variables on.
- Antigravity main sessions keep using the skill: new hooks repeat the reminder to read it once after each context cut, and deny the first `invoke_subagent` calls with how to use `orch.mjs start` instead (repeating the call goes through). Merge the new entries of `integrations/agy/hooks.example.json`.
- The dashboard lists headless `agy -p` agents that a script, a command task or a task's shell starts, as it does `claude -p` and `codex exec`.
- Sub-agents that share a name under different agents of one run each show under their own parent.
- Dashboard: an Antigravity or Codex session that launched no run still gets a section of its own when it starts sub-agents, as Claude Code sessions already do.
- The dashboard and `status` show that a Gemini session or sub-agent waits for an answer while its question dialog is open, instead of "running" or "idle".
- The resume guard and `start ... -- --session <id>` refuse a second process on a Gemini conversation that a live `agy --conversation <id>` runs.
- A Gemini task's brief no longer says to start long commands with `&`: Antigravity moves them to the background and sends a notice when they end.
- Gemini leads (`--coordinator`) now get the `orch-stop.mjs` Stop hook through the Antigravity relay's `--add-dir` folder, holding them back once while worker results or questions wait, as Claude leads do.
- Delegated Gemini tasks now register `orch-deny.mjs` as a per-run `PreToolUse` hook on `run_command` in every mode (including `--read-only`), matching Claude's shell guard for destructive commands, publishes, PR merges and `denyEnv` shell reads.
- `start --verify-on-stop` and plan `verifyOnStop` now work on unsandboxed Gemini tasks (through the Antigravity relay's new `--stop-hook` flag), skipped under `--sandbox` as on Claude.
- `slow` now reports shell command times for Gemini tasks: `antigravity-delegate`'s relay stamps each event in `events.jsonl` with an ISO `timestamp`.
- The dashboard and `status` list the sub-agents that a Gemini session or task starts with `invoke_subagent`, under it. The start hook for Gemini no longer tells such a sub-agent to work as a main session.
- `tell --to` no longer says that no wait is live while that wait parks or wakes, or when the machine is too busy to list its processes.
- `wait` no longer crashes when the folder it was started in is deleted, such as a worktree that `integrate` removes.
- Dashboard: a session shows the goals of its newest run. Those of an earlier run fold behind "show N older", unless an agent works in it or it waits for you.
- Dashboard: the stripes of a goal in work move from left to right. A goal whose agents are done is a full blue block that says "check", until its proof is recorded.
- `tell --to <session>`: a main session can message another main session that launched a run, in Claude Code, Codex or Antigravity. Its live `wait` ends with the message once (exit 6), and its commands show it until it answers or runs `tell --read <id>`.
- An Antigravity session resumed with `agy --conversation <id>` no longer counts as ended: it takes messages, and the dashboard shows its state.
- The dashboard's bar for a run shows its goals, not its agents:
  - One block per goal, green only when the goal is recorded as met with proof.
  - New `goal <run>` command (`--met`, `--open`, `--drop`, `--add`), and `serves` on plan tasks and `start --serves`. Only main sessions and leads record goals; a run without goals shows those of the runs its leads started.
  - `wait`, `status`, `close --all` and the Stop hook (once per run) name goals still open after the last agent has finished.
- The dashboard and `status` show the main session of a run launched from Antigravity: its model, state, steps, tokens, current activity and log.
- Added a milestone mode to the `looper` skill (0.2.0), for a bigger goal of many items:
  - One lead works through the items in passes until a measurable finish line is met or the budget is spent (`references/milestone.md`).
  - Every looper now has an end: the time or budget in its brief, or 4 hours, and then `LOOPER DONE`.
  - A step longer than 5 minutes is measured once when it agrees with the records.
  - `dispatch` now starts planned write tasks while a lead runs in the same run, as `start` already did.
- Added a faster way of working with many agents:
  - Teams are flat, and a main session or lead runs up to 10 tasks at once by default (was 8).
  - Leads run on Gemini Neon when it is ready, work hands-on and report every hour.
  - `orch-result` takes a `handoff` note, which `result` shows and `brief` passes to the next agent.
  - Inbox cards show images (`ask --user --image`), and Approve / Reject when there are no options.
  - `slow` ranks what cost agents the most time.
  - `review --standing` shares one reviewer across tasks, and a fast pass counts fewer defects.
  - The dashboard has a progress bar per run that moves while agents work and says about how long is left.
  - New `looper` and `daily-sweep` skills; rerun `install.sh` to link them.
- Added `--area security-research|biology-research|cryptography-research|llm-pretraining` for research that Claude's safeguards move to an older Claude model, so it goes to Codex or Gemini from the start:
  - `pick --area` leaves out every Claude tier and scales the other agents' shares to 100%. `start --area` saves the area on the task, and a plan entry takes `"area"`. `start --agent claude` with an area warns which older model the session can drop to, and goes ahead.
  - Every later attempt, `rework` included, keeps the area. Escalation, usage-limit advice, `review` and its validation leave Claude out for such a task, and say so when no other agent is ready.
  - `status` and `result` show one line when a safeguard moved a finished Claude session to an older model, or when Claude declined the request. After a declined request, escalation, failure and usage-limit advice name no other agent and say to tell the user. When a task counts as failed does not change.
- Dropped Claude Fable 5.2 and gave Astra and Neon more of the work, by user choice (2026-12-22: "we can drop fable altogether for now, mostly use astra and opus on frontier. We should use more astra and neon"):
  - `tierFirst` shares for every task type: `light` Claude 40% / Codex 40% / Gemini 20%, `standard` Claude 40% / Codex 30% / Gemini 30%, `strong` Claude 35% / Neon 35% / Codex 25% / `helium-xhigh` 5%, `complex` Claude 35% / Gemini 35% / Codex 30%, `frontier` Claude 50% / Codex 50%. These replace the shares in the entry below.
  - `pick` now alternates candidates with equal shares: a tie goes to the one whose last task at the tier is oldest, instead of always to the first one listed.
  - Removed the `fable-high` variant and mapped `claude-fable-5-2` to `claude-opus-5-6` in `retired`, so an inherited `ANTHROPIC_MODEL` that names Fable is replaced and stays under a tier ceiling, and a coordinator started from a main session on Fable runs Opus 5.6. Fable's prices stay for old tasks.
  - A resume, rework, retry, park wake or interrupt of a task whose recorded variant `policy.json` no longer lists runs the tier's own model instead of failing on an unknown variant.
  - After one failed attempt or review at an agent's top tier, `start` again prints no note that suggests another agent's `frontier`; the author reworks it. Two counted failures still name one.
- Moved Claude to Opus 5.6 and Sonnet 5.6 across all tiers, added a Codex `frontier` tier (`gpt-6.3-astra` at `xhigh`, never `max`), and ranked Claude first at every tier by user choice (2026-12-22):
  - Claude tiers: `light` (`claude-sonnet-5-6` `low`, budget $3), `standard` (`claude-sonnet-5-6` `xhigh`, $10), `strong` (`claude-opus-5-6` `high`, $25), `complex` (`claude-opus-5-6` `xhigh`, $50), `frontier` (`claude-opus-5-6` `max`, `efforts: ["xhigh", "max"]`, $100) with Fable 5.2 (`high`) kept as the `fable-high` tier variant.
  - Codex `frontier`: `gpt-6.3-astra` at `xhigh` (`efforts: ["xhigh"]`, budget $50, persistent mode remains on `complex` only). Gemini keeps four tiers (no `frontier`); failed Gemini `complex` tasks escalate to Claude `frontier` first, then Codex `frontier`.
  - Pinned `tierFirst` shares for every task type (removing `codingFirst` from `policy.json`): `light` Claude 45% (rest by score), `standard` 45/35/20, `strong` Claude 45% / Neon 30% / `helium-xhigh` 10% / Codex 15%, `complex` 45/35/20, `frontier` Claude Opus 5.6 65% / Codex Astra 25% / `fable-high` 10%.
  - Refreshed every tier's `general` score and `timePerTask` onto Artificial Analysis Intelligence Index v5.1 (omitting `timePerTask` and `coding` for 5.6 where none are published), added `claude-opus-5-6` and `claude-sonnet-5-6` to `prices.json`, mapped `claude-opus-5-5` and `claude-sonnet-5-5` in `retired` (keeping 5.5 prices for historical tasks and mid-session Claude reroutes), and updated `ceilingEnv`, `modelExceedsCeiling`, and `foldCommandAgents` for tier variants and shared model ids.


- Added Claude's API-billing fallback (sharing `scripts/lib/api-billing.mjs` with Codex). While
  Claude is signed in on API billing (`claude auth status`), nothing changes and `agents` reports
  `not needed: Claude is on API billing`. Once Claude signs in with a `claude.ai` plan and a
  mode-0600 key file exists in `~/.claude-api/api-key` (or `AGENT_ORCH_CLAUDE_API_HOME/api-key`),
  delegated Claude tasks stopped by the plan's usage limit continue automatically on API billing in
  the same session, with the same 30-minute/window-reset cooldown (`claude-plan-limit.json`),
  `AGENT_ORCH_CLAUDE_API_FALLBACK=0` off switch, budget and `--untrusted` guards, credential deny
  rules across all agents, API-quota stop handling (including Anthropic `Credit balance is too low`
  / `billing_error` and Claude Code's `session`/`Opus`/`Sonnet`/spend limit messages while ignoring
  `Server is temporarily limiting requests (not your usage limit)`), and `status`/`wait`/`result`/
  `cost`/`stats`/`agents` reporting. Group- or world-readable key files and symlinks are refused.
  `claude-delegate`'s relay gained `--api-key-home <dir>` and `--allow-account-switch`, using
  `scripts/api-key-helper.mjs` through per-run `--settings` (`apiKeyHelper`) so the key never enters
  argv, the child environment, or task shells.
- Fixed both Codex and Claude API-billing fallbacks when `start` refuses a continuation
  (`StartRefused`): the refusal is now recorded once and the task falls back to the ordinary
  usage-limit stop instead of leaving the stop open and retrying on every `wait` poll.

- Added Codex's API-billing fallback. When a Codex task stops because its ChatGPT plan's allowance
  ran out, and an API-key login is set up in `~/.codex-api` (or `AGENT_ORCH_CODEX_API_HOME`), the
  next `wait`, `dispatch` or `result` continues it at once on API billing, in the same session, with
  no question to the user. The task's later attempts stay on API billing until the plan's window
  resets (or for 30 minutes), and so do new Codex tasks started in that time. `status`, `wait` and
  `result` show `Codex plan allowance ran out, continued on API billing`; `cost` and `stats` show the
  billed dollars apart from plan estimates; `agents` shows whether the login is configured. The
  continuation keeps the relay's options, and a fresh one reruns the brief the stopped attempt ran.
  A task whose relay runs untrusted (`--untrusted`, also after `--`), a task past its tier's budget
  with the tasks it started, and `AGENT_ORCH_CODEX_API_FALLBACK=0` keep the old stop, and an API
  attempt that stops for quota or billing stops for good. Sandboxed, offline and untrusted tasks are
  denied reading the login. The codex-delegate relay gained `--api-key-home <dir>`: it gives the key
  saved there to Codex as `CODEX_API_KEY` in its environment only, keeps it out of Codex's shells,
  and leaves `CODEX_HOME` alone.
- `result` no longer overwrites a newer attempt that a resume saved while it was reading the task.

- Scoped review validation warnings to the affected task and run summaries. Pending validation
  blocks a new attempt unless you use `start --force`. Failed checks now give a retry command
  and support `rework --allow-unvalidated`. Write attempts warn about concurrent command tasks
  in the same worktree. Antigravity reports changed paths. Using complete validation evidence
  after a read-only violation requires explicit `rework --allow-unvalidated`.

- Fixed three command bugs: `review` and `rework` now accept `--force` and pass it through for the
  parallel task limit (and `rework`'s same-checkout writer check), keeping `--force-round` separate;
  `codex-delegate/scripts/relay.mjs` now passes `--skip-git-repo-check` in every mode when `--cd` is
  not inside a git work tree and `start` prints one note that the folder is not a git repository
  (no worktree isolation, no diff for review); `close` no longer repeats unchanged `skip` lines for
  unrelated older worktrees on every subsequent close (printing them when acting on that task, when
  the skip reason or path changes, or in `cleanup`/`gc`, while keeping full `cleanup.kept` data in
  `--json`).

- Added tier variants: a tier in `policy.json` may list `variants`, second models with their own
  model, effort, use, scores and time, and the tier's rank and budget. `pick` ranks each as its own
  candidate (`gemini/helium-xhigh`) with its own record and share, and prints `--variant <id>` for
  `start`, which records the variant and keeps it on every later attempt at the same agent and tier
  (resume, rework, retry, park wake, interrupt). Plans take `"variant"` per task, and `tierFirst` and
  `codingFirst` entries may pin one. Gemini `strong` offers Gemini Helium at `xhigh`
  (`helium-xhigh`); `tierFirst` at `strong` is now Neon 40%, Helium `xhigh` 25%, Claude 20%, with
  Codex taking the remaining 15%. Gemini readiness now leaves out only the tiers and variants whose
  model `agy models` does not list (`agents` shows them), and is `no-models` only when the command
  fails or lists none of the policy's models. `start` refuses a model its CLI does not list on every
  path (dispatch, resume, rework, retry, park wake, review). Under `AGENT_ORCH_MAX_EFFORT` below a
  variant's effort, `pick` leaves the variant out and `start --variant` refuses it. Review
  validation falls back to the author's or reviewer's agent when the third agent cannot run its
  standard model, and starts the variant it picks. `stats` keeps a variant apart in its model table.

- Routed Gemini `light` (`low`) and `standard` (`high`) to `gemini-helium` (keeping `gemini-4-neon`
  at `strong` and `complex`), priced `gemini-helium` in `prices.json` while keeping
  `gemini-4-hydrogen` for finished-task pricing, and retired `gemini-4-hydrogen` to `gemini-helium`
  so resumes, reworks, retries, park wakes and ceilings move to Helium. Added `tierFirst` in
  `policy.json` (validated alongside `codingFirst`) so Gemini ranks first for every task type where
  it is a candidate at `standard` (50% share) and `strong` (60% share), while `complex` remains
  coding-only in `codingFirst`.

- Gemini readiness (`agents`, `pick`, and usage-limit hand-over text) now also runs `agy models`
  after `agy login --status` passes, marking Gemini not ready (`no-models`) when the command fails
  or lacks a policy tier's `<model>-<effort>` id, with a generic hint for application-default
  credentials (`gcloud auth application-default set-quota-project <project>`) or `agy login`;
  `antigravity-delegate`'s relay adds the same hint when `agy` exits with `invalid model selection`.

- After a Firecrawl error, agents retry at most once, finish with built-in web tools and report
  the error and replacement tool. With Firecrawl preferred, Codex defaults to live search unless
  offline or given an explicit search mode.

- Live web research is now open to all three agents (Claude, Codex and Gemini) instead of Codex
  only: `pick --type research` and `--needs web` rank all ready candidates by general benchmark and
  record (`--needs web` no longer excludes Claude or Gemini). Documented per-agent web access by
  mode across `SKILL.md`, references, `README.md` and delegate docs (Claude in networked write and
  `--no-edit` modes, not `--read-only` or `--offline`; Codex via `--web-search live` across
  sandboxes plus configured MCP; Gemini via Firecrawl/built-in `search_web`/shell when not
  `--sandbox`), and `start` warns when a research or web brief runs under Claude `--read-only` or
  Gemini `--sandbox`.

- Claude, Codex and Gemini prefer a configured Firecrawl MCP server for search and page reads.
  They fall back to built-in web tools and report which tool they used. Networked Claude tasks
  now get WebSearch and WebFetch even without Firecrawl. Read-only and offline Claude tasks keep
  their existing tool restrictions.

- Codex briefs now ask for board updates, evidence-based review responses and completion of unblocked work. Changing the requested result needs the orchestrator’s approval.

- `pick` now shares `agents`'s readiness check (`readiness.mjs`, cached per agent under `cache/readiness/` so fresh `pick` calls run no agent CLI): `pick` probes with the effective agent environment (`agent-env.json` included), excludes agents that are not ready, re-splits shares among ready candidates without recording skipped turns, names left-out agents in `--why` and the table, and exits 2 with `agents`'s hint when none is ready.

- Briefs now reserve full suites, builds and long gates for command tasks. Agents run only short, focused tests themselves.

- Remote agent rows for command tasks: a command can print `orch-remote: <JSON>` marker lines on
  stdout (`where`, `agent`, `model`, `effort`, `tier`, `state`, `steps`, `tokensIn`, `tokensOut`,
  `cachedIn`, `elapsedMs`, `activity`, `run`, `task`). `command-relay.mjs` stores the newest valid
  marker atomically as `remote.json` without counting marker lines as output steps, and `status`,
  `wait`, `result`, `cost` and the dashboard show the remote model label with ` (<where>)`, steps,
  tokens, cost (counted once in totals), `<where> · <activity>` and a `remote` JSON field while
  keeping `agent: "command"` and the command's own exit state. Added `$ORCH remote-follow` to poll
  a remote `status --json` command, optionally mirror its `events.jsonl` stream with `--events`
  (and `$ORCH log RUN TASK --events-after N`, capped at 500 lines or 1 MB per poll, resumed by
  offset with no duplicates and holding back truncated last lines) so `log` and the dashboard's
  event view show remote thinking, text and tool calls marked with `<where>` without
  double-counting steps or tokens, and fall through to a final wait command; updated
  `references/vm.md` step 5 to use it.

- Gemini tasks now run through Antigravity (`agy`). Rerun `install.sh` to link
  `antigravity-delegate`. Earlier runs remain readable. Start a fresh task for older sessions.
  Sandboxed terminal commands have no network by default. Step counts can appear before completion.

- `pick`, `stats` and `cost` show public index time until 5 tasks finish, then measured time per accepted task. Cost ranking minimizes dollars × minutes per accepted task.

- Codex Persistent mode is available as an opt-in per task (`start --persistent` and plan field
  `"persistent": true`) on Codex `complex` (requires `codex` `0.177.1` or newer): passes `--effort
  persistent` to the Codex relay, carries over on follow-up attempts (resume, `rework`, retry, park
  wake), shows as persistent in `status`, `result`, `cost` and the dashboard, and is never flagged
  `silent` or `held` while its process is alive (`--timeout` and tier budget warnings still apply).
- All four Codex tiers run `gpt-6.3-astra` (`light` and `standard` at `low`, `strong` at `medium`,
  `complex` at `high`, replacing `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-sol` and `gpt-6.2-astra`),
  with `prices.json`, budgets and `policy.json` capability scores updated. `retired` in
  `policy.json` retires all four older models (mapped to `gpt-6.3-astra`): validation refuses tiers
  naming a retired model, and resumes, `rework`, automatic retries, park wakes, interrupts and
  inherited ceilings replace them with the tier's current model and effort while finished tasks keep
  their recorded model and pricing. `stats`, `status`, `cost` and `pick` tell all four Codex tiers
  apart, attributing by the recorded tier when model and effort are shared (`light` vs `standard` on
  `gpt-6.3-astra low`).
- `codingFirst` in `policy.json` accepts a list of `{ agent, share, tiers? }` entries (the single
  object stays valid). By the user's choice, coding work at `complex` pins Codex astra first (45%)
  and Gemini Neon second (40%), with Claude Opus taking 15%; `strong` keeps Neon at 60%, and
  missing candidates scale the remaining shares to 100%.
- `park-until` takes `--pid PID` (repeatable) for the processes its condition depends on: when
  they are gone and the condition is still false, the task is woken at once and told so, instead
  of staying parked until `--for` runs out. A reused PID counts as gone (identity by start time);
  `status`, `wait` and `recover` show the watched PIDs. Every agent is told to pass `--pid` when
  it parks on a process it started.
- A coordinator started in a run takes over that run's tasks: while it runs, their questions,
  finish notices, `tell` notes and unread results go to it (results already unread at hand-over
  included, once), and the launcher's Stop hook and `wait` report only the coordinator. When it
  ends, is stopped or is taken over, what is unread goes back to the launcher. Starting a
  coordinator is not checked for owned-path conflicts and needs no `--force`; a second running
  coordinator in a run is refused. The hand-over covers the coordinator's own run; a
  coordinator's wake condition only tests and cannot change a run.
- A main session or coordinator is a manager only while any of its agents runs: no inline edits,
  gates, diff reading or reviews; each becomes a task. The few-minute exception covers one small
  edit when nothing else runs or waits. Reviewing an agent's work or fixing its diff is never the
  orchestrator's own: every write task's diff gets a fast-pass `review` by another agent before
  `accept`, and `rework` sends findings to the author; one review round stays the default.
  `accept` says when no other model agent reviewed the work (`otherAgentReviewed` in `--json`).
- Codex runs a newly registered hook only after the user trusts it with `/hooks`; the README says so.
- Orchestrated agents never drive a visible browser window. `start` appends a "Browser" rule to
  every agent task's brief (hidden browser only, one page reused, closed when done, say what could
  not be done hidden). A new hook, `integrations/claude/hooks/block-visible-browser.sh`, refuses,
  in a delegated task only, shell commands and file writes that connect to a running browser,
  start one visibly or raise a window; a main session is unaffected. It is registered per host
  from the examples under `integrations/` (Claude Code, Codex, and now Cursor, which also gets
  `block-pattern-kill.sh`). The browser agent and its MCP definition start headless with a
  temporary profile.
- A main session or coordinator delegates by default again: it starts each task as an agent the
  turn it appears and never lines tasks up to do itself; inline work is a few-minute edit or what
  needs the conversation. The "do the work yourself by default, delegate only where it pays" rule
  now applies to delegated agents only. Since 3.0 it read as applying to the main session too,
  which kept tasks in its own queue.
- `--no-edit` is a new task mode (`start`, plan entries, `review --no-edit`): the agent has a
  shell and the network, and repository edits, commits, pushes and pull request creation are
  denied; a tripwire reports any file changed in the checkout. What each agent enforces is in
  `references/agents.md`. It refuses to start when the checkout boundary cannot be
  determined, and on Windows. `integrate` of a read-only or no-edit task records it and merges
  nothing.
- `start` warns when a brief does not fit its mode (Claude read-only with commands, Codex
  read-only or `--offline` with network use, a non-publishing mode with pushes; `warnings` in
  `--json`), and says on every read-only start what that agent can do. Claude read-only has no
  shell.
- A task in a restricted mode that ends blocked on a missing tool or permission in its first five
  minutes gets the resume command without the flag in `result` and `wait`.

- New work that arrives mid-run is planned as tasks, not sent to a running agent: `send` steers
  or answers only, independent items run in parallel, and work on a branch another agent is
  writing runs in its own worktree cut from that head (`references/plan.md`, "New work that
  arrives mid-run"). `send` prints a note when earlier messages to the task are still unread
  (`unreadBefore` in `--json`).
- The orchestrator is told to work goal first and fast: the critical path first, independent work
  started at once, one gate run for changes that land together, short loops, and no skipped
  checks (`references/plan.md`, "Goal first").

- `takeover <run> <coordinator-task>` (alias `hijack`) lets the session that launched a
  coordinator take its job back: it ends only the coordinator, leaves every task it started
  running, re-parents the runs it created to the session (`takenOverFrom` keeps the old launcher),
  routes their notices and questions to the session, and prints a hand-over. A taken-over
  coordinator never runs again.
- When a coordinator has ended and its launcher runs a changing command in a run it created, that
  run becomes the launcher's until the coordinator runs again (`takenOverFrom.auto`).

- A running coordinator owns the run it is a task of and the runs below it, so it can rework,
  start, accept, integrate and close tasks its launcher started there. `close --all` skips its
  own task, and its `wait` leaves its own hold notice for the launcher.
- A message or a finish note that reaches a coordinator while it is idle on its own background
  command now interrupts and resumes it at once, with no `steer` from the main session. The
  coordinator note tells it to run servers and browsers as command tasks.

## 3.0.0 - 2026-12-05

- A main session can hand a whole job to a coordinator and stay free to answer the user.
- Plans are split by outcome with checkpoints, and the dashboard has an inbox for what needs the user.
- `review` is a fast pass by default, and `review --full` keeps the thorough one.

### Changes you may notice

- `plan` refuses a write task at `strong`, `complex` or `frontier` with no `checkpoint`, and a plan
  whose only write task is at `complex` or `frontier` with no `whole`. A plan that passed in 2.x may
  now fail until it names one.
- `review` is a fast pass unless you pass `--full`: about 15 minutes, a 20-minute default timeout, at
  most 5 defects and 5 notes for the human reviewer, and the user's review method file is not used.
  The thorough review of 2.x is now `review --full`.
- The independent review of a bigger pull request moved from about 150 changed lines or 3 files to
  about 400 lines or 8 files, or a real risk. It is one fast-pass reviewer, and a second round runs
  only when a fix is large or touches a new risk.
- `wait` returns a running write task that has had no new commit for 45 minutes (exit 5), once per
  task and attempt. `AGENT_ORCH_HOLD_AFTER=0` turns this off.
- The dashboard board starts with an Inbox, and the header's `N need attention` badge counts its open
  cards.

### Changes

- `start --coordinator` runs a background Claude task at the main session's level, on the main
  session's model, to manage a whole job (plan, dispatch, review, integrate, pull request) while the
  main session stays quiet. The model is read from the main session again at each attempt and saved in
  `attemptModels`. A coordinator takes no `--agent`, `--tier`, `--model` or `--effort`, only a main
  Claude session may start one, and it counts as depth 0 for its own starts: up to 8 tasks at once,
  any tier, and the agents it starts are depth 1. It shows on the board and in `status` as
  `coordinator`, and `stop` or `close` on it stops the tasks it started (`references/coordinator.md`).

- Work is split by independently checkable outcome. A plan task may name `files` (how many files it
  expects to change), a `checkpoint` (the first result its parent can check early) and `whole` (why it
  cannot be split). `plan` refuses a write task at `strong`, `complex` or `frontier` with no
  `checkpoint`, and a lone `complex` or `frontier` write task with no `whole`. It only notes a missing
  `files` count, more than 5 files or more than 3 owned paths without `whole`, and a missing
  `checkpoint` at a lighter tier. `brief` puts the checkpoint in the brief, and the agent commits at
  it and says so with `tell`. Tests, gates, slow runs and review are tasks of their own, never inside
  a builder (`references/plan.md`, "How to split the work").

- A running write task with no new commit for longer than `AGENT_ORCH_HOLD_AFTER` (default `45m`,
  `0` turns it off) is held. `status`, `watch` and the dashboard's attention lane mark it, and `wait`
  returns it once per task and attempt, saying to split it, steer it or leave it, and noting the missed
  checkpoint when the plan names one. A parked, read-only or command task is never flagged, and a new commit clears the flag
  (`references/monitor.md`).

- The dashboard has a decision inbox above the board. Each open item that needs the user is one card:
  a question or to-do posted with `ask --user` (or `--todo`), a handed-back decision, a usage-limit stop,
  or a question passed up because no agent will read it. The user answers in place with an option,
  **Done** or free text, and the answer reaches the agent's inbox or wakes the session's `wait` on the
  run (exit 6). Each card notifies once, and routine completions show as a digest line with no
  notification. `ask` gains `--run` (a main session posts with `ask --user --run RUN`), `--title`,
  `--link`, `--todo`, `--withdraw`, `--done` and `--note`, and `/api/state` gains `inbox`,
  `inboxAnswered` and `digest` (`references/dashboard.md`, "The inbox").

- `review` is a fast pass by default, for a human to read next: about 15 minutes, a 20-minute default
  `--timeout`, at most 5 defects that break behavior, and at most 5 one-line notes under "For the human
  reviewer" for everything else. `rework` sends only the defects back. A diff over 150 lines or 3 files
  with no shared module steps down to a `strong` reviewer where the agent has that tier.
  `review --full` keeps the thorough review (no defect cap, no default timeout, the full checklist) for
  a risky change or when the user asks. A bigger pull request gets one fast-pass reviewer beside the
  local tests, validated and fixed by the orchestrator, a second round on the delta only when a fix is
  large (over about 50 lines) or touches a new risk, the notes pasted into the pull request description
  unfixed, and the full gates run once on the merged result before any merge (`references/review.md`,
  "Reviewing a bigger pull request"). This replaces the 2.x flow of 2 or 3 parallel reviewers and up
  to two re-review rounds.

- `review --full` names the user's review method file in the reviewer's brief: the file
  `AGENT_ORCH_REVIEW_METHOD` names, or `~/.agents/code-review/METHOD.md` when it exists. The fast pass
  does not use it.

- `integrate --already-merged --pr N` works on a run with no base branch. A run started on a detached
  HEAD no longer needs `--into`: with `--pr`, the target is this repository's remote-tracking copy of the
  pull request's base branch (such as `origin/development`), which must already hold its merge commit,
  so run `git fetch` first (`references/integrate.md`).

- Returning a task to an agent that ran an earlier attempt (for example agent A, then B, then A
  again) now resumes that agent's latest earlier session automatically when that attempt ended at
  most 60 minutes ago (`AGENT_ORCH_RESUME_WINDOW`), unless `--session` is passed. `start` notes
  which attempt it resumed and records `resumedFrom` on the task; outside the window it starts
  fresh.

- Work that must outlive the machine being awake goes to the user's VM. Where the `vm-work` skill is
  installed, an overnight or multi-hour job, a long wait, or a task the machine has no room for runs
  on the VM as a task of its orchestrator, with a command task here that waits for it on the board;
  `vmwork back` returns the worktree for review and integration. The user is asked for the agent and
  tier first (`references/vm.md`).

- Who gets a task now rests on who has done that kind of task well. `pick` scores each agent for the
  task's type and tier: the model's public benchmark to start with, moving toward the agent's own
  first-try acceptance on this machine as judged tasks accumulate (half at 5 tasks, 80% at 20). Tasks
  are shared by that score, 50%, 30% and 20%, and `pick` prints each agent's benchmark, record and score.

- Under the capability preference, work of a kind is now shared among the agents instead of all going
  to the top one: the most capable model takes 50% of the tasks, the next 30% and the last 20%, and
  `pick` gives the next task to the agent furthest behind its share.

- Agent choice now puts capability before cost. `policy.json` gains `prefer` (`"capability"` or
  `"cost"`) and a public `capability` score per tier (general and coding, from the Artificial Analysis
  indexes). `pick` takes the most capable model for the kind of task; among equals, the better
  first-try acceptance, then the lower cost per accepted task. On today's scores that sends coding at
  `strong` and `complex` to Gemini Neon, and coding at `standard` to Claude Sonnet.

- The dashboard header no longer shows agent usage limits. With API billing no agent reports any, so
  it read "unknown" for all three. `agents` and `/api/usage` still report them where they exist.

- Verification first, from Anthropic's account of migrating an API with agents. Every brief gains "pass
  checks honestly" (never weaken a test or special-case the checker), and reviewers read every changed
  assertion. A bug fix needs a test that fails before it and passes after. A recurring mistake is
  captured as a lesson, a search for the same mistake elsewhere, and a test. A plan task may name its
  `check`, and `plan` lists the write tasks without one. `references/patterns.md` adds splitting many
  similar failures by kind.

- A bigger pull request (the orchestrator judges that from its size, spread and risk, and never asks
  the user) gets an independent review run by the orchestrator before it reports the link: prepare, parallel reviewers on other
  agents, validate each finding, fix, re-review the delta, then a short reflection in the report, with
  recurring traps recorded as lessons (`references/review.md`, "Reviewing a bigger pull request").

- Between agents with a record, the lowest cost per accepted task now decides (it already counts failed
  and reworked attempts), and first-try acceptance only breaks a tie. `pick` applies it. This sends
  work to Gemini where it wins on cost, such as `complex` implementation on Neon.

- Every brief now carries a "How to work" section, appended by `start`: think before coding (ask when
  unsure), simplicity first, surgical edits, and goal-driven work against verifiable targets.

- `integrate --already-merged` records work that landed through a squash-merged pull request, in a
  checkout with no local branches. `--into` accepts a remote ref such as `origin/development`, and
  `--pr N` (or the one pull request the task reported) counts when `gh` shows it merged with a head
  that contains the accepted commit.
- A main session's details panel lists every message you typed in it. The panel read only the last 2 MB
  of the session's transcript, so a long session showed a few of its prompts (14 of 148 in one case).
  `/api/transcript` now also returns your prompts from the whole transcript, read once and then only
  what it gains, and the page lists them under "Your messages", newest last. A main session whose
  process has ended shows as `ended` instead of `running`, and `/exit` ends its turn.

- A dashboard test no longer fails at random. It waited for a first build's replacement to be running
  with its overdue timer pending, but the replacement finished in milliseconds, so a check that ran
  between two polls missed it: run alone the test failed every time. The test now holds the
  replacement until it has checked it, then releases it.

- Claude has a `strong` tier: Opus 5.5 at high effort, at the rank of Codex `strong` (sol) and Gemini
  `strong` (Neon medium), so Claude competes for strong work (debugging in a known area, reviews of
  medium diffs, a change across a few modules from a clear design) instead of only Codex and Gemini.
  `complex` still runs Opus at xhigh, and `frontier` Fable. A failed Claude `standard` attempt now
  escalates to `strong` before `complex`, and a `--max-tier strong` ceiling allows Opus at high effort.

- Removed the pull-request babysitter feature end to end (`start --babysit`/`--pr`, `pr-watch`,
  `brief --type babysit`, plan type `babysit`, `pick --needs babysit`, watch/fix tiers and
  `NEEDS FIX:` fix attempts, babysitter handoff notes, and babysitter docs and tests). General
  parking (`park-until`, `PARKED:`, child waits and inbox wakes), write-task publish permissions,
  and reading older task records on disk remain intact.
  Upgrading: stop or close any parked babysitter task before you upgrade. Records of finished ones
  still load as ordinary tasks, but a babysitter still parked or mid-resume at the upgrade is not
  handled.

- Gemini commits carry no Cursor co-author trailer. Cursor's CLI attributes commits and pull requests
  to its agent by default, so every commit a Gemini task made ended with `Co-authored-by: Cursor`.
  The relay's per-run config now turns both off, whatever the user's own Cursor config says.

- A Gemini task's final message is its last message. Cursor joins a model's closing messages with no
  separator, in its result text and sometimes inside one assistant event, so a task that wrote two
  closing messages had its `PARKED:` line glued to the first one's closing fence and did not park.
  The relay now keeps the last message: the last assistant event, split at a closing fence that has
  text after it (Cursor's result text only when no message came, or for an error result).

- The dashboard keeps your place inside the Brief and the final report. The details panel is rebuilt
  as a running task writes events, every few seconds, and each rebuild put those boxes back at their
  top while you scrolled them; a rebuild now restores each box's scroll position for the same row.

- A running Gemini task shows a token estimate instead of "at end". Cursor reports usage only in
  its final event, so the cursor-delegate relay estimates each model call from the stream (context
  read, mostly from cache, and what the call wrote) and puts it on the call's events, marked as an
  estimate; the exact totals replace it at the end and correct the next estimate for that model.

- Pull requests are no longer babysat by default. An orchestrator that opens a pull request reports its
  link and is done: it starts no babysitter, does not watch checks or reviews, and sends the pull
  request to no code-review agent. The implement brief no longer asks for a handoff note
  (and the babysitter itself is removed, above).

- A structured report whose closing fence runs into the next sentence still parses. Cursor joins a
  model's consecutive messages without a line break, so a Gemini report that repeated its
  `orch-result` block read as invalid; a block now ends at the first line that starts with a fence.

- `orch.mjs pick --type <type> --tier <tier> [--needs web|babysit|offline] [--since 30d] [--json]`
  applies the agent-choice rule from `SKILL.md` (alternation under 5 finished tasks with Gemini
  first for coding at `strong`/`complex`, else lowest default budget; then first-try acceptance and
  cost per accepted within 10 points) and prints a ready `--why` line.
- Gemini 4 as a third agent, through Cursor's `agent` CLI. A new `cursor-delegate` skill runs
  `agent -p --output-format stream-json` headlessly, writes Claude-shaped `events.jsonl` and a
  `result.json` with the session id and token usage, resumes sessions with `--session`, and enforces
  permission rules through a per-run `CURSOR_CONFIG_DIR` (merging the user's and the project's rules,
  then `--disable-project-configs`). `--agent gemini` runs four tiers (`light` and `standard` on
  Gemini 4 Hydrogen, `strong` and `complex` on Gemini 4 Neon), priced in `prices.json`. Gemini tasks
  get enforced deny rules: credential files, force pushes, admin merges, secrets, repository create
  and delete, and with `--no-publish` commits, pushes and `gh` writes; `--offline` and `--babysit`
  are refused. Stats, cost, admission, plans, `agents`, the dashboard, reviews (`review --agent`;
  Codex reviews Gemini's work by default) and the usage-limit hand-over handle three agents.
  `SKILL.md` makes Gemini Neon the first candidate for coding at `strong` and `complex` until it has
  a record of 5 tasks of a kind, and `references/tiers.md` gives the evidence for Neon and why Carbon
  and Argon are left out.
- The GitHub deny rules that every agent shares now match the other spellings of the same flags
  (`gh auth status -t`, `gh api --method=POST`), not only `--flag value`.

- A dashboard tab without the send key gets one. The key reaches a browser only in the address that
  `dashboard --open` opens, and `--open` opened nothing while any tab showed the board, so a tab opened
  by its address, or before a server that a login item started, could never send. Each tab now tells
  the server whether it holds the key, and `--open` opens a keyed tab when no open tab has one.

- Watchers keep running Node after a Node upgrade. Every process the CLI starts named Node by its
  resolved binary, which for Homebrew is a versioned path that an upgrade or a switch of versions
  deletes. Finish notices then stopped, so an agent slept through its sub-agents finishing and left
  them awaiting review; `wait` failed to resume; and a parked task never woke. They now start Node
  through a link on `PATH` that follows upgrades (such as `/opt/homebrew/bin/node`), and the
  long-lived watchers fall back to `node` on `PATH` when the binary they recorded is gone.
- Two patterns, each only where it costs less than the alternative (`references/patterns.md`): best
  of N (2 or 3 attempts on a cheap tier, a test picks the winner, the rest stopped at once) in place
  of one attempt a tier up, and a team of 2 or 3 single-focus reviewers for a large or risky diff.
  `references/tiers.md` ("Return on cost") adds the published evidence that splitting coupled work
  lowers success.
- Cost and return on cost. A new `prices.json` holds each model's price, and `policy.json` each
  tier's default budget. Every task's cost is known in dollars (API-equivalent): what Claude reported for a finished
  attempt, else an estimate from its tokens. `stats` shows `cost` and `cost per accepted`, `agents`
  adds the dollars per accepted task to each tier's record, and the new `orch.mjs cost` shows a task's
  spend with its agents' against its tier's budget, or, with no task, what each tier costs here.
  `start` puts the model's price and where its budget comes from in every brief, with what to do
  past it.
  `SKILL.md` now delegates only where it pays (a single agent by default, with a break-even check in
  `references/tiers.md`, "Return on cost"), and picks the tier by cost per accepted task at or above
  the floor the task's complexity sets.
- A task that finishes while the agent that started it is between attempts no longer waits on it
  unseen. Its finish notice reaches only a running agent and was dropped, so the task sat in the
  dashboard's "awaiting review" until someone noticed. Each new attempt's brief now lists the tasks
  the agent started that still wait on it (awaiting its review or its decision, not closed), with the
  `result` command for each.

- Waiting needs no model, now said for a wait followed by fixed commands too (wait for a sync, then
  trigger a run): it is one command task, never an agent of any tier, and an agent that must judge
  after a wait parks. `SKILL.md`, the delegation note `start` appends, `references/agents.md` (a
  wait-then-trigger example) and the policy notes say so, and `start` notes a model task whose
  `--why` describes waiting.
- The dashboard no longer stands still after the machine sleeps. Its server timed each build on the
  wall clock and then rested twice that long, so a build in flight through a sleep counted as a build
  that long: the board stayed as it was for twice the sleep after waking (reads got the old board,
  with no stale mark), or, past `AGENT_ORCH_BUILD_KILL_TIMEOUT`, the worker was stopped as hung.
  Builds are now timed and paced on a clock that stops while the machine sleeps or the server is
  stopped, and the rest between builds is at most a minute. The page gives up a board read that gets
  no answer in 20 seconds and reads again, instead of waiting behind it until a reload.
- Dashboard colours: a parked task shows in teal (its state, dot and tree line) instead of the idle
  grey. A finished task whose result waits on review gets a purple-tinted row and a purple dot that
  pulses like a running task's.
- Dashboard: a long message in a task's thread, the "Messages" heading and the "Waiting for the agent"
  heading fold and open from a click anywhere on their row, not only on the arrow. A click on a
  button inside the row, or one that ends a text selection, leaves it as it is.
- A Claude session that Claude Code lists as busy only because a command it started in the background
  runs (a `wait`, a test run) shows as idle on the dashboard once its transcript has ended the turn
  and been quiet for 15 seconds, instead of running.
- Codex `strong` runs `gpt-6.2-sol` (was `gpt-6.1-sol`) and `complex` runs `gpt-6.2-astra` (was
  `gpt-6-astra`), at the same efforts (`medium` and `high`).
- `result` says when a final message has a `PARKED:` line that is neither its first line nor the last
  line before the `orch-result` block, so the task did not park.
- A parked task whose watcher cannot resume it now says so. When the watcher's tries are refused
  (another task writing in the same checkout, say) for `AGENT_ORCH_RESUME_BLOCKED_AFTER` (default
  `10m`), the task gets a `resume blocked` attention item: `wait` exits 5, and `status`, the
  dashboard and escalation show it, with what to do. `send` says the message is stored and the
  resume blocked, instead of promising a resume in seconds. A `start` that meets the watcher's claim
  waits up to 20 seconds for it (`AGENT_ORCH_PARK_CLAIM_WAIT`) instead of being refused with "its
  watcher is resuming it right now" while the watcher was not resuming anything.
- An agent no longer starts a second process on a Claude or Codex session that still runs. The
  Claude Code hook `scripts/hooks/orch-resume-guard.mjs` (matcher `Bash`, registered in
  `integrations/claude/settings.example.json`) refuses `claude --resume`, `claude -r`, `codex resume`
  and `codex exec resume` of a running session, also inside `tmux`, `nohup` or `bash -c`, and tells
  the agent to message the session; `start ... -- --session <id>` refuses the same. A session
  restarted under a new name had looked ended, and a copy of it ran beside the original.
  `AGENT_ORCH_RESUME_GUARD=off` turns the hook off.
- A Codex task stopped by a workspace spend cap ("You hit your spend cap set by the owner of your
  workspace") now reads as a usage limit (`USAGE LIMIT` in `result`, "stopped on a usage limit" in
  `wait`), not as an ordinary failure.
- A session that two Claude processes run (a second `claude --resume` in another terminal or tmux)
  shows the state of its most active process on the dashboard, not of whichever one Claude Code
  lists last: an idle duplicate made a working session read idle.
- A pull-request babysitter watches on Claude `standard` (Sonnet) by default. A watch attempt that
  ends with `NEEDS FIX: PR #<n> ...` resumes the same session at once on `complex` (Opus) to fix,
  push, reply and park; the next wake watches on `standard` again (`references/babysit.md`).
- Any Claude or Codex task that waits for something outside it parks: `orch.mjs park-until
  [--every] [--for] -- <command>`, then a final line `PARKED: waits for <what>`. A watcher with no
  model resumes the same session when the command exits 0, the deadline passes, a message arrives,
  or one of its child tasks finishes. `nap` refuses once a task's naps pass 10 minutes in one attempt.
- Claude agents run with `CLAUDE_CODE_AUTO_COMPACT_WINDOW` from `AGENT_ORCH_CLAUDE_COMPACT_WINDOW`
  (default `300k`), so their context stops growing to about 1M tokens. A resume after the prompt
  cache expired, or onto another model, starts a fresh session from the handoff note when the last
  call was above 60k tokens.
- The skill's model ladder sends work to the lightest tier that does it well: `frontier` only for
  design and difficult work, and waiting to command tasks or parked tasks. Claude is no longer the
  default implementer: the choice between Claude and Codex compares their measured records, which
  `stats` now shows by agent, tier and task type. A Codex implementer hands its pull request to a
  Claude babysitter through a handoff note.
- `accept --unverified "<reason>"` accepts a task whose working folder was removed, and `close`
  takes a completed task out of "awaiting review".
- A live relay no longer reads as dead when `ps` cannot list the process table (it times out on a
  heavily loaded machine): `status` and `wait` reported such a task aborted, and `start` could launch a
  second agent for it.
- A dashboard build past `AGENT_ORCH_BUILD_TIMEOUT` (now `2m`, was 30s) only marks the board stale and keeps
  running; the worker is stopped as hung only past `AGENT_ORCH_BUILD_KILL_TIMEOUT` (5m). Stopping it at
  30s threw away its caches, so on a busy machine every replacement started cold and the board stayed
  stale.
- On macOS, relays, the finish and park watchers, the interrupt's resume helper and
  `dashboard --detach` start through a one-off launchd job, so quitting the terminal application
  no longer ends them. A direct start is the fallback, and `AGENT_ORCH_LAUNCHD=off` turns this off.
  A task whose folder or repository is in a folder macOS guards (Desktop, Documents, Downloads,
  iCloud Drive, another volume) still starts directly, because a process launchd starts would wait
  there for a privacy prompt; `AGENT_ORCH_LAUNCHD=on` sends it through launchd too.
  Tasks record `launch`, `result` shows a direct start, and `agents` says whether agents start
  outside the terminal (`references/agents.md`).
- A Claude Code hook, `scripts/hooks/orch-ask.mjs`, refuses a question dialog while the session's
  tasks run or wait on it, and always inside an orch task (`AGENT_ORCH_ASK_HOOK=off`): a dialog
  stops the session, and task results, messages and scheduled prompts do not reach it meanwhile.
  The board and notices no longer call a session gone while its process is alive.
- The dashboard's elapsed time counts up live for a running row and shows no seconds past one
  minute. The page's hover pop-ups that explained a control or summed up a row are gone; the few
  left hold a value shown nowhere else or cut short (a stale board's reason, a warning's detail,
  usage reset times, a link's address).
- The dashboard's state column shows the state only (the attempt counts are in its tooltip), and
  a section's heading shows at most about 60 characters of its title, and the whole title under
  it once the pointer rests on it. The heading's tooltip with the run's details is gone.
- The dashboard's tree is easier to follow: one line per parent, centred under its arrow and drawn
  to the bottom of its last child's row; each stretch, and each arrow, has the status colour of
  its row.
- In the details panel a long message folds to its first line; the arrow before it, or the one in
  the "Messages" heading for all of them, opens and folds it.
- `stop`, and `close` of a running task, also stop every task below it (the runs it created, and
  theirs), and list them in one line. A stop used to leave an agent's own sub-agents running.
- A task that a stop ended reads `stopped`, not `aborted`: no attention item, no failure, no unread
  result. An item whose agent is not running goes up the chain to the agent above, and says whom
  it passed; the run owner's `wait` shows it.
- Worktree creation refuses below `AGENT_ORCH_MIN_FREE_DISK` (default 15GB) of free disk, after
  first collecting unused worktrees; that collection stops at `AGENT_ORCH_COLLECT_TIMEOUT` (60s).
- `gc` also collects runs whose launching session has certainly ended, and only worktrees inside a
  run's folder. The dashboard runs `gc --auto` (24h idle, 1h on a low disk; `AGENT_ORCH_AUTO_GC=off`).
- The dashboard header shows free disk, amber when low and red below the minimum, and its first
  build gets `AGENT_ORCH_FIRST_BUILD_TIMEOUT` (default 5m) instead of 30 seconds.
- A machine-wide agent limit: `AGENT_ORCH_MAX_TOTAL` (default 75% of RAM in GiB, at least 4) and
  `AGENT_ORCH_MIN_FREE_AGENT` (default 1.5GB). `start` exits 7 or waits with `--wait [DUR]`,
  `dispatch` keeps such tasks ready, and `agents` shows the numbers. The limit is a load control:
  a start the system pauses as it spawns can put one task over it.
- A babysitter parks when the `PARKED:` line is the last line of its final message, as well as
  when it is the first. An agent told to end with the line was recorded as completed, with no
  watcher on its pull request. `status` starts the watcher of an attempt that ended that way.

## 2.2.0 (2026-11-12)

- An interrupt reaches a running agent in every state. `send --steer`, `steer` and the dashboard's
  Interrupt stop the agent's shell command, as before; when it is not in one, they stop its session
  and resume it in the same session with the unread messages, as a new `interrupt` attempt that
  keeps the task's relay options and counts as no failure. It did nothing outside a shell command.
- A task that ended its turn and waits on a background command or sub-agent of its own reads as
  idle. With a message unread it is flagged `unreachable` at once, a plain `send` says the message
  will not be read until that wait ends, and a message from the dashboard's box interrupts it.
- An interrupt is refused, with the reason, for a babysitter or parked task, a command task, a
  session not known yet, and while a publishing command such as `git push` runs.
- The dashboard lists every message that waits for the agent above the message box, with who sent
  it and when the agent will read it, and each row with waiting messages shows "✉ N waiting".
  `inbox RUN TASK` prints the same delivery line.
- One claim covers every way a task is resumed (`start`, retry, rework, escalation, the park
  watcher, an interrupt), so two of them cannot start the next attempt together, and `stop` and
  `close` cancel a resume that is between its two relays.
- While a publishing command holds an interrupt back, the delivery line, the attention item, a
  plain `send` and `inbox` say that an interrupt waits for that command too, and offer none.
- On the dashboard, a finished agent's sub-agents stay closed under its row, on every page load
  too, even while one of them still runs; the row then reads "+N hidden · M running". A row opens
  by itself only for a running agent or a main session with a running row under it. Finished rows
  stay listed until they have been quiet for `AGENT_ORCH_ROW_IDLE`, whose default is now 30m (was 1h).
- The waiting list above the message box collapses to its heading, with the count, and opens
  again from the arrow beside it; the choice is kept in the browser for every agent.
- The waiting list above the message box shows each message whole, on its own lines under who
  sent it and when; it cut the text to a few words. The older "mid-step" hint no longer shows
  under the board's own line on when the agent reads them, which it could contradict.

## 2.1.1 (2026-11-12)

- A Claude session's row shows a `/model` or `/effort` change as soon as the command runs. The
  row took both from the session's latest reply, so it kept the old setting until the next turn.
- A command Claude Code runs itself, such as `/model` or `/effort`, no longer makes an idle
  session's row show `running`. Its record read as a new prompt, so the row stayed `running` for
  up to 30 minutes.
- `result` and `accept` find a check that an agent ran as a command task of its own run
  (`start --agent command -- CMD`), with that task's exit code. They read only the agent's own
  log, which has the `start` call and not the command, so such a check read `NOT FOUND in the log`.
- The three skills ask an agent that finds a bug in them to report it to the session that maintains
  the skill, and not to edit the skill (`references/troubleshooting.md`, "Report a bug in this
  skill"). A delegated agent sends it to whoever started it.
- Only a question holds a finished task open as `needs-decision`. An agent that listed a choice
  it had already made under `decisions` ("Merged 3 and 4") was held open until resolved or
  resumed; `result` now shows such an entry as a choice that needs no answer.
- `questions RUN [TASK] [--all]` prints agents' questions in full, with their options and
  recommendation. `send` and the dashboard's box record each answer as a line in the task's
  `answers.jsonl`, so `wait`, `inbox` and the Stop hook agree on which questions are open. `wait`
  names the command when a question ends it, and so does `inbox RUN` without a task.
- A task prepared with `worktree`, never started and then closed shows as `closed` ("closed before
  it started") in `status`, `wait` and the dashboard, where it stayed `prepared`. `close` says
  what it did with the worktree, and preparing the task again reopens it.
- `recover --all` is about three times faster on a state folder with hundreds of runs. It
  described every task of every run before it left out the runs with nothing to resume, and
  checked worktrees one at a time; it now filters first and checks four worktrees at once.
- `wait` keeps waiting when a task sends a `tell` note, which needs no answer, and prints every
  held note with its next exit. Each note ended `wait` with exit 6, so a task that sent several
  woke its orchestrator for a turn each time. `wait --notes` keeps the old behavior.
- `pr-watch` counts only the latest run of each check on the head commit. A run that was
  cancelled when a newer run of the same check replaced it was counted as a failed check, so a
  babysitter saw red CI on a pull request whose checks had all passed.

## 2.1.0 (2026-11-11)

- `rename RUN TASK --to NAME` gives a task a name. `status`, `wait`, `result`, `recover`, `stop`,
  the Stop hook, the finish notice to a parent task and the dashboard (rows, the attention lane,
  the details panel) show the name in place of the id; `result` and the details panel also show
  the id and earlier names. Every command that takes a task takes the name too, in that run, and an
  id always wins over a name.
- The id stays the key of the task's folder, inbox, worktree, branch, nested runs and park watcher,
  so a rename restarts nothing, on a running, parked, finished or closed task. The task records
  each name with when and who set it, and `--to` its own id removes the name.
- The run's owner renames any of its tasks. A task's own agent may rename itself, and the owner
  gets a notice of it, as of a change by the user. One rename at a time checks and saves a name in
  a run, so two tasks cannot both take one name.
- An implementer can keep its pull request: `start RUN TASK --babysit --pr N -- --session ID` makes
  the finished task its babysitter in the same session, with one row, its attempts and its tokens,
  and `rename` then names it `babysit-N`. `start` now keeps that babysitter brief as the one a fresh
  session starts from after a handoff, where before it kept the implementer's.

## 2.0.2 (2026-11-10)

- `gc` prints only the runs with something to report, names the owner of each run it refuses,
  shows sizes in MB or GB, and ends with one line of totals. Before, a "freed 0 bytes" line for
  every run with nothing removed buried the result.

## 2.0.1 (2026-11-10)

- `gc` and the automatic cleanup now accept a worktree whose commits any local or remote-tracking
  branch holds, not only the task's branch or the run's base. A babysitter's worktree sits on its
  pull request's branch, so these were all kept. A commit that only a detached HEAD holds still
  keeps its worktree.

## 2.0.0 (2026-11-10)

A major update to the `agent-orchestrator` skill: the review loop, the plan, cleanup and cost
control are now commands that `orch.mjs` enforces, where before they were instructions an
orchestrator had to remember.

### Changed behavior to know about

- **`accept` can refuse.** It refuses a write task whose report marks a check as passed when the
  latest matching run of that check failed. `--unverified "<reason>"` overrides. A check that
  matches no run, or a run whose exit status is unknown, is a warning.
- **Worktrees are collected.** `close` (after a run's last open task) and `integrate` remove the
  clean worktrees of closed or integrated tasks. Branches are always kept, and
  `worktree RUN TASK` restores a collected folder from its branch.
- **A run with a plan follows it.** The first `start` of a task refuses one whose prerequisites are
  not integrated, one that shares an owned path with a running task, and one the plan does not
  name (`--unplanned`).
- **Follow-ups escalate.** After two counted failures a task's next attempt runs one tier up in
  the same session; after two more, or at the top tier, `start` says to use the other agent.
  `--tier`, a changed `--agent` or `--no-escalate` overrides.
- **A delegated agent cannot start a stronger tier than its own,** and a command task's ceiling
  applies to the tasks its command starts.
- **`SKILL.md` is a 296-line core.** Each step names the file under `references/` to read before
  doing it.

### New commands and options

- `review RUN TASK` starts the other model as a read-only reviewer, sized by the diff, and
  `rework RUN TASK` resumes the author with the findings.
- `dispatch RUN --follow [--timeout DUR]` starts each planned task as its prerequisites are
  integrated, until the plan is done or a task needs the orchestrator.
- `integrate RUN TASK --already-merged` records a task merged by hand; `status` and `recover` flag
  hand merges.
- `gc [--dry-run] [--older-than DUR]` collects worktrees of idle runs the caller owns and expires
  finished tasks nobody read for 7 days.
- `start --agent command --max-tier TIER` sets a model and effort ceiling for the agents a command
  starts, and `model --agent claude|codex [--tier TIER]` prints the arguments for a tier, lowered to
  the ceiling. A sub-agent that names a full model id above the ceiling is warned about on the
  board, not prevented.
- `skill` and `skill --loaded`: `orch.mjs` tells a session when the skill's instructions changed
  since it loaded them.
- `tools/test.sh` runs the test files concurrently; `--quick` runs the files that start no
  dashboard or long-lived process.

### Improvements

- **Babysitters.** Waiting on a pull request costs no model tokens: a babysitter's watch returns
  at once so that it parks, and the watcher absorbs passing checks when nothing else is open. A
  parked babysitter whose context passes 150,000 tokens resumes in a fresh session from a handoff
  note it keeps current. The watcher also wakes it for a merge-queue ejection and a moved base.
- **Tier evidence.** `agents`, `stats` and the error that asks for `--tier` show each tier's
  results over the last 30 days: tasks, share accepted on the first attempt, and input tokens per
  accepted task.
- **Check evidence.** `result` and `accept` match a reported check to the command that ran through
  wrappers, compound commands and neutral flags, and keep the flags that change what a run proves.
- **Command tasks.** A command task's relay records the agents its command starts, however
  short-lived and with no dashboard running, and the board shows them in the task's own row.
- **Task liveness.** A task counts as running only when its recorded process is its own relay, so
  a reused process id can neither show a finished task as running nor be signalled by `stop` or
  `close`.
