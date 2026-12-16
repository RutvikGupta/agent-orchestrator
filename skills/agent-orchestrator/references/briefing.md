# Writing briefs (step 3)

Read this before you write your first brief in a session. Also follow the agent's
delegate skill’s `references/writing-the-brief.md` if present (`antigravity-delegate` for Gemini).

## What `brief` does

```bash
$ORCH brief <run> <task-id> [--type implement|review|research|debug] [--read-only] [--out FILE] [--force] [--memory NOTE,NOTE]
```

- It writes a draft from `references/briefs/<type>.md` to the plan's `brief` path (by default
  `<run-dir>/briefs/<task-id>.md`), or to `--out`, and prints the path.
- It refuses to overwrite a brief without `--force`. `--type` defaults to the plan's type.
- To review one finished task, use `$ORCH review` instead, which writes the reviewer's brief itself
  (`references/review.md`). `--type review` is for other reviews, such as a combined diff.
- It fills in what `plan.json` says about the task: the goal, the owned paths (and what other tasks
  own), `uses`, `produces`, `resources`, and the tasks it builds on.
- The role line follows the type and the read-only mode: the plan's `readOnly`, `--read-only`, or
  else reviews and research.
- Under "House rules", it lists every `AGENTS.md` and `CLAUDE.md` at the root, in the owned paths,
  and in their parent folders, each with its section headings.
- Under "Known traps in this repository", it adds the user's verified lessons for the repository
  (`~/.agents/orch-recipes/lessons/<key>.md`; `references/review.md`, "Lessons").
- Under "Standing instructions from the user", it copies in whole the user's memory notes the task
  names: the plan's `memory` list and `--memory a,b`, by file name. See "The user's memory" below.
- It leaves a `<fill in: ...>` marker wherever a fact is needed, and prints how many.

Before you dispatch, also copy in the house rules that matter, and delete the file list.

## The user's memory

Your session's memory (what the user told you in earlier sessions) reaches no other agent unless
the brief carries it: a Codex or Gemini agent never loads it, and a Claude agent loads only its own
folder's.

- For each task, name the notes that would change how its agent works (a convention to hold the
  code to, a rule on naming, testing or publishing, a fact about the project) in the plan's
  `memory`, or pass `--memory`. Name few: every note is read on each of the agent's turns.
- Leave out notes about you and the user (how to report, when to ask), and anything private the
  task has no use for: a brief goes to another model's provider.
- The notes come from `AGENT_ORCH_MEMORY_DIR`, or else the `memory` folder of the Claude session
  that launched the run. `brief` stops on a name it cannot find, and with none named prints how
  many notes the folder holds.
- `review` writes its own brief and copies none: put what a reviewer must hold the work to in
  `--focus`.

## Testing skills

Under "Testing skills", `brief` lists the repository's skills for testing a change with synthetic
data or an end-to-end run (in `.claude/skills/` and `.agents/skills/`):

- first the recipe's matching `testing` pins, marked **Required** (`references/worktrees.md`);
- then the most relevant others for the task.

The agent must run the one that applies and report it as a check, or say in one line why none
applies or can run here. A review brief asks the reviewer to check that. Research briefs omit the
section.

## The shape of a brief

Every brief must stand alone. The templates give it this shape:

- a **role line**: "You are a delegated implementer ... Commit your work on this branch as you go
  ...; push it, or open a pull request, when your task calls for it". A write task may delegate,
  as the "Delegating further" note that `start` appends says; a read-only one may not.
- the **goal** and testable done criteria;
- the **context** the agent cannot discover quickly: relevant files, decisions already made, and the
  agreed shape of each interface in `uses` and `produces`;
- the **scope**;
- the **house rules**, copied in, so every agent receives them;
- the **gates** split between short focused tests for the agent and command tasks for the
  orchestrator (full suites, builds and longer gates), plus the applicable testing skill;
- the **report contract**.

Put the decisions you already made in the brief.

## Briefing Codex (Astra)

Follow [Using GPT-6.3](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.3-astra).

- Start with the current brief. Keep required conventions and outputs. Test removing one broad
  formatting, coding or design rule at a time on the same tasks at production reasoning settings.
- Ask Codex to weigh feedback, defend sound choices, investigate doubts and name and fix mistakes.
- Name the check for success. Allow other methods in scope. Require approval before changing
  the result. Have Codex finish unblocked work and explain any gaps.
- For outward messages, give the audience and purpose. Mark background notes and internal debate
  to leave out.
- For the board, request a plan first, then updates at key findings or changes of course.
  Skip unchanged status. `start` adds these progress and judgment rules for Codex.

## What `start` appends

For search, scraping or reading pages, try configured Firecrawl MCP search or scrape first. If missing or unsuccessful, use built-in web tools. Report the tool used. Other Firecrawl tools require an explicit request by name.

- **"How to work"** gives every agent these rules: think before coding (ask when a brief can be read
  more than one way, never silently pick one reading); simplicity first (minimum code, nothing the
  task does not need); surgical edits (touch only what is required and no file outside the task; list what
  else looks wrong instead of "fixing" it for consistency); goal-driven (turn fuzzy instructions into verifiable targets first); and pass checks honestly
  (never weaken a test or special-case the checker to get a pass).
- **"Decisions"** tells the agent never to wait idle or leave a point "pending a decision". It
  decides what the brief covers. All agents stop and report the same failure after two fixes.
  For other blockers, Codex finishes independent work first and marks unavailable gates
  `not-run`. Other agents report blockers immediately. It asks about anything beyond the
  brief with `ask` while it keeps working. It ends with `NEEDS DECISION:` only when nothing else is
  left (`SKILL.md`, "Decisions agents hand back").
- **"Structured result"** asks for an `orch-result` block, which `result` parses: outcome, changed
  files, checks (including the testing-skill check, or why none ran), decisions handed back, and
  what is unresolved. It caps the final message at about 25 lines, with long evidence in a file;
  `wait` flags a longer report.
- **"Delegating further"** tells the agent how to delegate its own pieces. Only a write task that is
  neither sandboxed nor offline gets it, and only above the last level of nesting
  (`AGENT_ORCH_MAX_DEPTH`).
- **"Browser"** tells every agent task (not command tasks) to use a hidden (headless) browser only,
  never connect to or raise a visible window, reuse one page rather than opening a tab per step,
  close the browser in `finally`, and report any step that could not be done hidden
  (a hook refuses these in delegated tasks).
