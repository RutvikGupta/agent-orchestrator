<!-- tier: standard for a small diff, on the agent that did not write it; complex for a large or risky diff; Gemini Neon is a candidate for coding reviews at strong or complex -->
{{role}}

## Goal

{{goal}}

Report concrete defects only: behavior that is wrong, missing, or inconsistent with the
requirements or the surrounding code. Report what happens in ordinary use, or what loses data, opens a
security hole, gives wrong money or health results, or breaks the base. A clean verdict is a normal
result, and a limit on findings is not a target. Leave out style preferences, and say when you are
unsure.

## Requirements

<fill in: what the change must do: the implementer's goal and done criteria, or the plan's acceptance items that it covers>

## The change

{{diff}}

{{checkpoint}}

## Context

{{context}}

## Scope

{{scope}}

## House rules

{{houseRules}}

{{testingSkills}}

## What to check

- Each requirement: implemented, connected to its callers, and covered by a test.
- Duplicated logic, only where an existing helper already does the same job: name the helper.
- Edits to existing tests: each must still check what it checked before.
- Testing skills: whether the implementer ran the repository's testing skill that applies to the
  change (listed under "Testing skills" when there are any) and reported its result as a check, or
  said in one line why none applies or can run here.
- Error paths and edge cases, and <fill in: the risks specific to this change, such as concurrency, security, or a data migration>.
- Files changed outside the implementer's scope: <fill in: the paths it owned>.

<fill in: optionally, the implementer's report. For a consequential change, leave it out, so that the review does not anchor on the implementer's explanation; or delete this line>

## Gates

<fill in: commands you may run to confirm a finding, such as a focused regression test, or "none" for a read-only Claude reviewer, which has no shell>

## Report contract

List defects most severe first, with file and line, what fails, reproduction or reason, and a
suggested fix. Say plainly if none were found. Then give commands run and gaps. Keep `changed`
empty and list one defect per line under `unresolved`. Use `done` only if you checked every
requirement, otherwise `partial`.
