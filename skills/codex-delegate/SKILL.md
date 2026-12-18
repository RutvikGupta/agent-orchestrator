---
name: codex-delegate
description: >-
  Delegate a coding task to the OpenAI Codex CLI as a background implementer, then review its diff and
  land it yourself. Use this whenever the user wants to hand implementation work to Codex — phrasings
  like "have Codex do X", "delegate this to Codex", "run it through Codex", or "use Codex to
  implement/fix/refactor" — or to run a queue of coding tasks through Codex while staying the reviewer.
  Prefer it over a one-shot Codex forwarder (such as the codex-rescue agent) when the user will review
  the diff and commit it themselves. Do not use for tasks small enough to do inline, or when the user
  wants the code written directly without delegating.
license: MIT
compatibility: Requires the `codex` CLI (OpenAI Codex) installed and authenticated, Node 18+, and git. The orchestrating agent must be able to run shell commands and read files. Shell examples assume bash/zsh (macOS/Linux, or Git Bash/WSL on Windows).
metadata:
  version: 0.5.0
---

# Codex Delegate

You are the **orchestrator**. This skill lets you hand a bounded coding task to a separate
**implementer** — the OpenAI Codex CLI — then review what it produced and land it yourself. You write
the brief and own the judgment; Codex does the typing in its own sandbox; you verify and commit.

## When not to use this

- The task is small enough to just do inline — delegation overhead is not worth it.
- The `codex` CLI is not installed or not authenticated (run `codex login`).
- You want to write the code yourself, or you only need a review (use Codex's own `review` command).

## Prerequisites (check once)

1. `codex --version` succeeds. If not, install (`npm i -g @openai/codex`) and `codex login`.
2. **Confirm which `codex` is on PATH.** Multiple installs are common (e.g. a current npm/nvm copy and
   a stale Homebrew one). `command -v codex` shows the active one and `codex --version` its version —
   an old binary predates flags this skill relies on (`codex exec --json`, `-o`, `exec resume`). The
   relay also records the version it ran into `result.json`, so a stale binary is visible after the fact.
3. You are in (or will point `--cd` at) the target git repository.

## Briefing Codex (Astra)

Follow [Using GPT-6.3](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.3-astra).

- Start with the current brief. Keep required conventions and outputs. Test removing one broad
  formatting, coding or design rule at a time on the same tasks at production reasoning settings.
- Ask Codex to weigh feedback, defend sound choices, investigate doubts and name and fix mistakes.
- Name the check for success. Allow other methods in scope. Require approval before changing
  the result. Have Codex finish unblocked work and explain any gaps.
- For outward messages, give the audience and purpose. Mark background notes and internal debate
  to leave out.

## The loop

Run these five steps per task. Steps 1, 4, and 5 are your judgment; 2 and 3 are mechanical.

### 1. Write the brief

Codex has no chat history or shared context beyond the brief and what it reads from the working tree
(including the repository's `AGENTS.md`, which Codex auto-loads, though not `CLAUDE.md`). Put
everything the task needs in the brief: goal, current state, what to change and leave untouched, the
project's actual gate commands (from `CLAUDE.md`/`AGENTS.md`/`Makefile`, not guesses), and a report
contract. Tell Codex not to commit, because you review and commit. Keep one task per brief. Full
guidance: [references/writing-the-brief.md](references/writing-the-brief.md).

### 2. Dispatch

Send the brief to Codex with the bundled helper (`<skill-dir>` is the folder containing this
`SKILL.md`). It wraps `codex exec`, defaults to `workspace-write`, writes artifacts under the system
temp directory so the working tree stays clean, and does not commit:

```bash
node "<skill-dir>/scripts/relay.mjs" --brief brief.txt --cd /path/to/repo
# read-only (offline): --read-only | confined network review (macOS/Linux): --no-edit --sandbox workspace-write --network-access
# resume: --session <threadId> | timeout: --timeout 2h | all options: node "<skill-dir>/scripts/relay.mjs" --help
```

Pair `--no-edit` with `--sandbox workspace-write --network-access` for confined network reviews:
bare `--no-edit` alone sets `"/" = "write"` in Codex's permission profile, granting filesystem write
access everywhere outside the checkout (and `--no-edit` exits 2 on Windows; see
[references/dispatch-and-poll.md](references/dispatch-and-poll.md) for the Windows fallback, full
flag reference, and `result.json` contract).

### 3. Wait for completion

The relay blocks until Codex exits (in Claude Code, run it with `run_in_background: true`). A run is
finished only when the process has exited and `result.json` exists with a terminal `status` (usage
errors exit 2 with no `result.json`; a missing `codex` binary exits 127 with `status:
"codex_unavailable"`). Read `finalMessage` and `touchedFiles` from `result.json` and inspect the
working tree directly.

### 4. Review — do not trust the self-report

Codex's `result.json` reports claims, not verified facts:

- Re-run the project's actual test, lint, and build gates yourself rather than trusting "gates passed".
- Read the diff against the brief starting from `touchedFiles` to catch scope creep or shortfalls.
- Round-trip schema/migration changes and grep repository-wide for dangling references after removals.

Full checklist: [references/review-and-land.md](references/review-and-land.md).

### 5. Land it

Because Codex's sandbox cannot reliably write `.git` (it varies by version, OS, and path), the
orchestrator commits once gates pass and the diff holds. For rework, send a delta brief with
`--session <threadId>` from the prior `result.json` (`--resume-last` only when no thread id is
available) and review again.

## Read-only second opinions

Dispatch `--read-only` with agreed points and each contested point's positions to get an adversarial
second opinion with no write risk (deliverable in `finalMessage`). Read-only guarantees vary by
implementer (Codex enforces them in its OS sandbox, while some other relays rely on a post-run
`readOnlyViolation` git tripwire — verify `touchedFiles` is empty whenever strict read-only
integrity matters).

## Authorization model

Delegation is something the human opts into. Once they have ("run this queue", "proceed"), committing
verified, gate-passing work is the agreed contract — that is the whole point. Two limits on that
mandate: **surface, don't absorb** (report Codex's design decisions, defensible-but-unasked turns, and
non-blocking nitpicks rather than silently keeping them) and **stop for scope changes** (if correct
completion needs going beyond the brief, ask — don't expand the mandate yourself). The full treatment
is in [references/review-and-land.md](references/review-and-land.md).

## Reporting a bug in this skill

When you find a bug in this skill or its relay, or a change that would clearly save real work,
report it to the session that maintains the skills rather than editing live skill files yourself,
because edits reach every running session immediately. The agent-orchestrator skill's
`references/troubleshooting.md`, "Report a bug in this skill", says who that is and what to send.

## References

- [references/writing-the-brief.md](references/writing-the-brief.md) — how to write a brief Codex can
  execute blind: structure, XML blocks, the report contract, embedding the real gate commands.
- [references/dispatch-and-poll.md](references/dispatch-and-poll.md) — `relay.mjs` flags, the
  `result.json` contract, backgrounding per orchestrator, and recovery when a run misbehaves.
- [references/review-and-land.md](references/review-and-land.md) — the review checklist, the commit
  boundary, and the exact-session rework cycle.
- [references/multi-task-queues.md](references/multi-task-queues.md) — running a sequential queue:
  carrying constraints forward, progress tracking, and the end-of-run coherence check.
