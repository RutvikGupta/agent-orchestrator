<!-- tier: by the criteria: light or standard to reproduce a bug or test a narrow hypothesis; complex when the cause is unknown across modules or a wrong fix would be costly or subtle; Gemini Neon is a candidate for debugging at strong or complex -->
{{role}}

## Goal

{{goal}}

{{checkpoint}}

## Symptom

<fill in: what fails, the exact error or output, how to reproduce it, and since when>

## Hypothesis

<fill in: the candidate cause that this task tests, or "unknown: find the cause">

<fill in: the other candidate causes that other investigators test at the same time, so that your experiment tells yours apart from them; or delete this line>

## Context

{{context}}

## Scope

{{scope}}

## House rules

{{houseRules}}

{{testingSkills}}

## Method

1. Reproduce the symptom. If it does not reproduce, stop and report what you ran.
2. Design an experiment whose result differs depending on whether the hypothesis holds, such as a
   changed input, a minimal test, or a log line.
3. Run it, and keep the commands and their output.
{{fixStep}}

## Gates

<fill in: the commands that reproduce the symptom and run the relevant tests>

If you fix the bug, add a test that fails on the code before your fix and passes after it. Run it
both ways and report both results.

## Report contract

Start with the verdict on the hypothesis, `confirmed`, `falsified`,
or `inconclusive`. Give the experiment, commands and output, the cause in one or two sentences,
and the fix made or proposed. Use `done` when confirmed or falsified and any fix passes the gates.
Use `partial` for an inconclusive result.
