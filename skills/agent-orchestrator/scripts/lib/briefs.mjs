// What `start` appends to every brief, and how a finished agent's handed-back decisions are read.

import { CLI_PATH, MAX_NEST_DEPTH, napBudgetMs, parallelAt } from "./config.mjs";

// The nap budget in words: "10 minutes", "90 seconds".
export function napBudgetText(ms = napBudgetMs()) {
  return ms % 60000 === 0 ? `${ms / 60000} minute${ms === 60000 ? "" : "s"}` : `${Math.round(ms / 1000)} seconds`;
}

export function nestingNote(depth) {
  return `

---

## Delegating further

Delegate only where an agent pays for its cost, through the agent-orchestrator skill (\`node ${CLI_PATH}\`; read its SKILL.md first, above all "Delegate well", then \`new\` a run and \`start\` each agent):

- For two or more independent parts, split it and start one agent per part.
- Delegate reviews, research and second opinions to agents.
- Run only focused tests that take a few minutes at most. Report the orchestrator's gates as not run. If blocked on a full suite, build or long gate, use your run (\`node ${CLI_PATH} start <run> <task> --agent command --timeout <dur> --why "<what it gates>" -- <command>\`) and park with \`PARKED:\` until it ends without polling or sleeping.
- Never start an agent to wait or to run a command: make it one command task (\`start <run> <task> --agent command -- sh -c 'until <check>; do sleep 30; done; <commands>'\`). To judge after a wait, park (\`park-until -- <check>\`).

Size each piece on its own: the lightest tier that does it as well as the top one (score scope/knowledge/ambiguity 1–3). Reproducing a bug, lookups, and mechanical edits fit \`light\`; small well-specified changes, docs, and reviews of small diffs fit \`standard\`. Name the deciding factor in \`--why\`. Do quick or coupled edits yourself.

Never forward your whole task to a single agent: split it, or do it yourself. Never pass its work to a stronger model either (\`start\` refuses one), even through a script that runs \`claude -p\`: if it truly needs one, say so with \`node ${CLI_PATH} ask "<why>"\` and keep doing what you can. Use only \`start\`, never host sub-agents.

For split tasks, tell it in its brief to delegate them the same way. You are notified when an agent you started finishes, so do not poll.

Each agent's brief keeps every constraint of this brief (the agents you start never commit, push or publish; you do). Run at most ${parallelAt(depth)} at a time, review and integrate their results yourself, close them before you finish, and cover their work in your final report. When one of them finishes with \`NEEDS DECISION:\`, decide it yourself if this brief covers it and resume that agent's session with the answer; pass it up in your own \`NEEDS DECISION:\` only when it is beyond this brief. You are ${depth} level${depth === 1 ? "" : "s"} below the user's session; agents ${MAX_NEST_DEPTH} levels down cannot delegate.
`;
}

// Appended to a coordinator task's brief in place of `nestingNote`: it works at the main session's
// level under SKILL.md, starts any tier up to the main parallel limit, closes its agents before
// finishing, and returns a short fixed hand-back. Restricted modes (--read-only, --offline,
// --sandbox) still get the note and fixed hand-back, with action guidance adapted to their mode.
export function coordinatorNote({ readOnly = false, noEdit = false, offline = false, sandbox = false } = {}) {
  const restricted = readOnly || noEdit || offline || sandbox;
  const restrictions = [
    readOnly ? "read-only (do not edit files, commit, or push)" : null,
    noEdit ? "no-edit (may use shell and network and write temp/artifact folders, but do not edit repository files, commit, push, or create/merge pull requests)" : null,
    offline ? "offline (no network access or remote operations)" : null,
    sandbox ? "sandboxed (confined to its workspace permissions)" : null,
  ].filter(Boolean);
  const body = restricted
    ? `You run as a **coordinator** at the main session's level under the agent-orchestrator skill (\`node ${CLI_PATH}\`; read its \`SKILL.md\` first), in a restricted mode: ${restrictions.join("; ")}.

- Work within those permissions. Close any agent you started before you finish, and pass decisions that need the user or exceed your permissions up with \`node ${CLI_PATH} ask\` or \`NEEDS DECISION:\`.
- Never leave a long-lived background command (a server, a browser) running across a turn end; run it as a command task (\`node ${CLI_PATH} start <run> <task> --agent command -- ...\`), because a turn that ends on it reads no message.`
    : `You run as a **coordinator** at the main session's level under the agent-orchestrator skill (\`node ${CLI_PATH}\`; read its \`SKILL.md\` first). Run the whole job as a main session does: plan, dispatch, review every result, integrate in dependency order, verify the gates, open the pull request when the job calls for one, and run the independent bigger-PR review first when the diff's size, spread or risk calls for it.

- Start every agent through \`start\` or \`dispatch\` (never your host's own sub-agent tool). You may start any tier on any agent — there is no rank cap or inherited ceiling — and run up to ${parallelAt(0)} agents at a time. Each agent you start still follows its own tier cap and nesting depth (counted from you as from a main session).
- Size each task on its own (the lightest tier that does it well), use command tasks for waiting or running commands, and park instead of polling.
- Never leave a long-lived background command (a server, a browser) running across a turn end; run it as a command task (\`node ${CLI_PATH} start <run> <task> --agent command -- ...\`), because a turn that ends on it reads no message.
- Review, integrate and close every agent you started before you finish. Handle questions from your agents yourself when your brief settles them; pass only scope, security, cost or user-only decisions up with \`node ${CLI_PATH} ask\` or \`NEEDS DECISION:\`.`;
  return `

---

## Working as a coordinator

${body}

End your final message (before the \`orch-result\` block) with this short fixed hand-back:

- **Pull request:** link (or what landed if no pull request was opened)
- **Tested:** what was tested and the result
- **Decisions for the user:** only what needs the user (or "none")
- **Main-session steps:** anything only the main session can do, such as user manual checks or messages (or "none")
`;
}

// Appended when the user asked to review a task's work before it lands (start --no-publish).
export function publishHoldNote() {
  return `

---

## Publishing

The user asked to review this work before it lands: do not commit, push, or open pull requests, and do not write to GitHub. Leave your changes in the working tree and list them in your final message.
`;
}

export function prefersFirecrawl(config) {
  return Boolean(config?.server && Array.isArray(config.tools) && config.tools.length);
}

export function webNote(config, agent) {
  const limit = agent === "claude" ? "All other MCP tools are blocked."
    : "Use other Firecrawl tools (crawl, agent, monitors, jobs) only if the task requests them by name.";
  const first = prefersFirecrawl(config)
    ? `When configured, try Firecrawl MCP (${config.server}: ${config.tools.join(", ")}) first. If unavailable or any call fails (credits, payment, plan, rate limit, sign-in, timeout), retry at most once. Do not stop or ask because Firecrawl failed. Use built-in web tools for the rest of the task. Report the tool used and any Firecrawl failure (brief error text and replacement tool). ${limit}`
    : "Use built-in web tools. Report which tool you used.";
  return `\nFor web searches, scraping or reading pages: ${first}\n`;
}

// Appended to every agent task's brief: keep browser work hidden, reuse one page, and close it.
export function browserNote() {
  return `

---

## Browser

- Use a hidden (headless) browser only; never connect to or raise a visible browser window.
- Open one page and reuse it rather than opening a tab per step, and close the browser in a \`finally\` when done.
- Say in the report if a step could not be done hidden.
`;
}

// Appended to every --no-edit task's brief: what the mode allows and denies, and what this agent
// enforces vs leaves to the brief and post-run git tripwire.
export function noEditNote({ key, noPublish = false, sandbox = false, offline = false } = {}) {
  const fullNoPublish = Boolean(noPublish || sandbox || offline);
  const ghRule = fullNoPublish
    ? "all GitHub writes (`gh` write commands and `gh api` writes) are also denied"
    : "`gh pr edit`, `gh pr comment` and `gh` reads stay allowed";
  const enforcement = key === "claude"
    ? "Claude's file tools (`Edit`, `Write`, `NotebookEdit`) are denied on the repository checkout, and `git commit`, `git push`, `gh pr create` and `gh pr merge` are denied by permission rules. The shell can still write files, so a post-run git tripwire checks the checkout and reports `readOnlyViolation` if anything changed."
    : key === "codex"
      ? "Codex's permission profile enforces read-only access on the repository checkout and its `.git` directory (blocking file edits and `git commit` in both tools and shell) while keeping shell, network" + (offline ? " off (`--offline`)" : "") + ", and writes outside the checkout. Codex cannot block `git push` or `gh` writes with CLI deny rules, so do not run them; a post-run git tripwire also checks the checkout and reports `readOnlyViolation`."
      : "Antigravity permission rules deny `Write` on the repository checkout and deny `git commit`, `git push`, `gh pr create` and `gh pr merge`. A shell command can still write files in the checkout, so a post-run git tripwire checks the checkout and fails the run with `readOnlyViolation` if anything changed.";
  return `

---

## No-edit mode

This task runs in \`--no-edit\` mode:

- **Allowed:** shell commands${offline ? " (offline)" : " with network access"}, reading files, and writing under temp or artifact folders (your attempt output folder, \`$TMPDIR\`, or paths outside any git checkout); ${ghRule}.
- **Denied:** editing or creating files inside the repository checkout, \`git commit\`, \`git push\`, \`gh pr create\`, and \`gh pr merge\`${fullNoPublish ? ", plus all GitHub writes" : ""}.
- **Enforcement:** ${enforcement}
`;
}

// Appended to every brief: how to work (ask when unsure, minimum code, surgical edits, verifiable
// targets), and that a question an agent leaves open stalls the work. It decides what its
// brief covers, asks about the rest with `ask` while it keeps working, and hands back what is still
// open at the end in a form `orch.mjs` detects.
export function decisionNote(agent) {
  const codex = agent === "codex";
  const afterReport = agent === "claude" ? "After your final report, if a background command you left running ends, leave it alone and end your turn at once unless a message from your orchestrator asks otherwise.\n\n" : "";
  return `

---

## How to work

- **Think before coding.** When the brief can be read more than one way, do not silently pick one reading and run with it: ask (see "Decisions" below), and meanwhile do the work that does not depend on the answer.
- **Simplicity first.** Write the minimum code that meets the goal. Overengineering shows at a glance: no abstraction, option or fallback that the task does not need.
- **Surgical edits.** Touch only what the task requires, and no file outside the task. Do not fix up neighboring code on the way by, and do not "fix" other code for consistency: list what else looks wrong in your report instead.
- **Goal-driven.** Before you start, turn any fuzzy instruction into targets you can verify (a test, a command, an observable result), and work until they pass.
- **Pass checks honestly.** A check that passes is not the goal; the behavior it checks is. Never weaken, skip or delete a test or an assertion to make it pass, and never special-case code for the checker. When a test is wrong, say why in your report before you change it.

${codex ? `- Outline your plan first. Update the board through commentary at key findings or changes of course. Skip unchanged status.
- Weigh review findings. Explain sound objections, investigate doubts and name and fix real mistakes.
- If your approach is the obstacle, try another in scope. A different result is beyond scope and needs the orchestrator's answer via \`ask\` before you proceed with it.
- If a gate cannot run, report it as \`not-run\`. Finish the rest and explain any gaps.

` : ""}## Decisions

Questions reach whoever started you while you work, so never stop to wait for an answer, and never leave a point open as "pending a decision" (in a reply on GitHub or anywhere else). When you finish, the agent that started you is told at once.

- ${codex ? "If the same failure survives two fix attempts, or a blocker leaves nothing else to do" : "When you are blocked (a gate cannot run here, a credential or service is missing, or the same failure has survived two fix attempts)"}, stop and report it right away in your final message, with the exact command and error. Do not keep retrying or work around it silently.
- Decide yourself whatever this brief's goal and scope cover, choosing what the brief, the repository's rules, and the existing code point to. List those choices in your final message.
- Hand back only a decision beyond this brief: one that changes its scope, the security posture, or the cost, or that needs something only the user has (an approval, a credential, a login). Ask it at once, and keep working: \`node ${CLI_PATH} ask "<question>" --options "a|b" --recommend a\`. The answer arrives as a message. Meanwhile do everything that does not depend on it; when only that is left, wait with \`node ${CLI_PATH} nap 5m\`, which returns as soon as a message arrives (an attempt's naps may add up to ${napBudgetText()}; past that, \`nap\` refuses and you finish as below).
- If nothing else is left and no answer has come (or you cannot run \`ask\`), finish what you can, then end your session with a final message whose first line is \`NEEDS DECISION:\`, followed by one line per question with the options and your recommendation. The agent that started you decides and resumes this same session with the answer.

## Keep the final message short

Use at most about 25 lines before the \`orch-result\` block. Give one line per changed file, the gate results, the decisions you took, and what is unresolved. Put long evidence (logs, tables, reproductions) in a file outside the repository, for example under \`$TMPDIR\`, and give its path. The \`orch-result\` block is not counted.

${afterReport}## Structured result

End your final message with this fenced JSON block (including when blocked or handing back a decision), after your human-readable report:

\`\`\`orch-result
{"outcome":"done","changed":[],"checks":[{"cmd":"node --test tests/","result":"not-run","note":"explain why"}],"decisions":[],"unresolved":[]}
\`\`\`

- \`outcome\`: \`done\`, \`partial\`, or \`blocked\`, according to whether the requested work is complete.
- \`changed\`: paths of files you changed, relative to your working directory.
- \`checks\`: one object per check with its \`cmd\`, \`result\` (\`pass\`, \`fail\`, or \`not-run\`), and a short \`note\` with counts or the reason it did not run; use your actual commands.
  - List the testing-skill or synthetic end-to-end check you ran (name the skill in its \`cmd\`), or one marked \`not-run\` with the reason in its \`note\`.
- \`decisions\`: questions beyond this brief, each as {"question":"...","options":["..."],"recommendation":"..."}; use [] when none. A choice you already made is not one: put it in the message. A non-empty list also requires the \`NEEDS DECISION:\` first line above.
- \`unresolved\`: remaining problems or unfinished work as strings; use [] when none.
`;
}

// Older relays can join consecutive messages at the closing fence. A line starting with a fence
// still closes the block even when more prose follows it. An unfinished block does not count.
export function lastReportBlock(message) {
  let last;
  for (const block of String(message || "").matchAll(/^[\t ]*```orch-result[\t ]*\r?\n([\s\S]*?)^[\t ]*```/gm)) last = block[1];
  return last;
}

// Whether an entry of a report's `decisions` hands a question back. Agents also list there the
// choices they already made ("Merged 3 and 4 into one comment"), as plain text with no question.
// Such an entry needs no answer, so it must not hold the task open.
export function asksDecision(entry) {
  return typeof entry === "string" ? entry.includes("?") : Boolean(entry);
}

// The questions a finished agent handed back: the lines after a `NEEDS DECISION:` line in its final message.
const DECISION_RE = /^[\s>*_#-]*NEEDS DECISION:?[*_]*\s*(.*)$/im;
export function decisionsIn(text) {
  const m = DECISION_RE.exec(String(text || ""));
  if (!m) return null;
  const rest = String(text).slice(m.index + m[0].length).split("\n");
  const end = rest.findIndex((l, i) => i > 0 && !l.trim());
  const lines = [m[1], ...rest.slice(1, end === -1 ? undefined : end)].map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s*/, "").trim()).filter(Boolean);
  return lines.length ? lines : ["(no question given; read the final message)"];
}

// Appended to a new attempt's brief: the tasks this agent started that still wait on it
// (runs.mjs, childrenWaitingOn). Their finish notices may have come while it was not running.
export function waitingChildrenNote(children) {
  if (!children.length) return "";
  const lines = children.map((c) => `- \`${c.name || c.task}\` in run \`${c.run}\` (${c.state}, ${c.kind}): \`node ${CLI_PATH} result ${c.run} ${c.task}\``);
  return `

---

## Tasks you started that wait on you

These tasks have results for you. Read each result, then \`accept\` it (with \`--note\`), resume it, or \`close\` it if you no longer need it:

${lines.join("\n")}
`;
}

// Appended to every model task's brief: what its model costs, where its budget comes from, and how
// to keep the work worth its cost (cost.mjs, commands/cost.mjs).
export function costNote({ agent, tier, model, price, defaultBudget, coordinator = false }) {
  const rate = price ? ` at $${price.input} input and $${price.output} output per million tokens` : "";
  if (coordinator) {
    return `

---

## Cost

You run \`${model}\` (coordinator)${rate}. There is no fixed tier budget for a coordinator, because you follow the main session's model. Check what you and the agents you started have spent with \`node ${CLI_PATH} cost\` at each gate run and before you start agents. Re-reading your context is most of the cost: keep long output (logs, diffs, query results) out of your session. Start an agent only when it pays for itself, at the cheapest tier that does its part well.
`;
  }
  const fallback = defaultBudget ? `, or $${defaultBudget} (its default) until the tier has 5 finished tasks` : "";
  return `

---

## Cost

You run \`${model}\` (${agent} ${tier})${rate}. Your budget is the ${tier} tier's cost per accepted task on this machine${fallback}. Check it, and what you and the agents you started have spent, with \`node ${CLI_PATH} cost\` at each gate run and before you start agents. Past the budget, stop and judge before you spend more: when the task is harder than your tier, say so (\`node ${CLI_PATH} ask "<why>"\`, or end with \`NEEDS DECISION:\`); when you are going in circles, change the approach. Re-reading your context is most of the cost: keep long output (logs, diffs, query results) out of your session. Start an agent only when it pays for itself, at the cheapest tier that does its part well.
`;
}
