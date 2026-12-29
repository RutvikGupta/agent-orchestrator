# Skill eval

`skills/agent-orchestrator/SKILL.md` steers every session, and the test suite checks only its length
and links. This tool checks what agents do with it. It gives Claude the same small jobs with one
version of the text or another, and counts how often each check on its behaviour passes. It runs on
`claude plugin eval` (https://code.claude.com/docs/en/plugin-evals), and a stand-in replaces `orch.mjs`,
so no real agents start.

## Commands

```
node tools/skill-eval/run.mjs compare --old origin/main --max-cost 15
node tools/skill-eval/run.mjs rules --max-cost 30
node tools/skill-eval/run.mjs rules --only rule-a,rule-b --runs 15 --max-cost 20
node tools/skill-eval/run.mjs report --out <folder>
```

- `compare` runs every job with both versions. A version is a folder with a `SKILL.md`, or a git ref.
  `--new` defaults to the working tree.
- `rules` looks for rules that make no difference. One arm gets the full text. The rules are shared out
  over three more arms (`--sets`), and each arm lacks its own share. `--only` takes a larger sample of some.
- `report` builds the report again from the saved files.
- `--dry-run` prints the arms and the number of runs, and starts nothing. Run the command without
  arguments for the other options.

Results go to `tools/skill-eval/results/<time>/`: `report.md`, `report.json`, `run.json` (which arm is
which) and the result of each call. Exit code 2 means a partial result, or nothing to compare.

## Cost

A short job costs about $0.15 a run, so 10 jobs, 2 arms and 5 runs cost about $15. `--max-cost` is
required and covers the whole command. Part of it is held back for the runs in flight, so the tool stops
a little early. A single run that costs far more than those before it can still pass the limit.

## What the verdicts mean

- `keep`: clearly followed less often without the text (Fisher's exact test, p < 0.05).
- `could cut`: without the text, followed in at least 80% of runs and at most 10 points less often.
- `not followed`: followed in under half of the runs even with the text. Reword it or enforce it in code.
- `unclear`: anything else, or a check with fewer than 5 runs on a side. Take a larger sample with `--only`.

A rule with several checks counts by the mean of their rates. Rules whose passages overlap are taken
out together, and the report names them.

The result covers Claude only, on these jobs, with the files under `references/` still present. A few
runs show only large differences. Test a cut again with `rules --only <id>` before you make it.

## Add a job or a rule

- A job is a folder `evals/<job>/` with `prompt.md`, an optional `case.yaml` and `scaffold.sh`, and one
  file per check under `graders/`. The docs above describe the format. Do not name a version in it.
- A rule is an entry in `rules.json`. `remove` holds every passage of `SKILL.md` that states it, copied
  exactly; each must occur once. `checks` names its graders as `<job>/<grader>`; a check belongs to one
  rule at most. `enforced` says which hook or command also enforces it, or is `""`.
- When you reword a rule in `SKILL.md`, change `remove` too. `rules` names each passage that no longer fits.
