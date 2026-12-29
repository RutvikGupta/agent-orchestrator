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

Every brief must stand alone, because implementers see only the brief and their working directory.
The templates under `references/briefs/` structure each brief into role, goal and testable done
criteria, context (relevant files, prior decisions, and `uses`/`produces` interfaces), scope,
copied-in house rules, split gates (focused tests for the agent vs. command tasks for the
orchestrator, plus testing skills), and the report contract. Put decisions you already made in the
brief so the agent does not re-ask or guess.

- Give the goal, the limits and how the result will be judged. Leave the steps to the agent.
- When speed matters, give a rough time, such as "aim for about 30 minutes".
- Attach a drawing or screenshot instead of describing it, and say that whatever is not marked stays
  as it is.
- For work that people will look at, have one fresh agent critique it, for two rounds at most.

## Briefing Codex (Astra)

Follow [Using GPT-6.3](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.3-astra).
`start` already appends Codex's judgment, partial-blocker, and board-commentary rules; in the brief
itself, name the concrete success check, give the audience and purpose for outward messages (marking
internal notes to leave out), and avoid adding redundant broad coding or formatting rules.

## What `start` appends

Do not repeat these sections in your brief — `start` appends them automatically (`scripts/lib/briefs.mjs`):

- **"Other workers in this run"** lists fellow workers and shared notes for participating tasks (`references/messages.md`).
- **"How to work"**: mode-tailored working rules (coding, reuse and fix-forward rules on write tasks, focused-test guidance where applicable, and Codex board notes).
- **"Decisions"**: decide what the brief covers, stop after two failed fixes, ask via `ask` while working (when state-writable), or end with `NEEDS DECISION:` (`SKILL.md`, "Decisions agents hand back"); weigh other agents' objections on their merits; send no needless messages.
- **"Structured result"**: `orch-result` schema, 25-line cap, and mode-appropriate evidence guidance parsed by `result` and `wait`. Its optional `handoff` holds what the next agent on this work needs and cannot see in the diff, in at most 5 lines.
- **"Delegating further"**: do the task yourself, start only command tasks, and `ask` the lead when the work splits; with the rules for a brief that asks for deeper nesting. For online, non-sandboxed write tasks above `AGENT_ORCH_MAX_DEPTH`.
- **"Working as a coordinator"**: in its place for a lead (`references/coordinator.md`).
- **"Web tools"**: configured Firecrawl MCP search/scrape preference with built-in web fallback when web tools are active.
- **"Browser"**: headless browser only, one reused page closed in `finally`, and reporting any step that cannot run hidden (omitted on Claude `--read-only`; a hook refuses these in delegated tasks).
