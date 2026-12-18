# Writing the brief

A brief is the entire task as Codex will see it. Codex runs in a fresh process with **no memory of
your conversation, no access to your prior notes, and no shared context** — only the text you send and
whatever it can read from the working tree (including the repo's own `AGENTS.md`, which it picks up
automatically).
If a constraint isn't in the brief or discoverable in the repo, it doesn't exist for Codex. The single
most common failure is a brief that assumes context Codex doesn't have.

## The shape that works

Use compact Markdown headings (or optional XML tags) covering only what the task needs — omit empty
sections rather than adding ceremony:

- **Task:** concrete job, where it lives, current vs. desired behavior, and explicitly what to leave
  untouched so Codex does not wander into unrelated refactors.
- **Verification:** exact test, lint, and build commands to run and make green, plus confirming `git
  status` holds only intended changes.
- **Scope and commit boundary:** keep changes scoped to the task; do not run `git add` or `git
  commit` (Codex cannot reliably write `.git`, and the orchestrator commits after reviewing); leave
  work uncommitted in the working tree.
- **Web briefs (when searching/scraping):** try configured Firecrawl MCP search or scrape first and
  fall back to built-in web tools if missing or unsuccessful (reporting the tool used; other
  Firecrawl tools require an explicit request by name), because Firecrawl handles JS-rendered pages
  cleanly while falling back avoids stalling on quota or auth errors.
- **Report contract:** what changed and why, files touched, gate outcomes with counts, and anything
  left open or needing a decision.

Add focused instructions only when needed: full root-cause fix and no guessing for debugging;
evidence-backed claims and `--read-only` for diagnosis/review; separating observed facts, inferences,
and open questions for research.

## Discover the real gates — don't hardcode

`<verification_loop>` is only useful if it names the project's *actual* commands. Read the repo's
`CLAUDE.md` / `AGENTS.md` / `Makefile` / `package.json` first and copy the real ones in (`make test`,
`npm run lint`, `cargo test`, `pytest -q`, whatever it is). A brief that says "run the tests" without
naming them gets you a Codex that guesses — or skips.

## Honor the repo's conventions

Codex reads the repo's `AGENTS.md` automatically, so house rules there (style, forbidden patterns,
commit conventions) already apply. If the project forbids certain things in code — say, spec/ticket IDs
in comments, process language like "MVP"/"for now"/"phase N", or specific test conventions, whatever
the repo's own conventions ban — restate the load-bearing ones in the brief too, because Codex's
compliance is only as reliable as what's in front of it.

## One task per brief

Keep each brief to a single, bounded job. "Review this, fix what you find, update the docs, and
suggest a roadmap" produces a muddled run; split it into separate dispatches. One brief → one Codex
run → one commit keeps review and rollback clean, and lets a later task assume the earlier one landed.

## Premises freeze at dispatch

When running `relay.mjs` standalone, the implementer starts from the brief's facts with no steering
channel mid-run. Audit the fact block before sending — ownership, target branch, constraints,
anything a judgment call rests on. If a premise turns out wrong while the run is live, stop the run
and re-dispatch a corrected brief rather than discounting the output afterward; for a write-capable
run, inspect the working tree and reconcile any partial or premise-contaminated edits — keep or
revert them — before the re-dispatch.

## Expect environment preamble in the reply

Codex's final message may carry environment noise on top of your requested report — a banner injected
by the repo's `AGENTS.md`, extra text from an MCP tool or extension you've configured, and similar
local additions. That comes from your own Codex setup, not a relay defect. Asking for a clearly
delimited report section lets you find the real output regardless of what wraps it.

## A worked example

```markdown
## Task
In services/billing/, the refund path double-charges when retried after a network timeout because
the idempotency key is not checked before re-submitting. Check for an existing refund by idempotency
key before creating a new one. Touch only services/billing/refund.py and its tests; leave the charge
path, API routes, and data models untouched.

## Verification
Run and make green:
- `pytest tests/billing/ -q`
- `ruff check services/billing/`
Confirm `git status` shows only refund.py and its test file changed.

## Scope
Scope to the refund idempotency fix with no unrelated refactors. Do not git add or commit; leave
changes in the working tree for review.

## Report
State: (1) root cause and fix, (2) files touched, (3) pytest and ruff outcomes with counts,
(4) anything left open or needing a decision.
```

Send this with `relay.mjs` (see [dispatch-and-poll.md](dispatch-and-poll.md)); review the result and
commit it yourself (see [review-and-land.md](review-and-land.md)).
