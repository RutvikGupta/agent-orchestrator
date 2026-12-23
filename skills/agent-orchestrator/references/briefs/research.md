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

- Prefer primary sources: official documentation, specifications, source code, and release notes.
  Note each source's date or version.
- Keep what a source states apart from what you infer.
- Keep each tool output small: search narrowly and print only the lines you need. Widen only if the
  first look misses.
- <fill in: limits, such as the versions that matter, sources to avoid, or how deep to go>

## Report contract

Start with the answer in a few lines. Give each claim's source link, date or version and confidence.
List open questions under `unresolved` and verification commands under `checks`. Keep `changed` empty.
Use `done` for a complete answer and `partial` for a partial one.
