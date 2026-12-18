<!-- tier: light or standard for a mechanical change or a well-specified one to 1 to 5 files with clear done criteria; complex for several modules, an open approach, or costly or subtle mistakes; Gemini Neon is a candidate for coding at strong or complex -->
{{role}}

## Goal

{{goal}}

Done when:

- <fill in: each condition that must hold at the end, stated so that a test or a command can check it>
- For a bug fix: a test that fails on the code before your fix and passes after it. Run it both ways and report both results.

{{checkpoint}}

## Context

{{context}}

## Scope

{{scope}}

## House rules

{{houseRules}}

{{testingSkills}}

## Gates

Run these in this directory before you finish, and fix what fails:

- <fill in: the project's real short test and lint commands, scoped to this task>

<fill in: any gate that this directory cannot run (it needs a service, or an ignored file the worktree lacks), so that you report it as not run; or delete this line>

Change an existing test only when the goal changes the behavior it checks, and say so in your report.

## Report contract

Set `outcome` to `done` only when every done criterion holds. Include pass and fail counts for each gate.
