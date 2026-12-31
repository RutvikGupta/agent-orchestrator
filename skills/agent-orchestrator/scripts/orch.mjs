#!/usr/bin/env node
// Background dispatch and bookkeeping for delegate-skill relays.
//
// Each task runs one installed `<agent>-delegate/scripts/relay.mjs` as a detached process, so it
// survives the orchestrator's shell call, and records its state under a per-run directory.
// Claude Code and Codex orchestrators get the same start / status / wait / result loop, plus a
// live `watch` view of every launched session's progress and token usage. Node 18+, no
// dependencies.
//
// This file is the CLI entry point: its help text, each command's options, and the dispatch. The
// commands live in lib/commands/, the shared modules in lib/, and the dashboard page in dashboard/.

import { STATE_ROOT } from "./lib/config.mjs";
import { gateCommand, showMail } from "./lib/ownership.mjs";
import { checkSkill } from "./lib/skill-version.mjs";
import { die, parseArgs } from "./lib/util.mjs";
import { resolveTaskNames } from "./lib/commands/rename.mjs";
import { sweepJobs } from "./lib/detach.mjs";

// The commands before which a finished reviewer's verdict line is recorded as a review round of the
// task it reviewed (review.mjs): those that show review rounds or act on them.
const VERDICT_SYNC = new Set(["status", "wait", "result", "accept", "verdict", "start", "recover"]);

const USAGE = `agent-orchestrator · orch.mjs

Usage: node orch.mjs <command> [args] [--json]

  model --agent claude|codex|gemini [--tier TIER]
                                  Print --model and --effort arguments, lowered to the inherited
                                  ceiling. Without --tier use the ceiling, otherwise standard.
                                  Codex effort uses -c model_reasoning_effort="LEVEL"; Claude
                                  and Gemini take --effort LEVEL.
  agents [--refresh]              Installed agent CLIs, their relays, login state, model policy
                                  with each tier's results over the last 30 days (finished tasks,
                                  share accepted first try, median first attempt, input tokens per
                                  accepted task: all the tier's input over the accepted ones;
                                  "too few tasks" under 5), and how much of each
                                  agent's usage limits is used. --refresh
                                  runs one tiny Claude turn to read Claude's current limits
  new [--repo DIR] [--name S] [--goal TEXT]
                                  Create a run (records the repo, base commit, and the
                                  Claude or Codex session that launched it); prints the run id
  worktree RUN TASK [--from REF] [--branch NAME] [--path DIR] [--no-prep]
                                  Create and prepare an isolated git worktree + branch for TASK.
                                  Recreates a collected folder from its retained branch; --from
                                  requires a new --branch when restoring a retained branch.
                                  A restored folder stays until a fresh explicit close, or fresh
                                  acceptance and integration.
  brief RUN TASK [--type implement|review|research|debug] [--read-only]
        [--out FILE] [--force] [--memory NOTE,NOTE]
                                  Write a draft brief for TASK from references/briefs/<type>.md,
                                  filled in from the run's plan.json, with the repository's
                                  AGENTS.md and CLAUDE.md files listed under "House rules" and
                                  "<fill in: ...>" markers where facts are needed. --type
                                  defaults to the plan's; reviews and research are read-only
                                  unless the plan says otherwise. Writes the plan's brief path
                                  (default <run-dir>/briefs/TASK.md) or --out, and refuses to
                                  overwrite it without --force
  start RUN TASK --agent claude|codex|gemini --why TEXT --brief FILE --tier TIER [--variant ID] [--scope 1|2|3 --knowledge 1|2|3 --ambiguity 1|2|3]
        [--area security-research|biology-research|cryptography-research|llm-pretraining]
        [--effort medium|high] [--persistent] [--cd DIR] [--read-only | --no-edit] [--auto | --no-auto] [--sandbox] [--confine] [--offline]
        [--allow-domain HOST]... [--strict-allowlist] [--scrub-env | --no-scrub-env] [--untrusted] [--protect GLOB]... [--verify-on-stop CMD]
        [--no-publish] [--allow-merge] [--independent] [--timeout DUR] [--title TEXT] [--serves N,N] [--max-parallel N] [--force] [--unplanned] [--wait [DUR]] [-- RELAY_ARGS...]
                                  Launch the agent's relay in the background; returns at once.
                                  --force bypasses the run's parallel task limit, the same-checkout
                                  writer check and pending validation of this task.
                                  Machine agent count or critical memory refuses with exit 7.
                                  --wait [DUR] waits for room (default 10m), then starts or exits 7.
                                  AGENT_ORCH_MAX_TOTAL caps live agent tasks across runs; --force
                                  does not bypass it or AGENT_ORCH_MIN_FREE_AGENT (default 1.5GB).
                                  Tasks run outside the agents' sandboxes by default, with full
                                  network and user access, and a write task may commit, push
                                  without force, and write to GitHub. Uncommitted-work git commands
                                  (git reset --hard, whole-tree checkout/restore, git clean -f,
                                  git stash drop/clear), force pushes, package publishes, and PR
                                  merges (gh pr merge, gh api merge) stay denied by default.
                                  --allow-merge lifts only the non-admin PR merge deny for a write
                                  task (refused with --read-only, --no-edit, --no-publish, --sandbox,
                                  --offline, or --agent command) and shows in status/result.
                                  --no-edit keeps shell, network
                                  and temp/artifact writes while denying repository edits, git
                                  commit/push, and gh pr create/merge (gh pr edit/comment and reads
                                  stay allowed unless --no-publish is also passed; refused with
                                  --read-only). --no-publish (when the user
                                  wants to review first) denies commits, pushes and gh writes.
                                  --sandbox confines a task and scrubs secret-looking env vars by
                                  default (--no-scrub-env opts out); --offline confines it and blocks
                                  the network (not for gemini, which uses Antigravity's terminal
                                  sandbox; --confine is Claude only). Under --sandbox, --allow-domain
                                  HOST (repeatable) sets the outbound domain allowlist and
                                  --strict-allowlist blocks all unlisted domains. --untrusted turns
                                  on --sandbox, --strict-allowlist, --scrub-env, --no-publish, and
                                  untrusted-repo config/hook isolation. --protect GLOB (repeatable;
                                  or plan.protect) denies edits where supported and always checks
                                  post-run (reported as a scope violation by result/accept).
                                  --verify-on-stop CMD installs an opt-in per-task Stop hook that
                                  runs CMD on turn end and sends failures back up to 3 times (Claude
                                  and Gemini unsandboxed; skipped under --sandbox, refused for
                                  unsandboxed Codex). Sandboxed/untrusted tasks cannot record park-until
                                  external wake commands, and untrusted worktrees skip recipe setup.
                                  --auto (Claude write or --no-edit only; refused for other agents,
                                  --read-only, and --dangerously-skip-permissions) opts into Claude
                                  Code's auto permission mode (--permission-mode auto
                                  --permission-prompts none, classifyAllShell, no pre-approved bare
                                  Bash, no $HOME in --add-dir). AGENT_ORCH_CLAUDE_AUTO=1 enables it
                                  for every Claude write task; --no-auto overrides the variable.
                                  --read-only means: Claude plan mode (Read, Glob, and Grep only, no shell or web);
                                  Codex shell commands in an offline read-only sandbox; Gemini runs on Antigravity
                                  with file-tool writes denied and shell commands allowed (no commits,
                                  pushes, or gh writes; reports readOnlyViolation).
                                  Every Claude agent's session compacts at
                                  AGENT_ORCH_CLAUDE_COMPACT_WINDOW tokens (default 300k, 100k..1M;
                                  off: Claude Code's default; a CLAUDE_CODE_AUTO_COMPACT_WINDOW
                                  already set is kept).
                                  --why records the assessment behind the choice of agent and tier;
                                  it is required unless this attempt keeps the previous attempt's
                                  agent and tier, or start escalates it automatically.
                                  --tier picks the model from policy.json and is
                                  required for a new task: Claude light|standard|strong|complex|frontier, Codex
                                  light|standard|strong|complex|frontier, Gemini light|standard|strong|complex
                                  (Gemini Helium and Gemini 4 Neon, run through Antigravity's agy CLI).
                                  Only frontier takes --effort (Claude: xhigh or max; Codex: xhigh only).
                                  --variant ID runs one of the tier's variants (a second model
                                  policy.json lists under the tier, which pick prints) at its own
                                  model and effort, with the tier's rank and budget. Later attempts
                                  that keep the agent and tier keep the variant.
                                  --persistent opts a Codex complex task into Persistent mode
                                  (passes --effort persistent to the relay; refused elsewhere and
                                  on older Codex CLIs; never flagged silent or held while alive).
                                  A follow-up by the same agent needs no --tier: it keeps its tier until
                                  two counted failures, then start moves it one tier up in the same
                                  session, and refuses after two more failures or at the top tier.
                                  --tier (even the same one), a changed --agent, or --no-escalate
                                  turns that escalation off.
                                  Counted failures are failed, timeout or aborted attempts and review
                                  changes/reject; owner stops and usage-limit stops do not count.
                                  Legacy Claude tasks resume at complex.
                                  "agents" lists each tier's model and results.
                                  Run by a delegated agent, its own task gets an inbox message
                                  when this attempt ends: ready for review, needs decision, or failed
                                  In a run with a plan, the first start refuses a task whose prerequisites are
                                  not integrated yet, or that shares an owned path or resource with
                                  a running task: --force bypasses those checks. A task the plan
                                  does not name needs --unplanned, which --force does not imply.
                                  Later attempts skip plan checks; parked tasks and command tasks
                                  hold no plan reservation.
                                  --serves 1,3 names the run's goals (goal RUN lists them) that
                                  this task works on, for the dashboard's bar.
                                  --independent marks a task (such as one of several attempts at
                                  the same thing, or a second opinion) as taking no part in shared
                                  notes: it neither sees other workers' notes nor shares its own.
  start RUN TASK --coordinator [--agent gemini|claude] [--handover] --why TEXT --brief FILE [--cd DIR] [--auto | --no-auto] [--sandbox] [--confine] [--offline]
        [--no-publish] [--allow-merge] [--timeout DUR] [--title TEXT] [--max-parallel N] [--force] [--unplanned] [--wait [DUR]]
        [-- RELAY_ARGS...]
                                  Launch a main-level lead (coordinator task), with no --tier.
                                  Defaults to Gemini complex (Neon xhigh) when Gemini is ready,
                                  else Claude on the launching main Claude session's model (and
                                  effort when recorded), re-resolved on every new attempt.
                                  --agent gemini requires Gemini to be ready; --agent claude
                                  forces Claude; --agent codex is refused. Only a main session
                                  (depth 0) may start one. Inside it, start and dispatch run with
                                  main-session standing (any tier, parallel limit 10, nesting
                                  counted from it), which never passes down to its children. By
                                  default it owns only the tasks it starts; pass --handover to
                                  take over every other task of this run while it runs. See
                                  references/coordinator.md
  start RUN TASK --agent command --why TEXT [--max-tier TIER] [--done MARKER] [--timeout DUR] [--cd DIR] [--title TEXT]
        [--max-parallel N] [--force] [--unplanned] -- COMMAND [ARG...]
                                  --max-tier uses a Claude policy tier; defaults to the delegated
                                  caller's tier, otherwise none. Inherited ceilings may lower it.
                                  Exports AGENT_ORCH_MAX_* and CLI defaults for child agents.
                                  Explicit CLI choices can override defaults; the board warns
                                  when a known model exceeds the ceiling.
                                  Run a command as a task, with no model: for a script that starts
                                  its own agents, or any long command whose output you only check.
                                  The words after "--" run as an argument vector, with no shell (put
                                  variables in with: -- env VAR=value COMMAND ...), detached, in --cd,
                                  with a relay's AGENT_ORCH_* variables, so agents it starts belong
                                  to the task. It succeeds on exit 0 and, with --done, only if its
                                  output printed MARKER. Its log is the output, its activity the
                                  latest line, and its result the last 40 lines. It has no session:
                                  "start" again runs the command again (the same one, unless a new
                                  one follows "--"). stop, close, wait and the finish notice work as
                                  for an agent; accept takes it as a read-only task. A command that
                                  prints "orch-remote: <JSON>" lines shows as that remote agent
  remote-follow --where LABEL [--task TASK] [--every DUR] [--state FILE] -- STATUS_CMD...
        [--events EVENTS_CMD...] --then FINAL_CMD...
                                  Poll a remote orchestrator's status --json command every --every
                                  (default 30s), pick TASK (default main) and print an orch-remote:
                                  marker line per poll. With --events, also poll EVENTS_CMD
                                  ({offset} = 0-based line count, {line} = 1-based, or appended)
                                  and emit orch-remote-event: lines (capped at 500 lines or 1 MB
                                  per poll; offset persisted to avoid duplicates on restart). Stops
                                  polling once the remote task is no longer running, or after 3
                                  status poll failures in a row, then runs FINAL_CMD and exits with
                                  its exit code. Run as a command task
  status RUN                     Every task: state, steps, current activity, tokens; also
                                  the sub-agents that the launching session started with its
                                  host's own tool (Claude Code's Agent tool, Codex's spawn_agent,
                                  Gemini's invoke_subagent).
                                  With a plan, also each planned task, started or not: waiting
                                  (and on which tasks), ready, running, awaiting-review, accepted
                                  or integrated; recorded tasks outside the plan; and a warning
                                  for each task whose branch was already merged by hand
                                  (record it with integrate --already-merged). --json adds
                                  plannedTasks, unplannedTasks and manualMerges
  watch [RUN|--all] [--interval S] [--once]
                                  Live tree of runs → launched sessions, refreshed every S seconds
  dashboard [--detach] [--open [--new-tab]] [--port N] [--idle-exit DUR] [--stop]
                                  Same tree as a local web page (127.0.0.1), with each session's
                                  reason for its agent, final report, live event log, and both
                                  agents' usage limits. Reuses a dashboard that is already running.
                                  --open opens the default browser unless a tab that holds the
                                  key already shows it, handing it the key that lets it message
                                  running tasks; --new-tab opens one anyway, to give a browser that
                                  lacks it the key.
                                  --detach runs it in the background until no task is running and
                                  no tab has shown it for --idle-exit (default 30m); --stop ends it.
                                  Without --detach it runs until Ctrl-C
  wait RUN [TASK...] [--all] [--timeout DUR] [--notes]
                                  Block until any running task finishes (exit 0), the timeout
                                  passes (exit 3), or a task newly needs attention (exit 5):
                                  decision, question, failure, dead or silent; also exit 5 when a
                                  finished task has waited AGENT_ORCH_REVIEW_REMIND (default 10m)
                                  without accept, verdict or close, once per interval per task.
                                  Exit 6 = a new unread message for this agent; read it, then run
                                  the same command again; also, once per message, a message another
                                  session sent this one (tell --to). In the session that launched
                                  the run, a note a task sent with tell needs no answer and does
                                  not end wait:
                                  wait prints every held note with its next exit, whatever ends it.
                                  --notes ends wait at the first new note instead (exit 6).
                                  Existing attention is listed
                                  but does not wake wait. --all waits until every task finishes
                                  (--any is the default and accepted). DUR like 90s, 10m, 2h; 0
                                  waits forever. Default 9m.
  plan RUN FILE [--check]         Validate the run's task plan (JSON: ids, goals, agents and tiers,
                                  briefs, dependencies without cycles, and no owned path or resource
                                  shared by tasks that can run at once) and record it as plan.json.
                                  --check only validates. A new plan replaces the old one; started
                                  tasks keep their records, and a running task cannot be dropped.
                                  Its acceptance list becomes the run's goals, all open; one whose
                                  text did not change keeps its number and state. A task's
                                  serves: [1, 3] names the goals it works on, and is required
                                  when the plan has more than one
  goal RUN [--met N --evidence TEXT | --open N --note TEXT | --drop N --note TEXT | --add TEXT...]
                                  List the run's goals (what must be true at the end): number,
                                  state, text, proof. --met records one as met, with what proves
                                  it; --open takes that back; --drop takes one out of the goal;
                                  --add adds one, also in a run without a plan. Only the run's
                                  owner records them, a main session or a lead, never a
                                  worker. The dashboard's bar shows only these
  dispatch RUN [--max N] [--dry-run] [--follow [--timeout DUR]]
                                  Start, in plan order and up to the free slots (and N), every
                                  planned task whose prerequisites are integrated: a write task in a
                                  new worktree (from the base commit, or, once it has prerequisites,
                                  from the head of the branch they were integrated into, which
                                  integrate records; it must contain every prerequisite's merge),
                                  a read-only one in the run's repo.
                                  Lists the tasks still blocked. --dry-run starts nothing.
                                  --follow stays after that first wave: it waits for the running
                                  tasks and starts each next wave as its prerequisites land, until
                                  the whole plan is complete or a new task problem needs you (ready for review,
                                  to accept or integrate, a decision handed back, or a failure).
                                  --timeout DUR (with --follow) stops the stay after DUR with exit 3,
                                  as wait does; run it again to keep following. 0 or none stays.
                                  Existing problems are listed without interrupting running work;
                                  transient failures retry and parked watchers revive as in wait.
                                  With --follow, --max N caps planned tasks running at once.
  verify RUN TASK [--timeout DUR] -- COMMAND...
                                  Rerun a gate in a finished task's working directory (default
                                  timeout 30m) and record it in the task's verifications.jsonl,
                                  with the commit and output tail. Exit 0 = passed, 1 = failed,
                                  2 = refused (the task is still running)
  verdict RUN TASK clean|changes|reject [--note TEXT] [--reviewer TASK|coordinator]
                                  Record a review round of the task's current attempt in
                                  reviews.jsonl, with the verifications since the last round.
                                  changes: the next attempt is a rework; reject: close the task
                                  as rejected
  review RUN TASK [--agent AGENT] [--tier TIER] [--focus TEXT] [--full|--fast] [--validate|--no-validate] [--whole] [--force-round] [--force] [--no-edit] [--timeout DUR]
  review RUN TASK --standing [--focus TEXT] [--fast] [--validate] [--whole] [--force-round] [--force]
                                  Start another model (Codex on Claude's or Gemini's work, Claude
                                  on Codex's; --agent names another) as a read-only reviewer (or a
                                  --no-edit reviewer when it must run tests or commands) of a
                                  finished task, named review-TASK (review-TASK-2 and on for later
                                  rounds), with a brief
                                  built from the task's brief, its diff since its work started
                                  (uncommitted changes and new files included) and its final report.
                                  After rework, review only changes since the reviewed commit.
                                  --whole restores the entire diff. After two rounds another
                                  review requires --force-round, even with --full.
                                  --force bypasses the parallel task limit (as on start); it does
                                  not imply --force-round.
                                  Defaults to a fast pass (~15m, 20m default --timeout, at most 5
                                  behavior-breaking defects, at most 3 one-line notes under "For
                                  the human reviewer", no review method file). --full runs the
                                  thorough brief with no cap, no default timeout, and the user's
                                  review method file when it exists. A Codex reviewer also gets the
                                  git diff command to run. The diff sets the tier: up to 150
                                  changed lines in up to 3 files, none of them a module that other
                                  files import (new or not), is standard; a shared module is
                                  complex; over the limit with no shared module is strong on a fast
                                  pass (when the agent has strong) and complex with --full. --tier
                                  overrides it; --why records the judgment.
                                  A diff too large for the brief (about 200 KB) is cut at file
                                  boundaries, and the brief names each file left out or cut short,
                                  with its size and how to read it.
                                  --focus tells the reviewer what to look at hardest. The reviewer
                                  ends with VERDICT: clean or changes, recorded as a review round of
                                  TASK (as by verdict) when status, wait, result, accept, verdict or
                                  start next runs on the run
                                  --standing sends the diff to the run's one standing reviewer
                                  (Codex, strong tier, read-only, fast passes only), whose session
                                  is reused for every review. While it is busy the review is queued,
                                  and up to 5 queued diffs go into its next turn, each with its own
                                  verdict; wait, status or the next review starts that turn. A turn
                                  over 300k input tokens is its session's last. Codex's own work,
                                  --full and risky paths (unless --fast) need a separate reviewer
  rework RUN TASK [--from REVIEW_TASK] [--note TEXT] [--tier TIER [--why TEXT]] [--force] [--allow-unvalidated]
                                  Resume TASK's own session with the defects of its latest review
                                  (or REVIEW_TASK's, which may be a reviewer started by hand): its
                                  defects prose (without "For the human reviewer" notes) and the
                                  findings of its orch-result block, with TASK's scope
                                  and gates restated, as a rework attempt; records the review round
                                  first. --note adds your decisions on which findings to fix. --tier
                                  passes to start; --why defaults to a line naming the review and
                                  both tiers. Refuses when the review found nothing: accept TASK instead.
                                  --force bypasses the parallel task limit and same-checkout writer
                                  check, including the task limit for a validator it starts.
                                  Pending validation still blocks rework. Only start --force can
                                  begin another author attempt while validation runs.
                                  --allow-unvalidated is independent of --force. After a read-only
                                  violation, inspect the reported paths before using it to reuse
                                  complete evidence. For other failures or incomplete evidence it
                                  sends the original findings.
  accept RUN TASK [--commit SHA] [--note TEXT] [--unverified REASON] [--allow-scope REASON]
                                  After reviewing a completed task and committing its work, record
                                  it as accepted (its checkout must be clean); SHA defaults to HEAD.
                                  On a write task, refuses without --unverified REASON unless
                                  orch-result is valid with a logged passing check (and no passing
                                  check matched a failed run), another agent's review of the current
                                  attempt ended clean, and any scope violations are explained with
                                  --allow-scope REASON. Read-only, no-edit, research and command
                                  tasks are unaffected. --note records why
  resolve RUN TASK --note TEXT    Mark a handed-back decision as handled, when you answered it
                                  without resuming the agent, or dismiss a finished validator's warning
  integrate RUN TASK [--into BRANCH] [--dry-run] [--already-merged [--pr N]]
                                  Merge an accepted task's branch into the run's base branch (or
                                  BRANCH), which must be checked out and clean in the run's repo.
                                  Checks for conflicts first and changes nothing if there are any.
                                  --dry-run only runs the check. --already-merged records an
                                  accepted task whose branch was merged earlier (by hand, say) as
                                  integrated, without merging again. In this mode --into accepts
                                  any commit ref, such as origin/main. --pr N verifies a merged
                                  pull request when its commits were squashed; on a run with no
                                  base branch it also targets the PR's base, such as
                                  origin/development.
  recover [RUN] [--all]           Read-only summary of the runs this session launched (--all: every
                                  run active in the last 24h): tasks by phase, blocked tasks, dirty
                                  worktrees, dead processes, and the next command for each
  result RUN TASK                 Final report, touched files, session id, artifact paths; each
                                  reported check with its evidence from the agent's log, the
                                  review rounds, any "For the human reviewer" notes, and the
                                  verifications
  send RUN TASK (MESSAGE | --file FILE) [--steer]
                                  Send a message to a running agent, which it reads at its next step
                                  (an idle agent, waiting on its own background command, only once
                                  that ends); --steer delivers it now: it stops the agent's shell
                                  command (never a commit, push, rebase, merge or other publishing
                                  command), or, when the agent is not in one, stops its session and
                                  resumes the same session with the message (a new attempt; refused
                                  for a parked or command task, an unknown session, or
                                  a sandboxed Codex task with the network on)
  steer RUN TASK                  Deliver a task's queued messages now, as send --steer does
  heavy [--label TEXT] -- COMMAND [ARG...]
                                  Queue a heavy command until memory is available; exit 6 on a message
  reclaim [--dry-run] [--json]     Stop orphan build daemons and report their resident memory
  nap DUR                         Sleep like \`sleep\`, but return at once (exit 6) when a message
                                  arrives for the agent running it; agents wait a few minutes with
                                  this. Inside an agent task, an attempt's naps may add up
                                  to AGENT_ORCH_NAP_BUDGET (default 10m): past it nap refuses (exit
                                  2) and says to park with park-until
  park-until [--every DUR] [--for DUR] [--why TEXT] [--pid PID]... -- COMMAND [ARG...]
                                  Run inside a task: record a wake condition for its current
                                  attempt, then end the turn with "PARKED: waits for <what>". A
                                  watcher with no model runs COMMAND every --every (default 2m, at
                                  least 30s) in this folder with the task's environment, and
                                  resumes the same session when it exits 0, cannot run, every
                                  --pid process ends without satisfying it, --for has passed
                                  (default 6h, at most 24h), a message arrives, or a task it
                                  started finishes. --pid (repeatable) records each process's start
                                  time to guard against PID reuse, and refuses a PID that is already
                                  gone unless COMMAND already exits 0. Any agent task parks this
                                  way, or with no condition while a task it started still runs; a
                                  PARKED: with neither ends it completed. Refused outside a task
                                  and in a command task
  inbox RUN TASK [--ack] [--all]  A task's unread messages (--all: every one), with when the agent
                                  reads them; --ack marks them read
  questions RUN [TASK] [--all]    Every open question or to-do that the run's session or agents
                                  (or TASK) posted with ask, in full: its id, who asked, when, to
                                  whom, the whole text, title, link, options, recommendation, and
                                  how to answer it. --all also lists answered, withdrawn, and
                                  unanswered items. With none open it says so; exit 0 either way
  reply RUN TASK (TEXT | --file FILE) [--to ID]
                                  The agent answers the user's message (default: the latest it read);
                                  the dashboard shows the answer under it and in the agent's log
  ask QUESTION [--options "a|b|c"] [--recommend a] [--user] [--run RUN]
      [--title TEXT] [--link URL] [--image FILE]... [--todo]
  ask [--run RUN] (--withdraw ID | --done ID) [--note TEXT]
                                  Post a question or to-do and keep working. Inside a task, asks
                                  the parent (or the launching session, waking wait with exit 5);
                                  with --user or --todo (or at depth 0 with --user --run RUN),
                                  posts a card to the user's dashboard inbox. A session's wait on
                                  RUN wakes (exit 6) when the user answers it; an agent gets the
                                  answer in its inbox. --withdraw withdraws an open item; --done
                                  marks a to-do done
  tell (TEXT | --file FILE)       A delegated agent sends whoever started it a one-way note, such as
                                  a status update: into the parent task's inbox, or, in a top-level
                                  run, to the launching session's wait on the run, which prints it
                                  with its next exit (and ends at it with exit 6 only with --notes).
                                  Never shown to the user; use ask for a decision
  tell --to SESSION (TEXT | --file FILE)
                                  A main session sends a message to another main session that
                                  launched a run, in any host. SESSION is its full session id, 8 or
                                  more first characters that match one session only, or the id of a
                                  run it launched. Its live wait on a run ends with it (exit 6);
                                  otherwise its next orch.mjs command prints it on stderr. Every
                                  command there prints it until that session answers with tell --to
                                  or closes it with tell --read. Says whether a wait is live; exit
                                  1, and nothing sent, once that session has ended. Only when
                                  the user asked, or to ask a run's owner about its run. A
                                  delegated agent asks its parent instead
  tell --read MESSAGE             Close a message from another session that needs no answer
  share TEXT [--files A,B]        A worker shares one fact with the other workers of its run that are
                                  at work, which each gets with its next tool call: one line, for
                                  information, never an instruction or a decision (use ask). It
                                  wakes, interrupts and alerts nobody. Reviews, validations,
                                  independent and untrusted tasks and command tasks take no part
  share [--list RUN]              The other workers of the run (id, title, state, owned paths) and the
                                  notes shared so far; --list RUN works from anywhere
  heads-up [PLACE ["WHAT"]]       Before changing a shared place (server, deployed service, shared
                                  main, settings file), record one line (at most 300 chars) and see
                                  what other sessions recorded there in the last 7 days, plus other
                                  places from the last 24h. A git folder (such as .) uses owner/repo.
                                  Without WHAT, only prints
  lesson (RUN | --repo DIR) [TEXT] [--evidence TEXT] [--list]
                                  Record a verified lesson for the repository, which every later
                                  brief includes; --list prints them
  log RUN TASK [--lines N] [--events-after N]
                                  Tail of the relay's combined output (plus mirrored remote events
                                  when present). With --events-after N, print complete lines of the
                                  current attempt's events.jsonl after 0-based line N (capped at
                                  500 lines or 1 MB)
  stop RUN TASK                   Terminate a running task, then every running task below it (the runs
                                  it created, and theirs); each reads "stopped"
  close RUN TASK... | close RUN --all
                                  Stop any of these tasks that still run, and the tasks below them, and
                                  mark the named ones closed.
                                  Views keep closed sessions, dimmed and below the open ones; "result"
                                  closes a finished task, and resuming a task opens it again
  takeover RUN TASK               Take a job back from coordinator TASK (alias: hijack): ends its session
                                  only, so every task it started keeps running and becomes yours
                                  (its runs are re-parented to you), and prints a hand-over with
                                  the next commands. Launching session or user only. See
                                  references/coordinator.md, "Taking a job back"
  rename RUN TASK --to NAME       Give a task a name that status, wait, result, recover, stop, the
                                  Stop hook, finish notices and the dashboard show in place of its
                                  id; result and the
                                  dashboard's details also show the id and earlier names. Every
                                  command that takes a task takes the name too, in that run; an id
                                  always wins over a name. NAME must be a valid task id, and not the
                                  id or name of another task of the run or a task of its plan.
                                  The id stays the key of the task's folder, inbox, worktree,
                                  branch, nested runs and AGENT_ORCH_TASK. Works on a running,
                                  parked, finished or closed task and restarts nothing. Each name is
                                  recorded with when and who set it; --to the task's own id removes
                                  the name. The run's owner may rename any of its tasks, and a task's
                                  own agent itself, which the owner is told of as of a change by the
                                  user. One rename at a time checks and saves a name in a run (a
                                  lock in its folder)
  cleanup RUN                    Remove only explicitly closed (or accepted and integrated),
                                  clean worktrees; only untracked gate caches are ignored.
                                  Commits stay on kept branches; running or parked users protect
                                  their worktrees across all runs. Never deletes branches.
  gc [--dry-run] [--older-than DUR] [--auto] [--json]
                                  Collect owned runs, and runs whose session has ended, with no
                                  running task and no activity for 24h (override with
                                  --older-than, e.g. 7d). Any closed task qualifies
                                  for gc, including collected results and older closures.
                                  Dry runs change nothing.
                                  Unread, unaccepted finished tasks expire after AGENT_ORCH_EXPIRE
                                  (default 7d); dead relays expire from their latest attempt activity.
                                  Reports removed/kept worktrees, teardown failures and disk freed.
                                  close cleans after the last open task; integrate cleans its task.
                                  --auto: what the dashboard runs every 5 minutes (off with
                                  AGENT_ORCH_AUTO_GC=off): skips live sessions' runs, and collects
                                  after 1h while the disk is low (AGENT_ORCH_MIN_FREE_DISK).
  runs                            List runs, newest first
  stats [RUN] [--since DUR]        Task outcomes by agent/model, type and agent/tier/type (default: last 30d),
                                  with input tokens, dollars and run time per accepted task.
                                  Below 5 finished tasks, tiers show public index time
  slow [RUN] [--since DUR] [--limit N]
                                  What cost agents the most time, worst first, each with the run
                                  and task of its worst case (default: all runs, last 24h, 10
                                  lines; a named RUN is read whole unless --since is given)
  pick --type TYPE [--tier TIER] [--scope 1|2|3 --knowledge 1|2|3 --ambiguity 1|2|3] [--needs web|offline] [--since DUR]
        [--prefer capability|cost] [--area security-research|biology-research|cryptography-research|llm-pretraining]
                                  Choose by capability and record (default 30d). With --scope,
                                  --knowledge and --ambiguity (each 1..3), derive the tier when
                                  --tier is omitted (or note any disagreement) and print the score
                                  flags beside --why. With --prefer cost, alternate until each has
                                  5 finished tasks, then minimize dollars × minutes per accepted
                                  task. Print each time (public below 5) and a ready --why line.
                                  --needs may be repeated. --area leaves out Claude, whose
                                  safeguards move that work to an older model
  cost [RUN TASK]                 What a task and the tasks it started have cost, against its tier's
                                  budget (inside a task, its own). Without a task, show each tier's
                                  API-equivalent dollars and time per accepted task (public index
                                  time below 5 finished tasks).
  skill [--loaded]                Whether the skill's instructions (SKILL.md, references/, policy.json)
                                  changed since this session or task first ran an orch.mjs command:
                                  the fingerprint recorded for the caller, the current one, and the
                                  files and commits that differ. --loaded records the current one,
                                  after you have read the skill again, and prints it. Every other
                                  command prints a notice on stderr until then (see Skill changes)

RUN may be a run id, a run directory, or "latest". State lives in ${STATE_ROOT}.
Text after "--" is passed to the relay unchanged (for example: -- --session <id>); for
--agent command, it is the command.

Ownership: every command that changes a run acts only on runs the calling session launched, or
their nested runs; reading (status, wait, result, log, recover, inbox, questions, send without
--steer, and dry runs) is open to anyone. Another session's run is refused (exit 4, nothing
changed): ask its owner. A run launched from a terminal is the user's. The user at a terminal and
the dashboard may act on any run, and the owner is told. When every owner of a run has gone and it
has been unused for AGENT_ORCH_ADOPT_AFTER (default 30m), --adopt takes it over.

Skill changes: the first orch.mjs command of a Claude Code or Codex session, or of a delegated task
(--help included), records a fingerprint of SKILL.md, references/ and policy.json. When they differ on
a later command, a notice on stderr (stdout and --json are untouched) names the changed files, the
commits since (at most 5, in a git checkout) and the file to read again, and the command still runs.
The notice repeats until \`skill --loaded\`. A session is named by the session id of the Claude Code or
Codex process that runs the command, never by one it inherited from another host. A caller with no
session or task identity (a plain terminal) gets none, and records older than 30 days are removed.
AGENT_ORCH_SKILL_NOTICE=0 turns it off; it is off while AGENT_ORCH_SKILLS_DIR is set (tests) unless
AGENT_ORCH_SKILL_NOTICE=1.`;

const [given, ...rest] = process.argv.slice(2);
const command = given === "hijack" ? "takeover" : given; // `hijack` is an alias of `takeover`
const specs = {
  model: { value: ["agent", "tier"] },
  agents: { bool: ["refresh"] },
  new: { value: ["repo", "name", "goal"] },
  worktree: { value: ["from", "branch", "path"], bool: ["no-prep", "adopt"] },
  start: { value: ["wait", "agent", "why", "brief", "tier", "variant", "scope", "knowledge", "ambiguity", "area", "serves", "effort", "cd", "timeout", "model", "title", "max-parallel", "done", "max-tier", "verify-on-stop"], bool: ["coordinator", "handover", "persistent", "read-only", "no-edit", "auto", "no-auto", "offline", "sandbox", "confine", "strict-allowlist", "scrub-env", "no-scrub-env", "untrusted", "independent", "github", "force", "allow-nested", "no-publish", "allow-merge", "no-escalate", "unplanned", "adopt"], multi: ["allow-domain", "protect"] },
  status: {},
  watch: { value: ["interval"], bool: ["all", "once"] },
  dashboard: { value: ["port", "host", "idle-exit"], bool: ["open", "new-tab", "detach", "stop"] },
  wait: { value: ["timeout"], bool: ["any", "all", "notes"] },
  result: {},
  log: { value: ["lines", "events-after"] },
  stop: { bool: ["adopt"] },
  close: { bool: ["all", "adopt"] },
  takeover: {},
  rename: { value: ["to"], bool: ["adopt"] },
  gc: { value: ["older-than"], bool: ["dry-run", "auto"] },
  cleanup: { bool: ["force", "delete-branches", "adopt"] },
  runs: {},
  stats: { value: ["since"] },
  slow: { value: ["since", "limit"] },
  pick: { value: ["type", "tier", "scope", "knowledge", "ambiguity", "area", "since", "prefer"], multi: ["needs"] },
  cost: {},
  skill: { bool: ["loaded"] },
  brief: { value: ["type", "out", "memory"], bool: ["force", "read-only", "adopt"] },
  send: { value: ["file"], bool: ["steer", "adopt"] },
  nap: {},
  "park-until": { value: ["every", "for", "why"], multi: ["pid"] },
  "remote-follow": { value: ["where", "task", "every", "state"] },
  heavy: { value: ["label"] },
  reclaim: { bool: ["dry-run"] },
  steer: { bool: ["adopt"] },
  inbox: { bool: ["ack", "all"] },
  questions: { bool: ["all"] },
  reply: { value: ["to", "file"] },
  ask: { value: ["options", "recommend", "run", "title", "link", "withdraw", "done", "note"], bool: ["user", "todo", "adopt"], multi: ["image"] },
  tell: { value: ["file", "to", "read"] },
  share: { value: ["files", "list"] },
  "heads-up": {},
  lesson: { value: ["repo", "evidence"], bool: ["list"] },
  plan: { bool: ["check", "adopt"] },
  goal: { value: ["met", "evidence", "open", "drop", "note"], bool: ["adopt"], multi: ["add"] },
  dispatch: { value: ["max", "timeout"], bool: ["dry-run", "follow", "adopt"] },
  accept: { value: ["commit", "note", "unverified", "allow-scope"], bool: ["adopt"] },
  verify: { value: ["timeout"], bool: ["adopt"] },
  verdict: { value: ["note", "reviewer"], bool: ["adopt"] },
  review: { value: ["agent", "tier", "focus", "timeout"], bool: ["adopt", "full", "fast", "standing", "validate", "no-validate", "whole", "force-round", "force", "no-edit"] },
  rework: { value: ["from", "note", "tier", "why"], bool: ["adopt", "force", "allow-unvalidated"] },
  resolve: { value: ["note"], bool: ["adopt"] },
  integrate: { value: ["into", "pr"], bool: ["dry-run", "already-merged", "adopt"] },
  recover: { bool: ["all"] },
};
// Each command's module in lib/commands/ and its function there. Only the module of the command that
// runs is loaded: loading them all took longer than most commands do.
const handlers = {
  model: ["model", "cmdModel"],
  agents: ["agents", "cmdAgents"],
  new: ["run", "cmdNew"],
  worktree: ["run", "cmdWorktree"],
  start: ["start", "cmdStart"],
  status: ["monitor", "cmdStatus"],
  watch: ["monitor", "cmdWatch"],
  dashboard: ["dashboard", "cmdDashboard"],
  wait: ["monitor", "cmdWait"],
  result: ["task", "cmdResult"],
  log: ["task", "cmdLog"],
  stop: ["task", "cmdStop"],
  close: ["task", "cmdClose"],
  takeover: ["takeover", "cmdTakeover"],
  rename: ["rename", "cmdRename"],
  cleanup: ["run", "cmdCleanup"],
  gc: ["gc", "cmdGc"],
  runs: ["run", "cmdRuns"],
  stats: ["stats", "cmdStats"],
  slow: ["slow", "cmdSlow"],
  pick: ["pick", "cmdPick"],
  cost: ["cost", "cmdCost"],
  skill: ["skill", "cmdSkill"],
  brief: ["brief", "cmdBrief"],
  send: ["inbox", "cmdSend"],
  inbox: ["inbox", "cmdInbox"],
  questions: ["questions", "cmdQuestions"],
  reply: ["inbox", "cmdReply"],
  ask: ["ask", "cmdAsk"],
  tell: ["tell", "cmdTell"],
  share: ["share", "cmdShare"],
  "heads-up": ["heads-up", "cmdHeadsUp"],
  nap: ["inbox", "cmdNap"],
  "park-until": ["park-until", "cmdParkUntil"],
  "remote-follow": ["remote-follow", "cmdRemoteFollow"],
  heavy: ["heavy", "cmdHeavy"],
  reclaim: ["reclaim", "cmdReclaim"],
  steer: ["inbox", "cmdSteer"],
  lesson: ["lessons", "cmdLesson"],
  plan: ["lifecycle", "cmdPlan"],
  goal: ["goal", "cmdGoal"],
  dispatch: ["lifecycle", "cmdDispatch"],
  accept: ["lifecycle", "cmdAccept"],
  verify: ["verify", "cmdVerify"],
  verdict: ["verify", "cmdVerdict"],
  review: ["review", "cmdReview"],
  rework: ["review", "cmdRework"],
  resolve: ["lifecycle", "cmdResolve"],
  integrate: ["lifecycle", "cmdIntegrate"],
  recover: ["lifecycle", "cmdRecover"],
};
const load = (name) => import(`./lib/commands/${name}.mjs`);

// A changed skill is reported on stderr before anything else is printed, the help text included, and
// a caller's first command records its fingerprint whatever that command is (lib/skill-version.mjs).
checkSkill(command);
// So is an open message that another main session sent this one; `wait` and `tell` show it themselves.
if (!["wait", "tell"].includes(command)) showMail();

if (command === "wait" && rest.includes("--help")) {
  process.stdout.write(`${USAGE.slice(USAGE.indexOf("  wait RUN"), USAGE.indexOf("  plan RUN"))}`);
} else if (command === "start" && rest.includes("--help")) {
  process.stdout.write(`${USAGE.slice(USAGE.indexOf("  start RUN"), USAGE.indexOf("  review RUN"))}`);
} else if (!command || command === "help" || command === "--help" || command === "-h") {
  process.stdout.write(`${USAGE}\n`);
} else if (!handlers[command]) {
  die(`unknown command "${command}"\n\n${USAGE}`, 2);
} else {
  // Delete what starts through launchd left behind when their caller died (lib/detach.mjs): a
  // spec, which holds an environment, goes after a minute. It never throws and is bounded.
  sweepJobs();
  // A task's name (`rename`) becomes its id before anything reads the arguments, ownership included.
  // --wait alone has a default; keep the shared argument parser's required-value rules.
  const words = command === "start" ? rest.flatMap((word, i) =>
    (rest.indexOf("--") < 0 || i < rest.indexOf("--")) && word === "--wait" && (rest[i + 1] === undefined || rest[i + 1].startsWith("--")) ? ["--wait=10m"] : [word]) : rest;
  const args = resolveTaskNames(command, parseArgs(words, specs[command]));
  // Every command but the open ones runs only for the run's owner (lib/ownership.mjs).
  gateCommand(command, args);
  if (VERDICT_SYNC.has(command)) {
    const { syncReviewVerdicts } = await load("review");
    try {
      syncReviewVerdicts(args._[0], command, args);
    } catch (error) {
      process.stderr.write(`orch: could not record a reviewer's verdict: ${error.message}\n`);
    }
  }
  const [file, name] = handlers[command];
  await (await load(file))[name](args);
}
