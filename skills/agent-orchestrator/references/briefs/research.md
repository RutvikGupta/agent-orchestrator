<!-- tier: pick among Claude, Codex and Gemini by complexity (light or standard for lookups and summaries; strong when synthesis needs judgment; complex only when the question needs deep judgment); use --no-edit on Claude for web research (plan mode has no web), -- --web-search live on Codex if the Firecrawl preference is off, and no --sandbox on Gemini; full suites, builds and long gates use command tasks -->
{{role}}

## Question

{{goal}}

<fill in: what the answer is for, and which decision it feeds>

{{checkpoint}}

## Context

{{context}}

## Scope

{{scope}}

## House rules

{{houseRules}}

## Method

- When web access is allowed and the brief enables Firecrawl, try its MCP search or scrape first. If missing or any call fails (credits, payment, plan, rate limit, sign-in, timeout), retry at most once. Do not stop or ask because Firecrawl failed. Use built-in web tools for the rest of the task. Report the tool used and any Firecrawl failure with brief error text and the replacement tool.

- Prefer primary sources: official documentation, specifications, source code, and release notes.
  Note each source's date or version.
- Keep what a source states apart from what you infer.
- <fill in: limits, such as the versions that matter, sources to avoid, or how deep to go>

## Report contract

Use at most about 25 lines before the `orch-result` block; that block is not counted. Give one
line per changed file, the gate results, the decisions you took, and what is unresolved. Put long
evidence (logs, tables, reproductions) in a file outside the repository, for example under
`$TMPDIR`, and give its path.

End with a final message that starts with the answer, in a few lines. Then give the evidence: each
claim with its source link, its date or version, and how confident you are. Then list the open
questions.

Finish the message with this block, filled in:

```orch-result
{"outcome": "done | partial | blocked",
 "changed": [],
 "checks": [{"cmd": "...", "result": "pass | fail | not-run", "note": "..."}],
 "decisions": [{"question": "...", "options": ["..."], "recommendation": "..."}],
 "unresolved": ["..."]}
```

`outcome` is `done` when the question is answered, and `partial` when only part of it is.
`changed` stays empty. `checks` lists any command you ran to verify a claim. `decisions` lists only
the questions you hand back (see "Decisions" below). `unresolved` lists the open questions.
