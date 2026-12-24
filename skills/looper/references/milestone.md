# Milestone mode

One **lead** (a coordinator task) works through a bigger goal in passes until a measurable finish line is met.
`$ORCH` is the orchestrator's command, as in this skill's `SKILL.md`.

## When

Use it when the user asked for a milestone with several items and a finish line that can be measured. For one job of a
few tasks use a plain lead (agent-orchestrator `references/coordinator.md`); for non-stop speed work, the looper.

## Agree it first (main session)

Write these four things down and show them to the user. Start nothing before the user approves them.

- **Finish line:** the plan's `acceptance`: checks with a number or a command each ("`npm test` ends in 5 minutes").
- **Items:** one plan task per item, with `serves` naming the checks it moves. The `type` is `implement`, `review`,
  `research` or `debug`. Items that change the same files need a `dependsOn` (`references/plan.md` there).
- **Budget:** hours since the start, parked time included, and dollars.
- **What needs the user:** which items need their sign-off, manual check or review, and when.

This approval replaces no sign-off, manual check or review that the user or the repository asks for per item.

## Start it (main session)

```bash
$ORCH new --repo <repo> --name milestone --goal "<goal>"
$ORCH plan <run> <run-dir>/plan-draft.json
$ORCH start <run> lead --coordinator --handover --unplanned --why "milestone: several items, one finish line" --brief <brief-file>
```

Start the lead only once `plan` has recorded the plan: it refuses one with a problem. The brief names this file and the
notes file (`<run-dir>/notes.md`) by full path, the finish line, the budget, what needs the user, and how changes land:
gates, who reviews, who may merge.

Keep one `$ORCH wait <run> --timeout 0` in the background, and pass the lead's questions to the user one at a time.
After `FRESH SESSION` or a failure, run the same `start` again (`SKILL.md`, "Start it"), but not after two failures.

## Each pass (lead)

The run you were handed is your own run: use it for every item, and create no other.

1. **Read the notes.** In the first pass, create them: measure each finish-line check and write down its starting value.
2. **Handle every result that waits** by the repository's rules: review, `rework` or `accept`, then land and record it:
   - Direct merge: `git pull --ff-only`, then `$ORCH integrate <run> <item>`, then `git push`.
   - Pull request, once merged: `git fetch origin`, then
     `$ORCH integrate <run> <item> --into origin/<default> --already-merged --pr <number>`.
3. **Check the finish line.** Record each check that is met: `$ORCH goal <run> --met N --evidence "<number or command>"`.
   When all are, go to "Stop". Else reorder, add or drop items in `plan-draft.json` and record it with `$ORCH plan`. An
   item that widens the goal needs the user first. Stop a running item before you drop it, and log the reason.
4. **Take the next items** whose files do not overlap, as many as the team has room for. For each, run
   `git fetch origin`, then `$ORCH worktree <run> <item> --from origin/<default>`, and write its brief. Then run
   `$ORCH dispatch <run>`, adding `--max <free places>` when your brief caps the workers. It starts the ready items
   that have a brief, refuses those without one, and then exits 1: that is fine for items you did not take yet.
5. **Update the notes,** then park until a result comes, never past the budget's end (shorten `--for`):
   `$ORCH park-until --every 5m --for 1h --why "the next pass" -- false`. End the turn as in `SKILL.md`, "Park until
   the next pass".

**Limit what waits for a person.** When 3 items wait for the user's check or approval, start no new item that will need
one too. Go on with items that do not, or park. Keep one open card that lists all that waits.

**Measure once.** Take a number from existing records or from one run. Build meanwhile, unless it needs a quiet machine.
Repeat it only when it differs from the records by more than about 10%.

## Notes

`<run-dir>/notes.md` holds what the looper's notes hold (`SKILL.md`, "The notes file"), for every item in work, and:

- each finish-line check: its value at the start, its latest value, and the evidence;
- what waits for a person, and since when;
- hours and dollars spent against the budget (`$ORCH cost <run> lead`).

## Fresh session

After about 3 hours of work, or once your context was compacted, and when no worker runs, ask the looper's restart
question (`SKILL.md`, "Park until the next pass"). Only after a `yes`, update the notes and end with `FRESH SESSION`
as the first line.

## Stop

- **The finish line is met:** drop the items that are left, and finish.
- **The budget is spent, or the last two items that landed moved no finish-line check:** start nothing new and finish
  what is in review. Ask the user once, with your own recommendation, then park for up to 24h. Go on only after
  `go on`, within the new limit that the user set. Otherwise finish.

```bash
$ORCH ask --todo --title "Milestone: go on or stop?" --options "go on|stop" --recommend "stop" "<what is left, what it would cost, why you recommend this>"
```

Close your workers. End with `MILESTONE DONE` or `MILESTONE STOPPED` as the first line, then a table with one row per
finish-line check: check, before, now, evidence. Then say what was dropped and why, and what it cost.
