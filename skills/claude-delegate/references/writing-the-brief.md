# Writing the brief

A brief carries the task-specific context from the orchestrator to the separate Claude Code session.
The implementer has **no orchestrator chat history or other shared context**. It receives the brief on
stdin, can inspect the target working tree, and loads Claude Code's usual local context as described
below. A resumed session also retains its own Claude conversation.

If a fact is not in the brief, discoverable in that tree, or present in the loaded Claude context, do
not assume the implementer knows it.

## Know what Claude loads

The relay deliberately does not use `--bare`, so Claude Code discovers the project's `CLAUDE.md`,
normal local Claude settings, and session state in its usual way. The relay overrides a small,
inspectable subset for the child: only the configured web server can load, skills and commands are disabled,
and the built-in tool surface is restricted. Local hooks still load; account for any repository
effects they are configured to perform.

Claude Code does **not** generically auto-load `AGENTS.md`. Before writing the brief:

1. Read the applicable `AGENTS.md` files yourself.
2. Copy every load-bearing rule into the brief: scope boundaries, forbidden patterns, required
   commands, generated-file policy, and commit policy.
3. Name the real gates rather than telling Claude to "run the tests."

The implementer can read an `AGENTS.md` when the brief points to it, but that is explicit task context,
not automatic Claude Code behavior.

## A compact structure

Use short Markdown headings (or optional XML tags) covering only what the task needs — omit empty
sections rather than adding ceremony:

- **Task:** concrete job, current vs. desired behavior, target files, what must remain untouched, and
  conversation facts not visible in the tree.
- **Repository constraints:** load-bearing rules copied from `AGENTS.md` (and critical `CLAUDE.md`
  rules).
- **Verification:** exact test, lint, and build commands to run and make green, plus confirming `git
  status` holds only intended changes.
- **Scope and commit boundary:** keep changes scoped to the task; do not run `git add`, `git
  commit`, `git push`, or invoke another Claude session; leave work uncommitted for review.
- **Web briefs (when searching/scraping):** try configured Firecrawl MCP search or scrape first and
  fall back to built-in web tools if missing or unsuccessful (reporting the tool used; other
  Firecrawl tools require an explicit request by name), because Firecrawl handles JS-rendered pages
  cleanly while falling back avoids stalling on quota or auth errors.
- **Report contract:** what changed and why, files touched, gate outcomes with counts, and open
  questions or decisions.

Add focused instructions only when the task needs them: full root-cause fix and no guessing for
debugging; file/line evidence and `--read-only` for diagnosis; repo-wide search and round-trip
verification for migrations/removals.

## Discover the real gates

Read the repository's `CLAUDE.md`, `AGENTS.md`, `Makefile`, package scripts, and language tooling
before dispatch. Copy exact commands into the brief (narrowest useful slice plus required setup, not
a guessed shortcut). See [dispatch-and-poll.md](dispatch-and-poll.md) for shell sandbox limits and
native Windows differences.

## One task per brief

One brief → one separate Claude session → one reviewed commit keeps scope and rollback clear. Split a
mixed request such as "fix the bug, redesign the API, update unrelated docs, and propose a roadmap"
into separate dispatches.

Use a resumed session only for rework on the same task. Start unrelated queue items in fresh sessions.

## Premises freeze at dispatch

When running `relay.mjs` standalone, there is no steering channel while it runs. Audit ownership,
scope, branch, constraints, and expected behavior before dispatch. If a premise changes during the
run, stop it and inspect the working tree before sending a corrected brief; do not discard partial
edits before reviewing them.

## Delta briefs for resumed sessions

`--resume-last` maps to Claude's `--continue`; `--session <id>` maps to `--resume <id>`. Both retain the
conversation, so send only what changed:

```markdown
Keep the implementation behavior. Replace the test's mocked database session with the existing
migrated fixture, remove the unused import, run the same gates, and leave the tree uncommitted.
```

The relay re-passes the selected permission profile on resume. A resumed run receives the same review
as a fresh run.

## Brief delivery

The relay reads `--brief <file>` or stdin, saves the exact text as `brief.txt`, and sends it to
`claude -p` through stdin — never as an argv value. It therefore stays out of the process list and
needs no shell quoting. Claude Code caps piped stdin at 10 MB; the relay rejects a larger brief before
dispatch. Put large context in workspace files and reference those paths instead.

## Worked example

```markdown
## Task
In services/billing/, refund retries can create a second refund because the idempotency key is checked
after submission. Check for an existing refund before creating one. Touch only refund handling and its
behavior-level tests; leave charge creation, routes, and data models unchanged.

## Constraints
Follow the repository's Python style and test conventions from AGENTS.md. Do not add ticket IDs to
source comments or add dependencies. Do not git add, commit, or push; leave changes uncommitted.

## Verification
Run and make green:
- `pytest tests/billing/ -q`
- `ruff check services/billing/ tests/billing/`
Confirm `git status` shows only the intended refund implementation and tests.

## Report
State the root cause and fix, files touched, pytest and ruff outcomes with counts, and anything open.
```

Dispatch with [dispatch-and-poll.md](dispatch-and-poll.md), then review and land with
[review-and-land.md](review-and-land.md).
